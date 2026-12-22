import {extendServiceTerm,refundedTerm,unusedServiceValue} from './billing-term.mjs';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const REFERENCE_REFUNDS_SCHEMA = `
CREATE TABLE reference_refunds(
 id TEXT PRIMARY KEY,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),invoice_id TEXT NOT NULL REFERENCES invoices(id),
 payment_id TEXT NOT NULL REFERENCES payments(id),operator_id TEXT NOT NULL REFERENCES operators(id),
 amount_cents INTEGER NOT NULL CHECK(typeof(amount_cents)='integer' AND amount_cents BETWEEN 1 AND 1000000000),
 currency TEXT NOT NULL CHECK(length(currency)=3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
 method TEXT NOT NULL CHECK(method IN ('manual_cash','original_wallet')),
 reference TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK(length(reference) BETWEEN 3 AND 160),
 reason TEXT NOT NULL CHECK(length(reason) BETWEEN 3 AND 1000),status TEXT NOT NULL CHECK(status='recorded'),
 keep_service INTEGER NOT NULL CHECK(keep_service=1),wallet_account_id TEXT REFERENCES reference_wallet_accounts(id),
 wallet_entry_id TEXT UNIQUE REFERENCES reference_wallet_entries(id),created_at TEXT NOT NULL,
 CHECK((method='manual_cash' AND wallet_account_id IS NULL AND wallet_entry_id IS NULL) OR (method='original_wallet' AND wallet_account_id IS NOT NULL AND wallet_entry_id IS NOT NULL))
);
CREATE INDEX reference_refunds_invoice ON reference_refunds(invoice_id,created_at);
CREATE INDEX reference_refunds_subscriber ON reference_refunds(subscriber_id,created_at);
CREATE TABLE reference_refund_operations(
 operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL CHECK(length(request_id)=36),
 subscriber_id TEXT NOT NULL REFERENCES subscribers(id),receipt_id TEXT NOT NULL UNIQUE REFERENCES reference_refunds(id),
 action TEXT NOT NULL CHECK(action='refund'),payload_hmac TEXT NOT NULL CHECK(length(payload_hmac)=64),
 result_json TEXT NOT NULL CHECK(json_valid(result_json)),created_at TEXT NOT NULL,PRIMARY KEY(operator_id,request_id)
);
CREATE TRIGGER reference_refunds_amount_guard BEFORE INSERT ON reference_refunds
 WHEN NOT EXISTS(
  SELECT 1 FROM invoices i JOIN payments p ON p.invoice_id=i.id JOIN operators o ON o.id=NEW.operator_id
  WHERE i.id=NEW.invoice_id AND i.subscriber_id=NEW.subscriber_id AND i.status='paid' AND p.id=NEW.payment_id
   AND i.currency=NEW.currency AND p.amount_cents=i.amount_cents AND p.amount_cents>0
   AND o.role='admin' AND o.status='active' AND NOT EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)
   AND NEW.amount_cents
    +COALESCE((SELECT SUM(r.amount_cents) FROM reference_refunds r WHERE r.invoice_id=i.id),0)
    +COALESCE((SELECT SUM(e.amount_cents) FROM reference_wallet_entries e WHERE e.invoice_id=i.id AND e.amount_cents>0
      AND e.id<>COALESCE(NEW.wallet_entry_id,'') AND NOT EXISTS(SELECT 1 FROM reference_refunds r WHERE r.wallet_entry_id=e.id)),0)
    <=p.amount_cents
 ) BEGIN SELECT RAISE(ABORT,'Refund exceeds the original payment or paid history is inconsistent'); END;
CREATE TRIGGER reference_refunds_original_wallet_guard BEFORE INSERT ON reference_refunds
 WHEN NEW.method='original_wallet' AND (
  (SELECT COUNT(*) FROM reference_wallet_entries d WHERE d.invoice_id=NEW.invoice_id AND d.type='invoice_payment')<>1
  OR NOT EXISTS(
   SELECT 1 FROM reference_wallet_entries d JOIN reference_wallet_accounts a ON a.id=d.account_id
    JOIN payments p ON p.id=NEW.payment_id JOIN reference_wallet_entries c ON c.id=NEW.wallet_entry_id
   WHERE d.invoice_id=NEW.invoice_id AND d.type='invoice_payment' AND d.amount_cents=-p.amount_cents
    AND a.id=NEW.wallet_account_id AND a.currency=NEW.currency
    AND c.account_id=a.id AND c.invoice_id=NEW.invoice_id AND c.type='refund' AND c.amount_cents=NEW.amount_cents
    AND c.operator_id=NEW.operator_id AND c.operation_id='reference-refund:'||NEW.id
  )
 ) BEGIN SELECT RAISE(ABORT,'Refund must credit the single original paying wallet'); END;
CREATE TRIGGER reference_refunds_no_update BEFORE UPDATE ON reference_refunds BEGIN SELECT RAISE(ABORT,'Refund receipts are immutable'); END;
CREATE TRIGGER reference_refunds_no_delete BEFORE DELETE ON reference_refunds BEGIN SELECT RAISE(ABORT,'Refund receipts must be retained'); END;
CREATE TRIGGER reference_refund_operations_no_update BEFORE UPDATE ON reference_refund_operations BEGIN SELECT RAISE(ABORT,'Refund operation history is immutable'); END;
CREATE TRIGGER reference_refund_operations_no_delete BEFORE DELETE ON reference_refund_operations BEGIN SELECT RAISE(ABORT,'Refund operation history must be retained'); END;
`;

// Keep the historical schema intact for databases upgrading through billing v23.
export function migrateGroupRefunds(db){
 const stored=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='reference_refunds_amount_guard'").get()?.sql;
 const original=REFERENCE_REFUNDS_SCHEMA.match(/^CREATE TRIGGER reference_refunds_amount_guard [\s\S]*? END;$/m)[0];
 const canonical=sql=>sql?.trim().replace(/;$/,'').replace(/\s+/g,' ');
 if(canonical(stored)!==canonical(original))return;
 const guard=original.replace("o.role='admin'",`(o.role='admin' OR (o.role='reseller' AND EXISTS(
    SELECT 1 FROM subscribers s JOIN resellers r ON r.id=s.reseller_id
    JOIN reference_reseller_profiles rp ON rp.reseller_id=r.id
    JOIN reference_resources g ON g.id=json_extract(rp.settings_json,'$.dashboard_group_id')
    JOIN json_each(g.payload_json,'$.permissions') perm
    WHERE s.id=i.subscriber_id AND r.id=o.reseller_id AND r.status='active'
     AND rp.deleted_at IS NULL AND g.deleted_at IS NULL AND g.kind='permission_group' AND perm.value='allow_refund'
     AND ((NEW.method='manual_cash' AND p.reference NOT LIKE 'wallet:%'
       AND EXISTS(SELECT 1 FROM operators orig WHERE orig.id=p.operator_id AND orig.role='reseller' AND orig.reseller_id=r.id)
       AND NOT EXISTS(SELECT 1 FROM reference_wallet_entries d WHERE d.invoice_id=i.id AND d.type='invoice_payment'))
      OR (NEW.method='original_wallet' AND EXISTS(
       SELECT 1 FROM reference_wallet_accounts w WHERE w.id=NEW.wallet_account_id AND
        ((w.owner_kind='subscriber' AND w.owner_id=s.id) OR (w.owner_kind='reseller' AND w.owner_id=r.id)
         OR (w.owner_kind='customer' AND EXISTS(SELECT 1 FROM reference_subscriber_profiles sp JOIN reference_customers c ON c.id=sp.customer_id
          WHERE sp.subscriber_id=s.id AND c.id=w.owner_id AND c.reseller_id=r.id AND c.deleted_at IS NULL))))))
   )))`);
 db.exec('BEGIN IMMEDIATE; DROP TRIGGER reference_refunds_amount_guard; '+guard+' COMMIT;');
}

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_MONEY=1000000000,MAX_BALANCE=9000000000000;
const HELP='Service refunds shorten expiry by the refunded share of billed days. Quota history is retained. Legacy financial receipts retain their original terms.';
const FIELDS=['invoice_id','amount_cents','confirm_amount_cents','method','reference','reason','keep_service','adjust_expiry','preview_token','request_id'];
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
const failDefault=(status,message)=>{throw Object.assign(new Error(message),{status});};

export function createReferenceRefunds(ctx){
 const {db,tx,check,audit,randomId,iso=()=>new Date().toISOString(),fail=failDefault}=ctx;
 if(typeof ctx.operationKey!=='string'||!/^[a-f0-9]{64}$/i.test(ctx.operationKey))throw new Error('Refund operation key is missing or invalid');
 const operationKey=Buffer.from(ctx.operationKey,'hex');
 const get=ctx.get??((sql,...args)=>db.prepare(sql).get(...args));
 const all=ctx.all??((sql,...args)=>db.prepare(sql).all(...args));
 const run=ctx.run??((sql,...args)=>db.prepare(sql).run(...args));
 function object(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.keys(value).some(key=>!allowed.includes(key)))fail(400,'Unsupported refund field');return value;}
 function identifier(value){if(typeof value!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value))fail(400,'Invalid refund record identifier');return value;}
 function text(value,label,min,max,multiline=false){if(typeof value!=='string'||value.trim().length<min||value.length>max||(multiline?/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/:/[\u0000-\u001f\u007f]/).test(value))fail(400,`${label} must contain ${min}–${max} characters`);return value.trim();}
 function actorNow(actor,write=false){
  check(actor);const current=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);
  if(!current||current.status!=='active')fail(401,'Sign in to continue');
  if(current.role!==actor.role||current.role==='reseller'&&current.reseller_id!==actor.reseller_id)fail(403,'Stored operator scope does not match this identity');
  if(!['admin','reseller'].includes(current.role)||current.role==='reseller'&&(!current.reseller_id||get('SELECT status FROM resellers WHERE id=?',current.reseller_id)?.status!=='active'))fail(401,'Sign in to continue');
  if(write&&((current.role!=='admin'&&!ctx.projectActor?.(current)?.navigation_permissions?.includes('allow_refund'))||actor.read_only===true||get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',current.id)))fail(403,'Allow Refund permission is required');
  return current;
 }
 function scopedUser(actor,subscriberId){const row=get(`SELECT id,reseller_id FROM subscribers WHERE id=?${actor.role==='admin'?'':' AND reseller_id=?'}`,identifier(subscriberId),...(actor.role==='admin'?[]:[actor.reseller_id]));if(!row)fail(404,'User not found');return row;}
 function data(body){object(body,FIELDS);identifier(body.invoice_id);if(!Number.isSafeInteger(body.amount_cents)||body.amount_cents<1||body.amount_cents>MAX_MONEY||body.confirm_amount_cents!==body.amount_cents)fail(400,'Confirm the exact positive integer refund amount in cents');if(!['manual_cash','original_wallet'].includes(body.method))fail(400,'Choose manual_cash or original_wallet');if(body.adjust_expiry===true?Object.hasOwn(body,'keep_service'):body.keep_service!==true||Object.hasOwn(body,'adjust_expiry'))fail(400,'Confirm refund terms');if(typeof body.request_id!=='string'||!UUID.test(body.request_id))fail(400,'Use a canonical lowercase UUID request_id');return {...body,reference:text(body.reference,'Refund reference',3,160),reason:text(body.reason,'Refund reason',3,1000,true)};}
 function publicReceipt(row){const change=get('SELECT before_expiry,after_expiry,days_removed FROM refund_expiry_changes WHERE receipt_id=?',row.id);return {id:row.id,subscriber_id:row.subscriber_id,invoice_id:row.invoice_id,payment_id:row.payment_id,amount_cents:row.amount_cents,currency:row.currency,method:row.method,reference:row.reference,reason:row.reason,status:'recorded',keep_service:!change,...change,recorded_by:row.operator_id,created_at:row.created_at,wallet_entry_id:row.wallet_entry_id??null,wallet_credit_recorded:row.method==='original_wallet',cash_return_recording_only:row.method==='manual_cash',external_delivery:false,service_cancellation:false,help:HELP};}

 function expiryChange(invoice,returned,amount){
  if(invoice.kind!=='service')return null;
  const sub=get('SELECT valid_until,plan_id FROM subscribers WHERE id=?',invoice.subscriber_id);
  const terms=invoice.billing_terms_json?JSON.parse(invoice.billing_terms_json):{unit:'day',count:invoice.cycle_days};
  const saved=get('SELECT * FROM service_payment_periods WHERE invoice_id=?',invoice.id);
  const prior=get('SELECT * FROM refund_expiry_changes WHERE invoice_id=? ORDER BY refunded_cents DESC LIMIT 1',invoice.id);
  const conflict=()=>fail(409,'Cannot verify the original service period or expiry has changed. Review the latest payment before refunding.');
  if(sub.plan_id!==invoice.plan_id||!sub.valid_until||(prior?.refunded_cents??0)!==returned)conflict();
  if(get("SELECT 1 FROM invoices WHERE subscriber_id=? AND kind='service' AND status='paid' AND id<>? AND (paid_at>? OR (paid_at=? AND seq>?)) LIMIT 1",invoice.subscriber_id,invoice.id,invoice.paid_at,invoice.paid_at,invoice.seq))conflict();
  // Older payments have no saved start. Only accept a verifiable period end.
  let start=saved?.starts_at??invoice.paid_at;
  if(!Number.isFinite(Date.parse(start)))conflict();
  let end=saved?.ends_at??terms.period_end;
  if(!end){
   const expected=extendServiceTerm(start,terms);
   const original=prior?get('SELECT before_expiry FROM refund_expiry_changes WHERE invoice_id=? ORDER BY refunded_cents LIMIT 1',invoice.id).before_expiry:sub.valid_until;
   if(!(Math.abs(Date.parse(expected)-Date.parse(original))<=1000))conflict();
   end=original;
   if(terms.unit==='day')start=new Date(Date.parse(end)-terms.count*86400000).toISOString();
  }
  if(sub.valid_until!==(prior?prior.after_expiry:end)||!(Date.parse(end)>Date.parse(start)))conflict();
  const total=returned+amount;
  const next=refundedTerm(terms,start,end,invoice.amount_cents,total);
  const past=refundedTerm(terms,start,end,invoice.amount_cents,returned);
  const after=total===invoice.amount_cents?(saved?saved.previous_expiry:start):next.expiry;
  if(after!==null&&!(Date.parse(after)<=Date.parse(sub.valid_until)))conflict();
  return {before:sub.valid_until,after,days:next.removed-past.removed,total,billed_days:next.days};
 }
 function previewToken(actor,invoice,returned,amount,change){
  return createHmac('sha256',operationKey).update('refund-preview-v1').update(JSON.stringify([
   actor.id,invoice.subscriber_id,invoice.id,invoice.amount_cents,returned,amount,change
  ])).digest('hex');
 }
 function preview(actor,sub,query){
  object(query,['invoice_id','amount_cents']);
  const amount=Number(query.amount_cents);
  if(!/^[1-9][0-9]{0,9}$/.test(String(query.amount_cents))||!Number.isSafeInteger(amount)||amount>MAX_MONEY)fail(400,'Enter a valid refund amount');
  const invoice=get("SELECT * FROM invoices WHERE id=? AND subscriber_id=? AND status='paid'",identifier(query.invoice_id),sub.id);
  if(!invoice)fail(404,'Paid invoice not found for this user');
  const payment=get('SELECT * FROM payments WHERE invoice_id=?',invoice.id);
  if(!payment||payment.amount_cents!==invoice.amount_cents)fail(409,'Payment requires review');
  if(actor.role==='reseller'&&!originalMethod(actor,sub,invoice,payment))fail(403,'Original payment required');
  const returned=alreadyReturned(invoice);
  if(returned+amount>invoice.amount_cents)fail(409,'Refund exceeds the remaining payment');
  const change=expiryChange(invoice,returned,amount);
  return {data:{amount_cents:amount,days_removed:change?.days??0,before_expiry:change?.before??null,
   after_expiry:change?.after??null,changes_expiry:!!change,preview_token:previewToken(actor,invoice,returned,amount,change)}};
 }
 function alreadyReturned(invoice){
  const native=get('SELECT COALESCE(SUM(amount_cents),0) total FROM reference_refunds WHERE invoice_id=?',invoice.id).total;
  const outside=all('SELECT e.amount_cents,a.currency FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id WHERE e.invoice_id=? AND e.amount_cents>0 AND NOT EXISTS(SELECT 1 FROM reference_refunds r WHERE r.wallet_entry_id=e.id)',invoice.id);
  let total=native;for(const row of outside){if(row.currency!==invoice.currency||!Number.isSafeInteger(row.amount_cents)||row.amount_cents<1)fail(409,'Existing invoice-linked wallet returns require review');total+=row.amount_cents;}
  if(!Number.isSafeInteger(total)||total<0)fail(409,'Refund history requires review');return total;
 }
 function originalMethod(current,sub,invoice,payment){
  const debits=all("SELECT e.amount_cents,a.owner_kind,a.owner_id,a.currency FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id WHERE e.invoice_id=? AND e.type='invoice_payment'",invoice.id);
  if(!debits.length){
   if(payment.reference.startsWith('wallet:'))return null;
   return get("SELECT id FROM operators WHERE id=? AND role='reseller' AND reseller_id=?",payment.operator_id,current.reseller_id)?'manual_cash':null;
  }
  const [wallet]=debits;
  if(debits.length!==1||wallet.currency!==invoice.currency||wallet.amount_cents!==-payment.amount_cents)return null;
  const owned=wallet.owner_kind==='reseller'?wallet.owner_id===current.reseller_id:
   wallet.owner_kind==='subscriber'?wallet.owner_id===sub.id:
   wallet.owner_kind==='customer'&&get('SELECT c.id FROM reference_customers c JOIN reference_subscriber_profiles p ON p.customer_id=c.id WHERE p.subscriber_id=? AND c.id=? AND c.reseller_id=? AND c.deleted_at IS NULL',sub.id,wallet.owner_id,current.reseller_id);
  return owned?'original_wallet':null;
 }
 function automaticQuote(current,sub,at){
  const instant=Date.parse(at);
  if(typeof at!=='string'||!Number.isFinite(instant)||instant>Date.now()||Date.now()-instant>120000)
   fail(409,'Refund preview expired. Reopen Refund for a fresh calculation.');
  const invoice=get("SELECT * FROM invoices WHERE subscriber_id=? AND kind='service' AND status='paid' ORDER BY paid_at DESC,seq DESC LIMIT 1",sub.id);
  if(!invoice||invoice.amount_cents<=0)fail(409,'No paid service period is available for a refund.');
  const payment=get('SELECT * FROM payments WHERE invoice_id=?',invoice.id);
  if(!payment||payment.amount_cents!==invoice.amount_cents)fail(409,'Payment requires review');
  const debit=get("SELECT e.account_id,a.owner_kind FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id WHERE e.invoice_id=? AND e.type='invoice_payment'",invoice.id);
  const method=debit?'original_wallet':'manual_cash';
  if(!debit&&payment.reference.startsWith('wallet:'))fail(409,'Original wallet payment requires review.');
  if(current.role==='reseller'&&originalMethod(current,sub,invoice,payment)!==method)fail(403,'Original payment required');
  const returned=alreadyReturned(invoice),remaining=invoice.amount_cents-returned;
  if(remaining<=0)fail(409,'This payment has already been returned.');
  const term=expiryChange(invoice,returned,remaining);
  const start=get('SELECT starts_at FROM service_payment_periods WHERE invoice_id=?',invoice.id)?.starts_at;
  if(start&&Date.parse(start)>instant)fail(409,'A future prepaid period requires review. No service was changed.');
  if(!(Date.parse(term.before)>Date.now()))fail(409,'There is no unused service time to refund.');
  const terms=invoice.billing_terms_json?JSON.parse(invoice.billing_terms_json):{unit:'day'};
  const unused=unusedServiceValue(terms,at,term.before,term.billed_days,invoice.amount_cents,returned);
  if(!unused.amount)fail(409,'Unused service is worth less than one refundable cent.');
  const schedule=get('SELECT revision FROM auto_recharge WHERE subscriber_id=? AND enabled=1',sub.id);
  const quote={invoice_id:invoice.id,number:'INV-'+String(invoice.seq).padStart(6,'0'),currency:invoice.currency,
   method,destination:debit?.owner_kind??'cash',paid_cents:invoice.amount_cents,returned_cents:returned,
   billed_days:term.billed_days,amount_cents:unused.amount,days_removed:unused.days,
   before_expiry:term.before,after_expiry:at,cancels_auto_recharge:!!schedule};
  return {...quote,preview_token:previewToken(current,invoice,returned,unused.amount,[quote,sub.reseller_id,payment.id,debit?.account_id,schedule?.revision])};
 }
 function recordRefund(actor,subscriberId,body){
  const operator=actorNow(actor,true),uid=identifier(subscriberId),automatic=body?.automatic===true;
  if(automatic){
   object(body,['automatic','request_id','quoted_at','preview_token']);
   if(typeof body.request_id!=='string'||!UUID.test(body.request_id)||typeof body.preview_token!=='string'||typeof body.quoted_at!=='string')fail(400,'A valid refund preview is required.');
  }
  const input=automatic?{request_id:body.request_id}:data(body);
  const hmac=createHmac('sha256',operationKey).update('nexus-reference-refunds-v1\0').update(JSON.stringify(stable({operator_id:operator.id,subscriber_id:uid,action:'refund',body}))).digest('hex');
  return tx(()=>{
   // Revalidate stored authorization inside the same write transaction.
   const current=actorNow(actor,true),sub=scopedUser(current,uid);
   const prior=get('SELECT * FROM reference_refund_operations WHERE operator_id=? AND request_id=?',current.id,input.request_id);
   if(prior){if(prior.subscriber_id!==uid||!timingSafeEqual(Buffer.from(prior.payload_hmac,'hex'),Buffer.from(hmac,'hex')))fail(409,'This request_id was used for a different refund payload');return {data:JSON.parse(prior.result_json),status:200};}
   const quote=automatic?automaticQuote(current,sub,body.quoted_at):null;
   if(quote){
    if(quote.preview_token!==body.preview_token)fail(409,'Refund details changed. Reopen Refund before confirming.');
    Object.assign(input,{invoice_id:quote.invoice_id,amount_cents:quote.amount_cents,method:quote.method,
     adjust_expiry:true,reference:'AUTO-'+input.request_id,reason:'Unused service through '+quote.before_expiry});
   }
   const invoice=get('SELECT * FROM invoices WHERE id=? AND subscriber_id=?',input.invoice_id,sub.id);if(!invoice)fail(404,'Paid invoice not found for this user');
   const payment=get('SELECT * FROM payments WHERE invoice_id=?',invoice.id);
   if(invoice.status!=='paid'||!payment||!Number.isSafeInteger(payment.amount_cents)||payment.amount_cents<1||payment.amount_cents!==invoice.amount_cents||!/^[A-Z]{3}$/.test(invoice.currency))fail(409,'Refund requires a paid invoice with a consistent actual payment');
   if(current.role==='reseller'&&originalMethod(current,sub,invoice,payment)!==input.method)fail(403,'Choose the original payment method for a payment in your reseller account');
   if(get('SELECT id FROM reference_refunds WHERE reference=? COLLATE NOCASE',input.reference))fail(409,'This human refund reference has already been recorded');
   const returned=alreadyReturned(invoice);if(returned+input.amount_cents>payment.amount_cents)fail(409,'Refund would exceed the unreturned portion of the original payment');
   const change=quote?{before:quote.before_expiry,after:quote.after_expiry,days:quote.days_removed,total:returned+input.amount_cents}:input.adjust_expiry?expiryChange(invoice,returned,input.amount_cents):null;
   if(Object.hasOwn(input,'preview_token')&&(!input.adjust_expiry||input.preview_token!==previewToken(current,invoice,returned,input.amount_cents,change)))
    fail(409,'The refund preview changed. Re-enter the amount and review the new expiry.');
   const receiptId=randomId(),created=iso();let account=null,entryId=null;
   if(input.method==='original_wallet'){
    const debits=all("SELECT e.*,a.currency FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id WHERE e.invoice_id=? AND e.type='invoice_payment'",invoice.id);
    if(debits.length!==1||debits[0].amount_cents!==-payment.amount_cents||debits[0].currency!==invoice.currency)fail(409,'There is no single matching original paying wallet debit');
    account=get('SELECT * FROM reference_wallet_accounts WHERE id=?',debits[0].account_id);if(!account||account.currency!==invoice.currency)fail(409,'Original wallet account requires review');
    const balance=get('SELECT COALESCE(SUM(amount_cents),0) total FROM reference_wallet_entries WHERE account_id=?',account.id).total,next=balance+input.amount_cents;
    if(!Number.isSafeInteger(balance)||balance<(account.owner_kind==='reseller'?-MAX_MONEY:0)||balance>MAX_BALANCE||!Number.isSafeInteger(next)||next>MAX_BALANCE)fail(409,'Original wallet balance would exceed its supported bound');
    entryId=randomId();run('INSERT INTO reference_wallet_entries(id,account_id,amount_cents,balance_after_cents,type,operation_id,transfer_id,invoice_id,note,operator_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',entryId,account.id,input.amount_cents,next,'refund','reference-refund:'+receiptId,null,invoice.id,'Refund receipt '+receiptId,current.id,created);
    run('UPDATE reference_wallet_accounts SET revision=revision+1 WHERE id=?',account.id);
   }
   run('INSERT INTO reference_refunds(id,subscriber_id,invoice_id,payment_id,operator_id,amount_cents,currency,method,reference,reason,status,keep_service,wallet_account_id,wallet_entry_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',receiptId,sub.id,invoice.id,payment.id,current.id,input.amount_cents,invoice.currency,input.method,input.reference,input.reason,'recorded',1,account?.id??null,entryId,created);
   if(input.adjust_expiry){

    if(change){
     run('INSERT INTO refund_expiry_changes VALUES(?,?,?,?,?,?)',receiptId,invoice.id,change.before,change.after,change.days,change.total);
     if(run('UPDATE subscribers SET valid_until=? WHERE id=? AND valid_until=?',change.after,uid,change.before).changes!==1)fail(409,'Expiry changed during refund');
    }
   }
   if(quote?.cancels_auto_recharge){
    run("UPDATE auto_recharge SET enabled=0,next_at=NULL,revision=revision+1,last_status='disabled',updated_at=? WHERE subscriber_id=? AND enabled=1",created,uid);
    audit(current,'Automatic recharge disabled','Service refund '+receiptId,sub.reseller_id);
   }
   ctx.commissionRefund?.({actor:current,invoice,sub,receiptId,amount_cents:input.amount_cents});
   const result=publicReceipt(get('SELECT * FROM reference_refunds WHERE id=?',receiptId));
   audit(current,input.method==='manual_cash'?'Manual cash-return receipt recorded':'Original wallet refund recorded',`Receipt ${receiptId}; ${input.amount_cents} ${invoice.currency} cents; expiry ${result.keep_service?'unchanged':result.after_expiry??'cleared'}`,sub.reseller_id);
   run('INSERT INTO reference_refund_operations VALUES(?,?,?,?,?,?,?,?)',current.id,input.request_id,sub.id,receiptId,'refund',hmac,JSON.stringify(result),created);
   return {data:result,status:201};
  });
 }
 function listRefunds(actor,subscriberId=null,query={}){
  const current=actorNow(actor);object(query,['subscriber_id','invoice_id','from','to','page','page_size']);
  if(subscriberId!==null)scopedUser(current,subscriberId);if(query.subscriber_id!==undefined){identifier(query.subscriber_id);scopedUser(current,query.subscriber_id);if(subscriberId!==null&&query.subscriber_id!==subscriberId)fail(400,'Subscriber filter does not match the route');subscriberId=query.subscriber_id;}
  const where=[],args=[];if(current.role==='reseller'){where.push('s.reseller_id=?');args.push(current.reseller_id);}if(subscriberId!==null){where.push('r.subscriber_id=?');args.push(identifier(subscriberId));}if(query.invoice_id!==undefined){where.push('r.invoice_id=?');args.push(identifier(query.invoice_id));}
  for(const [key,operator]of [['from','>='],['to','<=']])if(query[key]!==undefined){const value=query[key];if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)fail(400,'Use a valid YYYY-MM-DD refund date filter');where.push(`r.created_at${operator}?`);args.push(value+(key==='from'?'T00:00:00.000Z':'T23:59:59.999Z'));}
  function number(value,fallback,min,max){if(value===undefined)return fallback;if(typeof value!=='string'||!/^\d{1,6}$/.test(value)||Number(value)<min||Number(value)>max)fail(400,'Invalid refund pagination');return Number(value);}
  const page=number(query.page,1,1,100000),pageSize=number(query.page_size,100,1,500),scope=where.length?' WHERE '+where.join(' AND '):'',base=' FROM reference_refunds r JOIN subscribers s ON s.id=r.subscriber_id';
  const total=get('SELECT COUNT(*) total'+base+scope,...args).total,items=all('SELECT r.*'+base+scope+' ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?',...args,pageSize,(page-1)*pageSize).map(publicReceipt);
  const totals=all('SELECT r.currency,SUM(r.amount_cents) amount_cents'+base+scope+' GROUP BY r.currency ORDER BY r.currency',...args);
  return {items,total,page,page_size:pageSize,totals_by_currency:totals,service_kept:items.every(row=>row.keep_service),external_delivery:false,help:HELP};
 }
 function handle({actor,method,path,body={},query={}}){
  if(typeof path!=='string'||path.length>512)return undefined;const action=path.match(/^\/users\/([^/]+)\/actions\/refund$/),list=path.match(/^\/users\/([^/]+)\/refunds$/);
  const choices=path.match(/^\/users\/([^/]+)\/refund-options$/);
  if(choices){
   if(method!=='GET')fail(405,'Use GET for refund options');
   const current=actorNow(actor,true),sub=scopedUser(current,choices[1]);
   if(query.automatic==='1'){object(query,['automatic']);return {data:automaticQuote(current,sub,new Date(Date.now()).toISOString())};}
   if(Object.keys(query).length)return preview(current,sub,query);

   const items=[];
   for(const invoice of all("SELECT id,printf('INV-%06d',seq) AS number,amount_cents,currency,kind FROM invoices WHERE subscriber_id=? AND status='paid' AND amount_cents>0 ORDER BY created_at DESC",sub.id)){
    const payment=get('SELECT * FROM payments WHERE invoice_id=?',invoice.id);
    if(!payment||payment.amount_cents!==invoice.amount_cents)continue;
    const method=current.role==='admin'?'manual_cash':originalMethod(current,sub,invoice,payment);
    if(!method)continue;
    const remaining=payment.amount_cents-alreadyReturned(invoice);
    if(remaining>0){
     let billed_days=null,blocked='';
     if(invoice.kind==='service'){
      try{
       const paid=get('SELECT * FROM invoices WHERE id=?',invoice.id);
       billed_days=expiryChange(paid,payment.amount_cents-remaining,remaining).billed_days;
      }catch(error){if(![400,409].includes(error.status))throw error;blocked=error.message;}
     }
     items.push({...invoice,method,remaining,billed_days,blocked});
    }
   }
   return {data:{items}};
  }
  if(action){if(method!=='POST')fail(405,'Use POST to record a refund');object(query,[]);return recordRefund(actor,action[1],body);}
  if(list||path==='/reports/refunds'){if(method!=='GET')fail(405,'Use GET for refund receipts');return {data:listRefunds(actor,list?.[1]??null,query)};}
  return undefined;
 }
 return {recordRefund,listRefunds,handle};
}
