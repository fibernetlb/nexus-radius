import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createService } from '../src/service.mjs';

const complimentary = () => ({ request_id: randomUUID(), reason: 'Test complimentary reset', confirm_complimentary: true });
function confirm(quote) {
  const { amount_cents, reseller_id, plan_id, day, currency, quote_token } = quote;
  return { request_id: randomUUID(), reason: 'Test paid reset', confirm_charge: true,
    confirm_amount_cents: amount_cents, reseller_id, plan_id, day, currency, quote_token };
}
function fixture(t, { wallet = 200, direct = false } = {}) {
  let clock = Date.parse('2030-06-15T11:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const secret = () => randomUUID();
  const password = secret();
  const s = createService({ adminEmail: 'test-admin', adminPassword: password, encryptionKey: randomBytes(32).toString('hex'), timezone: 'UTC' });
  t.after(() => s.close());
  const admin = s.login('test-admin', password).actor;
  const resellerPassword = secret();
  const reseller = s.createReseller(admin, { name: 'Test reseller', email: 'test@example.test', password: resellerPassword });
  const owner = s.login(reseller.email, resellerPassword).actor;
  const data=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json', import.meta.url)));
  for(const [i,row] of data.services.entries())row.records[0].info['service-resetfup']=(30+10*i)/100;
  const plans = s.importCatalogue(admin,data).plans;
  const plan = plans[0];
  const nas = s.createNas(admin, { name: 'Test NAS', ip: '192.0.2.12', exporter_ip: '192.0.2.12', secret: secret(), rate_profile: 'dashboard-split' });
  const subscriber = selected => s.createSubscriber(direct ? admin : owner, { name: 'Test reset user', username: randomUUID(), password: secret(), plan_id: selected.id });
  const user = subscriber(plan);
  const [invoice] = s.listInvoices(admin);
  s.recordPayment(admin, invoice.id, { amount_cents: invoice.amount_cents, reference: 'Synthetic payment' });
  const ip = '100.64.1.10';
  s.accounting({ 'NAS-IP-Address': nas.ip, 'User-Name': user.username, 'Acct-Session-Id': 'test-session',
    'Acct-Status-Type': 'Start', 'Framed-IP-Address': ip, 'Event-Timestamp': clock / 1000 - 60 });
  const ref = (path, method = 'GET', body = {}, actor = admin, query = {}) => s.referenceRequest({ actor, path, method, body, query }).data;
  const root = '/users/' + user.id;
  const controls = (actor = admin) => ref(root, 'GET', {}, actor).controls;
  const charge = () => controls().daily_reset_charge;
  const reset = (body, actor = admin, action = 'reset-fup') => ref(root + '/actions/' + action, 'POST', body, actor);
  const cfg = '/settings/preferences/billing-cycle';
  const enable = value => ref(cfg, 'PATCH', { revision: ref(cfg).revision, values: { charge_daily_reset: value } });
  const account = { owner_kind: 'reseller', owner_id: reseller.id, currency: 'USD' };
  const entries = () => ref('/money/wallet', 'GET', {}, admin, account);
  if (wallet) ref('/money/wallet', 'POST', { ...account, direction: 'add', amount_cents: wallet, confirm_amount_cents: wallet, request_id: randomUUID() });
  const flow = bytes => assert.equal(s.ingestFlow({ exporter_ip: nas.ip, batch_id: randomUUID(), records: [{
    src: '203.0.113.7', dst: ip, bytes, started_at: new Date(clock - 1000).toISOString(), ended_at: new Date(clock).toISOString()
  }] }).accepted, 1);
  const state = () => s.listSubscribers(admin, clock, user.id)[0];
  const history = () => ['daily_usage', 'policy_monthly_usage', 'invoices', 'payments', 'sessions'].map(table => s.db.prepare('SELECT * FROM ' + table).all());
  return { s, user, owner, reseller, subscriber, plan, plans, ref, controls, charge, enable, reset, flow, entries, state, history, nextDay: () => { clock += 86400000; } };
}

test('per-plan USD fee applies only to confirmed daily resets and preserves service, monthly usage and measured history', t => {
  const f = fixture(t);
  assert.equal(f.charge(), null);
  f.enable(true);
  for (const [index, plan] of f.plans.entries()) {
    const user = index === 0 ? f.user : f.subscriber(plan);
    const quote = f.ref('/users/' + user.id).controls.daily_reset_charge;
    assert.equal(quote.amount_cents, 30 + index * 10);
    assert.equal(quote.currency, 'USD');
  }
  assert.equal(f.charge().can_reset, false);
  f.flow(f.plan.daily_quota_bytes);
  const quote = f.charge(), body = confirm(quote);
  assert.equal(quote.can_reset, true);
  assert.equal(quote.reseller_name, f.reseller.name);
  assert.equal(f.state().fup, true);
  const before = f.history(), expiry = f.state().valid_until;
  f.flow(1200);
  const measured = f.history();
  const receipt = f.reset(body);
  assert.equal(receipt.credit_bytes, f.plan.daily_quota_bytes + 1200);
  assert.equal(receipt.complimentary, false);
  assert.equal(receipt.charged_amount_cents, 30);
  assert.equal(receipt.monthly_quota_unchanged, true);
  assert.equal(f.entries().balance_cents, 170);
  const debit = f.entries().items.find(row => row.id === receipt.wallet_entry_id);
  assert.equal(debit.type, 'daily_fup_reset');
  assert.equal(debit.amount_cents, -30);
  assert.equal(f.state().fup, false);
  assert.equal(f.state().valid_until, expiry);
  assert.deepEqual(f.history(), measured);
  assert.deepEqual(measured.slice(2), before.slice(2));
  assert.deepEqual(f.reset(body), receipt);
  f.flow(500);
  assert.deepEqual(f.reset(body), receipt);
  assert.throws(() => f.reset({ ...body, request_id: randomUUID() }), { status: 409 });
  assert.equal(f.controls().daily.effective_bytes, 500);
  assert.equal(f.entries().balance_cents, 170);
  assert.equal(f.reset(complimentary(), undefined, 'reset-monthly-quota').complimentary, true);
  assert.equal(f.entries().balance_cents, 170);
});

test('paid resets require a current admin review of this subscriber, assigned wallet, fee, plan and policy day', t => {
  const f = fixture(t);
  f.enable(true);
  f.flow(1000);
  const body = confirm(f.charge());
  assert.equal(f.controls(f.owner).daily_reset_charge, null);
  assert.throws(() => f.reset(body, f.owner), { status: 403 });
  assert.throws(() => f.reset(complimentary()), { status: 409 });
  assert.throws(() => f.reset({ ...body, confirm_charge: false }), { status: 400 });
  for (const patch of [{ confirm_amount_cents: 1 }, { currency: 'EUR' }, { plan_id: f.plans[1].id },
    { reseller_id: randomUUID() }, { day: '2030-06-14' }, { quote_token: null }]) {
    assert.throws(() => f.reset({ ...body, ...patch }), { status: 409 });
  }
  f.enable(false);
  assert.throws(() => f.reset(body), { status: 409 });
  f.enable(true);
  f.nextDay();
  assert.throws(() => f.reset(body), { status: 409 });
  assert.equal(f.entries().balance_cents, 200);
  assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM reference_manual_daily_credits').get().n, 0);
});

test('insufficient balance, zero effective usage and late failures cannot produce an unmatched debit', t => {
  const f = fixture(t, { wallet: 30 });
  f.enable(true);
  assert.throws(() => f.reset(confirm(f.charge())), /No daily usage/);
  f.flow(1000);
  const body = confirm(f.charge());
  f.s.db.exec("CREATE TRIGGER fail_reset BEFORE INSERT ON reference_manual_daily_credits BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  assert.throws(() => f.reset(body), /test rollback/);
  f.s.db.exec('DROP TRIGGER fail_reset');
  assert.equal(f.entries().balance_cents, 30);
  assert.equal(f.controls().daily.effective_bytes, 1000);
  f.reset(body);
  assert.equal(f.entries().balance_cents, 0);
  assert.throws(() => f.reset({ ...body, request_id: randomUUID() }), /No daily usage/);
  f.flow(500);
  const next = f.charge();
  assert.equal(next.can_reset, false);
  assert.throws(() => f.reset(confirm(next)), /Insufficient/);
  assert.equal(f.entries().balance_cents, 0);
  assert.equal(f.controls().daily.effective_bytes, 500);
});

test('a reassignment, changed fee or non-USD currency prevents charging a stale review', t => {
  const f = fixture(t);
  f.enable(true);
  f.flow(1500);
  const body = confirm(f.charge());
  f.s.db.prepare('UPDATE subscribers SET reseller_id=NULL WHERE id=?').run(f.user.id);
  assert.throws(() => f.reset(body), /terms changed/);
  f.s.db.prepare('UPDATE subscribers SET reseller_id=? WHERE id=?').run(f.reseller.id, f.user.id);
  const fee = f.s.db.prepare("UPDATE plans SET service_settings_json=json_set(service_settings_json,'$.billing.reset_fup_price',?) WHERE id=?");
  fee.run(0.35, f.plan.id);
  assert.equal(f.charge().amount_cents, 35);
  assert.throws(() => f.reset(body), { status: 409 });
  fee.run(0.351, f.plan.id);
  assert.equal(f.charge().can_reset, false);
  fee.run(0.3, f.plan.id);
  f.s.db.prepare("UPDATE billing_settings SET currency='EUR' WHERE id=1").run();
  assert.equal(f.charge().can_reset, false);
  assert.throws(() => f.reset(body), /USD billing/);
  assert.equal(f.entries().balance_cents, 200);
  assert.equal(f.controls().daily.effective_bytes, 1500);
});

test('direct service retains explicit complimentary admin resets', t => {
  const f = fixture(t, { direct: true });
  f.enable(true);
  f.flow(1500);
  assert.equal(f.charge(), null);
  assert.equal(f.reset(complimentary()).complimentary, true);
  assert.equal(f.entries().balance_cents, 200);
  assert.equal(f.controls().daily.effective_bytes, 0);
});

function creditFixture(t,limit,wallet=0){
 const f=fixture(t,{wallet});
 const cfg='/settings/preferences/billing-cycle';
 const enable=allow_reseller_credit=>f.ref(cfg,'PATCH',{revision:f.ref(cfg).revision,values:{charge_daily_reset:true,allow_reseller_credit}});
 enable(true);
 const path='/resellers/'+f.reseller.id;
 const setLimit=credit_limit_cents=>f.ref(path,'PATCH',{revision:f.ref(path).revision,credit_limit_cents});
 setLimit(limit);
 const group=f.ref('/permissions/groups','POST',{name:'Test reset permission',permissions:['resetfup_users']});
 f.ref(path,'PATCH',{revision:f.ref(path).revision,dashboard_group_id:group.id});
 f.flow(10000);
 return {...f,setLimit,enableCredit:enable,review:()=>f.controls(f.owner).daily_reset_charge};
}

test('assigned reseller may reset on credit through the exact limit with one debit per confirmed reset',t=>{
 const f=creditFixture(t,60);
 const quote=f.review(),before=f.history();
 assert.equal(quote.can_reset,true);
 assert.equal(quote.after_cents,-30);
 const body=confirm(quote),receipt=f.reset(body,f.owner);
 assert.deepEqual(f.reset(body,f.owner),receipt);
 assert.equal(f.entries().balance_cents,-30);
 assert.deepEqual(f.history(),before);
 assert.equal(f.state().effective_used_bytes,0);
 f.flow(300);
 assert.equal(f.review().after_cents,-60);
 f.reset(confirm(f.review()),f.owner);
 assert.equal(f.entries().balance_cents,-60);
 f.flow(400);
 assert.equal(f.review().can_reset,false);
 assert.throws(()=>f.reset({...body,request_id:randomUUID()},f.owner),{status:409});
 assert.equal(f.entries().balance_cents,-60);
 assert.equal(f.state().effective_used_bytes,400);
});

test('paid reset honors changed limits, disabled credit and balance plus credit',t=>{
 const f=creditFixture(t,20,10);
 const old=confirm(f.review());
 f.setLimit(19);
 assert.equal(f.review().can_reset,false);
 assert.throws(()=>f.reset(old,f.owner),{status:409});
 f.setLimit(20);
 f.enableCredit(false);
 assert.equal(f.review().can_reset,false);
 assert.throws(()=>f.reset(old,f.owner),{status:409});
 assert.equal(f.entries().balance_cents,10);
 assert.equal(f.state().effective_used_bytes,10000);
 f.enableCredit(true);
 f.reset(confirm(f.review()),f.owner);
 assert.equal(f.entries().balance_cents,-20);
});

test('credit guard rejects a reset debit without a matching reset receipt',t=>{
 const f=creditFixture(t,1000,10);
 const wallet=f.s.db.prepare("SELECT id FROM reference_wallet_accounts WHERE owner_id=? AND owner_kind='reseller'").get(f.reseller.id);
 assert.throws(()=>f.s.db.prepare("INSERT INTO reference_wallet_entries(id,account_id,amount_cents,balance_after_cents,type,operation_id,note,operator_id,created_at) VALUES(?,?,-30,-20,'daily_fup_reset',?,'Test',?,?)").run(randomUUID(),wallet.id,randomUUID(),f.owner.id,new Date().toISOString()),/credit limit exceeded/);
 assert.equal(f.entries().balance_cents,10);
});

test('paid and complimentary reset previews show policy dates, expiry and exact charges',t=>{
 const f=fixture(t,{wallet:200});
 const free=f.controls();
 assert.equal(free.daily_reset_charge,null);
 assert.equal(free.next_daily_reset,'2030-06-16T00:00:00.000Z');
 f.enable(true);f.flow(300000);
 const paid=f.charge();
 assert.equal(paid.balance_cents,200);
 assert.equal(paid.after_cents,170);
 assert.equal(paid.valid_until,f.state().valid_until);
 assert.equal(paid.credit_limit_cents,0);
 f.reset(confirm(paid));
 assert.equal(f.entries().balance_cents,paid.after_cents);
 assert.equal(f.state().valid_until,paid.valid_until);
});
test('next quota boundary uses local midnight across a daylight saving transition',async()=>{
 const {nextQuotaMidnight}=await import('../src/billing-term.mjs');
 assert.equal(nextQuotaMidnight('2026-03-08','America/New_York'),'2026-03-09T04:00:00.000Z');
 assert.equal(nextQuotaMidnight('2026-12-31','Asia/Beirut'),'2026-12-31T22:00:00.000Z');
});
