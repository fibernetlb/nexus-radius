import { buildImportedPolicy, importedPolicyFields } from './imported-service.mjs';

// Keep authorization and RFC 5176 updates on the same NAS-specific encoding.
// The custom dashboard profile intentionally leaves its upload shaper at 0k.
export function validateRateProfile(profile = 'filter-id') {
  if (!['filter-id', 'dashboard-split'].includes(profile)) throw Object.assign(new Error('Rate profile must be filter-id or dashboard-split'), { status: 400 });
  return profile;
}
function splitSpeed(value, label) {
  if (!Number.isSafeInteger(value) || value < 64 || value > 1000000) throw Object.assign(new Error(`${label} must be between 64 and 1,000,000 Kbit/s for the dashboard split profile`), { status: 400 });
  return value;
}
export function buildRatePolicy(plan, usedBytes, profile = 'filter-id') {
  validateRateProfile(profile);
  if (plan.service_settings) {
    if (profile !== 'dashboard-split') throw Object.assign(new Error('Imported dashboard service requires a dashboard-split NAS'), { status: 400 });
    return buildImportedPolicy(plan.service_settings, usedBytes);
  }
  const fup = plan.daily_quota_bytes > 0 && usedBytes >= plan.daily_quota_bytes;
  const down = fup ? plan.fup_down_kbps : plan.down_kbps, up = fup ? plan.fup_up_kbps : plan.up_kbps;
  if (profile === 'filter-id') return `rate:${down}/${up}`;
  const international = fup ? plan.fup_international_kbps ?? down : plan.international_kbps ?? down;
  splitSpeed(down, 'Local download speed'); splitSpeed(international, 'International speed');
  return `split:${down}/${up}/${international}`;
}
export function policyFields(policy) {
  if (typeof policy === 'string' && policy.startsWith('imported:')) return importedPolicyFields(policy);
  let match = /^rate:([1-9]\d*)\/([1-9]\d*)$/.exec(policy);
  if (match) return { rate_profile: 'filter-id', rate: `${match[1]}/${match[2]}`, international_kbps: null };
  match = /^split:([1-9]\d*)\/([1-9]\d*)\/([1-9]\d*)$/.exec(policy);
  if (match) return { rate_profile: 'dashboard-split', rate: `${match[1]}/${match[2]}`, international_kbps: Number(match[3]) };
  throw new Error('Invalid stored rate policy');
}
export function rateAttributes({ rate_profile = 'filter-id', rate, international_kbps }) {
  validateRateProfile(rate_profile);
  const match = /^([1-9]\d{0,8})\/([1-9]\d{0,8})$/.exec(rate ?? '');
  if (!match) throw Object.assign(new Error('Rate must be downstream/upstream in positive Kbit/s'), { status: 400 });
  if (rate_profile === 'filter-id') return { 'Filter-Id': rate };
  const down = splitSpeed(Number(match[1]), 'Local download speed');
  const international = splitSpeed(international_kbps ?? down, 'International speed');
  // This NAS has qos-all-groups enabled. Its active registry requires every
  // group in one policy; omission makes its pre-up parser reject the reply.
  const groups = [1120, 1320, 1420, 1520, 1620, 1720, 1820, 1920];
  const policy = `QOS;1220=${international}k;${groups.map(id => `${id}=${down}k`).join(';')}`;
  return { 'Mikrotik-Rate-Limit': `0k/${down}k`, 'Cisco-AVPair': policy };
}
