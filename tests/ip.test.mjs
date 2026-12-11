import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalCidr, normalizeIp, matchesCidr } from '../src/ip.mjs';

test('canonical IPv4 CIDR normalizes host bits including /0', () => {
  assert.equal(canonicalCidr('192.168.1.47/24'), '192.168.1.0/24');
  assert.equal(canonicalCidr('8.8.8.8/0'), '0.0.0.0/0');
  assert.equal(canonicalCidr('8.8.8.8'), '8.8.8.8/32');
  assert.equal(matchesCidr('192.168.1.255', '192.168.1.0/24'), true);
  assert.equal(matchesCidr('192.168.2.0', '192.168.1.0/24'), false);
});
test('IPv6 compression and masks preserve exact address families', () => {
  assert.equal(normalizeIp('2001:0DB8:0000:0000:0000:0000:0000:0001'), '2001:db8::1');
  assert.equal(normalizeIp('::'), '::');
  assert.equal(normalizeIp('2001:db8::'), '2001:db8::');
  assert.equal(normalizeIp('::ffff:192.0.2.1'), '::ffff:c000:201');
  assert.equal(canonicalCidr('2001:db8:abcd:1234::5/48'), '2001:db8:abcd::/48');
  assert.equal(matchesCidr('2001:db8:abcd:ffff::1', '2001:db8:abcd::/48'), true);
  assert.equal(matchesCidr('2001:db8:abce::1', '2001:db8:abcd::/48'), false);
  assert.equal(matchesCidr('192.0.2.1', '::/0'), false);
});
test('invalid addresses and CIDR masks cannot become bypass rules', () => {
  for (const input of ['010.0.0.1/8', '1.2.3.4/33', '::1/129', '1.2.3.4/-1', '1.2.3.4/', '1.2.3.4/01', '1.2.3.4/1/2', 'fe80::1%eth0/64', 'localhost']) assert.throws(() => canonicalCidr(input));
  assert.equal(matchesCidr('garbage', '0.0.0.0/0'), false);
});
