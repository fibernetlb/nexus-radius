import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { normalizeIp } from './ip.mjs';

const error = message => { throw Object.assign(new Error(message), { status: 400 }); };
const clone = value => JSON.parse(JSON.stringify(value));
export const IMPORTED_SERVICE_GROUPS = Object.freeze([
  ['Unlimited',1120],['Real',1220],['WhatsApp',1320],['FBCache',1420],['GGCache',1520],
  ['Akamai',1620],['Media',1720],['Cache',1820],['Online',1920]
].map(Object.freeze));
const groups = Object.fromEntries(IMPORTED_SERVICE_GROUPS);
const shapingNames = new Set(['Mikrotik-Rate-Limit', 'Cisco-AVPair']);
const replyNames = new Set([...shapingNames, 'Framed-Pool', 'MS-Primary-DNS-Server', 'MS-Secondary-DNS-Server', 'Mikrotik-Address-List']);
const protectedKeys = /^(password|secret|token|access|refresh|resellers|counters|drafts|receipts)$/i;

function safeSnapshot(value) {
  if (Array.isArray(value)) return value.map(safeSnapshot);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !protectedKeys.test(key)).map(([key, v]) => [key, safeSnapshot(v)]));
  return value;
}
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
function string(value, label, max = 160, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || Buffer.byteLength(value) > max || /[\u0000-\u001f\u007f]/.test(value) || /[%$]\{/.test(value)) error(`${label} must be printable text without expansions, at most ${max} bytes`);
  return value;
}
function number(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const result = Number(value);
  if (!Number.isFinite(result) || result < min || result > max) error(`${label} is outside its supported range`);
  return result;
}
function integer(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const result = number(value, label, min, max);
  if (!Number.isSafeInteger(result)) error(`${label} must be a safe integer`);
  return result;
}
function boolean(value, label) {
  if (![true, false, 0, 1, '0', '1', 'true', 'false'].includes(value)) error(`${label} must be a boolean`);
  return [true, 1, '1', 'true'].includes(value);
}
function rate(value, label, { allowZero = false } = {}) {
  const match = /^(\d+)k$/.exec(String(value));
  if (!match) error(`${label} must use integer Kbit/s with suffix k`);
  const result = integer(match[1], label, allowZero ? 0 : 64, 1000000);
  if (result > 0 && result < 64) error(`${label} must be zero or at least 64 Kbit/s`);
  return result;
}
function pair(value, label) {
  const values = String(value).split('/');
  if (values.length !== 2) error(`${label} must contain upload/download rates`);
  const upload = rate(values[0], `${label} upload`, { allowZero: true }), download = rate(values[1], `${label} download`);
  if (upload !== 0) error('The installed dashboard split profile requires unlimited upload (0k)');
  return { upload, download, text: `${upload}k/${download}k` };
}
const groupId = key => Object.hasOwn(groups, key) ? groups[key] : (/^\d+$/.test(key) && Object.values(groups).includes(Number(key)) ? Number(key) : null);

// Editor-only plans for unregistered groups never become wire attributes.
function editorProfileSettings(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'groups') || !Array.isArray(value.groups) || value.groups.length > 32) error('Pending profile settings must contain at most 32 groups');
  const ids = new Set(), names = new Set(), reserved = new Set([...Object.keys(groups), 'CDN', 'International', 'Billing and validity', 'Daily quota', 'Base profile', 'Manage FUP profiles', 'Grouped profiles'].map(name => name.toLowerCase()));
  const pendingRate = (value, label, allowZero = false) => {
    if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value))) error(`${label} must be a whole number`);
    const amount = integer(value, label, allowZero ? 0 : 64, 1000000);
    if (amount > 0 && amount < 64) error(`${label} must be zero or at least 64 Kbit/s`);
    return amount;
  };
  const pending = value.groups.map(group => {
    if (!group || typeof group !== 'object' || Array.isArray(group) || Object.keys(group).some(key => !['id', 'name', 'speed_kbps', 'flow_kbps', 'queue'].includes(key))) error('Unsupported pending group setting');
    if (typeof group.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(group.id) || ids.has(group.id.toLowerCase())) error('Pending group IDs must be unique safe local identifiers');
    const name = string(group.name, 'Pending group name', 120).trim(), normalizedName = name.toLowerCase();
    if (reserved.has(normalizedName) || /^fup profile \d+$/i.test(name) || names.has(normalizedName)) error('Pending group names must be unique and must not use a registered group, shared category or settings tab name');
    ids.add(group.id.toLowerCase()); names.add(normalizedName);
    const speed_kbps = pendingRate(group.speed_kbps, 'Pending group speed', true);
    const flow_kbps = group.flow_kbps === undefined || group.flow_kbps === null || group.flow_kbps === '' ? null : pendingRate(group.flow_kbps, 'Pending group flow cap');
    if (flow_kbps !== null && speed_kbps > 0 && flow_kbps > speed_kbps) error('Pending group flow cap exceeds its group speed');
    const queue = group.queue ?? '';
    if (!['', 'fq_codel', 'cake'].includes(queue)) error('Unsupported pending group queue');
    return { id: group.id, name, speed_kbps, flow_kbps, queue };
  });
  return pending.length ? { groups: pending } : undefined;
}

function parseCisco(value) {
  const [family, ...entries] = value.split(';');
  if (!['QOS', 'QOS-FLOW', 'QOS-CDN', 'QOS-CDN-MEMBERS', 'QOS-INTERNATIONAL', 'QOS-INTERNATIONAL-MEMBERS', 'QOS-QUEUE'].includes(family) || !entries.length) error('Unsupported Cisco QoS attribute family');
  const result = {};
  for (const entry of entries) {
    const match = /^([A-Za-z][A-Za-z0-9_]*|\d+)=([^=;]+)$/.exec(entry);
    if (!match || Object.hasOwn(result, match[1])) error('Malformed or duplicate Cisco QoS entry');
    const [, key, raw] = match;
    if (family === 'QOS-CDN' || family === 'QOS-INTERNATIONAL') {
      if (key !== 'total') error('QoS category must contain a total rate');
      result[key] = rate(raw, 'Category rate');
    } else {
      const id = groupId(key);
      if (!id || id < 1 || id > 65535) error('Unknown or unsupported QoS group');
      if (family.endsWith('-MEMBERS')) result[key] = integer(raw, 'Category membership', 0, 1);
      else if (family === 'QOS-QUEUE') {
        if (!['fq_codel', 'cake'].includes(raw)) error('Unsupported QoS queue discipline');
        result[key] = raw;
      } else result[key] = rate(raw, 'QoS group rate', { allowZero: family === 'QOS' && (id === 1120 || id >= 2020) });
    }
  }
  return { family, entries: result };
}

// Imported policy data is a typed, bounded allowlist, never a raw RADIUS program.
export function validateImportedRadiusAttributes(attributes, { shapingOnly = false } = {}) {
  if (!Array.isArray(attributes) || !attributes.length || attributes.length > 64) error('Imported RADIUS policy must contain 1 to 64 attributes');
  let mikrotik = 0;
  const seenNetwork = new Set(), qos = new Map(), flows = new Map(), families = new Set(), otherEntries = new Map();
  const out = attributes.map(attribute => {
    if (!attribute || typeof attribute !== 'object' || !(shapingOnly ? shapingNames : replyNames).has(attribute.name)) error('Unsupported imported RADIUS attribute');
    const max = attribute.name === 'Framed-Pool' ? 253 : 247;
    const value = string(attribute.value, attribute.name, max);
    if (attribute.name === 'Mikrotik-Rate-Limit') { mikrotik++; pair(value, 'Mikrotik-Rate-Limit'); }
    else if (attribute.name === 'Cisco-AVPair') {
      const parsed = parseCisco(value); families.add(parsed.family);
      if (parsed.family === 'QOS' || parsed.family === 'QOS-FLOW') for (const [key, rate] of Object.entries(parsed.entries)) {
        const target = parsed.family === 'QOS' ? qos : flows, id = groupId(key);
        if (target.has(id)) error('Duplicate QoS group across imported attributes');
        target.set(id, rate);
      }
      else {
        const seen = otherEntries.get(parsed.family) ?? new Set();
        for (const key of Object.keys(parsed.entries)) {
          const canonicalKey = key === 'total' ? key : groupId(key);
          if (seen.has(canonicalKey)) error('Duplicate category or queue setting across imported attributes');
          seen.add(canonicalKey);
        }
        otherEntries.set(parsed.family, seen);
      }
    } else {
      if (seenNetwork.has(attribute.name)) error('Duplicate imported network attribute');
      seenNetwork.add(attribute.name);
      if (attribute.name.includes('DNS') && isIP(value) !== 4) error('Imported DNS server must be an IPv4 address');
    }
    return { name: attribute.name, value };
  });
  if (mikrotik !== 1) error('Exactly one imported Mikrotik rate is required');
  if (!families.has('QOS') || Object.values(groups).some(id => !qos.has(id))) error('Imported policy must contain all nine core QoS groups');
  for (const [id, flow] of flows) if (!qos.has(id) || (qos.get(id) > 0 && flow > qos.get(id))) error('Per-flow rate exceeds its QoS group rate');
  for (const family of ['QOS-CDN', 'QOS-INTERNATIONAL']) if (families.has(family + '-MEMBERS') && !families.has(family)) error('Category membership requires its matching total rate');
  return out;
}

function networkDefaults(info, inherited, isBase) {
  const framed_pool = string(String(info[isBase ? 'service-pool' : 'poolname'] || inherited?.framed_pool || ''), 'Address pool', 253, true);
  const dns_primary = String(info[isBase ? 'dns-primary' : 'primarydns'] || inherited?.dns_primary || '');
  const dns_secondary = String(info[isBase ? 'dns-secondary' : 'secondarydns'] || inherited?.dns_secondary || '');
  for (const value of [dns_primary, dns_secondary]) if (value && isIP(value) !== 4) error('Source DNS must be IPv4');
  // An empty address list is an intentional omission. Do not turn level2 into level1.
  const address_list = string(String(info[isBase ? 'address-list' : 'addresslist'] || ''), 'Address list', 247, true);
  return { framed_pool, dns_primary, dns_secondary, address_list };
}
function assertUnsupportedFieldsEmpty(info, base) {
  const empty = base ? ['burst-upload', 'burst-download', 'threshold-upload', 'threshold-download', 'upload-time', 'download-time'] : ['burst', 'threshold', 'time'];
  for (const key of empty) if (info[key] !== undefined && info[key] !== null && info[key] !== '') error(`Source ${key} is active and requires explicit implementation before import`);
  const zeros = base ? ['google-speed', 'facebook-speed', 'thunder-speed'] : ['google', 'facebook', 'thunder'];
  for (const key of zeros) if (info[key] !== undefined && Number(info[key]) !== 0) error(`Source ${key} requires explicit implementation before import`);
}
function makeStage(record, custom, defaults, bytesPerMb, isBase) {
  const info = record.info ?? {}; assertUnsupportedFieldsEmpty(info, isBase);
  const rates = isBase ? pair(`${info['service-upload']}/${info['service-download']}`, 'Base rate') : pair(info.basic, 'FUP basic rate');
  if (!Array.isArray(custom)) error('Source custom attributes are missing');
  const sourceCustom = custom.map(a => ({ name: a.name, value: a.value }));
  if (sourceCustom.some(a => a.name !== 'Cisco-AVPair')) error('Unsupported custom source attribute');
  const coa_attributes = validateImportedRadiusAttributes([{ name: 'Mikrotik-Rate-Limit', value: rates.text }, ...sourceCustom], { shapingOnly: true });
  // Reserve selectors/authentication plus a 64-byte PPP name and the largest
  // legal session attribute so a valid edit cannot fail only when CoA is sent.
  const coaOverhead = 20 + 66 + 255 + 6 + 6 + 6 + 18;
  if (coaOverhead + coa_attributes.reduce((sum, a) => sum + Buffer.byteLength(a.value) + 8, 0) > 4096) error('Service shaping attributes exceed the 4096-byte CoA packet limit');
  const network = networkDefaults(info, defaults, isBase);
  const reply_attributes = [...coa_attributes];
  if (network.framed_pool) reply_attributes.push({ name: 'Framed-Pool', value: network.framed_pool });
  if (network.dns_primary) reply_attributes.push({ name: 'MS-Primary-DNS-Server', value: network.dns_primary });
  if (network.dns_secondary) reply_attributes.push({ name: 'MS-Secondary-DNS-Server', value: network.dns_secondary });
  if (network.address_list) reply_attributes.push({ name: 'Mikrotik-Address-List', value: network.address_list });
  validateImportedRadiusAttributes(reply_attributes);
  const threshold_mb = isBase ? 0 : number(info.abovemb, 'Daily FUP threshold', Number.MIN_VALUE);
  const threshold_bytes = threshold_mb * bytesPerMb;
  if (!Number.isSafeInteger(threshold_bytes)) error('Daily FUP threshold cannot be represented exactly in bytes');
  return { kind: isBase ? 'base' : 'daily', source_id: integer(record.target.id, 'Source record ID', 1), level: isBase ? 0 : integer(record.level ?? info.p_id, 'Daily FUP level', 1, 1000), threshold_mb, threshold_bytes, upload_kbps: rates.upload, download_kbps: rates.download, base_rate: rates.text, custom: sourceCustom, coa_attributes, reply_attributes, ...network };
}
function international(stage) {
  for (const attribute of stage.custom) {
    const parsed = parseCisco(attribute.value);
    if (parsed.family === 'QOS') for (const [key, value] of Object.entries(parsed.entries)) if (groupId(key) === 1220) return value;
  }
  error('Source international rate is missing');
}

export function normalizeCatalogue(bundle) {
  if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.services) || !bundle.services.length || bundle.services.length > 1000) error('A complete source catalogue is required');
  const host = normalizeIp(bundle.source_host);
  if (bundle.price_field !== 'default-price' || bundle.currency !== 'USD') error('This import requires the approved default-price in USD');
  const billingMode = bundle.billing_mode ?? 'full-calendar-month';
  if (billingMode !== 'full-calendar-month') error('This import requires the approved full-calendar-month billing mode');
  const bytesPerMb = bundle.quota_bytes_per_mb;
  if (![1000000, 1048576].includes(bytesPerMb)) error('Set the verified quota_bytes_per_mb explicitly to 1000000 or 1048576');
  const timezone = bundle.quota_timezone || bundle.settings?.timezone;
  try { new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(); } catch { error('A valid quota timezone is required'); }
  if (!timezone) error('A quota timezone is required');
  const settings = safeSnapshot(bundle.settings ?? {}), identities = new Set();
  const plans = bundle.services.map(original => {
    const snapshot = safeSnapshot(original), id = integer(snapshot.id, 'Source service ID', 1, 100000000);
    if (identities.has(id)) error('Duplicate source service identity'); identities.add(id);
    const name = string(snapshot.name, 'Service name', 160);
    if (!Array.isArray(snapshot.records)) error('Source service records are missing');
    const records = snapshot.records;
    for (const record of records) if (!record.target || record.target.service !== id || !['service', 'attributes', 'time', 'daily', 'monthly'].includes(record.target.kind)) error('Source record identity does not match its service');
    const one = kind => { const matches = records.filter(r => r.target.kind === kind); if (matches.length !== 1) error(`Source requires exactly one ${kind} record`); return matches[0]; };
    const sourceBase = one('service'), sourceAttrs = one('attributes'), time = one('time'), info = sourceBase.info ?? {};
    if (info['service-name'] !== name) error('Source service names disagree');
    if (records.some(r => r.target.kind === 'monthly')) error('Monthly FUP must be implemented explicitly before importing this service');
    if (Number(time.info?.dynamic) !== 0 || !['00:00', '00:00:00'].includes(time.info?.tquota)) error('Active daily time quotas must be implemented explicitly before import');
    const rawUnit = info['expiry-unit'], unit = rawUnit === 0 || rawUnit === '0' || rawUnit === 'month' ? 'month' : rawUnit === 1 || rawUnit === '1' || rawUnit === 'days' ? 'days' : null;
    if (!unit) error('Unsupported source expiry unit');
    const count = integer(info['expiry-value'], 'Expiry value', 1, unit === 'month' ? 120 : 3660);
    const price = number(info['default-price'], 'Default USD price', 0, 10000000), price_cents = Math.round(price * 100);
    if (!Number.isSafeInteger(price_cents) || Math.abs(price * 100 - price_cents) > 0.000001) error('USD price must use at most two decimal places');
    const source_hash = hash({ snapshot, price_field: bundle.price_field, currency: bundle.currency, billing_mode: billingMode, bytes_per_mb: bytesPerMb, quota_timezone: timezone });
    const base = makeStage(sourceBase, [...(sourceBase.custom ?? []), ...(sourceAttrs.custom ?? [])], null, bytesPerMb, true);
    const daily_fup = records.filter(r => r.target.kind === 'daily').map(r => makeStage(r, r.custom, base, bytesPerMb, false)).sort((a, b) => a.threshold_bytes - b.threshold_bytes);
    const stageIds = new Set(), levels = new Set();
    for (let i = 0; i < daily_fup.length; i++) {
      const stage = daily_fup[i];
      if (stageIds.has(stage.source_id) || levels.has(stage.level) || (i && (daily_fup[i - 1].threshold_bytes >= stage.threshold_bytes || daily_fup[i - 1].level >= stage.level))) error('Source FUP identities must be distinct and levels must increase with thresholds');
      stageIds.add(stage.source_id); levels.add(stage.level);
    }
    const billing = { unit, count, activation_mode: 'full_calendar_period', prorate_first_period: false, honor_source_anchor: false, monthly_account: boolean(info['monthly-account'] ?? 0, 'Monthly account'), anchor_day: integer(info['monthly-start'] ?? 1, 'Monthly start', 1, 31), charge_entire_month: boolean(info['charge-entire-month'] ?? 0, 'Charge entire month'), price_field: 'default-price', currency: 'USD', source_prices: { service_price: number(info['service-price'] ?? 0, 'Source service price'), default_price: price }, reset_fup_price: number(info['service-resetfup'] ?? 0, 'FUP reset price') };
    const service_settings = { schema: 1, source: { host, service_id: id, revision: bundle.revision ?? null, captured_at: bundle.captured_at ?? null, hash: source_hash }, billing, quota: { unit: 'MB', bytes_per_mb: bytesPerMb, timezone, reset: 'daily' }, base, daily_fup, time_quota: clone(time.info), source_snapshot: snapshot };
    const first = daily_fup[0] ?? base;
    return { name, price_cents, currency: 'USD', cycle_days: unit === 'month' ? Math.min(366, count * 30) : Math.min(366, count), daily_quota_bytes: daily_fup[0]?.threshold_bytes ?? 0, down_kbps: base.download_kbps, up_kbps: base.upload_kbps, fup_down_kbps: first.download_kbps, fup_up_kbps: first.upload_kbps, international_kbps: international(base), fup_international_kbps: international(first), source_host: host, source_id: id, source_hash, service_settings };
  });
  const source = { host, source_radius: bundle.source_radius ?? null, revision: bundle.revision ?? null, captured_at: bundle.captured_at ?? null, excluded_pending_drafts: integer(bundle.excluded_pending_drafts ?? 0, 'Pending draft count'), hash: hash({ host, plans: plans.map(p => ({ id: p.source_id, hash: p.source_hash })), settings }) };
  return { source, settings, plans };
}

// A local edit changes the complete effective policy while keeping the original
// import as provenance. Derived wire data is always rebuilt from canonical fields.
export function editImportedService(existingPlan, input) {
  const existing = existingPlan?.service_settings;
  if (!existing || existing.schema !== 1 || !existing.base || !Array.isArray(existing.daily_fup)) error('An imported service is required for this editor');
  if (!input || typeof input !== 'object' || Array.isArray(input)) error('Service edit must be an object');
  const patch = input.service_settings === undefined ? {} : input.service_settings;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) error('Service settings must be an object');
  const equal = (a, b) => canonical(a) === canonical(b);
  const protectedField = (object, key, before, label) => { if (Object.hasOwn(object, key) && !equal(object[key], before)) error(`${label} is immutable import provenance`); };
  const settingsKeys = new Set(['schema', 'source', 'source_snapshot', 'billing', 'quota', 'base', 'daily_fup', 'time_quota']);
  for (const [key, value] of Object.entries(patch)) if (!settingsKeys.has(key) && !equal(value, existing[key])) error(`Unsupported editable service setting: ${key}`);
  for (const key of ['schema', 'source', 'source_snapshot', 'time_quota']) protectedField(patch, key, existing[key], key);
  for (const key of ['source_host', 'source_id', 'source_hash']) protectedField(input, key, existingPlan[key], key);
  const rootKeys = new Set(['name', 'price_cents', 'currency', 'service_settings', 'expected_revision']);
  for (const [key, value] of Object.entries(input)) if (!rootKeys.has(key) && !equal(value, existingPlan[key])) error(`Unsupported editable plan field: ${key}`);

  const name = string(input.name ?? existingPlan.name, 'Service name', 160).trim();
  const price_cents = integer(input.price_cents ?? existingPlan.price_cents, 'Price in cents', 0, 1000000000);
  const currency = string(input.currency ?? existingPlan.currency, 'Currency', 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) error('Currency must be a three-letter currency code');
  const billingPatch = patch.billing === undefined ? {} : patch.billing, quotaPatch = patch.quota === undefined ? {} : patch.quota;
  if (!billingPatch || typeof billingPatch !== 'object' || Array.isArray(billingPatch) || !quotaPatch || typeof quotaPatch !== 'object' || Array.isArray(quotaPatch)) error('Billing and quota settings must be objects');
  for (const [key, value] of Object.entries(billingPatch)) if (!['unit', 'count', 'invoice_price_cents', 'invoice_currency'].includes(key) && !equal(value, existing.billing?.[key])) error(`Billing ${key} is source reference metadata and cannot change effective behavior`);
  const rawUnit = billingPatch.unit ?? existing.billing.unit;
  const unit = rawUnit === 'days' ? 'day' : rawUnit;
  if (!['day', 'month'].includes(unit)) error('Billing unit must be day or month');
  const count = integer(billingPatch.count ?? existing.billing.count, 'Service period', 1, unit === 'month' ? 120 : 3660);
  const billing = { ...clone(existing.billing), unit, count, activation_mode: 'full_calendar_period', prorate_first_period: false, honor_source_anchor: false, invoice_price_cents: price_cents, invoice_currency: currency };

  for (const [key, value] of Object.entries(quotaPatch)) if (!['unit', 'bytes_per_mb', 'timezone', 'reset'].includes(key) && !equal(value, existing.quota?.[key])) error(`Unsupported quota setting: ${key}`);
  const quota = { ...clone(existing.quota), ...clone(quotaPatch) };
  if (quota.unit !== 'MB' || ![1000000, 1048576].includes(quota.bytes_per_mb)) error('Quota unit must be MB with 1000000 or 1048576 bytes per MB');
  if (quota.reset !== 'daily') error('Only daily FUP reset is supported by this service');
  if (typeof quota.timezone !== 'string' || !quota.timezone) error('A quota timezone is required');
  try { new Intl.DateTimeFormat('en-CA', { timeZone: quota.timezone }).format(); } catch { error('A valid quota timezone is required'); }

  const stageKeys = new Set(['kind', 'source_id', 'level', 'threshold_mb', 'threshold_bytes', 'upload_kbps', 'download_kbps', 'base_rate', 'custom', 'coa_attributes', 'reply_attributes', 'framed_pool', 'dns_primary', 'dns_secondary', 'address_list', 'local', 'editor_profile_settings']);
  const oldStages = new Map(existing.daily_fup.map(stage => [stage.source_id, stage]));
  const occupied = new Set([existing.base.source_id, ...oldStages.keys()]);
  let nextId = Math.max(...occupied) + 1;
  const allocate = () => {
    if (!Number.isSafeInteger(nextId)) nextId = 1;
    while (occupied.has(nextId)) nextId++;
    const result = integer(nextId, 'Local stage identity', 1); occupied.add(result); nextId++; return result;
  };
  const editStage = (stagePatch, before, isBase, base, id, isLocal) => {
    if (!stagePatch || typeof stagePatch !== 'object' || Array.isArray(stagePatch)) error('Each service stage must be an object');
    for (const [key, value] of Object.entries(stagePatch)) if (!stageKeys.has(key) && !equal(value, before?.[key])) error(`Unsupported stage setting: ${key}`);
    if (stagePatch.kind !== undefined && stagePatch.kind !== (isBase ? 'base' : 'daily')) error('A stage kind cannot be changed');
    if (isBase && ((stagePatch.level !== undefined && stagePatch.level !== 0) || (stagePatch.threshold_mb !== undefined && Number(stagePatch.threshold_mb) !== 0))) error('The base stage must have level and threshold zero');
    if (isBase && stagePatch.source_id !== undefined && stagePatch.source_id !== existing.base.source_id) error('Base stage identity is immutable import provenance');
    const merged = { ...(before ?? base), ...stagePatch };
    const upload = integer(merged.upload_kbps ?? 0, 'Upload rate', 0, 1000000);
    if (upload !== 0) error('The installed dashboard split shaper supports unlimited upload (0 Kbit/s) only; nonzero upload requires a compatible NAS profile');
    const download = integer(merged.download_kbps, 'Download rate', 64, 1000000);
    const custom = merged.custom;
    if (!Array.isArray(custom)) error('Custom Cisco attributes must be an ordered array');
    const info = isBase
      ? { 'service-upload': '0k', 'service-download': `${download}k`, 'service-pool': merged.framed_pool ?? '', 'dns-primary': merged.dns_primary ?? '', 'dns-secondary': merged.dns_secondary ?? '', 'address-list': merged.address_list ?? '' }
      : { basic: `0k/${download}k`, abovemb: merged.threshold_mb, poolname: merged.framed_pool ?? '', primarydns: merged.dns_primary ?? '', secondarydns: merged.dns_secondary ?? '', addresslist: merged.address_list ?? '' };
    const stage = makeStage({ target: { id }, info, level: isBase ? 0 : merged.level }, custom, null, quota.bytes_per_mb, isBase);
    const pending = editorProfileSettings(merged.editor_profile_settings);
    if (pending) stage.editor_profile_settings = pending;
    if (isLocal) stage.local = true;
    return stage;
  };
  const base = editStage(patch.base === undefined ? {} : patch.base, existing.base, true, null, existing.base.source_id, false);
  const requestedStages = patch.daily_fup === undefined ? existing.daily_fup : patch.daily_fup;
  if (!Array.isArray(requestedStages) || requestedStages.length > 32) error('A service may contain at most 32 daily FUP stages');
  const seenIds = new Set(), daily_fup = requestedStages.map(stagePatch => {
    if (!stagePatch || typeof stagePatch !== 'object' || Array.isArray(stagePatch)) error('Each daily FUP stage must be an object');
    const suppliedId = stagePatch.source_id;
    if (suppliedId !== undefined && !oldStages.has(suppliedId)) error('New local FUP stages must omit source_id; existing source identities cannot be forged');
    const id = suppliedId === undefined ? allocate() : suppliedId;
    if (seenIds.has(id)) error('Daily FUP stage identities must be unique'); seenIds.add(id);
    const before = oldStages.get(id);
    return editStage(stagePatch, before, false, base, id, !before || before.local === true);
  }).sort((a, b) => a.threshold_bytes - b.threshold_bytes);
  const levels = new Set();
  for (let i = 0; i < daily_fup.length; i++) {
    const stage = daily_fup[i];
    if (levels.has(stage.level) || (i && (daily_fup[i - 1].threshold_bytes >= stage.threshold_bytes || daily_fup[i - 1].level >= stage.level))) error('Daily FUP levels and thresholds must be unique and increase together');
    levels.add(stage.level);
  }
  const totals = stage => new Map(stage.custom.flatMap(a=>{
    const match=/^QOS-(CDN|INTERNATIONAL);total=([0-9]+)k$/i.exec(a.value);
    return match?[[match[1],Number(match[2])]]:[];
  }));
  const maximum=totals(base);
  for(const stage of daily_fup)for(const [group,rate] of totals(stage)){
    const cap=maximum.get(group);
    if(cap&&rate>cap)error(name+' / FUP '+stage.level+' / '+group+' requested '+rate+' Kbit/s, main cap '+cap+' Kbit/s, excess '+(rate-cap)+' Kbit/s');
  }
  const service_settings = { ...clone(existing), billing, quota, base, daily_fup };
  const first = daily_fup[0] ?? base;
  return { name, price_cents, currency, cycle_days: unit === 'month' ? Math.min(366, count * 30) : Math.min(366, count), daily_quota_bytes: daily_fup[0]?.threshold_bytes ?? 0, down_kbps: base.download_kbps, up_kbps: 0, fup_down_kbps: first.download_kbps, fup_up_kbps: 0, international_kbps: international(base), fup_international_kbps: international(first), source_host: existingPlan.source_host, source_id: existingPlan.source_id, source_hash: existingPlan.source_hash, service_settings, local_edited: true };
}

export function selectImportedStage(settings, usedBytes) {
  if (!settings || settings.schema !== 1 || !settings.base || !Array.isArray(settings.daily_fup)) error('Invalid imported service policy');
  integer(usedBytes, 'Used bytes');
  let selected = settings.base;
  for (const stage of settings.daily_fup) if (usedBytes >= stage.threshold_bytes) selected = stage;
  return selected;
}
export function buildImportedPolicy(settings, usedBytes) {
  const stage = selectImportedStage(settings, usedBytes);
  return 'imported:' + JSON.stringify({ stage_level: stage.level, threshold_bytes: stage.threshold_bytes, radius_attributes: stage.coa_attributes, reply_attributes: stage.reply_attributes });
}
export function importedPolicyFields(policy) {
  if (typeof policy !== 'string' || !policy.startsWith('imported:') || policy.length > 32768) error('Invalid stored imported policy');
  let value; try { value = JSON.parse(policy.slice(9)); } catch { error('Invalid stored imported policy JSON'); }
  return { rate_profile: 'dashboard-split', rate: null, international_kbps: null, stage_level: integer(value.stage_level, 'Stage level', 0, 1000), threshold_bytes: integer(value.threshold_bytes, 'Stage threshold'), radius_attributes: validateImportedRadiusAttributes(value.radius_attributes, { shapingOnly: true }), reply_attributes: validateImportedRadiusAttributes(value.reply_attributes) };
}
