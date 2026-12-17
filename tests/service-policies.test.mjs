import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServicePolicies, SERVICE_POLICY_SCHEMA, defaultPlanExtras, normalizeSchedule, scheduleActive, decodeServicePolicy, networkServicePolicyChanged } from '../src/service-policies.mjs';
import { directionSchema } from '../src/flow-directions.mjs';
import { normalizeCatalogue } from '../src/imported-service.mjs';
import { buildRatePolicy } from '../src/rate-profile.mjs';

const admin = { id: 'admin', role: 'admin' }, reseller = id => ({ id, role: 'reseller', reseller_id: id });
const custom = [
  { name: 'Cisco-AVPair', value: 'QOS;Unlimited=0k;Real=2000k;WhatsApp=10000k;FBCache=10000k;GGCache=10000k;Akamai=10000k;Media=10000k;Cache=10000k;Online=10000k' },
  { name: 'Cisco-AVPair', value: 'QOS-FLOW;Real=1800k;WhatsApp=3000k' },
  { name: 'Cisco-AVPair', value: 'QOS-CDN;total=10000k' },
  { name: 'Cisco-AVPair', value: 'QOS-CDN-MEMBERS;WhatsApp=1;FBCache=1' },
];
function importedPlan() {
  const record = (kind, id, info, attrs = [], level) => ({ target: { service: 570, kind, id }, info, custom: attrs, ...(level ? { level } : {}) });
  return { id: 'p1', ...normalizeCatalogue({ source_host: '192.0.2.1', price_field: 'default-price', currency: 'USD', billing_mode: 'full-calendar-month', quota_bytes_per_mb: 1000000, quota_timezone: 'UTC', services: [{ id: 570, name: 'Policy test', records: [record('service', 570, { 'service-name': 'Policy test', 'service-upload': '0k', 'service-download': '2000k', 'expiry-unit': 0, 'expiry-value': 1, 'default-price': 13, 'service-pool': 'Original pool', 'address-list': 'Original list' }), record('attributes', 570, {}, custom), record('time', 570, { dynamic: 0, tquota: '00:00' }), record('daily', 571, { basic: '0k/1000k', abovemb: 1, poolname: 'Original pool', addresslist: 'FUP list' }, custom, 1)] }] }).plans[0] };
}
function fixture(t, timezone = 'UTC') {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE plans(id TEXT PRIMARY KEY); CREATE TABLE resellers(id TEXT PRIMARY KEY);
    CREATE TABLE subscribers(id TEXT PRIMARY KEY,name TEXT,username TEXT,plan_id TEXT,reseller_id TEXT,status TEXT,valid_until TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,subscriber_id TEXT,ended_at TEXT,last_event TEXT,last_seen TEXT,force_disconnect INTEGER DEFAULT 0);
    CREATE TABLE invoices(id TEXT PRIMARY KEY); CREATE TABLE daily_usage(subscriber_id TEXT,day TEXT,chargeable_bytes INTEGER,bypass_bytes INTEGER,PRIMARY KEY(subscriber_id,day));
    INSERT INTO plans VALUES('p1'),('p2'); INSERT INTO resellers VALUES('r1'),('r2');
    INSERT INTO subscribers VALUES('s1','One','user-one','p1','r1','active','2099-01-01T00:00:00Z'),('s2','Two','user-two','p1','r2','active','2099-01-01T00:00:00Z');`);
  db.exec(SERVICE_POLICY_SCHEMA);
  db.exec(directionSchema('policy_monthly_usage'));
  db.exec(`ALTER TABLE service_counter_usage ADD COLUMN peak_quota_bytes INTEGER CHECK(peak_quota_bytes BETWEEN 0 AND chargeable_bytes);
           CREATE TABLE reference_settings(section TEXT PRIMARY KEY,payload_json TEXT NOT NULL);`);
  const grouped = importedPlan(), manual = { id: 'p2', name: 'Manual', price_cents: 1000, currency: 'USD', daily_quota_bytes: 1000000, down_kbps: 4000, up_kbps: 1000, fup_down_kbps: 500, fup_up_kbps: 200, service_settings: null };
  const plans = new Map([['p1', grouped], ['p2', manual]]); let time = Date.parse('2026-12-09T10:00:00Z'); const audits = [];
  const policies = createServicePolicies({ db, timezone, plan: id => structuredClone(plans.get(id)), check: (actor, root) => { if (!actor) throw Object.assign(new Error('Sign in'), { status: 401 }); if (root && actor.role !== 'admin') throw Object.assign(new Error('Admin only'), { status: 403 }); }, audit: (...args) => audits.push(args), now: () => time });
  const sub = id => ({ ...db.prepare('SELECT * FROM subscribers WHERE id=?').get(id) });
  const update = patch => { const before = policies.getPlanExtras(admin, 'p1'); return policies.updatePlanExtras(admin, 'p1', { revision: before.revision, settings: { ...before.settings, ...patch } }); };
  const flow = (extra = {}) => policies.onFlow({ sub: sub('s1'), plan: grouped, bytes: 1000, remote_ip: '203.0.113.12', direction: 'download', time, day: new Date(time).toISOString().slice(0, 10), ...extra });
  const effective = (extra = {}) => policies.effectivePolicy({ sub: sub('s1'), plan: grouped, used_bytes: 0, rate_profile: 'dashboard-split', now: time, ...extra });
  return { db, policies, grouped, manual, sub, update, flow, effective, plans, audits, clock: value => time = Date.parse(value) };
}

test('unchanged service policies preserve the exact original bytes and migration backfills monthly history idempotently', t => {
  const f = fixture(t), before = JSON.stringify(f.grouped);
  for (const used of [0, 999999, 1000000, 1000000000]) assert.equal(f.effective({ used_bytes: used }), buildRatePolicy(f.grouped, used, 'dashboard-split'));
  assert.equal(JSON.stringify(f.grouped), before);
  f.db.exec("INSERT INTO daily_usage VALUES('s1','2026-12-01',1000,500),('s1','2026-12-02',2000,0); DROP TABLE policy_monthly_usage;");
  f.db.exec(SERVICE_POLICY_SCHEMA); f.db.exec(SERVICE_POLICY_SCHEMA);
  assert.equal(f.db.prepare('SELECT chargeable_bytes FROM policy_monthly_usage').get().chargeable_bytes, 3000);
});

test('counter overlaps apply the greatest free fraction once while separate scoped statistics retain measured traffic', t => {
  const f = fixture(t), first = f.policies.createCounter(admin, { name: 'Quarter free', subnets: ['203.0.113.5/24'], action: 'bypass', free_percent: 25 }), second = f.policies.createCounter(admin, { name: 'Mostly free', subnets: ['203.0.113.0/25'], action: 'bypass', free_percent: 60 }), stats = f.policies.createCounter(admin, { name: 'Statistics only', subnets: ['203.0.113.0/24'], action: 'statistics', free_percent: 100 });
  assert.deepEqual(f.flow(), { chargeable_bytes: 400, bypass_bytes: 600 });
  assert.deepEqual(f.flow({ base_bypass: true, direction: 'upload', bytes: 100 }), { chargeable_bytes: 0, bypass_bytes: 100 });
  f.flow({ sub: f.sub('s2'), bytes: 200 });
  const own = f.policies.listCounterUsage(reseller('r1'), { day: '2026-12-09' }); assert.equal(own.length, 3); assert.ok(own.every(r => r.subscriber_id === 's1' && r.total_bytes === 1100));
  assert.throws(() => f.policies.listCounterUsage(reseller('r1'), { subscriber_id: 's2' }), { status: 404 });
  assert.throws(() => f.policies.updateCounter(reseller('r1'), first.id, { enabled: false }), { status: 403 });
  f.policies.updateCounter(admin, second.id, { revision: second.revision, enabled: false });
  assert.deepEqual(f.flow(), { chargeable_bytes: 750, bypass_bytes: 250 });
  assert.equal(f.policies.listCounters(admin).find(r => r.id === stats.id).subnets[0], '203.0.113.0/24');
});

test('archiving named counters and traffic groups retains historical statistics and rejects reserved queue names', t => {
  const f = fixture(t), counter = f.policies.createCounter(admin, { name: 'Measured', subnets: ['203.0.113.0/24'] }), queue = f.policies.createTrafficQueue(admin, { name: 'CDN statistics', subnets: ['203.0.113.0/24'] });
  f.flow(); f.policies.deleteCounter(admin, counter.id); f.policies.deleteTrafficQueue(admin, queue.id);
  assert.equal(f.policies.listCounters(admin).length, 0); assert.equal(f.policies.listTrafficQueues(admin).length, 0);
  assert.equal(f.policies.listCounterUsage(admin, { day: '2026-12-09' })[0].total_bytes, 1000);
  assert.equal(f.policies.listTrafficQueueUsage(admin, { day: '2026-12-09' })[0].download_bytes, 1000);
  f.flow(); assert.equal(f.policies.listTrafficQueueUsage(admin, { day: '2026-12-09' })[0].download_bytes, 1000);
  assert.ok(f.policies.createTrafficQueue(admin, { name: 'CDN statistics', subnets: ['198.51.100.0/24'] }).id);
  for (const name of ['Download', 'upload', 'PING']) assert.throws(() => f.policies.createTrafficQueue(admin, { name, subnets: ['0.0.0.0/0'] }), { status: 400 });
});

test('schedules handle weekday ownership across midnight and both repeated DST wall-clock hours', () => {
  const night = normalizeSchedule({ start_time: '22:00', end_time: '02:00', days: [1], timezone: 'UTC' });
  assert.equal(scheduleActive(night, Date.parse('2026-12-07T23:00Z')), true); assert.equal(scheduleActive(night, Date.parse('2026-12-08T01:59Z')), true); assert.equal(scheduleActive(night, Date.parse('2026-12-08T02:00Z')), false); assert.equal(scheduleActive(night, Date.parse('2026-12-09T01:00Z')), false);
  const fall = normalizeSchedule({ start_time: '01:00', end_time: '02:00', days: [0], timezone: 'America/New_York' });
  assert.equal(scheduleActive(fall, Date.parse('2026-11-01T05:45Z')), true); assert.equal(scheduleActive(fall, Date.parse('2026-11-01T06:45Z')), true); assert.equal(scheduleActive(fall, Date.parse('2026-11-01T07:00Z')), false);
  const spring = normalizeSchedule({ start_time: '02:00', end_time: '03:00', days: [0], timezone: 'America/New_York' }); assert.equal(scheduleActive(spring, Date.parse('2026-03-08T07:30Z')), false);
});

test('bandwidth schedules preserve unlimited upload and groups, restore the original policy and validate attributes before saving', t => {
  const f = fixture(t), original = f.effective();
  const rule = f.policies.createBandwidthRule(admin, { name: 'Evening half speed', plan_ids: ['p1'], start_time: '09:00', end_time: '11:00', days: [3], mode: 'percent', percent: 50, download_only: false });
  const fields = decodeServicePolicy(f.effective()); assert.ok(fields.radius_attributes.some(a => a.value === '0k/1000k')); assert.ok(fields.radius_attributes.some(a => a.value.includes('Unlimited=0k;Real=1000k'))); assert.ok(fields.radius_attributes.some(a => a.value === 'QOS-CDN;total=5000k'));
  f.clock('2026-12-09T11:00:00Z'); assert.equal(f.effective(), original);
  f.policies.updateBandwidthRule(admin, rule.id, { revision: rule.revision, excluded_reseller_ids: ['r1'] }); f.clock('2026-12-09T10:00:00Z'); assert.equal(f.effective(), original);
  assert.throws(() => f.policies.createBandwidthRule(admin, { name: 'Unsafe', plan_ids: ['p1'], custom_attributes: [{ name: 'Filter-Id', value: 'unsafe' }] }), { status: 400 });
  assert.throws(() => f.policies.createBandwidthRule(admin, { name: 'Incompatible cap', plan_ids: ['p1'], custom_attributes: [{ name: 'Cisco-AVPair', value: 'QOS-FLOW;Real=900000k' }] }), { status: 400 });
  f.policies.deleteBandwidthRule(admin, rule.id); assert.equal(f.policies.listBandwidthRules(admin).length, 0); assert.ok(f.db.prepare('SELECT deleted_at FROM bandwidth_rules WHERE id=?').get(rule.id).deleted_at);
});

test('bandwidth rules apply sequentially in stable creation order and FUP overrides select the source level', t => {
  const f = fixture(t);
  f.policies.createBandwidthRule(admin, { name: 'Fixed first', plan_ids: ['p1'], mode: 'fixed', download_kbps: 3000, overrides: [{ plan_id: 'p1', level: 1, download_kbps: 4000 }] });
  f.policies.createBandwidthRule(admin, { name: 'Half second', plan_ids: ['p1'], mode: 'percent', percent: 50 });
  assert.ok(decodeServicePolicy(f.effective()).radius_attributes.some(a => a.value === '0k/1500k'));
  assert.ok(decodeServicePolicy(f.effective({ used_bytes: 1000000 })).radius_attributes.some(a => a.value === '0k/2000k'));
});

test('composed bandwidth rules cap a custom flow limit to the effective group and future plan edits must remain compatible', t => {
  const f = fixture(t);
  f.policies.createBandwidthRule(admin, { name: 'Earlier reduction', plan_ids: ['p1'], percent: 10 });
  f.policies.createBandwidthRule(admin, { name: 'Later custom cap', plan_ids: ['p1'], custom_attributes: [{ name: 'Cisco-AVPair', value: 'QOS-FLOW;Real=1800k' }] });
  const fields = decodeServicePolicy(f.effective()); assert.ok(fields.radius_attributes.some(a => a.value === 'QOS-FLOW;Real=200k'));
  const edited = structuredClone(f.grouped); edited.service_settings.base.custom[0].value = edited.service_settings.base.custom[0].value.replace('Real=2000k', 'Real=1000k');
  edited.service_settings.base.custom[1].value = edited.service_settings.base.custom[1].value.replace('Real=1800k', 'Real=900k');
  assert.throws(() => f.policies.validatePlanPolicies(edited), { status: 400 });
});

test('monthly FUP supersedes daily FUP and restores at the next local calendar month', t => {
  const f = fixture(t), profile = structuredClone(f.grouped.service_settings.base); profile.download_kbps = 700; profile.framed_pool = 'Monthly pool';
  f.update({ monthly_fup: { enabled: true, threshold_gb: 0.001, profile } });
  assert.equal(f.policies.monthlyFupActive({ sub: f.sub('s1'), plan: f.grouped, now: Date.parse('2026-12-09T10:00:00Z') }), false);
  const normal = f.effective({ used_bytes: 1000000 }); f.flow({ bytes: 1000000 }); const limited = f.effective({ used_bytes: 1000000 });
  assert.equal(f.policies.monthlyFupActive({ sub: f.sub('s1'), plan: f.grouped, now: Date.parse('2026-12-09T10:00:00Z') }), true);
  assert.ok(decodeServicePolicy(limited).radius_attributes.some(a => a.value === '0k/700k')); assert.equal(networkServicePolicyChanged(normal, limited), true);
  f.clock('2027-01-01T00:00:00Z'); assert.equal(f.effective({ used_bytes: 1000000 }), normal);
  assert.equal(f.policies.monthlyFupActive({ sub: f.sub('s1'), plan: f.grouped, now: Date.parse('2027-01-01T00:00:00Z') }), false);
  const localPlan = structuredClone(f.grouped); localPlan.service_settings.quota.timezone = 'America/New_York';
  assert.equal(f.policies.monthlyFupActive({ sub: f.sub('s1'), plan: localPlan, now: Date.parse('2027-01-01T04:59:59Z') }), true, 'UTC midnight must not reset a service whose local month has not ended');
  assert.equal(f.policies.monthlyFupActive({ sub: f.sub('s1'), plan: localPlan, now: Date.parse('2027-01-01T05:00:00Z') }), false);
});

test('free-time charge percentages combine with subnet exemption once and retain measured totals', t => {
  const f = fixture(t); f.update({ free_time: { enabled: true, start_time: '09:00', end_time: '11:00', days: [3], timezone: 'UTC', download_percent: 0, upload_percent: 25 } });
  assert.deepEqual(f.flow(), { chargeable_bytes: 0, bypass_bytes: 1000 });
  assert.deepEqual(f.flow({ direction: 'upload', bytes: 1001 }), { chargeable_bytes: 251, bypass_bytes: 750 });
  f.policies.createCounter(admin, { name: 'Ninety free', subnets: ['203.0.113.0/24'], action: 'bypass', free_percent: 90 });
  assert.deepEqual(f.flow({ direction: 'upload' }), { chargeable_bytes: 100, bypass_bytes: 900 });
  assert.throws(() => f.update({ free_time: { ...f.policies.getPlanExtras(admin, 'p1').settings.free_time, price_cents: 50 } }), { status: 400 });
});

test('paid refill credits are idempotent, expire at midnight and change effective FUP without changing measured usage or expiry', t => {
  const f = fixture(t); f.update({ refills: [{ id: 'extra', name: 'Extra allowance', enabled: true, quota_mb: 2, price_cents: 199, currency: 'USD' }] });
  const expiry = f.sub('s1').valid_until, quote = f.policies.refillQuote(reseller('r1'), 's1', { refill_id: 'extra' }); assert.equal(quote.amount_cents, 199);
  f.db.prepare('INSERT INTO invoices VALUES(?)').run('invoice-refill'); const invoice = { ...quote, id: 'invoice-refill', subscriber_id: 's1', resource_snapshot_json: JSON.stringify(quote.resource_snapshot) };
  f.policies.completeRefill(invoice, f.sub('s1')); f.policies.completeRefill(invoice, f.sub('s1'));
  assert.equal(f.policies.getRefillCredits('s1', '2026-12-09'), 2000000); assert.equal(f.sub('s1').valid_until, expiry);
  assert.ok(decodeServicePolicy(f.effective({ used_bytes: 2000000 })).radius_attributes.some(a => a.value === '0k/2000k'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM daily_usage').get().n, 0);
  f.clock('2026-12-10T00:00:00Z'); assert.ok(decodeServicePolicy(f.effective({ used_bytes: 2000000 })).radius_attributes.some(a => a.value === '0k/1000k')); assert.equal(f.policies.completeRefill(invoice, f.sub('s1')).day, '2026-12-09'); assert.equal(f.policies.getRefillCredits('s1', '2026-12-10'), 0);
  assert.throws(() => f.policies.refillQuote(reseller('r2'), 's1', { refill_id: 'extra' }), { status: 404 });
});

test('daily counters override or clear address-list replies at equality and require reconnect without changing shaping', t => {
  const f = fixture(t), counter = f.policies.createCounter(admin, { name: 'Selected counter', subnets: ['203.0.113.0/24'], action: 'statistics' });
  f.update({ daily_counters: [{ counter_id: counter.id, threshold_mb: 0.001, override_address_list: true, address_list: 'Counter reached' }] });
  const before = f.effective(); f.flow(); const after = f.effective();
  assert.equal(networkServicePolicyChanged(before, after), true); assert.ok(decodeServicePolicy(after).reply_attributes.some(a => a.name === 'Mikrotik-Address-List' && a.value === 'Counter reached'));
  assert.deepEqual(decodeServicePolicy(before).radius_attributes, decodeServicePolicy(after).radius_attributes);
  f.update({ daily_counters: [{ counter_id: counter.id, threshold_mb: 0.001, override_address_list: true, address_list: '' }] }); assert.ok(!decodeServicePolicy(f.effective()).reply_attributes.some(a => a.name === 'Mikrotik-Address-List'));
});

test('static daily time quota splits accounting at midnight, ignores replay and caps authentication or disconnects at exhaustion', t => {
  const f = fixture(t); f.update({ time_quota: { mode: 'static', daily_minutes: 1 } });
  f.policies.onAccounting({ subscriber_id: 's1', session_id: 'nas1/session', event_at: '2026-12-09T00:00:30Z', session_time: 60 });
  assert.equal(f.db.prepare("SELECT used_seconds FROM policy_daily_time WHERE day='2026-12-08'").get().used_seconds, 30); assert.equal(f.db.prepare("SELECT used_seconds FROM policy_daily_time WHERE day='2026-12-09'").get().used_seconds, 30);
  f.policies.onAccounting({ subscriber_id: 's1', session_id: 'nas1/session', event_at: '2026-12-09T00:00:30Z', session_time: 60 });
  assert.equal(f.policies.authorizeLimits({ sub: f.sub('s1'), plan: f.grouped, now: Date.parse('2026-12-09T00:00:30Z') }).session_timeout, 30);
  f.policies.onAccounting({ subscriber_id: 's1', session_id: 'nas2/session', event_at: '2026-12-09T00:01:00Z', session_time: 30 }); assert.equal(f.effective(), 'disconnect');
  f.clock('2026-12-10T00:00:00Z'); assert.notEqual(f.effective(), 'disconnect');
  assert.throws(() => f.update({ time_quota: { mode: 'dynamic', daily_minutes: 1 } }), { status: 400 });
  assert.equal(f.update({ time_quota: { mode: 'static', daily_minutes: 0 } }).settings.time_quota.daily_minutes, 0);
});

test('extras revisions reject stale updates atomically and archived source metadata remains immutable', t => {
  const f = fixture(t), original = JSON.stringify(f.grouped), before = f.policies.getPlanExtras(admin, 'p1');
  f.update({ time_quota: { mode: 'static', daily_minutes: 15 } });
  assert.throws(() => f.policies.updatePlanExtras(admin, 'p1', { revision: before.revision, settings: before.settings }), { status: 409 });
  assert.equal(f.policies.getPlanExtras(admin, 'p1').settings.time_quota.daily_minutes, 15); assert.equal(JSON.stringify(f.grouped), original);
  assert.throws(() => f.policies.updatePlanExtras(reseller('r1'), 'p1', { revision: 1, settings: defaultPlanExtras() }), { status: 403 });
});

test('daily time quotas count actual elapsed seconds across the repeated DST hour', t => {
  const f = fixture(t); f.grouped.service_settings.quota.timezone = 'America/New_York'; f.plans.set('p1', f.grouped);
  f.update({ time_quota: { mode: 'static', daily_minutes: 180 } });
  f.policies.onAccounting({ subscriber_id: 's1', session_id: 'nas1/fall-back', event_at: '2026-11-01T07:00:00Z', session_time: 10800 });
  assert.equal(f.db.prepare("SELECT used_seconds FROM policy_daily_time WHERE day='2026-11-01'").get().used_seconds, 10800);
  assert.equal(f.policies.authorizeLimits({ sub: f.sub('s1'), plan: f.grouped, now: Date.parse('2026-11-01T07:00:00Z') }).allowed, false);
});
