import test from 'node:test';
import assert from 'node:assert/strict';
import { mountServicesWorkspace, resetServicesWorkspace } from '../public/services-workspace.js';

// Exercise the actual workspace and shared cell controls with an in-memory DOM.
class Element {
  constructor(tag) {
    this.tag = tag; this.children = []; this.value = ''; this.events = {}; this.className = '';
    this.classList = {
      contains: name => this.className.split(/\s+/).includes(name),
      toggle: (name, on) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        if (on) set.add(name); else set.delete(name);
        this.className = [...set].join(' ');
      },
      add: name => this.classList.toggle(name, true),
      remove: name => this.classList.toggle(name, false)
    };
  }
  append(...children) { for (const child of children) { if (child instanceof Element) child.parent = this; this.children.push(child); } }
  prepend(...children) { this.replaceChildren(...children, ...this.children); }
  get isConnected() { return this.tag === 'main' || !!this.parent?.isConnected; }
  replaceChildren(...children) { this.children.forEach(c => { if (c instanceof Element) c.parent = null; }); this.children = []; this.append(...children); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  after(child) { child.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child); }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
  getAttribute(name) { return this[name]; }
  addEventListener(name, fn) { (this.events[name] ||= []).push(fn); }
  emit(name) {
    const event = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} };
    for (const fn of this.events[name] || []) fn(event);
    return this['on' + name]?.(event);
  }
  click() {
    if (this.type === 'checkbox') { this.checked = !this.checked; this.emit('change'); }
    return this.emit('click');
  }
  focus() {}
  blur() { this.emit('blur'); }
  get textContent() { return this.children.map(child => child?.textContent ?? child).join(''); }
  set textContent(value) { this.replaceChildren(value); }
  get selectedOptions() { return this.children.filter(child => child.selected); }
  querySelectorAll(selector) {
    const matches = node => selector.startsWith('.') ? node.classList.contains(selector.slice(1)) :
      selector === '[role="tab"]' ? node.role === 'tab' : node.tag === selector;
    return this.children.filter(c => c instanceof Element).flatMap(c => [...(matches(c) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  button(label) { return this.querySelectorAll('button').find(node => node.textContent === label); }
  findCells(label) { return this.querySelectorAll('.ae-cell').filter(node => node['aria-label']?.startsWith(label + ' · ')); }
  change(label, value, index = 0) {
    const cell = this.findCells(label)[index];
    assert.ok(cell, 'Missing cell for ' + label);
    cell.click();
    const input = cell.children[0];
    if (input.multiple) { for (const opt of input.children) opt.selected = value.includes(opt.value); }
    else if (input.type !== 'checkbox') input.value = value;
    input.emit('change'); input.blur();
  }
}

const plans = [
  { id: 'a', name: 'Alpha', price_cents: 1400, currency: 'USD', down_kbps: 25000, up_kbps: 0, edit_revision: 3,
    service_settings: { base: { framed_pool: 'blue', download_kbps: 25000, upload_kbps: 0 }, daily_fup: [] } },
  { id: 'b', name: 'Beta', price_cents: 1800, currency: 'USD', down_kbps: 12000, up_kbps: 8000, edit_revision: 1 }
];
async function workspace(t, route, fixtures = {}, actor = { role: 'admin' }, query = '') {
  const main = new Element('main'), writes = [], notices = [], routes = [];
  const win = { confirm: () => false };
  const document = { createElement: tag => new Element(tag), createTextNode: text => text, querySelectorAll: s => main.querySelectorAll(s) };
  for (const [key, value] of Object.entries({ Node: Element, window: win, document })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  resetServicesWorkspace();
  const data = { '/plans': plans, '/service-distribution': {}, ...fixtures };
  const api = async (path, args) => {
    if (args) {
      writes.push({ path, ...args });
      if (path.endsWith('/extras')) return { ...args.body, revision: args.body.revision + 1 };
      return {};
    }
    return structuredClone(data[path] || []);
  };
  await mountServicesWorkspace(main, { actor, route, query, settings: {}, api, help: () => new Element('span'),
    navigate: (...args) => routes.push(args), toast: (...args) => notices.push(args) });
  assert.equal(main.button('Try again'), undefined, main.textContent);
  return { main, writes, notices, routes, win, save: () => main.button('Save all changes').click() };
}

test('catalogue submits one atomic, revisioned batch with only edits across search results', async t => {
  const { main, writes, save, routes } = await workspace(t, 'services');
  assert.equal(main.querySelectorAll('.ae-save').length, 1);
  assert.equal(main.button('Edit'), undefined);
  main.button('Details').click();
  assert.deepEqual(routes, [['service-edit', { id: 'a' }]]);
  assert.equal(main.findCells('Basic upload (Mbps)').length, 1, 'grouped upload stays unlimited');
  main.change('Default price', '12.35');
  main.change('Basic download (Mbps)', '10.005');
  const search = main.querySelector('input');
  search.value = 'Beta'; search.emit('input');
  main.change('Service name', 'Beta Pro');
  assert.deepEqual(writes, []);
  await save();
  assert.deepEqual(writes, [{ path: '/plans/bulk', method: 'POST', body: { updates: [
    { id: 'a', edit_revision: 3, price_cents: 1235, service_settings: { base: { download_kbps: 10005 } } },
    { id: 'b', edit_revision: 1, name: 'Beta Pro' }
  ] } }]);
});

test('network pool reconnect warning protects the complete pending batch', async t => {
  const { main, writes, save, notices, win } = await workspace(t, 'services');
  main.change('Address pool', 'green'); main.change('Service name', 'New');
  await save();
  assert.deepEqual(writes, []); assert.match(notices[0][0], /address pool/);
  win.confirm = () => true;
  await save();
  assert.deepEqual(writes[0].body.updates, [{ id: 'a', edit_revision: 3, name: 'New', service_settings: { base: { framed_pool: 'green' } } }]);
});

for (const actor of [{ role: 'admin', read_only: true }, { role: 'reseller' }]) {
  test(actor.role + ' without write privileges sees only catalogue information and shaping', async t => {
    const { main } = await workspace(t, 'services', {}, actor);
    assert.equal(main.querySelectorAll('.ae-cell').length, 0);
    assert.equal(main.button('Save all changes'), undefined);
    assert.equal(main.button('Add service'), undefined);
    assert.equal(main.button('Table editor'), undefined);
    assert.equal(main.button('Details'), undefined);
    assert.equal(main.querySelectorAll('.svc-speed-toggle').length, 2);
  });
}

test('static inventory allows reserving free addresses and renewing leased ones only', async t => {
  const { main, save, writes } = await workspace(t, 'static-ips', { '/static-ips': [
    { id: 'x', ip: '192.0.2.1', status: 'free' },
    { id: 'y', ip: '192.0.2.2', status: 'active', subscriber_id: 'subscriber', auto_renew: false }
  ] });
  assert.equal(main.findCells('Inventory status').length, 1);
  assert.equal(main.findCells('Create renewal invoices automatically').length, 1);
  main.change('Inventory status', 'reserved'); main.change('Create renewal invoices automatically', true);
  await save();
  assert.deepEqual(writes, [
    { path: '/static-ips/x', method: 'PATCH', body: { status: 'reserved' } },
    { path: '/static-ips/y', method: 'PATCH', body: { auto_renew: true } }
  ]);
});

test('tariff price rejects excess precision before writing', async t => {
  const { main, save, writes } = await workspace(t, 'static-prices', { '/static-prices': [
    { id: 'tariff', months: 1, name: 'One', price_cents: 125, currency: 'USD' }
  ] });
  main.change('Total rental price', '3.456'); await save(); assert.equal(writes.length, 0);
  main.change('Total rental price', '3.45'); await save();
  assert.deepEqual(writes, [{ path: '/static-prices/tariff', method: 'PATCH', body: { price_cents: 345 } }]);
});

test('reseller drafts stay with their partner across selection changes', async t => {
  const { main, writes, save } = await workspace(t, 'service-resellers', {
    '/resellers': [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }],
    '/reseller-services': [{ id: 'rule', reseller_id: 'first', plan_id: 'a', enabled: true, price_cents: 900, limit_mode: 'none' }]
  });
  main.change('Reseller price', '');
  main.button('Second · 0 users').click();
  main.change('Reseller price', '7.99');
  await save();
  assert.deepEqual(writes, [
    { path: '/reseller-services/rule', method: 'PATCH', body: { price_cents: null } },
    { path: '/reseller-services', method: 'POST', body: { reseller_id: 'second', plan_id: 'a', price_cents: 799 } }
  ]);
});

test('counter patches include only changed traffic settings with original revision', async t => {
  const { main, writes, save } = await workspace(t, 'service-counters', {
    '/counters': [{ id: 'counter', name: 'Cache', revision: 2, action: 'statistics', free_percent: 0, plan_ids: [], subnets: [], enabled: true }]
  });
  main.change('Services', ['a', 'b']); main.change('Action', 'bypass'); main.change('Free traffic (%)', '100');
  await save();
  assert.deepEqual(writes, [{ path: '/counters/counter', method: 'PATCH', body: { revision: 2, plan_ids: ['a', 'b'], action: 'bypass', free_percent: 100 } }]);
});

test('traffic queue CIDR text becomes an ordered array', async t => {
  const { main, writes, save } = await workspace(t, 'traffic-queues', {
    '/traffic-queues': [{ id: 'queue', name: 'Edge', revision: 12, subnets: [] }]
  });
  main.change('Subnets', '192.0.2.0/24, 198.51.100.0/24\n2001:db8::/32'); await save();
  assert.deepEqual(writes[0].body, { revision: 12, subnets: ['192.0.2.0/24', '198.51.100.0/24', '2001:db8::/32'] });
});

test('a separate removal cannot discard a pending edit on the same page', async t => {
  const { main, writes, notices, save } = await workspace(t, 'traffic-queues', {
    '/traffic-queues': [{ id: 'queue', name: 'Edge', revision: 12, subnets: [] }]
  });
  main.change('Name', 'Core');
  main.button('Remove').click();
  await main.button('Remove line').click();
  assert.deepEqual(writes, []); assert.match(notices[0][0], /Save or discard/);
  await save();
  assert.deepEqual(writes[0].body, { revision: 12, name: 'Core' });
});

test('schedule edits preserve existing overrides, unrelated settings and revision', async t => {
  const { main, writes, save } = await workspace(t, 'bandwidth-rules', {
    '/bandwidth-rules': [{ id: 'r', name: 'Day', days: [0, 2], percent: 100, revision: 7, plan_ids: [], excluded_reseller_ids: [], custom_attributes: [], overrides: [{}] }]
  });
  main.change('Days', ['1', '3']); main.change('Rate (%)', '95'); await save();
  assert.deepEqual(writes, [{ path: '/bandwidth-rules/r', method: 'PATCH', body: { revision: 7, days: [1, 3], percent: 95 } }]);
});

test('refill and daily counter tabs each save one complete policy revision with sibling settings intact', async t => {
  const settings = {
    refills: [
      { id: 'one', name: 'First', quota_mb: 1000, price_cents: 100, currency: 'USD', enabled: true },
      { id: 'two', name: 'Second', quota_mb: 2000, price_cents: 200, currency: 'USD', enabled: false }
    ],
    daily_counters: [{ counter_id: 'data', threshold_mb: 1024 }], time_quota: { mode: 'disabled', daily_minutes: 0 }
  };
  const { main, writes } = await workspace(t, 'service-edit', {
    '/counters': [{ id: 'data', name: 'Data' }], '/plans/b/extras': { revision: 21, settings }
  }, { role: 'admin' }, 'id=b&tab=quota');
  main.change('Price', '2.50'); main.change('Enabled', true, 1);
  await main.querySelectorAll('.ae-save')[0].click();
  const next = structuredClone(settings); next.refills[0].price_cents = 250; next.refills[1].enabled = true;
  assert.deepEqual(writes, [{ path: '/plans/b/extras', method: 'PATCH', body: { revision: 21, settings: next } }]);
  main.change('Threshold (MB)', '2048');
  await main.querySelectorAll('.ae-save')[1].click();
  assert.deepEqual(writes[1].body, { revision: 22, settings: { ...next, daily_counters: [{ counter_id: 'data', threshold_mb: 2048 }] } });
});
