import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../src/service.mjs';

function fixture(t, { assigned = true, funds = 5000, persistent = false } = {}) {
  let time = Date.parse('2026-12-17T17:00:00Z');
  t.mock.method(Date, 'now', () => time);
  const pass = randomUUID(), operationKey = randomBytes(32).toString('hex');
  const dir = persistent && mkdtempSync(join(tmpdir(),'recharge-test-'));
  const dbPath = dir ? join(dir,'recharge.sqlite') : ':memory:';
  const create = () => createService({adminEmail:'recharge-test',adminPassword:pass,
    encryptionKey:operationKey, timezone:'Asia/Beirut',dbPath});
  let s = create(), db = s.db;
  const reopen = () => {s.close(); s=create(); db=s.db;};
  t.after(() => {
    s.close();
    if (!dir) return;
    for (const file of ['recharge.sqlite','radius-events.sqlite']) {
      for (const suffix of ['','-wal','-shm']) rmSync(join(dir,file+suffix),{force:true});
    }
    rmdirSync(dir);
  });
  const admin = s.login('recharge-test', pass).actor;
  const ref = (actor, method, path, body = {}, query = {}) => s.referenceRequest({actor,method,path,body,query}).data;
  const prefs = '/settings/preferences/billing-cycle';
  ref(admin,'PATCH',prefs,{revision:ref(admin,'GET',prefs).revision,values:{
    enabled:true,day:5,expiry_time:'12:00',prorate:true,separate_customer_price:true,retail_invoices:true
  }});
  const policy = '/settings/preferences/user-policies';
  const switchPolicy = value => ref(admin,'PATCH',policy,{revision:ref(admin,'GET',policy).revision,values:{autorecharge_on_renew:value}});
  switchPolicy(true);
  const addOwner = () => {
    const password = randomUUID();
    const reseller = s.createReseller(admin,{name:'Synthetic reseller',email:randomUUID()+'@example.test',password});
    return s.login(reseller.email,password).actor;
  };
  const owner = addOwner();
  const catalogue = JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url)));
  // The packaged sample and private catalogue use different demonstration prices.
  catalogue.services[0].records[0].info['default-price'] = 13;
  const plan = s.importCatalogue(admin,catalogue).plans[0];
  const user = s.createSubscriber(assigned ? owner : admin,{name:'Synthetic user',username:randomUUID(),password:randomUUID(),plan_id:plan.id});
  const [initial] = s.listInvoices(admin);
  s.recordPayment(admin,initial.id,{amount_cents:initial.amount_cents,reference:'Synthetic initial payment'});
  const wallet = {owner_kind:'reseller',owner_id:owner.reseller_id,currency:'USD'};
  const topUp = amount => ref(admin,'POST','/money/wallet',{...wallet,direction:'add',amount_cents:amount,confirm_amount_cents:amount,request_id:randomUUID()});
  if (funds) topUp(funds);
  const balance = () => ref(admin,'GET','/money/wallet',{},wallet).balance_cents;
  const api = {tick:()=>s.runAutoRecharge()};
  const path = '/users/'+user.id+'/auto-recharge';
  const state = (actor = owner) => ref(actor,'GET',path);
  const update = (body,actor = owner) => ref(actor,'PUT',path,body);
  const setOwner = values => {
    const ownerPath = '/resellers/'+owner.reseller_id;
    return ref(admin,'PATCH',ownerPath,{revision:ref(admin,'GET',ownerPath).revision,...values});
  };
  const setPolicy = (values,section=policy) => ref(admin,'PATCH',section,{revision:ref(admin,'GET',section).revision,values});
  const schedule = (value = state()) => ({
    enabled:true, revision:value.revision, confirm_amount_cents:value.amount_cents, currency:value.currency,
    plan_id:value.plan_id,reseller_id:value.reseller_id,expected_valid_until:value.valid_until,terms_hash:value.terms_hash
  });
  const at = value => { time = Date.parse(value); };
  const history = () => ['invoices','payments','reference_wallet_entries','retail_invoices','daily_usage','policy_monthly_usage']
    .map(table => db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  return {get s(){return s;},get db(){return db;},admin,owner,user,plan,ref,addOwner,topUp,balance,api,state,update,
    schedule,at,history,reopen,switchPolicy,setOwner,setPolicy,prefs};
}

test('enrollment is scoped, price-bound, revision checked and does not move money', t => {
  const f = fixture(t);
  const before = f.history();
  const state = f.state();
  assert.equal(state.enabled,false);
  assert.equal(state.amount_cents,1300);
  assert.equal(state.valid_until,'2027-01-05T10:00:00.000Z');
  const request = f.schedule(state);
  assert.throws(() => f.state(f.addOwner()),{status:404});
  assert.throws(() => f.update(request,{...f.owner,read_only:true}),{status:401});
  assert.throws(() => f.update({...request,mode:'recurring'}),{status:400});
  for (const patch of [{confirm_amount_cents:1},{currency:'EUR'},{plan_id:randomUUID()},
    {expected_valid_until:null},{reseller_id:randomUUID()},{terms_hash:null},{revision:999}]) {
    assert.throws(() => f.update({...request,...patch}),{status:409});
  }
  const enabled = f.update(request);
  assert.equal(enabled.enabled,true);
  assert.equal(enabled.mode,'once');
  assert.equal(f.state(f.admin).terms_changed,false);
  assert.throws(() => f.update(f.schedule()),{status:409});
  assert.equal(enabled.next_at,state.valid_until);
  assert.throws(() => f.update(request),{status:409});
  assert.equal(f.update({enabled:false,revision:enabled.revision},f.admin).enabled,false);
  assert.deepEqual(f.history(),before);
});

test('direct accounts cannot be enrolled', t => {
  const direct = fixture(t,{assigned:false});
  assert.equal(direct.state(direct.admin).eligible,false);
});

test('disabled subscriptions, expired subscriptions and pending manual invoices are ineligible', t => {
  const f = fixture(t);
  const expiry=f.state().valid_until;
  f.at(expiry);
  assert.equal(f.state().eligible,false);
  f.at('2026-12-18T00:00:00Z');
  f.db.prepare("UPDATE subscribers SET status='suspended' WHERE id=?").run(f.user.id);
  assert.equal(f.state().eligible,false);
  f.db.prepare("UPDATE subscribers SET status='active' WHERE id=?").run(f.user.id);
  f.s.createInvoice(f.admin,{subscriber_id:f.user.id});
  assert.equal(f.state().eligible,false);
  assert.throws(() => f.update(f.schedule()),{status:409});
});

test('one due purchase preserves the noon cycle, customer invoice, wallet ledger and receipt across database restarts', t => {
  const f = fixture(t,{persistent:true});
  const next = f.update(f.schedule());
  f.at('2027-01-05T09:59:59Z');
  assert.equal(f.api.tick().checked,0);
  assert.equal(f.balance(),5000);
  f.at('2027-01-05T10:00:11Z');
  f.reopen();
  assert.deepEqual(f.api.tick(),{checked:1,paid:1,stopped:0,more:false});
  const result = f.state();
  assert.equal(result.enabled,false);
  assert.equal(result.last_status,'paid');
  assert.equal(result.valid_until,'2027-02-05T10:00:00.000Z');
  assert.equal(f.balance(),3700);
  const receipt=f.db.prepare('SELECT * FROM auto_recharge_receipts').get();
  assert.equal(receipt.invoice_id,result.last_invoice_id);
  assert.equal(receipt.previous_expiry,next.valid_until);
  assert.equal(receipt.new_expiry,result.valid_until);
  const [invoices,payments,wallet,retail]=f.history();
  assert.equal(invoices.length,2);
  assert.equal(payments.length,2);
  assert.equal(wallet.filter(row=>row.type==='invoice_payment').length,1);
  assert.equal(retail.length,2);
  const saved=f.history();
  f.at('2027-02-05T10:00:01Z');
  f.reopen();
  assert.equal(f.api.tick().checked,0);
  assert.deepEqual(f.history(),saved);
});

test('insufficient funds wait for a wallet credit and retry once', t => {
  const f = fixture(t,{funds:100});
  const next=f.update(f.schedule());
  assert.equal(next.can_purchase,false);
  const history=f.history();
  f.at(next.next_at);
  assert.equal(f.api.tick().waiting,1);
  assert.equal(f.state().last_status,'waiting_funds');
  assert.equal(f.api.tick().checked,0);
  assert.deepEqual(f.history(),history);
  f.topUp(1400);
  assert.equal(f.api.tick().paid,1);
  assert.equal(f.api.tick().checked,0);
  assert.equal(f.balance(),200);
});

test('cancellation and superseding early payment leave no collectible charge', t => {
  const f = fixture(t);
  const first = f.update(f.schedule());
  f.update({revision:first.revision,enabled:false});
  assert.equal(f.state().enabled,false);
  const second = f.update(f.schedule());
  const old = f.s.createInvoice(f.admin,{subscriber_id:f.user.id});
  f.s.recordPayment(f.admin,old.id,{amount_cents:old.amount_cents,reference:'Synthetic early renewal'});
  f.at(second.next_at);
  assert.equal(f.api.tick().checked,0);
  assert.equal(f.state().last_status,'superseded');
  assert.equal(f.balance(),5000);
});

test('disabled policy, revoked actor and changed purchase terms stop scheduled charges', t => {
  const f = fixture(t);
  const next=f.update(f.schedule());
  f.switchPolicy(false);
  f.at(next.next_at);
  assert.equal(f.api.tick().stopped,1);
  assert.equal(f.state().last_status,'failed_policy');
  f.at('2026-12-18T00:00:00Z');
  assert.equal(f.state().eligible,false);
  f.switchPolicy(true);
  f.update(f.schedule());
  f.s.createResellerService(f.admin,{reseller_id:f.owner.reseller_id,plan_id:f.plan.id,price_cents:1500});
  assert.equal(f.state().terms_changed,true);
  f.at(next.next_at);
  assert.equal(f.api.tick().stopped,1);
  assert.equal(f.state().last_status,'failed_terms');
  f.at('2026-12-19T00:00:00Z');
  f.update(f.schedule());
  f.db.prepare("UPDATE operators SET status='disabled' WHERE id=?").run(f.owner.id);
  f.at(next.next_at);
  assert.equal(f.api.tick().stopped,1);
  assert.equal(f.state(f.admin).last_status,'failed_operator');
  assert.equal(f.balance(),5000);
});

test('late receipt failure rolls back the whole scheduled purchase and records a stopped result', t => {
  const f = fixture(t);
  const next = f.update(f.schedule());
  const before=f.history();
  f.db.exec("CREATE TRIGGER fail_recharge BEFORE INSERT ON auto_recharge_receipts BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  f.at(next.next_at);
  assert.equal(f.api.tick().stopped,1);
  assert.deepEqual(f.history(),before);
  assert.equal(f.state().last_status,'failed_renewal');
  assert.equal(f.state().valid_until,next.valid_until);
  assert.equal(f.api.tick().checked,0);
});

test('available credit can cover one renewal, with no duplicate charge on later periods', t => {
  const f = fixture(t,{funds:100});
  f.setPolicy({allow_reseller_credit:true},f.prefs);
  f.setOwner({credit_limit_cents:1200});
  const state=f.state();
  assert.equal(state.credit_limit_cents,1200);
  assert.equal(state.credit_draw_cents,1200);
  assert.equal(state.can_purchase,true);
  f.at(f.update(f.schedule(state)).next_at);
  assert.equal(f.api.tick().paid,1);
  assert.equal(f.balance(),-1200);
  f.at(f.state().valid_until);
  assert.equal(f.api.tick().checked,0);
  assert.equal(f.balance(),-1200);
});

test('credit authorization changes invalidate a scheduled renewal even when funds suffice', t => {
  const f = fixture(t);
  f.setPolicy({allow_reseller_credit:true},f.prefs);
  f.setOwner({credit_limit_cents:1000});
  const next=f.update(f.schedule());
  f.setOwner({credit_limit_cents:1200});
  f.at(next.next_at);
  assert.equal(f.api.tick().stopped,1);
  assert.equal(f.state().last_status,'failed_terms');
  assert.equal(f.balance(),5000);
});

test('an approved renewal pays the original parent once, including its commission ledger', t => {
  const f = fixture(t);
  f.setPolicy({pay_parent_commissions:true});
  const parent=f.addOwner().reseller_id;
  f.setOwner({parent_reseller_id:parent});
  f.s.createResellerService(f.admin,{reseller_id:parent,plan_id:f.plan.id,price_cents:1100});
  f.at(f.update(f.schedule()).next_at);
  assert.equal(f.api.tick().paid,1);
  assert.equal(f.api.tick().checked,0);
  const rows=f.db.prepare('SELECT * FROM reseller_commissions').all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].invoice_id,f.state().last_invoice_id);
  assert.equal(rows[0].parent_id,parent);
  assert.equal(rows[0].commission_cents,200);
  assert.equal(rows[0].kind,'renewal');
  assert.equal(f.balance(),3700);
});

test('a new parent or changed commission price requires renewed consent', t => {
  const f = fixture(t);
  f.setPolicy({pay_parent_commissions:true});
  const parent=f.addOwner().reseller_id;
  f.setOwner({parent_reseller_id:parent});
  const rule=f.s.createResellerService(f.admin,{reseller_id:parent,plan_id:f.plan.id,price_cents:1100});
  const old=f.schedule();
  f.s.updateResellerService(f.admin,rule.id,{price_cents:1175});
  assert.throws(()=>f.update(old),{status:409});
  const next=f.update(f.schedule());
  f.s.updateResellerService(f.admin,rule.id,{price_cents:1050});
  f.at(next.next_at);
  assert.equal(f.api.tick().stopped,1);
  assert.equal(f.state().last_status,'failed_terms');
  f.at('2026-12-18T00:00:00Z');
  f.update(f.schedule());
  const second=f.addOwner().reseller_id;
  f.s.createResellerService(f.admin,{reseller_id:second,plan_id:f.plan.id,price_cents:1050});
  f.setOwner({parent_reseller_id:second});
  f.at(next.next_at);
  assert.equal(f.api.tick().stopped,1);
  assert.equal(f.state().last_status,'failed_terms');
  assert.equal(f.db.prepare('SELECT count(*) n FROM reseller_commissions').get().n,0);
  assert.equal(f.balance(),5000);
});

test('automatic unused service return cancels a scheduled renewal only on confirmation',t=>{
 const f=fixture(t);
 f.update(f.schedule());
 const path='/users/'+f.user.id;
 const q=f.s.referenceRequest({actor:f.admin,method:'GET',path:path+'/refund-options',query:{automatic:'1'},body:{}}).data;
 assert.equal(q.cancels_auto_recharge,true);
 assert.equal(f.state().enabled,true);
 f.ref(f.admin,'POST',path+'/actions/refund',{automatic:true,preview_token:q.preview_token,quoted_at:q.after_expiry,request_id:randomUUID()});
 assert.equal(f.db.prepare('SELECT enabled FROM auto_recharge WHERE subscriber_id=?').get(f.user.id).enabled,0);
});

test('scheduled months shorten from the end and charge only once per expiry',t=>{
 const f=fixture(t);
 const s=f.update({...f.schedule(),months:4});
 assert.equal(s.scheduled_dates.at(-1),'2027-05-05T09:00:00.000Z');
 assert.equal(f.balance(),5000);
 const list=()=>f.ref(f.admin,'GET','/users/directory',{}, {status:'schedule_renew'}).items;
 assert.equal(list()[0].scheduled_count,4);
 assert.equal(f.update({enabled:false,revision:s.revision,cancel_months:2}).remaining,2);
 f.at(s.next_at);
 assert.equal(f.api.tick().paid,1);
 assert.equal(f.state().remaining,1);
 assert.equal(f.api.tick().checked,0);
 f.at(f.state().next_at);
 assert.equal(f.api.tick().paid,1);
 assert.equal(f.balance(),2400);
 assert.equal(list().length,0);
});

test('late credit retries the missed renewal only and retains next month after restart',t=>{
 const f=fixture(t,{funds:100,persistent:true});
 const s=f.update({...f.schedule(),months:3});
 f.at(s.next_at);
 assert.equal(f.api.tick().waiting,1);
 f.reopen();
 assert.equal(f.api.tick().checked,0);
 f.topUp(5);
 assert.equal(f.api.tick().waiting,1);
 f.at('2027-01-10T12:00:00Z');
 f.topUp(1500);
 assert.equal(f.api.tick().paid,1);
 assert.equal(f.balance(),1605-Math.round(1300*26/31));
 assert.equal(f.state().remaining,2);
 assert.equal(f.state().next_at,'2027-02-05T10:00:00.000Z');
 assert.equal(f.api.tick().checked,0);
});
test('waiting renewals can be cancelled before a top-up',t=>{
 const f=fixture(t,{funds:100});
 for(const months of [0,1.5,121,'2'])assert.throws(()=>f.update({...f.schedule(),months}),{status:400});
 const s=f.update({...f.schedule(),months:2});
 f.at(s.next_at);
 f.api.tick();
 const revision=f.state().revision;
 assert.throws(()=>f.update({enabled:false,revision,cancel_months:3}),{status:400});
 f.update({enabled:false,revision,cancel_months:2});
 f.topUp(2000);
 assert.equal(f.api.tick().checked,0);
 assert.equal(f.balance(),2100);
});

test('old approvals have a projected expiry without adding extra renewals',t=>{
 const f=fixture(t);
 f.update(f.schedule());
 f.db.exec('DELETE FROM recharge_schedule');
 const [row]=f.ref(f.admin,'GET','/users/directory',{}, {status:'schedule_renew'}).items;
 assert.equal(row.scheduled_until,'2027-02-05T10:00:00.000Z');
 assert.equal(row.scheduled_count,1);
});

test('extend without replacing, double submitting or moving money',t=>{
 const f=fixture(t);
 const s=f.update({...f.schedule(),months:3});
 const preview=f.state().extension_dates;
 assert.equal(preview.length,117);
 assert.equal(preview[1],'2027-06-05T09:00:00.000Z');
 const add={...f.schedule(s),add_months:2};
 for(const n of [0,-1,1.5,118])assert.throws(()=>f.update({...add,add_months:n}),{status:400});
 assert.throws(()=>f.update({...add,confirm_amount_cents:1}),{status:409});
 const before=f.history(),r=f.update(add);
 assert.deepEqual(f.history(),before);
 assert.equal(r.remaining,5);
 assert.equal(r.scheduled_dates.at(-1),preview[1]);
 assert.deepEqual(r.scheduled_dates.slice(0,3),s.scheduled_dates);
 assert.equal(r.next_at,s.next_at);
 assert.throws(()=>f.update(add),{status:409});
 f.at(s.next_at);
 assert.equal(f.api.tick().paid,1);
 assert.equal(f.state().remaining,4);
 assert.equal(f.balance(),3700);
});
test('extending while waiting for credit keeps retry paused',t=>{
 const f=fixture(t,{funds:10});
 const s=f.update(f.schedule());
 f.at(s.next_at);
 assert.equal(f.api.tick().waiting,1);
 const r=f.update({...f.schedule(),add_months:1});
 assert.equal(r.last_status,'waiting_funds');
 assert.equal(f.api.tick().checked,0);
 f.topUp(1500);
 assert.equal(f.api.tick().paid,1);
 assert.equal(f.state().remaining,1);
});

test('new schedule preview matches saved dates across Beirut DST without a debit',t=>{
 const f=fixture(t),state=f.state();
 assert.equal(state.schedule_dates[0],'2027-02-05T10:00:00.000Z');
 assert.equal(state.schedule_dates[2],'2027-04-05T09:00:00.000Z');
 const saved=f.update({...f.schedule(state),months:3});
 assert.deepEqual(saved.scheduled_dates,state.schedule_dates.slice(0,3));
 assert.equal(f.balance(),5000);
});
