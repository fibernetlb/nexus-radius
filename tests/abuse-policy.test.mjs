import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { abuseBatch, capAbusePolicy } from '../src/abuse-policy.mjs';
import { normalizeCatalogue } from '../src/imported-service.mjs';
import { buildRatePolicy } from '../src/rate-profile.mjs';
import { decodeServicePolicy, networkServicePolicyChanged } from '../src/service-policies.mjs';
import { buildCoAPacket } from '../src/coa.mjs';
import { createService } from '../src/service.mjs';

const all = { download_kbps: 512 };

test('Abuse ceilings only reduce download rates and never replace a disconnect', () => {
  assert.equal(capAbusePolicy('disconnect', all), 'disconnect');
  assert.equal(capAbusePolicy('rate:3000/2000', null), 'rate:3000/2000');
  assert.equal(capAbusePolicy('rate:3000/2000', all), 'rate:512/2000');
  assert.equal(capAbusePolicy('rate:128/100', all), 'rate:128/100');
  assert.equal(capAbusePolicy('split:3000/2000/128', all), 'split:512/2000/128');
  assert.equal(capAbusePolicy('split:3000/2000/900', all), 'split:512/2000/512');
  assert.equal(capAbusePolicy('split:128/2000/900', all), 'split:128/2000/512');
  for (const invalid of [0, 63, 1000001, 70.5, '512'])
    assert.throws(() => capAbusePolicy('rate:3000/2000', { ...all, download_kbps: invalid }), /ceiling/);
});

test('Abuse batch cache isolates users, ceilings and FUP rates', () => {
  const cap = abuseBatch(sub => sub.rule);
  const limited = { rule: all }, other = { rule: { download_kbps: 128 } };
  assert.equal(cap('rate:3000/2000', limited), 'rate:512/2000');
  assert.equal(cap('rate:3000/2000', {}), 'rate:3000/2000');
  assert.equal(cap('rate:3000/2000', other), 'rate:128/2000');
  assert.equal(cap('rate:3000/1500', limited), 'rate:512/1500');
  assert.equal(cap('rate:3000/2000', limited), 'rate:512/2000');
});

function grouped() {
  const radius_attributes = [
    { name: 'Mikrotik-Rate-Limit', value: '0k/3000k' },
    ...[
      'QOS;Unlimited=0k;Real=2000k;WhatsApp=160k;FBCache=6000k;GGCache=6000k;Akamai=6000k;Media=6000k;Cache=6000k;Online=6000k',
      'QOS-FLOW;1220=1200k;1320=100k;1420=900k',
      'QOS-CDN;total=8000k', 'QOS-CDN-MEMBERS;FBCache=1',
      'QOS-INTERNATIONAL;total=2000k', 'QOS-INTERNATIONAL-MEMBERS;Real=1',
      'QOS-QUEUE;Real=fq_codel;Media=cake'
    ].map(value => ({ name: 'Cisco-AVPair', value }))
  ];
  const reply_attributes = [...radius_attributes,
    { name: 'Framed-Pool', value: 'pool' }, { name: 'MS-Primary-DNS-Server', value: '192.0.2.10' }];
  const base_policy = 'imported:' + JSON.stringify({ stage_level: 2, threshold_bytes: 12000000000, radius_attributes, reply_attributes });
  return 'managed:' + JSON.stringify({ base_policy, address_list: 'managed' });
}

test('Grouped peak shaping keeps matching authorization and CoA rates, FUP state and network attributes', () => {
  const original = grouped(), base = decodeServicePolicy(original);
  const capped = capAbusePolicy(original, all), fields = decodeServicePolicy(capped);
  assert.equal(capAbusePolicy(capped, all), capped);
  assert.equal(networkServicePolicyChanged(original, capped), false);
  assert.equal(fields.stage_level, 2);
  assert.equal(fields.threshold_bytes, 12000000000);
  const rates = fields.radius_attributes.map(a => a.value);
  for(const i of [0,1,2])assert.equal(rates[i],base.radius_attributes[i].value);
  assert.equal(rates[3], 'QOS-CDN;total=512k');
  assert.equal(rates[5], 'QOS-INTERNATIONAL;total=512k');
  for (const i of [4, 6, 7]) assert.equal(rates[i], base.radius_attributes[i].value);
  assert.deepEqual(fields.reply_attributes, [...fields.radius_attributes, ...base.reply_attributes.slice(rates.length)]);
});

test('Entering and leaving peak uses rate CoA, never Disconnect, for all supported encodings', () => {
  for (const original of ['rate:2000/900', 'split:3000/800/1000', grouped(), JSON.parse(grouped().slice(8)).base_policy]) {
    const capped = capAbusePolicy(original, all);
    assert.notEqual(capped, original);
    for (const [before, after] of [[original, capped], [capped, original]]) {
      assert.equal(networkServicePolicyChanged(before, after), false);
      const packet = buildCoAPacket({ ...decodeServicePolicy(after), secret: randomUUID(), username: 'sample', session_id: 'test',
        nas_ip: '192.0.2.1', framed_ip: '100.64.0.1', identifier: 0, timestamp: 0 });
      assert.equal(packet[0], 43);
    }
  }
});

test('All grouped catalogue stages accept minimum, typical and maximum download ceilings without a network change', () => {
  const catalogue = JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json', import.meta.url), 'utf8'));
  for (const plan of normalizeCatalogue(catalogue).plans) {
    for (const used of [0, ...plan.service_settings.daily_fup.map(stage => stage.threshold_bytes)]) {
      const original = buildRatePolicy(plan, used, 'dashboard-split');
      for (const download_kbps of [64, 512, 1200, 1000000]) {
        const capped = capAbusePolicy(original, { download_kbps });
        const [base, ...groups] = decodeServicePolicy(capped).radius_attributes;
        assert.match(base.value, /^0k\/\d+k$/);
        const initial=decodeServicePolicy(original).radius_attributes;
        if(initial.some(a=>/^QOS-(CDN|INTERNATIONAL);total=/.test(a.value))){
          [base,...groups].forEach((a,i)=>{
            const expected=initial[i].value.replace(/^(QOS-(?:CDN|INTERNATIONAL);total=)([0-9]+)k$/,(m,p,n)=>p+Math.min(+n,download_kbps)+'k');
            assert.equal(a.value,expected);
          });
        }else assert.ok(Number(base.value.slice(3,-1))<=download_kbps);
        assert.equal(networkServicePolicyChanged(original, capped), false);
        assert.equal(networkServicePolicyChanged(capped, original), false);
      }
    }
  }
});

function fixture(t, peak_start = '00:00', peak_end = '23:59') {
  let now = Date.parse('2030-05-11T18:29:50Z');
  t.mock.method(Date, 'now', () => now);
  const adminPassword = randomUUID(), adminEmail = 'operator@example.test';
  const service = createService({ dbPath: ':memory:', timezone: 'UTC', encryptionKey: '5a'.repeat(32), adminEmail, adminPassword });
  t.after(() => service.close());
  const actor = service.login(adminEmail, adminPassword).actor;
  const request = (path, body) => service.referenceRequest({ method: body ? 'POST' : 'GET', path, actor, body: body ?? {}, query: {} }).data;
  const path = '/load-balance/abuse';
  const plan = service.createPlan(actor, { name: 'Example', price_cents: 1100, currency: 'USD', cycle_days: 30,
    daily_quota_bytes: 1000000, down_kbps: 8000, up_kbps: 2000, fup_down_kbps: 1500, fup_up_kbps: 800 });
  request(path + '/settings', { revision: 0, enabled: true, threshold_percent: 150, consecutive_days: 1, fup_level: 1,
    peak_start, peak_end, download_kbps: 512 });
  const nas = service.createNas(actor, { name: 'Example edge', ip: '192.0.2.1', exporter_ip: '192.0.2.1', secret: randomUUID(), rate_profile: 'filter-id' });
  const sub = service.createSubscriber(actor, { username: 'sample', name: 'Example', plan_id: plan.id, password: randomUUID() });
  const invoice = service.listInvoices(actor).find(i => i.subscriber_id === sub.id);
  service.recordPayment(actor, invoice.id, { reference: randomUUID(), amount_cents: invoice.amount_cents });
  const attrs = { 'NAS-IP-Address': nas.ip, 'User-Name': sub.username };
  const authorize = () => service.authorize(attrs)['reply:Filter-Id'].value[0];
  const check = rate => {
    assert.equal(authorize(), rate);
    const actions = service.pendingActions({ reconcile: false });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].rate, rate);
    assert.equal(actions[0].disconnect, false);
    service.completeAction(actions[0].id, true, 'Acknowledged');
  };
  service.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)').run(sub.id,'2030-05-11',1500000,222000);
  now+=86400000;
  service.accounting({ ...attrs, 'Acct-Status-Type': 'Start', 'Acct-Session-Id': 'session1', 'Framed-IP-Address': '100.64.0.1' });
  check('8000/2000');
  service.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)')
    .run(sub.id, new Date(now).toISOString().slice(0, 10), 1500000, 222000);
  return { service, request, path, sub, check, authorize, advance: ms => { now += ms; } };
}

test('An abuse case applies via both RADIUS paths, then reset restores current FUP without disconnect or quota writes', async t => {
  const { service, request, path, sub, check, authorize } = fixture(t);
  await service.reconcilePeriodic();
  check('512/800');
  const entry = request(path).items[0];
  assert.ok(entry?.id);
  request(path + '/' + entry.id + '/reset', {});
  check('1500/800');
  await service.reconcilePeriodic();
  assert.equal(authorize(), '1500/800');
  assert.equal(service.pendingActions().length, 0);
  const usage = service.db.prepare('SELECT * FROM daily_usage WHERE subscriber_id=?').get(sub.id);
  assert.deepEqual([usage.chargeable_bytes, usage.bypass_bytes], [1500000, 222000]);
});

test('A live session follows both peak boundaries and the case persists across daily FUP reset', async t => {
  const { service, check, authorize, advance } = fixture(t, '18:30', '18:31');
  await service.reconcilePeriodic();
  check('1500/800');
  advance(20000);
  await service.reconcilePeriodic();
  check('512/800');
  advance(120000);
  await service.reconcilePeriodic();
  check('1500/800');
  advance(86400000 - 120000);
  await service.reconcilePeriodic();
  assert.equal(authorize(), '512/2000');
  assert.equal(service.pendingActions().length, 0, 'A stale accounting session must not receive a policy change');
});

test('category costs only change CDN and International totals for both authorization and CoA',()=>{
  const original=grouped().replaceAll('QOS-INTERNATIONAL;total=2000k','QOS-INTERNATIONAL;total=9000k');
  const rule={category_limits:{'QOS-INTERNATIONAL':5200,'QOS-CDN':700}};
  const cap=abuseBatch(sub=>sub.rule);
  const expected=original.replaceAll('QOS-INTERNATIONAL;total=9000k','QOS-INTERNATIONAL;total=5200k').replaceAll('QOS-CDN;total=8000k','QOS-CDN;total=700k');
  assert.equal(cap(original,{rule}),expected);
  assert.equal(cap(original,{rule:{category_limits:{'QOS-CDN':9000}}}),original);
  assert.equal(capAbusePolicy('rate:8000/1000',rule),'rate:8000/1000');
  assert.equal(capAbusePolicy(grouped(),rule),grouped().replaceAll('QOS-CDN;total=8000k','QOS-CDN;total=700k'));
});

test('each group independently takes the lower of active FUP and abuse, retaining item and flow rates',()=>{
  const original=grouped().replaceAll('QOS-CDN;total=8000k','QOS-CDN;total=15000k');
  for(const rate of [10000,15000,25000]){
    const result=capAbusePolicy(original,{category_limits:{'QOS-CDN':rate,'QOS-INTERNATIONAL':1000}});
    assert.equal(result,original.replaceAll('QOS-CDN;total=15000k','QOS-CDN;total='+Math.min(rate,15000)+'k').replaceAll('QOS-INTERNATIONAL;total=2000k','QOS-INTERNATIONAL;total=1000k'));
  }
});
