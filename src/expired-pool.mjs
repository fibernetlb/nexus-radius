import { canonicalCidr } from './ip.mjs';

export const expiredPoolSettingPrefix = 'nas-expired-pool:';

export function normalizeExpiredPoolCIDR(value) {
  if (typeof value !== 'string') throw new TypeError('Invalid expired-pool IPv4 CIDR');
  const input = value.trim();
  if (input === '') return '';
  if (!/^\d{1,3}(?:\.\d{1,3}){3}\/[1-9]\d?$/.test(input)) throw new Error('Invalid expired-pool IPv4 CIDR');
  return canonicalCidr(input);
}

export function expiredPoolCIDR(get, nasID) {
  const row = get('SELECT payload_json FROM reference_settings WHERE section=?', expiredPoolSettingPrefix + nasID);
  if (!row) return '';
  try {
    const value = JSON.parse(row.payload_json)?.expired_pool_cidr;
    const canonical = normalizeExpiredPoolCIDR(value);
    return value === canonical ? canonical : '';
  } catch {
    return '';
  }
}
