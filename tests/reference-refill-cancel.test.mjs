import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID,createHmac } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename,join,resolve,sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createService } from '../src/service.mjs';
import { transaction } from '../src/db.mjs';
import { randomId,hashPassword } from '../src/security.mjs';
import { createReferenceRefillCancel,REFERENCE_REFILL_CANCEL_SCHEMA } from '../src/reference-refill-cancel.mjs';

const operationKey='da'.repeat(32),canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
function fixture(t,dbPath){
  const s=createService({...(dbPath?{dbPath}:{}),encryptionKey:operationKey,adminEmail:'refill-cancel-admin',adminPassword:'RefillCancelAdminPassword!123',timezone:'UTC'});t.after(()=>{try{s.close();}catch{}});
  const db=s.db,get=(sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;},all=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>db.prepare(sql).run(...args);
  if(!get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_refill_cancellations'"))db.exec(REFERENCE_REFILL_CANCEL_SCHEMA);
  const actor=s.login('refill-cancel-admin','RefillCancelAdminPassword!123').actor,owners=[];
  for(let n=1;n<=2;n++){const row=s.createReseller(actor,{name:`Cancel partner ${n}`,email:`cancel-partner-${n}@example.test`,password:`CancelPartnerPassword${n}!`});owners.push(s.login(row.email,`CancelPartnerPassword${n}!`).actor);}
  const plan=s.createPlan(actor,{name:'Cancel refill plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000}),extras=s.getPlanExtras(actor,plan.id);extras.settings.refills=[{id:'cancel-package',name:'Cancelable extra quota',enabled:true,quota_mb:1,price_cents:200},{id:'other-package',name:'Other extra quota',enabled:true,quota_mb:2,price_cents:300}];s.updatePlanExtras(actor,plan.id,extras);
  const users=owners.map((who,n)=>{const sub=s.createSubscriber(who,{name:`Cancel fixture user ${n}`,username:`cancel-refill-user-${n}`,password:'SyntheticRefillPPPPassword',plan_id:plan.id}),invoice=s.listInvoices(who).find(row=>row.subscriber_id===sub.id);s.recordPayment(who,invoice.id,{amount_cents:invoice.amount_cents,reference:`CANCEL-SERVICE-PAID-${n}`});return sub;});
  const pending=s.createRefillInvoice(owners[0],{subscriber_id:users[0].id,refill_id:'cancel-package'}),state={auditFailure:false};
  const ctx={db,get,all,run,service:s,tx:work=>transaction(db,work),check:(who,admin)=>{if(!who||!['admin','reseller'].includes(who.role))throw Object.assign(new Error('Sign in'),{status:401});if(admin&&who.role!=='admin')throw Object.assign(new Error('Admin required'),{status:403});},audit:(who,action,detail,resellerId)=>{if(state.auditFailure)throw new Error('Synthetic cancellation audit failure');run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),who.id,resellerId??null,action,detail,new Date().toISOString());},iso:()=>new Date().toISOString(),randomId,operationKey};
  const api=createReferenceRefillCancel(ctx),cancel=(body={},who=owners[0],sub=users[0])=>api.cancelRefill(who,sub.id,{invoice_id:pending.id,request_id:randomUUID(),...body});
  return{s,db,get,all,run,actor,owners,plan,users,pending,ctx,api,state,cancel};
}
const snapshot=f=>Object.fromEntries(['subscribers','invoices','payments','daily_usage','policy_monthly_usage','policy_refill_credits','reference_wallet_accounts','reference_wallet_entries','reference_money_transfers','reference_refill_cancellations','audit'].map(name=>[name,f.all(`SELECT * FROM ${name} ORDER BY rowid`)]));

test('pending refill cancellation changes only invoice status and creates one immutable nonrefunding receipt',t=>{
  const f=fixture(t),invoice=f.get('SELECT * FROM invoices WHERE id=?',f.pending.id),before=snapshot(f),result=f.cancel();assert.equal(result.cancelled,true);assert.equal(result.status,'cancelled');assert.equal(result.refund_issued,false);assert.equal(result.service_validity_unchanged,true);assert.equal(result.measured_usage_unchanged,true);
  assert.deepEqual(f.get('SELECT * FROM invoices WHERE id=?',f.pending.id),{...invoice,status:'cancelled'});
  for(const name of['subscribers','payments','daily_usage','policy_monthly_usage','policy_refill_credits','reference_wallet_accounts','reference_wallet_entries','reference_money_transfers'])assert.deepEqual(snapshot(f)[name],before[name]);
  assert.equal(f.get('SELECT COUNT(*) n FROM reference_refill_cancellations WHERE invoice_id=? AND is_receipt=1',f.pending.id).n,1);assert.equal(f.get('SELECT COUNT(*) n FROM audit WHERE action=\'Pending refill cancelled\'').n,1);
  assert.throws(()=>f.run('UPDATE reference_refill_cancellations SET result_json=\'{}\''),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_refill_cancellations'),/immutable/);
});

test('same UUID and new UUID retries return the exact original receipt while consuming request aliases without new financial entries',t=>{
  const f=fixture(t),requestId=randomUUID(),result=f.cancel({request_id:requestId}),before=snapshot(f);assert.deepEqual(f.cancel({request_id:requestId.toUpperCase()}),result);assert.deepEqual(snapshot(f),before);
  const aliasId=randomUUID();assert.deepEqual(f.cancel({request_id:aliasId}),result);assert.equal(f.get('SELECT COUNT(*) n FROM reference_refill_cancellations WHERE invoice_id=? AND is_receipt=1',f.pending.id).n,1);assert.equal(f.get('SELECT COUNT(*) n FROM reference_refill_cancellations WHERE invoice_id=? AND is_receipt=0',f.pending.id).n,1);assert.equal(f.get('SELECT COUNT(*) n FROM audit WHERE action=\'Pending refill cancelled\'').n,1);
  const other=f.s.createRefillInvoice(f.owners[0],{subscriber_id:f.users[0].id,refill_id:'other-package'}),state=snapshot(f);assert.throws(()=>f.cancel({invoice_id:other.id,request_id:requestId}),{status:409});assert.throws(()=>f.cancel({invoice_id:other.id,request_id:aliasId}),{status:409});assert.deepEqual(snapshot(f),state);
  const row=f.get('SELECT * FROM reference_refill_cancellations WHERE operator_id=? AND request_id=?',f.owners[0].id,requestId),payload={operator_id:f.owners[0].id,subscriber_id:f.users[0].id,action:'cancel-refill',body:{invoice_id:f.pending.id,request_id:requestId}};
  assert.equal(row.payload_hmac,createHmac('sha256',Buffer.from(operationKey,'hex')).update('nexus-reference-refill-cancel-v1\0').update(JSON.stringify(canonical(payload))).digest('hex'));assert.ok(!JSON.stringify(row).includes(operationKey));
});

test('only an actual stored active operator and an owned user may cancel; readonly linkage cannot be forged away',t=>{
  const f=fixture(t),before=snapshot(f);assert.throws(()=>f.cancel({},f.owners[1]),{status:404});assert.throws(()=>f.cancel({},null),{status:401});assert.throws(()=>f.cancel({},{...f.owners[0],reseller_id:f.owners[1].reseller_id}),{status:401});assert.deepEqual(snapshot(f),before);
  const operatorId=randomId(),resourceId=randomId(),time=new Date().toISOString(),resellerId=f.owners[0].reseller_id;f.run('INSERT INTO operators VALUES(?,?,?,?,?,?,?,?)',operatorId,'reseller',resellerId,'readonly-cancel-fixture','Readonly cancel fixture',hashPassword('ReadonlyCancelPassword!123'),'active',time);f.run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,?,?,NULL)',resourceId,'readonly_user',resellerId,JSON.stringify({name:'Readonly cancel fixture',username:'readonly-cancel-fixture',reseller_ids:[resellerId],permission_group_ids:[],disabled:false}),1,f.actor.id,time,time);f.run('INSERT INTO reference_operator_access VALUES(?,?,?,?,?,?)',operatorId,resourceId,resellerId,f.actor.id,time,time);
  const linked={id:operatorId,role:'reseller',reseller_id:resellerId},linkedBefore=snapshot(f);assert.throws(()=>f.cancel({},linked),{status:403});assert.deepEqual(snapshot(f),linkedBefore);
  f.run('UPDATE operators SET status=\'suspended\' WHERE id=?',f.owners[0].id);assert.throws(()=>f.cancel(),{status:401});
});

test('paid/wrong-kind refills, pending invoices with payment or credit evidence, and unreceipted cancellation all fail unchanged',t=>{
  const f=fixture(t),service=f.s.createInvoice(f.owners[0],{subscriber_id:f.users[0].id}),before=snapshot(f);assert.throws(()=>f.cancel({invoice_id:service.id}),{status:409});assert.deepEqual(snapshot(f),before);
  f.s.recordPayment(f.owners[0],f.pending.id,{amount_cents:f.pending.amount_cents,reference:'CANCEL-PAID-REFILL'});const paid=snapshot(f);assert.throws(()=>f.cancel(),{status:409});assert.deepEqual(snapshot(f),paid);
  const pending=f.s.createRefillInvoice(f.owners[0],{subscriber_id:f.users[0].id,refill_id:'cancel-package'}),day=new Date().toISOString().slice(0,10);f.run('INSERT INTO policy_refill_credits VALUES(?,?,?,?,?,?)',pending.id,f.users[0].id,f.plan.id,day,1000,new Date().toISOString());const credited=snapshot(f);assert.throws(()=>f.cancel({invoice_id:pending.id}),{status:409});assert.deepEqual(snapshot(f),credited);
  const paidEvidence=f.s.createRefillInvoice(f.owners[0],{subscriber_id:f.users[0].id,refill_id:'other-package'});f.run('INSERT INTO payments VALUES(?,?,?,?,?,?)',randomId(),paidEvidence.id,paidEvidence.amount_cents,'INCONSISTENT-PENDING-PAYMENT',f.actor.id,new Date().toISOString());const inconsistent=snapshot(f);assert.throws(()=>f.cancel({invoice_id:paidEvidence.id}),{status:409});assert.deepEqual(snapshot(f),inconsistent);
});

test('cancellation blocks the actual core payment and permits a fresh pending refill invoice for the same package',t=>{
  const f=fixture(t),expiry=f.get('SELECT valid_until FROM subscribers WHERE id=?',f.users[0].id).valid_until;f.cancel();const before=snapshot(f);assert.throws(()=>f.s.recordPayment(f.owners[0],f.pending.id,{amount_cents:f.pending.amount_cents,reference:'CANCELLED-REFILL-MUST-NOT-PAY'}),{status:409});assert.deepEqual(snapshot(f),before);
  const next=f.s.createRefillInvoice(f.owners[0],{subscriber_id:f.users[0].id,refill_id:'cancel-package'});assert.notEqual(next.id,f.pending.id);assert.equal(next.status,'pending');f.s.recordPayment(f.owners[0],next.id,{amount_cents:next.amount_cents,reference:'NEW-REFILL-AFTER-CANCEL'});assert.equal(f.get('SELECT COUNT(*) n FROM policy_refill_credits WHERE invoice_id=?',f.pending.id).n,0);assert.equal(f.get('SELECT COUNT(*) n FROM policy_refill_credits WHERE invoice_id=?',next.id).n,1);assert.equal(f.get('SELECT valid_until FROM subscribers WHERE id=?',f.users[0].id).valid_until,expiry);
});

test('audit and receipt-write failures roll back invoice cancellation and all journals atomically',t=>{
  const f=fixture(t),before=snapshot(f);f.state.auditFailure=true;assert.throws(()=>f.cancel(),/Synthetic cancellation audit failure/);assert.deepEqual(snapshot(f),before);f.state.auditFailure=false;
  f.db.exec("CREATE TEMP TRIGGER fail_refill_cancel_receipt BEFORE INSERT ON reference_refill_cancellations WHEN NEW.is_receipt=1 BEGIN SELECT RAISE(ABORT,'Synthetic late receipt failure'); END;");assert.throws(()=>f.cancel(),/Synthetic late receipt failure/);assert.deepEqual(snapshot(f),before);f.db.exec('DROP TRIGGER fail_refill_cancel_receipt');assert.equal(f.cancel().status,'cancelled');
});

test('strict UUID/ID payloads and unknown fields cannot mutate state or invent an existing cancellation receipt',t=>{
  const f=fixture(t),before=snapshot(f);for(const request_id of['not-a-uuid','a'.repeat(32),null,42])assert.throws(()=>f.cancel({request_id}),{status:400});for(const invoice_id of['',null,42,'../../invoice'])assert.throws(()=>f.cancel({invoice_id}),{status:400});assert.throws(()=>f.cancel({path:'/etc/private'}),{status:400});assert.throws(()=>f.cancel({refund:true}),{status:400});assert.deepEqual(snapshot(f),before);
  f.run('UPDATE invoices SET status=\'cancelled\' WHERE id=?',f.pending.id);const cancelled=snapshot(f);assert.throws(()=>f.cancel(),{status:409});assert.deepEqual(snapshot(f),cancelled);
  assert.throws(()=>createReferenceRefillCancel({db:f.db}),/operation key is missing or invalid/);
});

test('database unique receipt and alias resource invariants prevent duplicate or cross-invoice receipt links',t=>{
  const f=fixture(t);f.cancel();const receipt=f.get('SELECT * FROM reference_refill_cancellations WHERE is_receipt=1'),other=f.s.createRefillInvoice(f.owners[0],{subscriber_id:f.users[0].id,refill_id:'other-package'});
  const insert=f.db.prepare('INSERT INTO reference_refill_cancellations VALUES(?,?,?,?,?,?,?,?,?,?)');assert.throws(()=>insert.run(randomId(),receipt.invoice_id,receipt.subscriber_id,receipt.operator_id,randomUUID(),receipt.payload_hmac,1,null,receipt.result_json,new Date().toISOString()),/UNIQUE constraint/);assert.throws(()=>insert.run(randomId(),other.id,receipt.subscriber_id,receipt.operator_id,randomUUID(),receipt.payload_hmac,0,receipt.id,receipt.result_json,new Date().toISOString()),/alias scope/);
});

const workerCode=`
import {parentPort,workerData} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
const [{createReferenceRefillCancel},{transaction},{randomId}]=await Promise.all([import(workerData.cancelUrl),import(workerData.dbUrl),import(workerData.securityUrl)]);
const db=new DatabaseSync(workerData.database);db.exec('PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000;');
const get=(sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;},run=(sql,...args)=>db.prepare(sql).run(...args);
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const api=createReferenceRefillCancel({db,get,run,tx:fn=>transaction(db,fn),check:actor=>{if(!actor)fail(401,'Sign in');},audit:(actor,action,detail,resellerId)=>run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),actor.id,resellerId,action,detail,new Date().toISOString()),randomId,operationKey:workerData.operationKey,fail});
parentPort.postMessage({ready:true});Atomics.wait(new Int32Array(workerData.gate),0,0);
try{const result=api.cancelRefill(workerData.actor,workerData.subscriberId,workerData.body);db.close();parentPort.postMessage({ok:true,result});}catch(error){db.close();parentPort.postMessage({ok:false,status:error.status??500,error:error.message});}
`;
test('independent SQLite connections serialize concurrent cancellation UUIDs into one receipt and exact retry results',{timeout:30000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),'nexus-refill-cancel-')),workers=[];let f;
  t.after(async()=>{await Promise.allSettled(workers.map(worker=>worker.terminate()));try{await f?.s.close();}catch{}const checked=resolve(directory);if(checked.startsWith(resolve(tmpdir())+sep)&&basename(checked).startsWith('nexus-refill-cancel-'))rmSync(checked,{recursive:true,force:true,maxRetries:3});});
  const database=join(directory,'concurrent.sqlite');f=fixture(t,database);
  async function race(invoice,requestIds){
    const gate=new SharedArrayBuffer(4),pending=requestIds.map(requestId=>{
      const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(workerCode)),{workerData:{database,actor:f.owners[0],subscriberId:f.users[0].id,body:{invoice_id:invoice.id,request_id:requestId},operationKey,gate,cancelUrl:new URL('../src/reference-refill-cancel.mjs',import.meta.url).href,dbUrl:new URL('../src/db.mjs',import.meta.url).href,securityUrl:new URL('../src/security.mjs',import.meta.url).href}});workers.push(worker);
      let readyResolve,readyReject,resultResolve,resultReject;const ready=new Promise((accept,reject)=>{readyResolve=accept;readyReject=reject;}),result=new Promise((accept,reject)=>{resultResolve=accept;resultReject=reject;});worker.on('message',message=>message.ready?readyResolve():resultResolve(message));worker.on('error',error=>{readyReject(error);resultReject(error);});return{ready,result};
    });
    await Promise.all(pending.map(item=>item.ready));Atomics.store(new Int32Array(gate),0,1);Atomics.notify(new Int32Array(gate),0,pending.length);const results=await Promise.all(pending.map(item=>item.result));assert.ok(results.every(result=>result.ok),JSON.stringify(results));assert.deepEqual(results[0].result,results[1].result);return results[0].result;
  }
  await race(f.pending,[randomUUID(),randomUUID()]);assert.equal(f.get('SELECT COUNT(*) n FROM reference_refill_cancellations WHERE invoice_id=? AND is_receipt=1',f.pending.id).n,1);assert.equal(f.get('SELECT COUNT(*) n FROM reference_refill_cancellations WHERE invoice_id=?',f.pending.id).n,2);
  const next=f.s.createRefillInvoice(f.owners[0],{subscriber_id:f.users[0].id,refill_id:'cancel-package'}),same=randomUUID();await race(next,[same,same]);assert.equal(f.get('SELECT COUNT(*) n FROM reference_refill_cancellations WHERE invoice_id=?',next.id).n,1);assert.equal(f.get('SELECT COUNT(*) n FROM audit WHERE action=\'Pending refill cancelled\'').n,2);assert.equal(f.get('SELECT COUNT(*) n FROM policy_refill_credits').n,0);assert.equal(f.get('SELECT COUNT(*) n FROM reference_wallet_entries').n,0);
});

test('the handler owns only the scoped POST action and returns the cancellation receipt',t=>{
  const f=fixture(t),path=`/users/${f.users[0].id}/actions/cancel-refill`,body={invoice_id:f.pending.id,request_id:randomUUID()};assert.equal(f.api.handle({actor:f.actor,method:'GET',path:'/not-this-module'}),undefined);assert.throws(()=>f.api.handle({actor:f.actor,method:'GET',path,body}),{status:405});assert.throws(()=>f.api.handle({actor:f.actor,method:'POST',path:'/users/%ZZ/actions/cancel-refill',body}),{status:400});const result=f.api.handle({actor:f.owners[0],method:'POST',path,body});assert.equal(result.data.invoice_id,f.pending.id);assert.equal(result.data.status,'cancelled');
});
