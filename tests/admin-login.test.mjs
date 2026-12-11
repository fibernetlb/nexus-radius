import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import dgram from 'node:dgram';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createService } from '../src/service.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const shortTestPassword = () => randomBytes(9).toString('base64url').slice(0, 9);

test('administrator usernames and requested-length passwords bootstrap without changing reseller email rules', () => {
  const password = shortTestPassword();
  const service = createService({ encryptionKey: randomBytes(32).toString('hex'), adminEmail: 'admin', adminPassword: password, timezone: 'UTC' });
  try {
    const login = service.login(' ADMIN ', password);
    assert.equal(login.actor.role, 'admin');
    assert.equal(login.actor.email, 'admin');
    assert.equal(service.authenticate(login.token).id, login.actor.id);
    assert.throws(() => service.login('admin', 'wrong-password'), { status: 401 });
    assert.throws(() => service.createReseller(login.actor, { name: 'Invalid short reseller password', email: 'short@example.test', password }), { status: 400 });
    assert.throws(() => service.createReseller(login.actor, { name: 'Invalid reseller email', email: 'reseller', password: randomBytes(18).toString('base64url') }), { status: 400 });
    const resellerPassword = randomBytes(18).toString('base64url');
    const reseller = service.createReseller(login.actor, { name: 'Email reseller', email: 'reseller@example.test', password: resellerPassword });
    assert.equal(service.login(reseller.email, resellerPassword).actor.reseller_id, reseller.id);
  } finally { service.close(); }
});

async function tcpPort() {
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
async function udpPort() {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(0, '127.0.0.1', resolve); });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('HTTP bootstrap prefers ADMIN_USERNAME and accepts username and legacy email login payloads', { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'nexus-admin-login-'));
  const port = await tcpPort();
  let internalPort = await tcpPort();
  while (internalPort === port) internalPort = await tcpPort();
  const password = shortTestPassword(), flowPort = await udpPort(), base = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'test', DEMO: '0', BIND_ADDRESS: '127.0.0.1', PORT: String(port), INTERNAL_BIND_ADDRESS: '127.0.0.1', INTERNAL_PORT: String(internalPort), NETFLOW_BIND_ADDRESS: '127.0.0.1', NETFLOW_PORT: String(flowPort), DATABASE_PATH: join(directory, 'test.sqlite'), ENCRYPTION_KEY: randomBytes(32).toString('hex'), RADIUS_API_TOKEN: randomBytes(32).toString('hex'), ADMIN_USERNAME: 'admin', ADMIN_EMAIL: 'legacy@example.test', ADMIN_PASSWORD: password, TIMEZONE: 'UTC', TLS_CERT_PATH: '', TLS_KEY_PATH: '', PUBLIC_ORIGIN: '' }
  });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([exited, pause(3000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    const checked = resolve(directory);
    if (checked.startsWith(resolve(tmpdir()) + sep) && basename(checked).startsWith('nexus-admin-login-')) rmSync(checked, { recursive: true, force: true, maxRetries: 3 });
  });
  let healthy = false;
  for (let n = 0; n < 80 && child.exitCode === null; n++) {
    try { if ((await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(200) })).ok) { healthy = true; break; } } catch {}
    await pause(50);
  }
  assert.ok(healthy, `Test server did not start: ${logs}`);
  async function request(path, payload, cookie) {
    const response = await fetch(base + path, { method: payload ? 'POST' : 'GET', signal: AbortSignal.timeout(3000), headers: { ...(payload ? { 'Content-Type': 'application/json', 'X-Requested-With': 'accel-radius', Origin: base } : {}), ...(cookie ? { Cookie: cookie } : {}) }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
    return { status: response.status, data: (await response.json()).data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const usernameLogin = await request('/api/auth/login', { username: 'admin', password });
  assert.equal(usernameLogin.status, 200);
  assert.equal(usernameLogin.data.email, 'admin');
  assert.equal((await request('/api/auth/me', null, usernameLogin.cookie)).data.role, 'admin');
  assert.equal((await request('/api/auth/login', { email: 'legacy@example.test', password })).status, 401, 'Legacy bootstrap identifier must not create a second administrator');
  assert.equal((await request('/api/auth/login', { email: 'admin', password })).status, 200, 'Existing API callers using the email field remain supported');
  assert.equal((await request('/api/auth/login', { username: 'admin', email: 'legacy@example.test', password })).status, 200, 'Explicit username takes precedence over the compatibility field');
  assert.equal((await request('/api/auth/login', { username: 'admin', password: 'wrong-password' })).status, 401);
  const resellerPassword = randomBytes(18).toString('base64url');
  const reseller = await request('/api/resellers', { name: 'HTTP email reseller', email: 'api-reseller@example.test', password: resellerPassword }, usernameLogin.cookie);
  assert.equal(reseller.status, 201);
  const resellerLogin = await request('/api/auth/login', { email: 'api-reseller@example.test', password: resellerPassword });
  assert.equal(resellerLogin.status, 200);
  assert.equal(resellerLogin.data.role, 'reseller');
});

test('operator account CLI renames atomically, preserves role and revokes old sessions without exposing the password', () => {
  const directory = mkdtempSync(join(tmpdir(), 'nexus-admin-account-'));
  const dbPath = join(directory, 'test.sqlite'), encryptionKey = randomBytes(32).toString('hex');
  const oldPassword = randomBytes(18).toString('base64url'), newPassword = shortTestPassword();
  const service = createService({ dbPath, encryptionKey, adminEmail: 'previous@example.test', adminPassword: oldPassword });
  try {
    const before = service.login('previous@example.test', oldPassword), secondSession = service.login('previous@example.test', oldPassword);
    const resellerPassword = randomBytes(18).toString('base64url');
    service.createReseller(before.actor, { name: 'Existing operator', email: 'existing@example.test', password: resellerPassword });
    const cli = (newLogin, password) => spawnSync(process.execPath, ['scripts/operator-account.mjs', 'previous@example.test', newLogin], { cwd: root, env: { ...process.env, DATABASE_PATH: dbPath }, input: password + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const collision = cli('existing@example.test', newPassword);
    assert.notEqual(collision.status, 0, 'Renaming to an existing login must fail');
    assert.ok(service.authenticate(before.token), 'Failed rename must preserve existing sessions');
    assert.equal(service.login('previous@example.test', oldPassword).actor.id, before.actor.id, 'Failed rename must preserve the prior password and identity');
    assert.equal(service.login('existing@example.test', resellerPassword).actor.role, 'reseller');
    const changed = cli('admin', newPassword);
    assert.equal(changed.status, 0, String(changed.stderr));
    assert.ok(!`${changed.stdout}${changed.stderr}`.includes(newPassword), 'CLI output must not include the submitted password');
    assert.equal(service.authenticate(before.token), null);
    assert.equal(service.authenticate(secondSession.token), null);
    assert.throws(() => service.login('previous@example.test', oldPassword), { status: 401 });
    assert.throws(() => service.login('admin', oldPassword), { status: 401 });
    const after = service.login('admin', newPassword);
    assert.equal(after.actor.id, before.actor.id);
    assert.equal(after.actor.role, 'admin');
    assert.equal(service.db.prepare('SELECT COUNT(*) n FROM operators WHERE role=\'admin\'').get().n, 1);
    assert.ok(!JSON.stringify(service.db.prepare('SELECT * FROM audit').all()).includes(newPassword));
  } finally {
    service.close();
    const checked = resolve(directory);
    if (checked.startsWith(resolve(tmpdir()) + sep) && basename(checked).startsWith('nexus-admin-account-')) rmSync(checked, { recursive: true, force: true, maxRetries: 3 });
  }
});
