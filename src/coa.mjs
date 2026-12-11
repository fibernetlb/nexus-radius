import dgram from 'node:dgram';
import { isIP } from 'node:net';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { normalizeIp } from './ip.mjs';
import { rateAttributes, validateRateProfile } from './rate-profile.mjs';
import { validateImportedRadiusAttributes } from './imported-service.mjs';

const md5 = (...parts) => { const hash = createHash('md5'); for (const part of parts) hash.update(part); return hash.digest(); };
const hmac = (secret, packet) => createHmac('md5', secret).update(packet).digest();
function attr(type, value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  if (data.length < 1 || data.length > 253) throw new Error('RADIUS attribute length must be 1 to 253 octets');
  return Buffer.concat([Buffer.from([type, data.length + 2]), data]);
}
function text(value, name) {
  if (typeof value !== 'string' || !value.length || value.includes('\0')) throw new Error(`A valid ${name} is required`);
  return value;
}
function ipv4Attribute(type, value, name) {
  if (typeof value !== 'string' || isIP(value) !== 4) throw new Error(`${name} must be an IPv4 address`);
  return attr(type, Buffer.from(value.split('.').map(Number)));
}
function vendorAttribute(vendor, type, value) {
  const vendorId = Buffer.alloc(4); vendorId.writeUInt32BE(vendor);
  return attr(26, Buffer.concat([vendorId, attr(type, value)]));
}

// The Message-Authenticator is calculated with a zero Request Authenticator,
// then the MD5 Request Authenticator is calculated with the inserted HMAC.
// RFC 5176 section 3.4 specifies this ordering for CoA and Disconnect requests.
export function buildCoAPacket({ secret, username, session_id, rate, disconnect = false, rate_profile = 'filter-id', international_kbps, radius_attributes, framed_ip, nas_ip, identifier = randomBytes(1)[0], timestamp = Math.floor(Date.now() / 1000) }) {
  text(secret, 'shared secret'); text(username, 'username'); text(session_id, 'session ID');
  if (Buffer.byteLength(secret) > 1024) throw new Error('Shared secret is too long');
  if (!Number.isInteger(identifier) || identifier < 0 || identifier > 255 || !Number.isInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) throw new Error('Invalid RADIUS packet metadata');
  validateRateProfile(rate_profile);
  const imported = !disconnect && radius_attributes !== undefined ? validateImportedRadiusAttributes(radius_attributes, { shapingOnly: true }) : null;
  const rates = disconnect || imported ? null : rateAttributes({ rate_profile, rate, international_kbps });
  const eventTime = Buffer.alloc(4); eventTime.writeUInt32BE(timestamp);
  const attributes = [attr(1, username), attr(44, session_id)];
  if (nas_ip !== undefined && nas_ip !== null) attributes.push(ipv4Attribute(4, nas_ip, 'NAS-IP-Address'));
  if (framed_ip !== undefined && framed_ip !== null) attributes.push(ipv4Attribute(8, framed_ip, 'Framed-IP-Address'));
  if (!disconnect) {
    if (imported) {
      for (const attribute of imported) attributes.push(attribute.name === 'Mikrotik-Rate-Limit' ? vendorAttribute(14988, 8, attribute.value) : vendorAttribute(9, 1, attribute.value));
    } else if (rate_profile === 'dashboard-split') {
      attributes.push(vendorAttribute(14988, 8, rates['Mikrotik-Rate-Limit']));
      attributes.push(vendorAttribute(9, 1, rates['Cisco-AVPair']));
    } else attributes.push(attr(11, rates['Filter-Id']));
  }
  attributes.push(attr(55, eventTime), attr(80, Buffer.alloc(16)));
  const header = Buffer.alloc(20);
  if (20 + attributes.reduce((n, item) => n + item.length, 0) > 4096) throw new Error('RADIUS packet exceeds 4096 octets');
  header[0] = disconnect ? 40 : 43; header[1] = identifier;
  header.writeUInt16BE(20 + attributes.reduce((n, item) => n + item.length, 0), 2);
  const packet = Buffer.concat([header, ...attributes]);
  hmac(secret, packet).copy(packet, packet.length - 16);
  md5(packet, Buffer.from(secret, 'utf8')).copy(packet, 4);
  return packet;
}

// Invalid/unauthenticated responses return null and are ignored by the sender.
// An authenticated NAK is a completed exchange with ok=false.
export function validateCoAResponse(response, request, secret) {
  if (!Buffer.isBuffer(response) || !Buffer.isBuffer(request) || request.length < 20 || response.length < 20) return null;
  const length = response.readUInt16BE(2);
  if (length < 20 || length > 4096 || response.length < length || response[1] !== request[1]) return null;
  const packet = response.subarray(0, length);
  const disconnect = request[0] === 40;
  const ack = disconnect ? 41 : 44, nak = disconnect ? 42 : 45;
  if (packet[0] !== ack && packet[0] !== nak) return null;
  const expected = md5(packet.subarray(0, 4), request.subarray(4, 20), packet.subarray(20), Buffer.from(secret, 'utf8'));
  if (!timingSafeEqual(packet.subarray(4, 20), expected)) return null;
  let offset = 20, messageAuthOffset = null, errorCause = null;
  while (offset < length) {
    if (offset + 2 > length) return null;
    const type = packet[offset], attrLength = packet[offset + 1];
    if (attrLength < 2 || offset + attrLength > length) return null;
    if (type === 80) {
      if (attrLength !== 18 || messageAuthOffset !== null) return null;
      messageAuthOffset = offset + 2;
    }
    if (type === 101) {
      if (attrLength !== 6) return null;
      errorCause = packet.readUInt32BE(offset + 2);
    }
    offset += attrLength;
  }
  if (messageAuthOffset !== null) {
    const authenticated = Buffer.from(packet);
    request.copy(authenticated, 4, 4, 20);
    authenticated.fill(0, messageAuthOffset, messageAuthOffset + 16);
    if (!timingSafeEqual(packet.subarray(messageAuthOffset, messageAuthOffset + 16), hmac(secret, authenticated))) return null;
  }
  const label = disconnect ? 'Disconnect' : 'CoA';
  return packet[0] === ack ? { ok: true, detail: `${label} acknowledged` } : { ok: false, detail: `${label} rejected${errorCause !== null ? ` (Error-Cause ${errorCause})` : ''}` };
}

export async function sendCoA({ host, port = 3799, secret, username, session_id, rate, disconnect = false, rate_profile = 'filter-id', international_kbps, radius_attributes, framed_ip, nas_ip, timeout_ms = 2000 }) {
  host = normalizeIp(host);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > 30000) throw new Error('Invalid CoA port or timeout');
  const request = buildCoAPacket({ secret, username, session_id, rate, disconnect, rate_profile, international_kbps, radius_attributes, framed_ip, nas_ip });
  const socket = dgram.createSocket(isIP(host) === 6 ? 'udp6' : 'udp4');
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* connect may have failed before bind */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, detail: `No authenticated ${disconnect ? 'Disconnect' : 'CoA'} response within ${timeout_ms} ms` }), timeout_ms);
    socket.on('error', error => finish({ ok: false, detail: `CoA transport error (${error.code ?? 'unknown'})` }));
    socket.on('message', response => {
      const result = validateCoAResponse(response, request, secret);
      if (result) finish(result);
    });
    // Connected UDP filters responses to this peer's address and port.
    try { socket.connect(port, host, () => socket.send(request, error => { if (error) finish({ ok: false, detail: `CoA send failed (${error.code ?? 'unknown'})` }); })); }
    catch (error) { finish({ ok: false, detail: `CoA connection failed (${error.code ?? 'unknown'})` }); }
  });
}
