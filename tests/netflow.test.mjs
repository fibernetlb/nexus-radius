import test from 'node:test';
import assert from 'node:assert/strict';
import { NetflowDecoder } from '../src/netflow.mjs';

const EXPORT_SECONDS = 1_790_000_000;
const int = (value, length = 4) => { const b = Buffer.alloc(length); let n = BigInt(value); for (let i = length - 1; i >= 0; i--) { b[i] = Number(n & 255n); n >>= 8n; } return b; };
const address = value => Buffer.from(value.split('.').map(Number));
const set = (id, data) => Buffer.concat([int(id, 2), int(data.length + 4, 2), data]);
const template = (id, fields) => Buffer.concat([int(id, 2), int(fields.length, 2), ...fields.map(([type, length]) => Buffer.concat([int(type, 2), int(length, 2)]))]);
const v9 = (sets, { count = 1, sequence = 1, domain = 1, uptime = 100000, exported = EXPORT_SECONDS } = {}) => Buffer.concat([int(9, 2), int(count, 2), int(uptime), int(exported), int(sequence), int(domain), ...sets]);
const ipfix = (sets, { sequence = 1, domain = 1, exported = EXPORT_SECONDS } = {}) => { const body = Buffer.concat(sets); return Buffer.concat([int(10, 2), int(16 + body.length, 2), int(exported), int(sequence), int(domain), body]); };
const fields9 = [[8, 4], [12, 4], [1, 4], [22, 4], [21, 4]];
const record9 = (bytes = 1024) => Buffer.concat([address('10.1.0.2'), address('203.0.113.5'), int(bytes), int(90000), int(99000)]);
const fields10 = [[8, 4], [12, 4], [1, 8], [152, 8], [153, 8]];
const record10 = (bytes = 2048) => Buffer.concat([address('10.1.0.2'), address('203.0.113.5'), int(bytes, 8), int(EXPORT_SECONDS * 1000 - 5000, 8), int(EXPORT_SECONDS * 1000 - 1000, 8)]);
function v5({ sampling = 0, uptime = 100000, start = 90000, end = 99000 } = {}) {
  const b = Buffer.alloc(72);
  b.writeUInt16BE(5); b.writeUInt16BE(1, 2); b.writeUInt32BE(uptime, 4); b.writeUInt32BE(EXPORT_SECONDS, 8); b.writeUInt32BE(7, 16); b.writeUInt16BE(sampling, 22);
  address('10.1.0.2').copy(b, 24); address('203.0.113.5').copy(b, 28); b.writeUInt32BE(12345, 44); b.writeUInt32BE(start, 48); b.writeUInt32BE(end, 52);
  return b;
}

test('v5 delta bytes, UTC times and stable replay batch identity', () => {
  const decoder = new NetflowDecoder();
  const parsed = decoder.decode(v5(), '192.0.2.1');
  assert.equal(parsed.version, 5); assert.equal(parsed.sequence, 7);
  assert.deepEqual(parsed.records[0], { src: '10.1.0.2', dst: '203.0.113.5', bytes: 12345, started_at: new Date(EXPORT_SECONDS * 1000 - 10000).toISOString(), ended_at: new Date(EXPORT_SECONDS * 1000 - 1000).toISOString() });
  assert.equal(decoder.decode(v5(), '192.0.2.1').batch_id, parsed.batch_id);
  assert.notEqual(decoder.decode(v5(), '192.0.2.2').batch_id, parsed.batch_id);
});
test('v5 rejects sampling, truncation and invalid nano fractions', () => {
  const d = new NetflowDecoder();
  for (const sampling of [2, 0x4001, 0x8000]) assert.throws(() => d.decode(v5({ sampling }), '192.0.2.1'), /sampled/);
  assert.throws(() => d.decode(v5().subarray(0, 60), '192.0.2.1'), /count/);
  const b = v5(); b.writeUInt32BE(1_000_000_000, 12);
  assert.throws(() => d.decode(b, '192.0.2.1'), /nanoseconds/);
});
test('v5 uptime rollover resolves flow timestamps before exporter time', () => {
  const result = new NetflowDecoder().decode(v5({ uptime: 100, start: 0xffffff00, end: 90 }), '192.0.2.1');
  assert.equal(Date.parse(result.records[0].ended_at), EXPORT_SECONDS * 1000 - 10);
  assert.equal(Date.parse(result.records[0].started_at), EXPORT_SECONDS * 1000 - 356);
});
test('v9 templates decode subsequent datagrams and are isolated by domain, IP and port', () => {
  const d = new NetflowDecoder();
  d.decode(v9([set(0, template(256, fields9))]), '192.0.2.1', 2000);
  const packet = v9([set(256, record9())], { sequence: 2 });
  assert.equal(d.decode(packet, '192.0.2.1', 2000).records[0].bytes, 1024);
  for (const [ip, port, domain] of [['192.0.2.2', 2000, 1], ['192.0.2.1', 2001, 1], ['192.0.2.1', 2000, 2]]) {
    const result = d.decode(v9([set(256, record9())], { domain }), ip, port);
    assert.deepEqual(result.records, []); assert.match(result.warnings[0], /missing/);
  }
});
test('v9 template expiry and exporter reboot never guess record formats', () => {
  let now = 0;
  const d = new NetflowDecoder({ now: () => now, template_ttl_ms: 1000 });
  d.decode(v9([set(0, template(256, fields9))]), '192.0.2.1');
  now = 1001;
  assert.equal(d.decode(v9([set(256, record9())], { sequence: 2 }), '192.0.2.1').records.length, 0);
  d.decode(v9([set(0, template(256, fields9))], { sequence: 3 }), '192.0.2.1');
  assert.equal(d.decode(v9([set(256, record9())], { uptime: 100, exported: EXPORT_SECONDS + 1 }), '192.0.2.1').records.length, 0);
});
test('v9 options sampling declaration blocks preceding flow records as well', () => {
  const opts = Buffer.concat([int(300, 2), int(4, 2), int(4, 2), int(1, 2), int(4, 2), int(34, 2), int(4, 2)]);
  const packet = v9([set(0, template(256, fields9)), set(256, record9()), set(1, opts)], { count: 3 });
  const result = new NetflowDecoder().decode(packet, '192.0.2.1');
  assert.deepEqual(result.records, []); assert.match(result.warnings[0], /Sampling/);
});
test('IPFIX uses 64 bit delta counters and absolute millisecond timestamps', () => {
  const result = new NetflowDecoder().decode(ipfix([set(2, template(256, fields10)), set(256, record10(5_000_000_000))]), '192.0.2.1');
  assert.equal(result.version, 10); assert.equal(result.records[0].bytes, 5_000_000_000);
  assert.equal(Date.parse(result.records[0].ended_at), EXPORT_SECONDS * 1000 - 1000);
});
test('IPFIX IPv6 endpoints retain their complete address', () => {
  const src = Buffer.from('20010db8000000000000000000000001', 'hex');
  const dst = Buffer.from('20010db8000100000000000000000002', 'hex');
  const fields = [[27, 16], [28, 16], [1, 4], [150, 4], [151, 4]];
  const record = Buffer.concat([src, dst, int(100), int(EXPORT_SECONDS - 3), int(EXPORT_SECONDS - 1)]);
  const result = new NetflowDecoder().decode(ipfix([set(2, template(256, fields)), set(256, record)]), '2001:db8::ff');
  assert.equal(result.records[0].src, '2001:db8::1'); assert.equal(result.records[0].dst, '2001:db8:1::2');
});
test('IPFIX cumulative-only counters, enterprise fields and missing times are skipped', () => {
  const d = new NetflowDecoder();
  const cumulativeFields = [[8, 4], [12, 4], [85, 8], [152, 8], [153, 8]];
  assert.equal(d.decode(ipfix([set(2, template(256, cumulativeFields)), set(256, record10())]), '192.0.2.1').records.length, 0);
  const noTimes = [[8, 4], [12, 4], [1, 4]];
  const result = d.decode(ipfix([set(2, template(257, noTimes)), set(257, record9().subarray(0, 12))]), '192.0.2.1');
  assert.equal(result.records.length, 0); assert.match(result.warnings[0], /timestamps/);
  const enterpriseTemplate = Buffer.concat([template(258, fields10).subarray(0, 2), int(6, 2), template(258, fields10).subarray(4), int(0x8001, 2), int(4, 2), int(29305)]);
  const enterprise = d.decode(ipfix([set(2, enterpriseTemplate), set(258, Buffer.concat([record10(), int(20)]))]), '192.0.2.1');
  assert.equal(enterprise.records.length, 0); assert.match(enterprise.warnings[0], /unsupported/);
});
test('malformed FlowSet and IPFIX message lengths and unsafe counters fail closed', () => {
  const d = new NetflowDecoder();
  const bad = ipfix([set(2, template(256, fields10))]); bad.writeUInt16BE(17, 2);
  assert.throws(() => d.decode(bad, '192.0.2.1'), /message length/);
  const badSet = v9([Buffer.from([0, 0, 255, 255])]);
  assert.throws(() => d.decode(badSet, '192.0.2.1'), /FlowSet length/);
  assert.throws(() => d.decode(ipfix([set(2, template(256, fields10)), set(256, record10(9007199254740992n))]), '192.0.2.1'), /safe integer/);
  assert.throws(() => d.decode(v9([set(0, template(256, fields9))], { count: 2 }), '192.0.2.1'), /record count/);
});
test('malformed datagrams cannot install their earlier valid templates', () => {
  const d = new NetflowDecoder();
  const packet = v9([set(0, template(256, fields9)), Buffer.from([0, 0, 255, 255])], { count: 2 });
  assert.throws(() => d.decode(packet, '192.0.2.1'));
  assert.equal(d.decode(v9([set(256, record9())]), '192.0.2.1').records.length, 0);
});
test('IPFIX template withdrawals prevent decoding with withdrawn definitions', () => {
  const d = new NetflowDecoder();
  d.decode(ipfix([set(2, template(256, fields10))]), '192.0.2.1');
  d.decode(ipfix([set(2, Buffer.concat([int(256, 2), int(0, 2)]))]), '192.0.2.1');
  assert.equal(d.decode(ipfix([set(256, record10())]), '192.0.2.1').records.length, 0);
});
