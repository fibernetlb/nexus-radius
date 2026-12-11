import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createHash, createHmac } from 'node:crypto';
import { buildCoAPacket, validateCoAResponse, sendCoA } from '../src/coa.mjs';

const secret = 'test-only-shared-secret-abcdef';
const options = { secret, username: 'subscriber.1', session_id: 'session-1', rate: '2048/1024', identifier: 15, timestamp: 1_790_000_000 };
function attributes(packet) {
  const result = [];
  for (let offset = 20; offset < packet.length;) {
    const length = packet[offset + 1];
    assert.ok(length >= 2 && offset + length <= packet.length);
    result.push({ type: packet[offset], value: packet.subarray(offset + 2, offset + length) });
    offset += length;
  }
  return result;
}
function response(request, { code = request[0] === 40 ? 41 : 44, messageAuth = false, errorCause, wrongMac = false } = {}) {
  const attributes = [];
  if (errorCause !== undefined) { const b = Buffer.alloc(6); b[0] = 101; b[1] = 6; b.writeUInt32BE(errorCause, 2); attributes.push(b); }
  if (messageAuth) attributes.push(Buffer.concat([Buffer.from([80, 18]), Buffer.alloc(16)]));
  const header = Buffer.alloc(20); header[0] = code; header[1] = request[1]; header.writeUInt16BE(20 + attributes.reduce((n, b) => n + b.length, 0), 2); request.copy(header, 4, 4, 20);
  const packet = Buffer.concat([header, ...attributes]);
  if (messageAuth) {
    createHmac('md5', secret).update(packet).digest().copy(packet, packet.length - 16);
    if (wrongMac) packet[packet.length - 1] ^= 1;
  }
  createHash('md5').update(packet).update(secret).digest().copy(packet, 4);
  return packet;
}

test('CoA request authenticators follow RFC5176 zero-field ordering', () => {
  const packet = buildCoAPacket(options);
  assert.equal(packet[0], 43); assert.equal(packet[1], 15); assert.equal(packet.readUInt16BE(2), packet.length);
  const requestHash = Buffer.from(packet); requestHash.fill(0, 4, 20);
  assert.deepEqual(packet.subarray(4, 20), createHash('md5').update(requestHash).update(secret).digest());
  requestHash.fill(0, requestHash.length - 16);
  assert.deepEqual(packet.subarray(packet.length - 16), createHmac('md5', secret).update(requestHash).digest());
  assert.equal(buildCoAPacket({ ...options, disconnect: true })[0], 40);
  assert.throws(() => buildCoAPacket({ ...options, rate: '2048;bad' }), /downstream/);
});
test('responses require identifier, code, authenticator and any supplied HMAC to match', () => {
  const request = buildCoAPacket(options);
  assert.deepEqual(validateCoAResponse(response(request), request, secret), { ok: true, detail: 'CoA acknowledged' });
  assert.equal(validateCoAResponse(response(request, { messageAuth: true }), request, secret).ok, true);
  assert.equal(validateCoAResponse(response(request, { wrongMac: true, messageAuth: true }), request, secret), null);
  assert.equal(validateCoAResponse(response(request), request, 'wrong-secret'), null);
  const wrongId = response(request); wrongId[1] ^= 1;
  assert.equal(validateCoAResponse(wrongId, request, secret), null);
  assert.equal(validateCoAResponse(response(request, { code: 41 }), request, secret), null);
  assert.equal(validateCoAResponse(response(request).subarray(0, 18), request, secret), null);
});
test('authenticated NAK includes Error-Cause and does not report success', () => {
  const request = buildCoAPacket(options);
  const result = validateCoAResponse(response(request, { code: 45, errorCause: 503, messageAuth: true }), request, secret);
  assert.equal(result.ok, false); assert.match(result.detail, /503/);
});
test('default Filter-Id profile includes optional NAS and framed IPv4 selectors', () => {
  const list = attributes(buildCoAPacket({ ...options, nas_ip: '192.0.2.10', framed_ip: '100.64.0.2' }));
  assert.equal(list.find(a => a.type === 11).value.toString(), options.rate);
  assert.equal(list.filter(a => a.type === 26).length, 0);
  assert.deepEqual([...list.find(a => a.type === 4).value], [192, 0, 2, 10]);
  assert.deepEqual([...list.find(a => a.type === 8).value], [100, 64, 0, 2]);
  for (const field of ['nas_ip', 'framed_ip']) for (const value of ['::1', 'localhost', '192.0.2.999', '']) assert.throws(() => buildCoAPacket({ ...options, [field]: value }), /IPv4/);
});
test('dashboard split profile encodes native Mikrotik and Cisco vendor attributes without Filter-Id', () => {
  const packet = buildCoAPacket({ ...options, rate: '30000/10000', rate_profile: 'dashboard-split', international_kbps: 2048, nas_ip: '192.0.2.10', framed_ip: '100.64.0.2' });
  const list = attributes(packet);
  assert.equal(list.some(a => a.type === 11), false);
  const vendors = list.filter(a => a.type === 26).map(a => ({ vendor: a.value.readUInt32BE(0), type: a.value[4], length: a.value[5], text: a.value.subarray(6).toString() }));
  assert.deepEqual(vendors.map(({ vendor, type, text }) => ({ vendor, type, text })), [
    { vendor: 14988, type: 8, text: '0k/30000k' },
    { vendor: 9, type: 1, text: 'QOS;1220=2048k;1120=30000k;1320=30000k;1420=30000k;1520=30000k;1620=30000k;1720=30000k;1820=30000k;1920=30000k' }
  ]);
  for (const vendor of vendors) assert.equal(vendor.length, Buffer.byteLength(vendor.text) + 2);
  assert.equal(validateCoAResponse(response(packet, { messageAuth: true }), packet, secret).ok, true);
});
test('dashboard split rate bounds and selector-only Disconnect packets fail closed', () => {
  for (const rate of [64, 1000000]) assert.doesNotThrow(() => buildCoAPacket({ ...options, rate: `${rate}/1024`, rate_profile: 'dashboard-split', international_kbps: rate }));
  for (const rate of [1, 63, 1000001]) assert.throws(() => buildCoAPacket({ ...options, rate: `${rate}/1024`, rate_profile: 'dashboard-split', international_kbps: 2048 }), /Local download/);
  for (const rate of ['2048', 63, 1000001, 64.5]) assert.throws(() => buildCoAPacket({ ...options, rate_profile: 'dashboard-split', international_kbps: rate }), /International/);
  const defaults = attributes(buildCoAPacket({ ...options, rate_profile: 'dashboard-split' })).filter(a => a.type === 26);
  assert.equal(defaults[1].value.subarray(6).toString(), 'QOS;1220=2048k;1120=2048k;1320=2048k;1420=2048k;1520=2048k;1620=2048k;1720=2048k;1820=2048k;1920=2048k', 'Omitted international rate defaults to the download rate in every QoS group');
  assert.throws(() => buildCoAPacket({ ...options, rate_profile: 'unsupported' }), /profile/);
  const disconnected = attributes(buildCoAPacket({ ...options, disconnect: true, rate_profile: 'dashboard-split', nas_ip: '192.0.2.10', framed_ip: '100.64.0.2' }));
  assert.equal(disconnected.some(a => [11, 26].includes(a.type)), false);
  assert.equal(disconnected.some(a => a.type === 4), true); assert.equal(disconnected.some(a => a.type === 8), true);
});
test('real UDP sender ignores unauthenticated packet and accepts subsequent authenticated ACK', async t => {
  const socket = dgram.createSocket('udp4');
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve));
  t.after(() => socket.close());
  socket.on('message', (request, info) => {
    const fake = response(request); fake[4] ^= 1;
    socket.send(fake, info.port, info.address);
    socket.send(response(request, { messageAuth: true }), info.port, info.address);
  });
  const result = await sendCoA({ ...options, host: '127.0.0.1', port: socket.address().port, timeout_ms: 500 });
  assert.equal(result.ok, true);
});
test('UDP sender times out if peer supplies only invalid authenticators', async t => {
  const socket = dgram.createSocket('udp4');
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve));
  t.after(() => socket.close());
  socket.on('message', (request, info) => { const fake = response(request); fake[4] ^= 1; socket.send(fake, info.port, info.address); });
  const result = await sendCoA({ ...options, host: '127.0.0.1', port: socket.address().port, timeout_ms: 50 });
  assert.equal(result.ok, false); assert.match(result.detail, /No authenticated/);
});
