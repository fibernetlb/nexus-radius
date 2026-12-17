import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import dgram from 'node:dgram';
import { mkdtempSync, rmSync, mkdirSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freeTcpPort() {
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
async function freeUdpPort() {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(0, '127.0.0.1', resolve); });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('HTTP session, authorization and prepaid billing integration', { timeout: 30000 }, async t => {
  const temporary = mkdtempSync(join(tmpdir(), 'nexus-http-'));
  // Use distinct packaged metadata so a hardcoded workspace version fails this
  // real HTTP test without ever changing the developer's package.json.
  const release = join(temporary,'release');mkdirSync(release);
  cpSync(join(root,'src'),join(release,'src'),{recursive:true});
  cpSync(join(root,'public'),join(release,'public'),{recursive:true});
  const metadata=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));metadata.version='9.8.7';
  writeFileSync(join(release,'package.json'),JSON.stringify(metadata)+'\n');
  const port = await freeTcpPort(), internalPort = await freeTcpPort(), flowPort = await freeUdpPort();
  const base = `http://127.0.0.1:${port}`;
  const internal = `http://127.0.0.1:${internalPort}`;
  const radiusToken = randomBytes(32).toString('hex');
  let logs = '';
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: release, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BIND_ADDRESS: '127.0.0.1', PORT: String(port), INTERNAL_BIND_ADDRESS: '127.0.0.1', INTERNAL_PORT: String(internalPort), NETFLOW_BIND_ADDRESS: '127.0.0.1', NETFLOW_PORT: String(flowPort), DATABASE_PATH: join(temporary, 'test.sqlite'), ENCRYPTION_KEY: randomBytes(32).toString('hex'), RADIUS_API_TOKEN: radiusToken, ADMIN_USERNAME: '', ADMIN_EMAIL: 'admin@example.test', ADMIN_PASSWORD: 'HTTPAdminPassword!123', TIMEZONE: 'UTC', DEMO: '0', TLS_CERT_PATH: '', TLS_KEY_PATH: '', PUBLIC_ORIGIN: '' }
  });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk.toString()).slice(-12000); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([exited, pause(3000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    // Only remove the exact directory created by mkdtemp inside the OS temp root.
    const checked = resolve(temporary), expected = resolve(tmpdir()) + sep;
    if (checked.startsWith(expected) && basename(checked).startsWith('nexus-http-')) rmSync(checked, { recursive: true, force: true, maxRetries: 3 });
  });
  let ready = false;
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    try { const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(200) }); if (r.ok) { ready = true; break; } } catch {}
    await pause(50);
  }
  assert.ok(ready, `Server did not become ready: ${logs}`);
  async function api(path, { method = 'GET', body, cookie, headers = {} } = {}) {
    const response = await fetch(`${base}${path}`, {
      method, redirect: 'manual', signal: AbortSignal.timeout(5000),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(!['GET', 'HEAD'].includes(method) ? { 'X-Requested-With': 'accel-radius', Origin: base } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let payload;
    const text = await response.text();
    try { payload = JSON.parse(text); } catch { payload = text; }
    return { response, status: response.status, payload };
  }
  async function login(email, password) {
    const result = await api('/api/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    return { ...result, cookie: result.response.headers.get('set-cookie').split(';')[0] };
  }
  let adminCookie, firstReseller, secondReseller, firstCookie, secondCookie, plan, subscriber, paidInvoice;

  await t.test('requires authentication and CSRF headers and sets protected session cookie', async () => {
    const health=await api('/healthz');assert.equal(health.status,200);assert.equal(health.payload.version,metadata.version);
    assert.equal((await api('/api/overview')).status, 401);
    assert.equal((await api('/api/settings')).status, 401);
    assert.equal((await api('/api/billing-settings')).status, 401);
    assert.equal((await api('/api/auth/login', { method: 'POST', body: { email: 'admin@example.test', password: 'HTTPAdminPassword!123' }, headers: { 'X-Requested-With': '' } })).status, 403);
    assert.equal((await api('/api/auth/login', { method: 'POST', body: { email: 'admin@example.test', password: 'HTTPAdminPassword!123' }, headers: { Origin: 'https://untrusted.example' } })).status, 403);
    assert.equal((await api('/api/auth/login', { method: 'POST', body: { email: 'admin@example.test', password: 'incorrect' } })).status, 401);
    const signed = await login('admin@example.test', 'HTTPAdminPassword!123'); adminCookie = signed.cookie;
    const cookie = signed.response.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/); assert.match(cookie, /Max-Age=43200/);
    assert.equal(signed.payload.data.role, 'admin'); assert.equal(signed.payload.token, undefined);
    assert.equal((await api('/api/auth/me', { cookie: adminCookie })).payload.data.role, 'admin');
    const security=await api('/api/security/summary',{cookie:adminCookie});
    assert.equal(security.status,200);
    assert.equal(security.payload.data.database.trusted_schema,false);
    assert.equal(security.payload.data.backups.interval_hours,24);
    assert.equal((await api('/api/security/proradius/preview',{cookie:adminCookie,method:'POST',body:{}})).status,415);
    assert.equal((await api('/api/security/proradius/apply',{cookie:adminCookie,method:'POST',body:{},headers:{'X-Requested-With':''}})).status,403);
    assert.equal((await api('/api/security/acknowledge',{method:'POST',cookie:adminCookie,body:{through:1},headers:{'X-Requested-With':''}})).status,403);
    assert.equal((await api('/api/settings', { cookie:adminCookie })).payload.data.version,metadata.version);
    assert.equal((await api('/api/overview', { cookie: adminCookie })).payload.data.metrics.subscribers, 0, 'Production must not seed simulated subscribers');
  });

  await t.test('keeps internal policy endpoints off the public listener and blocks static traversal', async () => {
    assert.equal((await api('/internal/radius/authorize', { method: 'POST', body: {} })).status, 404);
    const unauthorized = await fetch(`${internal}/internal/radius/authorize`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(unauthorized.status, 401);
    const authorized = await fetch(`${internal}/internal/radius/authorize`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${radiusToken}` }, body: JSON.stringify({ 'NAS-IP-Address': '192.0.2.254', 'User-Name': 'unknown' }) });
    assert.equal(authorized.status, 403);
    assert.equal((await api('/src/service.mjs')).status, 404);
    assert.equal((await api('/..%2f..%2fCONTRACT.md')).status, 404);
    assert.equal((await api('/..%5csrc%5cservice.mjs')).status, 400);
    assert.equal((await api('/missing-page')).status, 404);
  });

  await t.test('rejects malformed JSON and unsupported request media types without a server error', async () => {
    assert.equal((await api('/api/plans', { method: 'POST', cookie: adminCookie, body: {}, headers: { 'Content-Type': 'text/plain' } })).status, 415);
    for (const body of ['{', '[]', 'null']) {
      const response = await fetch(`${base}/api/plans`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'accel-radius', Origin: base, Cookie: adminCookie }, body });
      assert.equal(response.status, 400);
      const payload = await response.json(); assert.match(payload.error, /JSON object/);
    }
  });

  await t.test('rejects malformed URL escapes with a client error', async () => {
    assert.equal((await api('/bad%ff')).status, 400);
    assert.equal((await api('/api/subscribers/%ff', { method: 'PATCH', cookie: adminCookie, body: {} })).status, 400);
  });

  await t.test('rejects an oversized JSON body cleanly', async () => {
    const response = await fetch(`${base}/api/plans`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'accel-radius', Origin: base, Cookie: adminCookie }, body: JSON.stringify({ padding: 'x'.repeat(262144) }) });
    assert.equal(response.status, 413);
    assert.match((await response.json()).error, /256 KiB/);
  });

  await t.test('creates actual records and applies a prepaid payment exactly once', async () => {
    const created = await api('/api/plans', { method: 'POST', cookie: adminCookie, body: { name: 'HTTP fiber', price_cents: 2595, currency: 'USD', cycle_days: 30, daily_quota_bytes: 20 * 1073741824, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000 } });
    assert.equal(created.status, 201); plan = created.payload.data;
    for (const name of ['first', 'second']) {
      const result = await api('/api/resellers', { method: 'POST', cookie: adminCookie, body: { name: `HTTP ${name}`, email: `${name}@example.test`, password: 'HTTPResellerPassword!123' } });
      assert.equal(result.status, 201);
      if (name === 'first') firstReseller = result.payload.data; else secondReseller = result.payload.data;
    }
    const createdSub = await api('/api/subscribers', { method: 'POST', cookie: adminCookie, body: { name: 'HTTP subscriber', username: 'http.subscriber', password: 'HTTPPPPPassword!123', plan_id: plan.id, reseller_id: firstReseller.id } });
    assert.equal(createdSub.status, 201); subscriber = createdSub.payload.data;
    assert.equal(subscriber.valid_until, null);
    const invoices = await api('/api/invoices', { cookie: adminCookie }); paidInvoice = invoices.payload.data[0];
    assert.equal(paidInvoice.amount_cents, 2595);
    const underpaid = await api(`/api/invoices/${paidInvoice.id}/payments`, { method: 'POST', cookie: adminCookie, body: { amount_cents: 1, reference: 'http-payment-underpaid' } });
    assert.equal(underpaid.status, 400);
    const payment = { amount_cents: paidInvoice.amount_cents, reference: 'http-payment-once' };
    assert.equal((await api(`/api/invoices/${paidInvoice.id}/payments`, { method: 'POST', cookie: adminCookie, body: payment })).status, 200);
    const before = (await api('/api/subscribers', { cookie: adminCookie })).payload.data.find(s => s.id === subscriber.id).valid_until;
    assert.ok(Date.parse(before) > Date.now());
    assert.equal((await api(`/api/invoices/${paidInvoice.id}/payments`, { method: 'POST', cookie: adminCookie, body: payment })).status, 200);
    const after = (await api('/api/subscribers', { cookie: adminCookie })).payload.data.find(s => s.id === subscriber.id).valid_until;
    assert.equal(after, before, 'A retried payment cannot extend the subscription twice');
  });

  await t.test('enforces reseller isolation on read, mutation and payment API routes', async () => {
    firstCookie = (await login(firstReseller.email, 'HTTPResellerPassword!123')).cookie;
    secondCookie = (await login(secondReseller.email, 'HTTPResellerPassword!123')).cookie;
    assert.equal((await api('/api/subscribers', { cookie: firstCookie })).payload.data.length, 1);
    assert.equal((await api('/api/subscribers', { cookie: secondCookie })).payload.data.length, 0);
    for(const path of ['/api/security/summary','/api/security/host']){
      assert.equal((await api(path,{cookie:firstCookie})).status,403);
    }
    assert.equal((await api('/api/security/proradius/preview',{cookie:firstCookie,method:'POST',body:{}})).status,403);
    assert.equal((await api('/api/security/proradius/apply',{cookie:firstCookie,method:'POST',body:{}})).status,403);
    assert.equal((await api('/api/invoices', { cookie: secondCookie })).payload.data.length, 0);
    assert.equal((await api(`/api/subscribers/${subscriber.id}`, { method: 'PATCH', cookie: secondCookie, body: { status: 'suspended' } })).status, 404);
    assert.equal((await api(`/api/invoices/${paidInvoice.id}/payments`, { method: 'POST', cookie: secondCookie, body: { amount_cents: 2595, reference: 'http-unauthorized-payment' } })).status, 404);
    assert.equal((await api('/api/plans', { method: 'POST', cookie: firstCookie, body: {} })).status, 403);
    assert.equal((await api('/api/nas', { cookie: firstCookie })).status, 403);
    assert.equal((await api('/api/resellers', { cookie: firstCookie })).status, 403);
    const injected = await api('/api/subscribers', { method: 'POST', cookie: firstCookie, body: { name: 'Scoped subscriber', username: 'scoped.subscriber', password: 'HTTPPPPPassword!123', plan_id: plan.id, reseller_id: secondReseller.id } });
    assert.equal(injected.status, 201); assert.equal(injected.payload.data.reseller_id, firstReseller.id);
    assert.equal((await api('/api/subscribers', { cookie: secondCookie })).payload.data.length, 0);
  });

  await t.test('global settings API enforces CSRF, administrator role and revisions while preserving issued invoice currency', async () => {
    const loaded = await api('/api/billing-settings', { cookie:adminCookie });
    assert.equal(loaded.status,200);assert.equal(loaded.payload.data.currency,'USD');assert.equal(loaded.payload.data.quota_bytes_per_mb,1000000);assert.equal(loaded.payload.data.daily_reset_timezone,'UTC');
    const body={currency:'EUR',quota_bytes_per_mb:1048576,daily_reset_timezone:'Asia/Beirut',revision:loaded.payload.data.revision};
    assert.equal((await api('/api/billing-settings',{method:'PATCH',cookie:adminCookie,body,headers:{'X-Requested-With':''}})).status,403);
    assert.equal((await api('/api/billing-settings',{method:'PATCH',cookie:firstCookie,body})).status,403);
    assert.equal((await api('/api/billing-settings',{cookie:firstCookie})).status,200);
    assert.equal((await api('/api/billing-settings',{method:'PATCH',cookie:adminCookie,body:{currency:'EUR',quota_bytes_per_mb:1048576}})).status,428);
    assert.equal((await api('/api/billing-settings',{method:'PATCH',cookie:adminCookie,body:{...body,daily_reset_timezone:'Not/A_Zone'}})).status,400);
    const changed=await api('/api/billing-settings',{method:'PATCH',cookie:adminCookie,body});assert.equal(changed.status,200);assert.equal(changed.payload.data.revision,1);assert.equal(changed.payload.data.daily_reset_timezone,'Asia/Beirut');
    assert.equal((await api('/api/billing-settings',{method:'PATCH',cookie:adminCookie,body})).status,409);
    const published=(await api('/api/settings',{cookie:adminCookie})).payload.data;assert.equal(published.billing_currency,'EUR');assert.equal(published.quota_bytes_per_mb,1048576);assert.equal(published.daily_reset_timezone,'Asia/Beirut');assert.equal(published.timezone,'UTC');
    assert.equal((await api('/api/plans',{cookie:adminCookie})).payload.data[0].currency,'EUR');
    assert.equal((await api('/api/invoices',{cookie:adminCookie})).payload.data.find(row=>row.id===paidInvoice.id).currency,'USD');
  });

  await t.test('logout invalidates the existing server session', async () => {
    const result = await api('/api/auth/logout', { method: 'POST', cookie: adminCookie });
    assert.equal(result.status, 200); assert.match(result.response.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await api('/api/auth/me', { cookie: adminCookie })).status, 401);
  });
});
