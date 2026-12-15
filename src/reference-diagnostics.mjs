import { spawn } from 'node:child_process';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isIP } from 'node:net';
import { normalizeIp, matchesCidr } from './ip.mjs';

const BINARY = '/usr/bin/ping', MAX_OUTPUT = 8192, TIMEOUT_MS = 6000, COOLDOWN_MS = 5000, FRESH_MS = 180000;
const WORKLOADS = new WeakMap();
const fail = (status, message, extra = {}) => { throw Object.assign(new Error(message), { status, ...extra }); };
const capped = (value, limit = MAX_OUTPUT) => { let text = String(value ?? ''); if (Buffer.byteLength(text) > limit) text = Buffer.from(text).subarray(0, limit).toString('utf8'); while (Buffer.byteLength(text) > limit) text = text.slice(0, -1); return text; };

export function normalizePingTarget(value) {
  let address; try { address = normalizeIp(value); } catch { fail(409, 'The current accounting session has no safe numeric IP address to probe'); }
  const family = isIP(address);
  const forbidden = family === 4
    ? ['0.0.0.0/8','127.0.0.0/8','169.254.0.0/16','224.0.0.0/4','240.0.0.0/4'].some(net => matchesCidr(address, net)) || address.endsWith('.255')
    : ['::/96','::ffff:0:0/96','fe80::/10','ff00::/8'].some(net => matchesCidr(address, net));
  if (!family || forbidden) fail(409, 'Loopback, unspecified, multicast, link-local and broadcast-like session addresses cannot be probed');
  return { address, family };
}

export function parsePingResult(output) {
  const raw = capped(output), match = raw.match(/(\d+) packets transmitted,\s*(\d+)(?: packets)? received,[^\n]*?([\d.]+)% packet loss/i);
  let packets = null, rtt_ms = null;
  if (match) {
    const transmitted = Number(match[1]), received = Number(match[2]), loss_percent = Number(match[3]);
    if (Number.isSafeInteger(transmitted) && transmitted >= 1 && transmitted <= 3 && Number.isSafeInteger(received) && received >= 0 && received <= transmitted && Number.isFinite(loss_percent) && loss_percent >= 0 && loss_percent <= 100 && Math.abs(loss_percent - 100 * (transmitted - received) / transmitted) < 1) packets = { transmitted, received, loss_percent };
  }
  const rtt = raw.match(/(?:rtt|round-trip) min\/avg\/max\/(?:mdev|stddev)\s*=\s*([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+)\s*ms/i);
  if (rtt && packets?.received > 0) { const values = rtt.slice(1).map(Number); if (values.every(value => Number.isFinite(value) && value >= 0 && value <= 60000) && values[0] <= values[1] && values[1] <= values[2]) rtt_ms = { min: values[0], avg: values[1], max: values[2], mdev: values[3] }; }
  return { reachable: packets ? packets.received > 0 : null, packets, rtt_ms };
}

async function executable() { try { await access(BINARY, constants.X_OK); return (await stat(BINARY)).isFile(); } catch { return false; } }

// Optional dependencies are trusted in-process test seams, never request input.
export async function runFixedPing(value, { signal, spawnImpl = spawn, platform = process.platform, executableCheck = executable, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const target = normalizePingTarget(value);
  if (platform !== 'linux') fail(503, 'ICMP diagnostics are available only on an installed Linux server');
  if (!await executableCheck()) fail(503, 'ICMP diagnostics are unavailable because the installed ping executable is missing or cannot run');
  if (signal?.aborted) return { code: null, signal: 'SIGKILL', stdout: '', stderr: '', timed_out: false, aborted: true, output_truncated: false };
  const args = ['-n', '-c', '3', '-W', '1', '-w', '5', ...(target.family === 6 ? ['-6'] : []), target.address];
  return new Promise((resolve, reject) => {
    let child, settled = false, bytes = 0, timedOut = false, aborted = false, truncated = false, timer;
    const stdout = [], stderr = [];
    const finish = (error, code = null, childSignal = null) => { if (settled) return; settled = true; clearTimer(timer); signal?.removeEventListener('abort', abort); if (error) reject(error); else { const out = capped(Buffer.concat(stdout).toString('utf8')), err = capped(Buffer.concat(stderr).toString('utf8'), MAX_OUTPUT - Buffer.byteLength(out)); resolve({ code, signal: childSignal, stdout: out, stderr: err, timed_out: timedOut, aborted, output_truncated: truncated }); } };
    const kill = () => { try { child?.kill('SIGKILL'); } catch {} };
    const abort = () => { aborted = true; kill(); };
    const collect = bucket => data => { if (settled) return; const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data)); const room = Math.max(0, MAX_OUTPUT - bytes); if (room) { const part = buffer.subarray(0, room); bucket.push(part); bytes += part.length; } if (buffer.length > room) { truncated = true; kill(); } };
    try {
      child = spawnImpl(BINARY, args, { shell: false, windowsHide: true, stdio: ['ignore','pipe','pipe'], env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
      child.stdout?.on('data', collect(stdout)); child.stderr?.on('data', collect(stderr));
      child.once('error', () => finish(Object.assign(new Error('The installed ping process could not start; check server permissions'), { status: 503 })));
      child.once('close', (code, childSignal) => finish(null, code, childSignal));
      timer = setTimer(() => { timedOut = true; kill(); }, TIMEOUT_MS);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    } catch { finish(Object.assign(new Error('The installed ping process could not start; check server permissions'), { status: 503 })); }
  });
}

export function createReferenceDiagnostics(ctx) {
  const { db, check, audit } = ctx;
  const get = ctx.get || ((sql, ...args) => db.prepare(sql).get(...args));
  const now = ctx.now || (() => Date.now());
  const error = (status, message, extra = {}) => { if (ctx.fail) { try { ctx.fail(status, message); } catch (caught) { throw Object.assign(caught, extra); } } return fail(status, message, extra); };
  const runner = ctx.runner || runFixedPing;
  if (!WORKLOADS.has(db)) WORKLOADS.set(db, { active: new Set(), cooldowns: new Map() });
  const workload = WORKLOADS.get(db), owned = new Set(); let closed = false;
  function object(body) { if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype || Object.keys(body).length) error(400, 'Ping accepts an empty request body; the target comes only from the active accounting session'); }
  function actorNow(actor, path) {
    check?.(actor);
    const stored = actor?.id && get('SELECT id,role,reseller_id,status FROM operators WHERE id=?', actor.id);
    if (!stored || stored.status !== 'active' || !['admin','reseller'].includes(stored.role)) error(401, 'Sign in to continue');
    if (stored.role === 'reseller' && (!stored.reseller_id || get('SELECT status FROM resellers WHERE id=?', stored.reseller_id)?.status !== 'active')) error(401, 'This reseller account is disabled');
    const links = get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'");
    if (actor.read_only || links && get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?', stored.id)) error(403, 'Read-only accounts cannot run active network diagnostics');
    const current = { ...actor, ...stored }, authorize = ctx.authorizeRequest || ctx.service?.authorizeApi;
    return typeof authorize === 'function' ? authorize(current, 'POST', '/api/reference' + path) : current;
  }
  function targetFor(actor, subscriberId, at) {
    const sub = get('SELECT id,reseller_id FROM subscribers WHERE id=?', subscriberId);
    if (!sub || actor.role !== 'admin' && sub.reseller_id !== actor.reseller_id) error(404, 'User not found');
    const session = get(`SELECT id,framed_ip,last_seen FROM sessions WHERE subscriber_id=? AND ended_at IS NULL AND ${ctx.activeNasSession?.('sessions')??'1=1'} AND framed_ip IS NOT NULL AND last_seen>? AND last_seen<=? ORDER BY last_seen DESC,id DESC LIMIT 1`, sub.id, new Date(at - FRESH_MS).toISOString(), new Date(at + 5000).toISOString());
    if (!session) error(409, 'This user has no fresh active accounting session with an IP address to probe');
    return { sub, session, target: normalizePingTarget(session.framed_ip) };
  }
  async function ping(actor, subscriberId, path, body) {
    object(body); if (closed) error(503, 'The diagnostic service is closing');
    const current = actorNow(actor, path), at = now();
    if (!Number.isSafeInteger(at) || at < 0 || at > 8640000000000000) error(500, 'The diagnostic clock is invalid');
    const { sub, session, target } = targetFor(current, subscriberId, at);
    for (const [operatorId, until] of workload.cooldowns) if (until <= at) workload.cooldowns.delete(operatorId);
    const until = workload.cooldowns.get(current.id);
    if (until > at) error(429, 'Wait five seconds between diagnostics for this account', { retry_after: Math.ceil((until - at) / 1000) });
    if (workload.active.size >= 2) error(429, 'Two diagnostics are already running; retry after one finishes', { retry_after: 1 });
    const controller = new AbortController(), job = { controller, promise: null };
    workload.cooldowns.set(current.id, at + COOLDOWN_MS); workload.active.add(job); owned.add(job);
    const task = (async () => {
      audit?.(current, 'Subscriber ping requested', `Subscriber ${sub.id}; session ${session.id}; ${target.family === 6 ? 'IPv6' : 'IPv4'} target from fresh accounting`, sub.reseller_id);
      const result = await runner(target.address, { signal: controller.signal });
      const combined = [result?.stdout, result?.stderr].filter(Boolean).join('\n'), raw = capped(combined);
      if (/(?:operation not permitted|permission denied|cap_net_raw|must be root)/i.test(raw)) error(503, 'ICMP ping is not permitted for the server account; the installed ping capability or kernel policy must allow it');
      if (result?.aborted) error(503, 'The diagnostic was cancelled because the service is closing');
      if (!result || ![0,1,null].includes(result.code) && !result.timed_out && !result.output_truncated) { if (/network is unreachable|no route to host/i.test(raw)) error(503, 'The server has no usable route to the subscriber accounting address'); error(503, 'Ping failed before a reliable measurement; the server diagnostic process or network route is unavailable'); }
      const measured = parsePingResult(raw), timedOut = result.timed_out === true, truncated = result.output_truncated === true || Buffer.byteLength(combined) > MAX_OUTPUT;
      const outcome = { subscriber_id: sub.id, session_id: session.id, target: target.address, address_family: target.family === 6 ? 'IPv6' : 'IPv4', ...measured, completed: Boolean(measured.packets) && !timedOut && !truncated, timed_out: timedOut, output_truncated: truncated, exit_code: Number.isInteger(result.code) ? result.code : null, raw, observed_at: new Date(now()).toISOString(), basis: 'Up to three ICMP echo probes from the RADIUS server to the newest active accounting address observed within 180 seconds. Missing summaries remain unknown; no reachability is inferred from process exit alone.' };
      audit?.(current, 'Subscriber ping completed', `Subscriber ${sub.id}; ${outcome.completed ? 'measured' : 'incomplete'}; received ${measured.packets?.received ?? 'unknown'}`, sub.reseller_id);
      return { data: outcome };
    })();
    job.promise = task;
    try { return await task; } finally { workload.active.delete(job); owned.delete(job); }
  }
  function handle({ actor, method, path, body = {} }) {
    if (typeof path !== 'string') return undefined;
    const match = path.match(/^\/users\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/actions\/ping$/);
    if (!match) return undefined;
    if (method !== 'POST') error(405, 'Use POST for a scoped user ping');
    return ping(actor, match[1], path, body);
  }
  return { handle, async close() { closed = true; const jobs = [...owned]; jobs.forEach(job => job.controller.abort()); await Promise.allSettled(jobs.map(job => job.promise)); } };
}
