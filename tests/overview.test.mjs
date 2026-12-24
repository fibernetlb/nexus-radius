import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.mjs';

function fixture(t, { timezone = 'UTC', now = Date.parse('2026-12-09T12:00:00Z') } = {}) {
  t.mock.method(Date, 'now', () => now);
  const service = createService({ encryptionKey: '72'.repeat(32), timezone, adminEmail: 'metrics@example.test', adminPassword: 'MetricsPassword123!' });
  t.after(() => service.close());
  const actor = service.login('metrics@example.test', 'MetricsPassword123!').actor;
  let counter = 0;
  const plan = data => service.createPlan(actor, { name: `Plan ${++counter}`, price_cents: 2500, currency: 'USD', cycle_days: 30, daily_quota_bytes: 1000, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000, ...data });
  const standard = plan();
  const reseller = () => service.createReseller(actor, { name: `Reseller ${++counter}`, email: `reseller${counter}@example.test`, password: 'ResellerPassword123!' });
  const subscriber = data => service.createSubscriber(actor, { name: `Subscriber ${++counter}`, username: `subscriber${counter}`, password: 'PPPPassword123!', plan_id: standard.id, ...data });
  const pay = row => {
    const invoice = service.listInvoices(actor).find(invoice => invoice.subscriber_id === row.id && invoice.status === 'pending');
    return service.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference: `payment-${invoice.id}` });
  };
  const setSubscriber = (row, values) => {
    const allowed = new Set(['status', 'valid_until', 'created_at']);
    assert.ok(Object.keys(values).every(key => allowed.has(key)));
    service.db.prepare(`UPDATE subscribers SET ${Object.keys(values).map(key => `${key}=?`).join(',')} WHERE id=?`).run(...Object.values(values), row.id);
  };
  return { service, actor, standard, plan, reseller, subscriber, pay, setSubscriber, now };
}

test('empty production overview returns real zero counts and explicit metric windows', t => {
  const { service, actor, now } = fixture(t);
  const data = service.overview(actor);
  for (const key of ['subscribers', 'online', 'offline', 'active', 'inactive', 'stopped', 'expiring_soon', 'new_this_month', 'unpaid_invoices', 'resellers', 'income_cents', 'outstanding_cents']) assert.equal(data.metrics[key], 0, key);
  assert.deepEqual(data.metrics.income_by_currency, []);
  assert.deepEqual(data.metrics.outstanding_by_currency, []);
  assert.equal(data.generated_at, new Date(now).toISOString());
  assert.equal(data.definitions.month_start, '2026-12-01');
  assert.equal(data.definitions.timezone, 'UTC');
  assert.equal(data.definitions.expiring_days, 7);
  assert.equal(data.definitions.online_freshness_seconds, 180);
  assert.equal(data.definitions.period_label, 'December 2026');
});

test('reference overview uses one scoped subscriber snapshot and one weekly usage query', t => {
  const { service, actor, standard, plan, reseller, subscriber, setSubscriber, now } = fixture(t);
  const owner = reseller(), mine = subscriber({reseller_id:owner.id}), otherPlan = plan(), other = subscriber({plan_id:otherPlan.id});
  const partner = service.login(owner.email, 'ResellerPassword123!').actor;
  setSubscriber(mine, {created_at:'2026-07-01T00:00:00.000Z', valid_until:new Date(now).toISOString()});
  setSubscriber(other, {created_at:'2026-06-30T23:59:59.999Z', valid_until:new Date(now+1).toISOString()});
  const usage=service.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)');
  usage.run(mine.id,'2026-12-02',100,80);
  usage.run(mine.id,'2026-12-03',130,70);
  usage.run(mine.id,'2026-12-09',1000,30);
  usage.run(other.id,'2026-12-09',750,21);
  const list=service.listSubscribers.bind(service),prepare=service.db.prepare.bind(service.db);
  let reads=0,weeks=0;
  t.mock.method(service,'listSubscribers',(...args)=>{reads++;return list(...args);});
  t.mock.method(service.db,'prepare',(sql,...args)=>{
    if(/GROUP BY u\.day/.test(sql)&&/daily_usage/.test(sql))weeks++;
    return prepare(sql,...args);
  });
  const ref=(actor,path='/overview',query={})=>service.referenceRequest({actor,method:'GET',path,query,body:{}}).data;
  for(const current of [actor,partner]){
    const plain=service.overview(current),admin=current===actor;
    assert.equal('growth' in plain,false);
    reads=weeks=0;
    const data=ref(current);
    assert.equal(reads,1);
    assert.equal(weeks,1);
    assert.deepEqual(data.metrics,plain.metrics);
    assert.equal(data.metrics.subscribers,admin?2:1);
    assert.equal(data.metrics.fup,1);
    assert.equal(data.top_services.length,admin?2:1);
    assert.deepEqual(data.top_services.find(x=>x.id===standard.id),{id:standard.id,name:standard.name,users:1,fup:1});
    assert.deepEqual(data.fup.by_service.find(x=>x.name===standard.name),{name:standard.name,users:1});
    assert.equal(data.growth.length,6);
    assert.deepEqual(data.growth[0],{month:'2026-07',new:1,expired:0});
    assert.deepEqual(data.growth[5],{month:'2026-12',new:0,expired:1});
    assert.equal(data.traffic.length,7);
    assert.deepEqual(data.traffic[0],{day:'2026-12-03',chargeable_bytes:130,bypass_bytes:70});
    assert.deepEqual(data.traffic[1],{day:'2026-12-04',chargeable_bytes:0,bypass_bytes:0});
    assert.deepEqual(data.traffic[6],{day:'2026-12-09',chargeable_bytes:admin?1750:1000,bypass_bytes:admin?51:30});
    assert.equal(JSON.stringify(data).includes(otherPlan.id),admin);
    assert.equal('uptime_seconds' in data.server,admin);
  }
  reads=0;
  assert.ok(ref(actor,'/audit').items.length);
  assert.equal(reads,0);
  assert.throws(()=>ref(actor,'/overview',{start:'invalid'}),{status:400});
});

test('online counts subscribers once and excludes ended sessions and the exact freshness boundary', t => {
  const { service, actor, subscriber, now } = fixture(t);
  const online = subscriber(), stale = subscriber(), ended = subscriber(), observed = subscriber();
  service.createNas(actor, { name: 'Metric test edge', ip: '192.0.2.20', exporter_ip: '192.0.2.20', secret: 'MetricsRadiusSecret' });
  function session(row, id, accepted=true) {
    if(accepted)service.recordRadiusPostAuth({nas_ip:'192.0.2.20',username_hex:Buffer.from(row.username).toString('hex'),reply_code:'Access-Accept'});
    service.accounting({ 'NAS-IP-Address': '192.0.2.20', 'User-Name': row.username, 'Acct-Session-Id': id, 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.20.2', 'Event-Timestamp': Math.floor(now / 1000) });
  }
  session(online, 'fresh-one'); session(online, 'fresh-two'); session(stale, 'stale-one'); session(ended, 'ended-one');
  session(observed, 'no-local-reply',false);
  assert.equal(service.db.prepare('SELECT COUNT(*) n FROM accounting_admissions').get().n,4);
  service.db.prepare('UPDATE sessions SET last_seen=? WHERE acct_session_id=?').run(new Date(now - 180000).toISOString(), 'stale-one');
  service.db.prepare('UPDATE sessions SET ended_at=? WHERE acct_session_id=?').run(new Date(now - 1).toISOString(), 'ended-one');
  const rows = service.listSubscribers(actor), metrics = service.overview(actor).metrics;
  assert.equal(rows.find(row => row.id === online.id).online, true);
  assert.equal(rows.find(row => row.id === stale.id).online, false);
  assert.equal(rows.find(row => row.id === ended.id).online, false);
  assert.equal(rows.find(row => row.id === observed.id).online, false);
  assert.equal(metrics.online, 1); assert.equal(metrics.offline, 0); assert.equal(metrics.subscribers, 4); assert.equal(metrics.active, 0);
});

test('active and expiring states honor expiry boundaries and a suspended reseller without conflating stopped accounts', t => {
  const { service, actor, reseller, subscriber, setSubscriber, now } = fixture(t);
  const justActive = subscriber(), justExpired = subscriber(), horizon = subscriber(), outside = subscriber(), unpaid = subscriber(), stopped = subscriber(), owner = reseller(), disabledOwner = subscriber({ reseller_id: owner.id });
  setSubscriber(justActive, { valid_until: new Date(now + 1).toISOString() });
  setSubscriber(justExpired, { valid_until: new Date(now).toISOString() });
  setSubscriber(horizon, { valid_until: new Date(now + 7 * 86400000).toISOString() });
  setSubscriber(outside, { valid_until: new Date(now + 7 * 86400000 + 1).toISOString() });
  setSubscriber(stopped, { valid_until: new Date(now + 86400000).toISOString(), status: 'suspended' });
  setSubscriber(disabledOwner, { valid_until: new Date(now + 86400000).toISOString() });
  service.db.prepare('UPDATE resellers SET status=? WHERE id=?').run('suspended', owner.id);
  const rows = service.listSubscribers(actor), metrics = service.overview(actor).metrics;
  assert.equal(rows.find(row => row.id === justActive.id).active, true);
  assert.equal(rows.find(row => row.id === justExpired.id).inactive, true);
  assert.equal(rows.find(row => row.id === horizon.id).expiring_soon, true);
  assert.equal(rows.find(row => row.id === outside.id).expiring_soon, false);
  assert.equal(rows.find(row => row.id === unpaid.id).inactive, true);
  assert.equal(rows.find(row => row.id === disabledOwner.id).active, false);
  assert.equal(rows.find(row => row.id === disabledOwner.id).stopped, false);
  assert.equal(metrics.active, 3); assert.equal(metrics.inactive, 4); assert.equal(metrics.expiring_soon, 2); assert.equal(metrics.stopped, 1);
  assert.equal(metrics.active + metrics.inactive, metrics.subscribers);
  for (const key of ['active', 'inactive', 'stopped', 'expiring_soon', 'new_this_month']) assert.equal(metrics[key], rows.filter(row => row[key]).length, key);
});

test('new subscribers follow the application timezone month and exclude future creation timestamps', t => {
  const now = Date.parse('2026-11-30T22:30:00Z');
  const { service, actor, subscriber, setSubscriber } = fixture(t, { timezone: 'Asia/Beirut', now });
  const old = subscriber(), current = subscriber(), future = subscriber();
  setSubscriber(old, { created_at: '2026-11-30T21:59:59.999Z' });
  setSubscriber(current, { created_at: '2026-11-30T22:00:00.000Z' });
  setSubscriber(future, { created_at: new Date(now + 1).toISOString() });
  const data = service.overview(actor);
  assert.equal(data.metrics.new_this_month, 1);
  assert.equal(data.definitions.month_start, '2026-12-01');
  assert.equal(data.definitions.period_label, 'December 2026');
  assert.equal(service.listSubscribers(actor).find(row => row.id === current.id).new_this_month, true);
});

test('monthly income uses actual payment timestamps, preserves currency groups and agrees with invoice drilldown', t => {
  const now = Date.parse('2026-11-30T22:30:00Z');
  const { service, actor, subscriber, plan, pay } = fixture(t, { timezone: 'Asia/Beirut', now });
  const eur = plan({ price_cents: 3100 }), currentUsd = subscriber(), priorUsd = subscriber(), futureUsd = subscriber();
  const usdInvoice = pay(currentUsd), previousInvoice = pay(priorUsd), futureInvoice = pay(futureUsd);
  service.createInvoice(actor, { subscriber_id: currentUsd.id });
  service.updateBillingSettings(actor, { currency:'EUR', quota_bytes_per_mb:1000000, revision:0 });
  const currentEur = subscriber({ plan_id: eur.id }), eurInvoice = pay(currentEur);
  service.db.prepare('UPDATE payments SET created_at=? WHERE invoice_id=?').run('2026-11-30T22:00:00.000Z', usdInvoice.id);
  service.db.prepare('UPDATE payments SET created_at=? WHERE invoice_id=?').run('2026-11-30T21:59:59.999Z', previousInvoice.id);
  service.db.prepare('UPDATE payments SET created_at=? WHERE invoice_id=?').run('2026-11-30T22:10:00.000Z', eurInvoice.id);
  service.db.prepare('UPDATE payments SET created_at=? WHERE invoice_id=?').run(new Date(now + 1).toISOString(), futureInvoice.id);
  service.createInvoice(actor, { subscriber_id: currentEur.id });
  const metrics = service.overview(actor).metrics;
  assert.deepEqual(metrics.income_by_currency, [{ currency: 'EUR', amount_cents: 3100 }, { currency: 'USD', amount_cents: 2500 }]);
  assert.equal(metrics.income_cents, null); assert.equal(metrics.income_currency, 'MULTI');
  assert.equal(metrics.unpaid_invoices, 2); assert.equal(metrics.outstanding_cents, null); assert.equal(metrics.currency, 'MULTI');
  const drilldown = service.listInvoices(actor).filter(invoice => invoice.paid_this_month);
  assert.deepEqual(drilldown.map(invoice => invoice.id).sort(), [usdInvoice.id, eurInvoice.id].sort());
  for (const income of metrics.income_by_currency) assert.equal(drilldown.filter(invoice => invoice.currency === income.currency).reduce((sum, invoice) => sum + invoice.payment_amount_cents, 0), income.amount_cents);
  assert.equal(service.listInvoices(actor).find(invoice => invoice.id === previousInvoice.id).paid_this_month, false);
});

test('reseller dashboard and drilldowns contain only owned subscriber collections and balances', t => {
  const { service, actor, reseller, subscriber, pay } = fixture(t);
  const first = reseller(), second = reseller();
  const mine = subscriber({ reseller_id: first.id }), theirs = subscriber({ reseller_id: second.id }), direct = subscriber();
  for (const row of [mine, theirs, direct]) { pay(row); service.createInvoice(actor, { subscriber_id: row.id }); }
  const resellerActor = service.login(first.email, 'ResellerPassword123!').actor;
  const adminMetrics = service.overview(actor).metrics, ownMetrics = service.overview(resellerActor).metrics;
  assert.equal(adminMetrics.subscribers, 3); assert.equal(adminMetrics.resellers, 2); assert.equal(adminMetrics.income_cents, 7500); assert.equal(adminMetrics.outstanding_cents, 7500);
  assert.equal(ownMetrics.subscribers, 1); assert.equal(ownMetrics.active, 1); assert.equal(ownMetrics.new_this_month, 1); assert.equal(ownMetrics.unpaid_invoices, 1); assert.equal(ownMetrics.resellers, null);
  assert.equal(ownMetrics.income_cents, 2500); assert.equal(ownMetrics.outstanding_cents, 2500);
  assert.equal(service.listInvoices(resellerActor).filter(invoice => invoice.paid_this_month).length, 1);
  assert.deepEqual(service.listSubscribers(resellerActor).map(row => row.id), [mine.id]);
});

test('subscriber services includes all assigned plans beyond five', t => {
  const {service, actor, plan, subscriber}=fixture(t);
  for(let i=0;i<7;i++)subscriber({plan_id:plan().id});
  const summary=service.referenceRequest({actor,method:'GET',path:'/overview',query:{},body:{}}).data;
  assert.equal(summary.top_services.length,7);
  assert.equal(summary.top_services.reduce((sum,row)=>sum+row.users,0),7);
});

test('weekly traffic isolates two reseller portfolios and direct accounts', t => {
  const {service,actor,reseller,subscriber}=fixture(t);
  const a=reseller(),b=reseller(),empty=reseller();
  const usage=service.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)');
  const day=service.overview(actor).traffic.at(-1).day;
  for(const [owner,n] of [[a,10],[a,20],[b,50],[null,100]]){
    usage.run(subscriber({reseller_id:owner?.id??null}).id,day,n,n/2);
  }
  for(const [owner,n] of [[a,30],[b,50],[empty,0],[null,180]]){
    const current=owner?service.login(owner.email,'ResellerPassword123!').actor:actor;
    assert.deepEqual(service.overview(current).traffic.at(-1),{day,chargeable_bytes:n,bypass_bytes:n/2});
  }
});
