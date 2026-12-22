import test from 'node:test';
import assert from 'node:assert/strict';
import { mountServicesWorkspace, resetServicesWorkspace } from '../public/services-workspace.js';

// Exercise the actual services workspace and its standalone forms with an in-memory DOM.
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
  setAttribute(name, value) { this[name] = ['checked','multiple','selected','disabled','required','hidden'].includes(name) ? true : value; }
  removeAttribute(name) { delete this[name]; }
  getAttribute(name) { return this[name]; }
  addEventListener(name, fn) { (this.events[name] ||= []).push(fn); }
  emit(name) {
    const event = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} };
    const results = (this.events[name] || []).map(fn => fn(event));
    if (['change','input'].includes(name)) this.parent?.emit(name);
    return Promise.all(results);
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
  control(name) { return ['input','select','textarea'].flatMap(tag => this.querySelectorAll(tag)).find(node => node.name === name); }
  change(name, value) {
    const input = this.control(name);
    assert.ok(input, 'Missing control ' + name);
    if (input.multiple) { for (const opt of input.children) opt.selected = value.includes(opt.value); }
    else if (input.type === 'checkbox') input.checked = value;
    else input.value = value;
    input.emit(input.tag === 'select' || input.type === 'checkbox' ? 'change' : 'input');
  }
  editor(index = 0) {
    const action = this.querySelectorAll('button').filter(node => node.textContent === 'Edit')[index];
    assert.ok(action, 'Missing Edit action');
    action.click();
    for (const table of this.querySelectorAll('table')) assert.equal(table.querySelector('form'), undefined);
    const forms = this.querySelectorAll('form').filter(form => form.button('Cancel'));
    assert.equal(forms.length, 1);
    return forms[0];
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
  assert.equal(main.button('Save all changes'), undefined);
  assert.equal(main.querySelectorAll('.ae-cell').length, 0);
  for (const row of main.querySelectorAll('tr')) {
    if (row.classList.contains('svc-shaping-row')) continue; // The disclosure selects a saved profile for viewing only.
    for (const tag of ['input','textarea','select']) assert.equal(row.querySelector(tag), undefined);
  }
  return { main, writes, notices, routes };
}
test('service lists keep the full editor, dedicated table editor and read-only speed disclosure', async t => {
  const { main, writes, routes } = await workspace(t, 'services');
  assert.equal(main.button('Edit'), undefined);
  main.button('Details').click();
  main.button('Table editor').click();
  assert.deepEqual(routes, [['service-edit', { id: 'a' }], ['plans', {}]]);
  const speeds = main.querySelectorAll('.svc-speed-toggle');
  assert.equal(speeds.length, 2);
  assert.match(speeds[0].textContent,/25 Mbps \/ Unlimited/);
  const search = main.querySelector('input');
  search.value = 'Beta'; search.emit('input');
  assert.equal(main.querySelectorAll('.svc-speed-toggle').length, 1);
  main.button('Details').click();
  assert.deepEqual(routes.at(-1), ['service-edit', { id: 'b' }]);
  assert.deepEqual(writes, []);
});

for (const actor of [{ role: 'admin', read_only: true }, { role: 'reseller' }]) {
  test(actor.role + ' without write privileges sees role-appropriate catalogue columns', async t => {
    const { main } = await workspace(t, 'services', {}, actor);
    assert.equal(main.querySelectorAll('.ae-cell').length, 0);
    assert.equal(main.button('Save all changes'), undefined);
    assert.equal(main.button('Add service'), undefined);
    assert.equal(main.button('Table editor'), undefined);
    assert.equal(main.button('Details'), undefined);
    assert.equal(main.querySelectorAll('.svc-speed-toggle').length, actor.role === 'admin' ? 2 : 0);
    assert.equal(main.textContent.includes('Speed down / up'), actor.role === 'admin');
  });
  test(actor.role + ' without write privileges cannot edit counter settings', async t => {
    const { main } = await workspace(t, 'service-counters', {
      '/counters': [{ id: 'counter', name: 'Cache', revision: 2, action: 'statistics', free_percent: 0, plan_ids: [], subnets: [], enabled: true }]
    }, actor);
    for (const label of ['Add counter', 'Edit', 'Remove']) assert.equal(main.button(label), undefined);
  });
}

test('static inventory allows reserving free addresses and renewing leased ones only', async t => {
  const { main, writes } = await workspace(t, 'static-ips', { '/static-ips': [
    { id: 'x', ip: '192.0.2.1', status: 'free' },
    { id: 'y', ip: '192.0.2.2', status: 'active', subscriber_id: 'subscriber', auto_renew: false }
  ] });
  const inventory = main.editor();
  assert.equal(inventory.control('auto_renew'), undefined);
  inventory.change('status', 'reserved');
  main.button('Assign').click();
  assert.equal(inventory.isConnected, true);
  await inventory.emit('submit');
  const rental = main.editor(1);
  assert.equal(rental.control('status'), undefined);
  rental.change('auto_renew', true);
  await rental.emit('submit');
  assert.deepEqual(writes, [
    { path: '/static-ips/x', method: 'PATCH', body: { status: 'reserved' } },
    { path: '/static-ips/y', method: 'PATCH', body: { auto_renew: true } }
  ]);
});

test('tariff price rejects excess precision before writing', async t => {
  const { main, writes } = await workspace(t, 'static-prices', { '/static-prices': [
    { id: 'tariff', months: 1, name: 'One', price_cents: 125, currency: 'USD' }
  ] });
  const form = main.editor();
  assert.equal(form.control('price').value, '1.25');
  form.change('price', '3.456'); await form.emit('submit'); assert.equal(writes.length, 0);
  form.change('price', '3.45'); await form.emit('submit');
  assert.deepEqual(writes, [{ path: '/static-prices/tariff', method: 'PATCH', body: { price_cents: 345 } }]);
});
test('reseller forms keep edits with their original partner and create inherited assignments on demand', async t => {
  const { main, writes } = await workspace(t, 'service-resellers', {
    '/resellers': [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }],
    '/reseller-services': [{ id: 'rule', reseller_id: 'first', plan_id: 'a', enabled: true, price_cents: 900, limit_mode: 'none' }]
  });
  const existing = main.editor();
  existing.change('price', '');
  main.button('Second · 0 users').click();
  assert.equal(existing.isConnected, true);
  await existing.emit('submit');
  main.button('Second · 0 users').click();
  const inherited = main.editor();
  inherited.change('price', '7.99');
  await inherited.emit('submit');
  assert.deepEqual(writes, [
    { path: '/reseller-services/rule', method: 'PATCH', body: { price_cents: null } },
    { path: '/reseller-services', method: 'POST', body: { reseller_id: 'second', plan_id: 'a', price_cents: 799 } }
  ]);
});

test('blocked reseller services can be restored with a validated portfolio limit', async t => {
  const { main, writes } = await workspace(t, 'service-resellers', {
    '/resellers': [{ id: 'first', name: 'First' }],
    '/reseller-services': [{ id: 'rule', reseller_id: 'first', plan_id: 'a', enabled: false, price_cents: null, limit_mode: 'none', deleted_at: '2026-01-01' }]
  });
  const form = main.editor();
  form.change('enabled', true);
  form.change('limit_mode', 'percentage');
  form.change('limit_value', '101');
  await form.emit('submit');
  assert.equal(writes.length, 0);
  form.change('limit_value', '75.25');
  await form.emit('submit');
  assert.deepEqual(writes, [{ path: '/reseller-services/rule', method: 'PATCH', body: { enabled: true, limit_mode: 'percentage', limit_value: 75.25 } }]);
});

test('counter patches include only changed traffic settings with original revision', async t => {
  const { main, writes } = await workspace(t, 'service-counters', {
    '/counters': [{ id: 'counter', name: 'Cache', revision: 2, action: 'statistics', free_percent: 0, plan_ids: [], subnets: [], enabled: true }]
  });
  const form = main.editor();
  form.change('plan_ids', ['a', 'b']); form.change('action', 'bypass'); form.change('free_percent', '100');
  await form.emit('submit');
  assert.deepEqual(writes, [{ path: '/counters/counter', method: 'PATCH', body: { revision: 2, plan_ids: ['a', 'b'], action: 'bypass', free_percent: 100 } }]);
});

test('traffic queue CIDR text becomes an ordered array', async t => {
  const { main, writes } = await workspace(t, 'traffic-queues', {
    '/traffic-queues': [{ id: 'queue', name: 'Edge', revision: 12, subnets: [] }]
  });
  const form = main.editor();
  form.change('subnets', '192.0.2.0/24, 198.51.100.0/24\n2001:db8::/32'); await form.emit('submit');
  assert.deepEqual(writes[0].body, { revision: 12, subnets: ['192.0.2.0/24', '198.51.100.0/24', '2001:db8::/32'] });
});

test('a separate removal cannot discard a pending edit on the same page', async t => {
  const { main, writes, notices } = await workspace(t, 'traffic-queues', {
    '/traffic-queues': [{ id: 'queue', name: 'Edge', revision: 12, subnets: [] }]
  });
  const form = main.editor();
  form.change('name', 'Core');
  main.button('Remove').click();
  assert.equal(main.button('Remove line'), undefined);
  assert.deepEqual(writes, []); assert.match(notices[0][0], /Save or cancel/);
  await form.emit('submit');
  assert.deepEqual(writes[0].body, { revision: 12, name: 'Core' });
});

test('Cancel discards the record form and Add still creates through a separate form', async t => {
  const { main, writes } = await workspace(t, 'traffic-queues', {
    '/traffic-queues': [{ id: 'queue', name: 'Edge', revision: 12, subnets: [] }]
  });
  const form = main.editor();
  form.change('name', 'Core');
  form.button('Cancel').click();
  assert.equal(form.isConnected, false);
  assert.deepEqual(writes, []);
  main.button('Add statistics line').click();
  const create = main.querySelector('form');
  create.change('name', 'Delivery');
  create.change('subnets', '198.51.100.0/24');
  await create.emit('submit');
  assert.deepEqual(writes, [{ path: '/traffic-queues', method: 'POST', body: { name: 'Delivery', subnets: ['198.51.100.0/24'] } }]);
});

test('schedule edits preserve existing overrides, unrelated settings and revision', async t => {
  const { main, writes } = await workspace(t, 'bandwidth-rules', {
    '/bandwidth-rules': [{ id: 'r', name: 'Day', days: [0, 2], percent: 100, revision: 7, plan_ids: [], excluded_reseller_ids: [], custom_attributes: [], overrides: [{}],
      enabled: true, start_time: '12:00', end_time: '18:30', mode: 'percent', timezone: 'UTC', download_only: true, download_kbps: 5000, upload_kbps: 3000 }]
  });
  const form = main.editor();
  for (const checkbox of form.querySelector('.svc-checks').querySelectorAll('input').slice(0,4)) checkbox.click();
  form.change('percent', '95');
  await form.emit('submit');
  assert.deepEqual(writes, [{ path: '/bandwidth-rules/r', method: 'PATCH', body: { revision: 7, days: [1, 3], percent: 95 } }]);
});

test('refill and daily counter tabs each save one complete policy revision with sibling settings intact', async t => {
  const settings = {
    refills: [
      { id: 'one', name: 'First', quota_mb: 1000, price_cents: 100, currency: 'USD', enabled: true },
      { id: 'two', name: 'Second', quota_mb: 2000, price_cents: 200, currency: 'USD', enabled: false }
    ],
    daily_counters: [{ counter_id: 'data', threshold_mb: 1024, override_address_list: false, address_list: '' }], time_quota: { mode: 'disabled', daily_minutes: 0 }
  };
  const { main, writes } = await workspace(t, 'service-edit', {
    '/counters': [{ id: 'data', name: 'Data' }], '/plans/b/extras': { revision: 21, settings }
  }, { role: 'admin' }, 'id=b&tab=quota');
  const refill = main.editor();
  refill.change('price', '2.50');
  await refill.emit('submit');
  const next = structuredClone(settings); next.refills[0].price_cents = 250;
  assert.deepEqual(writes, [{ path: '/plans/b/extras', method: 'PATCH', body: { revision: 21, settings: next } }]);
  const second = main.editor(1);
  second.change('enabled', true);
  await second.emit('submit');
  next.refills[1].enabled = true;
  assert.deepEqual(writes[1].body, { revision: 22, settings: next });
  const threshold = main.editor(2);
  threshold.change('threshold_mb', '2048');
  await threshold.emit('submit');
  next.daily_counters[0].threshold_mb = 2048;
  assert.deepEqual(writes[2].body, { revision: 23, settings: next });
});

test('reseller with delegated service permissions has no catalogue speed or shaping rows after search', async t => {
  const {main}=await workspace(t,'services',{}, {role:'reseller',reseller_id:'r1',navigation_permissions:['manage_services']});
  const search=main.querySelector('input');
  for(const query of ['', 'Beta', 'missing']){
    search.value=query; search.emit('input');
    assert.doesNotMatch(main.textContent,/Speed down |25 Mbps/);
    assert.equal(main.querySelectorAll('.svc-speed-toggle').length,0);
    assert.equal(main.querySelectorAll('.svc-shaping-row').length,0);
    assert.match(main.textContent,/Active subscribers/);
  }
});
