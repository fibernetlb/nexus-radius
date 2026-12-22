import test from 'node:test';
import {brokerDeadline} from './broker-deadline.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { requestNasControl, validateNasSyncRequest, normalizeNasStatus, disabledNasStatus, NasClientError } from '../src/nas-client.mjs';

const state = extra => ({ supported: true, busy: false, can_sync: true, applied_revision: 'a'.repeat(64), last_applied_at: '2026-01-01T00:00:00Z', job: null, error: null, ...extra });
const endpoint = () => process.platform === 'win32' ? `\\\\.\\pipe\\nexus-nas-client-${process.pid}-${randomUUID()}` : join(tmpdir(), `nx-nas-${randomUUID()}.sock`);
async function broker(t, handler) {
  const path = endpoint(), requests = [], sockets = new Set();
  const server = http.createServer(async (req, res) => {
    let bytes = ''; for await (const chunk of req) bytes += chunk;
    const entry = { method: req.method, path: req.url, headers: req.headers, body: bytes ? JSON.parse(bytes) : null };
    requests.push(entry); handler(entry, res);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(path, accept); });
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  return { path, requests };
}
const send = (res, code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };

test('NAS transport sends only fixed operations and UUID and projects root diagnostics out of the result', async t => {
  const id = randomUUID(), job = { id, status: 'running', stage: 'applying', started_at: null, finished_at: null };
  const b = await broker(t, (_entry, res) => send(res, 202, { data: { ...state({ job }), secret: 'PRIVATE_SECRET', path: '/etc/private', job: { ...job, message: 'PRIVATE_LOG', error: 'PRIVATE_SECRET', pid: 9 } } }));
  const result = await requestNasControl('status', undefined, { socketPath: b.path });
  assert.equal(result.job.message, 'Validating and applying RADIUS clients.');
  assert.equal(result.job.error, null);
  assert.ok(!/PRIVATE|\/etc\//.test(JSON.stringify(result)));
  await requestNasControl('sync', { request_id: id.toUpperCase() }, { socketPath: b.path });
  assert.deepEqual(b.requests.map(({ method, path, body }) => ({ method, path, body })), [
    { method: 'GET', path: '/nas/status', body: null },
    { method: 'POST', path: '/nas/sync', body: { request_id: id } }
  ]);
  for (const entry of b.requests) assert.equal(entry.headers.cookie, undefined);
});

test('NAS apply rejects all user supplied configuration and commands before connecting to root', async t => {
  const b = await broker(t, (_entry, res) => send(res, 200, { data: state() }));
  const id = randomUUID();
  for (const body of [null, [], {}, { request_id: 'invalid' }, { request_id: id, command: 'restart' }, { request_id: id, clients: [] }, { request_id: id, host: '192.0.2.1' }, { request_id: id, secret: 'PRIVATE' }, { request_id: id, path: '/etc/passwd' }]) await assert.rejects(requestNasControl('sync', body, { socketPath: b.path }), e => e instanceof NasClientError && e.status === 400);
  await assert.rejects(requestNasControl('restart', { request_id: id }, { socketPath: b.path }));
  assert.equal(b.requests.length, 0);
  assert.deepEqual(validateNasSyncRequest({ request_id: id }), { request_id: id });
});

test('NAS errors are fixed public messages and never return broker error text', async t => {
  let code = 'busy';
  const b = await broker(t, (_entry, res) => send(res, 409, { code, error: 'PRIVATE_SECRET /etc/environment', log: 'PRIVATE_LOG' }));
  await assert.rejects(requestNasControl('status', undefined, { socketPath: b.path }), e => e.status === 409 && e.code === 'busy' && !/PRIVATE|\/etc/.test(e.message));
  for (code of ['constructor', '__proto__', 'unknown']) await assert.rejects(requestNasControl('status', undefined, { socketPath: b.path }), e => e.code === 'unavailable' && !/PRIVATE|\/etc/.test(e.message));
});

test('NAS transport bounds response time and bytes without repeating a mutation', async t => {
 const deadline=brokerDeadline(t,40);
  let scenario = 'stall';
  const b = await broker(t, (_entry, res) => {
    if (scenario === 'stall') { deadline.stall(res); res.writeHead(200); res.write('{"data":'); }
    if (scenario === 'oversized') res.end('x'.repeat(2000));
    if (scenario === 'malformed') res.end('{broken');
  });
 await deadline.check(timeoutMs=>requestNasControl('sync', { request_id: randomUUID() }, { socketPath: b.path, timeoutMs }));
   for (scenario of ['oversized', 'malformed']) await assert.rejects(requestNasControl('status', undefined, { socketPath: b.path, maximumBytes: 1024 }));
  assert.equal(b.requests.filter(entry => entry.method === 'POST').length, 1);
});

test('NAS status rejects invalid state and the demo state cannot apply configuration', () => {
  for (const value of [state({ applied_revision: 'not-a-revision' }), state({ busy: 'yes' }), state({ job: { id: randomUUID(), status: 'running', stage: 'shell', started_at: null, finished_at: null } })]) assert.throws(() => normalizeNasStatus(value), NasClientError);
  const demo = disabledNasStatus();
  assert.deepEqual(normalizeNasStatus(demo), demo);
  assert.equal(demo.supported, false); assert.equal(demo.can_sync, false);
  const failed = { id: randomUUID(), status: 'failed', stage: 'failed', started_at: null, finished_at: null };
  assert.match(normalizeNasStatus(state({ job: { ...failed, error: 'rollback_failed' } })).job.error, /Server recovery is required/);
  assert.ok(!normalizeNasStatus(state({ job: { ...failed, error: 'PRIVATE_LOG' } })).job.error.includes('PRIVATE'));
});
