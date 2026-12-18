import { isIP, isIPv4 } from 'node:net';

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
  // Node's strict IPv4 parser accepts only canonical dotted decimal.
  if (typeof ip === 'string' && isIPv4(ip)) return ip;
  const parsed = parseIp(ip);
  return formatIp(parsed.value, parsed.version);
}

// Read the actual ordered configuration in each transaction. Reuse only a
// compiled subnet index with exactly the same inputs, including plan scopes.
export function networkRuleReader(read,compile) {
  let prior,match;
  return ()=>{
    const rows=read();
    if(prior && rows.length===prior.length && rows.every((row,i)=>{
      const keys=Object.keys(row);
      return keys.length===Object.keys(prior[i]).length && keys.every(key=>row[key]===prior[i][key]);
    }))return match;
    const next=compile(rows);
    prior=rows;
    match=next;
    return match;
  };
}

// Only called after isIPv4. Keep the 32-bit unsigned key in a Number so
// that the common flow path avoids allocating octet strings and BigInts.
function ipv4Key(text) {
  let key = 0, octet = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 46) { key = key * 256 + octet; octet = 0; }
    else octet = octet * 10 + code - 48;
  }
  return key * 256 + octet;
}

// Lookup cost depends on the number of prefix lengths, not on the number
// of subnets. Overlapping rules keep their original order and multiplicity.
export function compileNetworks(groups) {
  if (!groups.length) return ()=>[];
  const byFamily={4:new Map(),6:new Map()};
  for(const [index,group] of groups.entries()){
    for(const subnet of group.subnets){
      const net=parseCidr(subnet),bits=net.bits-net.prefix;
      const shift=net.version===4?bits:BigInt(bits);
      const prefix=net.version===4?Number(net.network>>BigInt(bits)):net.network>>shift;
      const family=byFamily[net.version];
      if(!family.has(shift))family.set(shift,new Map());
      const networks=family.get(shift);
      if(!networks.has(prefix))networks.set(prefix,[]);
      networks.get(prefix).push(index);
    }
  }
  return address => {
    const v4=typeof address==='string'&&isIPv4(address);
    const value=v4?ipv4Key(address):parseIp(address).value;
    let hits;
    for(const [shift,networks] of byFamily[v4?4:6]){
      // JS masks shift counts modulo 32. The /0 group always uses key 0.
      const indices=networks.get(v4?(shift===32?0:value>>>shift):value>>shift);
      if(!indices)continue;
      hits??=new Set();
      for(const index of indices)hits.add(index);
    }
    return hits?[...hits].sort((a,b)=>a-b).map(index=>groups[index]):[];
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
