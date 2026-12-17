import { normalizeIp } from './ip.mjs';
import { normalizeRadiusMac } from './radius-identity.mjs';

// Treat each datagram as untrusted. Never forward the body, structured data,
// process ID, message ID, or arbitrary reason text to the event store.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const appName = /^(?:accel[-_]pppd?|pppd|pppoe(?:-server)?)$/i;
const legacy = /^(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +([0-3]?\d) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d|(\S{20,32})) (\S{1,255}) ([\w-]{1,48})(?:\[\d{1,10}\])?: +(.+)$/;
const modern = /^1 (\S{1,32}) (\S{1,255}) (\S{1,48}) (\S{1,128}) (\S{1,32}) (.+)$/;
const monthDays = { Jan:31, Feb:29, Mar:31, Apr:30, May:31, Jun:30, Jul:31, Aug:31, Sep:30, Oct:31, Nov:30, Dec:31 };

function reportedTime(stamp) {
  if (!stamp || stamp === '-') return null;
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(stamp)) return false;
  const day = stamp.slice(0, 10), date = Date.parse(day), time = Date.parse(stamp);
  if (!Number.isFinite(time) || !Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== day) return false;
  return new Date(time).toISOString();
}

function safeIp(value) {
  if (!value || value.length > 45) return null;
  try { return normalizeIp(value); } catch { return null; }
}

function safeHost(value) {
  if (value.length > 64 || /^[\d.]+$/.test(value) || value.includes(':')) return safeIp(value);
  return value.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) ? value : null;
}

// Skip complete RFC 5424 structured data elements, respecting escaped "]".
function messagePart(data) {
  if (data.startsWith('- ')) return data.slice(2);
  const element = /\[[!#-<>-\\^-~]{1,32}(?: [!#-<>-\\^-~]{1,32}="(?:[^\]"\\]|\\["\\\]])*")*\]/y;
  let offset = 0;
  while (data[offset] === '[') {
    element.lastIndex = offset;
    if (!element.test(data)) return null;
    offset = element.lastIndex;
  }
  return offset && data[offset] === ' ' ? data.slice(offset + 1) : null;
}

function envelope(line) {
  const pri = /^<(0|[1-9]\d{0,2})>/.exec(line);
  if (!pri || Number(pri[1]) > 191) return null;
  const payload = line.slice(pri[0].length);
  let stamp, host, app, body;
  if (payload.startsWith('1 ')) {
    const header = modern.exec(payload);
    if (!header) return null;
    [, stamp, host, app] = header;
    body = messagePart(header[6])?.replace(/^\uFEFF/, '');
  } else {
    const header = legacy.exec(payload);
    if (!header) return null;
    const [, month, day] = header;
    if (month && (+day < 1 || +day > monthDays[month])) return null;
    [, , , stamp, host, app, body] = header;
  }
  // Legacy local timestamps have neither a year nor a UTC offset. The
  // collector supplies its own independent receipt time for ordering.
  const reported_at = reportedTime(stamp);
  if (reported_at === false || !appName.test(app) || !body?.trim()) return null;
  return { facility: Number(pri[1]) >> 3, severity: Number(pri[1]) & 7,
    hostname: safeHost(host), app: app.toLowerCase(), reported_at, body: body.trim() };
}

// Match complete field values. Never save a safe-looking prefix of a malformed
// identifier, or interpret a local gateway or RADIUS server IP as the peer.
const field = key => new RegExp(String.raw`(?:^|[ ,;<(\[])(${key})(?: *[=:] *| +)(?:"([^"]*)"|'([^']*)'|([^\s,;>\])"']+))(?=$|[ ,;>\])])`, 'i');
const user = field('user[-_ ]?name|user(?! +(?:not|request|already)\\b)|login[-_]name');
const iface = field('interface|ifname|iface');
const mac = field('calling[-_]station[-_]id|(?:peer[-_ ])?mac(?:[-_ ]address)?|cli');
const peerIp = field('framed[-_]ip(?:[-_]address)?|peer[-_ ]ip|remote +ip(?: +address)?|ip(?:[-_ ]address)?');
const session = field('(?:acct[-_])?session[-_]?id|sid');
const down = field('download(?:[-_]bytes)?|tx[-_]bytes|acct[-_]output[-_]octets');
const up = field('upload(?:[-_]bytes)?|rx[-_]bytes|acct[-_]input[-_]octets');
const downHigh = field('acct[-_]output[-_]gigawords');
const upHigh = field('acct[-_]input[-_]gigawords');
const duration = field('duration(?:[-_]seconds)?|acct[-_]session[-_]time');
function read(pattern, body) {
  const match = pattern.exec(body);
  return match && (match[2] ?? match[3] ?? match[4]);
}

function count(raw) {
  if (!raw || !/^\d{1,16}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function octets(low, high) {
  const value = count(low);
  if (high === null) return value;
  const upper = count(high);
  if (value === null || value > 0xffffffff || upper === null || upper > 0x1fffff) return null;
  return upper * 2 ** 32 + value;
}

const mismatch = /\b(?:(?:wrong|bad|invalid|incorrect) password|password (?:mismatch|verification failed|incorrect))\b(?= *[.)\]]? *$)/i;
const secretField = /(?:^|[^a-z0-9])(?:(?:user|cleartext|pap|chap|ppp|encrypted)?(?:pass(?:word|wd|phrase)?|pwd|pw)|(?:shared|client)?secret|(?:access|refresh|api)?token|bearer|(?:private|api)?key|cookie|authenticator|challenge|credentials?|hash|response|authorization|plaintext|cleartext)(?:$|[^a-z0-9])/i;
const authData = /(?:auth|chap2?|pap|eap)[-_ ]?(?:req(?:uest)?|reply|resp(?:onse)?|challenge)\b|:\/\/[^ ]{1,256}@|(?:login (?:incorrect|ok)|auth(?:entication)? failed) *: *\[[^\]]*\//i;
const subsystem = /^(?:pppoe|pap|chap|radius|auth|ipcp|lcp|shaper|connect(?:ed)?|disconnect(?:ed)?|link|session|authentication|login|accounting|request|failed|not|unknown|user(?:name)?)$/i;
const reasons = [
  [mismatch, 'credential_mismatch'],
  [/\b(?:unknown user|user not found|no such user)\b/i, 'unknown_user'],
  [/\b(?:account|subscription) expired\b/i, 'account_expired'],
  [/\b(?:already (?:logged in|connected|active)|duplicate session|simultaneous use)\b/i, 'duplicate_session'],
  [/\bidle[-_ ]timeout\b/i, 'idle_timeout'],
  [/\bsession[-_ ]timeout\b(?! *[=:] *\d)/i, 'session_timeout'],
  [/\b(?:radius.{0,40}(?:timeout|timed out|not responding)|no response from radius)\b/i, 'radius_timeout'],
  [/\b(?:peer not responding|peer timeout|lcp echo timeout|keepalive timeout)\b/i, 'peer_timeout'],
  [/\buser[-_ ]request\b/i, 'user_request'],
  [/\badmin[-_ ]reset\b/i, 'admin_reset'],
  [/\blost[-_ ]carrier\b/i, 'lost_carrier'],
  [/\b(?:terminated by peer|peer terminated|received PADT|recv PADT)\b/i, 'peer_terminated'],
  [/\b(?:no free (?:ip )?addresses|ip pool exhausted|failed to allocate ip(?:v4)? address)\b/i, 'ip_pool_exhausted']
];

function classify(text, severity, hasAddress, hasCounters) {
  const cause = reasons.find(([pattern]) => pattern.test(text))?.[1] ?? null;
  if (/\b(?:access[- ]reject|access denied)\b/i.test(text)) return ['auth_failure', cause ?? 'access_rejected'];
  if (['credential_mismatch', 'unknown_user', 'account_expired', 'duplicate_session'].includes(cause) ||
      /\b(?:(?:auth(?:entication)?|login|pap|chap) (?:has )?(?:failed|failure|rejected|denied|incorrect)|failed to authenticate|not authenticated)\b/i.test(text))
    return ['auth_failure', cause ?? 'auth_failed'];
  if (/\b(?:access[- ]accept|(?:authentication|auth|login) (?:succeeded|successful|success|ok|passed)|logged in|authenticated)\b/i.test(text))
    return ['auth_success', null];
  const status = /\b(?:acct[-_]status[-_]type|accounting|acct)[-_: ="']*(start|stop|interim|[1-3])(?=\b|_update)/i.exec(text);
  if (status) return ['accounting', 'accounting_' + ([null, 'start', 'stop', 'interim'][+status[1]] ?? status[1].toLowerCase())];
  if (/\b(?:disconnect(?:ed|ing)?|terminat(?:ed|ing)|logged out|session (?:closed|finished)|connection (?:closed|lost)|link down|PADT)\b/i.test(text))
    return ['disconnect', cause];
  if (cause) return ['warning', cause];
  if (/\b(?:error|failed|failure|timeout|timed out|unable to|warning|warn)\b/i.test(text)) return ['warning', null];
  if (/\b(?:connected|session (?:started|established)|new connection|connection (?:established|started)|link up|connect(?=:)|PPPoE: connect)\b/i.test(text))
    return ['connect', null];
  if (/\b(?:fup|fair[- ]use)\b/i.test(text)) return ['policy', 'fup'];
  if (/\b(?:coa|change[- ]of[- ]authorization)\b/i.test(text)) return ['policy', 'coa'];
  if (/\b(?:shaper|shaping|rate[-_ ]limit)\b/i.test(text)) return ['policy', 'rate_limit'];
  if (hasCounters || /\b(?:accounting|acct[-_]status[-_]type|interim[-_]update)\b/i.test(text)) return ['accounting', null];
  if (hasAddress) return ['address', null];
  return [severity <= 4 ? 'warning' : 'other', null];
}

export function parsePppoeSyslog(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 4096) return null;
  let line;
  try { line = decoder.decode(buffer); } catch { return null; }
  if (/[\p{Cc}\p{Zl}\p{Zp}]|(?!\uFEFF)\p{Cf}|#0[0-3][0-7]|\\[rn]/u.test(line)) return null;
  // Permit fixed error phrases, never a password field or an auth exchange.
  const labels = line.replace(mismatch, '').replace(/\bno response from radius\b/i, '');
  if (secretField.test(labels) || authData.test(labels)) return null;
  const header = envelope(line);
  if (!header) return null;
  const { body, ...meta } = header;
  if (/\p{Cf}/u.test(body)) return null;
  const text = body.replace(/^(?:\[[\d .:+-]{8,32}\]:? *)?(?:(?:debug|info\d?|notice|warn(?:ing)?|err(?:or)?|emerg): *)?/i, '');
  const prefix = /^(ppp\d{1,10}): +(?:([a-z0-9_][a-z0-9@._+-]{0,95}): +)?/i.exec(text);
  const rawInterface = prefix?.[1] ?? read(iface, text) ?? /\b(ppp\d{1,10})\b/i.exec(text)?.[1];
  const name = read(user, text)?.replace(/:$/, '') ?? prefix?.[2] ??
    /\b(?:authenticated|authentication (?:failed|succeeded)) for (?:user )?['"]?([a-z0-9_][a-z0-9@._+-]{0,95})['"]?(?=$|[ ,;])/i.exec(text)?.[1] ??
    /\bpeer ([a-z0-9_][a-z0-9@._+-]{0,95}) authenticated\b/i.exec(text)?.[1];
  const rawMac = read(mac, text) ?? /(?:\b(?:from|peer|client)|<-->) +([a-f0-9:.-]{12,17})(?=$|[ ,;])/i.exec(text)?.[1];
  const framed_ip = safeIp(read(peerIp, text.replace(/\blocal +ip\b/ig, '')) ?? /\b(?:assigned|allocated) +([a-f0-9:.]{2,45})(?=$|[ ,;])/i.exec(text)?.[1]);
  const rawSession = read(session, text);
  const totals = /\bsent (\d+) bytes, received (\d+) bytes\b/i.exec(text);
  const download_bytes = octets(read(down, text) ?? totals?.[1], read(downHigh, text));
  const upload_bytes = octets(read(up, text) ?? totals?.[2], read(upHigh, text));
  const duration_seconds = count(read(duration, text)?.replace(/s$/, ''));
  const username = name && /^[a-z0-9_][a-z0-9@._+-]{0,95}$/i.test(name) && !subsystem.test(name) ? name : null;
  const message = username && prefix?.[2] === username ? text.slice(prefix[0].length) : text;
  const [kind, reason] = classify(message.replace(user, ''), meta.severity, !!framed_ip, download_bytes !== null || upload_bytes !== null);
  return { ...meta, kind, username,
    mac_address: normalizeRadiusMac(rawMac), framed_ip,
    interface: rawInterface && /^ppp\d{1,10}$/i.test(rawInterface) ? rawInterface : null,
    session_id: rawSession && /^(?:[a-f0-9]{1,32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(rawSession) ? rawSession : null,
    reason, download_bytes, upload_bytes, duration_seconds };
}
