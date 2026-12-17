import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { prepareSelection } from '../public/user-selection.js';

const admin = { role: 'admin', id: randomUUID() };
const reason = 'Service interruption adjustment';
const freshRow = n => ({ id: randomUUID(), username: 'selected' + n, revision: n, status: 'active' });
const details = row => ({ user: { ...row }, revision: row.revision, controls: {
  actions: ['reset-mac', 'reset-fup', 'reset-monthly-quota', 'add-days'], daily_reset_charge: null
} });
const writes = calls => calls.filter(call => call.method === 'POST');

// Use the application's own reference dispatcher. All rows, permissions and
// receipts belong to an in-memory database and every API call is observable.
function fixture(t, withReseller = false) {
  const adminPass=crypto.randomUUID(),partnerPass=crypto.randomUUID();
  const s = createService({ dbPath: ':memory:', encryptionKey: '73'.repeat(32), timezone: 'UTC',
    adminEmail: 'selection@example.test', adminPassword: adminPass });
  t.after(() => s.close());
  const actor = s.login('selection@example.test', adminPass).actor;
  const plan = s.createPlan(actor, { name: 'Selection fixture', price_cents: 1000, currency: 'USD', cycle_days: 30,
    daily_quota_bytes: 1000000, down_kbps: 12000, up_kbps: 4000, fup_down_kbps: 2000, fup_up_kbps: 1000 });
  let reseller;
  if (withReseller) {
    const partner = s.createReseller(actor, { name: 'Partner', email: 'partner@example.test', password: partnerPass });
    reseller = s.login(partner.email, partnerPass).actor;
  }
  const rows = [1, 2, 3].map(index => {
    const user = s.createSubscriber(actor, { name: 'Selected ' + index, username: 'line' + index, plan_id: plan.id,
      reseller_id: index === 3 ? null : reseller?.reseller_id });
    return { id: user.id, username: user.username, status: user.status, revision: 0 };
  });
  const calls = [];
  const transport = operator => async (path, { method = 'GET', body } = {}) => {
    calls.push({ path, method, body: structuredClone(body) });
    return s.referenceRequest({ actor: operator, path, method, query: {}, body: body || {} }).data;
  };
  const request = transport(actor);
  const read = () => rows.map(row => s.db.prepare('SELECT status,valid_until FROM subscribers WHERE id=?').get(row.id));
  const prepare = (action, extra = {}) => prepareSelection({ actor, rows, request, action, ...extra });
  return { s, actor, reseller, rows, calls, request, transport, read, prepare };
}

test('invalid selections, unsupported operations and invalid grants cannot submit changes', async () => {
  const a = freshRow(1), calls = [];
  const request = async (path, { method = 'GET' } = {}) => {
    calls.push({ path, method }); return details(a);
  };
  for (const overrides of [
    { rows: [] }, { rows: [a, { ...a }] }, { rows: Array.from({ length: 101 }, (_, i) => freshRow(i)) },
    { rows: [{ username: a.username }] }, { rows: [{ id: a.id }] }, { action: 'unknown' },
    { action: 'add-days', reason, days: 0 }, { action: 'add-days', reason, days: 1.5 },
    { action: 'add-days', reason, days: 367 }, { action: 'reset-monthly-quota', reason: ' ' }
  ]) {
    await assert.rejects(async () => prepareSelection({ actor: admin, rows: [a], request, action: 'disconnect', ...overrides }));
  }
  assert.deepEqual(writes(calls), []);
});

test('read-only operators cannot change accounts and reseller roles cannot make complimentary grants', async () => {
  const user = freshRow(1), calls = [];
  const request = async path => { calls.push(path); return details(user); };
  for (const role of ['admin', 'reseller']) {
    for (const action of ['disconnect', 'activate', 'suspend', 'reset-mac', 'reset-fup', 'reset-monthly-quota', 'add-days']) {
      await assert.rejects(async () => prepareSelection({ actor: { role, read_only: true }, rows: [user], request, action, reason, days: 1 }));
    }
  }
  for (const action of ['add-days', 'reset-monthly-quota', 'reset-fup']) {
    await assert.rejects(async () => prepareSelection({ actor: { role: 'reseller' }, rows: [user], request, action, reason, days: 1 }));
  }
  assert.deepEqual(calls, []);
});

test('stale usernames, status and revisions on a later selection prevent any submission, including the first row', async t => {
  const { rows, calls, prepare } = fixture(t);
  for (const mismatch of [{ username: 'renamed' }, { revision: 99 }, { status: 'suspended' }]) {
    await assert.rejects(prepare('disconnect', { rows: [rows[0], { ...rows[1], ...mismatch }] }));
  }
  assert.deepEqual(writes(calls), []);
  assert.ok(calls.some(call => call.path === '/users/' + rows[1].id));
});

test('a fresh status preview and confirmation affect only selected users, in one atomic batch exactly once', async t => {
  const { rows, read, calls, prepare } = fixture(t);
  const picked = [rows[0], rows[2]].map(row => ({ ...row, note: 'unrelated field', plan_id: 'not part of status' }));
  delete picked[1].revision;
  const preview = await prepare('suspend', { rows: picked });
  assert.deepEqual(read().map(row => row.status), ['active', 'active', 'active']);
  assert.deepEqual(calls.filter(c => c.method === 'GET').map(c => c.path).sort(), picked.map(row => '/users/' + row.id).sort());
  const dryRun = writes(calls);
  assert.equal(dryRun.length, 1);
  assert.equal(dryRun[0].path, '/users/bulk');
  assert.equal(dryRun[0].body.mode, 'update');
  assert.equal(dryRun[0].body.dry_run, true);
  assert.equal(dryRun[0].body.request_id, undefined);
  assert.deepEqual(dryRun[0].body.rows, picked.map(row => ({ id: row.id, revision: 0, status: 'suspended' })));
  const [result] = await Promise.all([preview.execute(), preview.execute()]);
  assert.equal(result.completed, 2); assert.deepEqual(result.failures, []);
  await preview.execute();
  assert.equal(writes(calls).length, 2);
  const committed = writes(calls)[1];
  assert.equal(committed.path, '/users/bulk');
  const { request_id, ...body } = committed.body;
  assert.ok(request_id);
  assert.deepEqual(body, { ...dryRun[0].body, dry_run: false });
  assert.deepEqual(read().map(row => row.status), ['suspended', 'active', 'suspended']);
  const after = picked.map(row => ({ id: row.id, username: row.username }));
  const activation = await prepare('activate', { rows: after });
  assert.equal((await activation.execute()).completed, 2);
  assert.deepEqual(read().map(row => row.status), ['active', 'active', 'active']);
});

test('the reseller transport enforces account ownership before a mixed selection can change anything', async t => {
  const { rows, calls, reseller, transport, prepare } = fixture(t, true);
  const scoped = { actor: reseller, request: transport(reseller) };
  await assert.rejects(prepare('disconnect', { ...scoped, rows: [rows[0], rows[2]] }));
  assert.equal(writes(calls).length, 0);
  const own = await prepare('disconnect', { ...scoped, rows: [rows[0]] });
  assert.equal((await own.execute()).completed, 1);
  const [post] = writes(calls);
  assert.equal(post.path, '/users/' + rows[0].id + '/disconnect');
  assert.equal(post.body.revision, 0);
  assert.deepEqual(Object.keys(post.body).sort(), ['request_id', 'revision']);
});

test('a paid FUP reset blocks the entire selection and points to the individual subscriber', async () => {
  const rows = [freshRow(1), freshRow(2)], calls = [];
  const request = async (path, { method = 'GET' } = {}) => {
    calls.push({ path, method });
    const row = rows.find(r => path === '/users/' + r.id);
    const result = details(row);
    if (row === rows[1]) result.controls.daily_reset_charge = { amount_cents: 75, currency: 'USD', can_reset: true };
    return result;
  };
  await assert.rejects(prepareSelection({ actor: admin, request, rows, action: 'reset-fup', reason }), /individual|separate|one at a time|user page/i);
  assert.deepEqual(writes(calls), []);
});

test('individual complimentary days report partial failure, retain successes and never resubmit a completed operation', async t => {
  const { rows, calls, request, prepare, read } = fixture(t);
  const failed = '/users/' + rows[1].id + '/actions/add-days';
  const attempts = [];
  const submit = async (path, options) => {
    if (options?.method === 'POST') attempts.push(path);
    if (path === failed) throw new Error('Fixture account changed');
    return request(path, options);
  };
  const preview = await prepare('add-days', { days: 2, reason, request: submit });
  assert.deepEqual(attempts, []);
  const result = await preview.execute();
  assert.equal(result.completed, 2); assert.equal(result.failures.length, 1);
  assert.equal(result.unprocessed, 0);
  assert.deepEqual(result.failures[0], { id: rows[1].id, username: rows[1].username, message: 'Fixture account changed' });
  await preview.execute();
  assert.deepEqual(attempts.sort(), rows.map(r => '/users/' + r.id + '/actions/add-days').sort());
  assert.deepEqual(read().map(row => Boolean(row.valid_until)), [true, false, true]);
  const successful = writes(calls);
  assert.equal(new Set(successful.map(c => c.body.request_id)).size, 2);
  for (const { body } of successful) {
    assert.deepEqual(body, { request_id: body.request_id, days: 2, reason, confirm_complimentary: true });
  }
});

test('MAC and free quota resets use only the action-specific fields on the selected subscriber', async t => {
  const { rows, calls, prepare } = fixture(t);
  for (const action of ['reset-mac', 'reset-fup', 'reset-monthly-quota']) {
    const prior = writes(calls).length;
    const preview = await prepare(action, { rows: [rows[1]], reason });
    assert.equal(writes(calls).length, prior);
    assert.equal((await preview.execute()).completed, 1);
    const [post] = writes(calls).slice(prior);
    assert.equal(post.path, '/users/' + rows[1].id + '/actions/' + action);
    assert.ok(post.body.request_id);
    assert.deepEqual(post.body, { request_id: post.body.request_id, ...(action === 'reset-mac' ? {} : { reason, confirm_complimentary: true }) });
  }
});

test('a revision conflict after review rolls back every status change and a retry cannot replay the batch', async t => {
  const { rows, calls, request, prepare, read } = fixture(t);
  const preview = await prepare('suspend');
  await request('/users/' + rows[2].id, { method: 'PATCH', body: { revision: 0, note: 'Updated in another tab' } });
  await assert.rejects(preview.execute(), { status: 409 });
  await assert.rejects(preview.execute(), { status: 409 });
  assert.deepEqual(read().map(row => row.status), ['active', 'active', 'active']);
  assert.equal(writes(calls).filter(call => call.path === '/users/bulk' && !call.body.dry_run).length, 1);
});

test('status operations omit unchanged users and a fully unchanged selection sends no POST at all', async t => {
  const { rows, calls, prepare, request } = fixture(t);
  const noChanges = await prepare('activate');
  assert.deepEqual(await noChanges.execute(), { completed: 0, unchanged: 3, failures: [] });
  assert.deepEqual(writes(calls), []);
  await request('/users/' + rows[0].id, { method: 'PATCH', body: { revision: 0, status: 'suspended' } });
  const confirm = await prepare('activate', { rows: rows.map(({ id, username }) => ({ id, username })) });
  assert.deepEqual(await confirm.execute(), { completed: 1, unchanged: 2, failures: [] });
  for (const { body } of writes(calls)) {
    assert.deepEqual(body.rows, [{ id: rows[0].id, status: 'active', revision: 1 }]);
  }
});

test('lost access or uncertain delivery stops the remaining requests and reports unprocessed selections', async () => {
  const rows = [freshRow(1), freshRow(2), freshRow(3)];
  for (const cause of [{ status: 401 }, { status: 403 }, { pendingIntent: true }]) {
    const sent = [];
    const request = async (path, options) => {
      if (!options?.method) return details(rows.find(r => path === '/users/' + r.id));
      sent.push(path);
      if (sent.length === 2) throw Object.assign(new Error('Operation unavailable'), cause);
      return { queued_sessions: 2 };
    };
    const review = await prepareSelection({ actor: admin, request, rows, action: 'disconnect' });
    const result = await review.execute();
    assert.equal(result.completed, 1); assert.equal(result.queued, 2);
    assert.equal(result.failures[0].id, rows[1].id); assert.equal(result.unprocessed, 1);
    assert.deepEqual(sent, rows.slice(0, 2).map(row => '/users/' + row.id + '/disconnect'));
  }
});

test('read-only status granted between review and confirmation prevents execution', async () => {
  const actor = { ...admin }, row = freshRow(1), calls = [];
  const request = async path => { calls.push(path); return details(row); };
  const review = await prepareSelection({ actor, request, rows: [row], action: 'disconnect' });
  actor.read_only = true;
  await assert.rejects(review.execute());
  assert.deepEqual(calls, ['/users/' + row.id]);
});
