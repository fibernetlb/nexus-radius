import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, basename, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import dgram from 'node:dgram';
import { createService } from '../src/service.mjs';

const key = '6d'.repeat(32), adminPassword = 'BulkServicePassword!123';
const catalogue = () => JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json', import.meta.url), 'utf8'));
const manualData = name => ({ name, price_cents: 2500, currency: 'USD', cycle_days: 30, daily_quota_bytes: 1000, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000 });
function fixture(t) {
  const s = createService({ encryptionKey: key, adminEmail: 'bulk-admin', adminPassword, timezone: 'UTC' }); t.after(() => s.close());
  const actor = s.login('bulk-admin', adminPassword).actor, imported = s.importCatalogue(actor, catalogue()).plans;
  const manual = s.createPlan(actor, manualData('Manual bulk service'));
  s.createNas(actor, { name: 'Bulk test NAS', ip: '192.0.2.40', exporter_ip: '192.0.2.40', secret: 'BulkRadiusSecret', rate_profile: 'dashboard-split' });
  const subscriber = s.createSubscriber(actor, { name: 'Bulk subscriber', username: 'bulk-subscriber', password: 'BulkSubscriberPassword', plan_id: imported[0].id });
  const invoice = s.listInvoices(actor)[0]; s.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference: 'BULK-INITIAL-PAYMENT' });
  s.accounting({ 'NAS-IP-Address': '192.0.2.40', 'User-Name': subscriber.username, 'Acct-Session-Id': 'bulk-active', 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.40.2' });
  for (const action of s.pendingActions()) s.completeAction(action.id, true, 'Initial ACK');
  return { s, actor, imported, manual, subscriber };
}
const tableSnapshot = s => Object.fromEntries(['plans','audit','sessions','coa_actions','invoices','plan_policies','catalogue_imports'].map(table => [table, s.db.prepare(`SELECT * FROM ${table} ORDER BY ${table === 'plan_policies' ? 'plan_id' : table === 'catalogue_imports' ? 'source_host' : 'id'}`).all().map(row => ({ ...row }))]));
const networkEdit = plan => { const settings = structuredClone(plan.service_settings); settings.base.framed_pool = 'Bulk saved pool'; return { id: plan.id, edit_revision: plan.edit_revision, name: 'Bulk renamed service', service_settings: settings }; };

test('bulk saves mixed manual and grouped services in one transaction and reconciles once only after both commits', t => {
  const { s, actor, imported, manual, subscriber } = fixture(t), first = imported[0];
  const invoicesBefore = s.listInvoices(actor), sourceBefore = structuredClone(first.service_settings.source_snapshot), reconcile = s.reconcile;
  let calls = 0;
  t.mock.method(s, 'reconcile', () => {
    calls++; assert.equal(s.db.isTransaction, false, 'No policy reconciliation is allowed before commit');
    assert.equal(s.db.prepare('SELECT price_cents FROM plans WHERE id=?').get(manual.id).price_cents, 3100);
    assert.equal(s.db.prepare('SELECT name FROM plans WHERE id=?').get(first.id).name, 'Bulk renamed service');
    return reconcile();
  });
  const saved = s.bulkUpdatePlans(actor, { updates: [{ id: manual.id, expected_revision: manual.edit_revision, price_cents: 3100 }, networkEdit(first)] });
  assert.deepEqual(saved.map(row => row.id), [manual.id, first.id]); assert.equal(calls, 1);
  assert.equal(saved[0].edit_revision, manual.edit_revision + 1); assert.equal(saved[1].edit_revision, first.edit_revision + 1); assert.equal(saved[1].local_override, true);
  assert.deepEqual(saved[1].service_settings.source_snapshot, sourceBefore); assert.equal(saved[1].source_hash, first.source_hash);
  assert.deepEqual(s.listInvoices(actor), invoicesBefore, 'Bulk plan changes do not rewrite issued invoices');
  assert.equal(s.db.prepare('SELECT force_disconnect FROM sessions WHERE subscriber_id=?').get(subscriber.id).force_disconnect, 1);
});

test('an invalid second service leaves every plan, audit record, session flag, policy and invoice unchanged', t => {
  const { s, actor, imported } = fixture(t), before = tableSnapshot(s), invalid = structuredClone(imported[1].service_settings);
  invalid.base.dns_primary = 'not-an-address'; let reconciled = false; t.mock.method(s, 'reconcile', () => { reconciled = true; });
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [networkEdit(imported[0]), { id: imported[1].id, edit_revision: imported[1].edit_revision, service_settings: invalid }] }), error => error.status === 400 && error.plan_id === imported[1].id && error.field === 'service_settings');
  assert.deepEqual(tableSnapshot(s), before); assert.equal(reconciled, false);
});

test('a stale second revision rejects the whole batch before the first valid service can be written', t => {
  const { s, actor, imported } = fixture(t);
  const second = s.updatePlan(actor, imported[1].id, { edit_revision: imported[1].edit_revision, name: 'Already saved by another operator' }), before = tableSnapshot(s);
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [networkEdit(imported[0]), { id: second.id, edit_revision: second.edit_revision - 1, price_cents: second.price_cents + 100 }] }), error => error.status === 409 && error.plan_id === second.id && error.field === 'edit_revision');
  assert.deepEqual(tableSnapshot(s), before);
});

test('a write failure on the second prepared service rolls back actual earlier plan, audit and reconnect writes', t => {
  const { s, actor, imported, manual } = fixture(t), before = tableSnapshot(s);
  s.db.exec(`CREATE TEMP TRIGGER bulk_test_failure BEFORE UPDATE ON plans WHEN OLD.id='${manual.id}' BEGIN SELECT RAISE(ABORT,'forced second bulk write failure'); END;`);
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [networkEdit(imported[0]), { id: manual.id, edit_revision: manual.edit_revision, price_cents: 3300 }] }), /forced second bulk write failure/);
  assert.deepEqual(tableSnapshot(s), before, 'The first apply really ran, and all of its writes must be rolled back');
});

test('a post-commit policy failure reports an uncertain 5xx result without undoing either saved plan or exposing the underlying error', t => {
  const { s, actor, imported, manual } = fixture(t), sensitive = 'private NAS policy detail';
  t.mock.method(s, 'reconcile', () => { assert.equal(s.db.isTransaction, false); throw Object.assign(new Error(sensitive), { status: 403 }); });
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [{ id: imported[0].id, edit_revision: imported[0].edit_revision, price_cents: 2200 }, { id: manual.id, edit_revision: manual.edit_revision, name: 'Committed manual service' }] }), error => {
    assert.equal(error.status, 500); assert.equal(error.committed, true); assert.match(error.message, /Check saved revisions/); assert.ok(!String(error.stack).includes(sensitive)); return true;
  });
  const savedImported = s.db.prepare('SELECT price_cents,edit_revision FROM plans WHERE id=?').get(imported[0].id), savedManual = s.db.prepare('SELECT name,edit_revision FROM plans WHERE id=?').get(manual.id);
  assert.equal(savedImported.price_cents, 2200); assert.equal(savedImported.edit_revision, imported[0].edit_revision + 1);
  assert.equal(savedManual.name, 'Committed manual service'); assert.equal(savedManual.edit_revision, manual.edit_revision + 1);
});

test('every manual or grouped bulk entry requires a valid revision and ambiguous batches are rejected without writes', t => {
  const { s, actor, imported, manual } = fixture(t), before = tableSnapshot(s);
  for (const row of [manual, imported[0]]) assert.throws(() => s.bulkUpdatePlans(actor, { updates: [{ id: row.id, name: 'No revision' }] }), error => error.status === 428 && error.plan_id === row.id && error.field === 'edit_revision');
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [{ id: manual.id, edit_revision: 0, expected_revision: 1 }] }), { status: 400 });
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [{ id: manual.id, edit_revision: '0' }] }), { status: 400 });
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [] }), { status: 400, field: 'updates' });
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: Array(101).fill({ id: manual.id, edit_revision: 0 }) }), { status: 400 });
  assert.throws(() => s.bulkUpdatePlans(actor, { updates: [{ id: manual.id, edit_revision: 0 }, { id: manual.id, edit_revision: 0 }] }), { status: 400, plan_id: manual.id, field: 'id' });
  const reseller = s.createReseller(actor, { name: 'Bulk reseller', email: 'bulk-reseller@example.test', password: 'ResellerPassword!123' }), scoped = s.login(reseller.email, 'ResellerPassword!123').actor;
  const afterResellerCreated = tableSnapshot(s);
  assert.throws(() => s.bulkUpdatePlans(scoped, { updates: [{ id: manual.id, edit_revision: 0, name: 'Denied' }] }), { status: 403 });
  assert.deepEqual(tableSnapshot(s), afterResellerCreated);
  assert.deepEqual(afterResellerCreated.plans, before.plans);
});

async function freePort(kind) {
  const socket = kind === 'udp' ? dgram.createSocket('udp4') : net.createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); kind === 'udp' ? socket.bind(0, '127.0.0.1', resolve) : socket.listen(0, '127.0.0.1', resolve); });
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port;
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
test('HTTP bulk save is admin and CSRF protected, atomic, structured, and the only route accepting up to 2 MiB', { timeout: 30000 }, async t => {
  const temporary = mkdtempSync(join(tmpdir(), 'nexus-plan-bulk-')), database = join(temporary, 'test.sqlite'), encryption = randomBytes(32).toString('hex');
  const seeded = createService({ dbPath: database, encryptionKey: encryption, timezone: 'UTC', adminEmail: 'bulk-http-admin', adminPassword });
  const actor = seeded.login('bulk-http-admin', adminPassword).actor, first = seeded.createPlan(actor, manualData('HTTP first')), second = seeded.createPlan(actor, manualData('HTTP second'));
  seeded.createReseller(actor, { name: 'HTTP bulk reseller', email: 'bulk-http-reseller@example.test', password: 'ResellerPassword!123' }); seeded.close();
  const port = await freePort('tcp'), internal = await freePort('tcp'), flow = await freePort('udp'), base = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: fileURLToPath(new URL('..', import.meta.url)), windowsHide: true, stdio: ['ignore','pipe','pipe'], env: { ...process.env, BIND_ADDRESS: '127.0.0.1', PORT: String(port), INTERNAL_BIND_ADDRESS: '127.0.0.1', INTERNAL_PORT: String(internal), NETFLOW_BIND_ADDRESS: '127.0.0.1', NETFLOW_PORT: String(flow), DATABASE_PATH: database, ENCRYPTION_KEY: encryption, RADIUS_API_TOKEN: randomBytes(32).toString('hex'), ADMIN_USERNAME: '', ADMIN_EMAIL: 'bulk-http-admin', ADMIN_PASSWORD: adminPassword, TIMEZONE: 'UTC', DEMO: '0', TLS_CERT_PATH: '', TLS_KEY_PATH: '', PUBLIC_ORIGIN: '' } });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { logs = (logs + data.toString()).slice(-8000); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await Promise.race([exited, pause(3000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    const checked = resolve(temporary); if (checked.startsWith(resolve(tmpdir()) + sep) && basename(checked).startsWith('nexus-plan-bulk-')) rmSync(checked, { recursive: true, force: true, maxRetries: 3 });
  });
  let ready = false; for (let i = 0; i < 100 && child.exitCode === null; i++) { try { if ((await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(200) })).ok) { ready = true; break; } } catch {} await pause(50); }
  assert.ok(ready, logs);
  async function request(path, { method = 'GET', body, raw, cookie, headers = {} } = {}) {
    const response = await fetch(`${base}${path}`, { method, signal: AbortSignal.timeout(5000), headers: { ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(!['GET','HEAD'].includes(method) ? { 'X-Requested-With': 'accel-radius', Origin: base } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const admin = await request('/api/auth/login', { method: 'POST', body: { email: 'bulk-http-admin', password: adminPassword } }), reseller = await request('/api/auth/login', { method: 'POST', body: { email: 'bulk-http-reseller@example.test', password: 'ResellerPassword!123' } });
  const bulkPath = '/api/plans/bulk', valid = { updates: [{ id: first.id, edit_revision: 0, name: 'HTTP first saved' }, { id: second.id, edit_revision: 0, price_cents: 3200 }] };
  assert.equal((await request(bulkPath, { method: 'POST', body: valid })).status, 401);
  assert.equal((await request(bulkPath, { method: 'POST', body: valid, cookie: reseller.cookie })).status, 403);
  assert.equal((await request(bulkPath, { method: 'POST', body: valid, cookie: admin.cookie, headers: { 'X-Requested-With': '' } })).status, 403);
  assert.equal((await request(bulkPath, { method: 'POST', body: valid, cookie: admin.cookie, headers: { Origin: 'https://untrusted.example' } })).status, 403);
  const large = ' '.repeat(300000) + JSON.stringify(valid); assert.ok(Buffer.byteLength(large) > 262144);
  const saved = await request(bulkPath, { method: 'POST', raw: large, cookie: admin.cookie }); assert.equal(saved.status, 200); assert.deepEqual(saved.data.data.map(row => row.id), [first.id, second.id]); assert.equal(saved.data.data[0].edit_revision, 1); assert.equal(saved.data.data[1].price_cents, 3200);
  const stale = await request(bulkPath, { method: 'POST', body: { updates: [{ id: first.id, edit_revision: 1, name: 'Must roll back' }, { id: second.id, edit_revision: 0, name: 'Stale second' }] }, cookie: admin.cookie });
  assert.equal(stale.status, 409); assert.equal(stale.data.plan_id, second.id); assert.equal(stale.data.field, 'edit_revision'); assert.equal(typeof stale.data.error, 'string');
  const missing = await request(bulkPath, { method: 'POST', body: { updates: [{ id: first.id, name: 'No revision' }] }, cookie: admin.cookie }); assert.equal(missing.status, 428); assert.equal(missing.data.plan_id, first.id);
  assert.equal((await request(bulkPath, { method: 'POST', body: { updates: [] }, cookie: admin.cookie })).status, 400);
  assert.equal((await request(bulkPath, { method: 'POST', body: { updates: [{ id: first.id, edit_revision: 1 }, { id: first.id, edit_revision: 1 }] }, cookie: admin.cookie })).status, 400);
  assert.equal((await request(bulkPath, { method: 'POST', raw: ' '.repeat(2097152) + JSON.stringify(valid), cookie: admin.cookie })).status, 413);
  assert.equal((await request(`/api/plans/${first.id}`, { method: 'PATCH', raw: ' '.repeat(300000) + JSON.stringify({ edit_revision: 1, name: 'Too large ordinary patch' }), cookie: admin.cookie })).status, 413);
  assert.equal((await request('/api/plans', { method: 'POST', raw: ' '.repeat(300000) + JSON.stringify(manualData('Too large ordinary create')), cookie: admin.cookie })).status, 413);
  const finalRows = (await request('/api/plans', { cookie: admin.cookie })).data.data;
  assert.equal(finalRows.find(row => row.id === first.id).name, 'HTTP first saved'); assert.equal(finalRows.find(row => row.id === first.id).edit_revision, 1); assert.equal(finalRows.find(row => row.id === second.id).edit_revision, 1);
});
