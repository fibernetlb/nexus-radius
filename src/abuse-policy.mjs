import { policyFields } from './rate-profile.mjs';

// Only lower existing shaping values. Preserve wire order, the actual FUP
// stage, upload, network attributes and each NAS's queue/membership settings.
function capAttribute(attribute, limit) {
  const { name, value } = attribute;
  if (name === 'Mikrotik-Rate-Limit') {
    const [up, down] = value.split('/');
    if (Number(down.slice(0, -1)) > limit) return { name, value: up + '/' + limit + 'k' };
  }
  if (name !== 'Cisco-AVPair') return attribute;
  const [family, ...entries] = value.split(';');
  if (!['QOS', 'QOS-FLOW', 'QOS-CDN', 'QOS-INTERNATIONAL'].includes(family)) return attribute;
  const rates = entries.map(entry => {
    const [key, rate] = entry.split('=');
    const current = Number(rate.slice(0, -1));
    // Group 1120's 0k is an unlimited download, unlike a zero-byte allowance.
    return current === 0 || current > limit ? key + '=' + limit + 'k' : entry;
  });
  return { name, value: [family, ...rates].join(';') };
}

export function capAbusePolicy(policy, rule) {
  if (!rule || policy === 'disconnect') return policy;
  const limit = rule.download_kbps;
  if (!Number.isSafeInteger(limit) || limit < 64 || limit > 1000000)
    throw new TypeError('Invalid abuse download ceiling');
  if (policy.startsWith('managed:')) {
    const data = JSON.parse(policy.slice(8));
    const base = capAbusePolicy(data.base_policy, rule);
    return base === data.base_policy ? policy : 'managed:' + JSON.stringify({ ...data, base_policy: base });
  }
  if (policy.startsWith('imported:')) {
    const data = JSON.parse(policy.slice(9));
    for (const key of ['radius_attributes', 'reply_attributes'])
      data[key] = data[key].map(a => capAttribute(a, limit));
    const result = 'imported:' + JSON.stringify(data);
    if (result !== policy) policyFields(result); // Validate the generated RADIUS attributes.
    return result;
  }
  const { rate_profile, rate, international_kbps } = policyFields(policy);
  const [down, up] = rate.split('/').map(Number);
  if (rate_profile === 'filter-id') return 'rate:' + Math.min(down, limit) + '/' + up;
  return 'split:' + Math.min(down, limit) + '/' + up + '/' + Math.min(international_kbps, limit);
}

// Match every subscriber separately but encode identical policy/limit pairs
// only once during a synchronous reconciliation pass.
export function abuseBatch(resolve) {
  if (!resolve) return null;
  const byRate = new Map();
  return (policy, sub, plan) => {
    const rule = resolve(sub, plan);
    if (!rule) return policy;
    const limit = rule.download_kbps;
    if (!byRate.has(limit)) byRate.set(limit, new Map());
    const cache = byRate.get(limit);
    if (!cache.has(policy)) cache.set(policy, capAbusePolicy(policy, rule));
    return cache.get(policy);
  };
}
