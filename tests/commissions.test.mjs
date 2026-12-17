import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createService} from '../src/service.mjs';

function fixture(t){
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-16T12:00:00Z')});
  const password=randomUUID();
  const s=createService({adminEmail:'ledger-test',adminPassword:password,encryptionKey:'83'.repeat(32),timezone:'Asia/Beirut'});
  t.after(()=>s.close());
  const a=s.login('ledger-test',password).actor;
  const req=(method,path,body={},query={},actor=a)=>s.referenceRequest({actor,method,path,body,query}).data;
  const catalog=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url)));
  for(const [i,c] of catalog.services.entries())Object.assign(c.records[0].info,{'default-price':[13,16,20,25,35,45,55][i],'monthly-start':5});
  const plans=s.importCatalogue(a,catalog).plans;
  const six=plans.find(p=>p.price_cents===1300).id,eight=plans.find(p=>p.price_cents===1600).id;
  const add=(name,parent_reseller_id,services=[])=>req('POST','/resellers',{name,login:name,password,services,...(parent_reseller_id?{parent_reseller_id}:{})});
  const parent=add('partner',null,[{plan_id:six,price_cents:1300},{plan_id:eight,price_cents:1600}]);
  const owner=add('branch',parent.id,[{plan_id:six,price_cents:2000},{plan_id:eight,price_cents:2500}]);
  for(const [name,values] of Object.entries({'billing-cycle':{enabled:true,day:5,expiry_time:'12:00',prorate:true,separate_customer_price:true,retail_invoices:true},'user-policies':{pay_parent_commissions:true,allow_downgrade:true,autorecharge_on_renew:true}}))
    req('PATCH','/settings/preferences/'+name,{revision:0,values});
  const funds=(id,n)=>req('POST','/money/wallet',{owner_kind:'reseller',owner_id:id,direction:n>0?'add':'withdraw',amount_cents:Math.abs(n),confirm_amount_cents:Math.abs(n),request_id:randomUUID()});
  funds(owner.id,20000);
  const balance=id=>req('GET','/money/wallet',{},{owner_kind:'reseller',owner_id:id}).balance_cents;
  const sale=(plan_id=six)=>{
    const options={plan_id,reseller_id:owner.id,own_price:true,own_price_cents:3100,discount_percent:10};
    const q=req('POST','/user-purchase-quote',options);
    const body={...options,name:'Internal fixture',username:randomUUID(),password,request_id:randomUUID(),quote_token:q.quote_token};
    const result=req('POST','/users',body);
    assert.deepEqual(req('POST','/users',body),result);
    return result;
  };
  const refund=(sale,amount)=>req('POST','/users/'+sale.user.id+'/actions/refund',{request_id:randomUUID(),invoice_id:sale.purchase.invoice.id,
    method:'original_wallet',amount_cents:amount,confirm_amount_cents:amount,reference:randomUUID(),reason:'Synthetic refund',keep_service:true});
  const report=(actor=a)=>req('GET','/report',{}, {type:'commission',from:'2026-12-01',to:'2027-02-01'},actor).items;
  return {s,req,a,password,funds,balance,sale,refund,report,parent,owner,six,eight};
}
test('paid sales and renewals match signed price differences and report only to the beneficiary',t=>{
  const f=fixture(t),sale=f.sale(),second=f.sale(f.eight);
  assert.equal(sale.purchase.invoice.amount_cents,1290);
  assert.equal(second.purchase.invoice.amount_cents,1613);
  assert.equal(f.balance(f.parent.id),451+581);
  assert.deepEqual(f.report().map(x=>x.commission_cents).sort(),[451,581]);
  assert.equal(f.report(f.s.login('partner',f.password).actor).length,2);
  assert.equal(f.report(f.s.login('branch',f.password).actor).length,0);
  const path='/users/'+sale.user.id;
  const q=f.req('GET',path+'/renewal-quote'),body={request_id:randomUUID(),quote_token:q.quote_token,expected_valid_until:q.expected_valid_until};
  const renewal=f.req('POST',path+'/renew',body);
  assert.deepEqual(f.req('POST',path+'/renew',body),renewal);
  assert.equal(f.balance(f.parent.id),451+581+700);
  assert.equal(f.report().find(x=>x.kind==='renewal').base_cents,1300);
  f.refund(second,1613);
  assert.equal(f.balance(f.parent.id),451+700);
  assert.equal(f.report().find(x=>x.kind==='refund').commission_cents,-581);
});
test('split refunds recover the exact commission, and insufficient parent funds roll back the whole adjustment',t=>{
  const f=fixture(t),sale=f.sale();
  f.funds(f.parent.id,-450);
  assert.throws(()=>f.refund(sale,1290),/parent wallet/);
  assert.equal(f.balance(f.owner.id),18710);
  assert.equal(f.report().length,1);
  f.funds(f.parent.id,450);
  f.refund(sale,26);f.refund(sale,1264);
  assert.equal(f.balance(f.parent.id),0);
  assert.equal(f.balance(f.owner.id),20000);
  assert.equal(f.report().reduce((n,row)=>n+row.commission_cents,0),0);
  assert.throws(()=>f.s.db.exec('DELETE FROM reseller_commissions'),/immutable/);
});
test('a changed parent price invalidates a purchase confirmation',t=>{
  const f=fixture(t);
  const options={plan_id:f.six,reseller_id:f.owner.id};
  const q=f.req('POST','/user-purchase-quote',options);
  const row=f.s.db.prepare('SELECT id FROM reseller_services WHERE plan_id=? AND reseller_id=?').get(f.six,f.parent.id);
  f.s.updateResellerService(f.a,row.id,{price_cents:1400});
  assert.throws(()=>f.req('POST','/users',{...options,username:randomUUID(),password:f.password,name:'Failed',request_id:randomUUID(),quote_token:q.quote_token}),e=>e.status===409);
  assert.equal(f.report().length,0);
  assert.equal(f.balance(f.owner.id),20000);
});
