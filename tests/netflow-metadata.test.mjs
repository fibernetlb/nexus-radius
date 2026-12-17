import test from 'node:test';
import assert from 'node:assert/strict';
import { NetflowDecoder } from '../src/netflow.mjs';

const exporter = '192.0.2.1', seconds = 1_790_000_000;
const src = Buffer.from([100, 64, 10, 2]), dst = Buffer.from([203, 0, 113, 7]);
const quota = { src: '100.64.10.2', dst: '203.0.113.7', bytes: 9876,
  started_at: new Date((seconds - 5) * 1000).toISOString(), ended_at: new Date((seconds - 1) * 1000).toISOString() };
const metadata = (protocol, src_port = null, dst_port = null) => ({ protocol, src_port, dst_port });
function int(value, length = 2) {
  const data = Buffer.alloc(length);
  data.writeUIntBE(value, 0, length);
  return data;
}

function fixed(version, rows) {
  const header = Buffer.alloc(24);
  header.writeUInt16BE(version);
  header.writeUInt16BE(rows.length, 2);
  header.writeUInt32BE(100000, 4);
  header.writeUInt32BE(seconds, 8);
  return Buffer.concat([header, ...rows.map(([protocol, source, destination, flags = 0]) => {
    const row = Buffer.alloc(version === 5 ? 48 : 52);
    src.copy(row);
    dst.copy(row, 4);
    row.writeUInt32BE(8, 16);
    row.writeUInt32BE(quota.bytes, 20);
    row.writeUInt32BE(95000, 24);
    row.writeUInt32BE(99000, 28);
    row.writeUInt16BE(source, 32);
    row.writeUInt16BE(destination, 34);
    row[36] = flags;
    row[37] = version === 5 ? 16 : 0;
    row[38] = protocol;
    return row;
  })]);
}

function templated(version, optional) {
  const fields = [[8, src], ...optional, [12, dst], [1, int(quota.bytes, 4)],
    [150, int(seconds - 5, 4)], [151, int(seconds - 1, 4)]];
  const set = (id, body) => Buffer.concat([int(id), int(body.length + 4), body]);
  const template = set(version === 9 ? 0 : 2, Buffer.concat([int(256), int(fields.length),
    ...fields.flatMap(([type, value]) => [int(type), int(value.length)])]));
  const data = set(256, Buffer.concat(fields.map(([, value]) => value)));
  const packet = body => {
    const header = Buffer.alloc(version === 9 ? 20 : 16);
    header.writeUInt16BE(version);
    header.writeUInt16BE(version === 9 ? 1 : header.length + body.length, 2);
    header.writeUInt32BE(seconds, version === 9 ? 8 : 4);
    return Buffer.concat([header, body]);
  };
  return [packet(template), packet(data)];
}

for (const version of [5, 7]) {
  test(`v${version} keeps quota and replay identity, filters flags and exposes only transport ports`, () => {
    const rows = [[6, 50000, 443], [1, 0, 0x800], [17, 53, 65535], [132, 9090, 42]];
    if (version === 7) rows.splice(1, 0, [6, 2000, 80, 1]);
    const packet = fixed(version, rows);
    const plain = new NetflowDecoder().decode(packet, exporter);
    const enabled = new NetflowDecoder({ transport: true }).decode(packet, exporter);
    assert.deepEqual(plain.records, [quota, quota, quota, quota]);
    assert.equal(plain.warnings.length, version === 7 ? 1 : 0);
    const expected = [metadata(6, 50000, 443), metadata(1), metadata(17, 53, 65535), metadata(132, 9090, 42)];
    assert.deepEqual(enabled, { ...plain, records: expected.map(fields => ({ ...quota, ...fields })) });
  });
}

for (const version of [9, 10]) {
  test(`v${version} can toggle transport per packet with an existing template`, () => {
    const decoder = new NetflowDecoder();
    const [template, data] = templated(version, [[11, int(53)], [4, int(17, 1)], [7, int(65000)]]);
    decoder.decode(template, exporter);
    const plain = decoder.decode(data, exporter);
    assert.deepEqual(plain.records, [quota]);
    decoder.transport = true;
    assert.deepEqual(decoder.decode(data, exporter), { ...plain, records: [{ ...quota, ...metadata(17, 65000, 53) }] });
    decoder.transport = false;
    assert.deepEqual(decoder.decode(data, exporter), plain);
  });

  test(`v${version} missing, malformed or non-port fields leave accounting intact`, () => {
    const decoder = new NetflowDecoder({ transport: true });
    for (const [fields, expected] of [
      [[], metadata(null)],
      [[[7, int(443)], [11, int(22)]], metadata(null)],
      [[[4, int(6, 2)], [11, int(80)]], metadata(null)],
      [[[4, int(58, 1)], [7, int(8)], [11, int(0x8000)]], metadata(58)],
      [[[4, int(132, 1)], [7, Buffer.alloc(9, 255)], [11, int(443)]], metadata(132, null, 443)],
      [[[4, int(6, 1)], [7, int(8080)], [11, int(80, 3)]], metadata(6, 8080)],
      [[[4, int(17, 1)], [7, int(0)], [11, int(53, 1)]], metadata(17, null, version === 10 ? 53 : null)]
    ]) {
      const [template, data] = templated(version, fields);
      decoder.decode(template, exporter);
      const batch = decoder.decode(data, exporter);
      assert.deepEqual(batch.warnings, []);
      assert.deepEqual(batch.records, [{ ...quota, ...expected }]);
    }
  });
}
