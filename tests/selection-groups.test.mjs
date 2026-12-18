import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

const grant = { confirm_complimentary: true, reason: 'Fixture service interruption' };
const options = action => action === 'add-days' ? { ...grant, days: 2 }
  : ['reset-fup', 'reset-monthly-quota'].includes(action) ? grant : {};
const preview = (action, rows) => ({ action, rows, dry_run: true, ...options(action) });
const commit = body => ({ ...body, dry_run: false, request_id: randomUUID() });
const actions = ['activate', 'suspend', 'disconnect', 'reset-mac', 'reset-fup', 'reset-monthly-quota', 'add-days'];
const clientError = error => [400, 403, 404, 409, 428].includes(error.status);

function fixture(t, { count = 3, partner = false } = {}) {
  const now = Date.parse('2030-06-15T13:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const password = randomUUID();
  const s = createService({ dbPath: ':memory:', encryptionKey: randomBytes(32).toString('hex'),
    timezone: 'UTC', adminEmail: 'selection-admin', adminPassword: password });
  t.after(() => s.close());
  const admin = s.login('selection-admin', password).actor;
  const plan = s.createPlan(admin, { name: 'Selection fixture', price_cents: 1000, currency: 'USD', cycle_days: 30,
    daily_quota_bytes: 1000000, down_kbps: 12000, up_kbps: 4000, fup_down_kbps: 2000, fup_up_kbps: 1000 });
  let owner;
  if (partner) {
    const pass = randomUUID();
    const reseller = s.createReseller(admin, { name: 'Partner', email: 'partner@example.test', password: pass });
    owner = s.login(reseller.email, pass).actor;
  }
  const rows = Array.from({ length: count }, (_, i) => {
    const { id, username, status } = s.createSubscriber(admin, { name: 'Selected ' + i, username: 'line' + i,
      plan_id: plan.id, reseller_id: i < 2 ? owner?.reseller_id : null, password: randomUUID() });
    return { id, username, status, revision: 0 };
  });
  const db = s.db;
  const ref = (path, method = 'GET', body = {}, actor = admin) => s.referenceRequest({ path, method, body, actor, query: {} }).data;
  const post = (body, actor) => ref('/users/selection', 'POST', body, actor);
  const details = row => ref('/users/' + row.id);
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const history = () => ['invoices', 'payments', 'reference_wallet_accounts', 'reference_wallet_entries',
    'daily_usage', 'policy_monthly_usage'].map(table => db.prepare('SELECT * FROM ' + table).all());
  const users = () => db.prepare('SELECT username,status,valid_until FROM subscribers ORDER BY rowid').all();
  const pay = row => {
    const invoice = s.listInvoices(admin).find(item => item.subscriber_id === row.id);
    s.recordPayment(admin, invoice.id, { amount_cents: invoice.amount_cents, reference: 'Selection payment ' + row.username });
  };

  function apply(body, { completed = body.rows.length, queued = 0 } = {}, actor = admin) {
    const expected = { action: body.action, atomic: true, total: body.rows.length, completed,
      unchanged: body.rows.length - completed, queued: 0, dry_run: true };
    const before = changes(), billing = history();
    assert.deepEqual(post(body, actor), expected);
    assert.equal(changes(), before, 'preview must be read-only');
    const request = commit(body);
    const receipt = post(request, actor);
    assert.deepEqual(receipt, { ...expected, dry_run: false, queued });
    const after = changes();
    assert.deepEqual(post(request, actor), receipt);
    assert.equal(changes(), after, 'replaying a receipt must not repeat any write');
    assert.deepEqual(history(), billing, 'financial records and metered bytes must not change');
    return request;
  }
  return { s, db, admin, owner, plan, rows, now, ref, post, details, changes, history, users, apply, pay };
}

test('a full group of 100 commits once, with a separate safe request for the remaining user', t => {
  const { rows, changes, post, apply, users } = fixture(t, { count: 101 });
  const oversized = preview('suspend', rows);
  const start = changes();
  assert.throws(() => post(oversized), clientError);
  assert.throws(() => post(commit(oversized)), clientError);
  assert.equal(changes(), start);
  const request = apply(preview('suspend', rows.slice(0, 100)));
  assert.deepEqual(users().map(u => u.status), [...Array(100).fill('suspended'), 'active']);
  const tail = preview('suspend', rows.slice(100));
  assert.throws(() => post({ ...commit(tail), request_id: request.request_id }), { status: 409 });
  assert.equal(users().at(-1).status, 'active');
  apply(tail);
  assert.ok(users().every(u => u.status === 'suspended'));
});

test('status actions omit unchanged accounts, including a completely unchanged selection', t => {
  const { rows, details, users, apply } = fixture(t);
  apply(preview('suspend', [rows[1]]));
  const { revision, user } = details(rows[1]);
  const changed = { ...rows[1], revision, status: user.status };
  apply(preview('activate', [rows[0], changed]), { completed: 1 });
  assert.deepEqual(users().map(u => u.status), ['active', 'active', 'active']);
  apply(preview('activate', [rows[0], rows[2]]), { completed: 0 });
  assert.equal(details(rows[0]).revision, 0);
});

test('complimentary days extend only selected expiries and the request ID binds all grant fields', t => {
  const { rows, now, apply, post, users } = fixture(t);
  const request = apply(preview('add-days', [rows[0], rows[2]]));
  assert.throws(() => post({ ...request, days: 3 }), { status: 409 });
  const expected = new Date(now + 2 * 86400000).toISOString();
  assert.deepEqual(users().map(u => u.valid_until), [expected, null, expected]);
});

test('daily and monthly resets apply independently without rewriting measured history', t => {
  const { rows, db, details, apply } = fixture(t);
  for (const row of rows) {
    const { day, month } = details(row).controls;
    db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,1000,100)').run(row.id, day);
    db.prepare('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,5000)').run(row.id, month);
  }
  const usage = () => rows.map(row => {
    const { daily, monthly } = details(row).controls;
    return [daily.effective_bytes, monthly.effective_bytes];
  });
  apply(preview('reset-fup', rows.slice(0, 2)));
  assert.deepEqual(usage(), [[0, 5000], [0, 5000], [1000, 5000]]);
  apply(preview('reset-monthly-quota', rows.slice(1)));
  assert.deepEqual(usage(), [[0, 5000], [0, 0], [1000, 0]]);
});

test('MAC resets and disconnects respect reseller scope and count only queued sessions', t => {
  const { rows, owner, s, db, admin, ref, details, apply, pay } = fixture(t, { partner: true });
  for (const [i, row] of rows.entries()) {
    ref('/users/' + row.id + '/actions/bind-mac', 'POST', { request_id: randomUUID(), mac_address: '02:00:00:00:00:0' + i });
  }
  const own = rows.slice(0, 2);
  apply(preview('reset-mac', own), {}, owner);
  assert.deepEqual(rows.map(row => details(row).controls.mac_binding_active), [false, false, true]);
  const nas = s.createNas(admin, { name: 'Fixture NAS', ip: '192.0.2.29', exporter_ip: '192.0.2.29', secret: randomUUID() });
  for (const i of [0, 2]) {
    pay(rows[i]);
    s.accounting({ 'NAS-IP-Address': nas.ip, 'User-Name': rows[i].username, 'Acct-Session-Id': randomUUID(),
      'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.1.' + (i + 1) });
  }
  apply(preview('disconnect', own), { queued: 1 }, owner);
  assert.deepEqual(db.prepare('SELECT force_disconnect FROM sessions ORDER BY framed_ip').all().map(r => r.force_disconnect), [1, 0]);
});

test('selection rejects unknown fields, duplicate IDs, malformed rows, invalid confirmations and missing request IDs', t => {
  const { admin, s, rows, ref, post, changes } = fixture(t);
  const base = preview('suspend', rows);
  const days = preview('add-days', rows);
  const bad = [
    { ...base, action: 'rename' }, { ...base, rows: [] }, { ...base, rows: [rows[0], { ...rows[0] }] },
    { ...base, rows: [null] }, { ...base, password: randomUUID() }, { ...base, reason: grant.reason },
    { ...base, dry_run: 'false' }, { ...base, dry_run: false }, { ...base, dry_run: false, request_id: 'x' },
    { ...base, request_id: randomUUID() },
    { ...preview('reset-fup', rows), confirm_charge: true },
    { ...preview('reset-monthly-quota', rows), days: 1 },
    ...[0, -1, 1.5, 367, null].map(value => ({ ...days, days: value }))
  ];
  for (const field of ['id', 'username', 'revision', 'status']) {
    const incomplete = { ...rows[1] };
    delete incomplete[field];
    bad.push({ ...base, rows: [rows[0], incomplete] });
  }
  for (const extra of [{ password: randomUUID() }, { plan_id: randomUUID() }, { revision: -1 }, { revision: 0.5 }]) {
    bad.push({ ...base, rows: [rows[0], { ...rows[1], ...extra }] });
  }
  for (const action of ['reset-fup', 'reset-monthly-quota', 'add-days']) {
    bad.push({ ...preview(action, rows), reason: '  ' }, { ...preview(action, rows), confirm_complimentary: false });
  }
  const before = changes();
  assert.throws(() => ref('/users/selection', 'GET'), { status: 405 });
  assert.throws(() => s.referenceRequest({ actor: admin, method: 'POST', path: '/users/selection',
    query: { dry_run: 'false' }, body: base }), { status: 400 });
  for (const [index, body] of bad.entries()) {
    assert.throws(() => post(body), { status: 400 }, 'invalid payload ' + index);
    if (body.dry_run === true && !body.request_id)
      assert.throws(() => post(commit(body)), { status: 400 }, 'invalid commit ' + index);
  }
  assert.equal(changes(), before);
});

test('stale username, status or revision in the last row blocks the entire group on preview and commit', t => {
  const { rows, post, ref, users } = fixture(t);
  const body = preview('suspend', rows);
  for (const mismatch of [{ username: 'changed' }, { status: 'suspended' }, { revision: 17 }]) {
    const stale = { ...body, rows: [rows[0], rows[1], { ...rows[2], ...mismatch }] };
    assert.throws(() => post(stale), { status: 409 });
    assert.throws(() => post(commit(stale)), { status: 409 });
  }
  post(body);
  ref('/users/' + rows[2].id, 'PATCH', { revision: 0, note: 'Updated elsewhere' });
  assert.throws(() => post(commit(body)), { status: 409 });
  assert.ok(users().every(row => row.status === 'active'));
});

test('archived users cannot participate even when the submitted revision and status are current', t => {
  const { rows, ref, details, post, changes } = fixture(t);
  const last = rows[2];
  ref('/users/' + last.id + '/archive', 'POST', { revision: 0, reason: 'Fixture archive' });
  const { user, revision } = details(last);
  assert.ok(user.archived_at);
  const before = changes();
  for (const action of actions) {
    const body = preview(action, [rows[0], { ...last, status: user.status, revision }]);
    assert.throws(() => post(body), clientError, action);
    assert.throws(() => post(commit(body)), clientError, action);
  }
  assert.equal(changes(), before);
});

test('a cancelled line prevents activating the group even when both rows are current', t => {
  const { rows, ref, details, users, post, apply } = fixture(t);
  apply(preview('suspend', [rows[0]]));
  const request = ref('/users/' + rows[1].id + '/line-requests', 'POST', { reason: 'Fixture cancellation' });
  ref('/line-requests/' + request.id + '/approve', 'POST', { revision: request.revision });
  const targets = rows.slice(0, 2).map(row => {
    const { user, revision } = details(row);
    return { ...row, revision, status: user.status };
  });
  const body = preview('activate', targets);
  assert.throws(() => post(body), { status: 409 });
  assert.throws(() => post(commit(body)), { status: 409 });
  assert.deepEqual(users().map(row => row.status), ['suspended', 'suspended', 'active']);
});

test('a reseller losing ownership cannot replay even a matching receipt', t => {
  const { rows, owner, apply, db, post, changes } = fixture(t, { partner: true });
  const request = apply(preview('suspend', rows.slice(0, 2)), {}, owner);
  db.prepare('UPDATE subscribers SET reseller_id=NULL WHERE id=?').run(rows[1].id);
  const before = changes();
  assert.throws(() => post(request, owner), { status: 404 });
  assert.equal(changes(), before);
});

test('each action enforces authentication, read-only access and reseller ownership on both request modes', t => {
  const { s, owner, ref, post, rows, changes } = fixture(t, { partner: true });
  const group = ref('/permissions/groups', 'POST', { name: 'Fixture views', permissions: ['view_users'] });
  const profile = ref('/readonly-users', 'POST', { name: 'Fixture viewer', username: 'selection-viewer', disabled: false,
    reseller_ids: [owner.reseller_id], permission_group_ids: [group.id] });
  const password = randomUUID();
  ref('/readonly-users/' + profile.id + '/activate', 'POST', { revision: profile.revision, reseller_id: owner.reseller_id, password });
  const viewer = s.login('selection-viewer', password).actor;
  const before = changes();
  for (const action of actions) {
    const own = preview(action, rows.slice(0, 2)), mixed = preview(action, rows);
    for (const body of [own, commit(own)]) {
      assert.throws(() => post(body, null), { status: 401 });
      assert.throws(() => post(body, { ...viewer, read_only: false }), { status: 403 });
      if (own.confirm_complimentary) assert.throws(() => post(body, owner), { status: 403 });
    }
    assert.throws(() => post(mixed, owner), clientError);
    assert.throws(() => post(commit(mixed), owner), clientError);
  }
  assert.equal(changes(), before);
});

test('a paid daily reset appearing after preview blocks the whole group without charging or granting credit', t => {
  const { db, owner, plan, rows, details, ref, history, post, pay } = fixture(t, { partner: true });
  pay(rows[0]);
  ref('/money/wallet', 'POST', { owner_id: owner.reseller_id, owner_kind: 'reseller', currency: 'USD',
    direction: 'add', amount_cents: 100, confirm_amount_cents: 100, request_id: randomUUID() });
  db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,1000,0)')
    .run(rows[0].id, details(rows[0]).controls.day);
  db.prepare('UPDATE plans SET service_settings_json=? WHERE id=?').run(JSON.stringify({
    schema: 1, base: { level: 0 }, daily_fup: [], billing: { reset_fup_price: 0.25 }
  }), plan.id);
  const body = preview('reset-fup', [rows[2], rows[0]]);
  assert.equal(post(body).completed, 2);
  const path = '/settings/preferences/billing-cycle';
  ref(path, 'PATCH', { revision: ref(path).revision, values: { charge_daily_reset: true } });
  const quote = details(rows[0]).controls.daily_reset_charge;
  assert.equal(quote.amount_cents, 25);
  assert.equal(quote.can_reset, true);
  assert.equal(details(rows[2]).controls.daily_reset_charge, null);
  const before = history();
  assert.throws(() => post(body), clientError);
  assert.throws(() => post(commit(body)), clientError);
  assert.equal(db.prepare('SELECT count(*) AS n FROM reference_manual_daily_credits').get().n, 0);
  assert.deepEqual(history(), before);
});

test('failure after the first write rolls back user changes, receipts and audit records, then permits a safe retry', t => {
  const { db, rows, post, users, history } = fixture(t);
  const request = commit(preview('add-days', rows));
  const snapshot = () => [users(), history(), ...['reference_operations', 'reference_user_control_operations', 'audit']
    .map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n)];
  const before = snapshot();
  // The trigger can only fire after at least one expiry has been written.
  db.exec(`CREATE TEMP TRIGGER interrupt_selection BEFORE UPDATE OF valid_until ON subscribers
    WHEN EXISTS (SELECT 1 FROM subscribers WHERE valid_until IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'fixture second update'); END`);
  assert.throws(() => post(request), /fixture second update/);
  assert.deepEqual(snapshot(), before);
  db.exec('DROP TRIGGER interrupt_selection');
  assert.equal(post(request).completed, 3);
  assert.ok(users().every(row => row.valid_until));
});
