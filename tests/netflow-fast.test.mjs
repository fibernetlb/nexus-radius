import test from 'node:test';
import assert from 'node:assert/strict';
import { NetflowDecoder, WireFlow } from '../src/netflow.mjs';

const exporter = '192.0.2.8', epoch = Date.UTC(2030, 0, 1);
const digits = (n, width = 4) => {
  const value = Buffer.alloc(8);
  value.writeBigUInt64BE(BigInt(n));
  return value.subarray(8 - width);
};
const set = (id, data) => Buffer.concat([digits(id, 2), digits(data.length + 4, 2), data]);
const packet = (count, ...sets) => Buffer.concat([
  digits(9, 2), digits(count, 2), digits(100), digits(epoch / 1000), digits(7), digits(1), ...sets
]);
const fields = [
  [21, 4, 99], [7, 2, 80], [12, 4, 0xcb0071ff], [1, 6, 0xffffffffffff],
  [4, 1, 6], [22, 4, 0xfffffffe], [8, 4, 0x64400001]
];
const template = layout => set(0, Buffer.concat([
  digits(256, 2), digits(layout.length, 2), ...layout.flatMap(([id, n]) => [digits(id, 2), digits(n, 2)])
]));
const record = layout => Buffer.concat(layout.map(([, n, value]) => digits(value, n)));
const data = layout => set(256, record(layout));
const expected = {
  src:'100.64.0.1', dst:'203.0.113.255', bytes:0xffffffffffff,
  started_at:new Date(epoch - 102).toISOString(), ended_at:new Date(epoch - 1).toISOString()
};

test('v9 respects field order, byte counter widths, uptime rollover, padding and zero-byte records', () => {
  const d = new NetflowDecoder();
  for (let width = 1; width <= 8; width++) {
    const n = width <= 6 ? 2 ** (8 * width) - 1 : Number.MAX_SAFE_INTEGER;
    const layout = fields.map(f => f[0] === 1 ? [1, width, n] : f);
    if (width % 2) layout.reverse();
    const empty = layout.map(f => f[0] === 1 ? [1, width, 0] : f);
    const rows = Buffer.concat([record(empty),record(layout),record(layout),Buffer.alloc(3)]);
    const result = d.decode(packet(4, template(layout), set(256, rows)), exporter);
    assert.deepEqual(result.records, [{...expected,bytes:n},{...expected,bytes:n}]);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(d.decode(packet(1, data(layout)), exporter).records, [{...expected,bytes:n}]);
  }
});

test('template changes in rejected packets cannot alter a cached v9 layout', () => {
  const d = new NetflowDecoder();
  d.decode(packet(1, template(fields)), exporter);
  const changed = [...fields].reverse();
  const invalid = changed.map(f => f[0] === 21 ? [21, 4, 0xffffff00] : f);
  assert.throws(() => d.decode(packet(2, template(changed), data(invalid)), exporter), /end precedes/);
  const broken = Buffer.concat([record(changed), Buffer.of(1)]);
  assert.throws(() => d.decode(packet(2, template(changed), set(256, broken)), exporter), /padding/);
  assert.deepEqual(d.decode(packet(1, data(fields)), exporter).records, [expected]);
  assert.deepEqual(d.decode(packet(2, template(changed), data(changed)), exporter).records, [expected]);
});

test('v9 retains absolute time precedence, unsafe integer checks and sampling rejection', () => {
  const parse = layout => new NetflowDecoder().decode(packet(2, template(layout), data(layout)), exporter);
  const absolute = [...fields, [152,8,epoch-8000], [153,8,epoch-4000]];
  assert.deepEqual(parse(absolute).records, [{...expected,
    started_at:new Date(epoch-8000).toISOString(), ended_at:new Date(epoch-4000).toISOString()}]);
  for (const width of [7,8]) {
    assert.throws(() => parse(fields.map(f => f[0] === 1 ? [1,width,2n**53n] : f)), /safe integer/);
  }
  assert.throws(() => parse(fields.map(f => f[0] === 8 ? [8,3,0] : f)), /IPv4 field/);
  const duplicate = parse([...fields,[1,4,9]]);
  assert.deepEqual(duplicate.records, []);
  assert.match(duplicate.warnings[0], /ambiguous/);
  const sampled = parse([...fields,[34,4,10]]);
  assert.deepEqual(sampled.records, []);
  assert.match(sampled.warnings[0], /Sampling/);
});

function unpack(flow) {
  if (!(flow instanceof WireFlow)) return flow;
  const ip = n => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255].join('.');
  return {
    src:ip(flow.src), dst:ip(flow.dst), bytes:flow.bytes,
    started_at:new Date(flow.start).toISOString(), ended_at:new Date(flow.end).toISOString()
  };
}

test('compact v9 retains unsigned addresses, exact wide counters, replay identity and uptime rollover', () => {
  const normal = new NetflowDecoder(), compact = new NetflowDecoder({compact:true});
  for (let width = 1; width <= 8; width++) {
    const bytes = width < 7 ? 2 ** (8 * width) - 1 : Number.MAX_SAFE_INTEGER;
    const layout = fields.map(f => f[0] === 1 ? [1,width,bytes] : f);
    const zero = layout.map(f => f[0] === 1 ? [1,width,0] : f);
    const p = packet(3, template(layout), data(zero), data(layout));
    const a = normal.decode(p,exporter), b = compact.decode(p,exporter);
    assert.deepEqual(a.records,[{...expected,bytes}]);
    assert.deepEqual(b.records,[new WireFlow(0x64400001,0xcb0071ff,bytes,epoch-102,epoch-1)]);
    assert.deepEqual({...b,records:b.records.map(unpack)},a);
  }
});

test('a mixed v9 datagram can switch between compact and absolute-time templates on the same ID', () => {
  const normal = new NetflowDecoder(), compact = new NetflowDecoder({compact:true});
  const absolute = [...fields,[152,8,epoch-8000],[153,8,epoch-4000]];
  const p = packet(6,template(fields),data(fields),template(absolute),data(absolute),template(fields),data(fields));
  const a = normal.decode(p,exporter), b = compact.decode(p,exporter);
  assert.deepEqual(b.records.map(r=>r instanceof WireFlow),[true,false,true]);
  assert.deepEqual({...b,records:b.records.map(unpack)},a);
  const sampled = [...fields,[34,4,3]];
  const blocked = packet(3,data(fields),template(sampled),data(sampled));
  assert.deepEqual(compact.decode(blocked,exporter),normal.decode(blocked,exporter));
  assert.deepEqual(compact.decode(packet(1,data(sampled)),exporter).records,[]);
});

test('compact and ordinary decoding reject invalid clocks and unsafe counters before installing a template', () => {
  const early = packet(2,template(fields),data(fields));
  early.writeUInt32BE(0,8);
  const reversed = fields.map(f=>f[0]===21?[21,4,0xffffff00]:f);
  const unsafe = fields.map(f=>f[0]===1?[1,8,2n**53n]:f);
  for (const compact of [true,false]) {
    const d = new NetflowDecoder({compact});
    assert.throws(()=>d.decode(early,exporter),/invalid flow timestamp/);
    assert.throws(()=>d.decode(packet(2,template(reversed),data(reversed)),exporter),/end precedes/);
    assert.throws(()=>d.decode(packet(2,template(unsafe),data(unsafe)),exporter),/safe integer/);
    assert.match(d.decode(packet(1,data(fields)),exporter).warnings[0],/missing/);
  }
  for (const n of [-1,0.5,NaN,8640000000000001]) {
    assert.throws(()=>new WireFlow(0,0xffffffff,1,0,n),/invalid flow timestamp/);
  }
  assert.throws(()=>new WireFlow(0x100000000,1,1,0,0),/invalid IPv4/);
  assert.throws(()=>new WireFlow(1,-1,1,0,0),/invalid IPv4/);
  assert.throws(()=>new WireFlow(0,1,Number.MAX_SAFE_INTEGER+1,0,1),/safe integer/);
  assert.throws(()=>new WireFlow(0,1,1,2,1),/end precedes/);
});
