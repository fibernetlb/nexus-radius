// Credit is reserved for the assigned reseller's service sales. Customer
// wallets, cash withdrawals and account transfers are always prepaid.
export function creditLimit(get, resellerId, currency) {
  if (!resellerId) return 0;
  const row=get(`SELECT p.settings_json FROM reference_reseller_profiles p
    JOIN billing_settings b ON b.id=1 AND b.currency=?
    JOIN reference_settings t ON t.section='billing-cycle'
    WHERE p.reseller_id=? AND p.deleted_at IS NULL AND json_extract(t.payload_json,'$.allow_reseller_credit')=1`,currency,resellerId);
  const settings=row?JSON.parse(row.settings_json):{};
  const limit=settings.credit_limit_currency===currency?settings.credit_limit_cents:0;
  return Number.isSafeInteger(limit)&&limit>0&&limit<=1000000000?limit:0;
}

// Version 22 enforced a nonnegative balance on every entry. Rebuild that
// table while preserving immutable history, unique keys and refund links.
export function migrateBilling(db, retailSchema) {
  const table='reference_wallet_entries';
  const sql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)?.sql;
  if(!sql) throw new Error('Wallet history table is missing');
  const needsRebuild=sql.includes('CHECK(balance_after_cents>=0)');
  const floor='CHECK(balance_after_cents>=-1000000000)';
  if(!needsRebuild&&!sql.includes(floor)) throw new Error('Unrecognized wallet balance constraint');
  if(db.isTransaction)throw new Error('Billing migration requires a separate transaction');
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    if(needsRebuild){
      const indexes=db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL").all(table);
      const ddl=sql.replace('CREATE TABLE '+table+'(', 'CREATE TABLE wallet_schema23(').replace('CHECK(balance_after_cents>=0)',floor);
      if(!ddl.startsWith('CREATE TABLE wallet_schema23('))throw new Error('Unexpected wallet schema');
      db.exec(ddl);
      db.exec('INSERT INTO wallet_schema23 SELECT * FROM reference_wallet_entries ORDER BY rowid');
      if(db.prepare('SELECT * FROM reference_wallet_entries EXCEPT SELECT * FROM wallet_schema23 LIMIT 1').get()||
         db.prepare('SELECT * FROM wallet_schema23 EXCEPT SELECT * FROM reference_wallet_entries LIMIT 1').get())throw new Error('Wallet history changed during migration');
      const guards=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ('reference_refunds_amount_guard','reference_refunds_original_wallet_guard') ORDER BY rowid").all();
      if(guards.length!==2||db.prepare("SELECT 1 FROM sqlite_master WHERE name='wallet_reseller_credit'").get())throw new Error('Wallet guards differ from the expected billing schema');
      for(const guard of guards)db.exec('DROP TRIGGER '+guard.name);
      db.exec('DROP TABLE reference_wallet_entries; ALTER TABLE wallet_schema23 RENAME TO reference_wallet_entries');
      for(const item of indexes)db.exec(item.sql);
      for(const guard of guards)db.exec(guard.sql);
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS wallet_reseller_credit BEFORE INSERT ON reference_wallet_entries
      WHEN NEW.balance_after_cents<0 BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM reference_wallet_accounts a
          LEFT JOIN reference_reseller_profiles p ON p.reseller_id=a.owner_id AND p.deleted_at IS NULL
          WHERE a.id=NEW.account_id AND a.owner_kind='reseller'
          AND NEW.balance_after_cents=(SELECT COALESCE(SUM(amount_cents),0) FROM reference_wallet_entries WHERE account_id=a.id)+NEW.amount_cents
          AND (NEW.amount_cents>0 OR (NEW.type='invoice_payment' AND
            EXISTS (SELECT 1 FROM invoices i JOIN subscribers s ON s.id=i.subscriber_id
              WHERE i.id=NEW.invoice_id AND i.kind='service' AND i.status='pending' AND i.currency=a.currency
              AND i.amount_cents=-NEW.amount_cents AND s.reseller_id=a.owner_id)
            AND a.currency=(SELECT currency FROM billing_settings WHERE id=1)
            AND a.currency=json_extract(p.settings_json,'$.credit_limit_currency')
            AND (SELECT json_extract(payload_json,'$.allow_reseller_credit') FROM reference_settings WHERE section='billing-cycle')=1
            AND NEW.balance_after_cents>=-COALESCE(json_extract(p.settings_json,'$.credit_limit_cents'),0)))
        ) THEN RAISE(ABORT,'Reseller credit limit exceeded') END;
      END;`);
    const retail=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('retail_invoices','retail_payments')").all();
    if(!retail.length) db.exec(retailSchema);
    else if(needsRebuild||retail.length!==2) throw new Error('Conflicting retail tables detected');
    if(db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('Billing migration found broken references');
    db.exec('PRAGMA user_version=23; COMMIT');
  } catch(error) {
    if(db.isTransaction)db.exec('ROLLBACK');
    throw error;
  } finally { db.exec('PRAGMA foreign_keys=ON'); }
}
