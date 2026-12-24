import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

// Two distinct normal pools make a FUP transition observable. The expired pool
// must take precedence over both without replacing the stage's rate attributes.
function importedCatalogue({ changeDns = false } = {}) {
  const groups = ['WhatsApp', 'FBCache', 'GGCache', 'Akamai', 'Media', 'Cache', 'Online'];
  const qos = rate => [
    'QOS;Unlimited=0k;Real=' + rate + 'k;' + groups.map(name => name + '=10000k').join(';'),
    'QOS-FLOW;' + groups.map(name => name + '=1000k').join(';') + ';Real=500k',
    'QOS-CDN;total=10000k',
    'QOS-CDN-MEMBERS;' + groups.map(name => name + '=1').join(';'),
    'QOS-INTERNATIONAL;total=' + rate + 'k',
    'QOS-INTERNATIONAL-MEMBERS;Real=1'
  ].map(value => ({ name: 'Cisco-AVPair', value }));
  const record = (kind, info, custom = [], level = 0) => ({
    target: { service: 10, kind, id: 10 + level }, info, custom, ...(level ? { level } : {})
  });
  return {
    source_host: '192.0.2.20', price_field: 'default-price', currency: 'USD', billing_mode: 'full-calendar-month',
    quota_bytes_per_mb: 1000000, quota_timezone: 'UTC', settings: { timezone: 'UTC' },
    services: [{ id: 10, name: 'Grouped', records: [
      record('service', {
        'service-name': 'Grouped', 'service-download': '5000k', 'service-upload': '0k', 'service-pool': 'standard',
        'expiry-unit': 0, 'expiry-value': 1, 'default-price': 15, 'service-price': 15, 'dns-primary': '192.0.2.53'
      }),
      record('attributes', {}, qos(5000)),
      record('time', { dynamic: 0, tquota: '00:00' }),
      record('daily', { abovemb: 100, basic: '0k/1000k', poolname: 'limited', primarydns: changeDns ? '192.0.2.54' : '192.0.2.53' }, qos(1000), 1)
    ] }]
  };
}

function fixture(t, imported) {
  const now = Date.parse('2026-12-14T14:30:00Z');
  t.mock.method(Date, 'now', () => now);
  const adminPass=randomUUID();
  const s = createService({ dbPath: ':memory:', encryptionKey: '8c'.repeat(32), timezone: 'UTC',
    adminEmail: 'test@example.test', adminPassword: adminPass });
  t.after(() => s.close());
  const actor = s.login('test@example.test', adminPass).actor;
  const plan = imported ? s.importCatalogue(actor, importedCatalogue(imported)).plans[0] : s.createPlan(actor, {
    name: 'Prepaid', price_cents: 1500, currency: 'USD', cycle_days: 30, daily_quota_bytes: 100000000,
    down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000
  });
  const nas = s.createNas(actor, { name: 'Test edge', ip: '192.0.2.10', exporter_ip: '192.0.2.10',
    secret: randomUUID(), rate_profile: 'dashboard-split' });
  const request = (path, method = 'GET', body = {}) => s.referenceRequest({ actor, path, method, body, query: {} }).data;
  const path = '/nases/' + nas.id, { revision, metadata_revision } = request(path);
  request(path, 'PATCH', { revision, metadata_revision, expired_pool_cidr: '100.65.99.0/24' });
  let sequence = 0;
  const create = (extra = {}) => s.createSubscriber(actor, { name: 'Test subscriber', username: 'test' + ++sequence,
    password: randomUUID(), plan_id: plan.id, ...extra });
  const pay = (row, kind = 'service') => {
    const invoice = s.listInvoices(actor).find(i => i.subscriber_id === row.id && i.status === 'pending' && i.kind === kind);
    assert.ok(invoice);
    s.recordPayment(actor, invoice.id, { reference: 'receipt-' + invoice.id, amount_cents: invoice.amount_cents });
  };
  const expire = row => s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(new Date(now - 1000).toISOString(), row.id);
  const attrs = row => ({ 'NAS-IP-Address': nas.ip, 'User-Name': row.username });
  const authorize = (row, extra = {}) => s.authorize({ ...attrs(row), ...extra });
  const start = (row, address = '100.65.99.10') => s.accounting({ ...attrs(row), 'Acct-Session-Id': 'session-' + row.username,
    'Acct-Status-Type': 'Start', 'Framed-IP-Address': address, 'Event-Timestamp': new Date(now).toISOString() });
  return { s, actor, create, pay, expire, authorize, start, request };
}

test('renewal restores the paid static lease on next authorization and reconnects the locally admitted expired session without editing the rental', t => {
  const { s, actor, create, pay, expire, authorize, start } = fixture(t);
  const sub = create({ framed_pool: 'regular' }); pay(sub);
  const tariff = s.createStaticPrice(actor, { months: 2, price_cents: 500, currency: 'USD' });
  const address = s.createStaticIp(actor, { ip: '198.51.100.51' });
  s.assignStaticIp(actor, address.id, { subscriber_id: sub.id, price_id: tariff.id });
  pay(sub, 'static_ip');
  const lease = s.listStaticIps(actor)[0];
  assert.deepEqual(authorize(sub)['reply:Framed-IP-Address'].value, [address.ip]);
  expire(sub);
  const restricted = authorize(sub);
  assert.deepEqual(restricted['reply:Framed-Pool'].value, ['expired']);
  assert.equal(restricted['reply:Framed-IP-Address'], undefined);
  s.recordRadiusPostAuth({nas_ip:'192.0.2.10',username_hex:Buffer.from(sub.username).toString('hex'),reply_code:'Access-Accept'});
  start(sub);
  const [initial] = s.pendingActions();
  assert.equal(initial.disconnect, false);
  s.completeAction(initial.id, true, 'Initial rate acknowledged');
  s.createInvoice(actor, { subscriber_id: sub.id }); pay(sub);
  const renewed = authorize(sub);
  assert.deepEqual(renewed['reply:Framed-IP-Address'].value, [address.ip]);
  assert.equal(renewed['reply:Framed-Pool'], undefined);
  assert.equal(s.listStaticIps(actor)[0].valid_until, lease.valid_until);
  assert.equal(s.listStaticIps(actor)[0].lease_id, lease.lease_id);
  assert.deepEqual(s.pendingActions().map(a=>a.disconnect),[true]);
  assert.equal(s.pendingActions().length,1);
});

function changeToDailyFup(t, { expired = true, changeDns = false } = {}) {
  const { s, create, pay, expire, authorize, start } = fixture(t, { changeDns });
  const sub = create(); pay(sub);
  assert.deepEqual(authorize(sub)['reply:Framed-Pool'].value, ['standard']);
  if (expired) expire(sub);
  start(sub, expired ? '100.65.99.10' : '100.64.0.25');
  const [initial] = s.pendingActions();
  assert.equal(initial.disconnect, false);
  s.completeAction(initial.id, true, 'Base profile acknowledged');
  s.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,0)')
    .run(sub.id, new Date(Date.now()).toISOString().slice(0, 10), 100000000);
  s.reconcile([sub.id]);
  return { s, restricted: authorize(sub), change: s.pendingActions()[0] };
}

test('a daily FUP stage with another normal pool sends shaping only while the expired subnet is in effect', t => {
  const { s, restricted, change } = changeToDailyFup(t);
  assert.deepEqual(restricted['reply:Framed-Pool'].value, ['expired']);
  assert.deepEqual(restricted['reply:Mikrotik-Rate-Limit'].value, ['0k/1000k']);
  assert.deepEqual(restricted['reply:MS-Primary-DNS-Server'].value, ['192.0.2.53']);
  assert.equal(change.disconnect, false);
  assert.ok(change.radius_attributes.some(a => a.name === 'Mikrotik-Rate-Limit' && a.value === '0k/1000k'));
  assert.ok(change.radius_attributes.every(a => ['Mikrotik-Rate-Limit', 'Cisco-AVPair'].includes(a.name)));
  s.completeAction(change.id, true, 'FUP acknowledged');
  assert.equal(s.pendingActions().length, 0);
});

test('a normal session still reconnects for a daily FUP pool change', t => {
  const { restricted, change } = changeToDailyFup(t, { expired: false });
  assert.deepEqual(restricted['reply:Framed-Pool'].value, ['limited']);
  assert.equal(change.disconnect, true);
});

test('an expired session still reconnects for a daily FUP DNS change', t => {
  const { restricted, change } = changeToDailyFup(t, { changeDns: true });
  assert.deepEqual(restricted['reply:Framed-Pool'].value, ['expired']);
  assert.deepEqual(restricted['reply:MS-Primary-DNS-Server'].value, ['192.0.2.54']);
  assert.equal(change.disconnect, true);
});

test('expired service still enforces provisioned credentials, MAC binding and reseller eligibility', t => {
  const { s, actor, create, pay, expire, authorize, request } = fixture(t);
  const unconfigured = create({ password: '' }); pay(unconfigured); expire(unconfigured);
  assert.throws(() => authorize(unconfigured), { status: 403 });
  const reseller = s.createReseller(actor, { name: 'Test partner', email: 'partner@example.test', password: randomUUID() });
  const sub = create({ reseller_id: reseller.id }); pay(sub); expire(sub);
  const device = { 'Calling-Station-Id': '02:00:00:00:00:01' };
  request('/users/' + sub.id + '/actions/bind-mac', 'POST', { request_id: randomUUID(), mac_address: device['Calling-Station-Id'] });
  assert.throws(() => authorize(sub), { status: 403 });
  assert.throws(() => authorize(sub, { 'Calling-Station-Id': '02:00:00:00:00:02' }), { status: 403 });
  const allowed = authorize(sub, device);
  assert.deepEqual(allowed['reply:Framed-Pool'].value, ['expired']);
  assert.equal(allowed['control:Cleartext-Password'].value.length, 1);
  s.db.prepare("UPDATE resellers SET status='suspended' WHERE id=?").run(reseller.id);
  assert.throws(() => authorize(sub, device), { status: 403 });
});

test('missing or invalid expiration cannot authorize or retain access even on an expired-pool accounting address', t => {
  const { s, create, authorize, start } = fixture(t);
  const sub = create();
  assert.throws(() => authorize(sub), { status: 403 });
  start(sub);
  assert.equal(s.pendingActions()[0]?.disconnect, true);
  s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run('invalid-date', sub.id);
  assert.throws(() => authorize(sub), { status: 403 });
  assert.equal(s.pendingActions()[0]?.disconnect, true);
});

test('renewing an active subscriber preserves the live session',t=>{
  const {s,actor,create,pay,start,authorize}=fixture(t);
  const sub=create();pay(sub);authorize(sub);
  s.recordRadiusPostAuth({nas_ip:'192.0.2.10',username_hex:Buffer.from(sub.username).toString('hex'),reply_code:'Access-Accept'});
  start(sub,'100.65.98.11');
  for(const action of s.pendingActions())s.completeAction(action.id,true,'Applied');
  const before=s.listSubscribers(actor)[0].valid_until;
  s.createInvoice(actor,{subscriber_id:sub.id});pay(sub);
  assert.ok(s.listSubscribers(actor)[0].valid_until>before);
  assert.ok(!s.pendingActions().some(a=>a.disconnect));
  assert.equal(s.db.prepare('SELECT force_disconnect FROM sessions WHERE subscriber_id=?').get(sub.id).force_disconnect,0);
});

test('expired renewal skips foreign accounting and does not act at invoice creation',t=>{
  const {s,actor,create,pay,start,expire}=fixture(t);
  const sub=create();pay(sub);expire(sub);start(sub);
  s.db.prepare('DELETE FROM accounting_admissions WHERE session_id IN (SELECT id FROM sessions WHERE subscriber_id=?)').run(sub.id);
  const state=()=>s.db.prepare('SELECT force_disconnect FROM sessions WHERE subscriber_id=?').get(sub.id).force_disconnect;
  s.createInvoice(actor,{subscriber_id:sub.id});
  assert.equal(state(),0);
  pay(sub);
  assert.equal(state(),0);
  assert.ok(!s.pendingActions().some(a=>a.disconnect));
});
