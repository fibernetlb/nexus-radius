import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.mjs';

const ago = ms => new Date(Date.now() - ms).toISOString();
const key = 'a7'.repeat(32);
const attrs = object => Object.fromEntries(Object.entries(object).map(([k, v]) => [k, { value: [v] }]));
function fixture(t) {
  const s = createService({ encryptionKey: key, adminEmail: 'admin@example.test', adminPassword: 'AdminPassword!123', timezone: 'UTC' });
  t.after(() => s.close());
  const { actor, token } = s.login('admin@example.test', 'AdminPassword!123');
  const plan = s.createPlan(actor, { name: 'Fiber 30', price_cents: 2595, currency: 'USD', cycle_days: 30, daily_quota_bytes: 1000, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000 });
  const nas = s.createNas(actor, { name: 'Edge', ip: '192.0.2.10', exporter_ip: '192.0.2.10', secret: 'VeryPrivateRadiusSecret', coa_port: 3799 });
  let n = 0;
  function sub(options = {}) {
    const row = s.createSubscriber(actor, { name: `Subscriber ${++n}`, username: `subscriber${n}`, password: 'PPPPassword123!', plan_id: plan.id, ...options });
    return row;
  }
  function pay(row, ref = `payment-${row.id}`) {
    const invoice = s.listInvoices(actor).find(i => i.subscriber_id === row.id && i.status === 'pending');
    return s.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference: ref });
  }
  function acct(row, session, overrides = {}) {
    return s.accounting(attrs({ 'User-Name': row.username, 'NAS-IP-Address': nas.ip, 'Acct-Session-Id': session, 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.0.2', 'Event-Timestamp': ago(120000), 'Acct-Session-Time': 0, ...overrides }));
  }
  function flow(records, id = `batch-${Math.random().toString(16).slice(2)}`) { return s.ingestFlow({ exporter_ip: nas.exporter_ip, batch_id: id, records }); }
  return { s, actor, token, plan, nas, sub, pay, acct, flow };
}

test('passwords, PPP secrets and operator session tokens are protected at rest', t => {
  const { s, actor, token, sub } = fixture(t), row = sub();
  const operator = s.db.prepare('SELECT * FROM operators WHERE id=?').get(actor.id);
  assert.match(operator.password_hash, /^scrypt:/);
  assert.ok(!operator.password_hash.includes('AdminPassword'));
  assert.ok(!s.db.prepare('SELECT secret FROM subscribers WHERE id=?').get(row.id).secret.includes('PPPPassword'));
  assert.notEqual(s.db.prepare('SELECT token_hash FROM login_sessions').get().token_hash, token);
  assert.equal(s.authenticate(token).id, actor.id);
  assert.throws(() => s.login('admin@example.test', 'incorrect'), { status: 401 });
  s.logout(token); assert.equal(s.authenticate(token), null);
});

test('prepaid authorization fails closed and duplicate payments never extend service twice', t => {
  const { s, actor, sub, pay, nas } = fixture(t), row = sub();
  const request = attrs({ 'User-Name': row.username, 'NAS-IP-Address': nas.ip });
  assert.throws(() => s.authorize(request), { status: 403 });
  const pending = s.listInvoices(actor)[0];
  assert.equal(s.createInvoice(actor, { subscriber_id: row.id }).id, pending.id);
  assert.throws(() => s.recordPayment(actor, pending.id, { amount_cents: 1, reference: 'underpayment' }), { status: 400 });
  pay(row); const valid = s.listSubscribers(actor)[0].valid_until;
  s.recordPayment(actor, pending.id, { amount_cents: pending.amount_cents, reference: `payment-${row.id}` });
  assert.equal(s.listSubscribers(actor)[0].valid_until, valid);
  assert.throws(() => s.recordPayment(actor, pending.id, { amount_cents: pending.amount_cents, reference: 'different-reference' }), { status: 409 });
  const policy = s.authorize(request);
  assert.equal(policy['reply:Filter-Id'].value[0], '30000/10000');
  assert.equal(policy['control:Cleartext-Password'].value[0], 'PPPPassword123!');
  assert.equal(policy['control:Cleartext-Password'].do_xlat, false);
  assert.ok(policy['reply:Session-Timeout'].value[0] <= 86400);
  assert.throws(() => s.authorize(attrs({ 'User-Name': row.username, 'NAS-IP-Address': '192.0.2.99' })), { status: 403 });
  const renewal = s.createInvoice(actor, { subscriber_id: row.id });
  assert.throws(() => s.recordPayment(actor, renewal.id, { amount_cents: renewal.amount_cents, reference: `payment-${row.id}` }), { status: 409 });
  assert.equal(s.listSubscribers(actor)[0].valid_until, valid);
});

test('expired-only access uses the dedicated pool, keeps shaping and checks authentication eligibility', t => {
  const { s, actor, sub, pay, nas } = fixture(t);
  const user = sub({ framed_ip: '100.64.0.20' });
  s.updateNas(actor, nas.id, { revision: nas.revision, rate_profile: 'dashboard-split' });
  pay(user);
  const other = s.createNas(actor, { name: 'Other NAS', ip: '192.0.2.11', exporter_ip: '192.0.2.11', secret: crypto.randomUUID(), coa_port: 3799 });
  const request = (path, method = 'GET', body = {}) => s.referenceRequest({actor, method, path, body, query: {}});
  const nasPath = '/nases/' + nas.id;
  const settings = request(nasPath).data;
  const authorize = (row = user, host = nas.ip) => s.authorize(attrs({ 'User-Name': row.username, 'NAS-IP-Address': host }));
  const paid = authorize();
  assert.equal(paid['reply:Framed-IP-Address'].value[0], '100.64.0.20');
  s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(ago(1000), user.id);
  assert.throws(() => authorize(), { status: 403 });

  request(nasPath, 'PATCH', {
    revision: settings.revision, metadata_revision: settings.metadata_revision, expired_pool_cidr: '100.65.99.0/24'
  });
  const expired = authorize();
  assert.deepEqual(expired['reply:Framed-Pool'], { value: ['expired'], op: ':=', do_xlat: false });
  assert.equal(expired['reply:Framed-IP-Address'], undefined);
  assert.deepEqual(expired['reply:Mikrotik-Rate-Limit'], paid['reply:Mikrotik-Rate-Limit']);
  assert.deepEqual(expired['reply:Cisco-AVPair'], paid['reply:Cisco-AVPair']);
  assert.ok(expired['reply:Cisco-AVPair'].value[0].startsWith('QOS;'));
  assert.deepEqual(expired['control:Cleartext-Password'], paid['control:Cleartext-Password']);
  assert.deepEqual(expired['reply:Session-Timeout'].value, [3600]);
  assert.throws(() => authorize(user, other.ip), { status: 403 });
  assert.throws(() => authorize(sub()), { status: 403 });
  s.db.prepare("UPDATE subscribers SET status='suspended' WHERE id=?").run(user.id);
  assert.throws(() => authorize(), { status: 403 });
  s.db.prepare("UPDATE subscribers SET status='active',secret=? WHERE id=?").run('unprovisioned:'+crypto.randomUUID(), user.id);
  assert.throws(() => authorize(), { status: 403 });
});

test('only a fresh accepted Start can wait for a missing expired address, and only for one interim', t => {
  const {s,actor,sub,pay,acct,nas}=fixture(t);
  const user=sub();
  pay(user);
  const path='/nases/'+nas.id;
  const settings=s.referenceRequest({actor,path,method:'GET',query:{}}).data;
  s.referenceRequest({actor,path,method:'PATCH',query:{},body:{revision:settings.revision,metadata_revision:settings.metadata_revision,expired_pool_cidr:'100.65.99.0/24'}});
  s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(ago(600000),user.id);
  const start=(id,value)=>acct(user,id,{'Framed-IP-Address':value,'Event-Timestamp':ago(0)});
  const policy=id=>s.db.prepare('SELECT a.policy FROM coa_actions a JOIN sessions s ON a.session_id=s.id WHERE s.acct_session_id=?').get(id)?.policy;
  const accept=()=>s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(user.username).toString('hex'),reply_code:'Access-Accept',event_id:crypto.randomUUID()});
  start('unconfirmed',null);
  assert.equal(policy('unconfirmed'),'disconnect');
  accept();
  start('pending',null);
  assert.equal(policy('pending'),undefined);
  start('replay',null);
  assert.equal(policy('replay'),'disconnect');
  acct(user,'pending',{'Acct-Status-Type':'Interim-Update','Framed-IP-Address':'100.65.99.20','Acct-Session-Time':60,'Event-Timestamp':ago(0)});
  assert.equal(policy('pending'),'rate:30000/10000');
  start('wrong-address','100.64.0.49');
  assert.equal(policy('wrong-address'),'disconnect');
  accept();
  start('missing',null);
  assert.equal(policy('missing'),undefined);
  acct(user,'missing',{'Acct-Status-Type':'Interim-Update','Framed-IP-Address':null,'Acct-Session-Time':76,'Event-Timestamp':ago(0)});
  assert.equal(policy('missing'),'disconnect');
  acct(user,'pending',{'Acct-Status-Type':'Interim-Update','Framed-IP-Address':'100.65.99.20','Acct-Session-Time':3600,'Event-Timestamp':ago(0)});
  assert.equal(policy('pending'),'disconnect');
});

test('accounting keeps expired-pool sessions and rejects expired sessions with a normal address', t => {
  const { s, actor, sub, pay, acct, nas } = fixture(t);
  const user = sub({ framed_ip: '100.64.0.21' });
  pay(user);
  const request = (path, method = 'GET', body = {}) => s.referenceRequest({actor, method, path, body, query: {}});
  const path = '/nases/' + nas.id;
  const settings = request(path).data;
  request(path, 'PATCH', {
    revision: settings.revision, metadata_revision: settings.metadata_revision, expired_pool_cidr: '100.65.99.0/24'
  });
  const policy = id => s.db.prepare('SELECT a.policy FROM coa_actions a JOIN sessions s ON s.id=a.session_id WHERE s.acct_session_id=?').get(id)?.policy;
  const authorize = () => s.authorize(attrs({ 'User-Name': user.username, 'NAS-IP-Address': nas.ip }));
  acct(user, 'paid-till-expiry', { 'Framed-IP-Address': '100.64.0.21' });
  s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(ago(1000), user.id);
  s.reconcile([user.id]);
  assert.equal(policy('paid-till-expiry'), 'disconnect');
  assert.equal(authorize()['reply:Framed-Pool'].value[0], 'expired');
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(user.username).toString('hex'),reply_code:'Access-Accept'});
  acct(user, 'expired-access', { 'Framed-IP-Address': '100.65.99.2', 'Event-Timestamp':ago(0) });
  assert.equal(policy('expired-access'), 'rate:30000/10000');
  clock+=60000;
  acct(user, 'expired-access', { 'Framed-IP-Address': '100.65.99.2', 'Acct-Status-Type': 'Interim-Update',
    'Acct-Session-Time': 60, 'Event-Timestamp': ago(0) });
  assert.equal(policy('expired-access'), 'rate:30000/10000');
  s.createInvoice(actor, { subscriber_id: user.id });
  pay(user, 'renewed-expired-test');
  assert.equal(authorize()['reply:Framed-Pool'], undefined);
  assert.equal(authorize()['reply:Framed-IP-Address'].value[0], '100.64.0.21');
  assert.equal(policy('expired-access'), 'disconnect');

  s.updateSubscriber(actor, user.id, { status: 'suspended' });
  assert.equal(policy('expired-access'), 'disconnect');
});

test('reseller isolation covers queries, updates and payments and prevents scope injection', t => {
  const { s, actor, plan, sub } = fixture(t);
  const r1 = s.createReseller(actor, { name: 'First', email: 'first@example.test', password: 'FirstPassword123!' });
  const r2 = s.createReseller(actor, { name: 'Second', email: 'second@example.test', password: 'SecondPassword123!' });
  const a = s.login(r1.email, 'FirstPassword123!').actor;
  const mine = s.createSubscriber(a, { name: 'My subscriber', username: 'mine', password: 'MyPPPPassword', plan_id: plan.id, reseller_id: r2.id });
  const other = sub({ reseller_id: r2.id });
  assert.equal(mine.reseller_id, r1.id);
  assert.equal(s.listSubscribers(a).length, 1);
  assert.equal(s.listInvoices(a).length, 1);
  assert.throws(() => s.updateSubscriber(a, other.id, { status: 'suspended' }), { status: 404 });
  const otherInvoice = s.listInvoices(actor).find(i => i.subscriber_id === other.id);
  assert.throws(() => s.recordPayment(a, otherInvoice.id, { amount_cents: otherInvoice.amount_cents, reference: 'not-authorized' }), { status: 404 });
  assert.throws(() => s.createBypass(a, { name: 'Everything', cidr: '0.0.0.0/0' }), { status: 403 });
  assert.throws(() => s.listNas(a), { status: 403 });
  assert.throws(() => s.listResellers(a), { status: 403 });
  assert.equal(s.overview(a).metrics.subscribers, 1);
});

test('accounting handles gigawords and reordered snapshots without charging quota or reopening stopped sessions', t => {
  const { s, actor, sub, pay, acct } = fixture(t), row = sub(); pay(row);
  acct(row, 'session-a');
  acct(row, 'session-a', { 'Acct-Status-Type': 'Interim-Update', 'Acct-Session-Time': 60, 'Event-Timestamp': ago(60000), 'Acct-Input-Octets': 50, 'Acct-Input-Gigawords': 1 });
  acct(row, 'session-a', { 'Acct-Status-Type': 'Interim-Update', 'Acct-Session-Time': 30, 'Event-Timestamp': ago(90000), 'Acct-Input-Octets': 10 });
  assert.equal(s.listSessions(actor)[0].input_bytes, 4294967346);
  assert.equal(s.listSubscribers(actor)[0].used_bytes, 0);
  acct(row, 'session-a', { 'Acct-Status-Type': 'Stop', 'Acct-Session-Time': 90, 'Event-Timestamp': ago(30000) });
  acct(row, 'session-a', { 'Acct-Status-Type': 'Interim-Update', 'Acct-Session-Time': 100, 'Event-Timestamp': ago(20000) });
  assert.ok(s.listSessions(actor)[0].ended_at);
  assert.equal(s.listSessions(actor)[0].online, false);
});

test('NetFlow excludes only matching remote endpoints and rejects duplicate datagrams', t => {
  const { s, actor, sub, pay, acct, flow } = fixture(t), row = sub(); pay(row); acct(row, 'session-a');
  s.createBypass(actor, { name: 'Local cache', cidr: '198.18.1.0/24' });
  const records = [
    { src: '100.64.0.2', dst: '198.18.1.22', bytes: 1300, started_at: ago(90000), ended_at: ago(80000) },
    { src: '8.8.8.8', dst: '100.64.0.2', bytes: 450, started_at: ago(90000), ended_at: ago(80000) },
    { src: '100.64.0.2', dst: '1.1.1.1', bytes: 250, started_at: ago(80000), ended_at: ago(70000) }
  ];
  assert.equal(flow(records, 'same-flow-batch').accepted, 3);
  assert.equal(flow(records, 'same-flow-batch').duplicate, true);
  const usage = s.listSubscribers(actor)[0]; assert.equal(usage.used_bytes, 700); assert.equal(usage.bypass_bytes, 1300); assert.equal(usage.fup, false);
  s.deleteBypass(actor, s.listBypasses(actor)[0].id);
  assert.equal(s.listSubscribers(actor)[0].bypass_bytes, 1300, 'Rule deletion must not rewrite previous usage');
});

test('flows are attributed to historical sessions and cannot cross reassigned IP boundaries', t => {
  const { s, actor, sub, pay, acct, flow } = fixture(t), first = sub(), second = sub(); pay(first); pay(second);
  acct(first, 'old', { 'Event-Timestamp': ago(240000) });
  acct(first, 'old', { 'Acct-Status-Type': 'Stop', 'Acct-Session-Time': 120, 'Event-Timestamp': ago(120000) });
  acct(second, 'new', { 'Event-Timestamp': ago(110000) });
  const stats = flow([
    { src: '100.64.0.2', dst: '8.8.8.8', bytes: 100, started_at: ago(180000), ended_at: ago(150000) },
    { src: '100.64.0.2', dst: '8.8.8.8', bytes: 200, started_at: ago(150000), ended_at: ago(80000) },
    { src: '100.64.0.2', dst: '8.8.8.8', bytes: 300, started_at: ago(90000), ended_at: ago(80000) }
  ]);
  assert.equal(stats.accepted, 2); assert.equal(stats.unmapped, 1);
  const rows = s.listSubscribers(actor); assert.equal(rows.find(x => x.id === first.id).used_bytes, 100); assert.equal(rows.find(x => x.id === second.id).used_bytes, 300);
});

test('overlapping IP mappings and unconfigured flow exporters cannot bill a subscriber', t => {
  const { s, actor, sub, pay, acct, flow } = fixture(t), first = sub(), second = sub(); pay(first); pay(second);
  acct(first, 'first'); acct(second, 'second');
  const record = { src: '100.64.0.2', dst: '1.1.1.1', bytes: 700, started_at: ago(90000), ended_at: ago(80000) };
  assert.equal(flow([record]).ambiguous, 1);
  assert.equal(s.listSubscribers(actor).reduce((a, x) => a + x.used_bytes, 0), 0);
  assert.throws(() => s.ingestFlow({ exporter_ip: '192.0.2.99', batch_id: 'untrusted-batch', records: [record] }), { status: 403 });
});

test('daily FUP applies at equality and CoA is marked applied only after ACK', t => {
  const { s, actor, sub, pay, acct, flow } = fixture(t), row = sub(); pay(row); acct(row, 'session-a');
  const initial = s.pendingActions()[0]; s.completeAction(initial.id, true, 'ACK');
  flow([{ src: '100.64.0.2', dst: '1.1.1.1', bytes: 1000, started_at: ago(90000), ended_at: ago(80000) }]);
  assert.equal(s.listSubscribers(actor)[0].fup, true);
  const action = s.pendingActions()[0]; assert.equal(action.rate, '4000/2000'); assert.equal(action.disconnect, false);
  s.completeAction(action.id, false, 'Timeout');
  assert.equal(s.listSessions(actor)[0].applied_policy, 'rate:30000/10000');
  assert.equal(s.pendingActions().length, 0, 'Failed actions wait for their retry time');
  s.db.prepare('UPDATE coa_actions SET next_attempt=?').run(ago(1000));
  assert.equal(s.pendingActions().length, 1);
  s.completeAction(action.id, true, 'ACK');
  assert.equal(s.listSessions(actor)[0].applied_policy, 'rate:4000/2000');
  assert.equal(s.pendingActions().length, 0);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  s.db.prepare('UPDATE daily_usage SET day=?').run(yesterday);
  assert.equal(s.pendingActions()[0].rate, '30000/10000', 'A new quota day restores normal rates for existing sessions');
});

test('suspension creates disconnect work and stale completion cannot acknowledge a replacement policy', t => {
  const { s, actor, sub, pay, acct, flow } = fixture(t), row = sub(); pay(row); acct(row, 'session-a');
  flow([{ src: '100.64.0.2', dst: '1.1.1.1', bytes: 1000, started_at: ago(90000), ended_at: ago(80000) }]);
  const old = s.pendingActions()[0];
  s.updateSubscriber(actor, row.id, { status: 'suspended' });
  const current = s.pendingActions()[0]; assert.equal(current.disconnect, true); assert.notEqual(current.id, old.id);
  s.completeAction(old.id, true, 'Stale response');
  assert.equal(s.pendingActions()[0].id, current.id);
});

test('mixed currencies are separated rather than summed and production starts without demonstration records', t => {
  const { s, actor, sub } = fixture(t); sub();
  s.updateBillingSettings(actor, { currency:'EUR', quota_bytes_per_mb:1000000, revision:0 });
  const eur = s.createPlan(actor, { name: 'Euro plan', price_cents: 1600, currency: 'EUR', cycle_days: 30, daily_quota_bytes: 0, down_kbps: 20000, up_kbps: 5000, fup_down_kbps: 20000, fup_up_kbps: 5000 });
  sub({ plan_id: eur.id });
  assert.equal(s.overview(actor).metrics.outstanding_cents, null);
  assert.equal(s.overview(actor).metrics.currency, 'MULTI');
  assert.equal(s.overview(actor).metrics.outstanding_by_currency.length, 2);
  assert.equal(s.listBypasses(actor).length, 0);
});

test('static IPv4 and NAS pool assignment are validated and emitted as RADIUS attributes', t => {
  const { s, actor, sub, pay, nas, acct } = fixture(t), fixed = sub({ framed_ip: '100.64.20.2' }); pay(fixed);
  assert.equal(s.listSubscribers(actor)[0].configured_framed_ip, '100.64.20.2');
  const auth = row => s.authorize(attrs({ 'User-Name': row.username, 'NAS-IP-Address': nas.ip }));
  assert.equal(auth(fixed)['reply:Framed-IP-Address'].value[0], '100.64.20.2');
  assert.throws(() => sub({ framed_ip: '100.64.20.2' }), { status: 409 });
  assert.throws(() => sub({ framed_ip: '100.64.20.3', framed_pool: 'residential' }), { status: 400 });
  assert.throws(() => sub({ framed_ip: '2001:db8::2' }), { status: 400 });
  const pooled = sub({ framed_pool: 'residential' }); pay(pooled);
  assert.equal(auth(pooled)['reply:Framed-Pool'].value[0], 'residential');
  acct(fixed, 'static-session', { 'Framed-IP-Address': '100.64.20.2' });
  const initial = s.pendingActions()[0]; s.completeAction(initial.id, true, 'ACK');
  s.updateSubscriber(actor, fixed.id, { framed_ip: '100.64.20.4' });
  assert.equal(s.pendingActions()[0].disconnect, true, 'Changing address requests a reconnect rather than pretending the active address changed');
});

test('an obsolete CoA ACK records the rate actually sent and queues a correction after policy reset', t => {
  const { s, sub, pay, acct, flow } = fixture(t), row = sub(); pay(row); acct(row, 'session-a');
  const initial = s.pendingActions()[0]; s.completeAction(initial.id, true, 'ACK');
  flow([{ src: '100.64.0.2', dst: '1.1.1.1', bytes: 1000, started_at: ago(90000), ended_at: ago(80000) }]);
  const throttled = s.pendingActions()[0];
  s.db.prepare('UPDATE daily_usage SET day=?').run(new Date(Date.now() - 86400000).toISOString().slice(0, 10));
  s.reconcile();
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM coa_actions').get().n, 0, 'Normal rate was already acknowledged before obsolete in-flight ACK arrives');
  s.completeAction(throttled.id, true, 'Late ACK');
  const correction = s.pendingActions()[0]; assert.equal(correction.rate, '30000/10000');
});

test('a paid subscriber cannot switch to an expensive plan without paying for its period', t => {
  const { s, actor, sub, pay } = fixture(t), row = sub(); pay(row);
  const premium = s.createPlan(actor, { name: 'Premium', price_cents: 10000, currency: 'USD', cycle_days: 30, daily_quota_bytes: 0, down_kbps: 100000, up_kbps: 50000, fup_down_kbps: 100000, fup_up_kbps: 50000 });
  assert.throws(() => s.updateSubscriber(actor, row.id, { plan_id: premium.id }), { status: 409 });
});

test('invalid accounting timestamps fail rather than being replaced with the current time', t => {
  const { sub, acct } = fixture(t), row = sub();
  assert.throws(() => acct(row, 'invalid-time', { 'Event-Timestamp': 'not-a-date' }), { status: 400 });
});

test('custom dashboard split profile emits exact installed NAS VSAs and tracks international FUP changes', t => {
  const { s, actor, sub, pay, plan } = fixture(t);
  const nas = s.createNas(actor, { name: 'Dashboard split edge', ip: '192.0.2.11', exporter_ip: '192.0.2.11', secret: 'VeryPrivateRadiusSecret', coa_port: 1700, rate_profile: 'dashboard-split' });
  s.updatePlan(actor, plan.id, { international_kbps: 16000, fup_international_kbps: 2000 });
  const row = sub({ framed_ip: '100.64.20.2' }); pay(row);
  const request = attrs({ 'User-Name': row.username, 'NAS-IP-Address': nas.ip });
  const accepted = s.authorize(request);
  assert.equal(accepted['reply:Mikrotik-Rate-Limit'].value[0], '0k/30000k');
  assert.equal(accepted['reply:Cisco-AVPair'].value[0], 'QOS;1220=16000k;1120=30000k;1320=30000k;1420=30000k;1520=30000k;1620=30000k;1720=30000k;1820=30000k;1920=30000k');
  assert.equal(accepted['reply:Filter-Id'], undefined);
  s.accounting(attrs({ 'User-Name': row.username, 'NAS-IP-Address': nas.ip, 'Acct-Session-Id': 'custom-split', 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.20.2', 'Event-Timestamp': ago(120000) }));
  const normal = s.pendingActions()[0];
  assert.equal(normal.rate_profile, 'dashboard-split'); assert.equal(normal.international_kbps, 16000); assert.equal(normal.framed_ip, '100.64.20.2'); assert.equal(normal.nas_ip, nas.ip);
  s.completeAction(normal.id, true, 'ACK');
  s.ingestFlow({ exporter_ip: nas.exporter_ip, batch_id: 'custom-fup-batch', records: [{ src: '100.64.20.2', dst: '1.1.1.1', bytes: 1000, started_at: ago(90000), ended_at: ago(80000) }] });
  const fup = s.pendingActions()[0]; assert.equal(fup.rate, '4000/2000'); assert.equal(fup.international_kbps, 2000);
  assert.equal(s.authorize(request)['reply:Cisco-AVPair'].value[0], 'QOS;1220=2000k;1120=4000k;1320=4000k;1420=4000k;1520=4000k;1620=4000k;1720=4000k;1820=4000k;1920=4000k');
  s.completeAction(fup.id, true, 'ACK');
  s.updatePlan(actor, plan.id, { fup_international_kbps: 1000 });
  const changed = s.pendingActions()[0]; assert.equal(changed.rate, '4000/2000'); assert.equal(changed.international_kbps, 1000, 'International-only edits must create fresh CoA work');
});

test('split international speeds default to download and unsupported profile/range fail before mutation', t => {
  const { s, actor, sub, pay, plan } = fixture(t);
  assert.throws(() => s.createNas(actor, { name: 'Invalid', ip: '192.0.2.12', exporter_ip: '192.0.2.12', secret: 'VeryPrivateRadiusSecret', rate_profile: 'raw-attributes' }), { status: 400 });
  const nas = s.createNas(actor, { name: 'Split', ip: '192.0.2.11', exporter_ip: '192.0.2.11', secret: 'VeryPrivateRadiusSecret', rate_profile: 'dashboard-split' });
  const row = sub(); pay(row);
  assert.equal(s.authorize(attrs({ 'User-Name': row.username, 'NAS-IP-Address': nas.ip }))['reply:Cisco-AVPair'].value[0], 'QOS;1220=30000k;1120=30000k;1320=30000k;1420=30000k;1520=30000k;1620=30000k;1720=30000k;1820=30000k;1920=30000k');
  assert.throws(() => s.updatePlan(actor, plan.id, { international_kbps: 63 }), { status: 400 });
  assert.throws(() => s.updatePlan(actor, plan.id, { fup_down_kbps: 32 }), { status: 400 });
  assert.equal(s.listPlans(actor).find(p => p.id === plan.id).fup_down_kbps, 4000, 'Failed validation must not leave a partially committed plan');
});

test('existing NAS shared secrets are preserved exactly without exposing them through the admin API', t => {
  const { s, actor } = fixture(t), legacy = 'old$Secret!';
  const nas = s.createNas(actor, { name: 'Legacy NAS', ip: '192.0.2.12', exporter_ip: '192.0.2.12', secret: legacy });
  assert.equal(nas.secret, undefined);
  assert.equal(s.listNas(actor).find(row => row.id === nas.id).secret, undefined);
  assert.equal(s.radiusClients().find(row => row.ip === nas.ip).secret, legacy);
  assert.throws(() => s.createNas(actor, { name: 'Too short', ip: '192.0.2.13', exporter_ip: '192.0.2.13', secret: 'short12' }), { status: 400 });
});

test('unpaid subscriber plan changes atomically reprice the pending invoice and require its new exact amount', t => {
  const { s, actor, sub } = fixture(t), row = sub(), old = s.listInvoices(actor)[0];
  s.updateBillingSettings(actor, { currency:'EUR', quota_bytes_per_mb:1000000, revision:0 });
  const premium = s.createPlan(actor, { name: 'Premium prepaid', price_cents: 4900, currency: 'EUR', cycle_days: 45, daily_quota_bytes: 2000, down_kbps: 60000, up_kbps: 20000, fup_down_kbps: 8000, fup_up_kbps: 4000 });
  const changed = s.updateSubscriber(actor, row.id, { plan_id: premium.id });
  assert.equal(changed.plan_id, premium.id);
  const pending = s.listInvoices(actor)[0];
  assert.equal(pending.id, old.id); assert.equal(pending.number, old.number);
  assert.equal(pending.plan_id, premium.id); assert.equal(pending.plan_name, premium.name); assert.equal(pending.amount_cents, 4900); assert.equal(pending.currency, 'EUR'); assert.equal(pending.cycle_days, 45);
  assert.throws(() => s.recordPayment(actor, pending.id, { amount_cents: old.amount_cents, reference: 'old-price-payment' }), { status: 400 });
  assert.equal(s.listSubscribers(actor)[0].valid_until, null);
  s.recordPayment(actor, pending.id, { amount_cents: pending.amount_cents, reference: 'new-price-payment' });
  const validUntil = Date.parse(s.listSubscribers(actor)[0].valid_until);
  assert.ok(validUntil > Date.now() + 44.99 * 86400000);
  assert.ok(s.overview(actor).events.some(event => event.action === 'Pending invoice repriced'));
});

test('expired plan changes preserve paid invoice snapshots and reprice only the pending renewal', t => {
  const { s, actor, sub, pay, plan } = fixture(t), row = sub(); pay(row);
  const historical = s.listInvoices(actor)[0];
  s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(ago(1000), row.id);
  const renewal = s.createInvoice(actor, { subscriber_id: row.id });
  const replacement = s.createPlan(actor, { name: 'New period', price_cents: 3895, currency: 'USD', cycle_days: 30, daily_quota_bytes: 2000, down_kbps: 50000, up_kbps: 15000, fup_down_kbps: 5000, fup_up_kbps: 2500 });
  s.updateSubscriber(actor, row.id, { plan_id: replacement.id });
  const invoices = s.listInvoices(actor), unchanged = invoices.find(invoice => invoice.id === historical.id), repriced = invoices.find(invoice => invoice.id === renewal.id);
  assert.equal(unchanged.status, 'paid'); assert.equal(unchanged.plan_id, plan.id); assert.equal(unchanged.plan_name, plan.name); assert.equal(unchanged.amount_cents, plan.price_cents); assert.equal(unchanged.currency, plan.currency); assert.equal(unchanged.cycle_days, plan.cycle_days);
  assert.equal(repriced.status, 'pending'); assert.equal(repriced.plan_id, replacement.id); assert.equal(repriced.amount_cents, replacement.price_cents);
});

test('PPP usernames ignore ASCII case across authentication, accounting and disconnect but preserve punctuation and secret case',t=>{
 const {s,actor,sub,pay,nas,acct}=fixture(t);
 const user=sub({username:'Demo5471@!',password:'MixedSecret!23'});
 pay(user);
 const login=username=>s.authorize(attrs({'User-Name':username,'NAS-IP-Address':nas.ip}));
 assert.deepEqual(login('dEMo5471@!')['control:Cleartext-Password'].value,['MixedSecret!23']);
 assert.throws(()=>login('demo5471'),{status:404});
 assert.throws(()=>login('demo5471@'),{status:404});
 assert.throws(()=>sub({username:'DEMO5471@!'}),{status:409});
 const wire='DEMO5471@!';
 const reply=s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(wire).toString('hex'),reply_code:'Access-Accept'});
 assert.equal(reply.subscriber_id,user.id);
 acct(user,'case-check',{'User-Name':wire,'Event-Timestamp':ago(0)});
 assert.equal(s.db.prepare('SELECT count(*) n FROM accounting_admissions').get().n,1);
 assert.equal(s.listSubscribers(actor)[0].online,true);
 s.updateSubscriber(actor,user.id,{status:'suspended'});
 const [action]=s.pendingActions();
 assert.equal(action.disconnect,true);
 assert.equal(action.username,wire);
 assert.throws(()=>login(wire),{status:403});
});

test('Offline lists only active disconnected users and agrees with overview',t=>{
 const {s,actor,sub,pay}=fixture(t),a=sub(),b=sub(),c=sub(),d=sub();
 pay(a);pay(b);pay(c);
 s.updateSubscriber(actor,b.id,{status:'suspended'});
 s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(ago(5000),c.id);
 const ref=(path,query={})=>s.referenceRequest({actor,path,query,method:'GET',body:{}}).data;
 for(const path of ['/users/directory','/users'])assert.deepEqual(ref(path,{status:'offline'}).items.map(x=>x.id),[a.id]);
 assert.equal(ref('/overview').metrics.offline,1);
});
