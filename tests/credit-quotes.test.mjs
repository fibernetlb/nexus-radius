import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function fixture(t) {
  const password=randomUUID();
  const service=createService({dbPath:':memory:',encryptionKey:'e5'.repeat(32),timezone:'UTC',adminEmail:'quote-tests',adminPassword:password});
  t.after(()=>service.close());
  const actor=service.login('quote-tests',password).actor;
  const post=(path,body,method='POST')=>service.referenceRequest({actor,path,method,body,query:{}}).data;
  const get=(path,query={})=>service.referenceRequest({actor,path,method:'GET',query,body:{}}).data;
  const plan=service.createPlan(actor,{name:'Quote plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,
    down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  const partner=service.createReseller(actor,{name:'Quote reseller',email:'quotes@example.test',password:randomUUID()});
  const data={plan_id:plan.id,reseller_id:partner.id},owner={owner_kind:'reseller',owner_id:partner.id};
  const limit=credit_limit_cents=>{
    const path='/resellers/'+partner.id;
    post(path,{credit_limit_cents,revision:get(path).revision},'PATCH');
  };
  const enable=allow_reseller_credit=>{
    const path='/settings/preferences/billing-cycle';
    post(path,{values:{allow_reseller_credit},revision:get(path).revision},'PATCH');
  };
  const add=amount_cents=>post('/money/wallet',{...owner,direction:'add',amount_cents,confirm_amount_cents:amount_cents,request_id:randomUUID()});
  const preview=()=>post('/user-purchase-quote',data);
  const buyer=()=>({...data,name:'Synthetic buyer',username:randomUUID(),password:randomUUID()});
  const create=(quote=preview())=>post('/users',{...buyer(),request_id:randomUUID(),quote_token:quote.quote_token});
  const state=()=>({
    balance:get('/money/wallet',owner).balance_cents,
    subscribers:service.db.prepare('SELECT id,valid_until FROM subscribers ORDER BY id').all(),
    invoices:service.db.prepare('SELECT id,status FROM invoices ORDER BY id').all(),
    debits:service.db.prepare('SELECT COUNT(*) n FROM reference_wallet_entries').get().n
  });
  limit(3000);
  enable(true);
  return {post,get,limit,enable,add,preview,buyer,create,state};
}

test('a cash-funded quote cannot turn into an unreviewed credit purchase',t=>{
  const f=fixture(t);
  f.add(1000);
  const quoted=f.preview();
  assert.equal(quoted.wallet_after_cents,0);
  assert.equal(quoted.credit_draw_cents,0);
  f.create();
  const before=f.state();
  assert.throws(()=>f.create(quoted),{status:409});
  assert.deepEqual(f.state(),before);
  const next=f.preview();
  assert.equal(next.credit_draw_cents,1000);
  f.create(next);
  assert.equal(f.state().balance,-1000);
  assert.equal(f.preview().credit_after_cents,2000);
  assert.equal(f.preview().credit_draw_cents,1000);
});

test('positive credit limit changes and newly enabled credit invalidate the prior quote',t=>{
  const f=fixture(t);
  const granted=f.preview();
  f.limit(2000); // The price is still covered, but the terms have changed.
  assert.throws(()=>f.create(granted),{status:409});
  f.enable(false);
  const refused=f.preview();
  assert.equal(refused.can_purchase,false);
  f.enable(true);
  assert.throws(()=>f.create(refused),{status:409});
  assert.equal(f.state().debits,0);
});

test('credit renewal quotes track balance changes and completed requests stay idempotent',t=>{
  const f=fixture(t),created=f.create(),path='/users/'+created.user.id;
  const request=q=>({request_id:randomUUID(),quote_token:q.quote_token,expected_valid_until:q.expected_valid_until});
  const original=request(f.get(path+'/renewal-quote'));
  f.add(500);
  const before=f.state();
  assert.throws(()=>f.post(path+'/renew',original),{status:409});
  assert.deepEqual(f.state(),before);
  const renewed=request(f.get(path+'/renewal-quote'));
  const receipt=f.post(path+'/renew',renewed);
  assert.equal(f.state().balance,-1500);
  f.add(100);
  assert.deepEqual(f.post(path+'/renew',renewed),receipt);
  assert.equal(f.state().balance,-1400);
});

test('credit-enabled bulk previews retain the cumulative debt and stale batches roll back in full',t=>{
  const f=fixture(t),rows=[f.buyer(),f.buyer()];
  f.add(500);
  const preview=f.post('/users/bulk',{mode:'create',dry_run:true,rows});
  assert.deepEqual(preview.purchases.map(row=>row.credit_after_cents),[500,1500]);
  assert.deepEqual(preview.purchases.map(row=>row.credit_draw_cents),[500,1000]);
  f.create();
  const before=f.state();
  assert.throws(()=>f.post('/users/bulk',{mode:'create',dry_run:false,rows,request_id:randomUUID(),batch_quote_token:preview.batch_quote_token}),{status:409});
  assert.deepEqual(f.state(),before);
});

test('prepaid-only previews still work after a top-up with no credit terms',t=>{
  const f=fixture(t);
  f.enable(false);
  const quoted=f.preview();
  assert.equal(quoted.can_purchase,false);
  f.add(1000);
  f.create(quoted);
  assert.equal(f.state().balance,0);
});
