import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

function fixture(t) {
  const adminPassword = randomUUID();
  const s = createService({encryptionKey: 'cf'.repeat(32), adminEmail: 'ip-audit-test', adminPassword, timezone: 'UTC'});
  t.after(() => s.close());
  const admin = s.login('ip-audit-test', adminPassword).actor;
  const reseller = name => {
    const password = randomUUID();
    const owner = s.createReseller(admin, {name, email: name + '@example.test', password});
    return s.login(owner.email, password).actor;
  };
  const plan = name => s.createPlan(admin, {
    name, price_cents: 1000, currency: 'USD', cycle_days: 30, daily_quota_bytes: 1000,
    down_kbps: 10000, up_kbps: 5000, fup_down_kbps: 1000, fup_up_kbps: 500
  });
  const user = (owner, service, username) => s.createSubscriber(admin, {
    name: username, username, password: randomUUID(), reseller_id: owner.reseller_id, plan_id: service.id
  });
  const nas = s.createNas(admin, {name: 'Test NAS', ip: '192.0.2.1', exporter_ip: '192.0.2.1', secret: randomUUID()});
  const insert = s.db.prepare(`INSERT INTO sessions
    (id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,ended_at,last_event,last_seen,applied_policy)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const session = (name, sub, ip, start, stop, lastEvent = stop, lastSeen = lastEvent) =>
    insert.run(randomUUID(), nas.id, name, sub.id, ip, start, stop, lastEvent, lastSeen, 'private-policy');
  const audit = (actor, query = {}) => s.referenceRequest({actor, method: 'GET', path: '/reports/ip-audit', query}).data;
  return {s, admin, reseller, plan, user, session, audit};
}

test('IP audit applies address, service, owner and UTC filters before limiting the results', t => {
  const {s, admin, reseller, plan, user, session, audit} = fixture(t);
  const first = reseller('first'), second = reseller('second');
  const olderPlan = plan('Older plan'), newerPlan = plan('Newer plan');
  const historical = user(first, olderPlan, 'historical'), recent = user(second, newerPlan, 'recent');
  session('old', historical, '192.0.2.31', '2025-01-10T20:00:00.000Z', '2025-01-12T15:00:00.000Z');
  for (let i = 0; i < 1001; i++) {
    session('recent-' + i, recent, '192.0.2.32', '2025-03-02T00:00:00.000Z', '2025-03-02T00:01:00.000Z');
  }
  // A specific audit should not need the pre-truncated activity list or unrelated billing and traffic data.
  s.listSessions = s.listSubscribers = s.listInvoices = () => assert.fail('Called an unrelated list');
  const broad = audit(admin);
  assert.equal(broad.total, 1002);
  assert.equal(broad.items.length, 1000);
  assert.equal(broad.truncated, true);
  assert.match(broad.basis, /1000 of 1002/);
  for (const query of [
    {ip: '192.0.2.31'}, {service_id: olderPlan.id}, {reseller_id: first.reseller_id},
    {from: '2025-01-11', to: '2025-01-11'}
  ]) {
    const report = audit(admin, query);
    assert.deepEqual(report.items.map(row => row.session_id), ['old']);
    assert.equal(report.total, 1);
    assert.equal(report.truncated, false);
  }
  assert.equal(audit(first).total, 1);
  assert.equal(audit(second).total, 1001);
  assert.equal(audit(first, {reseller_id: second.reseller_id}).total, 0);
  assert.equal(audit(second, {ip: '192.0.2.31'}).total, 0);
  assert.equal(audit(second, {service_id: olderPlan.id}).total, 0);
  assert.doesNotMatch(JSON.stringify(audit(first)), /recent|private-policy|match_count|applied_policy|coa_error|secret/);
});

test('IP audit recognizes overlaps, last observed ownership and precise UTC boundaries', t => {
  const {admin, plan, user, session, audit} = fixture(t);
  const sub = user(admin, plan('Audit plan'), 'test-address');
  const add = (name, ...args) => session(name, sub, '2001:db8::1', ...args);
  const prior = '2025-01-10T10:00:00.000Z', before = '2025-01-10T23:59:59.999Z';
  const start = '2025-01-11T00:00:00.000Z', end = '2025-01-11T23:59:59.999Z', after = '2025-01-12T00:00:00.000Z';
  add('before', prior, before);
  add('whole-day', prior, after);
  add('first', start, start);
  add('last', end, after);
  add('after', after, after);
  add('stale-before', prior, null, before, after);
  add('stale-overlap', prior, null, end);
  session('unassigned', sub, null, prior, after);
  const query = {start: '2025-01-11', end: '2025-01-11'};
  const report = audit(admin, query);
  assert.deepEqual(report.items.map(row => row.session_id).sort(), ['first','last','stale-overlap','whole-day']);
  assert.equal(audit(admin, {...query, ip: ' 2001:0DB8:0:0:0:0:0:1 '}).total, 4);
  assert.ok(report.items.every(row => row.online === false));
  for (const invalid of [{from: '2025-02-30'}, {to: '2025-13-01'}, {start: '2025-01-12', end: '2025-01-10'}, {ip: 'wrong address'}, {unknown: 'filter'}, {service_id: 17}]) {
    assert.throws(() => audit(admin, invalid), {status: 400});
  }
});

test('fresh sessions can cross midnight but never imply future address ownership', t => {
  const {s, admin, plan, user, session, audit} = fixture(t);
  const sub = user(admin, plan('Live plan'), 'fresh-address');
  const midnight = Date.parse('2025-03-07T00:00:00.000Z');
  const seen = new Date(midnight - 30000).toISOString();
  session('fresh', sub, '192.0.2.40', seen, null, seen);
  s.db.exec("INSERT INTO accounting_admissions(session_id,reply_id) SELECT id,'reply-fresh' FROM sessions WHERE acct_session_id='fresh'");
  session('observed', sub, '192.0.2.41', seen, null, seen);
  t.mock.method(Date, 'now', () => midnight + 30000);
  const today = audit(admin, {from:'2025-03-07', to:'2025-03-07'});
  assert.equal(today.total, 2);
  assert.equal(today.items.find(row=>row.session_id==='fresh').online, true);
  assert.equal(today.items.find(row=>row.session_id==='observed').online, false);
  assert.equal(audit(admin, {from:'2025-03-08'}).total, 0);
});
