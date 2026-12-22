import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { createService } from '../src/service.mjs';
import { transaction } from '../src/db.mjs';
import { randomId } from '../src/security.mjs';
import { createReferenceRefunds, REFERENCE_REFUNDS_SCHEMA } from '../src/reference-refunds.mjs';

const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
function fixture(t,{payer='cash',paid=true,file=false}={}){
 let directory;const temporary=realpathSync(tmpdir());if(file)directory=mkdtempSync(join(temporary,'nexus-refunds-'));
 const dbPath=file?join(directory,'application.sqlite'):':memory:',operationKey=randomBytes(32).toString('hex');
 const s=createService({dbPath,encryptionKey:operationKey,timezone:'UTC',adminEmail:'refund-fixture-admin',adminPassword:'SyntheticRefundAdmin!123'});
 t.after(async()=>{await s.close();if(directory){const checked=realpathSync(directory);if(dirname(checked)!==temporary||!basename(checked).startsWith('nexus-refunds-')||checked!==resolve(directory))throw new Error('Refusing unsafe refund test cleanup');rmSync(checked,{recursive:true,force:true,maxRetries:3});}});
 const admin=s.login('refund-fixture-admin','SyntheticRefundAdmin!123').actor;
 if(!s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_refunds'").get())s.db.exec(REFERENCE_REFUNDS_SCHEMA);
 const partners=[];for(let number=1;number<=2;number++){const password=`SyntheticRefundPartner${number}!`,row=s.createReseller(admin,{name:`Refund partner ${number}`,email:`refund-partner-${number}@example.test`,password});partners.push(s.login(row.email,password).actor);}
 const plan=s.createPlan(admin,{name:'Refund fixture plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const sub=s.createSubscriber(admin,{name:'Refund fixture subscriber',username:'refund-fixture-user',password:'SyntheticRefundPPP!123',plan_id:plan.id,reseller_id:partners[0].reseller_id});
 const db=s.db,get=(sql,...args)=>db.prepare(sql).get(...args),all=(sql,...args)=>db.prepare(sql).all(...args),run=(sql,...args)=>db.prepare(sql).run(...args);
 const ref=(method,path,body={},actor=admin)=>{const response=s.referenceRequest({actor,method,path,body,query:{}});assert.equal(typeof response?.then,'undefined','Non-system reference setup remains synchronous');assert.ok(response);return response.data;};
 const invoice=s.listInvoices(admin,Date.now(),sub.id)[0];let customer=null,account=null;
 if(paid&&payer!=='cash'){
  if(payer==='customer'){customer=ref('POST','/customers',{name:'Original paying customer',reseller_id:partners[0].reseller_id});ref('PATCH',`/users/${sub.id}`,{revision:0,customer_id:customer.id});}
  const ownerKind=customer?'customer':'subscriber',ownerId=customer?.id??sub.id;
  ref('POST','/money/wallet',{owner_kind:ownerKind,owner_id:ownerId,direction:'add',amount_cents:1000,confirm_amount_cents:1000,currency:'USD',request_id:randomUUID()});
  ref('POST','/money/wallet/pay-invoice',{owner_kind:ownerKind,owner_id:ownerId,invoice_id:invoice.id,request_id:randomUUID()});
  account=get('SELECT * FROM reference_wallet_accounts WHERE owner_kind=? AND owner_id=? AND currency=?',ownerKind,ownerId,'USD');
 }else if(paid)s.recordPayment(admin,invoice.id,{amount_cents:1000,reference:'SYNTHETIC-ORIGINAL-PAYMENT'});
 const day=new Date().toISOString().slice(0,10);run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',sub.id,day,3456,789);run('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)',sub.id,day.slice(0,7),4567);
 const state={failAudit:false},fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
 const ctx={db,get,all,run,tx:work=>transaction(db,work),check:(actor,administrator=false)=>{if(!actor||!['admin','reseller'].includes(actor.role))fail(401,'Sign in');if(administrator&&actor.role!=='admin')fail(403,'Admin required');},audit:(actor,action,detail,resellerId)=>{if(state.failAudit)throw new Error('Synthetic audit failure');run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),actor.id,resellerId??actor.reseller_id??null,action,detail,new Date().toISOString());},randomId,iso:()=>new Date().toISOString(),operationKey,fail};
 const refunds=createReferenceRefunds(ctx);
 const body=(amount=300,extra={})=>({invoice_id:invoice.id,amount_cents:amount,confirm_amount_cents:amount,method:payer==='cash'?'manual_cash':'original_wallet',reference:'RETURN-'+randomUUID(),reason:'Synthetic operator-confirmed refund',keep_service:true,request_id:randomUUID(),...extra});
 const history=()=>Object.fromEntries(['subscribers','invoices','payments','daily_usage','policy_monthly_usage','policy_refill_credits','reference_manual_daily_credits','reference_manual_monthly_baselines','plans','plan_policies','sessions','coa_actions'].map(table=>[table,all(`SELECT * FROM "${table}" ORDER BY rowid`).map(row=>({...row}))]));
 const balance=()=>account?get('SELECT COALESCE(SUM(amount_cents),0) total FROM reference_wallet_entries WHERE account_id=?',account.id).total:null;
 return {s,db,dbPath,operationKey,ctx,get,all,run,ref,admin,partners,plan,sub,invoice,customer,account,state,refunds,body,history,balance};
}

test('manual cash receipts are partial, HMAC-idempotent and preserve all issued billing/service/usage history',t=>{
 const f=fixture(t),before=f.history(),body=f.body(300),audit=f.get('SELECT COUNT(*) n FROM audit').n;
 const first=f.refunds.recordRefund(f.admin,f.sub.id,body);assert.equal(first.status,201);assert.equal(first.data.status,'recorded');assert.equal(first.data.keep_service,true);assert.equal(first.data.cash_return_recording_only,true);assert.equal(first.data.external_delivery,false);assert.equal(first.data.service_cancellation,false);assert.equal(first.data.wallet_entry_id,null);
 assert.deepEqual(f.refunds.recordRefund(f.admin,f.sub.id,{...body}),{data:first.data,status:200});assert.equal(f.get('SELECT COUNT(*) n FROM reference_refunds').n,1);assert.equal(f.get('SELECT COUNT(*) n FROM audit').n,audit+1);
 const operation=f.get('SELECT * FROM reference_refund_operations WHERE request_id=?',body.request_id),expected=createHmac('sha256',Buffer.from(f.operationKey,'hex')).update('nexus-reference-refunds-v1\0').update(JSON.stringify(canonical({operator_id:f.admin.id,subscriber_id:f.sub.id,action:'refund',body}))).digest('hex');assert.equal(operation.payload_hmac,expected);
 assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,{...body,amount_cents:400,confirm_amount_cents:400}),{status:409});
 assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,{...body,request_id:randomUUID(),reference:body.reference.toLowerCase()}),{status:409});
 f.refunds.recordRefund(f.admin,f.sub.id,f.body(700));assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,f.body(1)),{status:409});assert.equal(f.get('SELECT SUM(amount_cents) total FROM reference_refunds').total,1000);assert.deepEqual(f.history(),before);
 assert.equal(f.get('SELECT COUNT(*) n FROM reference_wallet_entries').n,0,'Cash recording does not manufacture wallet or external delivery');
});

test('paid history, exact acknowledgements and strict payload validation are required',t=>{
 const f=fixture(t),valid=f.body();
 for(const patch of [{amount_cents:0,confirm_amount_cents:0},{amount_cents:1.2,confirm_amount_cents:1.2},{confirm_amount_cents:1},{method:'external_card'},{keep_service:false},{keep_service:undefined},{request_id:'not-a-uuid'},{request_id:randomUUID().toUpperCase()},{wallet_account_id:'arbitrary-target'},{reference:'bad\nreference'},{reason:''}])assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,{...valid,...patch}),{status:400});
 assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,f.body(1001)),{status:409});
 const unpaid=fixture(t,{paid:false});assert.throws(()=>unpaid.refunds.recordRefund(unpaid.admin,unpaid.sub.id,unpaid.body()),{status:409});
 const other=f.s.createSubscriber(f.admin,{name:'Other refund subscriber',username:'other-refund-user',password:'SyntheticOtherPPP!123',plan_id:f.plan.id,reseller_id:f.partners[1].reseller_id});
 assert.throws(()=>f.refunds.recordRefund(f.admin,other.id,valid),{status:404});assert.equal(f.get('SELECT COUNT(*) n FROM reference_refunds').n,0);
});

test('stored administrator authorization rejects reseller/readonly identity forgery and scopes reads',t=>{
 const f=fixture(t),own=f.partners[0],other=f.partners[1];f.refunds.recordRefund(f.admin,f.sub.id,f.body());
 assert.throws(()=>f.refunds.recordRefund(own,f.sub.id,f.body()),{status:403});assert.throws(()=>f.refunds.recordRefund({...own,role:'admin'},f.sub.id,f.body()),{status:403});assert.throws(()=>f.refunds.recordRefund({...f.admin,read_only:true},f.sub.id,f.body()),{status:403});
 assert.equal(f.refunds.listRefunds(own,f.sub.id).items.length,1);assert.equal(f.refunds.listRefunds(other).items.length,0);assert.throws(()=>f.refunds.listRefunds(other,f.sub.id),{status:404});assert.throws(()=>f.refunds.listRefunds({...own,role:'admin'}),{status:403});
 const group=f.ref('POST','/permissions/groups',{name:'Refund read views',permissions:['view_users','view_transactions']}),profile=f.ref('POST','/readonly-users',{name:'Readonly refund viewer',username:'refund-readonly',disabled:false,reseller_ids:[own.reseller_id],permission_group_ids:[group.id]});const activated=f.ref('POST',`/readonly-users/${profile.id}/activate`,{revision:profile.revision,password:'SyntheticRefundReadonly!123',reseller_id:own.reseller_id});const readonly=f.s.login(activated.username,'SyntheticRefundReadonly!123').actor;
 assert.equal(readonly.read_only,true);assert.equal(f.refunds.listRefunds(readonly,f.sub.id).total,1);assert.throws(()=>f.refunds.recordRefund({...readonly,role:'admin',read_only:false},f.sub.id,f.body()),{status:403});
 f.run("UPDATE operators SET status='suspended' WHERE id=?",f.admin.id);assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,f.body()),{status:401});
});

test('wallet refunds use historical invoice currency after global currency changes and partial credits are not double-counted',t=>{
 const f=fixture(t,{payer:'subscriber'}),billing=f.s.getBillingSettings(f.admin);f.s.updateBillingSettings(f.admin,{currency:'EUR',quota_bytes_per_mb:billing.quota_bytes_per_mb,daily_reset_timezone:billing.daily_reset_timezone,revision:billing.revision});const before=f.history();
 const first=f.refunds.recordRefund(f.admin,f.sub.id,f.body(250));assert.equal(first.data.currency,'USD');assert.equal(f.balance(),250);assert.equal(first.data.wallet_credit_recorded,true);
 f.refunds.recordRefund(f.admin,f.sub.id,f.body(750));assert.equal(f.balance(),1000);assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,f.body(1)),{status:409});
 assert.equal(f.get('SELECT currency FROM reference_wallet_accounts WHERE id=?',f.account.id).currency,'USD');assert.equal(f.get("SELECT COUNT(*) n FROM reference_wallet_accounts WHERE currency='EUR'").n,0);assert.deepEqual(f.history(),before);assert.deepEqual(f.refunds.listRefunds(f.admin).totals_by_currency.map(row=>({...row})),[{currency:'USD',amount_cents:1000}]);
});

test('an original customer payer is credited rather than a newly selected subscriber wallet',t=>{
 const f=fixture(t,{payer:'customer'}),before=f.history();assert.equal(f.account.owner_kind,'customer');
 const receipt=f.refunds.recordRefund(f.admin,f.sub.id,f.body(1000)).data,entry=f.get('SELECT * FROM reference_wallet_entries WHERE id=?',receipt.wallet_entry_id);
 assert.equal(entry.account_id,f.account.id);assert.equal(entry.type,'refund');assert.equal(entry.operation_id,'reference-refund:'+receipt.id);assert.equal(entry.invoice_id,f.invoice.id);assert.equal(entry.amount_cents,1000);assert.equal(f.balance(),1000);assert.equal(f.get("SELECT COUNT(*) n FROM reference_wallet_accounts WHERE owner_kind='subscriber' AND owner_id=?",f.sub.id).n,0);assert.deepEqual(f.history(),before);
});

test('wallet method requires one exact original debit and accounts for other actual invoice-linked returns',t=>{
 const cash=fixture(t);assert.throws(()=>cash.refunds.recordRefund(cash.admin,cash.sub.id,cash.body(100,{method:'original_wallet'})),{status:409});
 const f=fixture(t,{payer:'subscriber'}),created=new Date().toISOString();
 f.run('INSERT INTO reference_wallet_entries VALUES(?,?,?,?,?,?,?,?,?,?,?)',randomId(),f.account.id,200,200,'legacy_return','synthetic-prior-return',null,f.invoice.id,'Synthetic previous invoice-linked return',f.admin.id,created);
 assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,f.body(801)),{status:409});f.refunds.recordRefund(f.admin,f.sub.id,f.body(800));assert.equal(f.balance(),1000);assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,f.body(1)),{status:409});
 const ambiguous=fixture(t,{payer:'subscriber'});ambiguous.run('INSERT INTO reference_wallet_entries VALUES(?,?,?,?,?,?,?,?,?,?,?)',randomId(),ambiguous.account.id,-1,0,'invoice_payment','synthetic-duplicate-debit',null,ambiguous.invoice.id,'Synthetic inconsistent debit',ambiguous.admin.id,created);assert.throws(()=>ambiguous.refunds.recordRefund(ambiguous.admin,ambiguous.sub.id,ambiguous.body(1)),{status:409});
});

test('wallet balance ceiling and inconsistent negative balances fail without a receipt or new credit',t=>{
 for(const balance of [9000000000000,-1]){
  const f=fixture(t,{payer:'subscriber'});f.run('INSERT INTO reference_wallet_entries VALUES(?,?,?,?,?,?,?,?,?,?,?)',randomId(),f.account.id,balance,Math.max(0,balance),'synthetic_fixture','fixture-balance',null,null,'Synthetic aggregate balance boundary',f.admin.id,new Date().toISOString());const count=f.get('SELECT COUNT(*) n FROM reference_wallet_entries').n;
  assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,f.body(1)),{status:409});assert.equal(f.get('SELECT COUNT(*) n FROM reference_refunds').n,0);assert.equal(f.get('SELECT COUNT(*) n FROM reference_wallet_entries').n,count);
 }
});

test('audit failure atomically rolls back wallet credit, account revision, receipt and operation journal',t=>{
 const f=fixture(t,{payer:'subscriber'}),body=f.body(),history=f.history(),before=Object.fromEntries(['reference_wallet_accounts','reference_wallet_entries','reference_refunds','reference_refund_operations','audit'].map(table=>[table,f.all(`SELECT * FROM "${table}" ORDER BY rowid`).map(row=>({...row}))]));
 f.state.failAudit=true;assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,body),/Synthetic audit failure/);
 for(const [table,rows]of Object.entries(before))assert.deepEqual(f.all(`SELECT * FROM "${table}" ORDER BY rowid`).map(row=>({...row})),rows);assert.deepEqual(f.history(),history);
 f.state.failAudit=false;assert.equal(f.refunds.recordRefund(f.admin,f.sub.id,body).status,201);assert.equal(f.refunds.recordRefund(f.admin,f.sub.id,body).status,200);assert.equal(f.balance(),300);
});

test('refund receipts and journal are immutable and SQL guards reject direct over-refund insertion',t=>{
 const f=fixture(t),receipt=f.refunds.recordRefund(f.admin,f.sub.id,f.body(500)).data;
 assert.throws(()=>f.run('UPDATE reference_refunds SET reason=? WHERE id=?','changed',receipt.id),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_refunds WHERE id=?',receipt.id),/retained/);assert.throws(()=>f.run('UPDATE reference_refund_operations SET payload_hmac=?','a'.repeat(64)),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_refund_operations'),/retained/);
 const payment=f.get('SELECT id FROM payments WHERE invoice_id=?',f.invoice.id);assert.throws(()=>f.run('INSERT INTO reference_refunds VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',randomId(),f.sub.id,f.invoice.id,payment.id,f.admin.id,501,'USD','manual_cash','SQL-OVER-RETURN','Synthetic direct guard exercise','recorded',1,null,null,new Date().toISOString()),/exceeds the original payment/);assert.equal(f.get('SELECT SUM(amount_cents) total FROM reference_refunds').total,500);
 const report=f.refunds.handle({actor:f.partners[0],method:'GET',path:`/users/${f.sub.id}/refunds`,query:{page:'1',page_size:'1'}});assert.equal(report.data.total,1);assert.equal(report.data.items[0].amount_cents,500);assert.equal(Object.hasOwn(report.data.items[0],'payload_hmac'),false);assert.equal(f.refunds.handle({actor:f.admin,method:'GET',path:'/unrelated'}),undefined);assert.throws(()=>f.refunds.handle({actor:f.admin,method:'PATCH',path:'/reports/refunds'}),{status:405});
});

const concurrentSource=`
 const {parentPort,workerData}=require('node:worker_threads');
 const {DatabaseSync}=require('node:sqlite');const {randomBytes}=require('node:crypto');
 (async()=>{const {createReferenceRefunds}=await import(workerData.module);const db=new DatabaseSync(workerData.dbPath);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
 const get=(sql,...args)=>db.prepare(sql).get(...args),all=(sql,...args)=>db.prepare(sql).all(...args),run=(sql,...args)=>db.prepare(sql).run(...args),fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
 const tx=work=>{db.exec('BEGIN IMMEDIATE');try{const result=work();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
 const id=()=>randomBytes(16).toString('hex');const api=createReferenceRefunds({db,get,all,run,tx,operationKey:workerData.key,randomId:id,iso:()=>new Date().toISOString(),fail,check:(actor,admin)=>{if(!actor)fail(401,'Sign in');if(admin&&actor.role!=='admin')fail(403,'Admin');},audit:(actor,action,detail,reseller)=>run('INSERT INTO audit VALUES(?,?,?,?,?,?)',id(),actor.id,reseller,action,detail,new Date().toISOString())});
 parentPort.postMessage({ready:true});Atomics.wait(new Int32Array(workerData.barrier),0,0);
 try{const result=api.recordRefund(workerData.actor,workerData.subscriberId,workerData.body);parentPort.postMessage({status:result.status});}catch(error){parentPort.postMessage({status:error.status??500});}finally{db.close();parentPort.close();}
 })().catch(()=>{parentPort.postMessage({status:500});parentPort.close();});
`;
function worker(data){const instance=new Worker(concurrentSource,{eval:true,workerData:data});let readyResolve,resultResolve,reject;const ready=new Promise(resolve=>{readyResolve=resolve;}),result=new Promise((resolve,fail)=>{resultResolve=resolve;reject=fail;}),exit=new Promise(resolve=>instance.once('exit',resolve));instance.on('message',message=>message.ready?readyResolve():resultResolve(message));instance.on('error',error=>{readyResolve();reject(error);});return {ready,result,exit};}

test('two actual SQLite connections cannot concurrently return more than the paid amount',{timeout:15000},async t=>{
 const f=fixture(t,{payer:'subscriber',file:true}),history=f.history(),barrier=new SharedArrayBuffer(4),base={module:new URL('../src/reference-refunds.mjs',import.meta.url).href,dbPath:f.dbPath,key:f.operationKey,actor:f.admin,subscriberId:f.sub.id,barrier};
 const first=worker({...base,body:f.body(700)}),second=worker({...base,body:f.body(700)});await Promise.all([first.ready,second.ready]);Atomics.store(new Int32Array(barrier),0,1);Atomics.notify(new Int32Array(barrier),0,2);const results=await Promise.all([first.result,second.result]);await Promise.all([first.exit,second.exit]);
 assert.deepEqual(results.map(result=>result.status).sort(),[201,409]);assert.equal(f.get('SELECT COUNT(*) n FROM reference_refunds').n,1);assert.equal(f.get('SELECT SUM(amount_cents) total FROM reference_refunds').total,700);assert.equal(f.balance(),700);assert.deepEqual(f.history(),history);
});

function assignGroup(f,who,permissions){
 const group=randomId(),at=new Date().toISOString();
 f.run("INSERT INTO reference_resources VALUES(?,'permission_group',NULL,?,1,?,?,?,NULL)",group,JSON.stringify({name:'Refunds',permissions}),f.admin.id,at,at);
 f.run("INSERT INTO reference_reseller_profiles(reseller_id,settings_json,created_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(reseller_id) DO UPDATE SET settings_json=excluded.settings_json",who.reseller_id,JSON.stringify({dashboard_group_id:group}),at,at);
 return group;
}
test('group refund permission checks current scope, original payment, remaining balance and revocation',t=>{
 const f=fixture(t,{paid:false}),[owner,other]=f.partners;
 f.s.recordPayment(owner,f.invoice.id,{amount_cents:1000,reference:'OWN-PAYMENT'});
 const path='/users/'+f.sub.id,post=(actor,b)=>f.ref('POST',path+'/actions/refund',b,actor);
 assert.throws(()=>post({...owner,navigation_permissions:['allow_refund']},f.body()),{status:403});
 const group=assignGroup(f,owner,['allow_refund']);assignGroup(f,other,['allow_refund']);
 assert.throws(()=>post(other,f.body()),{status:404});
 assert.throws(()=>post(owner,f.body(100,{method:'original_wallet'})),{status:403});
 const b=f.body();post(owner,b);post(owner,b);
 assert.equal(f.ref('GET',path+'/refund-options',{},owner).items[0].remaining,700);
 assert.throws(()=>post(owner,f.body(701)),{status:409});
 f.run("UPDATE reference_resources SET deleted_at=? WHERE id=?",new Date().toISOString(),group);
 assert.throws(()=>post(owner,f.body()),{status:403});
});
test('reseller cannot refund admin cash or turn wallet credits into cash',t=>{
 for(const payer of ['cash','subscriber']){
 const f=fixture(t,{payer}),owner=f.partners[0];assignGroup(f,owner,['allow_refund']);
 const post=method=>f.ref('POST','/users/'+f.sub.id+'/actions/refund',f.body(200,{method}),owner);
 assert.throws(()=>post('manual_cash'),{status:403});
 if(payer==='subscriber'){post('original_wallet');assert.equal(f.balance(),200);}
 }
});

test('Administrator group is immutable, global feature grants are independent and revocable',async t=>{
 const f=fixture(t),owner=f.partners[0],path='/permissions/groups';
 const data=f.ref('GET',path);
 assert.equal(data.system_group.name,'Administrator');
 assert.equal(data.system_group.locked,true);
 assert.deepEqual(data.system_group.permissions,data.permission_keys);
 for(const method of ['DELETE','PATCH'])assert.throws(()=>f.ref(method,path+'/system-administrator',{revision:1}),{status:403});
 assert.throws(()=>f.ref('POST',path,{name:'Administrator',permissions:[]}),{status:409});
 const id=assignGroup(f,owner,['manage_nas','view_network_settings','rename_users','add_days_users','resetfup_users','reset_monthly_quota_users']);
 const get=path=>f.s.referenceRequest({actor:owner,method:'GET',path,query:{}});
 assert.ok(get('/nases').data);
 assert.ok((await get('/settings/network')).data);
 await assert.rejects(async()=>get('/settings/backups'),{status:403});
 assert.throws(()=>get('/permissions/groups'),{status:403});
 assert.throws(()=>f.s.bulkUpdatePlans(owner,{}),{status:403});
 const rename=name=>f.ref('POST','/users/'+f.sub.id+'/actions/rename',{username:name,request_id:randomUUID()},owner);
 rename('test-rename-granted');
 for(const action of ['add-days','reset-fup','reset-monthly-quota']){
  f.ref('POST','/users/'+f.sub.id+'/actions/'+action,{request_id:randomUUID(),reason:'Approved test adjustment',confirm_complimentary:true,...(action==='add-days'?{days:1}:{})},owner);
 }
 f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify({permissions:['manage_backups','manage_services']}),id);
 assert.throws(()=>get('/nases'),{status:403});
 assert.throws(()=>rename('test-denied'),{status:403});
 assert.ok((await get('/settings/backups')).data);
 assert.throws(()=>f.s.bulkUpdatePlans(owner,{}),{status:400});
});

test('global tabs use individual grants and stay hidden for read-only profiles',async()=>{
 const {groupAllows,groupNavigation}=await import('../public/reference-layout.js');
 for(const [path,key] of Object.entries({'/load-balance/list-reports':'manage_lb_detection','/updates':'manage_updates','/settings/backups':'manage_backups','/nases':'manage_nas','/services/table':'manage_services','/radius-logs':'view_radius_logs','/pppoe-clients':'view_pppoe_clients','/settings/services':'manage_system_services','/settings/preferences':'manage_live_traffic','/settings/network':'view_network_settings','/settings/domains':'manage_domains'})){
  const actor={role:'reseller',navigation_permissions:[key]};
  assert.equal(groupAllows(actor,path),true,path);
  assert.equal(groupAllows({...actor,read_only:true,permissions:[key]},path),false,path);
  assert.equal(groupAllows({...actor,navigation_permissions:[]},path),false,path);
  assert.ok(groupNavigation(actor).flatMap(s=>s.items.flatMap(i=>i.children||[i])).some(i=>i.path===path&&!i.adminOnly),path);
 }
});

test('delegated permission administration is bounded by current grants',t=>{
 const f=fixture(t),a=f.partners[0],path='/permissions/groups';
 const own=assignGroup(f,a,['manage_permission_groups','manage_counters']);
 const ref=(method,suffix='',body={})=>f.ref(method,path+suffix,body,a);
 const listed=ref('GET');
 assert.equal(listed.items.find(r=>r.id===own).locked,true);
 assert.equal(listed.permission_keys.includes('view_nas_credentials'),false);
 const row=ref('POST','',{name:'Counters',permissions:['manage_counters']});
 assert.throws(()=>ref('PATCH','/'+row.id,{permissions:['view_nas_credentials'],revision:1}),{status:403});
 assert.throws(()=>ref('DELETE','/'+own,{revision:1}),{status:403});
 assert.throws(()=>ref('PATCH','/system-administrator',{revision:1,name:'Other'}),{status:403});
 ref('PATCH','/'+row.id,{name:'Other counters',revision:1});
 f.run("UPDATE reference_resources SET deleted_at=? WHERE id=?",new Date().toISOString(),own);
 assert.throws(()=>ref('GET'),{status:403});
});
test('NAS reveal and management are independent and revoked on the next request',t=>{
 const f=fixture(t),a=f.partners[0],id=assignGroup(f,a,['manage_nas']);
 const nas=f.s.createNas(f.admin,{name:'Test NAS',ip:'192.0.2.201',exporter_ip:'192.0.2.201',coa_port:3799,rate_profile:'filter-id',secret:'SyntheticTestRadius!'});
 const reveal=()=>f.ref('POST','/nases/'+nas.id+'/reveal',{field:'secret'},a);
 assert.throws(reveal,{status:403});
 const change=permissions=>f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify({permissions}),id);
 change(['view_nas_credentials']);
 assert.equal(JSON.stringify(f.ref('GET','/nases',{},a)).includes('SyntheticTestRadius!'),false);
 assert.equal(reveal().value,'SyntheticTestRadius!');
 assert.throws(()=>f.ref('POST','/nases',{},a),{status:403});
 change([]);
 assert.throws(reveal,{status:403});
});

test('new global permission routes are opt-in and unavailable to read-only accounts',async()=>{
 const {groupAllows}=await import('../public/reference-layout.js');
 for(const [path,key] of Object.entries({'/permissions/groups':'manage_permission_groups','/nases':'view_nas_credentials','/services/counters':'manage_counters','/helpdesk/queue':'manage_helpdesk','/resellers/list':'login_as_reseller_accounts','/money/pending':'manage_transfer_settlements'})){
  const account={role:'reseller',navigation_permissions:[key]};
  assert.equal(groupAllows(account,path),true,path);
  assert.equal(groupAllows({...account,read_only:true,permissions:[key]},path),false,path);
  assert.equal(groupAllows({...account,navigation_permissions:[]},path),false,path);
 }
});
test('a reseller manager cannot edit a superior account or assign an unheld permission',t=>{
 const f=fixture(t),[a,b]=f.partners;
 assignGroup(f,a,['manage_resellers','manage_permission_groups']);
 const superior=assignGroup(f,b,['view_nas_credentials']);
 const path='/resellers/'+b.reseller_id;
 assert.throws(()=>f.ref('PATCH',path,{name:'Changed',revision:0},a),{status:403});
 assert.throws(()=>f.ref('POST','/resellers',{dashboard_group_id:superior},a),{status:403});
 assert.throws(()=>f.ref('PATCH','/resellers/'+a.reseller_id,{revision:0},a),{status:403});
});

function timedRefund(f,amount){
 const body=f.body(amount);delete body.keep_service;return {...body,adjust_expiry:true};
}
test('service refunds remove fractional paid days exactly once and full returns undo the term',t=>{
 const f=fixture(t),expiry=()=>f.get('SELECT valid_until FROM subscribers WHERE id=?',f.sub.id).valid_until;
 const end=expiry(),input=timedRefund(f,125);
 const refund=body=>f.ref('POST','/users/'+f.sub.id+'/actions/refund',body);
 const receipt=refund(input);
 assert.equal(receipt.days_removed,3.75);
 assert.equal(Date.parse(end)-Date.parse(expiry()),3.75*86400000);
 assert.deepEqual(refund(input),receipt);
 assert.equal(refund(timedRefund(f,375)).days_removed,11.25);
 assert.equal(Date.parse(end)-Date.parse(expiry()),15*86400000);
 assert.equal(refund(timedRefund(f,500)).after_expiry,null);
 assert.equal(expiry(),null);
});
test('changed expiry prevents a wallet return and adjustment atomically',t=>{
 const f=fixture(t,{payer:'subscriber'}),before=f.balance();
 f.run('UPDATE subscribers SET valid_until=? WHERE id=?','2037-10-10T12:00:00.000Z',f.sub.id);
 assert.throws(()=>f.refunds.recordRefund(f.admin,f.sub.id,timedRefund(f,100)),{status:409});
 assert.equal(f.balance(),before);
 assert.equal(f.get('SELECT COUNT(*) n FROM reference_refunds').n,0);
});
test('prorated invoice days preserve local time across daylight saving',async()=>{
 const {refundedTerm}=await import('../src/billing-term.mjs');
 const terms={unit:'month',activation_mode:'monthly_cycle',period_days:10,timezone:'America/New_York'};
 assert.equal(refundedTerm(terms,'2026-03-02T17:00:00.000Z','2026-03-12T16:00:00.000Z',500,250).expiry,'2026-03-07T17:00:00.000Z');
});

test('dashboard offers service day price for the original payer and admin and reports adjusted expiry',t=>{
 const f=fixture(t),path='/users/'+f.sub.id;
 for(const legacy of [false,true]){
  if(legacy)f.run('DELETE FROM service_payment_periods');
  const option=f.ref('GET',path+'/refund-options').items[0];
  assert.equal(option.billed_days,30);
  assert.equal(option.remaining,1000);
 }
 const receipt=f.ref('POST',path+'/actions/refund',timedRefund(f,250));
 const item=f.ref('GET',path+'/refunds').items[0];
 assert.equal(item.keep_service,false);
 assert.equal(item.after_expiry,receipt.after_expiry);
 assert.equal(item.days_removed,7.5);
 assert.equal(f.ref('GET',path+'/refund-options').items[0].remaining,750);
});

test('refund preview is scoped, read-only and exactly matches the posted receipt',t=>{
 const f=fixture(t),[owner,other]=f.partners,base='/users/'+f.sub.id;
 const preview=(amount,actor=f.admin)=>f.s.referenceRequest({method:'GET',path:base+'/refund-options',actor,query:{invoice_id:f.invoice.id,amount_cents:String(amount)},body:{}}).data;
 const before=f.history();
 const first=preview(125);
 assert.equal(first.days_removed,3.75);
 assert.equal(Date.parse(first.before_expiry)-Date.parse(first.after_expiry),3.75*86400000);
 assert.equal(preview(1000).after_expiry,null);
 assert.throws(()=>preview(0),{status:400});
 assert.throws(()=>preview(1001),{status:409});
 assert.throws(()=>preview(125,owner),{status:403});
 assignGroup(f,other,['allow_refund']);
 assert.throws(()=>preview(125,other),{status:404});
 assert.deepEqual(f.history(),before);
 const post=(amount,p)=>f.ref('POST',base+'/actions/refund',{...timedRefund(f,amount),preview_token:p.preview_token});
 assert.throws(()=>post(250,first),{status:409});
 const old=preview(250),receipt=post(125,first);
 assert.equal(receipt.after_expiry,first.after_expiry);
 assert.throws(()=>post(250,old),{status:409});
 assert.equal(f.get('SELECT COUNT(*) n FROM reference_refunds').n,1);
 const fresh=preview(250);
 assert.equal(fresh.before_expiry,first.after_expiry);
 assert.equal(post(250,fresh).after_expiry,fresh.after_expiry);
});

function autoPreview(f,actor=f.admin){
 return f.s.referenceRequest({actor,method:'GET',path:'/users/'+f.sub.id+'/refund-options',query:{automatic:'1'},body:{}}).data;
}
const autoConfirm=q=>({automatic:true,request_id:randomUUID(),quoted_at:q.after_expiry,preview_token:q.preview_token});
test('one-click refund credits only unused service, sets expiry to the quote and retries once',t=>{
 const f=fixture(t,{payer:'subscriber'}),end=Date.parse(f.get('SELECT valid_until FROM subscribers WHERE id=?',f.sub.id).valid_until);
 let now=end-12.75*86400000;t.mock.method(Date,'now',()=>now);
 const before=f.balance(),q=autoPreview(f);
 assert.equal(q.days_removed,12.75);assert.equal(q.amount_cents,425);assert.equal(q.method,'original_wallet');
 assert.equal(before,f.balance());
 const body=autoConfirm(q),post=b=>f.ref('POST','/users/'+f.sub.id+'/actions/refund',b);
 assert.throws(()=>post({...body,amount_cents:900}),{status:400});
 assert.throws(()=>post({...body,preview_token:'wrong'}),{status:409});
 now+=3000;
 const r=post(body);
 assert.equal(r.amount_cents,425);assert.equal(f.balance(),before+425);
 assert.equal(f.get('SELECT valid_until FROM subscribers WHERE id=?',f.sub.id).valid_until,q.after_expiry);
 now+=130000;assert.deepEqual(post(body),r);
 assert.throws(()=>autoPreview(f),{status:409});
 assert.equal(f.balance(),before+425);
});
test('automatic cash confirmation expires and refuses unauthorized previews',t=>{
 const f=fixture(t),q=autoPreview(f);assert.equal(q.method,'manual_cash');
 assert.throws(()=>autoPreview(f,f.partners[0]),{status:403});
 t.mock.method(Date,'now',()=>Date.parse(q.after_expiry)+121000);
 assert.throws(()=>f.ref('POST','/users/'+f.sub.id+'/actions/refund',autoConfirm(q)),{status:409});
 assert.equal(f.get('SELECT COUNT(*) n FROM reference_refunds').n,0);
});
