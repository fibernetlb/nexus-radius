import { policyFields } from './rate-profile.mjs';
import { IMPORTED_SERVICE_GROUPS } from './imported-service.mjs';

// Only lower existing shaping values. Preserve wire order, the actual FUP
// stage, upload, network attributes and each NAS's queue/membership settings.
const groupIds=new Map(IMPORTED_SERVICE_GROUPS.flatMap(([name,id])=>[[name,String(id)],[String(id),String(id)]]));
function capAttribute(attribute, limit, groupCaps, totals) {
  const { name, value } = attribute;
  if (name === 'Mikrotik-Rate-Limit') {
    if(limit===null)return attribute;
    const [up, down] = value.split('/');
    if (Number(down.slice(0, -1)) > limit) return { name, value: up + '/' + limit + 'k' };
  }
  if (name !== 'Cisco-AVPair') return attribute;
  const [family, ...entries] = value.split(';');
  if (!['QOS', 'QOS-FLOW', 'QOS-CDN', 'QOS-INTERNATIONAL'].includes(family)) return attribute;
  if(totals&&!Object.hasOwn(totals,family))return attribute;
  const rates = entries.map(entry => {
    const [key, rate] = entry.split('=');
    const current = Number(rate.slice(0, -1));
    const groupLimit=(family==='QOS'||family==='QOS-FLOW')?groupCaps?.[groupIds.get(key)]:undefined;
    const ceiling=totals?.[family]??Math.min(limit??Number.POSITIVE_INFINITY,groupLimit??Number.POSITIVE_INFINITY);
    if(!Number.isFinite(ceiling))return entry;
    // Group 1120's 0k is unlimited. A finite abuse ceiling makes it bounded.
    return (current===0&&family==='QOS')||current>ceiling?key+'='+ceiling+'k':entry;
  });
  return { name, value: [family, ...rates].join(';') };
}

export function capAbusePolicy(policy, rule) {
  if (!rule || policy === 'disconnect') return policy;
  if(rule.category_limits&&Object.entries(rule.category_limits).some(([key,n])=>
    !['QOS-CDN','QOS-INTERNATIONAL'].includes(key)||!Number.isSafeInteger(n)||n<64||n>1000000))
    throw new TypeError('Invalid abuse category limit');
  const limit = rule.category_limits ? null : rule.download_kbps;
  if (!rule.category_limits && (!Number.isSafeInteger(limit) || limit < 64 || limit > 1000000))
    throw new TypeError('Invalid abuse download ceiling');
  const groupCaps=rule.group_download_kbps??null;
  if(groupCaps!==null&&(!groupCaps||typeof groupCaps!=='object'||Array.isArray(groupCaps)||
     Object.keys(groupCaps).some(key=>!IMPORTED_SERVICE_GROUPS.some(([,id])=>String(id)===key)||
       !Number.isSafeInteger(groupCaps[key])||groupCaps[key]<64||groupCaps[key]>1000000)))
    throw new TypeError('Invalid abuse traffic-group ceilings');
  if (policy.startsWith('managed:')) {
    const data = JSON.parse(policy.slice(8));
    const base = capAbusePolicy(data.base_policy, {...rule,group_download_kbps:groupCaps});
    return base === data.base_policy ? policy : 'managed:' + JSON.stringify({ ...data, base_policy: base });
  }
  if (policy.startsWith('imported:')) {
    const data = JSON.parse(policy.slice(9));
    const grouped=data.radius_attributes.some(a=>a.name==='Cisco-AVPair'&&/^QOS-(CDN|INTERNATIONAL);total=/.test(a.value));
    const totals=rule.category_limits??(grouped?{'QOS-CDN':limit,'QOS-INTERNATIONAL':limit}:null);
    for (const key of ['radius_attributes', 'reply_attributes'])
      data[key] = data[key].map(a => capAttribute(a, totals?null:limit, groupCaps, totals));
    const result = 'imported:' + JSON.stringify(data);
    if (result !== policy) policyFields(result); // Validate the generated RADIUS attributes.
    return result;
  }
  if(rule.category_limits)return policy;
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
    const key=JSON.stringify([rule.category_limits??null,rule.download_kbps,rule.group_download_kbps??null]);
    if (!byRate.has(key)) byRate.set(key, new Map());
    const cache = byRate.get(key);
    if (!cache.has(policy)) cache.set(policy, capAbusePolicy(policy, rule));
    return cache.get(policy);
  };
}
