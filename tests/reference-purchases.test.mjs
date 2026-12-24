import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,dirname,basename,resolve } from 'node:path';
import { createService } from '../src/service.mjs';
import { transaction } from '../src/db.mjs';
import { randomId } from '../src/security.mjs';
import { createReferenceSubscribers } from '../src/reference-subscribers.mjs';
import { createReferencePurchases } from '../src/reference-purchases.mjs';

const ppp='SyntheticPurchasePPP!123',adminPassword='SyntheticPurchaseAdmin!123';
function fixture(t,{file=false}={}){
 const tempRoot=realpathSync(tmpdir()),directory=file?mkdtempSync(join(tempRoot,'nexus-purchases-')):null,dbPath=directory?join(directory,'application.sqlite'):':memory:',operationKey=randomBytes(32).toString('hex');
 const s=createService({dbPath,encryptionKey:operationKey,timezone:'UTC',adminEmail:'purchase-admin',adminPassword});t.after(async()=>{await s.close();if(directory){const actual=realpathSync(directory);if(dirname(actual)!==tempRoot||!basename(actual).startsWith('nexus-purchases-')||actual!==resolve(directory))throw new Error('Unsafe purchase fixture cleanup');rmSync(actual,{recursive:true,force:true,maxRetries:3});}});
 const admin=s.login('purchase-admin',adminPassword).actor,partners=[];for(let n=1;n<=2;n++){const password=`SyntheticPurchasePartner${n}!`,row=s.createReseller(admin,{name:`Purchase partner ${n}`,email:`purchase-${n}@example.test`,password});partners.push(s.login(row.email,password).actor);}
 const plan=s.createPlan(admin,{name:'Purchase service',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const db=s.db,get=(sql,...args)=>{const value=db.prepare(sql).get(...args);return value?{...value}:null;},all=(sql,...args)=>db.prepare(sql).all(...args).map(value=>({...value})),run=(sql,...args)=>db.prepare(sql).run(...args),state={failAudit:false,now:Date.now()};
 const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
 let purchases;const ctx={db,service:s,get,all,run,tx:work=>transaction(db,work),check:(actor,administrator=false)=>{if(!actor||!['admin','reseller'].includes(actor.role))fail(401,'Sign in');if(administrator&&actor.role!=='admin')fail(403,'Admin required');},audit:(actor,action,detail,resellerId)=>{if(state.failAudit)throw new Error('Synthetic late purchase audit failure');run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),actor.id,resellerId??actor.reseller_id??null,action,detail,new Date().toISOString());},randomId,iso:()=>new Date().toISOString(),timezone:'UTC',operationKey,fail,purchaseServiceInvoice:args=>purchases.purchaseServiceInvoice(args),purchaseBulkUsers:args=>purchases.bulkUsers(args)};
 const api=createReferenceSubscribers(ctx);purchases=createReferencePurchases({...ctx,now:()=>state.now,payAssignedResellerInvoice:(...args)=>api.payAssignedResellerInvoice(...args)});
 const topup=(amount=10000,who=partners[0])=>api.adjustWallet(admin,{owner_kind:'reseller',owner_id:who.reseller_id,direction:'add',amount_cents:amount,confirm_amount_cents:amount,currency:get('SELECT currency FROM billing_settings WHERE id=1').currency,request_id:randomUUID()});
 const row=(extra={})=>({name:'Purchase subscriber',username:'purchase-'+randomUUID(),password:ppp,plan_id:plan.id,...extra});
 const create=(who=partners[0],extra={})=>{const data=row(extra),q=purchases.quoteCreate(who,Object.fromEntries(['plan_id','reseller_id','own_price','own_price_cents'].filter(name=>Object.hasOwn(data,name)).map(name=>[name,data[name]])));return api.createUser(who,{...data,request_id:randomUUID(),quote_token:q.quote_token});};
 const tables=['subscribers','invoices','payments','audit','sessions','coa_actions','reference_subscriber_profiles','reference_user_events','reference_wallet_accounts','reference_wallet_entries','reference_operations','sqlite_sequence'];
 const snapshot=()=>Object.fromEntries(tables.map(name=>[name,all(`SELECT * FROM ${name} ORDER BY rowid`)]));
 const wallet=(who=partners[0],currency='USD')=>api.getWallet(admin,{owner_kind:'reseller',owner_id:who.reseller_id,currency}).balance_cents;
 return {s,db,dbPath,operationKey,admin,partners,plan,ctx,api,purchases,state,get,all,run,topup,row,create,snapshot,wallet};
}

test('create quotes use real core pricing without persisting subscriber, sequence, audit or credentials',t=>{
 const f=fixture(t);f.topup();const rule=f.s.createResellerService(f.admin,{reseller_id:f.partners[0].reseller_id,plan_id:f.plan.id,price_cents:650});assert.ok(rule);
 const before=f.snapshot(),q=f.purchases.handle({actor:f.partners[0],method:'POST',path:'/user-purchase-quote',body:{plan_id:f.plan.id}}).data;
 assert.equal(q.amount_cents,650);assert.equal(q.wallet_before_cents,10000);assert.equal(q.wallet_after_cents,9350);assert.equal(q.can_purchase,true);assert.equal(q.payment_mode,'reseller_wallet');assert.deepEqual(q.billing_terms,{unit:'day',count:30,timezone:'UTC'});assert.deepEqual(f.snapshot(),before);assert.ok(!JSON.stringify(q).includes(ppp));
 assert.equal(f.purchases.handle({path:'/users'}),undefined);
});

test('assigned reseller create charges once and activates the exact invoice in one outer operation',t=>{
 const f=fixture(t);f.topup();const data=f.row(),q=f.purchases.quoteCreate(f.partners[0],{plan_id:f.plan.id}),body={...data,request_id:randomUUID(),quote_token:q.quote_token};
 const result=f.api.createUser(f.partners[0],body);assert.equal(result.purchase.payment_mode,'reseller_wallet');assert.equal(result.purchase.invoice.status,'paid');assert.ok(result.user.valid_until);assert.equal(f.wallet(),9000);
 const debit=f.get("SELECT * FROM reference_wallet_entries WHERE type='invoice_payment'");assert.equal(debit.amount_cents,-1000);assert.equal(debit.invoice_id,result.purchase.invoice.id);assert.equal(f.all('SELECT * FROM payments').length,1);
 f.state.now+=6*60000;assert.deepEqual(f.api.createUser(f.partners[0],body),result,'Completed UUID replay succeeds even after quote expiry');assert.equal(f.wallet(),9000);assert.equal(f.all('SELECT * FROM payments').length,1);
 assert.throws(()=>f.api.createUser(f.partners[0],{...body,name:'Changed retry'}),{status:409});assert.ok(!JSON.stringify(f.all('SELECT * FROM reference_operations')).includes(ppp));
});

test('insufficient funds and late audit failures roll back all created records and invoice sequences',t=>{
 const f=fixture(t),q=f.purchases.quoteCreate(f.partners[0],{plan_id:f.plan.id}),before=f.snapshot();assert.equal(q.can_purchase,false);
 assert.throws(()=>f.api.createUser(f.partners[0],{...f.row(),request_id:randomUUID(),quote_token:q.quote_token}),{status:409});assert.deepEqual(f.snapshot(),before);
 f.topup();const funded=f.snapshot();f.state.failAudit=true;assert.throws(()=>f.api.createUser(f.partners[0],{...f.row(),request_id:randomUUID(),quote_token:q.quote_token}),/late purchase audit/);assert.deepEqual(f.snapshot(),funded);
});

test('missing, expired, tampered, differently scoped and stale price quotes cannot debit a wallet',t=>{
 const f=fixture(t);f.topup();let q=f.purchases.quoteCreate(f.partners[0],{plan_id:f.plan.id}),before=f.snapshot();
 for(const quote_token of [undefined,q.quote_token.slice(0,-1)+(q.quote_token.endsWith('a')?'b':'a')])assert.throws(()=>f.api.createUser(f.partners[0],{...f.row(),request_id:randomUUID(),quote_token}),error=>[409,428].includes(error.status));
 assert.throws(()=>f.api.createUser(f.partners[1],{...f.row(),request_id:randomUUID(),quote_token:q.quote_token}),{status:409});assert.deepEqual(f.snapshot(),before);
 f.state.now+=300001;assert.throws(()=>f.api.createUser(f.partners[0],{...f.row(),request_id:randomUUID(),quote_token:q.quote_token}),{status:409});assert.deepEqual(f.snapshot(),before);
 q=f.purchases.quoteCreate(f.partners[0],{plan_id:f.plan.id});f.s.updatePlan(f.admin,f.plan.id,{price_cents:1100});before=f.snapshot();assert.throws(()=>f.api.createUser(f.partners[0],{...f.row(),request_id:randomUUID(),quote_token:q.quote_token}),{status:409});assert.deepEqual(f.snapshot(),before);
});

test('renewal reuses pending historical currency terms and only the assigned currency wallet pays',t=>{
 const f=fixture(t);f.topup();const core=f.s.createSubscriber(f.admin,f.row({reseller_id:f.partners[0].reseller_id})),pending=f.s.listInvoices(f.admin,Date.now(),core.id)[0];
 f.s.updateBillingSettings(f.admin,{currency:'EUR',quota_bytes_per_mb:1000000,revision:0});const q=f.purchases.quoteRenewal(f.partners[0],core.id);assert.equal(q.currency,'USD');assert.equal(q.pending_invoice_id,pending.id);assert.equal(q.amount_cents,1000);
 const body={request_id:randomUUID(),quote_token:q.quote_token,expected_valid_until:null},paid=f.api.renewUser(f.partners[0],core.id,body);assert.equal(paid.id,pending.id);assert.equal(paid.status,'paid');assert.equal(paid.currency,'USD');assert.equal(f.wallet(),9000);assert.equal(f.wallet(f.partners[0],'EUR'),0);assert.deepEqual(f.api.renewUser(f.partners[0],core.id,body),paid);
 const before=f.snapshot();assert.throws(()=>f.api.renewUser(f.partners[0],core.id,{...body,request_id:randomUUID()}),{status:409});assert.deepEqual(f.snapshot(),before);
});

test('renewal quote binds expiry, pending identity, own price, ownership and plan terms',t=>{
 const f=fixture(t);f.topup(20000);const created=f.create(),uid=created.user.id;
 for(const change of [()=>f.run('UPDATE subscribers SET valid_until=? WHERE id=?','2030-01-01T00:00:00.000Z',uid),()=>f.run('UPDATE subscribers SET reseller_id=? WHERE id=?',f.partners[1].reseller_id,uid),()=>f.s.updatePlan(f.admin,f.plan.id,{cycle_days:45})]){
  const q=f.purchases.quoteRenewal(f.admin,uid);change();const before=f.snapshot();assert.throws(()=>f.api.renewUser(f.admin,uid,{request_id:randomUUID(),quote_token:q.quote_token}),{status:409});assert.deepEqual(f.snapshot(),before);
 }
 const pending=f.s.createInvoice(f.admin,{subscriber_id:uid}),q=f.purchases.quoteRenewal(f.admin,uid);f.run('UPDATE invoices SET amount_cents=1234 WHERE id=?',pending.id);const before=f.snapshot();assert.throws(()=>f.api.renewUser(f.admin,uid,{request_id:randomUUID(),quote_token:q.quote_token}),{status:409});assert.deepEqual(f.snapshot(),before);
});

test('calendar-month purchases retain full calendar billing snapshots and core payment extension',t=>{
 const f=fixture(t);f.topup();const plan=f.s.createManagedService(f.admin,{name:'Calendar purchase',price_cents:1200,currency:'USD'}),q=f.purchases.quoteCreate(f.partners[0],{plan_id:plan.id});assert.equal(q.billing_terms.unit,'month');assert.equal(q.billing_terms.activation_mode,'full_calendar_period');assert.equal(q.billing_terms.prorate_first_period,false);
 const before=Date.now(),created=f.api.createUser(f.partners[0],{...f.row({plan_id:plan.id}),request_id:randomUUID(),quote_token:q.quote_token});const after=Date.now(),expires=Date.parse(created.user.valid_until);assert.ok(expires>=before+28*86400000&&expires<=after+31*86400000);assert.deepEqual(created.purchase.invoice.billing_terms,q.billing_terms);
});

test('direct admin accounts and core legacy creation retain explicit unpaid invoices without imaginary wallets',t=>{
 const f=fixture(t),q=f.purchases.quoteCreate(f.admin,{plan_id:f.plan.id});assert.equal(q.payment_mode,'unpaid_invoice');assert.equal(q.wallet_before_cents,null);
 const created=f.api.createUser(f.admin,f.row());assert.equal(created.purchase.payment_mode,'unpaid_invoice');assert.equal(created.user.valid_until,null);assert.equal(created.purchase.invoice.status,'pending');
 const legacy=f.s.createSubscriber(f.admin,f.row({reseller_id:f.partners[0].reseller_id}));assert.equal(legacy.valid_until,null);assert.equal(f.s.listInvoices(f.admin,Date.now(),legacy.id)[0].status,'pending');assert.equal(f.all('SELECT * FROM payments').length,0);assert.equal(f.all('SELECT * FROM reference_wallet_entries').length,0);
});

test('stored roles, readonly metadata, foreign scope and admin-only own-price controls cannot be forged',t=>{
 const f=fixture(t);f.topup();const who=f.partners[0],before=f.snapshot();
 for(const actor of [{...who,role:'admin'},{...who,reseller_id:f.partners[1].reseller_id},{...f.admin,read_only:true}])assert.throws(()=>f.api.createUser(actor,f.row()),{status:403});
 assert.throws(()=>f.purchases.quoteCreate(who,{plan_id:f.plan.id,reseller_id:f.partners[1].reseller_id}),{status:403});assert.throws(()=>f.purchases.quoteCreate(who,{plan_id:f.plan.id,own_price:true,own_price_cents:0}),{status:403});assert.deepEqual(f.snapshot(),before);
 const q=f.purchases.quoteCreate(f.admin,{plan_id:f.plan.id,reseller_id:who.reseller_id,own_price:true,own_price_cents:250}),created=f.api.createUser(f.admin,{...f.row({reseller_id:who.reseller_id,own_price:true,own_price_cents:250}),request_id:randomUUID(),quote_token:q.quote_token});assert.equal(created.purchase.invoice.amount_cents,250);assert.equal(f.wallet(),9750);
 const privateBefore=f.snapshot();assert.throws(()=>f.api.payInvoiceFromWallet(f.admin,{owner_kind:'reseller',owner_id:who.reseller_id,invoice_id:created.purchase.invoice.id,request_id:randomUUID()}),{status:400});assert.deepEqual(f.snapshot(),privateBefore);
});

test('stored readonly links deny purchase even when the caller drops all readonly projection flags',t=>{
 const f=fixture(t);f.topup();const who=f.partners[0],profile=randomUUID(),time=new Date().toISOString();f.run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,?,?,NULL)',profile,'readonly_user',who.reseller_id,JSON.stringify({name:'Synthetic readonly profile'}),1,f.admin.id,time,time);f.run('INSERT INTO reference_operator_access VALUES(?,?,?,?,?,?)',who.id,profile,who.reseller_id,f.admin.id,time,time);
 const before=f.snapshot();assert.throws(()=>f.purchases.quoteCreate({...who,read_only:false},{plan_id:f.plan.id}),{status:403});assert.throws(()=>f.api.createUser(who,f.row()),{status:403});assert.deepEqual(f.snapshot(),before);
});

test('a later purchase preserves all earlier issued invoices, payments, quota usage and credentials',t=>{
 const f=fixture(t);f.topup();const first=f.create(),uid=first.user.id,day=new Date().toISOString().slice(0,10);f.run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',uid,day,1234,567);f.run('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)',uid,day.slice(0,7),6789);
 const originalInvoice=f.get('SELECT * FROM invoices WHERE id=?',first.purchase.invoice.id),originalPayment=f.get('SELECT * FROM payments WHERE invoice_id=?',originalInvoice.id),secret=f.get('SELECT secret FROM subscribers WHERE id=?',uid),usage=f.all('SELECT * FROM daily_usage'),monthly=f.all('SELECT * FROM policy_monthly_usage'),q=f.purchases.quoteRenewal(f.partners[0],uid);
 f.api.renewUser(f.partners[0],uid,{request_id:randomUUID(),quote_token:q.quote_token});assert.deepEqual(f.get('SELECT * FROM invoices WHERE id=?',originalInvoice.id),originalInvoice);assert.deepEqual(f.get('SELECT * FROM payments WHERE invoice_id=?',originalInvoice.id),originalPayment);assert.deepEqual(f.get('SELECT secret FROM subscribers WHERE id=?',uid),secret);assert.deepEqual(f.all('SELECT * FROM daily_usage'),usage);assert.deepEqual(f.all('SELECT * FROM policy_monthly_usage'),monthly);
});

test('bulk create previews and applies one quote-bound atomic batch, never stores raw credential rows',t=>{
 const f=fixture(t);f.topup(2500);const rows=[f.row(),f.row()],before=f.snapshot(),preview=f.api.bulkUsers(f.partners[0],{mode:'create',dry_run:true,rows});assert.equal(preview.purchases.length,2);assert.equal(preview.purchases[0].amount_cents,1000);assert.deepEqual(f.snapshot(),before);assert.ok(!preview.batch_quote_token.includes(ppp));
 const body={mode:'create',dry_run:false,request_id:randomUUID(),rows,batch_quote_token:preview.batch_quote_token},result=f.api.bulkUsers(f.partners[0],body);assert.equal(result.items.length,2);assert.equal(f.wallet(),500);assert.equal(f.all('SELECT * FROM payments').length,2);assert.deepEqual(f.api.bulkUsers(f.partners[0],body),result);assert.ok(!JSON.stringify(f.all('SELECT * FROM reference_operations')).includes(ppp));
});

test('changed rows, stale bulk pricing, insufficient combined funds and late failures roll back entire batches',t=>{
 const f=fixture(t);f.topup(2500);const rows=[f.row(),f.row()],q=f.api.bulkUsers(f.partners[0],{mode:'create',dry_run:true,rows}),base={mode:'create',dry_run:false,request_id:randomUUID(),rows,batch_quote_token:q.batch_quote_token},before=f.snapshot();
 assert.throws(()=>f.api.bulkUsers(f.partners[0],{...base,rows:[rows[0],{...rows[1],password:ppp+'changed'}]}),{status:409});assert.deepEqual(f.snapshot(),before);
 f.state.failAudit=true;assert.throws(()=>f.api.bulkUsers(f.partners[0],base),/late purchase audit/);assert.deepEqual(f.snapshot(),before);f.state.failAudit=false;
 assert.throws(()=>f.api.bulkUsers(f.partners[0],{mode:'create',dry_run:true,rows:[...rows,f.row()]}),{status:409});assert.deepEqual(f.snapshot(),before);
 f.s.updatePlan(f.admin,f.plan.id,{price_cents:1100});const changed=f.snapshot();assert.throws(()=>f.api.bulkUsers(f.partners[0],base),{status:409});assert.deepEqual(f.snapshot(),changed);
});

test('actual two-connection renewal races serialize, reject the stale quote, and debit/extend exactly once',async t=>{
 const f=fixture(t,{file:true});f.topup(5000);const created=f.create(),uid=created.user.id,q=f.purchases.quoteRenewal(f.partners[0],uid),initial=f.wallet(),barrier=new SharedArrayBuffer(4);
 const code=`const {parentPort,workerData:w}=require('node:worker_threads');(async()=>{const [{createService},{transaction},{createReferenceSubscribers},{createReferencePurchases},{randomId}]=await Promise.all([import(w.service),import(w.dbmodule),import(w.subscribers),import(w.purchases),import(w.security)]);const s=createService({dbPath:w.dbPath,encryptionKey:w.key,timezone:'UTC'}),db=s.db,get=(sql,...args)=>db.prepare(sql).get(...args),run=(sql,...args)=>db.prepare(sql).run(...args);let purchases;const ctx={db,service:s,get,run,tx:fn=>transaction(db,fn),check:()=>{},audit:(actor,action,detail,resellerId)=>run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),actor.id,resellerId,action,detail,new Date().toISOString()),randomId,operationKey:w.key,timezone:'UTC',purchaseServiceInvoice:args=>purchases.purchaseServiceInvoice(args)};const api=createReferenceSubscribers(ctx);purchases=createReferencePurchases({...ctx,payAssignedResellerInvoice:(...args)=>api.payAssignedResellerInvoice(...args)});parentPort.postMessage({ready:true});Atomics.wait(new Int32Array(w.barrier),0,0);try{const result=api.renewUser(w.actor,w.uid,w.body);parentPort.postMessage({status:200,id:result.id});}catch(error){parentPort.postMessage({status:error.status??500,message:error.message});}await s.close();})().catch(error=>parentPort.postMessage({status:500,message:error.message}));`;
 const workers=[1,2].map(()=>new Worker(code,{eval:true,workerData:{service:new URL('../src/service.mjs',import.meta.url).href,dbmodule:new URL('../src/db.mjs',import.meta.url).href,subscribers:new URL('../src/reference-subscribers.mjs',import.meta.url).href,purchases:new URL('../src/reference-purchases.mjs',import.meta.url).href,security:new URL('../src/security.mjs',import.meta.url).href,dbPath:f.dbPath,key:f.operationKey,actor:f.partners[0],uid,body:{request_id:randomUUID(),quote_token:q.quote_token,expected_valid_until:q.expected_valid_until},barrier}}));
 t.after(async()=>{await Promise.all(workers.map(worker=>worker.terminate()));});let ready=0;const results=workers.map(worker=>new Promise((accept,reject)=>{worker.on('error',reject);worker.on('message',message=>{if(message.ready){if(++ready===2){Atomics.store(new Int32Array(barrier),0,1);Atomics.notify(new Int32Array(barrier),0,2);}}else accept(message);});}));
 const outcomes=await Promise.all(results);assert.deepEqual(outcomes.map(result=>result.status).sort(),[200,409],JSON.stringify(outcomes));assert.equal(f.wallet(),initial-1000);assert.equal(f.all('SELECT * FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE subscriber_id=?)',uid).length,2);assert.equal(f.all("SELECT * FROM reference_wallet_entries WHERE type='invoice_payment'").length,2);
});

test('actual createService reference dispatch wires purchase quotes, creation, renewal and batch confirmation',t=>{
 const f=fixture(t);f.topup(8000);const actor=f.partners[0],ref=(method,path,body={},who=actor)=>{const response=f.s.referenceRequest({actor:who,method,path,body,query:{}});assert.ok(response);assert.equal(typeof response.then,'undefined');return response.data;};
 const q=ref('POST','/user-purchase-quote',{plan_id:f.plan.id});assert.equal(q.reseller_id,actor.reseller_id);assert.equal(q.reseller_name,'Purchase partner 1');
 const body={...f.row(),request_id:randomUUID(),quote_token:q.quote_token},created=ref('POST','/users',body);assert.equal(created.purchase.invoice.status,'paid');assert.deepEqual(ref('POST','/users',body),created);assert.equal(f.wallet(),7000);
 const rq=ref('GET',`/users/${created.user.id}/renewal-quote`),renewed=ref('POST',`/users/${created.user.id}/renew`,{request_id:randomUUID(),quote_token:rq.quote_token,expected_valid_until:rq.expected_valid_until});assert.equal(renewed.id,renewed.purchase.invoice.id);assert.equal(renewed.status,'paid');assert.equal(f.wallet(),6000);
 assert.throws(()=>ref('GET',`/users/${created.user.id}/renewal-quote`,{},f.partners[1]),{status:404});
 const rows=[f.row(),f.row()],preview=ref('POST','/users/bulk',{mode:'create',dry_run:true,rows});assert.equal(f.wallet(),6000);const batch=ref('POST','/users/bulk',{mode:'create',dry_run:false,request_id:randomUUID(),rows,batch_quote_token:preview.batch_quote_token});assert.equal(batch.items.length,2);assert.equal(f.wallet(),4000);
 const direct=ref('POST','/users',f.row(),f.admin);assert.equal(direct.purchase.invoice.status,'pending');assert.equal(direct.purchase.payment_mode,'unpaid_invoice');assert.equal(direct.user.valid_until,null);
});
test('bulk wallet refusal identifies the failing row and rolls back earlier rows',t=>{
 const f=fixture(t);f.topup(1500);
 const rows=[f.row(),f.row()],before=f.snapshot();
 assert.throws(()=>f.api.bulkUsers(f.partners[0],{mode:'create',dry_run:true,rows}),/Row 2 — Insufficient/);
 assert.deepEqual(f.snapshot(),before);
});

test('admin migration keeps Excel Beirut expiry and blocked flag without a sale',t=>{
 const f=fixture(t),reseller_id=f.partners[0].reseller_id;
 const rows=['active','suspended'].map((status,i)=>({username:'migrate'+i,name:'Demo',reseller_id,plan_id:f.plan.id,status,expiry_serial:46023.5+i}));
 const request={mode:'migrate-new',rows,dry_run:true},before=f.snapshot();
 assert.throws(()=>f.api.bulkUsers(f.partners[0],request));
 assert.throws(()=>f.api.bulkUsers(f.admin,{...request,rows:[{...rows[0],expiry_serial:0}]}));
 const preview=f.api.bulkUsers(f.admin,request);
 assert.deepEqual(f.snapshot(),before);
 assert.equal(preview.items[0].valid_until,'2026-01-01T10:00:00.000Z');
 const body={...request,dry_run:false,request_id:randomUUID()};
 const result=f.api.bulkUsers(f.admin,body);
 assert.deepEqual(result.items,preview.items);
 assert.deepEqual(f.api.bulkUsers(f.admin,body),result);
 assert.equal(f.wallet(),0);
 assert.equal(f.all('SELECT * FROM invoices').length,0);
 assert.equal(f.get('SELECT status FROM subscribers WHERE username=?','migrate1').status,'suspended');
 assert.throws(()=>f.api.bulkUsers(f.admin,request));
});
