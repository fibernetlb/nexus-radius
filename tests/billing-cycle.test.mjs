import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createService } from '../src/service.mjs';
import { snapshotBillingTerms, serviceInvoiceAmount, extendServiceTerm } from '../src/billing-term.mjs';

const zone = 'Asia/Beirut';
const calendar = { enabled: true, day: 5, expiry_time: '12:00', prorate: true };
const imported = { source_host: 'source.test', source_id: 1,
  service_settings: { billing: { unit: 'month', count: 1, anchor_day: 5, timezone: zone } } };
const snapshot = (base, options = {}, count = 1) => snapshotBillingTerms({
  ...imported, service_settings: { billing: { ...imported.service_settings.billing, count } }
}, zone, { ...calendar, ...options }, Date.parse(base));
const secret = () => randomBytes(20).toString('hex') + 'Aa!';

function fixture(t) {
  let now = Date.parse('2026-12-17T15:30:00Z');
  t.mock.method(Date, 'now', () => now);
  const password = secret();
  const s = createService({ adminEmail: 'calendar-test', adminPassword: password, timezone: zone,
    encryptionKey: randomBytes(32).toString('hex') });
  t.after(() => s.close());
  const admin = s.login('calendar-test', password).actor;
  const data = JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json', import.meta.url)));
  // Set the example tariff explicitly. Packaged installations ship a
  // sanitized catalogue with different prices and an unrelated anchor day.
  for (const [i,row] of data.services.entries()) {
    Object.assign(row.records[0].info,{'default-price':[13,16,20,25,35,45,55][i],'monthly-start':5});
  }
  const plans = s.importCatalogue(admin, data).plans;
  const plan = plans.find(p => p.price_cents === 1300);
  const configure = values => {
    const path = '/settings/preferences/billing-cycle';
    const { revision } = ref(admin, 'GET', path);
    return ref(admin, 'PATCH', path, { revision, values });
  };
  const sub = (options = {}) => ({ name: 'Cycle fixture', username: 'cycle-' + randomUUID(), password: secret(), plan_id: plan.id, ...options });
  const invoices = user => s.listInvoices(admin, now, user.id);
  const userState = user => s.listSubscribers(admin, now, user.id)[0];
  const issue = user => s.createInvoice(admin, { subscriber_id: user.id });
  const pay = invoice => s.recordPayment(admin, invoice.id, { reference: 'pay-' + invoice.id, amount_cents: invoice.amount_cents });
  const ref = (actor, method, path, body = {}) => s.referenceRequest({ actor, method, path, body, query: {} }).data;
  function partner() {
    const password = secret();
    const result = s.createReseller(admin, { name: 'Test reseller', email: 'reseller@example.test', password });
    const actor = s.login(result.email, password).actor;
    const wallet = { owner_kind: 'reseller', owner_id: actor.reseller_id, currency: 'USD' };
    ref(admin, 'POST', '/money/wallet', { ...wallet, direction: 'add', amount_cents: 10000, confirm_amount_cents: 10000, request_id: randomUUID() });
    const balance = () => s.referenceRequest({ actor: admin, method: 'GET', path: '/money/wallet', query: wallet, body: {} }).data.balance_cents;
    return { actor, balance };
  }
  return { s, admin, plans, plan, configure, sub, invoices, userState, issue, pay, ref, partner, at: iso => { now = Date.parse(iso); } };
}

test('proration uses local calendar dates and rounds effective cents once', () => {
  const terms = snapshot('2026-12-17T15:30:00Z');
  assert.equal(terms.activation_mode, 'monthly_cycle');
  assert.equal(terms.period_end, '2027-01-05T10:00:00.000Z');
  assert.equal(terms.period_days, 19);
  assert.equal(terms.cycle_days, 31);
  assert.equal(serviceInvoiceAmount(1300, terms), 797);
  assert.equal(serviceInvoiceAmount(3100, terms), 1900);
  assert.equal(serviceInvoiceAmount(1300, snapshot('2026-12-17T15:30:00Z', { prorate: false })), 1300);
  assert.equal(snapshot('2026-12-17T22:15:00Z').period_days, 18);
  const noon = snapshot('2027-01-05T10:00:00Z');
  assert.equal(noon.period_end, '2027-02-05T10:00:00.000Z');
  assert.equal(noon.period_days, noon.cycle_days);
  assert.equal(snapshot('2027-01-05T09:59:59Z').period_days, 1);
  for (const bad of [{ day: 0 }, { day: 32 }, { expiry_time: '24:00' }, { prorate: 'false' }]) {
    assert.throws(() => snapshot('2026-12-17T15:30:00Z', bad), { status: 400 });
  }
});

test('Beirut noon follows DST while month-end, leap-year and multiple-month renewals remain anchored', () => {
  for (const [from, end, total] of [
    ['2027-03-05T10:00:00Z', '2027-04-05T09:00:00.000Z', 31],
    ['2027-10-05T09:00:00Z', '2027-11-05T10:00:00.000Z', 31],
    ['2028-02-05T10:00:00Z', '2028-03-05T10:00:00.000Z', 29]
  ]) {
    const terms = snapshot(from);
    assert.equal(extendServiceTerm(from, terms), end);
    assert.equal(terms.period_days, total);
    assert.equal(terms.cycle_days, total);
    assert.equal(serviceInvoiceAmount(1300, terms), 1300);
  }
  const february = snapshot('2028-01-31T10:00:00Z', { day: 31 });
  assert.equal(february.period_end, '2028-02-29T10:00:00.000Z');
  assert.equal(snapshot(february.period_end, { day: 31 }).period_end, '2028-03-31T09:00:00.000Z');
  const multi = snapshot('2026-12-05T10:00:00Z', {}, 3);
  assert.equal(multi.period_end, '2027-03-05T10:00:00.000Z');
  assert.equal(multi.cycle_days, multi.period_days);
});

test('opt-in protects legacy invoices and leaves independent local and day plans untouched', t => {
  const f = fixture(t);
  const legacy = f.s.createSubscriber(f.admin, f.sub());
  const [invoice] = f.invoices(legacy);
  assert.equal(invoice.billing_terms.activation_mode, 'full_calendar_period');
  assert.equal(invoice.amount_cents, 1300);
  f.configure(calendar);
  assert.deepEqual(f.issue(legacy).billing_terms, invoice.billing_terms);
  f.pay(invoice);
  assert.equal(f.userState(legacy).valid_until, '2027-01-17T15:30:00.000Z');
  const bridge = f.issue(legacy);
  assert.equal(bridge.billing_terms.period_end, '2027-02-05T10:00:00.000Z');
  assert.equal(bridge.amount_cents, 797);
  const local = f.s.createManagedService(f.admin, { name: 'Local monthly plan', price_cents: 1300, currency: 'USD' });
  const customer = f.s.createSubscriber(f.admin, f.sub({ plan_id: local.id }));
  assert.equal(f.issue(customer).billing_terms.activation_mode, 'full_calendar_period');
  const days = snapshotBillingTerms({ ...imported, service_settings: { billing: { unit: 'day', count: 30 } } }, zone, calendar);
  assert.equal(days.period_end, undefined);
  assert.equal(serviceInvoiceAmount(1300, days), 1300);
  for (const plan of f.plans) {
    const user = f.s.createSubscriber(f.admin, f.sub({ plan_id: plan.id }));
    const issued = f.issue(user);
    assert.equal(issued.billing_terms.period_end, '2027-01-05T10:00:00.000Z');
    assert.equal(issued.amount_cents, Math.round(plan.price_cents * 19 / 31));
  }
});

test('manual payment preserves the pending snapshot, replay, full renewals and reactivation after lapse', t => {
  const f = fixture(t);
  f.configure(calendar);
  const user = f.s.createSubscriber(f.admin, f.sub());
  const [original] = f.invoices(user);
  f.configure({ enabled: false });
  f.at('2026-12-18T08:00:00Z');
  assert.equal(f.issue(user).id, original.id);
  f.pay(original);
  f.pay(original);
  assert.equal(f.userState(user).valid_until, '2027-01-05T10:00:00.000Z');
  f.configure(calendar);
  const renewal = f.issue(user);
  assert.equal(renewal.amount_cents, 1300);
  f.pay(renewal);
  assert.equal(f.userState(user).valid_until, '2027-02-05T10:00:00.000Z');
  f.at('2027-02-19T16:00:00Z');
  const restart = f.issue(user);
  assert.equal(restart.amount_cents, 650);
  f.pay(restart);
  assert.equal(f.userState(user).valid_until, '2027-03-05T10:00:00.000Z');
  assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM payments').get().n, 3);
});

test('expired pending cycles reject payment and are replaced transactionally on renewal', t => {
  const f = fixture(t);
  f.configure(calendar);
  const user = f.s.createSubscriber(f.admin, f.sub());
  const [expired] = f.invoices(user);
  f.at('2027-01-05T10:00:00Z');
  assert.throws(() => f.pay(expired), { status: 409 });
  assert.equal(f.userState(user).valid_until, null);
  assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM payments').get().n, 0);
  const quote = f.ref(f.admin, 'GET', '/users/' + user.id + '/renewal-quote');
  assert.equal(quote.amount_cents, 1300);
  assert.equal(f.invoices(user)[0].status, 'pending');
  const next = f.issue(user);
  assert.notEqual(next.id, expired.id);
  assert.deepEqual(next.billing_terms, quote.billing_terms);
  assert.equal(f.invoices(user).find(item => item.id === expired.id).status, 'cancelled');
  f.pay(next);
  assert.equal(f.userState(user).valid_until, '2027-02-05T10:00:00.000Z');
});

test('wallet quotes bind the exact billing period and prices, including midnight changes and retry safety', t => {
  const f = fixture(t);
  f.configure(calendar);
  const { actor, balance } = f.partner();
  const quote = () => f.ref(actor, 'POST', '/user-purchase-quote', { plan_id: f.plan.id });
  const purchase = body => f.ref(actor, 'POST', '/users', body);
  f.at('2026-12-16T21:59:59Z');
  const previous = quote();
  f.at('2026-12-16T22:00:01Z');
  assert.throws(() => purchase({ ...f.sub(), request_id: randomUUID(), quote_token: previous.quote_token }), { status: 409 });
  assert.equal(balance(), 10000);
  const preview = quote();
  assert.equal(preview.activation_mode, 'monthly_cycle');
  assert.equal(preview.amount_cents, 797);
  assert.equal(preview.wallet_after_cents, 9203);
  const body = { ...f.sub(), request_id: randomUUID(), quote_token: preview.quote_token };
  f.at('2026-12-16T22:00:05Z');
  const created = purchase(body);
  assert.deepEqual(created.purchase.invoice.billing_terms, preview.billing_terms);
  assert.equal(created.user.valid_until, preview.billing_terms.period_end);
  assert.deepEqual(purchase(body), created);
  assert.equal(balance(), 9203);
  const path = '/users/' + created.user.id;
  const renew = f.ref(actor, 'GET', path + '/renewal-quote');
  const renewal = { request_id: randomUUID(), quote_token: renew.quote_token, expected_valid_until: renew.expected_valid_until };
  assert.equal(renew.amount_cents, 1300);
  const renewed = f.ref(actor, 'POST', path + '/renew', renewal);
  assert.deepEqual(f.ref(actor, 'POST', path + '/renew', renewal), renewed);
  assert.equal(balance(), 7903);
  assert.equal(f.userState(created.user).valid_until, '2027-02-05T10:00:00.000Z');
});

test('service price overrides are prorated once for the quote, charge, manual invoice and full renewal', t => {
  const f = fixture(t);
  f.configure(calendar);
  const { actor, balance } = f.partner();
  for (const reseller_id of [null, actor.reseller_id]) {
    const pricing = { plan_id: f.plan.id, reseller_id, own_price: true, own_price_cents: 3100 };
    const preview = f.ref(f.admin, 'POST', '/user-purchase-quote', pricing);
    assert.equal(preview.amount_cents, 1900);
    const result = f.ref(f.admin, 'POST', '/users', { ...f.sub(pricing), request_id: randomUUID(), quote_token: preview.quote_token });
    assert.equal(result.purchase.invoice.amount_cents, 1900);
    if (!reseller_id) f.pay(result.purchase.invoice);
    assert.equal(f.userState(result.user).valid_until, '2027-01-05T10:00:00.000Z');
    const next = f.ref(f.admin, 'GET', '/users/' + result.user.id + '/renewal-quote');
    assert.equal(next.amount_cents, 3100);
  }
  assert.equal(balance(), 8100);
});

test('a wallet can renew a lapsed unpaid manual invoice only for the newly reviewed period', t => {
  const f = fixture(t);
  f.configure(calendar);
  const { actor, balance } = f.partner();
  const user = f.s.createSubscriber(actor, f.sub());
  const [old] = f.invoices(user);
  const path = '/users/' + user.id;
  f.at('2027-01-05T09:59:59Z');
  const stale = f.ref(actor, 'GET', path + '/renewal-quote');
  assert.equal(stale.amount_cents, 797);
  f.at('2027-01-05T10:00:01Z');
  const renew = q => f.ref(actor, 'POST', path + '/renew', { request_id: randomUUID(), quote_token: q.quote_token, expected_valid_until: q.expected_valid_until });
  assert.throws(() => renew(stale), { status: 409 });
  assert.equal(balance(), 10000);
  assert.equal(f.invoices(user)[0].status, 'pending');
  const preview = f.ref(actor, 'GET', path + '/renewal-quote');
  assert.equal(preview.amount_cents, 1300);
  const renewed = renew(preview);
  assert.equal(renewed.status, 'paid');
  assert.equal(balance(), 8700);
  assert.equal(f.invoices(user).find(item => item.id === old.id).status, 'cancelled');
  assert.equal(f.userState(user).valid_until, '2027-02-05T10:00:00.000Z');
});

test('customer discount applies after proration and never changes the reseller debit', t => {
  const f = fixture(t);
  f.configure({ ...calendar, separate_customer_price: true, retail_invoices: true });
  const { actor, balance } = f.partner();
  const options = { plan_id: f.plan.id, reseller_id: actor.reseller_id, own_price: true,
    own_price_cents: 3100, discount_percent: 10, invoice_due_days: 2 };
  const preview = f.ref(f.admin, 'POST', '/user-purchase-quote', options);
  assert.equal(preview.amount_cents, 797);
  assert.equal(preview.customer_invoice.base_cents, 1900);
  assert.equal(preview.customer_invoice.discount_cents, 190);
  assert.equal(preview.customer_invoice.total_cents, 1710);
  const body = { ...f.sub(options), request_id: randomUUID(), quote_token: preview.quote_token };
  const result = f.ref(f.admin, 'POST', '/users', body);
  assert.deepEqual(f.ref(f.admin, 'POST', '/users', body), result);
  assert.equal(balance(), 9203);
  assert.equal(result.user.valid_until, '2027-01-05T10:00:00.000Z');
  const path = '/users/' + result.user.id;
  const invoices = f.ref(f.admin, 'GET', path + '/retail-invoices').items;
  assert.equal(invoices.length, 1);
  assert.equal(invoices[0].total_cents, 1710);
  assert.equal(invoices[0].remaining_cents, 1710);
  const next = f.ref(f.admin, 'GET', path + '/renewal-quote');
  assert.equal(next.amount_cents, 1300);
  assert.equal(next.customer_invoice.total_cents, 2790);
});
