import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { NetflowDecoder } from '../src/netflow.mjs';
import { createService } from '../src/service.mjs';

const exporter = '192.0.2.10', seconds = 1_790_000_000, now = seconds * 1000 + 123;
const subscriber = '100.64.10.2', remote = '203.0.113.7';
const ip = value => Buffer.from(value.split('.').map(Number));
function flow({ src = subscriber, dst = remote, packets = 5, bytes = 2048, first = 92000, last = 98000 } = {}) {
  const row = Buffer.alloc(52);
  ip(src).copy(row, 0);
  ip(dst).copy(row, 4);
  row.writeUInt16BE(11, 14);
  row.writeUInt32BE(packets, 16);
  row.writeUInt32BE(bytes, 20);
  row.writeUInt32BE(first, 24);
  row.writeUInt32BE(last, 28);
  row.writeUInt16BE(4000, 32);
  row.writeUInt16BE(443, 34);
  row[38] = 6;
  row[39] = 16;
  ip('192.0.2.99').copy(row, 48);
  return row;
}
function packet(rows, uptime = 100000) {
  const header = Buffer.alloc(24);
  header.writeUInt16BE(7);
  header.writeUInt16BE(rows.length, 2);
  header.writeUInt32BE(uptime, 4);
  header.writeUInt32BE(seconds, 8);
  header.writeUInt32BE(123456789, 12);
  header.writeUInt32BE(0xfedcba98, 16);
  return Buffer.concat([header, ...rows]);
}

test('Cisco v7 uses the full 52-byte stride, delta octets, millisecond times and exporter-scoped replay identity', () => {
  const decoder = new NetflowDecoder();
  const datagram = packet([flow(), flow({ src: remote, dst: subscriber, packets: 4_000_000, bytes: 0xffffffff })]);
  const result = decoder.decode(datagram, exporter);
  assert.equal(result.version, 7);
  assert.equal(result.domain_id, 0);
  assert.equal(result.sequence, 0xfedcba98);
  assert.deepEqual(result.warnings, []);
  const times = { started_at: new Date(now - 8000).toISOString(), ended_at: new Date(now - 2000).toISOString() };
  assert.deepEqual(result.records, [
    { src: subscriber, dst: remote, bytes: 2048, ...times },
    { src: remote, dst: subscriber, bytes: 0xffffffff, ...times }
  ]);
  assert.equal(decoder.decode(datagram, exporter, 2055).batch_id, result.batch_id);
  assert.notEqual(decoder.decode(datagram, '192.0.2.11').batch_id, result.batch_id);
  assert.equal(decoder.domains.size, 0);
});

test('Cisco v7 accepts 27 flows and reconstructs switch uptime rollover', () => {
  const frames = Array.from({ length: 27 }, () => flow({ first: 0xffffff00, last: 90 }));
  const result = new NetflowDecoder().decode(packet(frames, 100), exporter);
  assert.equal(result.records.length, 27);
  assert.equal(Date.parse(result.records[26].started_at), now - 356);
  assert.equal(Date.parse(result.records[26].ended_at), now - 10);
});

test('Cisco v7 rejects malformed framing, extra bytes, v5-sized records and invalid header fields', () => {
  const decoder = new NetflowDecoder();
  const valid = packet([flow()]);
  const bad = [valid.subarray(0, 23), valid.subarray(0, -1), valid.subarray(0, -4),
    Buffer.concat([valid, Buffer.alloc(4)]), packet([]), packet(Array(28).fill(flow()))];
  for (const [offset, value] of [[8, 0], [12, 1_000_000_000], [20, 2]]) {
    const copy = Buffer.from(valid);
    copy.writeUInt32BE(value, offset);
    bad.push(copy);
  }
  for (const data of bad) assert.throws(() => decoder.decode(data, exporter), /NetFlow: .*v7/);
});

test('Cisco v7 skips incomplete endpoints, counters, invalid time ranges, flags and reserved fields individually', () => {
  const decoder = new NetflowDecoder();
  const invalid = [flow({ src: '0.0.0.0' }), flow({ dst: '0.0.0.0' }), flow({ bytes: 0 }), flow({ packets: 0 }),
    flow({ first: 99000, last: 98000 }), flow({ first: 0, last: 0 })];
  for (const offset of [8, 13, 36, 37, 40, 44, 46, 47]) {
    const row = flow();
    row[offset] = 1;
    invalid.push(row);
  }
  const mixed = decoder.decode(packet([...invalid, flow({ bytes: 1234 })]), exporter);
  assert.deepEqual(mixed.records.map(record => record.bytes), [1234]);
  assert.equal(mixed.warnings.length, 1);
  assert.match(mixed.warnings[0], new RegExp('skipped ' + invalid.length));
  const rejected = decoder.decode(packet(invalid), exporter);
  assert.equal(rejected.records.length, 0);
  assert.equal(rejected.warnings.length, 1);
});

test('only complete v7 flows reach subscriber quota, subnet bypass and duplicate accounting', t => {
  t.mock.method(Date, 'now', () => now);
  const secret = () => randomBytes(20).toString('hex') + 'Aa!';
  const password = secret();
  const s = createService({ adminEmail: 'v7-test', adminPassword: password, encryptionKey: randomBytes(32).toString('hex'), timezone: 'UTC' });
  t.after(() => s.close());
  const actor = s.login('v7-test', password).actor;
  s.createNas(actor, { name: 'Test v7 edge', ip: exporter, exporter_ip: exporter, secret: secret() });
  const plan = s.createPlan(actor, { name: 'Test v7 plan', price_cents: 100, currency: 'USD', cycle_days: 30,
    daily_quota_bytes: 1000, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000 });
  const user = s.createSubscriber(actor, { name: 'Test subscriber', username: 'v7-user', password: secret(), plan_id: plan.id });
  const [invoice] = s.listInvoices(actor);
  s.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference: 'Synthetic v7 payment' });
  s.accounting({ 'NAS-IP-Address': exporter, 'User-Name': user.username, 'Acct-Session-Id': 'v7-session',
    'Acct-Status-Type': 'Start', 'Event-Timestamp': seconds - 30, 'Framed-IP-Address': subscriber });
  s.createBypass(actor, { name: 'Local cache', cidr: '198.51.100.0/24' });
  const decoder = new NetflowDecoder();
  const bytes = packet([flow({ src: remote, dst: subscriber, bytes: 1000 }),
    flow({ dst: '198.51.100.22', bytes: 3500 }), flow({ src: '0.0.0.0', dst: subscriber, bytes: 7000 })]);
  const ingest = () => s.ingestFlow({ exporter_ip: exporter, ...decoder.decode(bytes, exporter) });
  assert.equal(ingest().accepted, 2);
  assert.equal(ingest().duplicate, true);
  const usage = s.db.prepare('SELECT chargeable_bytes,bypass_bytes FROM daily_usage WHERE subscriber_id=?').get(user.id);
  assert.deepEqual({ ...usage }, { chargeable_bytes: 1000, bypass_bytes: 3500 });
});
