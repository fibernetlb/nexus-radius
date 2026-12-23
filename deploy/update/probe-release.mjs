#!/usr/bin/env node
// Trusted updater-side probe. Executed only by a DynamicUser unit with its own
// network namespace, production paths inaccessible, a read-only seed mount and
// a private systemd StateDirectory. Never contacts a live NAS or live database.
import { cpSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { userInfo } from 'node:os';
import { DatabaseSync, backup } from 'node:sqlite';
import https from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { copyRadiusTree, probeRadiusConfig } from './core.mjs';

process.umask(0o077);
const source = resolve(process.argv[2] || ''), state = process.env.STATE_DIRECTORY, seed = '/run/nexus-update-seed';
if (!/^\/opt\/\.accel-radius-stage-[A-Za-z0-9]+$/.test(source) || !/^\/var\/lib\/nexus-radius-probe-[a-z0-9-]+$/.test(state || '') || process.getuid?.() === 0) throw new Error('Run candidate probing only inside its isolated DynamicUser unit.');
const original = parseEnv(readFileSync(join(seed, 'environment'), 'utf8'));
const candidate = join(state, 'candidate.sqlite'), testDatabase = join(state, 'probe.sqlite');
const candidateRadius = join(state, 'candidate-radius'), testRadius = join(state, 'probe-radius');
let logs = '', child;
const record = value => { logs = (logs + String(value)).slice(-256000); };
function run(executable, args, env) {
  const result = spawnSync(executable, args, { cwd: source, env, encoding: 'utf8', timeout: 45000, maxBuffer: 1048576 });
  record(result.stdout || ''); record(result.stderr || '');
  if (result.error || result.status !== 0) throw new Error(`Candidate ${basename(executable)} validation failed.`);
}
async function copyDatabase(from, to) {
  const db = new DatabaseSync(from, { readOnly: true });
  try { await backup(db, to); chmodSync(to, 0o600); } finally { db.close(); }
}
async function probeHealth(env) {
  const hostname = new URL(original.PUBLIC_ORIGIN || 'https://127.0.0.1').hostname;
  const until = Date.now() + 120000; let lastError;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error('Candidate application exited before health verification.');
    try {
      await new Promise((accept, reject) => {
        const request = https.get({ hostname: '127.0.0.1', port: Number(env.PORT), path: '/healthz', ca: readFileSync(env.TLS_CERT_PATH), rejectUnauthorized: true, servername: hostname.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ? undefined : hostname, checkServerIdentity: (_, certificate) => checkServerIdentity(hostname, certificate), timeout: 2000 }, response => {
          let data = ''; response.on('data', chunk => { data += chunk; if (data.length > 4096) request.destroy(new Error('Oversized candidate health response.')); });
          response.on('end', () => { try { if (response.statusCode !== 200 || JSON.parse(data).status !== 'ok') throw Object.assign(new Error('Candidate health response is not ready.'), {code:'HEALTH_RESPONSE'}); accept(); } catch (error) { reject(error); } }); response.on('error', reject);
        }); request.on('error', reject); request.on('timeout', () => request.destroy(Object.assign(new Error('Candidate health timed out.'), {code:'REQUEST_TIMEOUT'})));
      }); return;
    } catch (error) { lastError = error; await new Promise(accept => setTimeout(accept, 250)); }
  }
  const code = /^[A-Z0-9_]{1,64}$/.test(lastError?.code || '') ? lastError.code : 'UNKNOWN';
  throw new Error('Candidate HTTPS health did not become ready within 120 seconds (' + code + ').', { cause: lastError });
}
try {
  cpSync(join(seed, 'nexus.sqlite'), candidate); chmodSync(candidate, 0o600);
  copyRadiusTree(join(seed, 'freeradius'), candidateRadius);
  const env = { ...original, PATH: '/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: state, NODE_ENV: 'production', DEMO: '0', DATABASE_PATH: candidate, BIND_ADDRESS: '127.0.0.1', PORT: '18443', INTERNAL_BIND_ADDRESS: '127.0.0.1', INTERNAL_PORT: '18081', NETFLOW_BIND_ADDRESS: '127.0.0.1', NETFLOW_PORT: '22055', TLS_CERT_PATH: join(seed, 'tls.crt'), TLS_KEY_PATH: join(seed, 'tls.key'), PUBLIC_ORIGIN: 'https://127.0.0.1:18443' };
  run(process.execPath, [join(source, 'scripts/render-radius.mjs'), candidateRadius], env);
  copyRadiusTree(candidateRadius, testRadius);
  const configPath = join(testRadius, 'radiusd.conf'), identity = userInfo().username;
  const config = probeRadiusConfig(readFileSync(configPath, 'utf8'), { directory: testRadius, state, identity });
  mkdirSync(join(state, 'radius-log'), { recursive: true }); mkdirSync(join(state, 'radius-run'), { recursive: true });
  writeFileSync(configPath, config, { mode: 0o600 });
  run('/usr/sbin/freeradius', ['-C', '-l', 'stdout', '-d', testRadius], env);
  await copyDatabase(candidate, testDatabase);
  const runtimeEnv = { ...env, DATABASE_PATH: testDatabase };
  child = spawn(process.execPath, [join(source, 'src/server.mjs')], { cwd: source, env: runtimeEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', record); child.stderr.on('data', record); child.on('error', error => record(error.message));
  await probeHealth(runtimeEnv);
  console.log('Candidate migration, private RADIUS configuration and isolated HTTPS health passed. Production state was not opened.');
} catch (error) {
  console.error('Isolated candidate validation failed; diagnostic output remains in its protected state directory.'); record(error.stack || error.message); process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    let timer;
    const stopped = await Promise.race([new Promise(accept => child.once('exit', () => accept(true))), new Promise(accept => { timer = setTimeout(() => accept(false), 10000); })]); clearTimeout(timer);
    if (!stopped) { child.kill('SIGKILL'); process.exitCode = 1; record('Candidate required forced shutdown.'); }
  }
  writeFileSync(join(state, 'probe.log'), logs, { mode: 0o600 });
}
