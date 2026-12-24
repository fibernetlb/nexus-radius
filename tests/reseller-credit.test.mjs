import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function setup(t) {
 const secret=randomUUID();
 const s=createService({encryptionKey:'ac'.repeat(32),adminEmail:'credit-test',adminPassword:secret,timezone:'Asia/Beirut'});
 t.after(()=>s.close());
 const actor=s.login('credit-test',secret).actor;
 const call=(method,path,body={},query={})=>s.referenceRequest({actor,method,path,body,query}).data;
 const cycle='/settings/preferences/billing-cycle';
 const enable=(value=true)=>call('PATCH',cycle,{revision:call('GET',cycle).revision,values:{allow_reseller_credit:value,separate_customer_price:true,retail_invoices:true}});
 const plan=s.createPlan(actor,{name:'Prepaid',price_cents:1300,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const reseller=call('POST','/resellers',{name:'Credit reseller',login:'reseller-example',password:randomUUID(),credit_limit_cents:0});
 const setCap=credit_limit_cents=>call('PATCH','/resellers/'+reseller.id,{revision:call('GET','/resellers/'+reseller.id).revision,credit_limit_cents});
 const wallet={owner_kind:'reseller',owner_id:reseller.id};
 const amount=()=>call('GET','/money/wallet',{},wallet).balance_cents;
 const move=(direction,cents)=>call('POST','/money/wallet',{...wallet,direction,amount_cents:cents,confirm_amount_cents:cents,request_id:randomUUID()});
 const sale=()=>{
   const price={plan_id:plan.id,reseller_id:reseller.id}, q=call('POST','/user-purchase-quote',price);
   const payload={...price,username:randomUUID(),name:'Test customer',password:randomUUID(),request_id:randomUUID(),quote_token:q.quote_token};
   return {q,confirm:()=>call('POST','/users',payload)};
 };
 return {s,call,enable,sale,setCap,move,amount,actor,reseller,plan};
}
test('service credit is opt-in and enforced on commit, manual debits stay prepaid and top-ups restore credit', t=>{
 const f=setup(t);
 f.setCap(1300);
 assert.equal(f.sale().q.can_purchase,false);
 f.enable();
 const first=f.sale();
 assert.equal(first.q.wallet_after_cents,-1300);
 assert.equal(first.q.credit_limit_cents,1300);
 assert.equal(first.q.can_purchase,true);
 f.setCap(1299);
 assert.throws(first.confirm,{status:409});
 assert.equal(f.amount(),0);
 f.setCap(1300);
 assert.throws(()=>f.move('withdraw',1),{status:409});
 const approved=f.sale(),issued=approved.confirm();
 assert.deepEqual(approved.confirm(),issued);
 assert.equal(f.amount(),-1300);
 assert.equal(f.sale().q.can_purchase,false);
 assert.throws(()=>f.setCap(1299),{status:409});
 assert.throws(()=>f.move('withdraw',1),{status:409});
 assert.equal(f.s.db.prepare('select count(*) n from retail_invoices').get().n,1);
 assert.equal(f.s.db.prepare('select count(*) n from payments').get().n,1);
 f.enable(false);
 assert.throws(()=>f.s.updateBillingSettings(f.actor,{revision:0,currency:'EUR',quota_bytes_per_mb:1000000}),/Settle reseller debt/);
 f.move('add',700);
 assert.equal(f.amount(),-600);
 f.move('add',600);
 assert.equal(f.amount(),0);
 f.setCap(0);
 f.enable();
 assert.equal(f.sale().q.can_purchase,false);
});
test('changing billing currencies requires a new explicit credit limit',t=>{
 const f=setup(t);
 f.enable();
 f.setCap(2000);
 f.s.updateBillingSettings(f.actor,{revision:0,currency:'EUR',quota_bytes_per_mb:1000000});
 const q=f.sale().q;
 assert.equal(q.credit_limit_cents,0);
 assert.equal(q.can_purchase,false);
 f.setCap(1600);
 assert.equal(f.sale().q.credit_limit_cents,1600);
 assert.deepEqual(f.s.db.prepare('pragma foreign_key_check').all(),[]);
});

test('approved withdrawals use only active credit and stop exactly at the floor',t=>{
 const f=setup(t);
 const request=(amount,request_id=randomUUID())=>f.call('POST','/money/withdrawals',{
   from_reseller_id:f.reseller.id,amount_cents:amount,confirm_amount_cents:amount,request_id});
 f.setCap(5000);
 assert.throws(()=>request(1),{status:409});
 f.move('add',1250);
 f.enable();
 const key=randomUUID();
 const first=request(3000,key);
 assert.ok(first.posted_at);
 assert.deepEqual(request(3000,key),first);
 assert.equal(f.amount(),-1750);
 assert.throws(()=>request(3251),{status:409});
 assert.equal(f.amount(),-1750);
 assert.ok(request(3250).posted_at);
 assert.equal(f.amount(),-5000);
 assert.throws(()=>request(1),{status:409});
 f.move('add',500);
 f.enable(false);
 assert.throws(()=>request(1),{status:409});
 assert.equal(f.amount(),-4500);
});

test('pending withdrawal checks the current limit at posting',t=>{
 const f=setup(t);
 f.setCap(5000);f.enable();
 assert.throws(()=>f.call('POST','/money/withdrawals',{from_reseller_id:f.reseller.id,amount_cents:5001,
   confirm_amount_cents:5001,payment_status:'not_paid',request_id:randomUUID()}),{status:409});
 const row=f.call('POST','/money/withdrawals',{from_reseller_id:f.reseller.id,amount_cents:5000,
   confirm_amount_cents:5000,payment_status:'not_paid',request_id:randomUUID()});
 const decide=(r,verb)=>f.call('POST','/money/transfers/'+r.id+'/'+verb,{revision:r.revision,request_id:randomUUID()});
 const approved=decide(row,'approve');
 f.setCap(4999);
 assert.throws(()=>decide(approved,'mark-paid'),{status:409});
 assert.equal(f.amount(),0);
 f.setCap(5000);
 assert.ok(decide(approved,'mark-paid').posted_at);
 assert.equal(f.amount(),-5000);
});
