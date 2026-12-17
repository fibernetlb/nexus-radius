import { isIP } from 'node:net';

function parseIp(text) {
  if (typeof text !== 'string' || text.includes('%') || text !== text.trim()) throw new Error('A numeric IP address is required');
  const version = isIP(text);
  if (!version) throw new Error('Invalid IP address');
  if (version === 4) return { version, bits: 32, value: text.split('.').reduce((n, p) => (n << 8n) | BigInt(p), 0n) };
  let normalized = text.toLowerCase();
  if (normalized.includes('.')) {
    const colon = normalized.lastIndexOf(':');
    const tail = parseIp(normalized.slice(colon + 1)).value;
    normalized = `${normalized.slice(0, colon)}:${(tail >> 16n).toString(16)}:${(tail & 65535n).toString(16)}`;
  }
  const halves = normalized.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const parts = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return { version, bits: 128, value: parts.reduce((n, p) => (n << 16n) | BigInt(`0x${p}`), 0n) };
}

function formatIp(value, version) {
  if (version === 4) return [24n, 16n, 8n, 0n].map(shift => Number((value >> shift) & 255n)).join('.');
  const parts = Array.from({ length: 8 }, (_, i) => ((value >> BigInt((7 - i) * 16)) & 65535n).toString(16));
  let bestStart = -1, bestLength = 1;
  for (let i = 0; i < 8;) {
    if (parts[i] !== '0') { i++; continue; }
    const start = i;
    while (i < 8 && parts[i] === '0') i++;
    if (i - start > bestLength) { bestStart = start; bestLength = i - start; }
  }
  if (bestStart < 0) return parts.join(':');
  return `${parts.slice(0, bestStart).join(':')}::${parts.slice(bestStart + bestLength).join(':')}`;
}

export function normalizeIp(ip) {
  const parsed = parseIp(ip);
  return formatIp(parsed.value, parsed.version);
}

// Compile the configured networks once per atomic batch. Parse each remote
// endpoint once, even if several networks and queue rules share that endpoint.
export function compileNetworks(groups) {
  const entries = groups.map(group => ({group, networks:group.subnets.map(parseCidr)}));
  return address => {
    if (!entries.length) return [];
    const ip = parseIp(address);
    return entries.filter(({networks}) => networks.some(net => {
      if (ip.version !== net.version) return false;
      const shift = BigInt(ip.bits - net.prefix);
      return ((ip.value >> shift) << shift) === net.network;
    })).map(entry => entry.group);
  };
}

function parseCidr(text) {
  if (typeof text !== 'string' || text.trim() !== text) throw new Error('Invalid subnet');
  const pieces = text.split('/');
  if (pieces.length > 2) throw new Error('Invalid subnet');
  const parsed = parseIp(pieces[0]);
  const prefix = pieces.length === 2 ? Number(pieces[1]) : parsed.bits;
  if ((pieces.length === 2 && !/^(0|[1-9]\d{0,2})$/.test(pieces[1])) || !Number.isInteger(prefix) || prefix < 0 || prefix > parsed.bits) throw new Error('Invalid subnet prefix');
  const shift = BigInt(parsed.bits - prefix);
  return { ...parsed, prefix, network: (parsed.value >> shift) << shift };
}

export function canonicalCidr(text) {
  const parsed = parseCidr(text);
  return `${formatIp(parsed.network, parsed.version)}/${parsed.prefix}`;
}

export function matchesCidr(ip, cidr) {
  try {
    const address = parseIp(ip), subnet = parseCidr(cidr);
    if (address.version !== subnet.version) return false;
    const shift = BigInt(address.bits - subnet.prefix);
    return ((address.value >> shift) << shift) === subnet.network;
  } catch { return false; }
}
