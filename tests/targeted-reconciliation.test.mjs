import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { buildRatePolicy } from '../src/rate-profile.mjs';

const iso = ms => new Date(ms).toISOString();
const username = i => 'test-' + i;
const ip = i => '10.0.' + Math.floor(i / 250) + '.' + (i % 250 + 1);
const host = '192.0.2.40';

function fixture(t, count) {
  const password = randomBytes(20).toString('hex') + 'Az!';
  const service = createService({ encryptionKey: randomBytes(32).toString('hex'), adminEmail: 'tester', adminPassword: password, timezone: 'UTC' });
  t.after(() => service.close());
  const actor = service.login('tester', password).actor;
  const catalogue = JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json', import.meta.url), 'utf8'));
  const source = service.importCatalogue(actor, catalogue).plans[0];
  const plan = service.updatePlan(actor, source.id, { edit_revision: source.edit_revision, service_settings: {
    base: { address_list: '' },
    daily_fup: source.service_settings.daily_fup.map(stage => ({ source_id: stage.source_id, address_list: '' }))
  } });
  const nas = service.createNas(actor, { name: 'Test PPPoE', ip: host, exporter_ip: host, secret: randomBytes(20).toString('hex'), rate_profile: 'dashboard-split' });
  const db = service.db, now = Date.now(), start = iso(now - 60000);
  const addUser = db.prepare("INSERT INTO subscribers(id,name,username,secret,plan_id,status,valid_until,created_at) VALUES(?,?,?,?,?,'active',?,?)");
  const addSession = db.prepare('INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,last_seen,last_event) VALUES(?,?,?,?,?,?,?,?)');
  const connect = (i, owner = i) => addSession.run('row-' + i, nas.id, 'ppp-' + i, username(owner), ip(i), start, iso(now), iso(now));
  db.exec('BEGIN');
  for (let i = 0; i < count; i++) {
    addUser.run(username(i), username(i), username(i), 'unused', plan.id, iso(now + 86400000), start);
    connect(i);
  }
  db.exec('COMMIT');
  const account = (i, status = 'Interim-Update') => service.accounting({
    'NAS-IP-Address': host, 'User-Name': username(i), 'Acct-Session-Id': 'ppp-' + i,
    'Acct-Status-Type': status, 'Framed-IP-Address': ip(i), 'Acct-Session-Time': 60
  });
  const actions = () => db.prepare('SELECT * FROM coa_actions ORDER BY session_id').all();
  const flow = (batch_id, records) => service.ingestFlow({ exporter_ip: host, batch_id,
    records: records.map(([src, dst, bytes]) => ({ src, dst, bytes, started_at: iso(now - 500), ended_at: iso(now) }))
  });
  return { db, service, actor, plan, connect, account, flow, actions };
}

test('accounting, flow and CoA results reconcile all sessions of affected subscribers only', t => {
  const { service, db, actor, plan, connect, account, flow, actions } = fixture(t, 2300);
  connect(2300, 0);
  const started = performance.now();
  account(0);
  const afterInterim = performance.now();
  assert.deepEqual(actions().map(a => a.session_id), ['row-0', 'row-2300']);
  for (const action of actions()) service.completeAction(action.id, true, 'ACK');
  assert.equal(actions().length, 0);

  // Both subscriber endpoints count. A replay and a fully unmapped batch
  // must not trigger additional work for other active subscribers.
  const limit = plan.daily_quota_bytes;
  const records = [[ip(0), ip(1), limit - 1], [ip(0), ip(1), 1]];
  const beforeFlow = performance.now();
  assert.equal(flow('both-subscribers', records).accepted, 2);
  const afterFlow = performance.now();
  const pending = actions();
  assert.deepEqual(pending.map(a => a.session_id), ['row-0', 'row-1', 'row-2300']);
  const fup = buildRatePolicy(plan, limit, 'dashboard-split');
  for (const action of pending) assert.equal(action.policy, fup);
  assert.equal(flow('both-subscribers', records).duplicate, true);
  assert.equal(flow('unmapped-pair', [['192.0.2.100', '198.51.100.20', 100]]).unmapped, 1);
  assert.deepEqual(actions(), pending);

  service.completeAction(pending[0].id, false, 'Retry later');
  const retry = actions()[0];
  assert.equal(retry.attempts, 1);
  account(0);
  assert.deepEqual(actions()[0], retry);
  service.completeAction(pending[1].id, true, 'ACK');
  assert.deepEqual(actions().map(a => a.session_id), ['row-0', 'row-2300']);
  service.createBypass(actor, { name: 'Cache', cidr: '198.51.100.0/24' });
  flow('cache-download', [['198.51.100.10', ip(1), limit]]);
  const usage = db.prepare('SELECT chargeable_bytes,bypass_bytes FROM daily_usage WHERE subscriber_id=?').get(username(1));
  assert.equal(usage.chargeable_bytes, limit);
  assert.equal(usage.bypass_bytes, limit);
  assert.deepEqual(actions().map(a => a.session_id), ['row-0', 'row-2300']);
  t.diagnostic('2300 subscribers, interim ' + (afterInterim-started).toFixed(1) + ' ms, flow ' + (afterFlow-beforeFlow).toFixed(1) + ' ms');
});

test('repeated batches reread restrictions, usage and ownership after changes and rollback', t => {
  const { service, db, actor, plan, actions } = fixture(t, 2);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const zone = service.getBillingSettings(actor).daily_reset_timezone;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const reconcile = () => {
    service.reconcile([username(0), username(0), username(1)]);
    return actions().map(a => [a.session_id, a.policy]);
  };
  db.prepare('UPDATE sessions SET applied_policy=?').run(buildRatePolicy(plan, 0, 'dashboard-split'));
  assert.deepEqual(reconcile(), []);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec("INSERT INTO accounting_recovery(session_id) VALUES('row-1')");
    db.prepare("UPDATE subscribers SET status='suspended' WHERE id=?").run(username(1));
    db.prepare('INSERT INTO reference_subscriber_profiles(subscriber_id,settings_json,created_at,updated_at) VALUES(?,?,?,?)')
      .run(username(0), JSON.stringify({line_cancelled:true}), iso(now), iso(now));
    assert.deepEqual(reconcile(), [['row-0', 'disconnect']]);
    db.prepare("UPDATE reference_subscriber_profiles SET settings_json='{}' WHERE subscriber_id=?").run(username(0));
    db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,0)')
      .run(username(0), day, plan.daily_quota_bytes);
    assert.deepEqual(reconcile(), [['row-0', buildRatePolicy(plan, plan.daily_quota_bytes, 'dashboard-split')]]);
  } finally {
    db.exec('ROLLBACK');
  }
  assert.deepEqual(reconcile(), []);
  db.prepare("UPDATE subscribers SET status='suspended' WHERE id=?").run(username(1));
  assert.deepEqual(reconcile(), [['row-1', 'disconnect']]);
});

test('Stop removes an in-flight action immediately and its late response cannot reapply policy', t => {
  const { service, db, account, actions } = fixture(t, 1);
  const [pending] = service.pendingActions();
  assert.ok(service.isActionActive(pending.id));
  account(0, 'Stop');
  assert.equal(actions().length, 0);
  assert.equal(service.isActionActive(pending.id), false);
  service.completeAction(pending.id, true, 'ACK');
  assert.equal(db.prepare('SELECT applied_policy FROM sessions').get().applied_policy, null);
  assert.equal(actions().length, 0);
});

test('periodic sweep yields between transactions, rereads policy, handles expiry and honors shutdown', async t => {
  const { service, db, plan, actions } = fixture(t, 92);
  assert.equal(await service.reconcilePeriodic(() => true), false);
  assert.equal(actions().length, 0);
  let stop = false;
  const interrupted = service.reconcilePeriodic(() => stop);
  const first = actions().length;
  assert.ok(first > 0 && first < 92);
  assert.equal(db.isTransaction, false);
  stop = true;
  assert.equal(await interrupted, false);
  assert.equal(actions().length, first);
  const sweep = service.reconcilePeriodic();
  assert.equal(db.isTransaction, false);
  db.exec("UPDATE subscribers SET valid_until='2000-01-01T00:00:00Z' WHERE id IN (SELECT subscriber_id FROM sessions WHERE id NOT IN (SELECT session_id FROM coa_actions))");
  assert.equal(await sweep, true);
  assert.equal(actions().length, 92);
  assert.equal(actions().filter(a => a.policy === 'disconnect').length, 92-first);
  const base = buildRatePolicy(plan, 0, 'dashboard-split');
  assert.equal(actions().filter(a => a.policy === base).length, first);
  // A changed daily quota must take effect even when no new flows arrive.
  db.exec("UPDATE subscribers SET valid_until='2099-01-01T00:00:00Z'");
  db.prepare('UPDATE sessions SET applied_policy=?').run(buildRatePolicy(plan, plan.daily_quota_bytes, 'dashboard-split'));
  await service.reconcilePeriodic();
  assert.ok(actions().every(a => a.policy === base));
  assert.equal(actions().length, 92);
});

test('targeted updates avoid retention scans, periodic and explicit sweeps keep the 72-hour replay window', async t => {
  const { service, db, account } = fixture(t, 1);
  let now = Date.now() + 61000;
  t.mock.method(Date, 'now', () => now);
  const add = db.prepare('INSERT INTO flow_batches VALUES(?,?,?)');
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM flow_batches').get().n;
  add.run(host, 'old-flow', iso(now - 73*3600000));
  add.run(host, 'keep-flow', iso(now - 71*3600000));
  db.exec("UPDATE login_sessions SET expires_at='2000-01-01T00:00:00Z'");
  account(0);
  assert.equal(count(), 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM login_sessions').get().n, 1);
  await service.reconcilePeriodic();
  assert.equal(count(), 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM login_sessions').get().n, 0);
  add.run(host, 'old-flow-2', iso(now - 73*3600000));
  await service.reconcilePeriodic();
  assert.equal(count(), 2);
  service.reconcile();
  assert.equal(count(), 1);
});
