import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.mjs';

function fixture(t) {
  const clock = { now: Date.parse('2026-12-09T12:00:00Z') }; t.mock.method(Date, 'now', () => clock.now);
  const service = createService({ encryptionKey: '5a'.repeat(32), timezone: 'UTC', adminEmail: 'commerce@example.test', adminPassword: 'CommercePassword!123' });
  t.after(() => service.close());
  const admin = service.login('commerce@example.test', 'CommercePassword!123').actor;
  let n = 0;
  const createPlan = data => service.createPlan(admin, { name: `Commerce plan ${++n}`, price_cents: 2500, currency: 'USD', cycle_days: 30, daily_quota_bytes: 1000, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000, ...data });
  const plan = createPlan();
  const reseller = () => { const row = service.createReseller(admin, { name: `Reseller ${++n}`, email: `commerce${n}@example.test`, password: 'ResellerPassword!123' }); return { ...row, actor: service.login(row.email, 'ResellerPassword!123').actor }; };
  const subscriber = (data = {}, actor = admin) => service.createSubscriber(actor, { name: `Subscriber ${++n}`, username: `commerce${n}`, password: 'PPPPassword!123', plan_id: plan.id, ...data });
  const invoices = sub => service.listInvoices(admin).filter(invoice => invoice.subscriber_id === sub.id);
  const pay = (invoice, actor = admin, reference = `pay-${invoice.id}`) => service.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference });
  const payService = sub => pay(invoices(sub).find(invoice => invoice.kind === 'service' && invoice.status === 'pending'));
  service.createNas(admin, { name: 'Commerce edge', ip: '192.0.2.30', exporter_ip: '192.0.2.30', secret: 'CommerceRadiusSecret' });
  const authorize = sub => service.authorize({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username });
  return { service, admin, clock, plan, createPlan, reseller, subscriber, invoices, pay, payService, authorize };
}

test('managed service creation builds a local complete policy and cloning never changes its template', t => {
  const { service, admin } = fixture(t);
  const created = service.createManagedService(admin, { name: 'Local grouped service', price_cents: 1900, currency: 'USD' });
  assert.equal(created.source_host, null); assert.equal(created.source_id, null); assert.equal(created.local_override, true);
  assert.equal(created.service_settings.base.coa_attributes.length, 7); assert.equal(created.service_settings.base.upload_kbps, 0);
  assert.equal(created.service_settings.billing.unit, 'month'); assert.equal(created.service_settings.billing.honor_source_anchor, false); assert.equal(created.service_settings.billing.prorate_first_period, false);
  const before = service.db.prepare('SELECT * FROM plans WHERE id=?').get(created.id);
  const copied = service.createManagedService(admin, { template_plan_id: created.id, name: 'Independent copy', price_cents: 2100, currency: 'EUR' });
  assert.notEqual(copied.id, created.id); assert.equal(copied.source_host, null); assert.equal(copied.service_settings.source.kind, 'local');
  assert.equal(copied.service_settings.billing.invoice_price_cents, 2100);
  assert.deepEqual(service.db.prepare('SELECT * FROM plans WHERE id=?').get(created.id), before);
  const settings = structuredClone(copied.service_settings); settings.billing.anchor_day = 5;
  assert.throws(() => service.updatePlan(admin, copied.id, { edit_revision: copied.edit_revision, service_settings: settings }), { status: 400 });
});

test('reseller prices affect new service invoices while issued invoices remain immutable and removal preserves paid access', t => {
  const { service, admin, plan, reseller, subscriber, invoices, pay, authorize } = fixture(t), owner = reseller();
  const rule = service.createResellerService(admin, { reseller_id: owner.id, plan_id: plan.id, price_cents: 1800, currency: 'USD', limit_mode: 'none' });
  const sub = subscriber({}, owner.actor), issued = invoices(sub)[0]; assert.equal(issued.amount_cents, 1800);
  service.updateResellerService(admin, rule.id, { price_cents: 1950 });
  assert.equal(invoices(sub)[0].amount_cents, 1800);
  pay(issued, owner.actor);
  const renewal = service.createInvoice(owner.actor, { subscriber_id: sub.id }); assert.equal(renewal.amount_cents, 1950);
  service.deleteResellerService(admin, rule.id);
  assert.equal(authorize(sub)['reply:Filter-Id'].value[0], '30000/10000', 'An already paid period remains usable');
  assert.throws(() => subscriber({}, owner.actor), { status: 403 });
  assert.throws(() => service.createInvoice(owner.actor, { subscriber_id: sub.id }), { status: 403 });
  assert.throws(() => pay(renewal, owner.actor), { status: 403 });
  assert.equal(invoices(sub).find(invoice => invoice.id === renewal.id).status, 'pending');
  pay(issued, owner.actor); // An exact retry remains harmless even after removal.
  assert.ok(service.db.prepare('SELECT deleted_at FROM reseller_services WHERE id=?').get(rule.id).deleted_at);
  assert.equal(service.listPlans(owner.actor).find(row => row.id === plan.id).reseller_enabled, false);
});

test('fixed and percentage reseller limits use the resulting assigned portfolio and cannot be bypassed by changing a subscriber plan', t => {
  const { service, admin, plan, createPlan, reseller, subscriber } = fixture(t), fixed = reseller(), proportional = reseller(), other = createPlan({ name: 'Other plan' });
  service.createResellerService(admin, { reseller_id: fixed.id, plan_id: plan.id, limit_mode: 'fixed', limit_value: 1 });
  const one = subscriber({}, fixed.actor); service.updateSubscriber(fixed.actor, one.id, { status: 'suspended' });
  assert.throws(() => subscriber({}, fixed.actor), { status: 409 }, 'Suspended users still belong to the assigned portfolio');
  service.createResellerService(admin, { reseller_id: proportional.id, plan_id: plan.id, limit_mode: 'percentage', limit_value: 50 });
  const baseline = subscriber({ plan_id: other.id }, proportional.actor);
  subscriber({}, proportional.actor);
  assert.throws(() => subscriber({}, proportional.actor), { status: 409 });
  assert.throws(() => service.updateSubscriber(proportional.actor, baseline.id, { plan_id: plan.id }), { status: 409 });
  assert.equal(service.listSubscribers(proportional.actor).find(row => row.id === baseline.id).plan_id, other.id);
  assert.equal(service.listResellerServices(proportional.actor).length, 1);
  assert.throws(() => service.updateResellerService(proportional.actor, service.listResellerServices(proportional.actor)[0].id, { price_cents: 1 }), { status: 403 });
});

test('missing reseller assignments preserve global access and batch price changes do not rewrite pending invoices', t => {
  const { service, admin, plan, reseller, subscriber, invoices } = fixture(t), owner = reseller();
  const first = subscriber({}, owner.actor); assert.equal(invoices(first)[0].amount_cents, plan.price_cents);
  assert.equal(service.adjustResellerPrices(admin, { mode: 'unassigned', plan_ids: [plan.id], reseller_ids: [owner.id], amount_cents: -500 }).updated, 1);
  assert.equal(invoices(first)[0].amount_cents, plan.price_cents);
  const second = subscriber({}, owner.actor); assert.equal(invoices(second)[0].amount_cents, 2000);
  const rule = service.listResellerServices(admin)[0]; service.updateResellerService(admin, rule.id, { enabled: false });
  service.adjustResellerPrices(admin, { mode: 'existing', plan_ids: [plan.id], reseller_ids: [owner.id], amount_cents: 100 });
  assert.equal(service.listResellerServices(admin)[0].enabled, false, 'A price adjustment does not silently restore sale eligibility');
});

test('removed reseller assignments remain visibly blocked and explicit restoration keeps invoice snapshots intact', t => {
  const { service, admin, plan, reseller, subscriber, invoices, pay } = fixture(t), owner = reseller();
  const rule = service.createResellerService(admin, { reseller_id: owner.id, plan_id: plan.id, price_cents: 1900, currency: 'USD' });
  const sub = subscriber({}, owner.actor), issued = invoices(sub)[0]; pay(issued, owner.actor);
  service.deleteResellerService(admin, rule.id);
  let visible = service.listResellerServices(admin).find(row => row.id === rule.id); assert.equal(visible.enabled, false); assert.equal(visible.removed, true);
  assert.equal(service.listResellerServices(owner.actor)[0].enabled, false);
  service.updateResellerService(admin, rule.id, { price_cents: 2100 });
  visible = service.listResellerServices(admin).find(row => row.id === rule.id); assert.equal(visible.removed, true); assert.equal(visible.enabled, false);
  assert.throws(() => service.createInvoice(owner.actor, { subscriber_id: sub.id }), { status: 403 });
  service.updateResellerService(admin, rule.id, { enabled: true });
  visible = service.listResellerServices(admin).find(row => row.id === rule.id); assert.equal(visible.removed, false); assert.equal(visible.enabled, true);
  assert.equal(service.createInvoice(owner.actor, { subscriber_id: sub.id }).amount_cents, 2100);
  assert.equal(invoices(sub).find(invoice => invoice.id === issued.id).amount_cents, 1900);
  service.deleteResellerService(admin, rule.id);
  const restored = service.createResellerService(admin, { reseller_id: owner.id, plan_id: plan.id, price_cents: null }); assert.equal(restored.id, rule.id); assert.equal(restored.enabled, true); assert.equal(restored.removed, false);
});

test('reseller price currencies follow global settings and removed per-record inputs cannot override them', t => {
  const { service, admin, plan, reseller } = fixture(t), owner = reseller();
  service.updateBillingSettings(admin, { currency:'EUR', quota_bytes_per_mb:1000000, revision:0 });
  const rule = service.createResellerService(admin, { reseller_id: owner.id, plan_id: plan.id, price_cents: 1900, currency: 'USD' });
  assert.equal(service.updateResellerService(admin, rule.id, { price_cents: 2000 }).currency, 'EUR');
  service.updateBillingSettings(admin, { currency:'GBP', quota_bytes_per_mb:1000000, revision:1 });
  service.updatePlan(admin, plan.id, { currency: 'USD' });
  assert.equal(service.updateResellerService(admin, rule.id, { currency: null }).currency, 'GBP');
});

test('static IP rental payment has an independent snapshotted expiry and cannot become a manual subscriber address', t => {
  const { service, admin, clock, subscriber, payService, invoices, pay, authorize } = fixture(t), sub = subscriber({ framed_pool: 'Fallback pool' }); payService(sub);
  service.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(new Date(clock.now + 90 * 86400000).toISOString(), sub.id);
  const serviceExpiry = service.listSubscribers(admin).find(row => row.id === sub.id).valid_until;
  const tariff = service.createStaticPrice(admin, { months: 2, price_cents: 1200, currency: 'USD' }), ip = service.createStaticIp(admin, { ip: '198.51.100.40' });
  const assigned = service.assignStaticIp(admin, ip.id, { subscriber_id: sub.id, price_id: tariff.id, auto_renew: true });
  assert.equal(assigned.status, 'reserved'); assert.equal(authorize(sub)['reply:Framed-IP-Address'], undefined);
  const rental = invoices(sub).find(invoice => invoice.kind === 'static_ip'); assert.equal(rental.resource_snapshot.months, 2);
  service.updateStaticPrice(admin, tariff.id, { months: 3, price_cents: 1800 });
  assert.equal(invoices(sub).find(invoice => invoice.id === rental.id).amount_cents, 1200);
  pay(rental); const firstExpiry = service.listStaticIps(admin)[0].valid_until;
  assert.equal(firstExpiry, '2027-02-09T12:00:00.000Z');
  assert.equal(service.listSubscribers(admin).find(row => row.id === sub.id).valid_until, serviceExpiry);
  assert.equal(authorize(sub)['reply:Framed-IP-Address'].value[0], ip.ip);
  const row = service.listSubscribers(admin).find(row => row.id === sub.id);
  assert.equal(row.configured_framed_ip, null); assert.equal(row.leased_framed_ip, ip.ip);
  assert.equal(service.db.prepare('SELECT static_ip,framed_pool FROM subscribers WHERE id=?').get(sub.id).static_ip, null);
  assert.throws(() => service.updateSubscriber(admin, sub.id, { framed_ip: ip.ip, framed_pool: null }), { status: 409 });
  assert.throws(() => service.updateSubscriber(admin, sub.id, { framed_ip: '198.51.100.41', framed_pool: null }), { status: 409 });
  pay(rental); assert.equal(service.listStaticIps(admin)[0].valid_until, firstExpiry);
  const renewal = service.renewStaticIp(admin, ip.id).invoice; assert.equal(renewal.amount_cents, 1800); assert.equal(renewal.resource_snapshot.months, 3);
  pay(renewal); assert.equal(service.listStaticIps(admin)[0].valid_until, '2027-05-09T12:00:00.000Z');
  assert.equal(service.listSubscribers(admin).find(row => row.id === sub.id).valid_until, serviceExpiry);
});

test('expired static leases retain ownership, stop advertising the address and auto-renew only by a pending manual invoice', t => {
  const { service, admin, clock, subscriber, payService, invoices, pay, authorize } = fixture(t), sub = subscriber(); payService(sub);
  service.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run('2027-12-31T00:00:00.000Z', sub.id);
  const tariff = service.createStaticPrice(admin, { months: 1, price_cents: 700, currency: 'USD' }), ip = service.createStaticIp(admin, { ip: '198.51.100.50' });
  service.assignStaticIp(admin, ip.id, { subscriber_id: sub.id, price_id: tariff.id, auto_renew: true }); pay(invoices(sub).find(invoice => invoice.kind === 'static_ip'));
  const oldExpiry = service.listStaticIps(admin)[0].valid_until;
  clock.now = Date.parse(oldExpiry) + 1;
  service.reconcile(); service.reconcile();
  const reserved = service.listStaticIps(admin)[0]; assert.equal(reserved.status, 'reserved'); assert.equal(reserved.subscriber_id, sub.id); assert.equal(reserved.valid_until, oldExpiry); assert.ok(reserved.pending_invoice_id);
  assert.equal(invoices(sub).filter(invoice => invoice.kind === 'static_ip' && invoice.status === 'pending').length, 1);
  assert.equal(authorize(sub)['reply:Framed-IP-Address'], undefined);
  assert.equal(service.db.prepare('SELECT COUNT(*) n FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.kind=\'static_ip\'').get().n, 1);
  assert.throws(() => service.assignStaticIp(admin, ip.id, { subscriber_id: subscriber().id, price_id: tariff.id }), { status: 409 });
});

test('rental authorization bounds Session-Timeout by independent lease expiry even when service lasts much longer', t => {
  const { service, admin, clock, subscriber, payService, invoices, pay, authorize } = fixture(t), sub = subscriber(); payService(sub);
  const tariff = service.createStaticPrice(admin, { months: 1, price_cents: 700, currency: 'USD' }), ip = service.createStaticIp(admin, { ip: '198.51.100.51' });
  service.assignStaticIp(admin, ip.id, { subscriber_id: sub.id, price_id: tariff.id }); pay(invoices(sub).find(invoice => invoice.kind === 'static_ip'));
  service.db.prepare('UPDATE static_ip_leases SET valid_until=? WHERE static_ip_id=? AND released_at IS NULL').run(new Date(clock.now + 60000).toISOString(), ip.id);
  const reply = authorize(sub); assert.deepEqual(reply['reply:Framed-IP-Address'].value, [ip.ip]); assert.equal(reply['reply:Session-Timeout'].value[0], 60);
  clock.now += 59500; assert.throws(() => authorize(sub), { status: 403 }, 'Do not authorize a one-second session beyond a subsecond rental remainder');
  clock.now += 501; const after = authorize(sub); assert.equal(after['reply:Framed-IP-Address'], undefined); assert.ok(after['reply:Session-Timeout'].value[0] > 60);
});

test('releasing and reassigning a static address cannot hijack old pending or previously paid invoices', t => {
  const { service, admin, subscriber, payService, invoices, pay } = fixture(t), first = subscriber(), second = subscriber(); payService(first); payService(second);
  const tariff = service.createStaticPrice(admin, { months: 1, price_cents: 500, currency: 'USD' }), ip = service.createStaticIp(admin, { ip: '198.51.100.60' });
  service.assignStaticIp(admin, ip.id, { subscriber_id: first.id, price_id: tariff.id });
  const cancelled = invoices(first).find(invoice => invoice.kind === 'static_ip');
  service.releaseStaticIp(admin, ip.id);
  assert.equal(invoices(first).find(invoice => invoice.id === cancelled.id).status, 'cancelled');
  service.assignStaticIp(admin, ip.id, { subscriber_id: second.id, price_id: tariff.id });
  assert.throws(() => pay(cancelled), { status: 409 });
  const paid = invoices(second).find(invoice => invoice.kind === 'static_ip'); pay(paid);
  service.releaseStaticIp(admin, ip.id);
  service.assignStaticIp(admin, ip.id, { subscriber_id: first.id, price_id: tariff.id });
  pay(paid); // Exact retry of a paid old lease is a no-op, not reactivation.
  const current = service.listStaticIps(admin)[0]; assert.equal(current.subscriber_id, first.id); assert.equal(current.valid_until, null); assert.equal(current.status, 'reserved');
  assert.notEqual(current.lease_id, paid.resource_id);
});

test('static inventory subnet insertion is atomic, excludes reserved host octets and soft deletion retains history', t => {
  const { service, admin, subscriber } = fixture(t);
  service.createStaticIp(admin, { ip: '198.51.100.3' });
  assert.throws(() => service.createStaticSubnet(admin, { cidr: '198.51.100.0/29' }), { status: 409 });
  assert.equal(service.listStaticIps(admin).length, 1, 'No prefix hosts survive an atomic duplicate failure');
  const range = service.createStaticSubnet(admin, { cidr: '203.0.113.0/29' });
  assert.deepEqual(range.items.map(row => row.ip), ['203.0.113.2','203.0.113.3','203.0.113.4','203.0.113.5','203.0.113.6']);
  assert.throws(() => service.createStaticSubnet(admin, { cidr: '10.0.0.0/20' }), { status: 400 });
  assert.throws(() => subscriber({ framed_ip: '198.51.100.3' }), { status: 409 });
  service.deleteStaticIp(admin, range.items[0].id);
  assert.ok(service.db.prepare('SELECT deleted_at FROM static_ips WHERE id=?').get(range.items[0].id).deleted_at);
  assert.equal(service.db.prepare('SELECT COUNT(*) n FROM static_ips').get().n, 6);
  assert.equal(service.deleteStaticSubnet(admin, { cidr: '203.0.113.0/29' }).deleted, 4);
});

test('static rental, invoice and distribution views remain within reseller ownership', t => {
  const { service, admin, reseller, subscriber, payService, invoices, pay } = fixture(t), first = reseller(), second = reseller();
  const mine = subscriber({}, first.actor), theirs = subscriber({}, second.actor); payService(mine); payService(theirs);
  const tariff = service.createStaticPrice(admin, { months: 1, price_cents: 700, currency: 'USD' });
  const one = service.createStaticIp(admin, { ip: '198.51.100.70' }), two = service.createStaticIp(admin, { ip: '198.51.100.71' });
  service.assignStaticIp(admin, one.id, { subscriber_id: mine.id, price_id: tariff.id }); service.assignStaticIp(admin, two.id, { subscriber_id: theirs.id, price_id: tariff.id });
  assert.deepEqual(service.listStaticIps(first.actor).map(row => row.id), [one.id]);
  assert.throws(() => service.renewStaticIp(first.actor, two.id), { status: 404 });
  assert.throws(() => service.releaseStaticIp(first.actor, two.id), { status: 404 });
  assert.throws(() => pay(invoices(theirs).find(invoice => invoice.kind === 'static_ip'), first.actor), { status: 404 });
  assert.throws(() => service.createStaticPrice(first.actor, { months: 1, price_cents: 0, currency: 'USD' }), { status: 403 });
  const distribution = service.serviceDistribution(first.actor); assert.equal(distribution.totals.subscribers, 1); assert.equal(distribution.plans[0].resellers[0].reseller_id, first.id);
});

test('a reseller cannot claim ownerless reserved inventory even when its identifier is known', t => {
  const { service, admin, reseller, subscriber } = fixture(t), owner = reseller(), sub = subscriber({}, owner.actor);
  const tariff = service.createStaticPrice(admin, { months: 1, price_cents: 700, currency: 'USD' }), item = service.createStaticIp(admin, { ip: '198.51.100.72', status: 'reserved' });
  const invoicesBefore = service.listInvoices(admin).length;
  assert.throws(() => service.assignStaticIp(owner.actor, item.id, { subscriber_id: sub.id, price_id: tariff.id }), { status: 403 });
  assert.equal(service.listInvoices(admin).length, invoicesBefore); assert.equal(service.listStaticIps(admin).find(row => row.id === item.id).subscriber_id, null); assert.equal(service.listStaticIps(admin).find(row => row.id === item.id).status, 'reserved');
  assert.equal(service.assignStaticIp(admin, item.id, { subscriber_id: sub.id, price_id: tariff.id }).subscriber_id, sub.id);
});

test('core flow classification, refill invoice payments and time quotas use the integrated policy module without extending service', t => {
  const { service, admin, clock, plan, subscriber, payService, pay, authorize } = fixture(t), sub = subscriber(); payService(sub);
  const originalExpiry = service.listSubscribers(admin)[0].valid_until;
  const counter = service.createCounter(admin, { name: 'Half-free cache', subnets: ['203.0.113.0/24'], action: 'bypass', free_percent: 50, plan_ids: [plan.id] });
  const queue = service.createTrafficQueue(admin, { name: 'Cache traffic', subnets: ['203.0.113.0/24'] });
  const extras = service.getPlanExtras(admin, plan.id); extras.settings.refills = [{ name: 'Daily extra', enabled: true, quota_mb: 0.001, price_cents: 300, currency: 'USD' }];
  const saved = service.updatePlanExtras(admin, plan.id, { revision: extras.revision, settings: extras.settings });
  service.accounting({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username, 'Acct-Session-Id': 'policy-integrated', 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.30.2', 'Event-Timestamp': Math.floor(clock.now / 1000) - 120 });
  service.ingestFlow({ exporter_ip: '192.0.2.30', batch_id: 'integrated-policy-flow', records: [{ src: '100.64.30.2', dst: '203.0.113.2', bytes: 2048, started_at: new Date(clock.now - 90000).toISOString(), ended_at: new Date(clock.now - 80000).toISOString() }] });
  const before = service.listSubscribers(admin)[0]; assert.equal(before.used_bytes, 1024); assert.equal(before.bypass_bytes, 1024); assert.equal(before.fup, true);
  assert.equal(service.listCounterUsage(admin, { counter_id: counter.id })[0].upload_bytes, 2048);
  assert.equal(service.listTrafficQueueUsage(admin, { queue_id: queue.id })[0].upload_bytes, 2048);
  const invoice = service.createRefillInvoice(admin, { subscriber_id: sub.id, refill_id: saved.settings.refills[0].id });
  assert.equal(invoice.kind, 'refill'); assert.equal(invoice.resource_snapshot.quota_bytes, 1000);
  pay(invoice); pay(invoice);
  const after = service.listSubscribers(admin)[0]; assert.equal(after.used_bytes, 1024); assert.equal(after.refill_credit_bytes, 1000); assert.equal(after.fup, false); assert.equal(after.valid_until, originalExpiry);
  assert.equal(service.db.prepare('SELECT COUNT(*) n FROM policy_refill_credits WHERE invoice_id=?').get(invoice.id).n, 1);
  assert.equal(authorize(sub)['reply:Filter-Id'].value[0], '30000/10000');
  const next = service.getPlanExtras(admin, plan.id); next.settings.time_quota = { mode: 'static', daily_minutes: 1 }; service.updatePlanExtras(admin, plan.id, next);
  service.accounting({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username, 'Acct-Session-Id': 'policy-integrated', 'Acct-Status-Type': 'Interim-Update', 'Framed-IP-Address': '100.64.30.2', 'Acct-Session-Time': 60, 'Event-Timestamp': Math.floor(clock.now / 1000) - 60 });
  assert.throws(() => authorize(sub), { status: 403 });
  assert.ok(service.pendingActions().some(action => action.disconnect));
});

test('network-only policy transitions disconnect once and do not claim shaping CoA applied an address list', t => {
  const { service, admin, clock, subscriber, payService } = fixture(t);
  service.db.prepare('UPDATE nas SET rate_profile=? WHERE ip=?').run('dashboard-split', '192.0.2.30');
  const grouped = service.createManagedService(admin, { name: 'Network transition service', price_cents: 2000, currency: 'USD' });
  const sub = subscriber({ plan_id: grouped.id }); payService(sub);
  service.accounting({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username, 'Acct-Session-Id': 'network-transition', 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.30.3', 'Event-Timestamp': Math.floor(clock.now / 1000) - 120 });
  const initial = service.pendingActions()[0]; service.completeAction(initial.id, true, 'ACK');
  const counter = service.createCounter(admin, { name: 'Network transition counter', subnets: ['203.0.113.0/24'], action: 'statistics', free_percent: 0 });
  const extras = service.getPlanExtras(admin, grouped.id); extras.settings.daily_counters = [{ counter_id: counter.id, threshold_mb: 0.001, address_list: 'Above cache allowance', override_address_list: true }];
  service.updatePlanExtras(admin, grouped.id, extras);
  // An extras edit conservatively requests reconnect; acknowledge and replace
  // the accounting session to test the later usage-triggered transition itself.
  const editDisconnect = service.pendingActions().find(action => action.disconnect); assert.ok(editDisconnect); service.completeAction(editDisconnect.id, true, 'ACK');
  service.accounting({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username, 'Acct-Session-Id': 'network-transition', 'Acct-Status-Type': 'Stop', 'Framed-IP-Address': '100.64.30.3', 'Acct-Session-Time': 1, 'Event-Timestamp': Math.floor(clock.now / 1000) - 110 });
  service.accounting({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username, 'Acct-Session-Id': 'network-transition-new', 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.30.3', 'Event-Timestamp': Math.floor(clock.now / 1000) - 100 });
  const renewed = service.pendingActions()[0]; service.completeAction(renewed.id, true, 'ACK');
  service.ingestFlow({ exporter_ip: '192.0.2.30', batch_id: 'network-transition-batch', records: [{ src: '100.64.30.3', dst: '203.0.113.2', bytes: 1000, started_at: new Date(clock.now - 90000).toISOString(), ended_at: new Date(clock.now - 80000).toISOString() }] });
  const action = service.pendingActions()[0]; assert.equal(action.disconnect, true);
  service.completeAction(action.id, true, 'Disconnect ACK'); assert.equal(service.pendingActions().length, 0);
  const accepted = service.authorize({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username }); assert.deepEqual(accepted['reply:Mikrotik-Address-List'].value, ['Above cache allowance']);
});

test('monthly FUP is reported as monthly rather than a fictional daily level and overview matches the effective wire policy', t => {
  const { service, admin, clock, subscriber, payService } = fixture(t);
  service.db.prepare('UPDATE nas SET rate_profile=? WHERE ip=?').run('dashboard-split', '192.0.2.30');
  const grouped = service.createManagedService(admin, { name: 'Monthly reporting service', price_cents: 2000, currency: 'USD' });
  const extras = service.getPlanExtras(admin, grouped.id); extras.settings.monthly_fup = { enabled: true, threshold_gb: 0.000001, profile: { download_kbps: 500 } }; service.updatePlanExtras(admin, grouped.id, extras);
  const sub = subscriber({ plan_id: grouped.id }); payService(sub);
  service.accounting({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username, 'Acct-Session-Id': 'monthly-report', 'Acct-Status-Type': 'Start', 'Framed-IP-Address': '100.64.30.4', 'Event-Timestamp': Math.floor(clock.now / 1000) - 120 });
  service.ingestFlow({ exporter_ip: '192.0.2.30', batch_id: 'monthly-report-flow', records: [{ src: '100.64.30.4', dst: '203.0.113.2', bytes: 1000, started_at: new Date(clock.now - 90000).toISOString(), ended_at: new Date(clock.now - 80000).toISOString() }] });
  const row = service.listSubscribers(admin).find(item => item.id === sub.id); assert.equal(row.monthly_fup, true); assert.equal(row.fup, true); assert.equal(row.fup_level, 0);
  assert.equal(service.overview(admin).metrics.fup, 1);
  assert.deepEqual(service.authorize({ 'NAS-IP-Address': '192.0.2.30', 'User-Name': sub.username })['reply:Mikrotik-Rate-Limit'].value, ['0k/500k']);
  clock.now = Date.parse('2027-01-01T00:00:00Z');
  const reset = service.listSubscribers(admin).find(item => item.id === sub.id); assert.equal(reset.monthly_fup, false); assert.equal(reset.fup, false); assert.equal(service.overview(admin).metrics.fup, 0);
});
