import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createService } from '../src/service.mjs';

function fixture(t,{source=1600,funds=10000,start='2026-12-05T10:00:00Z',withParent=false}={}) {
  let now=Date.parse(start);
  t.mock.method(Date,'now',()=>now);
  const password=randomUUID();
  const s=createService({adminEmail:'change-test',adminPassword:password,encryptionKey:'7f'.repeat(32),timezone:'Asia/Beirut'});
  t.after(()=>s.close());
  const db=s.db,admin=s.login('change-test',password).actor;
  function partner(name){
    const password=randomUUID(),row=s.createReseller(admin,{name,email:name+'@example.test',password});
    return s.login(row.email,password).actor;
  }
  const actor=partner('owner'),reseller_id=actor.reseller_id;
  const ref=(method,path,body={},who=actor)=>s.referenceRequest({actor:who,method,path,body,query:{}}).data;
  const catalog=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url)));
  for(const [i,row] of catalog.services.entries()){
    Object.assign(row.records[0].info,{'default-price':[13,16,20,25,35,45,55][i],'monthly-start':5});
  }
  const plans=s.importCatalogue(admin,catalog).plans,plan=price=>plans.find(p=>p.price_cents===price);
  const setting=(name,values)=>db.prepare(`INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at)
    VALUES(?,?,'{}',1,?) ON CONFLICT(section) DO UPDATE SET payload_json=excluded.payload_json,revision=revision+1`)
    .run(name,JSON.stringify(values),new Date(now).toISOString());
  setting('billing-cycle',{enabled:true,day:5,expiry_time:'12:00',prorate:true,separate_customer_price:true,retail_invoices:true});
  setting('user-policies',{allow_downgrade:true,allow_downgrade_no_refund:false,pay_parent_commissions:withParent});
  const parent=withParent?partner('parent'):null;
  if(parent){
    ref('PATCH','/resellers/'+reseller_id,{revision:0,parent_reseller_id:parent.reseller_id},admin);
    for(const [price,cost] of [[1600,1200],[1300,1000]])
      s.createResellerService(admin,{reseller_id:parent.reseller_id,plan_id:plan(price).id,price_cents:cost});
  }
  const wallet={owner_kind:'reseller',owner_id:reseller_id};
  const topup=amount=>ref('POST','/money/wallet',{...wallet,direction:'add',request_id:randomUUID(),
    amount_cents:amount,confirm_amount_cents:amount},admin);
  topup(funds);
  const plan_id=plan(source).id;
  const original=ref('POST','/user-purchase-quote',{plan_id});
  const purchase=ref('POST','/users',{name:'Change fixture',username:randomUUID(),password:randomUUID(),
    plan_id,request_id:randomUUID(),quote_token:original.quote_token});
  const id=purchase.user.id,path='/users/'+id;
  const at=time=>{now=Date.parse(time);};
  const balance=()=>s.referenceRequest({actor,method:'GET',path:'/money/wallet',body:{},query:wallet}).data.balance_cents;
  const user=()=>db.prepare('SELECT plan_id,valid_until FROM subscribers WHERE id=?').get(id);
  const quote=(price,who)=>ref('POST',path+'/plan-change-quote',{plan_id:plan(price).id},who);
  const request=q=>({request_id:randomUUID(),plan_id:q.plan_id,quote_token:q.quote_token,reason:'Requested service change',
    confirm_credit_cents:q.credit_cents,confirm_debit_cents:q.debit_cents});
  const confirm=(body,who)=>ref('POST',path+'/plan-change',body,who);
  const snapshot=()=>['invoices','payments','retail_invoices','retail_payments','daily_usage','policy_monthly_usage']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  const refund=amount=>ref('POST',path+'/actions/refund',{request_id:randomUUID(),invoice_id:purchase.purchase.invoice.id,
    method:'original_wallet',amount_cents:amount,confirm_amount_cents:amount,reference:randomUUID(),reason:'Prior partial return',keep_service:true},admin);
  return {s,db,admin,actor,partner,parent,plan,id,setting,purchase,path,ref,at,balance,topup,user,quote,request,confirm,snapshot,refund};
}

test('day-five downgrade examples, auditable original-wallet credit and retry preserve all usage and billing history',t=>{
  const f=fixture(t);
  f.at('2026-12-09T14:00:00Z');
  const earlier=f.quote(1300);
  assert.equal(earlier.remaining_days,26);
  assert.equal(earlier.credit_cents,252);
  f.at('2026-12-13T14:00:00Z');
  f.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)')
    .run(f.id,'2026-12-13',7123456789,210000000);
  f.db.prepare('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)')
    .run(f.id,'2026-12',30000000000);
  const q=f.quote(1300),prior=f.user(),balance=f.balance(),history=f.snapshot();
  assert.equal(q.remaining_days,22);
  assert.equal(q.cycle_days,31);
  assert.equal(q.credit_cents,213);
  assert.equal(q.debit_cents,0);
  assert.equal(q.direction,'downgrade');
  const body=f.request(q),result=f.confirm(body);
  assert.equal(result.status,'applied');
  assert.equal(f.user().plan_id,q.plan_id);
  assert.equal(f.user().valid_until,prior.valid_until);
  assert.equal(f.balance(),balance+213);
  const line=f.db.prepare('SELECT * FROM reference_wallet_entries WHERE id=?').get(result.wallet_entry_id);
  assert.equal(line.invoice_id,f.purchase.purchase.invoice.id);
  assert.equal(line.amount_cents,213);
  assert.equal(line.type,'plan_change_credit');
  assert.deepEqual(f.snapshot(),history);
  f.at('2026-12-14T14:00:00Z');
  assert.deepEqual(f.confirm(body),result);
  assert.throws(()=>f.confirm({...body,reason:'Another action'}),{status:409});
  assert.throws(()=>f.confirm({...body,request_id:randomUUID()}),{status:409});
  assert.equal(f.balance(),balance+213);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM plan_changes').get().n,1);
  assert.throws(()=>f.db.exec('DELETE FROM plan_changes'),/immutable/);
  assert.throws(()=>f.refund(1600-213+1),{status:409});
});

test('upgrades charge the quoted remaining amount once, with no new service term',t=>{
  const f=fixture(t,{source:1300});
  f.at('2026-12-13T14:00:00Z');
  const q=f.quote(1600),before=f.balance();
  assert.equal(q.debit_cents,223);
  assert.equal(q.remaining_days,23);
  assert.equal(q.credit_cents,0);
  const body=f.request(q),receipt=f.confirm(body);
  assert.deepEqual(f.confirm(body),receipt);
  assert.equal(f.balance(),before-223);
  f.at('2026-12-16T14:00:00Z');
  const second=f.quote(2000);
  assert.equal(second.remaining_days,20);
  assert.equal(second.debit_cents,258);
  f.confirm(f.request(second));
  assert.equal(f.balance(),before-223-258);
  assert.equal(f.user().valid_until,q.valid_until);
});

test('scope, stale balance, stale date, exact confirmation and insufficient funds reject without writes',t=>{
  const f=fixture(t,{funds:1600}),other=f.partner('other');
  f.at('2026-12-13T14:00:00Z');
  assert.throws(()=>f.quote(1300,other),{status:404});
  const unaffordable=f.quote(2000);
  assert.equal(unaffordable.can_apply,false);
  assert.throws(()=>f.confirm(f.request(unaffordable)),{status:409});
  const original=f.request(f.quote(1300));
  assert.throws(()=>f.confirm(original,other),{status:404});
  assert.throws(()=>f.confirm({...original,confirm_credit_cents:400}),{status:409});
  f.topup(100);
  assert.throws(()=>f.confirm(original),{status:409});
  const newer=f.request(f.quote(1300));
  f.at('2026-12-14T14:00:00Z');
  assert.throws(()=>f.confirm(newer),{status:409});
  assert.equal(f.balance(),100);
  assert.equal(f.user().plan_id,f.plan(1600).id);
});

test('policy, unreturned amount, original owner and future prepaid periods must agree',t=>{
  const f=fixture(t);
  f.at('2026-12-13T14:00:00Z');
  f.setting('user-policies',{allow_downgrade:false});
  assert.throws(()=>f.quote(1300),{status:409});
  f.setting('user-policies',{allow_downgrade:true});
  f.refund(1500);
  assert.throws(()=>f.quote(1300),{status:409});
  const next=f.ref('GET',f.path+'/renewal-quote');
  f.ref('POST',f.path+'/renew',{quote_token:next.quote_token,request_id:randomUUID(),expected_valid_until:next.expected_valid_until});
  assert.throws(()=>f.quote(1300),{status:409});
  const other=f.partner('other');
  f.db.prepare('UPDATE subscribers SET reseller_id=? WHERE id=?').run(other.reseller_id,f.id);
  assert.throws(()=>f.quote(1300,other),{status:409});
});

test('late failure rolls back credit, profile, receipt and operation together',t=>{
  const f=fixture(t),body=f.request(f.quote(1300)),original=f.user(),balance=f.balance();
  f.db.exec("CREATE TRIGGER stop_change BEFORE INSERT ON plan_changes BEGIN SELECT RAISE(ABORT,'Simulated receipt failure'); END");
  assert.throws(()=>f.confirm(body),/Simulated receipt failure/);
  assert.deepEqual(f.user(),original);
  assert.equal(f.balance(),balance);
  f.db.exec('DROP TRIGGER stop_change');
  assert.equal(f.confirm(body).status,'applied');
});

test('the original reseller rate, not retail price, applies to each step of a downgrade',t=>{
  const f=fixture(t,{source:2000});
  f.at('2026-12-13T14:00:00Z');
  f.s.createResellerService(f.admin,{reseller_id:f.actor.reseller_id,plan_id:f.plan(1600).id,price_cents:1500});
  const first=f.quote(1600);
  assert.equal(first.credit_cents,355);
  f.confirm(f.request(first));
  const second=f.quote(1300);
  assert.equal(second.from_price_cents,1500);
  assert.equal(second.credit_cents,142);
  f.confirm(f.request(second));
  assert.equal(f.balance(),10000-2000+355+142);
  assert.throws(()=>f.refund(2000-355-142+1),{status:409});
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM retail_invoices').get().n,1);
});

test('a new target rate, service restriction or pending renewal invalidates a quote without charging',t=>{
  const f=fixture(t),initial=f.balance(),old=f.request(f.quote(1300));
  const rule=f.s.createResellerService(f.admin,{reseller_id:f.actor.reseller_id,plan_id:f.plan(1300).id,price_cents:1200});
  assert.throws(()=>f.confirm(old),{status:409});
  f.s.deleteResellerService(f.admin,rule.id);
  assert.throws(()=>f.quote(1300),{status:403});
  const newer=f.request(f.quote(2000));
  f.s.createInvoice(f.admin,{subscriber_id:f.id});
  assert.throws(()=>f.confirm(newer),{status:409});
  assert.equal(f.balance(),initial);
});

test('a mid-cycle purchase uses the full-price difference once and never refunds an entire month',t=>{
  const f=fixture(t,{start:'2026-12-09T14:00:00Z'});
  assert.equal(f.purchase.purchase.invoice.amount_cents,1394);
  f.at('2026-12-13T14:00:00Z');
  const q=f.quote(1300);
  assert.equal(q.from_price_cents,1600);
  assert.equal(q.credit_cents,213);
  f.confirm(f.request(q));
  assert.equal(f.balance(),10000-1394+213);
});

test('downgrades exclude the local change date even before noon and upgrade quotes include it',t=>{
  const f=fixture(t,{source:2000});
  for(const time of ['2026-12-16T22:01:00Z','2026-12-17T09:00:00Z','2026-12-17T21:59:59Z']){
    f.at(time);
    const q=f.quote(1300);
    assert.equal(q.remaining_days,18);
    assert.equal(q.credit_cents,406);
    assert.equal(f.quote(2500).remaining_days,19);
  }
});

test('a verified paid upgrade increases the returnable amount and its prior credits cannot be counted twice',t=>{
  const f=fixture(t,{source:1300,funds:10000});
  f.at('2026-12-13T14:00:00Z');
  const up=f.quote(5500);
  f.confirm(f.request(up));
  const down=f.quote(1300);
  assert.ok(down.credit_cents>f.purchase.purchase.invoice.amount_cents);
  const body=f.request(down),result=f.confirm(body);
  assert.deepEqual(f.confirm(body),result);
  assert.equal(f.balance(),10000-1300-up.debit_cents+down.credit_cents);
  const details=JSON.parse(f.db.prepare('SELECT details_json FROM plan_changes WHERE id=?').get(result.id).details_json);
  assert.equal(details.paid_upgrade_cents,up.debit_cents);
  assert.throws(()=>f.refund(1),{status:409});
  assert.throws(()=>f.confirm({...body,request_id:randomUUID()}),{status:409});
});

test('plan change binds the auto-recharge authorization, and cancels it only on successful confirmation',t=>{
  const f=fixture(t),before=f.request(f.quote(1300)),until=f.user().valid_until;
  f.db.prepare(`INSERT INTO auto_recharge(subscriber_id,reseller_id,plan_id,authorized_by,enabled,mode,amount_cents,currency,
    terms_hash,expected_valid_until,next_at,revision,last_status,updated_at)
    VALUES(?,?,?,?,1,'once',1600,'USD',?,?,?,1,'scheduled',?)`)
    .run(f.id,f.actor.reseller_id,f.plan(1600).id,f.actor.id,'a'.repeat(64),until,until,new Date(Date.now()).toISOString());
  const schedule=()=>f.db.prepare('SELECT enabled,next_at,revision FROM auto_recharge WHERE subscriber_id=?').get(f.id);
  assert.throws(()=>f.confirm(before),{status:409});
  assert.equal(schedule().enabled,1);
  const current=f.quote(1300);
  assert.equal(current.cancels_auto_recharge,true);
  f.confirm(f.request(current));
  assert.deepEqual({...schedule()},{enabled:0,next_at:null,revision:2});
});

test('an assigned parent receives the exact quoted commission reversal alongside a single reseller credit',t=>{
  const f=fixture(t,{withParent:true});
  f.at('2026-12-13T14:00:00Z');
  const q=f.quote(1300),body=f.request(q);
  assert.equal(q.credit_cents,213);
  assert.equal(q.parent_commission.parent_reseller_id,f.parent.reseller_id);
  assert.equal(q.parent_commission.debit_cents,71);
  const result=f.confirm(body);
  assert.deepEqual(f.confirm(body),result);
  assert.equal(f.db.prepare("SELECT SUM(commission_cents) n FROM reseller_commissions").get().n,329);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM reference_wallet_entries WHERE type='commission_reversal'").get().n,1);
  assert.equal(f.balance(),10000-1600+213);
});

test('downgrade quotes use the expiry shortened by a prorated wallet refund',t=>{
 const f=fixture(t);
 f.setting('user-policies',{allow_downgrade:true});
 f.at('2026-12-13T14:00:00Z');
 const before=f.quote(1300);
 const receipt=f.ref('POST',f.path+'/actions/refund',{request_id:randomUUID(),invoice_id:f.purchase.purchase.invoice.id,
  method:'original_wallet',amount_cents:400,confirm_amount_cents:400,reference:randomUUID(),reason:'Partial refund',adjust_expiry:true},f.admin);
 assert.equal(receipt.days_removed,7.75);
 const after=f.quote(1300);
 assert.equal(after.valid_until,receipt.after_expiry);
 assert.ok(after.remaining_days<before.remaining_days);
 assert.ok(after.credit_cents<before.credit_cents);
});
