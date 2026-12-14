import { createHmac } from 'node:crypto';

export const REFERENCE_REFILL_CANCEL_SCHEMA = `
CREATE TABLE reference_refill_cancellations(
 id TEXT PRIMARY KEY,invoice_id TEXT NOT NULL REFERENCES invoices(id),subscriber_id TEXT NOT NULL REFERENCES subscribers(id),operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL CHECK(length(request_id)=36),payload_hmac TEXT NOT NULL CHECK(length(payload_hmac)=64),is_receipt INTEGER NOT NULL CHECK(is_receipt IN (0,1)),receipt_id TEXT REFERENCES reference_refill_cancellations(id),result_json TEXT NOT NULL CHECK(json_valid(result_json)),created_at TEXT NOT NULL,
 UNIQUE(operator_id,request_id),CHECK((is_receipt=1 AND receipt_id IS NULL) OR (is_receipt=0 AND receipt_id IS NOT NULL))
);
CREATE UNIQUE INDEX reference_refill_one_receipt ON reference_refill_cancellations(invoice_id) WHERE is_receipt=1;
CREATE TRIGGER reference_refill_cancel_invoice_scope BEFORE INSERT ON reference_refill_cancellations
 WHEN NOT EXISTS(SELECT 1 FROM invoices i WHERE i.id=NEW.invoice_id AND i.subscriber_id=NEW.subscriber_id AND i.kind='refill')
 BEGIN SELECT RAISE(ABORT,'Refill cancellation invoice scope is invalid'); END;
CREATE TRIGGER reference_refill_cancel_alias_scope BEFORE INSERT ON reference_refill_cancellations
 WHEN NEW.is_receipt=0 AND NOT EXISTS(SELECT 1 FROM reference_refill_cancellations r WHERE r.id=NEW.receipt_id AND r.is_receipt=1 AND r.invoice_id=NEW.invoice_id AND r.subscriber_id=NEW.subscriber_id)
 BEGIN SELECT RAISE(ABORT,'Refill cancellation alias scope is invalid'); END;
CREATE TRIGGER reference_refill_cancel_immutable_update BEFORE UPDATE ON reference_refill_cancellations BEGIN SELECT RAISE(ABORT,'Refill cancellation history is immutable'); END;
CREATE TRIGGER reference_refill_cancel_immutable_delete BEFORE DELETE ON reference_refill_cancellations BEGIN SELECT RAISE(ABORT,'Refill cancellation history is immutable'); END;
`;

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ID=/^[A-Za-z0-9_-]{1,128}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value));
const canonical=value=>Array.isArray(value)?value.map(canonical):plain(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;

export function createReferenceRefillCancel(ctx) {
  const {db,tx,check,audit,randomId}=ctx;
  if(typeof ctx.operationKey!=='string'||!/^[a-f0-9]{64}$/i.test(ctx.operationKey))throw new Error('Refill cancellation operation key is missing or invalid');
  const key=Buffer.from(ctx.operationKey,'hex');
  const get=ctx.get??((sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;});
  const run=ctx.run??((sql,...args)=>db.prepare(sql).run(...args));
  const iso=ctx.iso??(()=>new Date().toISOString());
  const fail=(status,message)=>{if(ctx.fail)return ctx.fail(status,message);throw Object.assign(new Error(message),{status});};
  function actorNow(actor) {
    check(actor);
    const op=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);
    if(!op||op.status!=='active'||!['admin','reseller'].includes(op.role)||op.role!==actor.role||op.role==='reseller'&&op.reseller_id!==actor.reseller_id)fail(401,'Sign in to continue');
    if(op.role==='reseller'&&get('SELECT status FROM resellers WHERE id=?',op.reseller_id)?.status!=='active')fail(401,'Sign in to continue');
    const links=get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'");
    if(actor.read_only||links&&get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',op.id))fail(403,'Readonly accounts cannot cancel refills');
  }
  function ownedUser(actor,subscriberId) {
    actorNow(actor);
    const sub=get(`SELECT id,reseller_id FROM subscribers WHERE id=?${actor.role==='admin'?'':' AND reseller_id=?'}`,subscriberId,...(actor.role==='admin'?[]:[actor.reseller_id]));
    if(!sub)fail(404,'User not found');return sub;
  }
  function receiptResult(row) {
    let value;try{value=JSON.parse(row.result_json);}catch{throw new Error('Stored refill cancellation receipt is invalid');}
    const receiptId=row.is_receipt?row.id:row.receipt_id;
    if(!plain(value)||value.receipt_id!==receiptId||value.invoice_id!==row.invoice_id||value.subscriber_id!==row.subscriber_id||value.kind!=='refill'||value.status!=='cancelled'||value.cancelled!==true||value.refund_issued!==false||value.service_validity_unchanged!==true||value.measured_usage_unchanged!==true||typeof value.cancelled_at!=='string'||!Number.isFinite(Date.parse(value.cancelled_at))||typeof value.cancelled_by!=='string'||!ID.test(value.cancelled_by))throw new Error('Stored refill cancellation receipt is invalid');
    return {cancelled:true,receipt_id:receiptId,invoice_id:row.invoice_id,subscriber_id:row.subscriber_id,kind:'refill',status:'cancelled',cancelled_at:value.cancelled_at,cancelled_by:value.cancelled_by,refund_issued:false,service_validity_unchanged:true,measured_usage_unchanged:true};
  }
  function cancelRefill(actor,subscriberId,body) {
    actorNow(actor);
    if(typeof subscriberId!=='string'||!ID.test(subscriberId))fail(400,'A valid user ID is required');
    if(!plain(body)||Object.keys(body).some(name=>!['invoice_id','request_id'].includes(name)))fail(400,'Supply invoice_id and request_id only');
    if(typeof body.invoice_id!=='string'||!ID.test(body.invoice_id))fail(400,'A valid invoice ID is required');
    if(typeof body.request_id!=='string'||!UUID.test(body.request_id))fail(400,'A valid request UUID is required');
    const requestId=body.request_id.toLowerCase(),payload={operator_id:actor.id,subscriber_id:subscriberId,action:'cancel-refill',body:{invoice_id:body.invoice_id,request_id:requestId}};
    const hmac=createHmac('sha256',key).update('nexus-reference-refill-cancel-v1\0').update(JSON.stringify(canonical(payload))).digest('hex');
    return tx(()=>{
      const sub=ownedUser(actor,subscriberId),previous=get('SELECT * FROM reference_refill_cancellations WHERE operator_id=? AND request_id=?',actor.id,requestId);
      if(previous){if(previous.invoice_id!==body.invoice_id||previous.subscriber_id!==sub.id||previous.payload_hmac!==hmac)fail(409,'This request UUID was already used for a different refill cancellation');return receiptResult(previous);}
      const invoice=get('SELECT id,subscriber_id,kind,status FROM invoices WHERE id=? AND subscriber_id=?',body.invoice_id,sub.id);
      if(!invoice)fail(404,'Refill invoice not found');
      if(invoice.kind!=='refill')fail(409,'Only pending refill invoices can be cancelled');
      if(get('SELECT id FROM payments WHERE invoice_id=?',invoice.id)||get('SELECT invoice_id FROM policy_refill_credits WHERE invoice_id=?',invoice.id))fail(409,'A paid or credited refill cannot be cancelled');
      const existing=get('SELECT * FROM reference_refill_cancellations WHERE invoice_id=? AND is_receipt=1',invoice.id);
      if(invoice.status==='cancelled'){
        if(!existing)fail(409,'This invoice was cancelled outside this receipt workflow; reload its history');
        const result=receiptResult(existing);
        run('INSERT INTO reference_refill_cancellations VALUES(?,?,?,?,?,?,?,?,?,?)',randomId(),invoice.id,sub.id,actor.id,requestId,hmac,0,existing.id,JSON.stringify(result),iso());
        return result;
      }
      if(invoice.status!=='pending'||existing)fail(409,'Only pending refill invoices can be cancelled');
      const changed=run('UPDATE invoices SET status=\'cancelled\' WHERE id=? AND subscriber_id=? AND kind=\'refill\' AND status=\'pending\'',invoice.id,sub.id);
      if(Number(changed.changes)!==1)fail(409,'The refill invoice changed; reload before cancelling');
      const receiptId=randomId(),time=iso(),result={cancelled:true,receipt_id:receiptId,invoice_id:invoice.id,subscriber_id:sub.id,kind:'refill',status:'cancelled',cancelled_at:time,cancelled_by:actor.id,refund_issued:false,service_validity_unchanged:true,measured_usage_unchanged:true};
      audit(actor,'Pending refill cancelled',invoice.id,sub.reseller_id);
      run('INSERT INTO reference_refill_cancellations VALUES(?,?,?,?,?,?,?,?,?,?)',receiptId,invoice.id,sub.id,actor.id,requestId,hmac,1,null,JSON.stringify(result),time);
      return result;
    });
  }
  function handle({actor,method,path,body={}}) {
    const match=typeof path==='string'&&path.length<=512&&path.match(/^\/users\/([^/]+)\/actions\/cancel-refill$/);
    if(!match)return undefined;
    if(method!=='POST')fail(405,'Use POST to cancel a pending refill');
    let subscriberId;try{subscriberId=decodeURIComponent(match[1]);}catch{fail(400,'Invalid user ID encoding');}
    return {data:cancelRefill(actor,subscriberId,body)};
  }
  return {cancelRefill,handle};
}
