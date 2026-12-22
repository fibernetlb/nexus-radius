import { randomUUID } from 'node:crypto';
import { addDirections, directionColumns, addDirectionValues } from './flow-directions.mjs';
import { canonicalCidr, compileNetworks, networkRuleReader, normalizeIp } from './ip.mjs';
import { buildRatePolicy, policyFields as basePolicyFields, rateAttributes } from './rate-profile.mjs';
import { editImportedService, selectImportedStage, validateImportedRadiusAttributes } from './imported-service.mjs';

// This SQL is run by the application's numbered migration, never on import.
export const SERVICE_POLICY_SCHEMA = `
CREATE TABLE service_counters(id TEXT PRIMARY KEY,name TEXT NOT NULL,subnets_json TEXT NOT NULL,action TEXT NOT NULL,enabled INTEGER NOT NULL,free_percent INTEGER NOT NULL,plan_ids_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE UNIQUE INDEX service_counters_name ON service_counters(name) WHERE deleted_at IS NULL;
CREATE TABLE traffic_queues(id TEXT PRIMARY KEY,name TEXT NOT NULL,subnets_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE UNIQUE INDEX traffic_queues_name ON traffic_queues(name) WHERE deleted_at IS NULL;
CREATE TABLE bandwidth_rules(id TEXT PRIMARY KEY,name TEXT NOT NULL,settings_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT,position INTEGER NOT NULL);
CREATE UNIQUE INDEX bandwidth_rules_name ON bandwidth_rules(name) WHERE deleted_at IS NULL;
CREATE TABLE plan_policies(plan_id TEXT PRIMARY KEY REFERENCES plans(id),revision INTEGER NOT NULL DEFAULT 0,settings_json TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE service_counter_usage(counter_id TEXT NOT NULL REFERENCES service_counters(id) ON DELETE CASCADE,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),day TEXT NOT NULL,download_bytes INTEGER NOT NULL DEFAULT 0,upload_bytes INTEGER NOT NULL DEFAULT 0,chargeable_bytes INTEGER NOT NULL DEFAULT 0,bypass_bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(counter_id,subscriber_id,day));
CREATE TABLE traffic_queue_usage(queue_id TEXT NOT NULL REFERENCES traffic_queues(id) ON DELETE CASCADE,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),day TEXT NOT NULL,download_bytes INTEGER NOT NULL DEFAULT 0,upload_bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(queue_id,subscriber_id,day));
CREATE TABLE policy_monthly_usage(subscriber_id TEXT NOT NULL REFERENCES subscribers(id),month TEXT NOT NULL,chargeable_bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(subscriber_id,month));
INSERT OR IGNORE INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) SELECT subscriber_id,substr(day,1,7),sum(chargeable_bytes) FROM daily_usage GROUP BY subscriber_id,substr(day,1,7);
CREATE TABLE policy_daily_time(subscriber_id TEXT NOT NULL REFERENCES subscribers(id),day TEXT NOT NULL,used_seconds INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(subscriber_id,day));
CREATE TABLE policy_accounting_time(subscriber_id TEXT NOT NULL REFERENCES subscribers(id),session_id TEXT NOT NULL,last_seconds INTEGER NOT NULL,last_event TEXT NOT NULL,PRIMARY KEY(subscriber_id,session_id));
CREATE TABLE policy_refill_credits(invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),subscriber_id TEXT NOT NULL REFERENCES subscribers(id),plan_id TEXT NOT NULL REFERENCES plans(id),day TEXT NOT NULL,quota_bytes INTEGER NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX policy_refill_day ON policy_refill_credits(subscriber_id,day);
`.replaceAll('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ').replaceAll('CREATE UNIQUE INDEX ', 'CREATE UNIQUE INDEX IF NOT EXISTS ').replaceAll('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS ');
export const SERVICE_POLICIES_SCHEMA = SERVICE_POLICY_SCHEMA;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const clone = value => structuredClone(value);
const allDays = [0, 1, 2, 3, 4, 5, 6];
const families = new Set(['QOS', 'QOS-FLOW', 'QOS-CDN', 'QOS-CDN-MEMBERS', 'QOS-INTERNATIONAL', 'QOS-INTERNATIONAL-MEMBERS', 'QOS-QUEUE']);
const groups = ['Unlimited', 'Real', 'WhatsApp', 'FBCache', 'GGCache', 'Akamai', 'Media', 'Cache', 'Online'];
const groupIds = new Map(groups.map((name, index) => [name, [1120, 1220, 1320, 1420, 1520, 1620, 1720, 1820, 1920][index]]));
const groupIdentity = name => groupIds.get(name) ?? Number(name);
const validatedZones = new Set();
// The two common rates never need multiplication. Fractional charges must
// still round up per record, even when bytes * percent exceeds 2^53.
const chargeAtPercent = (bytes, percent) => percent === 0 ? 0 : percent === 100 ? bytes :
  Number((BigInt(bytes) * BigInt(percent) + 99n) / 100n);
function object(value, label) { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`); return value; }
function keys(value, allowed, label) { for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`Unsupported ${label}: ${key}`); }
function text(value, label, max = 160, empty = false) { if (typeof value !== 'string' || (!empty && !value.trim()) || Buffer.byteLength(value) > max || /[\u0000-\u001f\u007f]|[%$]\{/.test(value)) fail(`${label} must be printable text, at most ${max} bytes`); return value.trim(); }
function numeric(value, label, min = 0, max = Number.MAX_SAFE_INTEGER, whole = true) { if (value === '' || value === null || typeof value === 'boolean') fail(`${label} is required`); const n = Number(value); if (!Number.isFinite(n) || n < min || n > max || (whole && !Number.isSafeInteger(n))) fail(`${label} is outside its supported range`); return n; }
function bool(value, fallback = false) { if (value === undefined) return fallback; if (![true, false, 0, 1].includes(value)) fail('Enabled flags must be boolean'); return Boolean(value); }
function zone(value, fallback = 'UTC') { const result = value || fallback; if (validatedZones.has(result)) return result; try { new Intl.DateTimeFormat('en-CA', { timeZone: result }).format(); } catch { fail('A valid IANA timezone is required'); } validatedZones.add(result); return result; }
function ids(value, label = 'IDs') { if (!Array.isArray(value) || value.length > 1000) fail(`${label} must be an array of at most 1000 IDs`); return [...new Set(value.map(v => text(v, label, 128)))]; }
function subnets(value) { const source = typeof value === 'string' ? value.split(/[\s,;]+/).filter(Boolean) : value; if (!Array.isArray(source) || !source.length || source.length > 1000) fail('Supply 1 to 1000 subnets'); try { return [...new Set(source.map(canonicalCidr))]; } catch { fail('Each subnet must be a valid IPv4 or IPv6 CIDR'); } }
function queueName(value) { const name = text(value, 'Traffic group name'); if (['download', 'upload', 'ping'].includes(name.toLowerCase())) fail('Download, Upload and Ping are reserved traffic group names'); return name; }
function safeSum(a, b, label = 'Usage') { const n = a + b; if (!Number.isSafeInteger(n) || n < 0) fail(`${label} exceeds safe integer capacity`); return n; }
const formatters = new Map();
function localParts(time, timezone) {
  const z = zone(timezone);
  if (!formatters.has(z)) formatters.set(z, new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }));
  const p = Object.fromEntries(formatters.get(z).formatToParts(new Date(time)).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
export function policyDay(time, timezone = 'UTC') { return localParts(time, timezone).day; }
function clock(value, label) { if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) fail(`${label} must use HH:MM`); return value; }
const minute = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
export function normalizeSchedule(input = {}, timezone = 'UTC') {
  object(input, 'Schedule'); const days = input.days ?? allDays;
  if (!Array.isArray(days) || !days.length || days.some(v => !Number.isInteger(v) || v < 0 || v > 6)) fail('Choose one or more weekdays, numbered Sunday 0 through Saturday 6');
  return { start_time: clock(input.start_time ?? '00:00', 'Start time'), end_time: clock(input.end_time ?? '00:00', 'End time'), days: [...new Set(days)].sort(), timezone: zone(input.timezone, timezone) };
}
// A crossing-midnight window belongs to its start weekday. Equal times mean
// a full local calendar day. DST uses the actual local wall clock both times.
export function scheduleActive(schedule, time = Date.now()) {
  return scheduledAt(schedule, localParts(time, schedule.timezone));
}
function scheduledAt(schedule, p) {
  const start = minute(schedule.start_time), end = minute(schedule.end_time);
  if (start === end) return schedule.days.includes(p.weekday);
  if (start < end) return schedule.days.includes(p.weekday) && p.minute >= start && p.minute < end;
  return p.minute >= start ? schedule.days.includes(p.weekday) : p.minute < end && schedule.days.includes((p.weekday + 6) % 7);
}
function attributes(value = []) {
  if (!Array.isArray(value) || value.length > 32) fail('Custom attributes must be an ordered array of at most 32 typed Cisco attributes');
  const result = value.map(a => { object(a, 'Custom attribute'); if (a.name !== 'Cisco-AVPair' || !families.has(String(a.value).split(';')[0])) fail('Only supported typed Cisco QoS attributes may be used'); return { name: a.name, value: text(a.value, 'Cisco attribute', 247) }; });
  const replaced = new Set(result.map(a => a.value.split(';')[0]));
  const synthetic = ['QOS-CDN', 'QOS-INTERNATIONAL'].filter(family => replaced.has(`${family}-MEMBERS`) && !replaced.has(family)).map(family => ({ name: 'Cisco-AVPair', value: `${family};total=1000000k` }));
  validateImportedRadiusAttributes([{ name: 'Mikrotik-Rate-Limit', value: '0k/1000k' }, ...(!replaced.has('QOS') ? [{ name: 'Cisco-AVPair', value: `QOS;${groups.map(g => `${g}=${g === 'Unlimited' ? 0 : 1000000}k`).join(';')}` }] : []), ...synthetic, ...result], { shapingOnly: true });
  return result;
}
function normalizeProfile(plan, profile) {
  object(profile, 'Monthly FUP profile');
  if (plan.service_settings) {
    const editable = {};
    for (const key of ['download_kbps', 'upload_kbps', 'custom', 'framed_pool', 'dns_primary', 'dns_secondary', 'address_list']) if (profile[key] !== undefined) editable[key] = clone(profile[key]);
    return editImportedService(plan, { service_settings: { base: editable, daily_fup: [] } }).service_settings.base;
  }
  keys(profile, ['download_kbps', 'upload_kbps', 'international_kbps'], 'monthly profile setting');
  return { download_kbps: numeric(profile.download_kbps, 'Monthly download', 1, 100000000), upload_kbps: numeric(profile.upload_kbps, 'Monthly upload', 1, 100000000), international_kbps: profile.international_kbps === '' || profile.international_kbps == null ? null : numeric(profile.international_kbps, 'Monthly international speed', 64, 1000000) };
}
export function defaultPlanExtras(timezone = 'UTC') { return { schema: 1, monthly_fup: { enabled: false, threshold_gb: 0, profile: null }, free_time: { enabled: false, ...normalizeSchedule({}, timezone), download_percent: 100, upload_percent: 100 }, refills: [], daily_counters: [], time_quota: { mode: 'disabled', daily_minutes: 0 } }; }
function normalizeExtras(plan, data, timezone, exists, currencyCode, bytesPerMb) {
  object(data, 'Plan extras'); keys(data, ['schema', 'monthly_fup', 'free_time', 'refills', 'daily_counters', 'time_quota'], 'service setting');
  const result = defaultPlanExtras(plan.service_settings?.billing?.timezone || plan.service_settings?.quota?.timezone || timezone);
  if (data.schema !== undefined && data.schema !== 1) fail('Unsupported service extras schema');
  const monthly = object(data.monthly_fup ?? result.monthly_fup, 'Monthly FUP');
  keys(monthly, ['enabled', 'threshold_gb', 'profile'], 'monthly FUP setting');
  result.monthly_fup = { enabled: bool(monthly.enabled), threshold_gb: numeric(monthly.threshold_gb ?? 0, 'Monthly allowance in GB', 0, 1000000, false), profile: monthly.profile ? normalizeProfile(plan, monthly.profile) : null };
  if (result.monthly_fup.enabled && (!result.monthly_fup.profile || result.monthly_fup.threshold_gb <= 0)) fail('Enabled monthly FUP needs a positive allowance and complete profile');
  if (!Number.isSafeInteger(result.monthly_fup.threshold_gb * 1000000000)) fail('Monthly allowance must be exactly representable in decimal bytes');
  const free = object(data.free_time ?? result.free_time, 'Free time');
  keys(free, ['enabled', 'start_time', 'end_time', 'days', 'timezone', 'download_percent', 'upload_percent', 'price_cents'], 'free time setting');
  if (free.price_cents !== undefined && numeric(free.price_cents, 'Free time price') !== 0) fail('Automatic free-time charging is unsupported; use charge percentages without a price');
  result.free_time = { enabled: bool(free.enabled), ...normalizeSchedule(free, result.free_time.timezone), download_percent: numeric(free.download_percent ?? 100, 'Download charge percentage', 0, 100), upload_percent: numeric(free.upload_percent ?? 100, 'Upload charge percentage', 0, 100) };
  const refills = data.refills ?? []; if (!Array.isArray(refills) || refills.length > 64) fail('A plan may contain at most 64 refill packages');
  const refillIds = new Set(); result.refills = refills.map(row => {
    object(row, 'Refill package'); keys(row, ['id', 'name', 'enabled', 'quota_mb', 'price_cents', 'currency'], 'refill package setting');
    const id = row.id ? text(row.id, 'Refill ID', 64) : randomUUID(); if (refillIds.has(id)) fail('Refill IDs must be unique'); refillIds.add(id);
    const quota_mb = numeric(row.quota_mb, 'Refill quota in MB', 0.000001, 9000000000, false), factor = bytesPerMb;
    if (!Number.isSafeInteger(quota_mb * factor)) fail('Refill quota must be exactly representable in bytes');
    const currency = currencyCode;
    return { id, name: text(row.name, 'Refill name'), enabled: bool(row.enabled, true), quota_mb, price_cents: numeric(row.price_cents, 'Refill price in cents', 0, 1000000000), currency };
  });
  const counters = data.daily_counters ?? []; if (!Array.isArray(counters) || counters.length > 64) fail('Choose at most 64 daily counters');
  const counterIds = new Set(); result.daily_counters = counters.map(row => {
    object(row, 'Daily counter'); keys(row, ['counter_id', 'threshold_mb', 'address_list', 'override_address_list'], 'daily counter setting');
    const counter_id = text(row.counter_id, 'Counter ID', 128); if (!exists('service_counters', counter_id) || counterIds.has(counter_id)) fail('Daily counters must refer to distinct existing counters'); counterIds.add(counter_id);
    const threshold_mb = numeric(row.threshold_mb, 'Daily counter threshold in MB', 0.000001, 9000000000, false);
    if (!Number.isSafeInteger(threshold_mb * (plan.service_settings?.quota?.bytes_per_mb || 1000000))) fail('Counter threshold must be exactly representable in bytes');
    return { counter_id, threshold_mb, address_list: text(row.address_list ?? '', 'Counter address list', 247, true), override_address_list: bool(row.override_address_list, Boolean(row.address_list)) };
  });
  const time = object(data.time_quota ?? result.time_quota, 'Daily time quota'); keys(time, ['mode', 'daily_minutes'], 'time quota setting');
  if (!['disabled', 'static', 'dynamic'].includes(time.mode ?? 'disabled')) fail('Time quota mode must be disabled or static');
  const daily_minutes = numeric(time.daily_minutes ?? 0, 'Daily time quota in minutes', 0, 1440, false);
  if (!Number.isSafeInteger(daily_minutes * 60)) fail('Time quota must be exactly representable in seconds');
  if (time.mode === 'dynamic' && daily_minutes > 0) fail('Dynamic time-quota semantics are unsupported for this installed NAS; use static daily minutes');
  result.time_quota = { mode: time.mode ?? 'disabled', daily_minutes };
  return result;
}

function normalizedRule(data, timezone, exists) {
  object(data, 'Bandwidth rule');
  keys(data, ['id', 'name', 'enabled', 'download_only', 'start_time', 'end_time', 'days', 'timezone', 'mode', 'percent', 'download_kbps', 'upload_kbps', 'plan_ids', 'excluded_reseller_ids', 'overrides', 'custom_attributes', 'revision', 'created_at', 'updated_at'], 'bandwidth rule setting');
  const mode = data.mode ?? 'percent'; if (!['percent', 'fixed'].includes(mode)) fail('Bandwidth mode must be percent or fixed');
  const plan_ids = ids(data.plan_ids ?? [], 'Plan IDs'), excluded_reseller_ids = ids(data.excluded_reseller_ids ?? [], 'Excluded reseller IDs');
  for (const id of plan_ids) if (!exists('plans', id)) fail('Bandwidth rule refers to an unknown plan');
  for (const id of excluded_reseller_ids) if (!exists('resellers', id)) fail('Bandwidth rule refers to an unknown reseller');
  const overrides = data.overrides ?? []; if (!Array.isArray(overrides) || overrides.length > 1000) fail('Too many per-service bandwidth overrides');
  const identities = new Set();
  return { name: text(data.name, 'Bandwidth rule name'), enabled: bool(data.enabled, true), download_only: bool(data.download_only, true), ...normalizeSchedule(data, timezone), mode, percent: numeric(data.percent ?? 100, 'Bandwidth percentage', 1, 1000), download_kbps: numeric(data.download_kbps ?? 1000, 'Download speed', 64, 1000000), upload_kbps: numeric(data.upload_kbps ?? 1000, 'Upload speed', 1, 1000000), plan_ids, excluded_reseller_ids, custom_attributes: attributes(data.custom_attributes ?? []), overrides: overrides.map(row => {
    object(row, 'Bandwidth override'); keys(row, ['plan_id', 'level', 'percent', 'download_kbps', 'upload_kbps'], 'bandwidth override setting');
    const plan_id = text(row.plan_id, 'Override plan', 128), level = numeric(row.level ?? 0, 'Override FUP level', 0, 1000), identity = `${plan_id}/${level}`;
    if (!exists('plans', plan_id) || identities.has(identity)) fail('Bandwidth overrides require distinct existing service levels'); identities.add(identity);
    const out = { plan_id, level };
    if (row.percent !== undefined) out.percent = numeric(row.percent, 'Override percentage', 1, 1000);
    if (row.download_kbps !== undefined) out.download_kbps = numeric(row.download_kbps, 'Override download', 64, 1000000);
    if (row.upload_kbps !== undefined) out.upload_kbps = numeric(row.upload_kbps, 'Override upload', 1, 1000000);
    return out;
  }) };
}
function overlayCisco(current, overlay) {
  if (!overlay.length) return clone(current);
  const replaced = new Set(overlay.map(a => a.value.split(';')[0]));
  return [...current.filter(a => a.name !== 'Cisco-AVPair' || !replaced.has(a.value.split(';')[0])), ...clone(overlay)];
}
function scaleImported(stage, rule, override = {}, strict = false) {
  const result = clone(stage), ratio = (override.percent ?? rule.percent) / 100;
  const speed = (old, fixed, zero = true) => old === 0 && zero ? 0 : Math.max(64, Math.min(1000000, Math.round(rule.mode === 'percent' ? old * ratio : fixed ?? rule.download_kbps)));
  result.download_kbps = speed(result.download_kbps, override.download_kbps);
  // Installed imported profiles always retain unlimited upload.
  result.upload_kbps = 0; result.base_rate = `0k/${result.download_kbps}k`;
  result.custom = result.custom.map(a => ({ ...a, value: a.value.split(';').map((token, index, parts) => {
    if (!index || !['QOS', 'QOS-FLOW', 'QOS-CDN', 'QOS-INTERNATIONAL'].includes(parts[0])) return token;
    const match = /^([^=]+)=(\d+)k$/.exec(token); if (!match) return token;
    return `${match[1]}=${speed(Number(match[2]), override.download_kbps)}k`;
  }).join(';') }));
  result.custom = overlayCisco(result.custom, rule.custom_attributes);
  const speeds = list => {
    const out = new Map();
    for (const a of list) { const [family, ...parts] = a.value.split(';'); if (family === 'QOS') for (const part of parts) { const match = /^([^=]+)=(\d+)k$/.exec(part); if (match) out.set(groupIdentity(match[1]), Number(match[2])); } }
    return out;
  };
  const originalSpeeds = speeds(stage.custom), effectiveSpeeds = speeds(result.custom);
  for (const [id, old] of originalSpeeds) if (old === 0 && effectiveSpeeds.get(id) !== 0) {
    if (strict) fail('A bandwidth adjustment cannot replace an unlimited group with a finite limit');
    result.custom = result.custom.map(a => ({ ...a, value: a.value.split(';').map((part, index, parts) => index && parts[0] === 'QOS' && groupIdentity(part.split('=')[0]) === id ? `${part.split('=')[0]}=0k` : part).join(';') })); effectiveSpeeds.set(id, 0);
  }
  if (!strict) result.custom = result.custom.map(a => ({ ...a, value: a.value.split(';').map((part, index, parts) => {
    const match = /^([^=]+)=(\d+)k$/.exec(part); if (!index || parts[0] !== 'QOS-FLOW' || !match) return part;
    const maximum = effectiveSpeeds.get(groupIdentity(match[1])); return maximum > 0 && Number(match[2]) > maximum ? `${match[1]}=${maximum}k` : part;
  }).join(';') }));
  result.coa_attributes = validateImportedRadiusAttributes([{ name: 'Mikrotik-Rate-Limit', value: result.base_rate }, ...result.custom], { shapingOnly: true });
  result.reply_attributes = [...result.coa_attributes, ...result.reply_attributes.filter(a => !['Cisco-AVPair', 'Mikrotik-Rate-Limit'].includes(a.name))];
  validateImportedRadiusAttributes(result.reply_attributes);
  return result;
}
function serializeStage(stage) { return 'imported:' + JSON.stringify({ stage_level: stage.level, threshold_bytes: stage.threshold_bytes, radius_attributes: stage.coa_attributes, reply_attributes: stage.reply_attributes }); }
export function decodeServicePolicy(policy) {
  if (!String(policy).startsWith('managed:')) return basePolicyFields(policy);
  if (policy.length > 32768) fail('Managed policy is too large');
  let data; try { data = JSON.parse(policy.slice(8)); } catch { fail('Invalid managed policy'); }
  object(data, 'Managed policy'); keys(data, ['base_policy', 'address_list'], 'managed policy setting');
  if (String(data.base_policy).startsWith('managed:')) fail('Nested managed policies are not supported');
  const fields = basePolicyFields(data.base_policy), address = text(data.address_list, 'Address list', 247, true);
  const reply = fields.reply_attributes ? clone(fields.reply_attributes) : Object.entries(rateAttributes(fields)).map(([name, value]) => ({ name, value }));
  const reply_attributes = reply.filter(a => a.name !== 'Mikrotik-Address-List'); if (address) reply_attributes.push({ name: 'Mikrotik-Address-List', value: address });
  return { ...fields, reply_attributes };
}
export function networkServicePolicyChanged(before, after, {overridePool=false}={}) {
  if (!before || !after || before === 'disconnect' || after === 'disconnect') return false;
  const ignored=['Filter-Id','Mikrotik-Rate-Limit','Cisco-AVPair'];
  if(overridePool)ignored.push('Framed-Pool','Framed-IP-Address');
  const network = policy => (decodeServicePolicy(policy).reply_attributes || []).filter(a => !ignored.includes(a.name)).map(a => [a.name, a.value]).sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(network(before)) !== JSON.stringify(network(after));
}

export function createServicePolicies(context) {
  const { db, check, audit = () => {}, timezone = 'UTC' } = context;
  const get = context.get ?? ((sql, ...args) => db.prepare(sql).get(...args));
  const all = context.all ?? ((sql, ...args) => db.prepare(sql).all(...args));
  const run = context.run ?? ((sql, ...args) => db.prepare(sql).run(...args));
  const tx = context.tx ?? (fn => { db.exec('BEGIN IMMEDIATE'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; } });
  const now = context.now ?? (() => Date.now()), iso = value => new Date(value ?? now()).toISOString();
  const billingCurrency = context.billingCurrency ?? (() => 'USD'), quotaBytesPerMb = context.quotaBytesPerMb ?? (() => 1000000);
  const exists = (table, id) => {
    const query = resourceLookups.get(table);
    if(!query) throw new TypeError('Unknown policy resource');
    return Boolean(get(query,id));
  };
  const resourceLookups = new Map([
    ['plans','SELECT id FROM plans WHERE id=?'],
    ['resellers','SELECT id FROM resellers WHERE id=?'],
    ['service_counters','SELECT id FROM service_counters WHERE id=? AND deleted_at IS NULL'],
    ['traffic_queues','SELECT id FROM traffic_queues WHERE id=? AND deleted_at IS NULL'],
    ['bandwidth_rules','SELECT id FROM bandwidth_rules WHERE id=? AND deleted_at IS NULL']
  ]);
  const plan = context.plan ?? (id => { const row = get('SELECT * FROM plans WHERE id=?', id); if (!row) fail('Plan not found', 404); return { ...row, service_settings: row.service_settings_json ? JSON.parse(row.service_settings_json) : null }; });
  const scopedSub = (actor, id) => { check(actor); const row = get('SELECT * FROM subscribers WHERE id=?', id); if (!row || (actor.role !== 'admin' && row.reseller_id !== actor.reseller_id)) fail('Subscriber not found', 404); return row; };
  const planZone = p => p.service_settings?.billing?.timezone || p.service_settings?.quota?.timezone || timezone;
  const dailyZone = p => context.dailyResetTimezone ? context.dailyResetTimezone() : p.service_settings?.quota?.timezone || timezone;
  // The reporting window is local, inclusive of the final minute. Peak bytes
  // are a subset of charged traffic. They never trigger a separate debit.
  let readWindow;
  function peakWindow() {
    readWindow ??= db.prepare("SELECT payload_json FROM reference_settings WHERE section='expiry'");
    const config = readWindow.get();
    return config ? JSON.parse(config.payload_json) : {};
  }
  function peakActive(time, p, {peak_from,peak_till}, resetZone, local) {
    if (!peak_from || !peak_till) return null;
    const current = local(time, resetZone ?? dailyZone(p)).minute;
    const start = minute(peak_from), end = minute(peak_till);
    return start <= end ? current >= start && current <= end : current >= start || current <= end;
  }
  const parseCounter = row => row ? { ...row, enabled: Boolean(row.enabled), subnets: JSON.parse(row.subnets_json), plan_ids: JSON.parse(row.plan_ids_json), subnets_json: undefined, plan_ids_json: undefined } : null;
  const parseQueue = row => row ? { ...row, subnets: JSON.parse(row.subnets_json), subnets_json: undefined } : null;
  const parseRule = row => row ? { id: row.id, revision: row.revision, created_at: row.created_at, updated_at: row.updated_at, ...JSON.parse(row.settings_json) } : null;
  function revision(data, previous) { if (data.revision !== undefined && numeric(data.revision, 'Revision') !== previous.revision) fail('Reload this record before saving; another edit changed it', 409); }
  const readExtras = db.prepare('SELECT revision,settings_json FROM plan_policies WHERE plan_id=?');
  function getExtras(planId, p = plan(planId)) { const row = readExtras.get(planId); return { plan_id: planId, revision: row?.revision ?? 0, settings: row ? JSON.parse(row.settings_json) : defaultPlanExtras(planZone(p)) }; }
  function validateRulePolicies(settings) {
    for (const row of all('SELECT id FROM plans')) {
      if (settings.plan_ids.length && !settings.plan_ids.includes(row.id)) continue;
      const p = plan(row.id);
      if (!p.service_settings) { if (settings.custom_attributes.length) fail('Typed Cisco bandwidth overrides must select grouped imported services only'); continue; }
      const extras = getExtras(p.id).settings;
      const stages = [p.service_settings.base, ...p.service_settings.daily_fup, ...(extras.monthly_fup.profile ? [extras.monthly_fup.profile] : [])];
      for (const stage of stages) scaleImported(stage, settings, settings.overrides.find(o => o.plan_id === p.id && o.level === stage.level) || {}, true);
    }
  }
  function networkExtras(settings) { return JSON.stringify({ monthly: settings.monthly_fup.enabled ? settings.monthly_fup.profile && Object.fromEntries(['framed_pool', 'dns_primary', 'dns_secondary', 'address_list'].map(k => [k, settings.monthly_fup.profile[k]])) : null, counters: settings.daily_counters.filter(c => c.override_address_list).map(c => [c.counter_id, c.threshold_mb, c.address_list]) }); }
  // Both group types match the same remote address. Preserve counter-first
  // order and let the index deduplicate overlapping prefixes within a group.
  const readFlowCounters = db.prepare('SELECT * FROM service_counters WHERE enabled=1 AND deleted_at IS NULL ORDER BY created_at,id');
  const readFlowQueues = db.prepare('SELECT * FROM traffic_queues WHERE deleted_at IS NULL ORDER BY created_at,id');
  const groupIndex = networkRuleReader(
    () => readFlowCounters.all().concat(readFlowQueues.all()),
    rows => compileNetworks(rows.map(row => row.plan_ids_json === undefined ? parseQueue(row) : parseCounter(row)))
  );
  // All deltas are non-negative. Validate the pending sums in JS, then
  // atomically check stored + pending in SQLite without a preceding SELECT.
  // A guarded update that changes no row aborts the entire ingest transaction.
  const writeCounterUsage = db.prepare(`INSERT INTO service_counter_usage(counter_id,subscriber_id,day,download_bytes,upload_bytes,chargeable_bytes,bypass_bytes,peak_quota_bytes)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(counter_id,subscriber_id,day) DO UPDATE SET
    download_bytes=download_bytes+excluded.download_bytes, upload_bytes=upload_bytes+excluded.upload_bytes,
    chargeable_bytes=chargeable_bytes+excluded.chargeable_bytes, bypass_bytes=bypass_bytes+excluded.bypass_bytes,
    peak_quota_bytes=service_counter_usage.peak_quota_bytes+excluded.peak_quota_bytes
    WHERE typeof(download_bytes)='integer' AND download_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.download_bytes
      AND typeof(upload_bytes)='integer' AND upload_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.upload_bytes
      AND typeof(chargeable_bytes)='integer' AND chargeable_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.chargeable_bytes
      AND typeof(bypass_bytes)='integer' AND bypass_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.bypass_bytes`);
  const writeQueueUsage = db.prepare(`INSERT INTO traffic_queue_usage VALUES(?,?,?,?,?) ON CONFLICT(queue_id,subscriber_id,day) DO UPDATE SET
    download_bytes=download_bytes+excluded.download_bytes,upload_bytes=upload_bytes+excluded.upload_bytes
    WHERE typeof(download_bytes)='integer' AND download_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.download_bytes
      AND typeof(upload_bytes)='integer' AND upload_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.upload_bytes`);
  const writeMonthlyUsage = db.prepare(`INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes,${directionColumns}) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(subscriber_id,month) DO UPDATE SET chargeable_bytes=chargeable_bytes+excluded.chargeable_bytes,${addDirections}
    WHERE typeof(chargeable_bytes)='integer' AND chargeable_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.chargeable_bytes`);
  function createFlowWrites(resetZone) {
    const counters = new Map(), queues = new Map(), months = new Map(), windows = new Map();
    // Share the same wall clock for free-time, month and peak checks across
    // plans using the same zone. This cache lasts only until flush().
    const times = new Map();
    function local(time, zone) {
      const key = zone + '|' + Math.floor(time / 60000);
      if (!times.has(key)) times.set(key, localParts(time, zone));
      return times.get(key);
    }
    function flushGroups() {
      for (const row of counters.values()) {
        if (writeCounterUsage.run(row.id, row.sub, row.day, row.down, row.up, row.charged, row.free, row.peak).changes !== 1)
          fail('Usage exceeds safe integer capacity');
      }
      for (const row of queues.values()) {
        if (writeQueueUsage.run(row.id, row.sub, row.day, row.down, row.up).changes !== 1)
          fail('Usage exceeds safe integer capacity');
      }
      counters.clear();
      queues.clear();
    }
    return {
      // Each policy schedule has minute precision. A UTC minute, unlike a
      // local clock label, also distinguishes the two sides of a DST fold.
      window(p, time, settings, rules, needsPeak) {
        const key = p.id + '|' + Math.floor(time / 60000);
        let window = windows.get(key);
        if (!window) {
          window = { free: settings.free_time.enabled && scheduledAt(settings.free_time, local(time, settings.free_time.timezone)),
            month: local(time, planZone(p)).day.slice(0, 7) };
          windows.set(key, window);
        }
        if (needsPeak && window.peak === undefined) window.peak = peakActive(time, p, rules.window, resetZone, local);
        return window;
      },
      counter(id, sub, day, down, up, charged, free, peak) {
        const key = id + '|' + sub + '|' + day;
        let row = counters.get(key);
        if (!row) {
          row = { id, sub, day, down: 0, up: 0, charged: 0, free: 0, peak: 0 };
          counters.set(key, row);
        }
        row.down = safeSum(row.down, down);
        row.up = safeSum(row.up, up);
        row.charged = safeSum(row.charged, charged);
        row.free = safeSum(row.free, free);
        // The upsert adds this delta to the stored peak. A disabled peak
        // window leaves the entire measurement unknown, including later data.
        row.peak = peak === null || row.peak === null ? null : safeSum(row.peak, peak);
        // Bound memory for exceptionally broad, overlapping groups.
        if (counters.size + queues.size >= 4096) flushGroups();
      },
      queue(id, sub, day, down, up) {
        const key = id + '|' + sub + '|' + day;
        let row = queues.get(key);
        if (!row) {
          row = { id, sub, day, down: 0, up: 0 };
          queues.set(key, row);
        }
        row.down = safeSum(row.down, down);
        row.up = safeSum(row.up, up);
        if (counters.size + queues.size >= 4096) flushGroups();
      },
      month(sub, month, direction, charged, free) {
        const key = sub + '|' + month;
        let row = months.get(key);
        if (!row) {
          row = { sub, month, charged: 0 };
          months.set(key, row);
        }
        row.charged = safeSum(row.charged, charged, 'Monthly usage');
        row.directions = addDirectionValues(row.directions, direction, charged, free);
      },
      flush() {
        flushGroups();
        for (const row of months.values()) {
          if (writeMonthlyUsage.run(row.sub, row.month, row.charged, ...row.directions).changes !== 1)
            fail('Monthly usage exceeds safe integer capacity');
        }
        months.clear();
        windows.clear();
        times.clear();
      }
    };
  }
  const readRules = () => all('SELECT * FROM bandwidth_rules WHERE deleted_at IS NULL ORDER BY position,id').map(parseRule);
  const forPlan = (rule, p) => rule.enabled && (!rule.plan_ids.length || rule.plan_ids.includes(p.id));
  // Scope this snapshot to a single synchronous reconciliation transaction.
  // Nothing here survives into the next accounting event, worker notification
  // or periodic sweep. In particular, usage and credits are never memoized.
  function reconciliationBatch(time = now()) {
    const plans = new WeakMap(), days = new Map(), schedules = new Map();
    let resetZone, rules;
    function dateAt(z) {
      if (!days.has(z)) days.set(z, policyDay(time, z));
      return days.get(z);
    }
    function active(rule) {
      if (!schedules.has(rule)) schedules.set(rule, scheduleActive(rule, time));
      return schedules.get(rule);
    }
    function snapshot(p) {
      if (plans.has(p)) return plans.get(p);
      const settings = getExtras(p.id, p).settings;
      const zone = context.dailyResetTimezone ? (resetZone ??= context.dailyResetTimezone()) : dailyZone(p);
      const day = dateAt(zone);
      const month = settings.monthly_fup.enabled ? dateAt(planZone(p)).slice(0, 7) : undefined;
      const byReseller = new Map(), rates = new Map();
      let applicable, scoped;
      function rulesFor(resellerId) {
        if (!applicable) {
          rules ??= readRules();
          applicable = rules.filter(rule => forPlan(rule, p));
          scoped = applicable.some(rule => rule.excluded_reseller_ids.length);
        }
        const key = scoped ? resellerId : null;
        if (!byReseller.has(key)) {
          byReseller.set(key, applicable.filter(rule => !rule.excluded_reseller_ids.includes(resellerId) && active(rule)));
        }
        return byReseller.get(key);
      }
      // Reuse a wire encoding only for an identical NAS profile and FUP
      // stage. Select the stage again for every user's credit-adjusted total.
      function rate(used, profile) {
        if (!rates.has(profile)) rates.set(profile, new Map());
        const stages = rates.get(profile);
        const stage = p.service_settings ? selectImportedStage(p.service_settings, used) : null;
        const key = stage ?? (p.daily_quota_bytes > 0 && used >= p.daily_quota_bytes);
        if (!stages.has(key)) {
          stages.set(key, { base: buildRatePolicy(p, used, profile), stage, daily: new Map(), monthly: new Map() });
        }
        return stages.get(key);
      }
      const state = { settings, zone, day, month, rate, rulesFor };
      plans.set(p, state);
      return state;
    }
    return {
      day: p => snapshot(p).day,
      effectivePolicy: input => api.effectivePolicy({ ...input, now: time }, snapshot(input.plan))
    };
  }
  const api = {
    createFlowWrites, reconciliationBatch,
    listCounters(actor) { check(actor); return all('SELECT * FROM service_counters WHERE deleted_at IS NULL ORDER BY created_at,id').map(parseCounter); },
    createCounter(actor, data) {
      check(actor, !context.hasGrant?.(actor,'manage_counters')); const name = text(data.name, 'Counter name'), nets = subnets(data.subnets), action = data.action ?? 'statistics'; if (!['statistics', 'bypass'].includes(action)) fail('Counter action must be statistics or bypass');
      const enabled = bool(data.enabled, true), free = numeric(data.free_percent ?? 100, 'Free percentage', 0, 100), plans = ids(data.plan_ids ?? [], 'Plan IDs'); for (const id of plans) if (!exists('plans', id)) fail('Counter refers to an unknown plan');
      const id = randomUUID(); tx(() => { run('INSERT INTO service_counters(id,name,subnets_json,action,enabled,free_percent,plan_ids_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)', id, name, JSON.stringify(nets), action, Number(enabled), free, JSON.stringify(plans), 0, iso(), iso()); audit(actor, 'Counter created', name); }); return parseCounter(get('SELECT * FROM service_counters WHERE id=?', id));
    },
    updateCounter(actor, id, data) {
      check(actor, !context.hasGrant?.(actor,'manage_counters')); const before = parseCounter(get('SELECT * FROM service_counters WHERE id=? AND deleted_at IS NULL', id)); if (!before) fail('Counter not found', 404); revision(data, before);
      const merged = { ...before, ...data }, name = text(merged.name, 'Counter name'), nets = subnets(merged.subnets), action = merged.action; if (!['statistics', 'bypass'].includes(action)) fail('Counter action must be statistics or bypass');
      const enabled = bool(merged.enabled), free = numeric(merged.free_percent, 'Free percentage', 0, 100), plans = ids(merged.plan_ids, 'Plan IDs'); for (const planId of plans) if (!exists('plans', planId)) fail('Counter refers to an unknown plan');
      tx(() => { revision({ revision: before.revision }, get('SELECT revision FROM service_counters WHERE id=?', id)); run('UPDATE service_counters SET name=?,subnets_json=?,action=?,enabled=?,free_percent=?,plan_ids_json=?,revision=revision+1,updated_at=? WHERE id=?', name, JSON.stringify(nets), action, Number(enabled), free, JSON.stringify(plans), iso(), id); audit(actor, 'Counter updated', name); }); return parseCounter(get('SELECT * FROM service_counters WHERE id=?', id));
    },
    deleteCounter(actor, id) { check(actor, !context.hasGrant?.(actor,'manage_counters')); const row = get('SELECT * FROM service_counters WHERE id=? AND deleted_at IS NULL', id); if (!row) fail('Counter not found', 404); for (const p of all('SELECT settings_json FROM plan_policies')) if (JSON.parse(p.settings_json).daily_counters.some(c => c.counter_id === id)) fail('Remove this counter from service policies before deleting it', 409); tx(() => { run('UPDATE service_counters SET deleted_at=?,enabled=0,updated_at=?,revision=revision+1 WHERE id=?', iso(), iso(), id); audit(actor, 'Counter deleted', row.name); }); return { deleted: true }; },
    listTrafficQueues(actor) { check(actor); return all('SELECT * FROM traffic_queues WHERE deleted_at IS NULL ORDER BY created_at,id').map(parseQueue); },
    createTrafficQueue(actor, data) { check(actor, !context.hasGrant?.(actor,'manage_traffic_queues')); const id = randomUUID(), name = queueName(data.name), nets = subnets(data.subnets); tx(() => { run('INSERT INTO traffic_queues(id,name,subnets_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?)', id, name, JSON.stringify(nets), 0, iso(), iso()); audit(actor, 'Traffic group created', name); }); return parseQueue(get('SELECT * FROM traffic_queues WHERE id=?', id)); },
    updateTrafficQueue(actor, id, data) { check(actor, !context.hasGrant?.(actor,'manage_traffic_queues')); const before = parseQueue(get('SELECT * FROM traffic_queues WHERE id=? AND deleted_at IS NULL', id)); if (!before) fail('Traffic group not found', 404); revision(data, before); const m = { ...before, ...data }, name = queueName(m.name), nets = subnets(m.subnets); tx(() => { revision({ revision: before.revision }, get('SELECT revision FROM traffic_queues WHERE id=?', id)); run('UPDATE traffic_queues SET name=?,subnets_json=?,revision=revision+1,updated_at=? WHERE id=?', name, JSON.stringify(nets), iso(), id); audit(actor, 'Traffic group updated', name); }); return parseQueue(get('SELECT * FROM traffic_queues WHERE id=?', id)); },
    deleteTrafficQueue(actor, id) { check(actor, !context.hasGrant?.(actor,'manage_traffic_queues')); const row = get('SELECT name FROM traffic_queues WHERE id=? AND deleted_at IS NULL', id); if (!row) fail('Traffic group not found', 404); tx(() => { run('UPDATE traffic_queues SET deleted_at=?,updated_at=?,revision=revision+1 WHERE id=?', iso(), iso(), id); audit(actor, 'Traffic group deleted', row.name); }); return { deleted: true }; },
    listBandwidthRules(actor) { check(actor); return all('SELECT * FROM bandwidth_rules WHERE deleted_at IS NULL ORDER BY position,id').map(parseRule); },
    createBandwidthRule(actor, data) { check(actor, !context.hasGrant?.(actor,'manage_bandwidth_rules')); const settings = normalizedRule(data, timezone, exists), id = randomUUID(); validateRulePolicies(settings); tx(() => { const position = (get('SELECT max(position) n FROM bandwidth_rules')?.n ?? 0) + 1; run('INSERT INTO bandwidth_rules(id,name,settings_json,revision,created_at,updated_at,position) VALUES(?,?,?,?,?,?,?)', id, settings.name, JSON.stringify(settings), 0, iso(), iso(), position); audit(actor, 'Bandwidth rule created', settings.name); }); return parseRule(get('SELECT * FROM bandwidth_rules WHERE id=?', id)); },
    updateBandwidthRule(actor, id, data) { check(actor, !context.hasGrant?.(actor,'manage_bandwidth_rules')); const before = parseRule(get('SELECT * FROM bandwidth_rules WHERE id=? AND deleted_at IS NULL', id)); if (!before) fail('Bandwidth rule not found', 404); revision(data, before); const settings = normalizedRule({ ...before, ...data }, timezone, exists); validateRulePolicies(settings); tx(() => { revision({ revision: before.revision }, get('SELECT revision FROM bandwidth_rules WHERE id=?', id)); run('UPDATE bandwidth_rules SET name=?,settings_json=?,revision=revision+1,updated_at=? WHERE id=?', settings.name, JSON.stringify(settings), iso(), id); audit(actor, 'Bandwidth rule updated', settings.name); }); return parseRule(get('SELECT * FROM bandwidth_rules WHERE id=?', id)); },
    deleteBandwidthRule(actor, id) { check(actor, !context.hasGrant?.(actor,'manage_bandwidth_rules')); const row = get('SELECT name FROM bandwidth_rules WHERE id=? AND deleted_at IS NULL', id); if (!row) fail('Bandwidth rule not found', 404); tx(() => { run('UPDATE bandwidth_rules SET deleted_at=?,updated_at=?,revision=revision+1 WHERE id=?', iso(), iso(), id); audit(actor, 'Bandwidth rule deleted', row.name); }); return { deleted: true }; },
    getPlanExtras(actor, planId) { check(actor); return getExtras(planId); },
    updatePlanExtras(actor, planId, data) {
      check(actor, !context.hasGrant?.(actor,'manage_services')); const p = plan(planId), before = getExtras(planId); if (data.revision === undefined) fail('Load the service extras before saving; a revision is required', 428); revision(data, before);
      const settings = normalizeExtras(p, data.settings, timezone, exists, billingCurrency(), quotaBytesPerMb()), changedNetwork = networkExtras(before.settings) !== networkExtras(settings); api.validatePlanPolicies(p, settings);
      tx(() => { revision({ revision: before.revision }, get('SELECT revision FROM plan_policies WHERE plan_id=?', planId) ?? { revision: 0 }); run('INSERT INTO plan_policies VALUES(?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET revision=excluded.revision,settings_json=excluded.settings_json,updated_at=excluded.updated_at', planId, before.revision + 1, JSON.stringify(settings), iso()); if (changedNetwork) run(`UPDATE sessions SET force_disconnect=1 WHERE ended_at IS NULL AND ${context.activeNasSession?.('sessions')??'1=1'} AND subscriber_id IN (SELECT id FROM subscribers WHERE plan_id=?)`, planId); audit(actor, 'Service quota settings updated', p.name); }); return getExtras(planId);
    },
    listCounterUsage(actor, query = {}) { return stats(actor, query, 'service_counter_usage', 'service_counters', 'counter_id'); },
    listTrafficQueueUsage(actor, query = {}) { return stats(actor, query, 'traffic_queue_usage', 'traffic_queues', 'queue_id'); },
    validatePlanPolicies(p, extraSettings) {
      const extras = extraSettings ?? (p.id && exists('plans', p.id) ? getExtras(p.id).settings : defaultPlanExtras(planZone(p)));
      for (const rule of all('SELECT * FROM bandwidth_rules WHERE deleted_at IS NULL ORDER BY position,id').map(parseRule)) {
        if (rule.plan_ids.length && !rule.plan_ids.includes(p.id)) continue;
        if (!p.service_settings) { if (rule.custom_attributes.length) fail('Existing typed Cisco bandwidth rules require a grouped imported service'); continue; }
        for (const stage of [p.service_settings.base, ...p.service_settings.daily_fup, ...(extras.monthly_fup.profile ? [extras.monthly_fup.profile] : [])]) scaleImported(stage, rule, rule.overrides.find(o => o.plan_id === p.id && o.level === stage.level) || {}, true);
      }
      return true;
    },
    flowRules() {
      // The caller creates a new rules snapshot in each ingest transaction.
      // Keep parsed plan settings no longer than that same snapshot.
      const extras = new Map(), groups = groupIndex();
      return {
        groups,
        counters: remote => groups(remote).filter(group => group.plan_ids !== undefined),
        queues: remote => groups(remote).filter(group => group.plan_ids === undefined),
        settings(p) {
          if (!extras.has(p.id)) extras.set(p.id, getExtras(p.id, p).settings);
          return extras.get(p.id);
        },
        window:peakWindow()
      };
    },
    onFlow(input, rules = api.flowRules(), pending) {
      // The collector passes a writer in an existing transaction. Standalone
      // calls must also roll back earlier deltas if a later guard fails.
      if (!pending && !db.isTransaction) return tx(() => {
        const writes = createFlowWrites();
        const result = api.onFlow(input, rules, writes);
        writes.flush();
        return result;
      });
      const sub = input.sub ?? get('SELECT * FROM subscribers WHERE id=?', input.subscriber_id); if (!sub) fail('Flow subscriber not found', 404);
      const p = input.plan ?? plan(sub.plan_id), time = typeof input.time === 'number' ? input.time : Date.parse(input.ended_at), day = input.day ?? policyDay(time, dailyZone(p));
      if (!Number.isFinite(time)) fail('Flow end time is invalid');
      const bytes = numeric(input.bytes, 'Flow bytes', 0, 1000000000000000), direction = input.direction; if (!['download', 'upload'].includes(direction)) fail('Flow direction must be download or upload');
      const remote = normalizeIp(input.remote_ip), settings = rules.settings(p);
      // The trusted per-NAS switch disables quota counters, including the raw
      // byte thresholds used by daily address-list policies. Ordinary subnet
      // bypass still records counter measurements when the switch is enabled.
      const groups = rules.groups(remote);
      const counters = input.counters_enabled === false || !groups.length ? [] :
        groups.filter(c => c.plan_ids !== undefined && (!c.plan_ids.length || c.plan_ids.includes(p.id)));
      let chargePercent = input.counters_enabled===false||input.base_bypass ? 0 : 100;
      for (const counter of counters) if (counter.action === 'bypass') chargePercent = Math.min(chargePercent, 100 - counter.free_percent);
      const networkPercent = chargePercent;
      const writes = pending ?? createFlowWrites();
      const window = writes.window(p, time, settings, rules, counters.length > 0);
      if (window.free) chargePercent = Math.min(chargePercent, settings.free_time[`${direction}_percent`]);
      const charged = chargeAtPercent(bytes, chargePercent), excluded = bytes - charged;
      const peak = window.peak == null ? null : window.peak ? charged : 0;
      const down = direction === 'download' ? bytes : 0, up = direction === 'upload' ? bytes : 0;
      for (const counter of counters) {
        writes.counter(counter.id, sub.id, day, down, up, charged, excluded, peak);
      }
      for (const group of groups) {
        if (group.plan_ids === undefined) writes.queue(group.id, sub.id, day, down, up);
      }
      const month = window.month;
      writes.month(sub.id, month, direction, charged, excluded);
      if (!pending) writes.flush();
      if (input.split_usage === true) {
        // Give subnet/counter bypass priority. Only the further reduction
        // after per-record rounding belongs to the free-time window.
        const afterNetwork = networkPercent === chargePercent ? charged :
          networkPercent === 100 ? bytes : chargeAtPercent(bytes, networkPercent);
        return { chargeable_bytes: charged, bypass_bytes: excluded, month,
          free_time_bytes: afterNetwork - charged, network_bypass_bytes: bytes - afterNetwork };
      }
      return { chargeable_bytes: charged, bypass_bytes: excluded };
    },
    getRefillCredits(subscriberId, day, planId) { const rows = all(`SELECT quota_bytes FROM policy_refill_credits WHERE subscriber_id=? AND day=?${planId ? ' AND plan_id=?' : ''}`, subscriberId, day, ...(planId ? [planId] : [])); const paid=rows.reduce((sum, row) => safeSum(sum, row.quota_bytes, 'Refill credits'), 0);return safeSum(paid,context.manualDailyCredit?.(subscriberId,day,planId)??0,'Quota credits'); },
    refillQuote(actor, subscriberId, data) { const sub = scopedSub(actor, subscriberId), p = plan(sub.plan_id), settings = getExtras(p.id).settings, refill = settings.refills.find(r => r.id === data.refill_id && r.enabled); if (!refill) fail('Enabled refill package not found', 404); if (sub.status !== 'active' || !sub.valid_until || Date.parse(sub.valid_until) <= now()) fail('A refill requires active paid service', 409); const quota = refill.quota_mb * quotaBytesPerMb(); if (!Number.isSafeInteger(quota)) fail('The refill quota cannot be represented exactly with the current quota unit'); return { kind: 'refill', resource_id: refill.id, plan_id: p.id, plan_name: `${p.name} · ${refill.name}`, amount_cents: refill.price_cents, currency: billingCurrency(), cycle_days: 0, resource_snapshot: { refill_id: refill.id, plan_id: p.id, quota_bytes: quota } }; },
    completeRefill(invoice, sub) { const existing = get('SELECT day,quota_bytes,subscriber_id FROM policy_refill_credits WHERE invoice_id=?', invoice.id); if (existing) { if (existing.subscriber_id !== sub.id) fail('Refill invoice belongs to another subscriber', 409); return { day: existing.day, quota_bytes: existing.quota_bytes }; } const snapshot = invoice.resource_snapshot ?? JSON.parse(invoice.resource_snapshot_json || '{}'), p = plan(sub.plan_id); if (invoice.kind !== 'refill' || snapshot.plan_id !== p.id || invoice.subscriber_id !== sub.id) fail('Refill invoice no longer matches this subscriber service', 409); if (sub.status !== 'active' || !sub.valid_until || Date.parse(sub.valid_until) <= now()) fail('A refill requires active paid service', 409); const quota = numeric(snapshot.quota_bytes, 'Refill quota', 1), day = policyDay(now(), dailyZone(p)); const before = api.getRefillCredits(sub.id, day, p.id); safeSum(before, quota, 'Refill credits'); run('INSERT OR IGNORE INTO policy_refill_credits VALUES(?,?,?,?,?,?)', invoice.id, sub.id, p.id, day, quota, iso()); return { day, quota_bytes: quota }; },
    onAccounting(input) {
      const sub = get('SELECT id,plan_id FROM subscribers WHERE id=?', input.subscriber_id); if (!sub) fail('Accounting subscriber not found', 404);
      const sessionId = text(input.session_id, 'Accounting policy session', 256), seconds = numeric(input.session_time, 'Accounting elapsed seconds', 0, 315360000), event = typeof input.event_at === 'number' ? input.event_at : Date.parse(input.event_at);
      if (!Number.isFinite(event)) fail('Accounting event time is invalid');
      const old = get('SELECT last_seconds,last_event FROM policy_accounting_time WHERE subscriber_id=? AND session_id=?', sub.id, sessionId);
      if (old && (seconds < old.last_seconds || event < Date.parse(old.last_event))) return;
      const stamp = iso(event);
      if (old && seconds === old.last_seconds && stamp === old.last_event) return;
      // The service uses the global reset zone. Do not read and parse a
      // complete shaping profile just to split accounting time at midnight.
      const delta = seconds - (old?.last_seconds ?? 0);
      const z = context.dailyResetTimezone ? context.dailyResetTimezone() : dailyZone(plan(sub.plan_id));
      // The core accepts accounting from the last 48h. Retain at most that
      // history plus today's boundary when a first interim has huge uptime.
      let cursor = Math.max(event - delta * 1000, event - 3 * 86400000);
      while (cursor < event) {
        const day = policyDay(cursor, z); let low = Math.floor(cursor / 1000) + 1, high = Math.ceil(Math.min(event, cursor + 48 * 3600000) / 1000);
        if (policyDay(high * 1000, z) !== day) { while (low < high) { const mid = Math.floor((low + high) / 2); if (policyDay(mid * 1000, z) === day) low = mid + 1; else high = mid; } } else low = high;
        const end = Math.min(event, low * 1000), amount = Math.max(0, Math.floor((end - cursor) / 1000)), used = get('SELECT used_seconds FROM policy_daily_time WHERE subscriber_id=? AND day=?', sub.id, day)?.used_seconds ?? 0;
        if (amount) run('INSERT INTO policy_daily_time VALUES(?,?,?) ON CONFLICT(subscriber_id,day) DO UPDATE SET used_seconds=excluded.used_seconds', sub.id, day, safeSum(used, amount, 'Daily online time'));
        cursor = end;
      }
      run('INSERT INTO policy_accounting_time VALUES(?,?,?,?) ON CONFLICT(subscriber_id,session_id) DO UPDATE SET last_seconds=excluded.last_seconds,last_event=excluded.last_event', sub.id, sessionId, seconds, stamp);
    },
    authorizeLimits({ sub, plan: p, now: time = now() }, settings = getExtras(p.id, p).settings, snapshot) {
      const quota = settings.time_quota; if (quota.mode !== 'static' || !quota.daily_minutes) return { allowed: true };
      const zone = snapshot?.zone ?? dailyZone(p), day = snapshot?.day ?? policyDay(time, zone); let used = get('SELECT used_seconds FROM policy_daily_time WHERE subscriber_id=? AND day=?', sub.id, day)?.used_seconds ?? 0;
      for (const session of all(`SELECT last_event FROM sessions WHERE subscriber_id=? AND ended_at IS NULL AND ${context.activeNasSession?.('sessions')??'1=1'} AND last_seen>?`, sub.id, iso(time - 180000))) {
        const since = Date.parse(session.last_event); if (since > time) continue;
        // Count the unreported portion only in the current policy day.
        let start = since; if (policyDay(since, zone) !== day) { let low = since, high = time; while (high - low > 1000) { const mid = Math.floor((low + high) / 2); if (policyDay(mid, zone) === day) high = mid; else low = mid; } start = high; }
        used += Math.max(0, Math.floor((time - start) / 1000));
      }
      const remaining = Math.max(0, Math.floor(quota.daily_minutes * 60 - used)); return { allowed: remaining > 0, session_timeout: remaining, used_seconds: used };
    },
    monthlyFupActive({ sub, plan: p, now: time = now() }, settings = getExtras(p.id, p).settings, snapshot) {
      const quota = settings.monthly_fup;
      if (!quota.enabled) return false;
      const month = snapshot?.month ?? policyDay(time, planZone(p)).slice(0, 7);
      const measured = get('SELECT chargeable_bytes FROM policy_monthly_usage WHERE subscriber_id=? AND month=?', sub.id, month)?.chargeable_bytes ?? 0;
      const used=context.monthlyChargeable?.(sub.id,month,p.id,measured)??measured;
      return used >= quota.threshold_gb * 1000000000;
    },
    effectivePolicy({ sub, plan: p, used_bytes, policy, rate_profile, now: time = now() }, snapshot) {
      // Reconciliation has always validated the raw stage before applying
      // credits or limits. Keep that check even when credits change the tier.
      const raw = snapshot?.rate(used_bytes, rate_profile);
      const settings = snapshot?.settings ?? getExtras(p.id, p).settings;
      if (!api.authorizeLimits({ sub, plan: p, now: time }, settings, snapshot).allowed) return 'disconnect';
      const day = snapshot?.day ?? policyDay(time, dailyZone(p)), credit = api.getRefillCredits(sub.id, day, p.id), effectiveUsed = Math.max(0, used_bytes - credit);
      const selected = credit ? snapshot?.rate(effectiveUsed, rate_profile) : raw;
      const monthly = api.monthlyFupActive({ sub, plan: p, now: time }, settings, snapshot);
      const rules = snapshot ? snapshot.rulesFor(sub.reseller_id) :
        readRules().filter(rule => forPlan(rule, p) && !rule.excluded_reseller_ids.includes(sub.reseller_id) && scheduleActive(rule, time));
      // The ordered rule list identifies the applicable reseller exclusions.
      // Counter-specific attributes are applied per subscriber after this step.
      const cache = selected && (monthly ? selected.monthly : selected.daily);
      let result = cache?.get(rules);
      if (result === undefined) {
        result = selected?.base ?? (credit ? null : policy) ?? buildRatePolicy(p, effectiveUsed, rate_profile);
        // scaleImported makes a private copy only when a rule changes a stage.
        let stage = selected ? selected.stage : p.service_settings ? selectImportedStage(p.service_settings, effectiveUsed) : null;
        if (monthly) {
          if (p.service_settings) { stage = settings.monthly_fup.profile; result = serializeStage(stage); }
          else { const m = settings.monthly_fup.profile; result = buildRatePolicy({ ...p, daily_quota_bytes: 0, down_kbps: m.download_kbps, up_kbps: m.upload_kbps, international_kbps: m.international_kbps }, 0, rate_profile); }
        }
        for (const rule of rules) {
          const level = stage?.level ?? (p.daily_quota_bytes > 0 && effectiveUsed >= p.daily_quota_bytes ? 1 : 0), override = rule.overrides.find(o => o.plan_id === p.id && o.level === level) || {};
          if (stage) { stage = scaleImported(stage, rule, override); result = serializeStage(stage); }
          else {
            const fields = basePolicyFields(result), [down, up] = fields.rate.split('/').map(Number), ratio = (override.percent ?? rule.percent) / 100;
            const change = (old, fixed, max = 100000000) => Math.max(rate_profile === 'dashboard-split' ? 64 : 1, Math.min(max, Math.round(rule.mode === 'percent' ? old * ratio : fixed)));
            const d = change(down, override.download_kbps ?? rule.download_kbps, rate_profile === 'dashboard-split' ? 1000000 : 100000000), u = rule.download_only ? up : change(up, override.upload_kbps ?? rule.upload_kbps);
            result = rate_profile === 'dashboard-split' ? `split:${d}/${u}/${change(fields.international_kbps ?? down, override.download_kbps ?? rule.download_kbps, 1000000)}` : `rate:${d}/${u}`;
            if (rule.custom_attributes.length) fail('Typed Cisco bandwidth overrides require a grouped imported service');
          }
        }
        cache?.set(rules, result);
      }
      let address;
      for (const counter of settings.daily_counters) if (counter.override_address_list) { const usage = get('SELECT download_bytes,upload_bytes FROM service_counter_usage WHERE counter_id=? AND subscriber_id=? AND day=?', counter.counter_id, sub.id, day); if (usage && usage.download_bytes + usage.upload_bytes >= counter.threshold_mb * (p.service_settings?.quota?.bytes_per_mb || 1000000)) address = counter.address_list; }
      if (address !== undefined) result = 'managed:' + JSON.stringify({ base_policy: result, address_list: address });
      return result;
    },
  };
  function stats(actor, query, table, resource, idKey) {
    if(!(table==='service_counter_usage'&&resource==='service_counters'&&idKey==='counter_id')&&
       !(table==='traffic_queue_usage'&&resource==='traffic_queues'&&idKey==='queue_id'))throw new TypeError('Unknown statistics source');
    check(actor); const day = query.day ?? policyDay(now(), context.dailyResetTimezone ? context.dailyResetTimezone() : timezone); if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail('Statistics day must use YYYY-MM-DD');
    if (query.subscriber_id) scopedSub(actor, query.subscriber_id);
    const args = [day], clauses = ['u.day=?']; if (actor.role !== 'admin') { clauses.push('s.reseller_id=?'); args.push(actor.reseller_id); }
    if (query.subscriber_id) { clauses.push('u.subscriber_id=?'); args.push(query.subscriber_id); }
    if (query[idKey]) { clauses.push(`u.${idKey}=?`); args.push(query[idKey]); }
    return all(`SELECT u.*,s.username,s.name subscriber_name,s.reseller_id,r.name FROM ${table} u JOIN subscribers s ON s.id=u.subscriber_id JOIN ${resource} r ON r.id=u.${idKey} WHERE ${clauses.join(' AND ')} ORDER BY r.name,s.username LIMIT 10000`, ...args).map(row => ({ ...row, total_bytes: safeSum(row.download_bytes, row.upload_bytes) }));
  }
  return api;
}
