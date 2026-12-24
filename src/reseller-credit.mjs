// The opening-balance transaction restores the exact same guard as migrations.
const serviceDebit=`NEW.type='invoice_payment' AND
            EXISTS (SELECT 1 FROM invoices i JOIN subscribers s ON s.id=i.subscriber_id
              WHERE i.id=NEW.invoice_id AND i.kind='service' AND i.status='pending' AND i.currency=a.currency
              AND i.amount_cents=-NEW.amount_cents AND s.reseller_id=a.owner_id)`;
const walletGuard=debit=>`CREATE TRIGGER IF NOT EXISTS wallet_reseller_credit BEFORE INSERT ON reference_wallet_entries
      WHEN NEW.balance_after_cents<0 BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM reference_wallet_accounts a
          LEFT JOIN reference_reseller_profiles p ON p.reseller_id=a.owner_id AND p.deleted_at IS NULL
          WHERE a.id=NEW.account_id AND a.owner_kind='reseller'
          AND NEW.balance_after_cents=(SELECT COALESCE(SUM(amount_cents),0) FROM reference_wallet_entries WHERE account_id=a.id)+NEW.amount_cents
          AND (NEW.amount_cents>0 OR (${debit}
            AND a.currency=(SELECT currency FROM billing_settings WHERE id=1)
            AND a.currency=json_extract(p.settings_json,'$.credit_limit_currency')
            AND (SELECT json_extract(payload_json,'$.allow_reseller_credit') FROM reference_settings WHERE section='billing-cycle')=1
            AND NEW.balance_after_cents>=-COALESCE(json_extract(p.settings_json,'$.credit_limit_cents'),0)))
        ) THEN RAISE(ABORT,'Reseller credit limit exceeded') END;
      END;`;

// Match a paid reset to the immutable credit inserted in the same transaction.
// The shared ID prevents a second charge against the same reset receipt.
const resetDebit=`NEW.type='daily_fup_reset' AND NEW.invoice_id IS NULL AND NEW.transfer_id IS NULL
            AND a.currency='USD' AND NEW.amount_cents<0
            AND (SELECT json_extract(payload_json,'$.charge_daily_reset') FROM reference_settings WHERE section='billing-cycle')=1
            AND EXISTS (SELECT 1 FROM reference_manual_daily_credits c
              JOIN subscribers s ON s.id=c.subscriber_id AND s.plan_id=c.plan_id
              JOIN plans pl ON pl.id=c.plan_id JOIN resellers r ON r.id=s.reseller_id
              WHERE c.id=NEW.id AND c.credit_bytes>0 AND c.operator_id=NEW.operator_id
              AND NEW.operation_id=c.operator_id||':'||c.request_id
              AND r.id=a.owner_id AND r.status='active' AND s.status='active'
              AND json_extract(pl.service_settings_json,'$.billing.reset_fup_price')=-NEW.amount_cents/100.0)`;
const previousGuard=walletGuard(serviceDebit);
const resetGuard=walletGuard(`((${serviceDebit}) OR (${resetDebit}))`);
const correctionDebit=`NEW.type='balance_correction' AND NEW.amount_cents<0
            AND NEW.invoice_id IS NULL AND NEW.transfer_id IS NULL
            AND EXISTS (SELECT 1 FROM operators o WHERE o.id=NEW.operator_id
              AND o.role='admin' AND o.status='active' AND o.reseller_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM reference_operator_access WHERE operator_id=o.id))`;
const correctionGuard=walletGuard(`((${serviceDebit}) OR (${resetDebit}) OR (${correctionDebit}))`);

// Only a paid, approved withdrawal can consume credit. Match the exact
// unposted request while its ledger entry and posted_at commit together.
const withdrawalDebit=`NEW.type='withdrawal' AND NEW.amount_cents<0 AND NEW.invoice_id IS NULL
            AND NEW.operation_id='transfer:'||NEW.transfer_id
            AND EXISTS (SELECT 1 FROM reference_money_transfers t
              WHERE t.id=NEW.transfer_id AND t.kind='withdrawal'
              AND t.from_reseller_id=a.owner_id AND t.to_reseller_id IS NULL
              AND t.status='approved' AND t.payment_status='paid' AND t.posted_at IS NULL
              AND t.amount_cents=-NEW.amount_cents AND t.currency=a.currency)`;
export const WALLET_CREDIT_GUARD=walletGuard(`((${serviceDebit}) OR (${resetDebit}) OR (${correctionDebit}) OR (${withdrawalDebit}))`);

export function migrateResetCredit(db){
  const canonical=sql=>sql?.replace(' IF NOT EXISTS','').replace(/\s+/g,' ').trim().replace(/;$/,'');
  const read=()=>canonical(db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='wallet_reseller_credit'").get()?.sql);
  if(read()===canonical(WALLET_CREDIT_GUARD))return;
  db.exec('BEGIN IMMEDIATE');
  try{
    const current=read();
    if(current===canonical(previousGuard)||current===canonical(resetGuard)||current===canonical(correctionGuard)){
      db.exec('DROP TRIGGER wallet_reseller_credit');
      db.exec(WALLET_CREDIT_GUARD);
    }else if(current!==canonical(WALLET_CREDIT_GUARD))throw Error('Unexpected wallet credit guard. Review before updating.');
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
}

// Service sales, paid resets, admin corrections and approved withdrawals may use credit.
// Customer wallets, manual debits and reseller-to-reseller transfers remain prepaid.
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
