import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

function fixture(t) {
  const adminPassword = randomUUID();
  const s = createService({ encryptionKey: 'c1'.repeat(32), adminEmail: 'payment-test', adminPassword, timezone: 'UTC' });
  t.after(() => s.close());
  const actor = s.login('payment-test', adminPassword).actor;
  const plan = name => s.createPlan(actor, {
    name, price_cents: 1300, currency: 'USD', cycle_days: 30, daily_quota_bytes: 1000,
    down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000
  });
  const original = plan('Original service');
  const sub = s.createSubscriber(actor, {name: 'Test user', username: 'payment-test-user', password: randomUUID(), plan_id: original.id});
  const invoice = s.listInvoices(actor)[0];
  const payment = {amount_cents: invoice.amount_cents, reference: randomUUID()};
  const ref = (method, path, body = {}, query = {}) => s.referenceRequest({actor, method, path, body, query}).data;
  const state = () => ({
    invoice: s.listInvoices(actor)[0].status,
    expiry: s.db.prepare('SELECT valid_until FROM subscribers WHERE id=?').get(sub.id).valid_until,
    payments: s.db.prepare('SELECT COUNT(*) n FROM payments').get().n,
    audit: s.db.prepare("SELECT COUNT(*) n FROM audit WHERE action='Payment recorded'").get().n
  });
  return {s, actor, original, sub, plan, invoice, payment, ref, state};
}

test('manual payment, expiry, audit and targeted reconciliation commit once or roll back together', t => {
  const {s, actor, sub, invoice, payment, state} = fixture(t);
  const initial = state(), calls = [], reconcile = s.reconcile;
  let fail = true;
  s.reconcile = targets => {
    assert.equal(s.db.isTransaction, true);
    assert.deepEqual(targets, [sub.id]);
    calls.push(targets);
    reconcile(targets);
    if (fail) throw Error('Simulated policy failure');
  };
  const pay = () => s.recordPayment(actor, invoice.id, payment);
  assert.throws(pay, /Simulated policy failure/);
  assert.deepEqual(state(), initial);
  fail = false;
  const receipt = pay(), paid = state();
  assert.equal(paid.invoice, 'paid');
  assert.ok(Date.parse(paid.expiry) > Date.now());
  assert.equal(paid.payments, 1);
  assert.equal(paid.audit, 1);
  fail = true;
  assert.deepEqual(pay(), receipt);
  assert.throws(() => s.recordPayment(actor, invoice.id, {...payment, reference: randomUUID()}), {status: 409});
  assert.equal(calls.length, 2);
  assert.deepEqual(state(), paid);
});

test('a wallet payment can retry a failed policy update without duplicating the debit or the service term', t => {
  const {s, sub, invoice, ref, state} = fixture(t);
  const owner = {owner_kind: 'subscriber', owner_id: sub.id};
  ref('POST', '/money/wallet', {...owner, direction: 'add', amount_cents: 3000, confirm_amount_cents: 3000, request_id: randomUUID()});
  const balance = () => ref('GET', '/money/wallet', {}, owner).balance_cents;
  const request = {...owner, invoice_id: invoice.id, request_id: randomUUID()};
  const pay = () => ref('POST', '/money/wallet/pay-invoice', request);
  const initial = state(), reconcile = s.reconcile;
  s.reconcile = () => { throw Error('Simulated policy failure'); };
  assert.throws(pay, /Simulated policy failure/);
  assert.deepEqual(state(), initial);
  assert.equal(balance(), 3000);
  s.reconcile = reconcile;
  const receipt = pay(), paid = state();
  assert.equal(receipt.invoice.status, 'paid');
  assert.deepEqual(pay(), receipt);
  assert.equal(balance(), 3000 - invoice.amount_cents);
  assert.deepEqual(state(), paid);
  assert.equal(paid.payments, 1);
});

test('payment history uses the original invoice service ID and name after a rename and plan change', t => {
  const {s, actor, original, sub, invoice, payment, plan, ref} = fixture(t);
  s.recordPayment(actor, invoice.id, payment);
  const replacement = plan('New service');
  s.updatePlan(actor, original.id, {name: 'Renamed service'});
  s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), sub.id);
  s.updateSubscriber(actor, sub.id, {plan_id: replacement.id});
  const next = s.createInvoice(actor, {subscriber_id: sub.id});
  s.recordPayment(actor, next.id, {amount_cents: next.amount_cents, reference: randomUUID()});
  const history = service_id => ref('GET', '/reports/payments', {}, {service_id}).items
    .map(({invoice_id, plan_id, plan_name}) => ({invoice_id, plan_id, plan_name}));
  assert.deepEqual(history(original.id), [{invoice_id: invoice.id, plan_id: original.id, plan_name: original.name}]);
  assert.deepEqual(history(replacement.id), [{invoice_id: next.id, plan_id: replacement.id, plan_name: replacement.name}]);
});
