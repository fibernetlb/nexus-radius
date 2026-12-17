import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePppoeSyslog } from '../src/pppoe-syslog-parser.mjs';

const parse = value => parsePppoeSyslog(Buffer.from(value));
const header = '<30>Dec  7 01:02:03 access-1.example accel-pppd[200]: ';
const log = body => parse(header + body);

test('RFC 3164 accel-ppp connection records expose only typed metadata', () => {
  const event = log('[2026-12-07 01:02:03]:  info: ppp17: client.a@example.test: connected (sid=000000000123ABCD) mac=02-00-aa-11-22-33 ip=192.0.2.99 notes=discard');
  assert.deepEqual(event, {
    facility: 3, severity: 6, hostname: 'access-1.example', app: 'accel-pppd', reported_at: null,
    kind: 'connect', username: 'client.a@example.test', interface: 'ppp17', session_id: '000000000123ABCD',
    mac_address: '02:00:AA:11:22:33', framed_ip: '192.0.2.99', reason: null,
    download_bytes: null, upload_bytes: null, duration_seconds: null
  });
});

test('RFC 5424 ignores structured metadata, process and message IDs, accepts nil values and normalizes time', () => {
  const message = '<166>1 2026-12-07T01:02:03.456789+02:00 access accel-ppp 232 client100 [example@999 username="decoy" note="x\\]y"][meta sequenceId="17"] \uFEFFAccess-Accept <User-Name "client1001"> <Calling-Station-Id "0200.aabb.ccdd"> <Framed-IP-Address 192.0.2.10>';
  const event = parse(message);
  assert.equal(event.kind, 'auth_success');
  assert.equal(event.username, 'client1001');
  assert.equal(event.facility, 20);
  assert.equal(event.severity, 6);
  assert.equal(event.reported_at, '2026-12-06T23:02:03.456Z');
  assert.equal(event.mac_address, '02:00:AA:BB:CC:DD');
  assert.equal(event.framed_ip, '192.0.2.10');
  assert.ok(!JSON.stringify(event).includes('decoy'));
  const nil = parse('<191>1 - - accel-pppd - - - ppp10: service started');
  assert.equal(nil.hostname, null);
  assert.equal(nil.reported_at, null);
  assert.equal(nil.kind, 'other');
});

test('rsyslog ISO timestamp and native discovery, pppd and peer address formats', () => {
  const event = parse('<28>2026-12-17T12:30:00Z 192.0.2.30 accel-ppp: eth0: pppoe: new connection from 02:ab:cd:ef:00:01');
  assert.equal(event.kind, 'connect');
  assert.equal(event.mac_address, '02:AB:CD:EF:00:01');
  assert.equal(event.reported_at, '2026-12-17T12:30:00.000Z');
  assert.equal(event.framed_ip, null);
  const connect = log('ppp1: connect: ppp1 <--> 02:aa:bb:00:11:22');
  assert.equal(connect.username, null);
  assert.equal(connect.mac_address, '02:AA:BB:00:11:22');
  const peer = parse('<30>Jan 20 00:00:00 edge pppd[44]: PAP peer client7 authenticated');
  assert.equal(peer.username, 'client7');
  assert.equal(peer.kind, 'auth_success');
  const address = log('ppp11: client7: remote IP address 2001:db8:0000:0:0:0::5');
  assert.equal(address.kind, 'address');
  assert.equal(address.framed_ip, '2001:db8::5');
  assert.equal(log('ppp11: client7: local IP address 192.0.2.1').framed_ip, null);
});

test('authentication, disconnect, policy and diagnostic reasons come from a fixed vocabulary', () => {
  for (const [message, kind, reason = null] of [
    ['authentication succeeded', 'auth_success'],
    ['authentication failed', 'auth_failure', 'auth_failed'],
    ['authentication failed (incorrect password)', 'auth_failure', 'credential_mismatch'],
    ['recv [RADIUS(1) Access-Reject id=12]', 'auth_failure', 'access_rejected'],
    ['authentication failed (unknown user)', 'auth_failure', 'unknown_user'],
    ['authentication failed (already logged in)', 'auth_failure', 'duplicate_session'],
    ['account expired', 'auth_failure', 'account_expired'],
    ['session terminated (Lost-Carrier)', 'disconnect', 'lost_carrier'],
    ['disconnected reason=User-Request', 'disconnect', 'user_request'],
    ['disconnected reason=unspecified-detail', 'disconnect'],
    ['session terminated (Idle-Timeout)', 'disconnect', 'idle_timeout'],
    ['session terminated (Session-Timeout)', 'disconnect', 'session_timeout'],
    ['shaper: rate limit changed', 'policy', 'rate_limit'],
    ['FUP level applied', 'policy', 'fup'],
    ['received CoA request', 'policy', 'coa'],
    ['RADIUS: server timeout', 'warning', 'radius_timeout'],
    ['no response from radius server', 'warning', 'radius_timeout'],
    ['disconnected (user request)', 'disconnect', 'user_request'],
    ['user not found', 'auth_failure', 'unknown_user'],
    ['failed to allocate IP address', 'warning', 'ip_pool_exhausted'],
    ['connection failed', 'warning'],
    ['diagnostic data', 'other']
  ]) {
    const event = log('ppp42: line01: ' + message);
    assert.deepEqual([event.username, event.kind, event.reason], ['line01', kind, reason], message);
  }
  assert.equal(log('authentication failed for user "line01"').username, 'line01');
  assert.equal(log('user line01: authentication failed').username, 'line01');
  assert.equal(log('login failed username=client11').username, 'client11');
  assert.equal(parse('<12>Oct 30 10:11:12 edge accel-ppp: diagnostic').kind, 'warning');
});

test('accounting reads NAS output as subscriber download and combines gigawords without rounding', () => {
  const event = log('send [RADIUS(1) Accounting-Request id=12 <Acct-Status-Type Interim-Update> <Acct-Session-Id "00abcd15"> <User-Name "line01"> <Acct-Output-Octets 12> <Acct-Output-Gigawords 3> <Acct-Input-Octets 0> <Acct-Session-Time 3100>]');
  assert.equal(event.kind, 'accounting');
  assert.equal(event.reason, 'accounting_interim');
  assert.equal(event.session_id, '00abcd15');
  assert.equal(event.download_bytes, 3 * 2 ** 32 + 12);
  assert.equal(event.upload_bytes, 0);
  assert.equal(event.duration_seconds, 3100);
  assert.equal(log('Acct-Status-Type = Start').reason, 'accounting_start');
  assert.equal(log('Acct-Status-Type=3').reason, 'accounting_interim');
  const stop = log('accounting stop download_bytes=1234 upload_bytes=456 duration=60s');
  assert.deepEqual([stop.reason, stop.download_bytes, stop.upload_bytes, stop.duration_seconds], ['accounting_stop', 1234, 456, 60]);
  const sent = log('Sent 1024 bytes, received 512 bytes.');
  assert.deepEqual([sent.download_bytes, sent.upload_bytes], [1024, 512]);
  const invalid = log('Acct-Output-Octets=9 Acct-Output-Gigawords=2097152 upload_bytes=-2 duration=9007199254740992');
  assert.deepEqual([invalid.download_bytes, invalid.upload_bytes, invalid.duration_seconds], [null, null, null]);
});

test('do not expose opaque, malformed, truncated or ambiguous identifiers', () => {
  const event = parse('<30>Dec 17 05:05:05 bad@host accel-pppd: connected username=clientA/unknown interface=eth0 sid=unrecognized.string ip=999.0.0.1 mac=02:00:00:00:aa:bb:cc');
  for (const key of ['hostname','username','mac_address','interface','session_id','framed_ip']) assert.equal(event[key], null, key);
  assert.equal(log('connected username="name with spaces"').username, null);
  assert.equal(log('connected username=' + 'a'.repeat(97)).username, null);
  assert.equal(log('connected username=<tag>').username, null);
  assert.equal(log('Access-Accept Session-Timeout=300').reason, null);
});

test('never accept inline secrets, raw responses, control characters or additional messages', () => {
  for (const field of ['password=test', 'pass: test', 'User-Password = "test"', 'shared_secret=test',
    'MS-CHAP2-Response="test"', 'CHAP-Password test', 'PAP AuthReq id=1', 'auth_response=test',
    'authentication response test', 'token=test', 'Message-Authenticator=00', 'Authorization: Bearer test',
    'wrong password: test', 'Login incorrect: [client/test]', 'api_key=test', 'cookie=test', 'apiKey=test', 'sharedSecret=test', 'MSCHAP2Response=test', 'userPassword=test',
    '\n', '\r', '\x00', '\x1b', '\t', '\u0085', '\u2028', '\u2029', '\u202e', '#012more', '\\nmore']) {
    assert.equal(log('ppp1: line01: authentication failed ' + field), null, field);
  }
  assert.equal(parse('<30>1 - edge accel-pppd - - [meta password="test"] connected'), null);
  assert.equal(parse(Buffer.concat([Buffer.from(header + 'connected'), Buffer.from([0xc0, 0xaf])])), null);
});

test('bounded datagrams, valid envelopes and PPPoE applications only', () => {
  for (const value of [null, {}, undefined, '', new Uint8Array(22)]) assert.equal(parsePppoeSyslog(value), null);
  for (const data of ['', 'connected', '<30>accel-pppd: connected', '<192>Dec 17 12:34:56 edge accel-ppp: connected',
    '<30>Dec 17 12:34:56 edge sshd: connected', '<30>Dec 31 24:00:00 edge accel-ppp: test',
    '<30>Feb 30 00:00:00 edge accel-ppp: test', '<30>2026-02-29T00:00:00Z edge accel-ppp: test',
    '<30>1 - - accel-pppd - - [bad sd] connected', '<30>1 - - accel-pppd - - [missing connected',
    '<30>1 - - accel-pppd - - - ', header, header + ' ']) assert.equal(parse(data), null, data);
  assert.equal(parse((header + 'connected ').padEnd(4096, 'x')).kind, 'connect');
  assert.equal(parse((header + 'connected ').padEnd(4097, 'x')), null);
  assert.equal(log('é'.repeat(2048)), null);
});
