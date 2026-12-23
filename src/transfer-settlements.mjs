import {creditShares} from './company-shares.mjs';
// Original transfers remain the source for historical paid/not-paid records.
// These receipts represent newly recorded payments only.
export const TRANSFER_SETTLEMENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS reference_transfer_funding(
  transfer_id TEXT PRIMARY KEY NOT NULL REFERENCES reference_money_transfers(id),
  audit_transfers INTEGER NOT NULL CHECK(audit_transfers IN (0,1))
);
CREATE TRIGGER IF NOT EXISTS reference_transfer_funding_no_update BEFORE UPDATE ON reference_transfer_funding
  BEGIN SELECT RAISE(ABORT,'Transfer funding terms are immutable'); END;
CREATE TRIGGER IF NOT EXISTS reference_transfer_funding_no_delete BEFORE DELETE ON reference_transfer_funding
  BEGIN SELECT RAISE(ABORT,'Transfer funding terms must be retained'); END;
CREATE TABLE IF NOT EXISTS reference_transfer_settlements(
  id TEXT PRIMARY KEY NOT NULL,
  transfer_id TEXT NOT NULL REFERENCES reference_transfer_funding(transfer_id),
  operator_id TEXT NOT NULL REFERENCES operators(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('initial','collection')),
  amount_cents INTEGER NOT NULL CHECK(typeof(amount_cents)='integer' AND amount_cents BETWEEN 1 AND 1000000000),
  currency TEXT NOT NULL CHECK(currency GLOB '[A-Z][A-Z][A-Z]'),
  method TEXT NOT NULL,
  reference TEXT COLLATE NOCASE,
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(operator_id,request_id),
  UNIQUE(transfer_id,reference)
);
CREATE INDEX IF NOT EXISTS reference_transfer_settlements_transfer ON reference_transfer_settlements(transfer_id,created_at);
CREATE TRIGGER IF NOT EXISTS reference_transfer_settlements_no_update BEFORE UPDATE ON reference_transfer_settlements
  BEGIN SELECT RAISE(ABORT,'Transfer receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS reference_transfer_settlements_no_delete BEFORE DELETE ON reference_transfer_settlements
  BEGIN SELECT RAISE(ABORT,'Transfer receipts must be retained'); END;
DROP TRIGGER IF EXISTS reference_transfer_settlements_amount;
CREATE TRIGGER reference_transfer_settlements_amount BEFORE INSERT ON reference_transfer_settlements
  WHEN NOT EXISTS(
    SELECT 1 FROM reference_money_transfers t
    WHERE t.id=NEW.transfer_id AND t.currency=NEW.currency AND t.kind='transfer'
      AND EXISTS (SELECT 1 FROM operators o WHERE o.id=NEW.operator_id AND (o.role='admin' OR (o.role='reseller' AND EXISTS (
        SELECT 1 FROM reference_reseller_profiles rp JOIN resellers r ON r.id=rp.reseller_id
        JOIN reference_resources g ON g.id=json_extract(rp.settings_json,'$.dashboard_group_id')
        JOIN json_each(g.payload_json,'$.permissions') perm
        WHERE rp.reseller_id=o.reseller_id AND rp.deleted_at IS NULL AND r.status='active'
        AND g.kind='permission_group' AND g.deleted_at IS NULL AND perm.value=CASE WHEN NEW.kind='initial' THEN 'manage_transfers' ELSE 'manage_transfer_settlements' END
        AND NOT EXISTS (SELECT 1 FROM reference_operator_access ro WHERE ro.operator_id=o.id)))) AND o.status='active')
      AND ((NEW.kind='collection' AND t.status='approved' AND t.payment_status='not_paid' AND t.posted_at IS NOT NULL)
        OR (NEW.kind='initial' AND t.payment_status='paid' AND t.requested_by=NEW.operator_id
          AND t.requested_at=NEW.created_at AND t.amount_cents=NEW.amount_cents AND t.posted_at IS NULL))
      AND NEW.amount_cents<=t.amount_cents-COALESCE((
        SELECT SUM(amount_cents) FROM reference_transfer_settlements WHERE transfer_id=t.id
      ),0)
  ) BEGIN SELECT RAISE(ABORT,'Transfer receipt exceeds the unpaid amount or cannot be accepted'); END;
`;

// A posted transfer cannot be updated. Compute its current collection state
// from immutable receipts, without rewriting the original wallet allocation.
// Only a later collection increments the revision seen by a reviewing admin.
export const TRANSFER_BALANCES_SQL = `
  SELECT id,from_reseller_id,to_reseller_id,kind,amount_cents,currency,method,
         CASE WHEN paid_cents=amount_cents THEN 'paid' WHEN paid_cents>0 THEN 'partial' ELSE 'not_paid' END payment_status,
         status,comment,requested_by,requested_at,decided_by,decided_at,posted_at,revision+collections revision,
         funding_mode,paid_cents,amount_cents-paid_cents remaining_cents,
         (SELECT r.name FROM resellers r WHERE r.id=from_reseller_id) from_reseller,
         (SELECT r.name FROM resellers r WHERE r.id=to_reseller_id) to_reseller
  FROM (
    SELECT t.*,CASE WHEN f.transfer_id IS NULL THEN 'prepaid' ELSE 'on_approval' END funding_mode,
      CASE WHEN t.payment_status='paid' THEN t.amount_cents ELSE COALESCE((
        SELECT SUM(p.amount_cents) FROM reference_transfer_settlements p WHERE p.transfer_id=t.id
      ),0) END paid_cents,
      (SELECT COUNT(*) FROM reference_transfer_settlements p WHERE p.transfer_id=t.id AND p.kind='collection') collections
    FROM reference_money_transfers t LEFT JOIN reference_transfer_funding f ON f.transfer_id=t.id
  )`;

export const OPEN_TRANSFER_SQL = `(status IN ('pending','approved') AND
  (posted_at IS NULL OR (funding_mode='on_approval' AND remaining_cents>0)))`;

export function createTransferSettlements(ctx){
  const {db,get,all,run,iso,randomId,fail,keys,text,choice,integer,revision,methods,
    actorCheck,operation,requireOpenReseller,audit}=ctx;

  function policy(kind,actor=null,from=null,to=null) {
    if(kind!=='transfer')return null;
    const row=get("SELECT payload_json FROM reference_settings WHERE section='user-policies'");
    const saved=row?JSON.parse(row.payload_json):{};
    if(saved.fund_transfers_on_approval!==true)return null;
    // A recipient exception applies only to a top-up initiated by an admin.
    // It can never authorize a self-request or a debit from another reseller.
    const skip=actor?.role==='admin'&&!actor.read_only&&!from&&to&&get(`SELECT 1 FROM reference_reseller_profiles p
      JOIN operators o ON o.id=? AND o.role='admin' AND o.status='active'
      WHERE p.reseller_id=? AND p.deleted_at IS NULL
        AND json_extract(p.settings_json,'$.skip_transfer_approval_confirmed')=1
        AND json_extract(p.settings_json,'$.skip_transfer_approval')=1`,actor.id,to);
    return {audit:saved.audit_transfers!==false&&!skip};
  }

  function receipt(actor,transfer,values) {
    if(!db.isTransaction)throw new Error('Recording a transfer receipt requires a transaction');
    const operator=get('SELECT role,status FROM operators WHERE id=?',actor.id);
    if(actor.read_only||operator?.status!=='active'||((actor.role!=='admin'||operator.role!=='admin')&&!ctx.hasGrant?.(actor,values.kind==='initial'?'manage_transfers':'manage_transfer_settlements')))
      fail(403,'Only an active administrator may record transfer payments');
    if(values.reference&&get('SELECT id FROM reference_transfer_settlements WHERE transfer_id=? AND reference=?',transfer.id,values.reference))
      fail(409,'This payment reference is already recorded on this transfer');
    const id=randomId();
    run(`INSERT INTO reference_transfer_settlements
      (id,transfer_id,operator_id,request_id,kind,amount_cents,currency,method,reference,comment,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,id,transfer.id,actor.id,values.request_id,values.kind,values.amount_cents,
      transfer.currency,values.method,values.reference??null,values.comment??'',values.created_at);
    if(values.kind==='collection')creditShares(db,transfer.id,id);
    return id;
  }

  function snapshot(actor,transfer,terms,requestId) {
    if(!terms)return;
    run('INSERT INTO reference_transfer_funding(transfer_id,audit_transfers) VALUES(?,?)',transfer.id,Number(terms.audit));
    if(transfer.payment_status==='paid')receipt(actor,transfer,{
      kind:'initial',request_id:requestId,amount_cents:transfer.amount_cents,method:transfer.method,
      created_at:transfer.requested_at,comment:transfer.comment
    });
  }

  function canCollect(row) {
    return row.funding_mode==='on_approval'&&row.kind==='transfer'&&row.status==='approved'
      &&!!row.posted_at&&row.remaining_cents>0;
  }

  function decorate(actor,row) {
    return {...row,local_only:true,external_delivery:false,spendable_credit_posted:!!row.posted_at,
      can_record_payment:(actor.role==='admin'||!!ctx.hasGrant?.(actor,'manage_transfer_settlements'))&&!actor.read_only&&canCollect(row)};
  }

  function read(actor,transferId) {
    actorCheck(actor);
    const row=get(`SELECT * FROM (${TRANSFER_BALANCES_SQL}) WHERE id=?`,text(transferId,'Transfer ID',128));
    if(!row||actor.role!=='admin'&&(!actor.reseller_id||row.from_reseller_id!==actor.reseller_id&&row.to_reseller_id!==actor.reseller_id))
      fail(404,'Transfer not found');
    return decorate(actor,row);
  }

  function history(actor,transferId) {
    const transfer=read(actor,transferId);
    const items=all(`SELECT p.id,p.transfer_id,p.kind,p.amount_cents,p.currency,p.method,p.reference,
      p.comment,p.created_at,o.name operator_name
      FROM reference_transfer_settlements p JOIN operators o ON o.id=p.operator_id
      WHERE transfer_id=? ORDER BY p.created_at DESC,p.rowid DESC`,transfer.id);
    return {transfer,items,total:items.length,history_available:transfer.funding_mode==='on_approval'};
  }

  // This path collects against a wallet movement that already committed. It
  // deliberately has no access to the wallet append or invoice payment APIs.
  function collect(actor,row,data,{full=false}={}) {
    if(!canCollect(row))fail(409,'Choose an approved, funded transfer with an unpaid balance');
    requireOpenReseller(row.from_reseller_id);
    requireOpenReseller(row.to_reseller_id);
    const amount=full?row.remaining_cents:integer(data.amount_cents,'Payment amount in cents',1);
    if(!full&&data.confirm_amount_cents!==amount)fail(400,'Confirm the exact payment amount in cents');
    if(data.currency!==undefined&&data.currency!==row.currency)fail(400,'Record the payment in the original transfer currency');
    if(amount>row.remaining_cents)fail(409,'Payment exceeds the remaining transfer amount');
    const receiptId=receipt(actor,row,{
      kind:'collection',request_id:data.request_id,amount_cents:amount,created_at:iso(),
      method:choice(data.method??'cash',methods,'transfer payment method'),
      reference:text(data.reference??'','Payment reference',160,true)||null,
      comment:text(data.comment??'','Payment comment',1000,true)
    });
    audit(actor,'Transfer payment recorded',`Transfer ${row.id}, receipt ${receiptId}, ${amount} ${row.currency} cents`,row.to_reseller_id??row.from_reseller_id);
    return {...read(actor,row.id),receipt_id:receiptId};
  }

  function pay(actor,transferId,data) {
    actorCheck(actor,!ctx.hasGrant?.(actor,'manage_transfer_settlements'));
    keys(data,['request_id','revision','amount_cents','confirm_amount_cents','currency','method','reference','comment']);
    return operation(actor,data.request_id,'transfer-payment',{transfer_id:transferId,...data},()=>{
      const row=read(actor,transferId);
      revision(data,row.revision);
      return collect(actor,row,data);
    });
  }

  return {policy,snapshot,decorate,read,history,collect,pay};
}
