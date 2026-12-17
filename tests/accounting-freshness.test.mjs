import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createService } from '../src/service.mjs';

function fixture(t) {
  let now = Date.parse('2034-06-16T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const secret = () => randomBytes(24).toString('hex') + 'Aa!';
  const password = secret();
  const s = createService({ encryptionKey: randomBytes(32).toString('hex'), adminEmail: 'accounting-test', adminPassword: password, timezone: 'UTC' });
  t.after(() => s.close());
  const actor = s.login('accounting-test', password).actor;
  const plan = s.createPlan(actor, { name: 'Test plan', price_cents: 1000, currency: 'USD', cycle_days: 30,
    daily_quota_bytes: 1000000, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000 });
  const edge = ip => s.createNas(actor, { name: 'Test edge ' + ip, ip, exporter_ip: ip, secret: secret() });
  const nas = edge('192.0.2.10');
  const user = s.createSubscriber(actor, { name: 'Test subscriber', username: 'test-sub', password: secret(), plan_id: plan.id });
  const [invoice] = s.listInvoices(actor);
  s.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference: 'Test accounting payment' });
  const at = seconds => new Date(now + seconds * 1000).toISOString();
  const post = (id, status, overrides = {}, device = nas) => {
    const packet = { 'NAS-IP-Address': device.ip, 'User-Name': user.username, 'Acct-Session-Id': id,
      'Acct-Status-Type': status, 'Framed-IP-Address': '100.64.0.3', ...overrides };
    return s.accounting(Object.fromEntries(Object.entries(packet).map(([name, value]) => [name, { value: [value] }])));
  };
  const get = (sql, ...params) => s.db.prepare(sql).get(...params);
  const row = (id, device = nas) => get('SELECT * FROM sessions WHERE nas_id=? AND acct_session_id=?', device.id, id);
  const reply = (reply_code='Access-Accept',device=nas) => s.recordRadiusPostAuth({
    nas_ip:device.ip,username_hex:Buffer.from(user.username).toString('hex'),reply_code
  });
  return { s, actor, user, nas, edge, get, row, post, at, reply, advance: seconds => { now += seconds * 1000; } };
}

test('native sessions require a matching final local acceptance, preserved across fresh updates without touching billing',t=>{
  const {s,actor,user,nas,edge,post,reply,advance,get}=fixture(t);
  const billing=()=>['invoices','payments','reference_wallet_entries','daily_usage','policy_monthly_usage']
    .map(table=>s.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  const before=billing();
  const online=()=>s.listSubscribers(actor)[0].online;
  const start=(id,address)=>post(id,'Start',{'Framed-IP-Address':address});
  s.authorize({'NAS-IP-Address':nas.ip,'User-Name':user.username});
  start('policy-only','100.64.1.1');
  reply('Access-Reject');
  start('rejected','100.64.1.2');
  reply('Access-Accept',edge('192.0.2.11'));
  start('other-nas','100.64.1.3');
  reply();advance(31);
  start('late','100.64.1.4');
  assert.equal(online(),false);
  assert.equal(s.listSessions(actor).length,4);
  assert.ok(s.listSessions(actor).every(row=>!row.online));
  reply();
  post('late','Interim-Update',{'Framed-IP-Address':'100.64.1.4','Acct-Session-Time':10});
  assert.equal(online(),false);
  start('local','100.64.1.5');
  advance(1);
  start('unverified','100.64.1.6');
  const [row]=s.listSubscribers(actor);
  assert.equal(row.online,true);
  assert.equal(row.traffic.active_sessions,1);
  assert.equal(row.framed_ip,'100.64.1.5');
  assert.deepEqual(s.listSessions(actor).filter(s=>s.online).map(s=>s.session_id),['local']);
  assert.equal(get('SELECT COUNT(*) n FROM accounting_admissions').n,1);
  assert.equal(get('SELECT COUNT(*) n FROM accounting_recovery').n,0);
  advance(179);
  assert.equal(online(),false);
  post('local','Interim-Update',{'Framed-IP-Address':'100.64.1.5','Acct-Session-Time':180});
  assert.equal(online(),true);
  post('local','Stop',{'Framed-IP-Address':'100.64.1.5','Acct-Session-Time':180});
  assert.equal(online(),false);
  assert.equal(s.listSessions(actor).length,6);
  assert.deepEqual(billing(),before);
});

test('delayed accounting keeps history without claiming current access, CoA or new flows', t => {
  const { s, actor, nas, post, at, row } = fixture(t);
  post('old', 3, { 'Acct-Delay-Time': '3600', 'Acct-Session-Time': 360 });
  assert.equal(row('old').last_seen, at(-3600));
  assert.equal(row('old').last_event, at(-3600));
  assert.equal(row('old').started_at, at(-3960));
  post('timestamp', 1, { 'Event-Timestamp': Date.now() / 1000 - 180, 'Acct-Delay-Time': 900, 'Framed-IP-Address': '100.64.0.4' });
  assert.equal(row('timestamp').last_event, at(-180));
  assert.equal(row('timestamp').last_seen, at(-180));
  assert.equal(s.listSubscribers(actor)[0].online, false);
  assert.equal(s.pendingActions().length, 0);
  const flow = seconds => ({ src: '198.51.100.2', dst: '100.64.0.3', bytes: 400, started_at: at(seconds - 1), ended_at: at(seconds) });
  const stats = s.ingestFlow({ exporter_ip: nas.ip, batch_id: 'freshness-probe', records: [flow(-3610), flow(0)] });
  assert.equal(stats.accepted, 1);
  assert.equal(stats.unmapped, 1);
  post('future', 'Start', { 'Event-Timestamp': at(120) });
  assert.equal(row('future').last_seen, at(0));
  assert.equal(row('future').last_event, at(120));
});

test('delay validation and replacement NAS cutoff apply to derived timestamps', t => {
  const { s, actor, nas, edge, post, advance } = fixture(t);
  for (const delay of [-1, 0.1, 'NaN', 48 * 3600 + 1]) {
    assert.throws(() => post('invalid', 1, { 'Acct-Delay-Time': delay }), { status: 400 });
  }
  const request = (method, body = {}) => s.referenceRequest({ actor, method, path: '/nases/' + nas.id, query: {}, body }).data;
  const original = request('GET');
  request('DELETE', { revision: original.revision, metadata_revision: original.metadata_revision, confirm_name: original.name });
  advance(60);
  const replacement = edge(nas.ip);
  assert.throws(() => post('late', 1, { 'Acct-Delay-Time': 10 }, replacement), /predates this NAS registration/);
  assert.equal(post('fresh', 1, { 'Acct-Delay-Time': 0 }, replacement).ignored, false);
});

test('duplicate starts and unchanged elapsed counters cannot revive stale sessions', t => {
  const { s, actor, at, row, post, advance, get, reply } = fixture(t);
  reply();
  post('a', 'Start');
  assert.equal(s.listSubscribers(actor)[0].online, true);
  post('b', 'Interim-Update', { 'Acct-Session-Time': 60, 'Acct-Input-Octets': 250 });
  advance(190);
  assert.equal(post('a', 'Start').ignored, true);
  assert.equal(post('b', 'Interim-Update', { 'Acct-Session-Time': 60, 'Acct-Input-Octets': 250 }).ignored, true);
  assert.equal(row('a').last_seen, at(-190));
  assert.equal(row('b').last_seen, at(-190));
  assert.equal(s.listSubscribers(actor)[0].online, false);
  assert.equal(get('SELECT COUNT(*) n FROM reference_accounting_samples').n, 2);
  post('b', 'Interim-Update', { 'Acct-Session-Time': 250, 'Acct-Input-Octets': 250 });
  assert.equal(row('b').last_seen, at(0));
  assert.equal(s.listSubscribers(actor)[0].online, false);
  assert.equal(get('SELECT used_seconds FROM policy_daily_time').used_seconds, 250);
  post('a', 'Interim-Update', { 'Acct-Session-Time': 190 });
  assert.equal(s.listSubscribers(actor)[0].online, true);
  assert.equal(s.listSubscribers(actor)[0].traffic.active_sessions, 1);
});

test('fractional receipt time and retry delay do not lose a measured second across midnight', t => {
  const { s, post, advance, row } = fixture(t);
  advance(12 * 3600 + 40.783);
  post('midnight', 3, { 'Acct-Delay-Time': 10, 'Acct-Session-Time': 60 });
  assert.equal(row('midnight').last_event, '2034-06-17T00:00:30.783Z');
  const days = s.db.prepare('SELECT day,used_seconds FROM policy_daily_time ORDER BY day').all();
  assert.deepEqual(days.map(day => ({ ...day })), [
    { day: '2034-06-16', used_seconds: 30 }, { day: '2034-06-17', used_seconds: 30 }
  ]);
});

test('Stop without uptime preserves prior seconds, captures gigawords and freezes IP ownership through retries', t => {
  const { s, actor, post, get, at, advance, row } = fixture(t);
  post('one', 'Interim-Update', { 'Acct-Session-Time': 60, 'Acct-Input-Octets': 50, 'Acct-Output-Octets': 900 });
  const [action] = s.pendingActions();
  advance(30);
  const stop = { 'Acct-Input-Octets': 20, 'Acct-Input-Gigawords': 1 };
  assert.equal(post('one', 'Stop', stop).ignored, false);
  const final = row('one');
  assert.equal(final.session_time, 60);
  assert.equal(final.ended_at, at(0));
  assert.equal(final.started_at, at(-90));
  assert.equal(final.input_bytes, 4294967316);
  assert.equal(final.output_bytes, 900);
  assert.equal(s.listSubscribers(actor)[0].online, false);
  assert.equal(s.isActionActive(action.id), false);
  assert.equal(get('SELECT COUNT(*) n FROM coa_actions').n, 0);
  advance(30);
  assert.equal(post('one', 2, stop).ignored, true);
  assert.equal(post('one', 3, { 'Acct-Session-Time': 120 }).ignored, true);
  assert.deepEqual(row('one'), final);
  post('one', 2, { 'Acct-Output-Octets': 950 });
  assert.deepEqual({ ...row('one') }, { ...final, output_bytes: 950 });
  assert.equal(get('SELECT SUM(used_seconds) n FROM policy_daily_time').n, 60);
  assert.equal(get('SELECT COUNT(*) n FROM reference_accounting_samples').n, 2);
});

test('reboot signals cancel only matching actions, respect event order and roll back on failure', t => {
  const { s, nas, edge, post, get, row, at } = fixture(t);
  const other = edge('192.0.2.11');
  post('older', 1, { 'Event-Timestamp': at(-90) });
  post('newer', 1, { 'Event-Timestamp': at(-30) });
  post('older', 1, { 'Event-Timestamp': at(-90) }, other);
  const pending = () => get('SELECT COUNT(*) n FROM coa_actions').n;
  assert.equal(pending(), 3);
  const signal = (status, delay) => s.accounting({ 'NAS-IP-Address': nas.ip, 'Acct-Status-Type': status, 'Acct-Delay-Time': delay });
  s.db.exec("CREATE TRIGGER fail_signal BEFORE UPDATE OF ended_at ON sessions BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  assert.throws(() => signal(8, 60), /test rollback/);
  assert.equal(pending(), 3);
  s.db.exec('DROP TRIGGER fail_signal');
  signal(8, 60);
  assert.equal(row('older').ended_at, at(-60));
  assert.equal(row('newer').ended_at, null);
  assert.equal(row('older', other).ended_at, null);
  assert.equal(pending(), 2);
  signal(7, 0);
  assert.equal(row('newer').ended_at, at(0));
  assert.equal(row('older', other).ended_at, null);
  assert.equal(pending(), 1);
});
