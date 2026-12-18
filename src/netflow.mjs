import { createHash } from 'node:crypto';
import { normalizeIp } from './ip.mjs';

// Only unsampled delta counters are suitable for quota accounting. Unknown
// templates, enterprise byte counters and cumulative counters are not guessed.
const SAMPLING_FIELDS = new Set([34, 35, 48, 49, 50, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311]);
const UINT32 = 0x100000000;

function fail(message) { throw new Error(`NetFlow: ${message}`); }
function zeros(buffer) { return buffer.every(byte => byte === 0); }
function uint(buffer) {
  if (buffer.length < 1 || buffer.length > 8) fail('integer field must have 1 to 8 octets');
  return uintAt(buffer, 0, buffer.length);
}
function uintAt(buffer, offset, width) {
  if (width <= 6) return buffer.readUIntBE(offset, width);
  // Check the upper word before combining, so no input loses precision.
  const high = buffer.readUIntBE(offset, width - 4);
  if (high > 0x1fffff) fail('counter exceeds the safe integer range');
  return high * UINT32 + buffer.readUInt32BE(offset + width - 4);
}
function ipv4(buffer) {
  if (buffer.length !== 4) fail('IPv4 field has an invalid length');
  return ipv4At(buffer, 0);
}
function ipv4At(buffer, offset) {
  return buffer[offset] + '.' + buffer[offset + 1] + '.' + buffer[offset + 2] + '.' + buffer[offset + 3];
}
function ipv6(buffer) {
  if (buffer.length !== 16) fail('IPv6 field has an invalid length');
  return normalizeIp(Array.from({ length: 8 }, (_, i) => buffer.readUInt16BE(i * 2).toString(16)).join(':'));
}
function validTime(milliseconds) {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || milliseconds > 8640000000000000) fail('invalid flow timestamp');
  return milliseconds;
}
function iso(milliseconds) {
  return new Date(validTime(milliseconds)).toISOString();
}
function uptimeTime(exportMs, uptime, switched) {
  if (!Number.isInteger(switched) || switched < 0 || switched >= UINT32) fail('invalid switched timestamp');
  return exportMs - ((uptime - switched + UINT32) % UINT32);
}

// Resolve byte positions when accepting a v9 template. A replacement template
// gets its own layout, so a bad datagram never changes a previously valid one.
function v9UptimeLayout(fields) {
  const offsets = new Map();
  let pos = 0;
  for (const { type, length } of fields) {
    // Absolute timestamps have precedence in the general decoder.
    if (type >= 150 && type <= 153) return null;
    offsets.set(type, { pos, length });
    pos += length;
  }
  if (![8, 12, 22, 21].every(type => offsets.get(type)?.length === 4)) return null;
  const bytes = offsets.get(1);
  if (!bytes || bytes.length > 8) return null;
  return {
    src: offsets.get(8).pos, dst: offsets.get(12).pos,
    first: offsets.get(22).pos, last: offsets.get(21).pos,
    bytes: bytes.pos, width: bytes.length
  };
}

// Internal to the collector. Carry IPv4 keys and UTC milliseconds directly
// to the session lookup, without retaining the original datagram or allocating
// strings for endpoints that have no local subscriber.
export class WireFlow {
  constructor(src, dst, bytes, start, end) {
    if ((src >>> 0) !== src || (dst >>> 0) !== dst) fail('invalid IPv4 address');
    if (!Number.isSafeInteger(bytes) || bytes < 0) fail('counter exceeds the safe integer range');
    this.src = src;
    this.dst = dst;
    this.bytes = bytes;
    this.start = validTime(start);
    this.end = validTime(end);
    if (end < start) fail('flow end precedes flow start');
  }
}

export class NetflowDecoder {
  constructor({ compact = false, template_ttl_ms = 1_800_000, max_domains = 256, max_templates = 1024, now = Date.now } = {}) {
    if (!Number.isFinite(template_ttl_ms) || template_ttl_ms <= 0 || !Number.isInteger(max_domains) || max_domains < 1 || !Number.isInteger(max_templates) || max_templates < 1) throw new Error('Invalid decoder limits');
    this.templateTtl = template_ttl_ms;
    this.maxDomains = max_domains;
    this.maxTemplates = max_templates;
    this.now = now;
    this.compact = compact === true;
    this.domains = new Map();
  }

  decode(buffer, exporter_ip, source_port = 0) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 2 || buffer.length > 65535) fail('invalid datagram length');
    const exporter = normalizeIp(exporter_ip);
    if (!Number.isInteger(source_port) || source_port < 0 || source_port > 65535) fail('invalid exporter port');
    const version = buffer.readUInt16BE(0);
    const batch_id = createHash('sha256').update(exporter).update('\0').update(buffer).digest('hex');
    if (version === 5) return { batch_id, ...this.decodeV5(buffer) };
    if (version === 7) return { batch_id, ...this.decodeV7(buffer) };
    if (version !== 9 && version !== 10) fail(`unsupported export version ${version}`);
    const headerSize = version === 9 ? 20 : 16;
    if (buffer.length < headerSize) fail('truncated export header');
    if (version === 10 && buffer.readUInt16BE(2) !== buffer.length) fail('IPFIX message length does not match datagram');
    const exportMs = buffer.readUInt32BE(version === 9 ? 8 : 4) * 1000;
    const sequence = buffer.readUInt32BE(version === 9 ? 12 : 8);
    const domain_id = buffer.readUInt32BE(version === 9 ? 16 : 12);
    const uptime = version === 9 ? buffer.readUInt32BE(4) : null;
    const key = `${exporter}|${source_port}|${version}|${domain_id}`;
    const now = this.now();
    // Clone state so a malformed message cannot partially install templates.
    let previous = this.domains.get(key);
    if (previous && now - previous.seen_at > this.templateTtl) previous = null;
    let reset = false;
    if (previous && exportMs >= previous.export_ms) {
      if (version === 9 && uptime < previous.uptime && !(previous.uptime > 0xf0000000 && uptime < 0x0fffffff)) reset = true;
      if (version === 10 && exportMs > previous.export_ms && sequence < previous.sequence && !(previous.sequence > 0xf0000000 && sequence < 0x0fffffff)) reset = true;
    }
    const state = previous && !reset ? { ...previous, templates: new Map(previous.templates) } : { templates: new Map(), blocked: false };
    for (const [id, template] of state.templates) if (now - template.seen_at > this.templateTtl) state.templates.delete(id);
    const warnings = [];
    const records = [];
    let offset = headerSize;
    let decodedCount = 0;
    let unknownData = false;
    while (offset < buffer.length) {
      if (offset + 4 > buffer.length) fail('truncated FlowSet header');
      const setId = buffer.readUInt16BE(offset), length = buffer.readUInt16BE(offset + 2);
      if (length < 4 || offset + length > buffer.length) fail('invalid FlowSet length');
      const data = buffer.subarray(offset + 4, offset + length);
      if (setId === (version === 9 ? 0 : 2)) {
        decodedCount += this.readTemplates(data, state, version, now, false);
      } else if (setId === (version === 9 ? 1 : 3)) {
        decodedCount += this.readTemplates(data, state, version, now, true);
      } else if (setId >= 256) {
        const template = state.templates.get(setId);
        if (!template) { warnings.push(`Template ${setId} is missing or expired; data was not counted`); unknownData = true; }
        else {
          const decoded = this.readData(data, template, state, { version, exportMs, uptime });
          decodedCount += decoded.count;
          records.push(...decoded.records);
          if (decoded.warning) warnings.push(decoded.warning);
        }
      } else fail(`reserved FlowSet identifier ${setId}`);
      offset += length;
    }
    if (version === 9 && !unknownData && decodedCount !== buffer.readUInt16BE(2)) fail('NetFlow v9 record count does not match its header');
    if (state.templates.size > this.maxTemplates) fail('too many templates in one exporter domain');
    // A sampling declaration anywhere in the message invalidates all records,
    // including records that preceded the options set in the same datagram.
    state.blocked = [...state.templates.values()].some(template => template.sampling);
    if (state.blocked) {
      records.length = 0;
      warnings.push('Sampling or unsupported selection metadata was advertised; exporter domain is blocked until templates expire or exporter restarts');
    }
    state.seen_at = now;
    state.export_ms = Math.max(previous?.export_ms ?? 0, exportMs);
    state.sequence = exportMs >= (previous?.export_ms ?? 0) ? sequence : previous.sequence;
    state.uptime = version === 9 && exportMs >= (previous?.export_ms ?? 0) ? uptime : previous?.uptime;
    this.domains.delete(key);
    this.domains.set(key, state);
    while (this.domains.size > this.maxDomains) this.domains.delete(this.domains.keys().next().value);
    return { batch_id, records, version, domain_id, sequence, warnings: [...new Set(warnings)] };
  }

  decodeV5(buffer) {
    if (buffer.length < 24) fail('truncated v5 header');
    const count = buffer.readUInt16BE(2);
    if (count > 30 || buffer.length !== 24 + count * 48) fail('v5 flow count does not match datagram');
    const nanoseconds = buffer.readUInt32BE(12);
    if (nanoseconds >= 1_000_000_000) fail('invalid v5 nanoseconds');
    const sampling = buffer.readUInt16BE(22);
    if ((sampling >> 14) !== 0 || (sampling & 0x3fff) > 1) fail('sampled exports cannot be used for quota accounting');
    const uptime = buffer.readUInt32BE(4), exportMs = buffer.readUInt32BE(8) * 1000 + Math.floor(nanoseconds / 1e6);
    const records = [];
    for (let i = 0; i < count; i++) {
      const record = buffer.subarray(24 + i * 48, 24 + (i + 1) * 48);
      const bytes = record.readUInt32BE(20);
      const start = uptimeTime(exportMs, uptime, record.readUInt32BE(24));
      const end = uptimeTime(exportMs, uptime, record.readUInt32BE(28));
      if (end < start) fail('flow end precedes flow start');
      if (bytes) records.push({ src: ipv4(record.subarray(0, 4)), dst: ipv4(record.subarray(4, 8)), bytes, started_at: iso(start), ended_at: iso(end) });
    }
    return { version: 5, domain_id: buffer.readUInt16BE(20), sequence: buffer.readUInt32BE(16), records, warnings: [] };
  }

  decodeV7(buffer) {
    // Cisco CNS NetFlow Collection Engine, Appendix B, tables B-5 and B-6.
    // The wire version selects this Catalyst format, never the NAS OS version.
    if (buffer.length < 24) fail('truncated v7 header');
    const count = buffer.readUInt16BE(2);
    if (count < 1 || count > 27 || buffer.length !== 24 + count * 52) fail('v7 flow count does not match datagram');
    const seconds = buffer.readUInt32BE(8), nanos = buffer.readUInt32BE(12);
    if (!seconds || nanos >= 1_000_000_000) fail('invalid v7 export timestamp');
    if (buffer.readUInt32BE(20) !== 0) fail('nonzero v7 reserved header bytes');
    const uptime = buffer.readUInt32BE(4), exportMs = seconds * 1000 + Math.floor(nanos / 1e6);
    const records = [];
    for (let offset = 24; offset < buffer.length; offset += 52) {
      const record = buffer.subarray(offset, offset + 52);
      // A destination-only aggregate lacks the remote endpoint needed for
      // bypass rules. Skip any validity flags or undocumented field layouts
      // because they make the accounting fields uncertain.
      if (!record.readUInt32BE(0) || !record.readUInt32BE(4) || !zeros(record.subarray(8, 14)) ||
          record[36] || record[37] || !zeros(record.subarray(40, 48))) continue;
      const packets = record.readUInt32BE(16), bytes = record.readUInt32BE(20);
      if (!packets || !bytes) continue;
      const first = record.readUInt32BE(24), last = record.readUInt32BE(28);
      if (!first && !last) continue;
      const start = uptimeTime(exportMs, uptime, first);
      const end = uptimeTime(exportMs, uptime, last);
      if (start < 0 || end < start) continue;
      records.push({ src: ipv4(record.subarray(0, 4)), dst: ipv4(record.subarray(4, 8)),
        bytes, started_at: iso(start), ended_at: iso(end) });
    }
    const skipped = count - records.length;
    const warnings = skipped ? [`NetFlow v7 skipped ${skipped} incomplete, flagged or invalid flow records`] : [];
    return { version: 7, domain_id: 0, sequence: buffer.readUInt32BE(16), records, warnings };
  }

  readTemplates(data, state, version, now, options) {
    let offset = 0, count = 0;
    while (offset < data.length) {
      const remaining = data.length - offset;
      if (remaining <= 3 && zeros(data.subarray(offset))) break;
      const headerLength = options ? 6 : 4;
      if (remaining < headerLength) fail('truncated template header');
      const id = data.readUInt16BE(offset);
      let fieldCount, scopeCount = 0;
      if (options && version === 9) {
        const scopeLength = data.readUInt16BE(offset + 2), optionLength = data.readUInt16BE(offset + 4);
        if (scopeLength % 4 || optionLength % 4 || scopeLength === 0) fail('invalid v9 options template lengths');
        scopeCount = scopeLength / 4;
        fieldCount = (scopeLength + optionLength) / 4;
      } else {
        fieldCount = data.readUInt16BE(offset + 2);
        if (options) scopeCount = data.readUInt16BE(offset + 4);
      }
      offset += headerLength;
      if (fieldCount === 0 && version === 10) {
        // Template withdrawals are supported even though exporters over UDP
        // should normally allow their templates to expire instead.
        if (id === (options ? 3 : 2)) {
          for (const [existingId, template] of state.templates) if (template.options === options) state.templates.delete(existingId);
        } else state.templates.delete(id);
        count++;
        continue;
      }
      if (id < 256 || fieldCount < 1 || fieldCount > 128 || (options && (scopeCount < 1 || scopeCount > fieldCount))) fail('invalid template identifier or field count');
      const fields = [];
      let recordLength = 0, unsupported = false, sampling = false;
      for (let i = 0; i < fieldCount; i++) {
        if (offset + 4 > data.length) fail('truncated template field');
        const rawType = data.readUInt16BE(offset), length = data.readUInt16BE(offset + 2);
        offset += 4;
        let type = rawType, enterprise = 0;
        if (version === 10 && (rawType & 0x8000)) {
          if (offset + 4 > data.length) fail('truncated enterprise template field');
          enterprise = data.readUInt32BE(offset);
          type &= 0x7fff;
          offset += 4;
          unsupported = true;
        }
        if (length < 1 || length === 65535) fail('variable length and zero length fields are unsupported');
        recordLength += length;
        if (recordLength > 65531) fail('template record is too long');
        const scope = options && i < scopeCount;
        if (!scope && !enterprise && SAMPLING_FIELDS.has(type)) sampling = true;
        fields.push({ type, length, enterprise, scope });
      }
      const types = fields.filter(f => !f.enterprise && !f.scope).map(f => f.type);
      if (new Set(fields.map(f => `${f.scope}:${f.enterprise}:${f.type}`)).size !== fields.length) unsupported = true;
      if (!options && !types.includes(1)) unsupported = true;
      // Both IPv4 and IPv6 endpoint pairs in a single record are ambiguous.
      if (!options && ((types.includes(8) && types.includes(27)) || (types.includes(12) && types.includes(28)))) unsupported = true;
      const layout = version === 9 && !options && !unsupported && !sampling ? v9UptimeLayout(fields) : null;
      state.templates.set(id, { id, fields, recordLength, options, unsupported, sampling, layout, seen_at: now });
      count++;
    }
    return count;
  }

  readData(data, template, state, context) {
    const count = Math.floor(data.length / template.recordLength);
    const padding = data.subarray(count * template.recordLength);
    if (padding.length > 3 || !zeros(padding)) fail('invalid data FlowSet padding or truncated record');
    if (count === 0 && data.length) fail('data FlowSet has no complete record');
    const records = [];
    if (template.unsupported) return { count, records, warning: `Template ${template.id} contains unsupported or ambiguous fields; data was not counted` };
    // Count and padding were verified for the whole set. Read only the five
    // quota fields without constructing a map and one buffer per field.
    if (template.layout) {
      const layout = template.layout;
      for (let i = 0; i < count; i++) {
        const pos = i * template.recordLength;
        const bytes = uintAt(data, pos + layout.bytes, layout.width);
        const start = uptimeTime(context.exportMs, context.uptime, data.readUInt32BE(pos + layout.first));
        const end = uptimeTime(context.exportMs, context.uptime, data.readUInt32BE(pos + layout.last));
        if (end < start) fail('flow end precedes flow start');
        if (bytes && this.compact) records.push(new WireFlow(
          data.readUInt32BE(pos + layout.src), data.readUInt32BE(pos + layout.dst), bytes, start, end
        ));
        else if (bytes) records.push({
          src: ipv4At(data, pos + layout.src), dst: ipv4At(data, pos + layout.dst),
          bytes, started_at: iso(start), ended_at: iso(end)
        });
      }
      return { count, records };
    }
    for (let i = 0; i < count; i++) {
      let offset = i * template.recordLength;
      const values = new Map();
      for (const field of template.fields) {
        const value = data.subarray(offset, offset + field.length);
        offset += field.length;
        if (!field.enterprise && !field.scope) values.set(field.type, value);
      }
      if (template.options) continue;
      const number = id => values.has(id) ? uint(values.get(id)) : undefined;
      const src = values.has(8) ? ipv4(values.get(8)) : values.has(27) ? ipv6(values.get(27)) : null;
      const dst = values.has(12) ? ipv4(values.get(12)) : values.has(28) ? ipv6(values.get(28)) : null;
      if (!src || !dst || (src.includes(':') !== dst.includes(':'))) fail('template does not contain one matching source/destination address pair');
      const bytes = number(1);
      let start, end;
      if (values.has(152) && values.has(153)) { start = number(152); end = number(153); }
      else if (values.has(150) && values.has(151)) { start = number(150) * 1000; end = number(151) * 1000; }
      else if (values.has(22) && values.has(21)) {
        if (context.version === 9) {
          start = uptimeTime(context.exportMs, context.uptime, number(22));
          end = uptimeTime(context.exportMs, context.uptime, number(21));
        } else if (values.has(160)) {
          start = number(160) + number(22);
          end = number(160) + number(21);
        }
      }
      if (start === undefined || end === undefined) return { count, records: [], warning: `Template ${template.id} lacks supported flow start/end timestamps; data was not counted` };
      if (end < start) fail('flow end precedes flow start');
      if (bytes) records.push({ src, dst, bytes, started_at: iso(start), ended_at: iso(end) });
    }
    return { count, records };
  }
}
