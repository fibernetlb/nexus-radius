// The opening-balance transaction restores the exact same guard as migrations.
export const WALLET_CREDIT_GUARD=`CREATE TRIGGER IF NOT EXISTS wallet_reseller_credit BEFORE INSERT ON reference_wallet_entries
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
      END;`;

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
export function migrateBilling(db, retailSchema, subscriberSchema, refundSchema) {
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
      // Only the versioned schema constants supply executable migration SQL.
      // Never replay SQL read from the database's metadata. Preserve custom
      // objects by stopping for review instead of silently discarding them.
      const walletStatements=subscriberSchema.split('\n').filter(line=>
        /^CREATE (?:TABLE reference_wallet_entries\(|INDEX reference_wallet_entries_account |TRIGGER reference_wallet_entries_no_(?:update|delete) )/.test(line));
      const [wallet,...indexes]=walletStatements;
      const guards=refundSchema.match(/^CREATE TRIGGER reference_refunds_(?:amount|original_wallet)_guard [\s\S]*? END;$/gm)??[];
      const actual=db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND ((tbl_name=? AND type IN ('index','trigger')) OR (type='trigger' AND name IN ('reference_refunds_amount_guard','reference_refunds_original_wallet_guard')))").all(table);
      const canonical=statement=>statement.trim().replace(/;$/,'').replace(/\s+/g,' ');
      const expected=new Set([...indexes,...guards].map(canonical));
      if(walletStatements.length!==4||guards.length!==2||canonical(sql)!==canonical(wallet)||
         actual.length!==expected.size||actual.some(item=>!expected.has(canonical(item.sql))))
        throw new Error('Unexpected wallet schema. Review custom definitions before updating.');
      db.exec(wallet.replace('CREATE TABLE reference_wallet_entries(', 'CREATE TABLE wallet_schema23(').replace('CHECK(balance_after_cents>=0)',floor));
      db.exec('INSERT INTO wallet_schema23 SELECT * FROM reference_wallet_entries ORDER BY rowid');
      if(db.prepare('SELECT * FROM reference_wallet_entries EXCEPT SELECT * FROM wallet_schema23 LIMIT 1').get()||
         db.prepare('SELECT * FROM wallet_schema23 EXCEPT SELECT * FROM reference_wallet_entries LIMIT 1').get())throw new Error('Wallet history changed during migration');
      db.exec('DROP TRIGGER reference_refunds_amount_guard; DROP TRIGGER reference_refunds_original_wallet_guard');
      db.exec('DROP TABLE reference_wallet_entries; ALTER TABLE wallet_schema23 RENAME TO reference_wallet_entries');
      for(const statement of [...indexes,...guards])db.exec(statement);
    }
    db.exec(WALLET_CREDIT_GUARD);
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
