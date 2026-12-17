import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

function fixture(t) {
  const adminPassword=randomUUID();
  const s=createService({encryptionKey:'ea'.repeat(32),adminEmail:'pricing-admin',adminPassword,timezone:'UTC'});
  t.after(()=>s.close());
  const admin=s.login('pricing-admin',adminPassword).actor;
  const reseller=s.createReseller(admin,{name:'Pricing reseller',email:'pricing@example.test',password:randomUUID()});
  const plan=s.createPlan(admin,{name:'Pricing plan',price_cents:1300,currency:'USD',cycle_days:30,daily_quota_bytes:1000,
    down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const run=(sql,...args)=>s.db.prepare(sql).run(...args);
  const setSeparation=enabled=>run(`INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at)
    VALUES ('billing-cycle',?,'{}',1,?) ON CONFLICT(section) DO UPDATE SET
    payload_json=excluded.payload_json,revision=revision+1,updated_at=excluded.updated_at`,
    JSON.stringify({separate_customer_price:enabled}),new Date().toISOString());
  const ref=(method,path,body={},query={})=>s.referenceRequest({actor:admin,method,path,body,query}).data;
  const wallet={owner_kind:'reseller',owner_id:reseller.id};
  ref('POST','/money/wallet',{...wallet,direction:'add',amount_cents:10000,confirm_amount_cents:10000,request_id:randomUUID()});
  const balance=()=>ref('GET','/money/wallet',{},wallet).balance_cents;
  const pricing={plan_id:plan.id,reseller_id:reseller.id,own_price:true,own_price_cents:2000};
  const request=(price=pricing)=>{
    const quote=ref('POST','/user-purchase-quote',price);
    const body={...price,name:'Pricing subscriber',username:randomUUID(),password:randomUUID(),request_id:randomUUID(),quote_token:quote.quote_token};
    return {quote,confirm:()=>ref('POST','/users',body)};
  };
  const renewal=id=>{
    const quote=ref('GET','/users/'+id+'/renewal-quote');
    const body={request_id:randomUUID(),quote_token:quote.quote_token,expected_valid_until:quote.expected_valid_until};
    return {quote,confirm:()=>ref('POST','/users/'+id+'/renew',body)};
  };
  return {s,admin,pricing,ref,request,renewal,balance,setSeparation};
}

test('separate customer pricing preserves reseller cost on add and renewal, including exact retries',t=>{
  const {s,admin,pricing,request,renewal,balance,setSeparation}=fixture(t);
  setSeparation(true);
  s.createResellerService(admin,{reseller_id:pricing.reseller_id,plan_id:pricing.plan_id,price_cents:900});
  const create=request();
  assert.equal(create.quote.amount_cents,900);
  const added=create.confirm();
  assert.equal(added.purchase.invoice.amount_cents,900);
  assert.equal(added.user.own_price_cents,2000);
  assert.deepEqual(create.confirm(),added);
  assert.equal(balance(),9100);
  const renew=renewal(added.user.id);
  assert.equal(renew.quote.amount_cents,900);
  const paid=renew.confirm();
  assert.equal(paid.amount_cents,900);
  assert.deepEqual(renew.confirm(),paid);
  assert.equal(balance(),8200);
  assert.equal(s.listInvoices(admin).length,2);
});

test('direct accounts retain manual own-price billing and a free retail override cannot lower the reseller cost',t=>{
  const {s,admin,pricing,request,renewal,balance,setSeparation}=fixture(t);
  setSeparation(true);
  const direct=request({...pricing,reseller_id:null});
  assert.equal(direct.quote.amount_cents,2000);
  const {purchase,user}=direct.confirm();
  assert.equal(purchase.invoice.amount_cents,2000);
  assert.equal(purchase.invoice.status,'pending');
  s.recordPayment(admin,purchase.invoice.id,{amount_cents:2000,reference:randomUUID()});
  const another=renewal(user.id).confirm();
  assert.equal(another.status,'pending');
  assert.equal(another.amount_cents,2000);
  assert.equal(balance(),10000);
  const free=request({...pricing,own_price_cents:0});
  assert.equal(free.quote.amount_cents,1300);
  assert.equal(free.confirm().purchase.invoice.amount_cents,1300);
  assert.equal(balance(),8700);
});

test('a pending invoice keeps its original amount when pricing changes, and only new renewals use the new cost',t=>{
  const {s,admin,request,renewal,balance,setSeparation}=fixture(t);
  setSeparation(false);
  const added=request().confirm();
  assert.equal(added.purchase.invoice.amount_cents,2000);
  const pending=s.createInvoice(admin,{subscriber_id:added.user.id});
  assert.equal(pending.amount_cents,2000);
  const oldQuote=renewal(added.user.id);
  setSeparation(true);
  assert.throws(oldQuote.confirm,{status:409});
  const current=renewal(added.user.id);
  assert.equal(current.quote.pending_invoice_id,pending.id);
  assert.equal(current.quote.amount_cents,2000);
  assert.equal(current.confirm().id,pending.id);
  assert.equal(renewal(added.user.id).confirm().amount_cents,1300);
  assert.equal(balance(),4700);
});
