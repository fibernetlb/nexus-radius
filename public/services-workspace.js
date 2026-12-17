import { createDraft, buildPayload, SERVICE_GROUPS, parseQos, groupKey, setQosEntry, removeQosFamilies, getCustomText, setCustomText, addFup, removeFup } from './service-matrix.js';
import { createAdminCells, leaveAdminPage } from './admin-cells.js';

let sequence = 0, currentActor = '', draftCache = new Map();
export function resetServicesWorkspace() { currentActor = ''; draftCache.clear(); }
const clone = value => structuredClone(value);
const $ = (selector, root = document) => root.querySelector(selector);
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const count = value => new Intl.NumberFormat().format(number(value));
const money = (value, currency = 'USD') => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(number(value) / 100); } catch { return `${(number(value) / 100).toFixed(2)} ${currency}`; } };
const rate = value => number(value) === 0 ? 'Unlimited' : `${(number(value) / 1000).toLocaleString()} Mbps`;
const bytes = value => number(value) < 1000000 ? `${count(value)} B` : `${(number(value) / 1000000).toLocaleString(undefined, { maximumFractionDigits: 2 })} MB`;
const formatDate = (value, timeZone = 'UTC') => value ? new Date(value).toLocaleString(undefined, { timeZone, year: 'numeric', month: 'short', day: 'numeric' }) : '—';
const items = value => Array.isArray(value) ? value : value?.items || [];
const asLines = value => String(value || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (key === 'value') node.value = value;
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
function button(label, action, variant = '') { return el('button', { type: 'button', class: `btn ${variant}`, onclick: action }, label); }
function tag(text, state = '') { return el('span', { class: `badge ${state}` }, text); }
function errorNode() { return el('div', { class: 'svc-error form-error', role: 'alert', hidden: true, tabindex: -1 }); }
function showError(node, error) { node.textContent = error?.message || String(error); node.hidden = false; node.focus(); }
function tabs(label, entries, selected = entries[0]?.key) {
  const id = `svc-tabs-${++sequence}`, root = el('div'), nav = el('div', { class: 'svc-tabs', role: 'tablist', 'aria-label': label }), panels = new Map(), controls = new Map();
  const activate = (key, focus = false) => {
    if (!panels.has(key)) return;
    selected = key;
    for (const entry of entries) { panels.get(entry.key).hidden = entry.key !== key; controls.get(entry.key).setAttribute('aria-selected', String(entry.key === key)); controls.get(entry.key).tabIndex = entry.key === key ? 0 : -1; }
    if (focus) controls.get(key).focus();
  };
  for (const [index, entry] of entries.entries()) {
    const panel = el('div', { class: 'svc-tab-panel', id: `${id}-${entry.key}-panel`, role: 'tabpanel', 'aria-labelledby': `${id}-${entry.key}`, tabindex: 0 }, entry.content);
    const control = el('button', { class: 'svc-tab', type: 'button', role: 'tab', id: `${id}-${entry.key}`, 'aria-controls': panel.id, onclick: () => activate(entry.key) }, entry.label);
    control.addEventListener('keydown', event => { const next = event.key === 'ArrowRight' ? (index + 1) % entries.length : event.key === 'ArrowLeft' ? (index + entries.length - 1) % entries.length : event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1 : -1; if (next >= 0) { event.preventDefault(); activate(entries[next].key, true); } });
    panels.set(entry.key, panel); controls.set(entry.key, control); nav.append(control);
  }
  root.append(nav, ...panels.values()); activate(selected);
  return { root, panels, activate, reveal(node) { for (const [key, panel] of panels) if (panel.contains(node)) activate(key); } };
}
function field(spec, state, ctx) {
  const id = `svc-field-${++sequence}`, wrapper = el('div', { class: `svc-field${spec.full ? ' svc-full' : ''}` });
  wrapper.append(el('div', { class: 'field-label-line' }, el('label', { for: id }, spec.label), spec.help ? ctx.help(spec.help, spec.label) : null));
  const props = { id, name: spec.key, class: 'control', required: spec.required, disabled: spec.disabled, readonly: spec.readonly, min: spec.min, max: spec.max, step: spec.step, maxlength: spec.maxlength, autocomplete: spec.autocomplete || 'off', placeholder: spec.placeholder, ...(spec.pattern ? { pattern: spec.pattern } : {}) };
  const value = state[spec.key] ?? spec.value ?? '';
  let input;
  if (spec.choices) input = el('select', { ...props, multiple: spec.multiple }, spec.choices.map(([key, text]) => el('option', { value: key, selected: spec.multiple ? (value || []).includes(key) : String(key) === String(value) }, text)));
  else if (spec.textarea) input = el('textarea', { ...props, rows: spec.rows || 4, value });
  else input = el('input', { ...props, type: spec.type || 'text', ...(spec.type === 'checkbox' ? { checked: Boolean(value) } : { value }) });
  input.addEventListener(spec.choices || spec.type === 'checkbox' ? 'change' : 'input', () => { state[spec.key] = spec.multiple ? [...input.selectedOptions].map(o => o.value) : spec.type === 'checkbox' ? input.checked : input.value; spec.change?.(state[spec.key], input); });
  wrapper.append(input); return { wrapper, input };
}
function grid(specs, state, ctx) { return el('div', { class: 'svc-form-grid' }, specs.map(spec => field(spec, state, ctx).wrapper)); }
function checked(label, value, changed) { const input = el('input', { type: 'checkbox', checked: Boolean(value), onchange: () => changed(input.checked) }); return el('label', {}, input, el('span', {}, label)); }
function daysControl(state, key = 'days') { return el('div', { class: 'svc-checks' }, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((label, day) => checked(label, (state[key] || []).includes(day), enabled => { const next = new Set(state[key] || []); if (enabled) next.add(day); else next.delete(day); state[key] = [...next].sort(); }))); }
function section(title, content, ctx, helpText) { return el('section', { class: 'svc-section' }, el('div', { class: 'svc-section-head' }, el('h2', { class: 'heading-6' }, title), helpText ? ctx.help(helpText, title) : null), content); }
function table(label, headers, rows, emptyMessage = 'No records yet.') { return el('div', { class: 'svc-table-wrap', role: 'region', tabindex: 0, 'aria-label': `${label}; scroll horizontally for more columns` }, el('table', { class: 'svc-table data-table' }, el('caption', { class: 'sr-only' }, label), el('thead', {}, el('tr', {}, headers.map(h => el('th', { scope: 'col' }, h)))), el('tbody', {}, rows.length ? rows.map(row => el('tr', {}, row.map(value => el('td', {}, value ?? '—')))) : el('tr', {}, el('td', { colspan: headers.length, class: 'svc-empty' }, emptyMessage))))); }
function summary(values, ctx) { return el('div', { class: 'svc-summary' }, values.map(([label, value, detail]) => el('div', { class: 'svc-metric' }, el('span', { class: 'caption-2 muted' }, label, detail && ctx ? ctx.help(detail, label) : null), el('strong', { class: 'heading-5' }, value)))); }
function integer(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) { if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) throw new Error(`${label} must be a whole number from ${min} to ${max}.`); return Number(value); }
function decimal(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) { if (!/^\d+(?:\.\d+)?$/.test(String(value)) || !Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max) throw new Error(`Enter a valid ${label.toLowerCase()}.`); return Number(value); }
function portfolioPercent(value) { if (!/^\d+(?:\.\d{1,2})?$/.test(String(value))) throw new Error('Portfolio percentage accepts up to two decimal places.'); return decimal(value, 'Portfolio percentage', 0, 100); }
function cents(value, label = 'Price') { if (!/^\d+(?:\.\d{1,2})?$/.test(String(value))) throw new Error(`${label} accepts up to two decimal places.`); return Math.round(decimal(value, label, 0, 10000000) * 100); }
function signedCents(value) { if (!/^-?\d+(?:\.\d{1,2})?$/.test(String(value))) throw new Error('Enter an adjustment with up to two decimal places.'); return Math.round(Number(value) * 100); }
function currency(value) { const result = String(value || '').toUpperCase(); if (!/^[A-Z]{3}$/.test(result)) throw new Error('Enter a three letter currency code.'); return result; }
function validForm(form) { const invalid = form.querySelector('input:invalid,select:invalid,textarea:invalid'); if (!invalid) return true; for (let d = invalid.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true; invalid.reportValidity(); return false; }

const nameField = { name: 'name', label: 'Name', required: true, maxlength: 120 };
const enabledField = { name: 'enabled', label: 'Enabled', type: 'checkbox' };
const subnetsField = { name: 'subnets', label: 'Subnets', type: 'textarea', read: row => (row.subnets || []).join('\n'), parse: asLines };
const priceField = (label, optional = false) => ({
  name: 'price_cents', label, type: 'number', min: 0, max: 10000000, step: 0.01, required: !optional,
  read: row => row.price_cents == null ? '' : row.price_cents / 100,
  parse: value => optional && value === '' ? null : cents(value, label)
});
const selection = (name, label, choices, multiple = false) => ({
  name, label, type: 'select', multiple, required: !multiple, options: choices.map(([value, label]) => ({ value, label }))
});
const serviceSelection = catalogue => selection('plan_ids', 'Services', catalogue.map(p => [p.id, p.name]), true);
const speedField = (name, direction, grouped) => ({
  name, label: `Basic ${direction} (Mbps)`, type: 'number', required: true, min: grouped ? 0.064 : 0.001, max: grouped ? 1000 : 100000, step: 0.001,
  read: row => row[name] / 1000, parse: raw => Math.round(Number(raw) * 1000)
});

export async function mountServicesWorkspace(host, options) {
  const actorKey = options.actor?.id || options.actor?.email || '';
  if (actorKey !== currentActor) { draftCache.clear(); currentActor = actorKey; }
  const ctx = { ...options, admin: options.actor?.role === 'admin' && !options.actor.read_only, query: options.query instanceof URLSearchParams ? options.query : new URLSearchParams(options.query || {}) };
  const billingCurrency = () => currency(ctx.settings.billing_currency || 'USD');
  const dailyResetTimezone = () => ctx.settings.daily_reset_timezone || ctx.settings.timezone || 'UTC';
  const date = value => formatDate(value, ctx.settings.timezone || 'UTC');
  const app = el('div', { class: 'svc-workspace', 'aria-busy': 'true' });
  const pending = ctx.loading ? ctx.loading() : el('p', { class: 'caption-2 muted', role: 'status' }, 'Loading services…');
  app.append(pending); host.replaceChildren(app);
  let disposed = false;
  const alive = () => !disposed && app.isConnected;
  const navigate = (route, params = {}) => ctx.navigate(route, params);
  const refresh = () => alive() && mountServicesWorkspace(host, { ...options, route: ctx.route, query: ctx.query });
  const page = (title, actions = []) => app.prepend(el('header', { class: 'svc-page-head' }, el('h1', { class: 'heading-4' }, title), el('div', { class: 'svc-actions' }, button('Refresh', () => leaveAdminPage() && refresh()), actions)));
  const loadError = error => { if (!alive()) return; const node = errorNode(); app.append(node, button('Try again', refresh, 'primary')); showError(node, error); };
  const link = (label, route, params = {}) => button(label, () => navigate(route, params), 'small');
  const plans = async () => items(await ctx.api('/plans'));
  const resellers = async () => items(await ctx.api('/resellers'));
  const subscribers = async () => items(await ctx.api('/subscribers'));
  const routeId = () => ctx.query.get('id') || '';

  // Keep one draft per table across filtering, tab changes and reseller selection.
  function editable(path, config = {}, target = app) {
    const save = (row, patch) => ctx.api(`${path}/${encodeURIComponent(row.id)}`, {
      method: 'PATCH', body: { ...patch, ...(row.revision !== undefined ? { revision: row.revision } : {}) }
    });
    const edits = createAdminCells({ actor: ctx.actor, save, refresh, toast: ctx.toast, ...config });
    if (edits) target.append(edits.bar());
    return (row, field, display) => edits ? edits.cell(row, field, display) : display;
  }

  // Separate create, delete and assignment operations replace their table on success.
  // Keep any pending cells until the administrator explicitly saves or discards them.
  function readyForAction(target = app) {
    if (!target.querySelector('.ae-pending') && !target.querySelector('.ae-bar[aria-busy="true"]')) return true;
    ctx.toast('Save or discard your table changes before continuing.', true);
    return false;
  }

  function inlineForm(target, title, specs, initial, saveLabel, save, helpText) {
    const state = clone(initial), error = errorNode(), form = el('form', { novalidate: true }), submit = el('button', { type: 'submit', class: 'btn primary' }, saveLabel);
    form.append(grid(specs, state, ctx), error, el('div', { class: 'svc-actions form-actions' }, submit, button('Cancel', () => target.replaceChildren())));
    form.addEventListener('submit', async event => { event.preventDefault(); if (!validForm(form) || !readyForAction()) return; error.hidden = true; submit.disabled = true; submit.ariaBusy = 'true'; submit.textContent = 'Saving…'; try { await save(state); } catch (failure) { showError(error, failure); } finally { submit.disabled = false; submit.ariaBusy = null; submit.textContent = saveLabel; } });
    target.replaceChildren(section(title, form, ctx, helpText)); form.querySelector('input,select')?.focus(); return state;
  }
  function confirmAction(target, title, text, label, action) {
    const error = errorNode(), confirm = button(label, async () => { if (!readyForAction()) return; confirm.disabled = true; confirm.ariaBusy = 'true'; try { await action(); } catch (failure) { showError(error, failure); confirm.disabled = false; } finally { confirm.ariaBusy = null; } }, 'danger');
    target.replaceChildren(section(title, el('div', {}, el('p', { class: 'body-6' }, text), error, el('div', { class: 'svc-actions form-actions' }, confirm, button('Cancel', () => target.replaceChildren()))), ctx));
  }
  function usageSection(path, rows, kind) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: dailyResetTimezone(), year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const part = name => parts.find(p => p.type === name)?.value;
    const state = { day: `${part('year')}-${part('month')}-${part('day')}`, record_id: '' }, results = el('div'), error = errorNode();
    let request = 0;
    const load = async () => { const turn = ++request; error.hidden = true; results.setAttribute('aria-busy', 'true'); try {
      const params = new URLSearchParams({ day: state.day }); if (state.record_id) params.set(kind === 'counter' ? 'counter_id' : 'queue_id', state.record_id);
      const data = items(await ctx.api(`${path}/usage?${params}`)); if (!alive() || turn !== request) return;
      results.replaceChildren(table('Accepted flow usage', ['Subscriber', 'Name', 'Download', 'Upload', 'Total', ...(kind === 'counter' ? ['Chargeable', 'Bypassed'] : [])], data.map(r => [r.username || r.subscriber_name || '—', r.name || '—', bytes(r.download_bytes), bytes(r.upload_bytes), bytes(r.total_bytes), ...(kind === 'counter' ? [bytes(r.chargeable_bytes), bytes(r.bypass_bytes)] : [])])), ...(!data.length ? [el('p', { class: 'caption-2 muted' }, 'No accepted flow statistics for this day. Usage appears after valid exporter records are received.')] : []));
    } catch (failure) { if (turn === request && alive()) showError(error, failure); } finally { if (turn === request) results.removeAttribute('aria-busy'); } };
    const controls = grid([{ key: 'day', label: 'Usage day', type: 'date', required: true, change: load }, { key: 'record_id', label: kind === 'counter' ? 'Counter' : 'Statistics line', choices: [['', 'All'], ...rows.map(r => [r.id, r.name])], change: load }], state, ctx);
    app.append(section('Accepted traffic usage', el('div', {}, controls, button('Refresh usage', load), error, results), ctx, `Daily totals use ${dailyResetTimezone()}. These are accepted NetFlow records, not estimates from RADIUS session counters.`)); load();
  }

  try {
    switch (ctx.route) {
      case 'services': await renderServiceList(); break;
      case 'service-add': case 'service-edit': await renderServiceEditor(); break;
      case 'service-resellers': await renderResellerServices(); break;
      case 'static-ips': await renderStaticIps(); break;
      case 'static-prices': await renderStaticPrices(); break;
      case 'service-distribution': await renderDistribution(); break;
      case 'service-counters': await renderCounters(); break;
      case 'bandwidth-rules': await renderBandwidthRules(); break;
      case 'traffic-queues': await renderTrafficQueues(); break;
      default: throw new Error('This Services page could not be found.');
    }
  } catch (failure) { loadError(failure); }
  finally { if (alive()) { pending.remove(); app.removeAttribute('aria-busy'); } }
  return { dispose() { disposed = true; } };

  async function renderServiceList() {
    page('Services', ctx.admin ? [button('Add service', () => navigate('service-add'), 'primary'), button('Table editor', () => ctx.openBulk ? ctx.openBulk() : navigate('plans'))] : []);
    const [catalogue, report] = await Promise.all([plans(), ctx.api('/service-distribution')]); if (!alive()) return;
    const distribution = new Map((report.plans || []).map(row => [row.plan_id, row]));
    const active = number(report.totals?.active), unused = catalogue.filter(p => !number(distribution.get(p.id)?.total)).length;
    const totals = new Map();
    for (const p of catalogue) totals.set(p.currency, (totals.get(p.currency) || 0) + number(p.price_cents) * number(distribution.get(p.id)?.active));
    const estimate = [...totals].map(([code, amount]) => money(amount, code)).join(' · ') || money(0);
    app.append(summary([['Services', count(catalogue.length)], ['Active subscribers', count(active)], ['Unused services', count(unused)], ['Projected revenue · estimate', estimate, 'Estimate at current default prices, not collected income']], ctx));
    const records = el('div'), search = el('input', { class: 'control', type: 'search', placeholder: 'Search services…', 'aria-label': 'Search services' });
    const resultCount = el('span', { class: 'caption-5 muted', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    const expanded = new Set(), selectedProfiles = new Map(), extras = new Map();
    const cell = editable('/plans', {
      saveAll: async entries => {
        const updates = entries.map(({ row, patch }) => {
          const changes = { ...patch };
          if (row.service_settings?.base && ('framed_pool' in changes || 'down_kbps' in changes)) {
            const base = {};
            if ('framed_pool' in changes) base.framed_pool = changes.framed_pool;
            if ('down_kbps' in changes) base.download_kbps = changes.down_kbps;
            delete changes.framed_pool;
            delete changes.down_kbps;
            changes.service_settings = { base };
          }
          return { id: row.id, edit_revision: row.edit_revision ?? 0, ...changes };
        });
        if (updates.some(change => change.service_settings?.base.framed_pool !== undefined) && !window.confirm('Changing the address pool reconnects affected active sessions. Save all service changes?')) {
          throw new Error('No changes saved. Review the address pool before saving.');
        }
        await ctx.api('/plans/bulk', { method: 'POST', body: { updates } });
      }
    });
    const savedRate = value => value === undefined || value === null || value === '' ? 'Not set' : rate(value);
    const wireRate = value => value === undefined || value === null || value === '' ? 'Not set' : /^\d+k$/.test(String(value)) ? savedRate(Number.parseInt(value, 10)) : String(value);
    const memberName = key => SERVICE_GROUPS.find(([name, id]) => name === key || String(id) === key)?.[0] || key;
    function shapingDisclosure(plan) {
      const settings = plan.service_settings, grouped = Boolean(settings?.base);
      const profiles = grouped ? [
        { key: 'base', label: 'Base profile', stage: settings.base },
        ...settings.daily_fup.map((stage, index) => ({ key: `daily-${index}`, label: `Daily FUP ${stage.level} · ${count(stage.threshold_mb)} MB`, stage }))
      ] : [
        { key: 'base', label: 'Base profile', stage: { download_kbps: plan.down_kbps, upload_kbps: plan.up_kbps, international_kbps: plan.international_kbps } },
        ...(plan.daily_quota_bytes > 0 ? [{ key: 'daily-0', label: `Daily FUP · ${Number(plan.daily_quota_bytes / 1073741824).toLocaleString()} GiB`, stage: { download_kbps: plan.fup_down_kbps, upload_kbps: plan.fup_up_kbps, international_kbps: plan.fup_international_kbps } }] : [])
      ];
      const id = `svc-shaping-${++sequence}`, output = el('div'), monthly = el('div', { class: 'svc-shaping-status caption-5 muted', role: 'status' });
      const selector = el('select', { class: 'control', id: `${id}-profile`, 'aria-label': `Shaping profile for ${plan.name}` });
      const panel = el('section', { class: 'svc-shaping-panel', id, role: 'region', 'aria-label': `${plan.name} shaping configuration` },
        el('div', { class: 'svc-shaping-toolbar' }, el('h2', { class: 'title-4' }, `${plan.name} · Shaping`), ctx.help('Saved service profiles. Subscriber usage, refills, counters and scheduled bandwidth rules determine the policy applied to an individual session. This view does not change settings.', 'Saved shaping configuration'), el('label', { class: 'sr-only', for: selector.id }, `Shaping profile for ${plan.name}`), selector), output, monthly);
      const detailRow = el('tr', { class: 'svc-shaping-row', hidden: true }, el('td', { colspan: 6 }, panel));
      const control = button('', () => setOpen(control.getAttribute('aria-expanded') !== 'true'), 'small svc-speed-toggle');
      if (!ctx.admin) control.append(el('span', {}, `${savedRate(plan.down_kbps)} / ${savedRate(plan.up_kbps)}`));
      control.append(el('span', { class: 'svc-speed-chevron', 'aria-hidden': 'true' }));
      const rates = ctx.admin ? el('div', { class: 'svc-actions' },
        cell(plan, speedField('down_kbps', 'download', grouped), savedRate(plan.down_kbps)), ' / ',
        grouped ? savedRate(plan.up_kbps) : cell(plan, speedField('up_kbps', 'upload', false), savedRate(plan.up_kbps)), control
      ) : control;
      control.setAttribute('aria-expanded', 'false'); control.setAttribute('aria-controls', id); control.setAttribute('aria-label', `${plan.name}: ${savedRate(plan.down_kbps)} down / ${savedRate(plan.up_kbps)} up. Shaping details`);
      let built = false, loading = false;
      function drawProfile(remember = true) {
        const profile = profiles.find(p => p.key === selector.value) || profiles[0], stage = profile.stage, parsed = parseQos(stage);
        if (remember) selectedProfiles.set(plan.id, profile.key);
        const metrics = [['Download', savedRate(stage.download_kbps)], ['Upload', savedRate(stage.upload_kbps)]];
        if (!grouped && stage.international_kbps != null) metrics.push(['International', savedRate(stage.international_kbps)]);
        if (profile.key.startsWith('daily-')) metrics.push(['Daily threshold', profile.label.split(' · ').at(-1)]);
        if (profile.key === 'monthly') metrics.push(['Monthly threshold', `${count(profile.threshold)} GB`]);
        const content = [el('dl', { class: 'svc-shaping-facts' }, metrics.map(([label, value]) => [el('dt', {}, label), el('dd', {}, value)]))];
        if (parsed.groups.size || parsed.flows.size || parsed.queues.size) content.push(table(`${plan.name} ${profile.label} traffic groups`, ['Traffic group', 'Speed', 'Per-flow cap', 'Queue'], SERVICE_GROUPS.map(([name, groupId]) => [name, wireRate(parsed.groups.get(groupKey(parsed.groups, name, groupId))), wireRate(parsed.flows.get(groupKey(parsed.flows, name, groupId))), parsed.queues.get(groupKey(parsed.queues, name, groupId)) || 'NAS default'])));
        if (parsed.categories.size) content.push(table(`${plan.name} ${profile.label} shared categories`, ['Shared category', 'Total speed', 'Members'], [...parsed.categories.values()].map(category => [category.name === 'CDN' ? 'CDN' : 'International', wireRate(category.total), category.members.map(memberName).join(', ') || 'None'])));
        if (grouped) content.push(el('dl', { class: 'svc-shaping-facts svc-shaping-network' }, [['Address pool', stage.framed_pool || 'Not set'], ['Primary DNS', stage.dns_primary || 'Not set'], ['Secondary DNS', stage.dns_secondary || 'Not set']].map(([label, value]) => [el('dt', {}, label), el('dd', {}, value)])));
        const attributes = stage.coa_attributes?.length ? stage.coa_attributes : [...(stage.base_rate ? [{ name: 'Mikrotik-Rate-Limit', value: stage.base_rate }] : []), ...(stage.custom || [])];
        if (attributes.length) content.push(el('details', { class: 'svc-shaping-raw' }, el('summary', {}, 'Ordered shaping attributes'), el('pre', { class: 'mono' }, attributes.map(attribute => `${attribute.name} = ${JSON.stringify(attribute.value)}`).join('\n'))));
        output.replaceChildren(...content);
      }
      function syncProfiles() {
        const selected = selectedProfiles.get(plan.id) || 'base';
        selector.replaceChildren(...profiles.map(profile => el('option', { value: profile.key, selected: selected === profile.key }, profile.label))); drawProfile(profiles.some(profile => profile.key === selected));
      }
      async function loadMonthly() {
        if (loading) return; loading = true; monthly.textContent = 'Loading monthly profile…';
        try {
          if (!extras.has(plan.id)) extras.set(plan.id, ctx.api(`/plans/${encodeURIComponent(plan.id)}/extras`).catch(error => { extras.delete(plan.id); throw error; }));
          const data = await extras.get(plan.id); if (!alive() || !detailRow.isConnected) return;
          const policy = data.settings?.monthly_fup;
          if (policy?.enabled && policy.profile && !profiles.some(profile => profile.key === 'monthly')) { profiles.push({ key: 'monthly', label: `Monthly FUP · ${count(policy.threshold_gb)} GB`, stage: policy.profile, threshold: policy.threshold_gb }); syncProfiles(); }
          monthly.textContent = policy?.enabled ? 'Monthly FUP overrides daily FUP at its threshold until the next local calendar month.' : 'Monthly FUP is disabled.';
        } catch (error) {
          if (alive() && detailRow.isConnected) monthly.replaceChildren(el('span', {}, `Monthly profile unavailable: ${error.message} `), button('Retry', loadMonthly, 'small'));
        } finally { loading = false; }
      }
      function setOpen(open) {
        detailRow.hidden = !open; control.setAttribute('aria-expanded', String(open));
        if (open) { expanded.add(plan.id); if (!built) { built = true; syncProfiles(); loadMonthly(); } } else expanded.delete(plan.id);
      }
      selector.addEventListener('change', drawProfile);
      panel.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); control.focus(); } });
      return { control: rates, detailRow, restore: () => expanded.has(plan.id) && setOpen(true) };
    }
    const render = () => {
      const query = search.value.trim().toLowerCase(), selected = catalogue.filter(p => p.name.toLowerCase().includes(query));
      resultCount.textContent = query ? `${count(selected.length)} of ${count(catalogue.length)} services` : `${count(catalogue.length)} service${catalogue.length === 1 ? '' : 's'}`;
      const disclosures = selected.map(shapingDisclosure);
      const catalogueTable = table('Service catalogue', ['Service', 'Speed down / up', 'Active subscribers', 'Default price', 'Projected revenue', 'Pool'], selected.map((p, index) => {
        const info = distribution.get(p.id) || {}, base = p.service_settings?.base;
        const name = cell(p, { ...nameField, label: 'Service name', maxlength: 160 }, p.name);
        return [
          ctx.admin ? el('div', { class: 'svc-actions' }, name, link('Details', 'service-edit', { id: p.id })) : el('span', { class: 'cell-primary' }, p.name),
          disclosures[index].control, count(info.active), cell(p, priceField('Default price'), money(p.price_cents, p.currency)),
          money(number(p.price_cents) * number(info.active), p.currency),
          base ? cell(p, { name: 'framed_pool', label: 'Address pool', maxlength: 253, read: plan => plan.service_settings.base.framed_pool || '' }, base.framed_pool || 'Not set') : 'Not set'
        ];
      }), query ? 'No services match your search. Try another service name.' : ctx.admin ? 'No services yet. Add a service to begin.' : 'No services are available for this account.');
      catalogueTable.classList.add('svc-catalogue');
      [...catalogueTable.querySelector('tbody').children].forEach((row, index) => { if (disclosures[index]) row.after(disclosures[index].detailRow); });
      records.replaceChildren(catalogueTable); disclosures.forEach(disclosure => disclosure.restore());
    };
    search.addEventListener('input', render); app.append(el('div', { class: 'svc-toolbar' }, search, resultCount), records); render();
  }

  async function renderStaticPrices() {
    const editor = el('div', { class: 'svc-editor-host' }), records = el('div');
    const add = () => inlineForm(editor, 'Add static IP tariff', [{ key: 'name', label: 'Tariff name', maxlength: 120 }, { key: 'months', label: 'Rental period (months)', type: 'number', min: 1, max: 120, step: 1, required: true }, { key: 'price', label: 'Total rental price', type: 'number', min: 0, max: 10000000, step: 0.01, required: true }], { name: '', months: 1, price: '' }, 'Save tariff', async state => { await ctx.api('/static-prices', { method: 'POST', body: { name: state.name.trim() || integer(state.months, 'Months', 1, 120) + ' month rental', months: integer(state.months, 'Months', 1, 120), price_cents: cents(state.price), currency: billingCurrency() } }); ctx.toast('Static IP tariff saved.'); refresh(); }, 'These tariffs bill static IP rentals separately from ordinary subscriber service.');
    page('Static IP prices', ctx.admin ? [button('Add tariff', add, 'primary')] : []);
    const rows = items(await ctx.api('/static-prices')); if (!alive()) return;
    const cell = editable('/static-prices');
    records.append(table('Static IP rental tariffs', ['Name', 'Months', 'Total price', 'Per month', 'Actions'], rows.map(row => [
      cell(row, { ...nameField, label: 'Tariff name' }, row.name || `${row.months} month rental`),
      cell(row, { name: 'months', label: 'Rental period (months)', type: 'number', required: true, min: 1, max: 120, step: 1 }, count(row.months)),
      cell(row, priceField('Total rental price'), money(row.price_cents, row.currency)), money(number(row.price_cents) / number(row.months), row.currency),
      ctx.admin ? button('Remove', () => confirmAction(editor, 'Remove rental tariff?', 'Existing rental invoices retain their original price and period.', 'Remove tariff', async () => { await ctx.api(`/static-prices/${encodeURIComponent(row.id)}`, { method: 'DELETE' }); refresh(); }), 'small danger') : '—'
    ])));
    app.append(editor, records);
  }

  async function renderStaticIps() {
    const editor = el('div', { class: 'svc-editor-host' }), records = el('div');
    const [addresses, tariffs, users] = await Promise.all([ctx.api('/static-ips'), ctx.api('/static-prices'), subscribers()]); if (!alive()) return;
    const rows = items(addresses), prices = items(tariffs), search = el('input', { type: 'search', class: 'control', placeholder: 'Search IP or subscriber…', 'aria-label': 'Search static IPs' });
    let selected = ctx.query.get('filter') || 'all'; if (!['all', 'active', 'reserved', 'free', 'expiring'].includes(selected)) selected = 'all';
    const submitSubnet = remove => inlineForm(editor, remove ? 'Delete subnet' : 'Add subnet', [{ key: 'cidr', label: 'IPv4 subnet', required: true, placeholder: '192.0.2.0/24' }, ...(!remove ? [{ key: 'name', label: 'Name prefix', maxlength: 120 }] : [])], { cidr: '', name: '' }, remove ? 'Delete unassigned addresses' : 'Add usable addresses', async state => { await ctx.api('/static-ips/subnet', { method: remove ? 'DELETE' : 'POST', body: { cidr: state.cidr, ...(!remove ? { name: state.name } : {}) } }); ctx.toast(remove ? 'Unassigned subnet addresses removed.' : 'Usable subnet addresses added.'); refresh(); }, remove ? 'Assigned addresses and addresses with pending rental invoices cannot be deleted.' : 'Adds a bounded IPv4 range atomically. Existing or duplicate addresses are rejected.');
    const add = () => inlineForm(editor, 'Add static IP', [{ key: 'ip', label: 'IPv4 address', required: true, placeholder: '192.0.2.12' }, { key: 'name', label: 'Address label', maxlength: 120 }, { key: 'status', label: 'Initial status', choices: [['free', 'Free'], ['reserved', 'Reserved']] }], { ip: '', name: '', status: 'free' }, 'Add address', async state => { await ctx.api('/static-ips', { method: 'POST', body: state }); refresh(); });
    page('Static IP inventory', ctx.admin ? [button('Add subnet', () => submitSubnet(false)), button('Delete subnet', () => submitSubnet(true), 'danger'), button('Add IP', add, 'primary')] : []);
    const expiring = row => row.status === 'active' && row.valid_until && Date.parse(row.valid_until) > Date.now() && Date.parse(row.valid_until) <= Date.now() + 7 * 86400000;
    app.append(summary([['All addresses', count(rows.length)], ['Active', count(rows.filter(r => r.status === 'active').length)], ['Reserved', count(rows.filter(r => r.status === 'reserved').length)], ['Free', count(rows.filter(r => r.status === 'free').length)]]), editor);
    const cell = editable('/static-ips');
    const rental = (row, renew = false) => {
      if (!prices.length) { editor.replaceChildren(section('A rental tariff is required', link('Add a static IP tariff', 'static-prices'), ctx)); return; }
      inlineForm(editor, renew ? `Renew ${row.ip}` : `Assign ${row.ip}`, [...(!renew ? [{ key: 'subscriber_id', label: 'Subscriber', choices: users.map(u => [u.id, `${u.username} · ${u.name}`]), required: true }] : []), { key: 'price_id', label: 'Rental tariff', choices: prices.map(p => [p.id, `${p.name || `${p.months} months`} · ${money(p.price_cents, p.currency)}`]), required: true }, ...(!renew ? [{ key: 'auto_renew', label: 'Create renewal invoices automatically', type: 'checkbox' }] : [])], { subscriber_id: row.subscriber_id || users[0]?.id || '', price_id: row.price_id || prices[0].id, auto_renew: Boolean(row.auto_renew) }, renew ? 'Create renewal invoice' : 'Reserve and create invoice', async state => {
        await ctx.api(`/static-ips/${encodeURIComponent(row.id)}/${renew ? 'renew' : 'assign'}`, { method: 'POST', body: renew ? { price_id: state.price_id } : { subscriber_id: state.subscriber_id, price_id: state.price_id, auto_renew: Boolean(state.auto_renew) } }); ctx.toast('Rental invoice created. Record its manual payment to activate the rental.'); refresh();
      }, 'Rental expiry starts or extends only after manual payment. It does not extend the subscriber’s ordinary service period. Auto renew creates an unpaid invoice; it never pays automatically.');
    };
    const render = () => {
      const term = search.value.toLowerCase(), visible = rows.filter(row => (selected === 'all' || selected === 'expiring' ? selected !== 'expiring' || expiring(row) : row.status === selected) && `${row.ip} ${row.username || ''} ${row.subscriber_name || ''} ${row.name || ''}`.toLowerCase().includes(term));
      records.replaceChildren(table('Static IP addresses', ['Address', 'Label', 'Subscriber', 'Expiry', 'Status', 'Auto renew', 'Actions'], visible.map(row => {
        const status = tag(row.status, row.status === 'active' ? 'success' : row.status === 'reserved' ? 'warning' : '');
        const renewal = row.auto_renew ? 'Invoice only' : 'Off';
        return [
          el('span', { class: 'mono' }, row.ip), cell(row, { ...nameField, label: 'Address label', required: false }, row.name || '—'),
          row.username || row.subscriber_name || 'Unassigned', date(row.valid_until),
          row.subscriber_id ? status : cell(row, selection('status', 'Inventory status', [['free', 'Free'], ['reserved', 'Reserved']]), status),
          row.subscriber_id ? cell(row, { name: 'auto_renew', label: 'Create renewal invoices automatically', type: 'checkbox' }, renewal) : renewal,
          ctx.admin ? el('div', { class: 'svc-actions' }, !row.subscriber_id ? button('Assign', () => rental(row), 'small') : button('Renew', () => rental(row, true), 'small'), row.pending_invoice_id ? link('Invoice', 'invoices', { id: row.pending_invoice_id }) : null, row.subscriber_id || row.status === 'reserved' ? button('Release', () => confirmAction(editor, `Release ${row.ip}?`, 'This removes the reservation and cancels unpaid rental invoices for this address. Paid rental charges are not refunded.', 'Release address', async () => { await ctx.api(`/static-ips/${encodeURIComponent(row.id)}/release`, { method: 'POST', body: {} }); refresh(); }), 'small danger') : button('Remove', () => confirmAction(editor, `Remove ${row.ip}?`, 'Only this unassigned inventory address will be removed.', 'Remove address', async () => { await ctx.api(`/static-ips/${encodeURIComponent(row.id)}`, { method: 'DELETE' }); refresh(); }), 'small danger')) : '—'
        ];
      })));
    };
    const tab = tabs('Static IP status', [['all', 'All'], ['active', 'Active'], ['reserved', 'Reserved'], ['free', 'Free'], ['expiring', 'Expiring soon']].map(([key, label]) => ({ key, label, content: el('span') })), selected);
    tab.root.querySelectorAll('[role="tab"]').forEach(control => control.addEventListener('click', () => { selected = control.id.split('-').at(-1) === 'expiring' ? 'expiring' : control.textContent.toLowerCase(); render(); }));
    // Status rendering is driven by the actual selected tab for keyboard access too.
    tab.root.addEventListener('keydown', () => queueMicrotask(() => { selected = [...tab.root.querySelectorAll('[role="tab"]')].find(c => c.getAttribute('aria-selected') === 'true')?.textContent.toLowerCase().replace('expiring soon', 'expiring') || 'all'; render(); }));
    search.addEventListener('input', render); app.append(tab.root, el('div', { class: 'svc-toolbar' }, search), records); render();
  }
  async function renderResellerServices() {
    const [partners, catalogue, configured, report] = await Promise.all([resellers(), plans(), ctx.api('/reseller-services'), ctx.api('/service-distribution')]); if (!alive()) return;
    const rules = items(configured), editor = el('div', { class: 'svc-editor-host' }), detail = el('div', { class: 'svc-reseller-detail' }), list = el('div', { class: 'svc-reseller-list' }), search = el('input', { type: 'search', class: 'control', placeholder: 'Search resellers…', 'aria-label': 'Search resellers' });
    let selected = ctx.query.get('reseller_id') || partners[0]?.id || '';
    const partner = () => partners.find(row => row.id === selected);
    const cell = editable('/reseller-services', {
      getKey: row => JSON.stringify([row.reseller_id, row.plan_id]),
      save: (row, patch) => {
        const state = { ...row, ...patch };
        if (state.limit_mode === 'none' && patch.limit_value) throw new Error('Choose a fixed or percentage limit before setting its value.');
        if (state.limit_mode === 'fixed') integer(state.limit_value, 'User limit', 0, 10000000);
        if (state.limit_mode === 'percentage') portfolioPercent(state.limit_value);
        return row.id
          ? ctx.api(`/reseller-services/${encodeURIComponent(row.id)}`, { method: 'PATCH', body: patch })
          : ctx.api('/reseller-services', { method: 'POST', body: { reseller_id: row.reseller_id, plan_id: row.plan_id, ...patch } });
      }
    });
    const renderDetail = () => {
      const p = partner(); detail.replaceChildren();
      if (!p) { detail.append(el('p', { class: 'muted' }, 'Create a reseller to configure service prices and limits.')); return; }
      const assigned = rules.filter(row => row.reseller_id === selected), byPlan = new Map(assigned.map(row => [row.plan_id, row]));
      detail.append(el('div', { class: 'svc-toolbar' }, el('h2', { class: 'heading-6' }, p.name),
        ctx.admin ? ctx.help('Clear the reseller price to inherit the default. Turning on sales restores a blocked service. Existing invoices remain unchanged.', 'Reseller pricing') : null));
      detail.append(table(`${p.name} services`, ['Service', 'Default price', 'Reseller price', 'Price difference', 'Active users', 'Sales', 'Limit type', 'User limit', 'Actions'], catalogue.map(plan => {
        const row = byPlan.get(plan.id), blocked = Boolean(row?.deleted_at) || row?.enabled === false, effective = row?.effective_price_cents ?? plan.price_cents, code = row?.effective_currency || plan.currency;
        const active = (report.plans || []).find(r => r.plan_id === plan.id)?.resellers?.find(r => r.reseller_id === selected)?.active ?? 0;
        const limit = !row || row.limit_mode === 'none' ? 'No limit' : row.limit_mode === 'percentage' ? `${count(row.limit_value)}%` : count(row.limit_value);
        const assignment = row || { reseller_id: selected, plan_id: plan.id, price_cents: null, limit_mode: 'none', limit_value: 0, enabled: true };
        return [
          plan.name, money(plan.price_cents, plan.currency), cell(assignment, priceField('Reseller price', true), money(effective, code)),
          code === plan.currency ? money(effective - plan.price_cents, code) : 'Different currencies', count(active),
          cell(assignment, { ...enabledField, label: 'Allow sales and renewals', read: rule => !rule.deleted_at && Boolean(rule.enabled) }, tag(blocked ? 'Blocked' : row ? 'Configured' : 'Inherited', blocked ? 'warning' : 'success')),
          cell(assignment, selection('limit_mode', 'Limit type', [['none', 'No limit'], ['fixed', 'Fixed count'], ['percentage', 'Percentage']]), { none: 'None', fixed: 'Fixed', percentage: 'Percentage' }[assignment.limit_mode]),
          cell(assignment, { name: 'limit_value', label: 'User limit', type: 'number', required: true, min: 0, max: 10000000, step: 0.01 }, el('span', {}, limit, row?.limit_reached ? ' · reached' : '')),
          ctx.admin && row && !blocked ? button('Remove', () => confirmAction(editor, 'Remove service sale eligibility?', 'Existing paid access remains valid. New sales and renewals for this reseller and service will be blocked.', 'Block new sales', async () => { await ctx.api(`/reseller-services/${encodeURIComponent(row.id)}`, { method: 'DELETE' }); refresh(); }), 'small danger') : '—'
        ];
      })));
    };
    const listRows = el('div'); list.append(search, listRows);
    const renderList = () => { listRows.replaceChildren(...partners.filter(p => p.name.toLowerCase().includes(search.value.toLowerCase())).map(p => button(`${p.name} · ${count(p.subscriber_count)} users`, () => { selected = p.id; ctx.query.set('reseller_id', selected); renderList(); renderDetail(); }, p.id === selected ? 'primary' : 'quiet'))); };
    search.addEventListener('input', renderList); page('Service resellers'); app.append(editor, el('div', { class: 'svc-split' }, list, detail)); renderList(); renderDetail();
  }

  async function renderDistribution() {
    page('Service distribution');
    const [report, partners] = await Promise.all([ctx.api('/service-distribution'), ctx.admin ? resellers() : Promise.resolve([])]); if (!alive()) return;
    const state = { reseller_id: ctx.query.get('reseller_id') || '', status: ctx.query.get('status') || 'all' }, target = el('div');
    const filters = grid([{ key: 'reseller_id', label: 'Reseller', choices: [['', 'All resellers'], ...partners.map(p => [p.id, p.name])], disabled: !ctx.admin, change: () => render() }, { key: 'status', label: 'Subscriber status', choices: [['all', 'All'], ['active', 'Active'], ['expired', 'Expired']], change: () => render() }], state, ctx);
    const render = () => {
      const rows = (report.plans || []).map(plan => ({ ...plan, ...(state.reseller_id ? plan.resellers?.find(r => r.reseller_id === state.reseller_id) || { total: 0, active: 0, inactive: 0, expired: 0, online: 0 } : {}) }));
      const key = state.status === 'active' ? 'active' : state.status === 'expired' ? 'expired' : 'total', total = rows.reduce((sum, row) => sum + number(row[key]), 0), used = rows.filter(row => number(row[key]) > 0).length, most = [...rows].sort((a, b) => number(b[key]) - number(a[key]))[0];
      const bars = el('div', { class: 'svc-chart-bars', 'aria-label': 'Subscribers per service' }, rows.map(row => el('div', { class: 'svc-chart-row' }, el('span', {}, row.plan_name), el('progress', { class: 'svc-bar-track', max: Math.max(1, total), value: number(row[key]), 'aria-label': `${row.plan_name}: ${count(row[key])} subscribers` }), el('strong', {}, count(row[key])))));
      target.replaceChildren(summary([['Subscribers', count(total)], ['Services in use', count(used)], ['Most used service', number(most?.[key]) ? most.plan_name : '—']]), bars, table('Subscriber service distribution', ['Service', 'Users', 'Share', 'Active', 'Expired', 'Online'], rows.map(row => [row.plan_name, count(row[key]), total ? `${(number(row[key]) / total * 100).toFixed(1)}%` : '0%', count(row.active), count(row.expired), count(row.online)])), el('p', { class: 'caption-5 muted' }, `Updated ${date(report.generated_at)}`));
    };
    app.append(filters, target); render();
  }

  async function renderCounters() {
    const [records, catalogue] = await Promise.all([ctx.api('/counters'), plans()]); if (!alive()) return;
    const rows = items(records), editor = el('div', { class: 'svc-editor-host' });
    const add = () => inlineForm(editor, 'Add named counter', [{ key: 'name', label: 'Counter name', required: true, maxlength: 120 }, { key: 'action', label: 'Action', choices: [['statistics', 'Statistics only'], ['bypass', 'Quota bypass']] }, { key: 'free_percent', label: 'Free traffic (%)', type: 'number', min: 0, max: 100, step: 1, required: true }, { key: 'plan_ids', label: 'Services', choices: catalogue.map(p => [p.id, p.name]), multiple: true, full: true, help: 'No selection applies the counter to all services.' }, { key: 'subnets', label: 'Subnets', textarea: true, full: true, help: 'One IPv4 or IPv6 CIDR per line. Statistics can overlap; quota exemptions are applied only once per flow.' }, { key: 'enabled', label: 'Enabled', type: 'checkbox' }], { name: '', action: 'statistics', free_percent: 0, plan_ids: [], subnets: '', enabled: true }, 'Save counter', async state => { await ctx.api('/counters', { method: 'POST', body: { name: state.name, action: state.action, free_percent: integer(state.free_percent, 'Free percentage', 0, 100), plan_ids: state.plan_ids, subnets: asLines(state.subnets), enabled: Boolean(state.enabled) } }); refresh(); }, 'Statistics measures matching accepted flows. Bypass exempts the selected share of matching traffic for the selected services. Overlaps never double exempt traffic.');
    page('Named counters', ctx.admin ? [button('Add counter', add, 'primary')] : []);
    const cell = editable('/counters');
    app.append(editor, table('Named traffic counters', ['Name', 'Action', 'Free traffic', 'Services', 'Subnets', 'Enabled', 'Actions'], rows.map(row => [
      cell(row, nameField, row.name),
      cell(row, selection('action', 'Action', [['statistics', 'Statistics only'], ['bypass', 'Quota bypass']]), row.action === 'bypass' ? 'Quota bypass' : 'Statistics'),
      cell(row, { name: 'free_percent', label: 'Free traffic (%)', type: 'number', min: 0, max: 100, step: 1, required: true }, `${count(row.free_percent)}%`),
      cell(row, serviceSelection(catalogue), row.plan_ids?.length ? count(row.plan_ids.length) : 'All'),
      cell(row, subnetsField, (row.subnets || []).join(', ') || 'None'),
      cell(row, enabledField, tag(row.enabled ? 'Enabled' : 'Disabled', row.enabled ? 'success' : '')),
      ctx.admin ? button('Remove', () => confirmAction(editor, 'Remove named counter?', 'Historic usage remains recorded. Future flows will no longer match this counter.', 'Remove counter', async () => { await ctx.api(`/counters/${encodeURIComponent(row.id)}`, { method: 'DELETE' }); refresh(); }), 'small danger') : '—'
    ])));
    usageSection('/counters', rows, 'counter');
  }

  async function renderTrafficQueues() {
    const records = await ctx.api('/traffic-queues'); if (!alive()) return;
    const rows = items(records), editor = el('div', { class: 'svc-editor-host' });
    const add = () => inlineForm(editor, 'Add traffic statistics line', [{ key: 'name', label: 'Name', required: true, maxlength: 120 }, { key: 'subnets', label: 'Subnets', textarea: true, full: true, help: 'One CIDR per line. These classify accepted traffic for statistics without exempting quota.' }], { name: '', subnets: '' }, 'Save statistics line', async state => { if (['download', 'upload', 'ping'].includes(state.name.trim().toLowerCase())) throw new Error('Download, Upload and Ping are reserved names. Choose another name.'); await ctx.api('/traffic-queues', { method: 'POST', body: { name: state.name, subnets: asLines(state.subnets) } }); refresh(); }, 'Traffic Queues are named subnet statistics, not NAS queue disciplines. Download, Upload and Ping are reserved names. These records do not configure Linux shaping or send probes.');
    page('Traffic queues', ctx.admin ? [button('Add statistics line', add, 'primary')] : []);
    const cell = editable('/traffic-queues');
    app.append(editor, table('Named traffic statistics', ['Name', 'Subnets', 'Actions'], rows.map(row => [
      cell(row, nameField, row.name), cell(row, subnetsField, (row.subnets || []).join(', ') || 'None'),
      ctx.admin ? button('Remove', () => confirmAction(editor, 'Remove statistics line?', 'Historic traffic statistics are retained.', 'Remove line', async () => { await ctx.api(`/traffic-queues/${encodeURIComponent(row.id)}`, { method: 'DELETE' }); refresh(); }), 'small danger') : '—'
    ])));
    usageSection('/traffic-queues', rows, 'queue');
  }

  async function renderBandwidthRules() {
    const [records, catalogue, partners] = await Promise.all([ctx.api('/bandwidth-rules'), plans(), resellers()]); if (!alive()) return;
    const rows = items(records), editor = el('div', { class: 'svc-editor-host' });
    const edit = row => {
      const state = { name: row?.name || '', enabled: row?.enabled ?? true, download_only: row?.download_only ?? true, start_time: row?.start_time || '00:00', end_time: row?.end_time || '23:59', timezone: row?.timezone || ctx.settings.timezone, days: row?.days || [0, 1, 2, 3, 4, 5, 6], mode: row?.mode || 'percent', percent: row?.percent ?? 100, download_kbps: row?.download_kbps ?? 1000, upload_kbps: row?.upload_kbps ?? 1000, plan_ids: row?.plan_ids || [], excluded_reseller_ids: row?.excluded_reseller_ids || [], overrides: clone(row?.overrides || []), custom_attributes: (row?.custom_attributes || []).map(a => a.value).join('\n') };
      const form = el('form', { novalidate: true }), error = errorNode(), save = el('button', { type: 'submit', class: 'btn primary' }, 'Save bandwidth rule');
      const overrides = el('div'), overrideList = el('div');
      const renderOverrides = () => overrideList.replaceChildren(table('Service and FUP overrides', ['Service', 'Profile', 'Rate change', 'Actions'], state.overrides.map((r, index) => [catalogue.find(p => p.id === r.plan_id)?.name || 'Deleted service', Number(r.level) ? `FUP ${r.level}` : 'Base', r.percent !== undefined ? `${r.percent}%` : `${count(r.download_kbps)} / ${count(r.upload_kbps)} Kbit/s`, button('Remove', () => { state.overrides.splice(index, 1); renderOverrides(); }, 'small danger')])));
      const addOverride = () => { const s = { plan_id: catalogue[0]?.id || '', level: '0', percent: state.percent, download_kbps: state.download_kbps, upload_kbps: state.upload_kbps }, container = el('div');
        const controls = grid([{ key: 'plan_id', label: 'Override service', required: true, choices: catalogue.map(p => [p.id, p.name]) }, { key: 'level', label: 'Profile level', type: 'number', min: 0, max: 1000, step: 1, required: true, help: '0 selects the base profile. Other values must match an existing FUP level on the selected service.' }, ...(state.mode === 'percent' ? [{ key: 'percent', label: 'Override percentage', type: 'number', min: 1, max: 1000, step: 1, required: true }] : [{ key: 'download_kbps', label: 'Override download (Kbit/s)', type: 'number', min: 64, max: 1000000, step: 1, required: true }, { key: 'upload_kbps', label: 'Override upload (Kbit/s)', type: 'number', min: 1, max: 1000000, step: 1, required: true }])], s, ctx);
        const err = errorNode(); container.append(controls, err, el('div', { class: 'svc-actions' }, button('Add override', () => { if (!validForm(container)) return; try { const level = integer(s.level, 'Profile level', 0, 1000); if (state.overrides.some(r => r.plan_id === s.plan_id && Number(r.level) === level)) throw new Error('This service and profile already has an override. Remove it before adding a replacement.'); state.overrides.push({ plan_id: s.plan_id, level, ...(state.mode === 'percent' ? { percent: integer(s.percent, 'Override percentage', 1, 1000) } : { download_kbps: integer(s.download_kbps, 'Override download', 64, 1000000), upload_kbps: integer(s.upload_kbps, 'Override upload', 1, 1000000) }) }); container.remove(); renderOverrides(); } catch (failure) { showError(err, failure); } }), button('Cancel', () => container.remove()))); overrides.append(container); };
      overrides.append(el('h3', { class: 'title-3' }, 'Service and FUP level overrides'), overrideList, button('Add override', addOverride)); renderOverrides();
      form.append(grid([{ key: 'name', label: 'Rule name', required: true, maxlength: 120 }, { key: 'enabled', label: 'Enabled', type: 'checkbox' }, { key: 'download_only', label: 'Download only', type: 'checkbox' }, { key: 'start_time', label: 'Start time', type: 'time', required: true }, { key: 'end_time', label: 'End time', type: 'time', required: true }, { key: 'timezone', label: 'Schedule timezone', required: true }, { key: 'mode', label: 'Speed change mode', choices: [['percent', 'Percentage of current profile'], ['fixed', 'Fixed rates']] }, { key: 'percent', label: 'Rate percentage', type: 'number', min: 1, max: 1000, step: 1 }, { key: 'download_kbps', label: 'Fixed download (Kbit/s)', type: 'number', min: 64, max: 1000000, step: 1 }, { key: 'upload_kbps', label: 'Fixed upload (Kbit/s)', type: 'number', min: 1, max: 1000000, step: 1 }, { key: 'plan_ids', label: 'Apply to services', choices: catalogue.map(p => [p.id, p.name]), multiple: true, full: true, help: 'No selection applies to all services.' }, { key: 'excluded_reseller_ids', label: 'Excluded resellers', choices: partners.map(p => [p.id, p.name]), multiple: true, full: true }], state, ctx), el('p', { class: 'title-4' }, 'Days when the window starts'), daysControl(state), overrides, grid([{ key: 'custom_attributes', label: 'Ordered Cisco attributes', textarea: true, full: true, help: 'One validated Cisco AVPair per line. Unsupported or incompatible policies are rejected before saving.' }], state, ctx), error, el('div', { class: 'svc-actions form-actions' }, save, button('Cancel', () => editor.replaceChildren())));
      form.addEventListener('submit', async event => { event.preventDefault(); if (!validForm(form) || !readyForAction()) return; save.disabled = true; save.ariaBusy = 'true'; error.hidden = true; try {
        const overrides = state.overrides;
        await ctx.api(`/bandwidth-rules${row ? '/' + encodeURIComponent(row.id) : ''}`, { method: row ? 'PATCH' : 'POST', body: { name: state.name, enabled: Boolean(state.enabled), download_only: Boolean(state.download_only), start_time: state.start_time, end_time: state.end_time, timezone: state.timezone, days: state.days, mode: state.mode, percent: integer(state.percent, 'Rate percentage', 1, 1000), download_kbps: integer(state.download_kbps, 'Fixed download', 64, 1000000), upload_kbps: integer(state.upload_kbps, 'Fixed upload', 1, 1000000), plan_ids: state.plan_ids, excluded_reseller_ids: state.excluded_reseller_ids, overrides, custom_attributes: String(state.custom_attributes).split(/\r?\n/).filter(line => line.trim()).map(value => ({ name: 'Cisco-AVPair', value })), ...(row?.revision !== undefined ? { revision: row.revision } : {}) } }); ctx.toast('Bandwidth rule saved. Applicable session policies will reconcile.'); refresh();
      } catch (failure) { showError(error, failure); save.disabled = false; } finally { save.ariaBusy = null; } });
      editor.replaceChildren(section(row ? 'Edit bandwidth adjustment' : 'Add bandwidth adjustment', form, ctx, 'Enabled overlapping rules apply in creation order. A window crossing midnight belongs to its starting weekday. Matching rules use supported RADIUS attributes and acknowledged CoA; unlimited groups remain unlimited.'));
    };
    page('Bandwidth adjustments', ctx.admin ? [button('Add rule', () => edit(), 'primary')] : []);
    const cell = editable('/bandwidth-rules');
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const fields = [
      nameField, { name: 'start_time', label: 'Start', type: 'time', required: true }, { name: 'end_time', label: 'End', type: 'time', required: true },
      { name: 'timezone', label: 'Timezone', required: true },
      { ...selection('days', 'Days', days.map((label, index) => [String(index), label]), true), required: true,
        read: row => row.days.map(String), parse: values => values.map(Number), display: row => row.days.map(day => days[day]).join(', ') },
      selection('mode', 'Mode', [['percent', 'Percentage'], ['fixed', 'Fixed rates']]),
      { name: 'percent', label: 'Rate (%)', type: 'number', min: 1, max: 1000, step: 1, required: true },
      { name: 'download_kbps', label: 'Down (Kbit/s)', type: 'number', min: 64, max: 1000000, step: 1, required: true },
      { name: 'upload_kbps', label: 'Up (Kbit/s)', type: 'number', min: 1, max: 1000000, step: 1, required: true },
      { name: 'download_only', label: 'Download only', type: 'checkbox', display: row => row.download_only ? 'Yes' : 'No' },
      { ...enabledField, display: row => tag(row.enabled ? 'Enabled' : 'Disabled', row.enabled ? 'success' : '') },
      { ...serviceSelection(catalogue), display: row => row.plan_ids.length ? count(row.plan_ids.length) : 'All' },
      { ...selection('excluded_reseller_ids', 'Excluded resellers', partners.map(r => [r.id, r.name]), true), display: row => count(row.excluded_reseller_ids.length) },
      { name: 'custom_attributes', label: 'Cisco attributes', type: 'textarea', read: row => row.custom_attributes.map(a => a.value).join('\n'),
        parse: value => value.split(/\r?\n/).filter(line => line.trim()).map(value => ({ name: 'Cisco-AVPair', value })), display: row => count(row.custom_attributes.length) }
    ];
    app.append(editor, table('Scheduled bandwidth adjustments', [...fields.map(field => field.label), 'Overrides', 'Actions'], rows.map(row => [
      ...fields.map(field => cell(row, field, field.display ? field.display(row) : row[field.name])),
      ctx.admin ? button(`${count(row.overrides.length)} overrides`, () => edit(row), 'small') : count(row.overrides.length),
      ctx.admin ? button('Remove', () => confirmAction(editor, 'Remove bandwidth adjustment?', 'Matching active sessions will reconcile back to their remaining policy rules.', 'Remove rule', async () => { await ctx.api(`/bandwidth-rules/${encodeURIComponent(row.id)}`, { method: 'DELETE' }); refresh(); }), 'small danger') : '—'
    ])));
  }
  async function renderServiceEditor() {
    if (!ctx.admin && ctx.route === 'service-add') throw new Error('Full administrator access is required to create a service.');
    const catalogue = await plans(); if (!alive()) return;
    const templates = catalogue.filter(row => row.service_settings?.base);
    const editing = ctx.route === 'service-edit', selectedTemplate = ctx.query.get('template') || templates[0]?.id || '', original = editing ? catalogue.find(row => row.id === routeId()) : templates.find(row => row.id === selectedTemplate);
    if (editing && !original) throw new Error('This service could not be found.');
    if (!original) {
      page('Add service', [link('List services', 'services')]);
      const target = el('div'); app.append(target);
      inlineForm(target, 'Create service', [{ key: 'name', label: 'Service name', required: true, maxlength: 160 }, { key: 'price', label: 'Prepaid price', type: 'number', min: 0, max: 10000000, step: 0.01, required: true }], { name: '', price: '' }, 'Create service', async state => { const saved = await ctx.api('/services', { method: 'POST', body: { name: state.name, price_cents: cents(state.price), currency: billingCurrency() } }); navigate('service-edit', { id: saved.id }); }, 'Creates a complete compatible group profile. Configure the resulting service before assigning subscribers.'); return;
    }
    const key = editing ? original.id : `new:${original.id}`;
    let cache = draftCache.get(key);
    if (!cache || (!cache.dirty && cache.draft.base.edit_revision !== original.edit_revision)) {
      cache = { draft: createDraft(original), dirty: false, extras: null, extraDraft: null, monthlyDraft: null }; if (!editing) { cache.draft.fields.name = ''; cache.draft.fields.currency = billingCurrency(); } else cache.draft.fields.currency ||= billingCurrency(); draftCache.set(key, cache);
    }
    const [extras, counters] = await Promise.all([editing ? ctx.api(`/plans/${encodeURIComponent(original.id)}/extras`) : Promise.resolve(null), ctx.admin ? ctx.api('/counters') : Promise.resolve([])]); if (!alive()) return;
    if (!cache.extras && extras) { cache.extras = clone(extras); cache.extraDraft = clone(extras.settings); }
    const draft = cache.draft, bindings = [], saveButtons = [], coreError = errorNode(), info = el('div'), quota = el('div'), aside = el('aside', { class: 'svc-preview' }), infoMain = el('div', { class: 'svc-editor-main' }), daily = el('div'), month = el('div'), freeTime = el('div'), refills = el('div'), dailyCounter = el('div');
    let outerTabs, quotaTabs, saving = false;
    const title = editing ? `Edit service · ${original.name}` : 'Add service';
    page(title, [link('List services', 'services'), button('Table editor', () => ctx.openBulk ? ctx.openBulk() : navigate('plans'))]);
    const infoContent = el('div', { class: 'svc-editor-layout' }, infoMain, aside); info.append(infoContent);
    const mark = () => { cache.dirty = true; renderPreview(); };
    function coreField(spec, target, path) {
      const part = field({ ...spec, disabled: !ctx.admin || spec.disabled, change: (value, input) => { spec.change?.(value, input); mark(); } }, target, ctx);
      part.input.setAttribute('data-core-field', path); bindings.push({ path, input: part.input, read: () => target[spec.key] }); return part.wrapper;
    }
    function syncBindings(registry = bindings) {
      for (const binding of registry) if (binding.input !== document.activeElement) { const value = binding.read(); if (binding.input.type === 'checkbox') binding.input.checked = Boolean(value); else binding.input.value = value ?? ''; }
    }
    function revealCoreFailure(failure) {
      showError(coreError, failure);
      const connected = bindings.filter(item => item.input.isConnected);
      const binding = (failure.input ? connected.find(item => item.input === failure.input) : null) || connected.find(item => item.path === failure.field && (failure.field?.endsWith('.custom') ? item.input.tagName === 'TEXTAREA' : true)) || (failure.field?.startsWith('stages.') ? connected.find(item => item.path === failure.field.split('.').slice(0, 2).join('.') + '.custom' && item.input.tagName === 'TEXTAREA') : null);
      if (binding) { outerTabs.reveal(binding.input); quotaTabs.reveal(binding.input); for (let d = binding.input.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true; binding.input.scrollIntoView({ block: 'center', behavior: 'instant' }); binding.input.focus({ preventScroll: true }); }
    }
    async function saveCore() {
      if (saving || !ctx.admin) return;
      let payload;
      try {
        const invalid = bindings.find(item => item.input.isConnected && !item.input.disabled && item.input.matches('input:invalid,select:invalid,textarea:invalid'));
        if (invalid) throw Object.assign(new Error('Check the highlighted service setting.'), { field: invalid.path, input: invalid.input });
        payload = buildPayload(draft);
      } catch (failure) { revealCoreFailure(failure); return; }
      coreError.hidden = true; saving = true; saveButtons.forEach(b => { b.disabled = true; b.ariaBusy = 'true'; b.textContent = 'Saving…'; });
      try {
        const saved = await ctx.api(editing ? `/plans/${encodeURIComponent(original.id)}` : '/services', { method: editing ? 'PATCH' : 'POST', body: editing ? payload : { template_plan_id: original.id, name: payload.name, price_cents: payload.price_cents, currency: payload.currency, ...(payload.service_settings ? { service_settings: payload.service_settings } : {}) } });
        if (!editing) { draftCache.delete(key); ctx.toast('Service created.'); navigate('service-edit', { id: saved.id }); return; }
        draft.base = clone(saved); cache.dirty = false;
        Object.assign(draft.fields, { name: saved.name, price: String(saved.price_cents / 100), currency: saved.currency });
        for (const stage of draft.stages.slice(1)) { const canonical = saved.service_settings?.daily_fup.find(item => item.level === Number(stage.level)); if (canonical) { stage.source_id = canonical.source_id; if (canonical.local) stage.local = true; } }
        syncBindings(); renderPreview(); ctx.toast('Service saved. Issued invoices retain their original terms.');
      } catch (failure) { revealCoreFailure(failure); if (failure.status === 409 || failure.statusCode === 409) coreError.append(button('Reload saved service', reloadCore, 'small')); }
      finally { saving = false; saveButtons.forEach(b => { b.disabled = false; b.ariaBusy = null; b.textContent = editing ? 'Save service' : 'Create service'; }); }
    }
    const saveAction = () => { const control = button(editing ? 'Save service' : 'Create service', saveCore, 'primary'); control.disabled = !ctx.admin; saveButtons.push(control); return control; };
    async function reloadCore() { try { const saved = items(await ctx.api('/plans')).find(p => p.id === original.id); if (!saved) throw new Error('This service no longer exists.'); cache.draft = createDraft(saved); cache.dirty = false; refresh(); } catch (failure) { showError(coreError, failure); } }
    const periodChoices = draft.imported ? [['month', 'Calendar months'], ['day', 'Days']] : [['day', 'Days']];
    infoMain.append(section('Service information', el('div', { class: 'svc-form-grid' }, coreField({ key: 'name', label: 'Service name', required: true, maxlength: 160 }, draft.fields, 'fields.name'), coreField({ key: 'price', label: 'Default prepaid price', type: 'number', min: 0, max: 10000000, step: 0.01, required: true }, draft.fields, 'fields.price'), coreField({ key: 'unit', label: 'Service period unit', choices: periodChoices }, draft.fields, 'fields.unit'), coreField({ key: 'period', label: 'Service period length', type: 'number', min: 1, max: draft.imported ? 3660 : 366, required: true }, draft.fields, 'fields.period')), ctx, 'Enter the full-period price. For monthly plans, check Preferences > Billing cycle for the renewal date and first-period proration. Existing invoices keep their original terms.'));

    function profileEditor(stage, index, label, onDirty = mark, registry = bindings) {
      const host = el('div', { class: 'svc-profile-editor' }), direct = (spec, key) => {
        const part = field({ ...spec, key, disabled: !ctx.admin || spec.disabled, change: () => onDirty() }, stage, ctx);
        registry.push({ path: `stages.${index}.${key}`, input: part.input, read: () => stage[key] }); return part.wrapper;
      };
      const basics = el('div', { class: 'svc-form-grid' }, direct({ label: `${label} download (Kbit/s)`, type: 'number', required: true, min: draft.imported ? 64 : 1, max: draft.imported ? 1000000 : 100000000 }, 'download_kbps'), draft.imported ? el('div', { class: 'svc-field' }, el('span', { class: 'title-4' }, `${label} upload`), el('span', {}, 'Unlimited'), ctx.help('The installed split shaper requires unlimited upload.', `${label} upload`)) : direct({ label: `${label} upload (Kbit/s)`, type: 'number', required: true, min: 1, max: 100000000 }, 'upload_kbps'));
      if (draft.imported) for (const [key, title, max] of [['framed_pool', 'Address pool', 253], ['dns_primary', 'Primary DNS', 80], ['dns_secondary', 'Secondary DNS', 80]]) basics.append(direct({ label: `${label} ${title.toLowerCase()}`, maxlength: max, help: key === 'framed_pool' ? 'Use an existing NAS pool name exactly, including spaces. Blank clears the service attribute.' : 'Use a numeric IPv4 address. Blank clears the service attribute.' }, key));
      host.append(basics);
      if (!draft.imported) return host;
      const advanced = el('details', { class: 'svc-advanced' }, el('summary', {}, 'Advanced traffic settings'));
      host.append(advanced);
      const qosRegistry = [], rawHost = el('div');
      const sync = origin => { for (const binding of qosRegistry) if (binding.input !== origin && binding.input !== document.activeElement) { const value = binding.read(); if (binding.input.type === 'checkbox') binding.input.checked = Boolean(value); else binding.input.value = value ?? ''; } };
      const wire = value => /^(\d+)k$/.exec(String(value || ''))?.[1] || '';
      function control(name, read, write, spec = {}) {
        const state = { value: read() }, part = field({ key: 'value', label: name, ...spec, disabled: !ctx.admin, change: (value, input) => { write(value); sync(input); onDirty(); } }, state, ctx);
        part.input.setAttribute('aria-label', name);
        const binding = { input: part.input, read }; qosRegistry.push(binding); registry.push({ path: `stages.${index}.custom`, ...binding }); return part.input;
      }
      advanced.append(table(`${label} traffic groups`, ['Group', 'Speed (Kbit/s)', 'Flow cap (Kbit/s)', 'Queue'], SERVICE_GROUPS.map(([name, id]) => {
        const read = kind => { const map = parseQos(stage)[kind]; return map.get(groupKey(map, name, id)); };
        const write = (family, kind, value) => { const map = parseQos(stage)[kind]; setQosEntry(stage, family, groupKey(map, name, id), value); };
        return [name, control(`${label} ${name} speed`, () => wire(read('groups')), value => write('QOS', 'groups', `${value}k`), { type: 'number', min: name === 'Unlimited' ? 0 : 64, max: 1000000, required: true }), control(`${label} ${name} flow cap`, () => wire(read('flows')), value => write('QOS-FLOW', 'flows', value === '' ? '' : `${value}k`), { type: 'number', min: 64, max: 1000000 }), control(`${label} ${name} queue`, () => read('queues') || '', value => write('QOS-QUEUE', 'queues', value), { choices: [['', 'NAS default'], ['fq_codel', 'fq_codel'], ['cake', 'cake']] })];
      })));
      const categories = el('div', { class: 'svc-form-grid' });
      for (const [family, title] of [['CDN', 'CDN'], ['INTERNATIONAL', 'International']]) {
        const category = () => parseQos(stage).categories.get(family);
        const enabled = control(`${label} ${title} shared limit`, () => Boolean(category()?.total), checked => { if (!checked) removeQosFamilies(stage, [`QOS-${family}`, `QOS-${family}-MEMBERS`]); else setQosEntry(stage, `QOS-${family}`, 'total', `${stage.download_kbps}k`); }, { type: 'checkbox' });
        const total = control(`${label} ${title} shared speed`, () => wire(category()?.total), value => setQosEntry(stage, `QOS-${family}`, 'total', `${value}k`), { type: 'number', min: 64, max: 1000000 });
        const members = el('div', { class: 'svc-checks' }, SERVICE_GROUPS.map(([name, id]) => {
          const input = control(`${label} ${title} member ${name}`, () => (category()?.members || []).some(member => member === name || member === String(id)), checked => { const key = (category()?.members || []).includes(String(id)) ? String(id) : name; setQosEntry(stage, `QOS-${family}-MEMBERS`, key, checked ? '1' : ''); }, { type: 'checkbox' });
          return el('label', {}, input, el('span', {}, name));
        }));
        categories.append(el('div', { class: 'svc-field svc-full' }, el('h3', { class: 'title-3' }, `${title} shared category`), el('label', { class: 'svc-checkbox-row' }, enabled, 'Enabled'), el('label', {}, 'Shared speed (Kbit/s)', total), members));
      }
      advanced.append(categories);
      const rawControl = control(`${label} ordered Cisco attributes`, () => getCustomText(stage), text => setCustomText(stage, text), { textarea: true, rows: 6, help: 'One Cisco AVPair per line in transmitted order. Structured controls and raw attributes remain synchronized.' });
      rawHost.append(el('div', { class: 'field-label-line' }, el('label', { for: rawControl.id }, 'Ordered Cisco attributes'), ctx.help('One Cisco AVPair per line in transmitted order. Structured controls and raw attributes remain synchronized.', `${label} ordered Cisco attributes`)), rawControl); advanced.append(rawHost); return host;
    }
    infoMain.append(section('Base profile', profileEditor(draft.stages[0], 0, 'Base profile'), ctx, 'Network default changes reconnect affected active sessions. Shaping changes use supported RADIUS attributes and acknowledged CoA. Unsupported burst and legacy special-application fields are not active controls.'));
    if (!editing) {
      const templateState = { template: original.id };
      aside.append(section('Service template', grid([{ key: 'template', label: 'Copy settings from', choices: templates.map(p => [p.id, p.name]), change: value => navigate('service-add', { template: value }) }], templateState, ctx), ctx, 'The new service gets an independent complete group profile. Existing service definitions remain unchanged.'));
    }
    const preview = el('div'), actions = el('div', { class: 'svc-actions' });
    aside.append(section('Service preview', preview, ctx), actions);
    function renderPreview() { preview.replaceChildren(el('p', { class: 'title-3' }, draft.fields.name || 'New service'), el('p', {}, `${rate(draft.stages[0].download_kbps)} down · ${draft.imported ? 'Unlimited' : rate(draft.stages[0].upload_kbps)} up`), el('p', {}, `${money(Number(draft.fields.price || 0) * 100, draft.fields.currency || billingCurrency())} / ${draft.fields.period || '—'} ${draft.fields.unit === 'month' ? 'calendar month(s)' : 'day(s)'}`), el('p', { class: 'caption-5 muted' }, cache.dirty ? 'Unsaved service changes' : 'Current saved service')); }
    actions.append(...[saveAction(), ctx.admin && editing ? button('Revert service changes', reloadCore) : null, ctx.admin ? button('Price adjustment', () => openPriceAdjustment()) : null, button('Custom attributes', () => { outerTabs.activate('info'); const input = $('.svc-profile-editor textarea', infoMain); if (input?.closest('details')) input.closest('details').open = true; input?.focus(); }), button('Time quota', () => openTimeQuota())].filter(Boolean));
    const sidePanel = el('div'); aside.append(sidePanel);
    function openPriceAdjustment() {
      if (!editing) { sidePanel.replaceChildren(el('p', { class: 'caption-2 muted' }, 'Create this service before adjusting reseller prices.')); return; }
      inlineForm(sidePanel, 'Price adjustment', [{ key: 'mode', label: 'Resellers', choices: [['existing', 'Adjust configured resellers'], ['unassigned', 'Assign to unconfigured resellers']] }, { key: 'amount', label: 'Price adjustment', type: 'number', step: 0.01, required: true, help: 'Use a positive or negative amount in this service currency. Existing issued invoices remain unchanged.' }], { mode: 'existing', amount: '0' }, 'Apply price adjustment', async state => { await ctx.api('/reseller-services/adjust-prices', { method: 'POST', body: { mode: state.mode, plan_ids: [original.id], amount_cents: signedCents(state.amount) } }); ctx.toast('Reseller prices adjusted for future invoices.'); sidePanel.replaceChildren(link('View reseller services', 'service-resellers', { plan_id: original.id })); });
    }
    const extraPath = editing ? `/plans/${encodeURIComponent(original.id)}/extras` : '';
    async function persistExtra(key, value) {
      if (!editing || !cache.extras || !ctx.admin) throw new Error('A saved service and full administrator access are required.');
      const result = await ctx.api(extraPath, { method: 'PATCH', body: {
        revision: cache.extras.revision, settings: { ...clone(cache.extras.settings), [key]: value }
      } });
      cache.extras = clone(result);
      if (cache.extraDraft[key] && !Array.isArray(cache.extraDraft[key])) Object.assign(cache.extraDraft[key], clone(result.settings[key]));
      else cache.extraDraft[key] = clone(result.settings[key]);
    }
    function policyTable(key, getKey, list, render) {
      list.replaceChildren();
      return editable(extraPath, {
        getKey, refresh: render,
        saveAll: entries => {
          const patches = new Map(entries.map(({ row, patch }) => [getKey(row), patch]));
          const next = cache.extraDraft[key].map(row => ({ ...row, ...patches.get(getKey(row)) }));
          return persistExtra(key, next);
        }
      }, list);
    }
    async function saveExtra(key, value, save, error) {
      if (!editing || !cache.extras || !ctx.admin) return;
      error.hidden = true; save.disabled = true; save.ariaBusy = 'true';
      try { await persistExtra(key, value); ctx.toast('Service policy saved.'); }
      catch (failure) { showError(error, failure); if (failure.status === 409 || failure.statusCode === 409) error.append(button('Reload saved policy', () => reloadExtra(key, error), 'small')); }
      finally { save.disabled = false; save.ariaBusy = null; }
    }
    async function reloadExtra(key, error) { try { const latest = await ctx.api(`/plans/${encodeURIComponent(original.id)}/extras`); cache.extras = clone(latest); cache.extraDraft[key] = clone(latest.settings[key]); if (key === 'monthly_fup') cache.monthlyDraft = null; refresh(); } catch (failure) { showError(error, failure); } }
    function extraForm(target, title, key, specs, state, serialize = value => value, extraContent, helpText) {
      const form = el('form', { novalidate: true }), error = errorNode(), save = el('button', { type: 'submit', class: 'btn primary', disabled: !ctx.admin || !editing }, 'Save policy');
      form.append(grid(specs.map(spec => ({ ...spec, disabled: !ctx.admin || spec.disabled })), state, ctx));
      if (extraContent) form.append(extraContent);
      form.append(error, el('div', { class: 'svc-actions form-actions' }, save, ctx.admin && editing ? button('Revert policy changes', () => reloadExtra(key, error)) : null));
      form.addEventListener('submit', async event => { event.preventDefault(); if (!validForm(form)) return; try { await saveExtra(key, serialize(state), save, error); } catch (failure) { showError(error, failure); } });
      target.append(section(title, form, ctx, helpText)); return { form, error, save };
    }
    function requireExisting(target) { if (editing) return false; target.append(el('p', { class: 'caption-2 muted' }, 'Create the service before configuring this policy.')); return true; }
    function openTimeQuota() {
      if (requireExisting(sidePanel)) return;
      sidePanel.replaceChildren();
      const state = cache.extraDraft.time_quota || (cache.extraDraft.time_quota = { mode: 'disabled', daily_minutes: 0 });
      extraForm(sidePanel, 'Daily time quota', 'time_quota', [{ key: 'mode', label: 'Time quota mode', choices: [['disabled', 'Disabled'], ['static', 'Static daily minutes']] }, { key: 'daily_minutes', label: 'Daily minutes', type: 'number', min: 0, max: 1440, step: 1, required: true }], state, s => ({ mode: s.mode, daily_minutes: s.mode === 'disabled' ? 0 : integer(s.daily_minutes, 'Daily minutes', 0, 1440) }), null, 'Static minutes apply each policy day; 0 is unlimited. Dynamic time quotas are unavailable with the current compatible access policy; no dynamic algorithm is inferred.');
    }
    const dailyList = el('div');
    daily.append(section('Daily quota', el('div', { class: 'svc-form-grid' }, !draft.imported ? el('p', {}, 'Manual allowance unit: GiB') : null, el('p', {}, `Daily reset timezone: ${dailyResetTimezone()}`)), ctx), dailyList);
    const renderDaily = () => {
      dailyList.replaceChildren();
      draft.stages.slice(1).forEach((stage, at) => {
        const index = at + 1, content = el('div'), label = `Daily FUP level ${stage.level}`;
        content.append(el('div', { class: 'svc-form-grid' }, draft.imported ? coreField({ key: 'level', label: 'FUP level number', type: 'number', min: 1, max: 1000, required: true }, stage, `stages.${index}.level`) : null, coreField({ key: 'threshold_mb', label: `Daily threshold (${draft.imported ? 'MB' : 'GiB'})`, type: 'number', min: draft.imported ? 0.000001 : 0, step: 'any', required: true }, stage, `stages.${index}.threshold_mb`)), profileEditor(stage, index, label));
        const panel = section(label, content, ctx);
        if (draft.imported && ctx.admin) panel.querySelector('.svc-section-head').append(button('Remove level', () => { removeFup(draft, index); mark(); renderDaily(); }, 'small danger'));
        dailyList.append(panel);
      });
      if (draft.imported && ctx.admin) dailyList.append(button('Add FUP level', () => { const next = addFup(draft); mark(); renderDaily(); const path = `stages.${draft.stages.indexOf(next)}.threshold_mb`; bindings.find(item => item.input.isConnected && item.path === path)?.input.focus(); }));
    };
    renderDaily(); daily.append(el('div', { class: 'svc-actions form-actions' }, saveAction()));
    const defaultExtras = { monthly_fup: { enabled: false, threshold_gb: 100, profile: null }, free_time: { enabled: false, start_time: '00:00', end_time: '23:59', days: [0, 1, 2, 3, 4, 5, 6], timezone: ctx.settings.timezone, download_percent: 100, upload_percent: 100 }, refills: [], daily_counters: [], time_quota: { mode: 'disabled', daily_minutes: 0 } };
    if (!cache.extraDraft) cache.extraDraft = clone(defaultExtras);
    for (const [name, value] of Object.entries(defaultExtras)) if (cache.extraDraft[name] === undefined) cache.extraDraft[name] = clone(value);
    if (!requireExisting(month)) {
      const state = cache.extraDraft.monthly_fup;
      if (!cache.monthlyDraft) {
        cache.monthlyDraft = createDraft(draft.base);
        const target = cache.monthlyDraft.stages[0], profile = state.profile;
        if (profile) { for (const key of ['download_kbps', 'upload_kbps', 'framed_pool', 'dns_primary', 'dns_secondary', 'address_list', 'international_kbps']) if (profile[key] !== undefined) target[key] = String(profile[key]); if (profile.custom) target.custom = clone(profile.custom); }
      }
      const monthlyBindings = [], profile = profileEditor(cache.monthlyDraft.stages[0], 0, 'Monthly FUP', () => {}, monthlyBindings);
      extraForm(month, 'Monthly FUP', 'monthly_fup', [{ key: 'enabled', label: 'Monthly FUP enabled', type: 'checkbox' }, { key: 'threshold_gb', label: 'Monthly threshold (GB)', type: 'number', min: 0, step: 'any', required: true }], state, s => { let p; if (draft.imported) { const check = clone(cache.monthlyDraft); check.stages = check.stages.slice(0, 1); p = buildPayload(check).service_settings.base; } else { const p0 = cache.monthlyDraft.stages[0]; p = { download_kbps: integer(p0.download_kbps, 'Monthly download', 1, 100000000), upload_kbps: integer(p0.upload_kbps, 'Monthly upload', 1, 100000000), international_kbps: p0.international_kbps === '' ? null : integer(p0.international_kbps, 'Monthly international rate', 64, 1000000) }; } return { enabled: Boolean(s.enabled), threshold_gb: decimal(s.threshold_gb, 'Monthly threshold', s.enabled ? Number.MIN_VALUE : 0), profile: Object.fromEntries(['download_kbps', 'upload_kbps', 'international_kbps', 'custom', 'framed_pool', 'dns_primary', 'dns_secondary', 'address_list'].filter(k => p[k] !== undefined).map(k => [k, p[k]])) }; }, profile, 'Monthly GB uses 1,000,000,000 bytes. Reaching this threshold overrides the daily FUP profile until the next local calendar month. It does not change prepaid billing.');
    }
    if (!requireExisting(freeTime)) {
      const state = cache.extraDraft.free_time;
      extraForm(freeTime, 'Free time window', 'free_time', [{ key: 'enabled', label: 'Enabled', type: 'checkbox' }, { key: 'start_time', label: 'From time', type: 'time', required: true }, { key: 'end_time', label: 'To time', type: 'time', required: true }, { key: 'timezone', label: 'Window timezone', required: true }, { key: 'download_percent', label: 'Download charge ratio (%)', type: 'number', min: 0, max: 100, step: 1, required: true }, { key: 'upload_percent', label: 'Upload charge ratio (%)', type: 'number', min: 0, max: 100, step: 1, required: true }], state, s => ({ enabled: Boolean(s.enabled), start_time: s.start_time, end_time: s.end_time, timezone: s.timezone, days: s.days, download_percent: integer(s.download_percent, 'Download charge ratio', 0, 100), upload_percent: integer(s.upload_percent, 'Upload charge ratio', 0, 100) }), el('div', {}, el('p', { class: 'title-4' }, 'Days when the window starts'), daysControl(state)), 'These are quota charge ratios, not speed changes: 100% charges normally and 0% is free. No automatic price or fee is charged for this window.');
    }
    if (!requireExisting(refills)) {
      const editor = el('div'), list = el('div'); refills.append(editor, list);
      const render = () => {
        const cell = policyTable('refills', r => r.id, list, render);
        list.append(table('Refill packages', ['Package', 'Quota', 'Price', 'Enabled', 'Actions'], cache.extraDraft.refills.map((r, index) => [
          cell(r, nameField, r.name),
          cell(r, { name: 'quota_mb', label: 'Refill quota (MB)', type: 'number', min: 0.000001, step: 'any', required: true }, `${count(r.quota_mb)} MB`),
          cell(r, priceField('Price'), money(r.price_cents, r.currency)), cell(r, enabledField, r.enabled ? 'Yes' : 'No'),
          ctx.admin ? button('Remove', async event => {
            if (!readyForAction(list)) return;
            const next = clone(cache.extraDraft.refills); next.splice(index, 1);
            const error = errorNode(); editor.replaceChildren(error);
            await saveExtra('refills', next, event.currentTarget, error);
            if (error.hidden) render();
          }, 'small danger') : '—'
        ])));
      };
      const add = () => inlineForm(editor, 'Add refill package', [{ key: 'name', label: 'Package name', required: true, maxlength: 120 }, { key: 'quota_mb', label: 'Refill quota (MB)', type: 'number', min: 0.000001, step: 'any', required: true }, { key: 'price', label: 'Price', type: 'number', min: 0, step: 0.01, required: true }, { key: 'enabled', label: 'Enabled', type: 'checkbox' }], { name: '', quota_mb: '', price: '', enabled: true }, 'Save refill package', async s => { const next = clone(cache.extraDraft.refills), value = { name: s.name, quota_mb: decimal(s.quota_mb, 'Refill quota', Number.MIN_VALUE), price_cents: cents(s.price), currency: billingCurrency(), enabled: Boolean(s.enabled) }; next.push(value); const error = errorNode(), save = editor.querySelector('button[type="submit"]'); editor.append(error); await saveExtra('refills', next, save, error); if (error.hidden) { editor.replaceChildren(); render(); } });
      if (ctx.admin) refills.prepend(button('Add refill package', add, 'primary')); render();
      if (ctx.admin) refills.append(button('Create refill invoice', async () => {
        try { const packages = (cache.extras.settings.refills || []).filter(r => r.enabled), users = (await subscribers()).filter(u => u.plan_id === original.id);
          if (!packages.length) { editor.replaceChildren(el('p', { class: 'svc-inline-notice' }, 'Save an enabled refill package before issuing an invoice.')); return; }
          inlineForm(editor, 'Create refill invoice', [{ key: 'subscriber_id', label: 'Subscriber', required: true, choices: users.map(u => [u.id, `${u.username} · ${u.name}`]) }, { key: 'refill_id', label: 'Refill package', required: true, choices: packages.map(r => [r.id, `${r.name} · ${count(r.quota_mb)} MB · ${money(r.price_cents, r.currency)}`]) }], { subscriber_id: users[0]?.id || '', refill_id: packages[0].id }, 'Create unpaid invoice', async s => { const invoice = await ctx.api('/refill-invoices', { method: 'POST', body: s }); ctx.toast('Refill invoice created. Record manual payment to activate today’s quota credit.'); navigate('invoices', { id: invoice.id }); }, 'Only active paid subscribers on this service can buy a refill. Credit ends at the next policy midnight.');
        } catch (failure) { const error = errorNode(); editor.replaceChildren(error); showError(error, failure); }
      }));
      refills.append(el('p', { class: 'caption-2 muted' }, 'Refill credits activate only after a manually paid refill invoice. They do not extend service expiry or rewrite measured usage.'));
    }
    if (!requireExisting(dailyCounter)) {
      const editor = el('div'), list = el('div'); dailyCounter.append(editor, list);
      const known = items(counters), render = () => {
        const cell = policyTable('daily_counters', r => r.counter_id, list, render);
        list.append(table('Daily counter thresholds', ['Counter', 'Threshold', 'Actions'], cache.extraDraft.daily_counters.map((r, index) => [
          cell(r, selection('counter_id', 'Named counter', known.map(counter => [counter.id, counter.name])), known.find(c => c.id === r.counter_id)?.name || r.counter_id),
          cell(r, { name: 'threshold_mb', label: 'Threshold (MB)', type: 'number', min: 0.000001, step: 'any', required: true }, `${count(r.threshold_mb)} MB`),
          ctx.admin ? button('Remove', async event => {
            if (!readyForAction(list)) return;
            const next = clone(cache.extraDraft.daily_counters); next.splice(index, 1);
            const error = errorNode(); editor.replaceChildren(error);
            await saveExtra('daily_counters', next, event.currentTarget, error);
            if (error.hidden) render();
          }, 'small danger') : '—'
        ])));
      };
      const add = () => inlineForm(editor, 'Add daily counter threshold', [{ key: 'counter_id', label: 'Named counter', choices: known.map(r => [r.id, r.name]), required: true }, { key: 'threshold_mb', label: 'Threshold (MB)', type: 'number', min: 0.000001, step: 'any', required: true }], { counter_id: known[0]?.id || '', threshold_mb: '', address_list: '', override_address_list: false }, 'Save counter threshold', async s => { const next = clone(cache.extraDraft.daily_counters), value = { counter_id: s.counter_id, threshold_mb: decimal(s.threshold_mb, 'Counter threshold', Number.MIN_VALUE), address_list: s.address_list, override_address_list: Boolean(s.override_address_list) }; next.push(value); const error = errorNode(); editor.append(error); await saveExtra('daily_counters', next, editor.querySelector('button[type="submit"]'), error); if (error.hidden) { editor.replaceChildren(); render(); } });
      if (ctx.admin) dailyCounter.prepend(known.length ? button('Add counter threshold', add, 'primary') : link('Create a named counter', 'service-counters')); render();
    }
    quotaTabs = tabs('Quota policies', [{ key: 'daily', label: 'Daily', content: daily }, { key: 'monthly', label: 'Monthly', content: month }, { key: 'free-time', label: 'Free time', content: freeTime }, { key: 'refills', label: 'Refills', content: refills }, { key: 'daily-counter', label: 'Daily counter', content: dailyCounter }]);
    quota.append(quotaTabs.root);
    outerTabs = tabs('Service editor', [{ key: 'info', label: 'Info', content: info }, { key: 'quota', label: 'Quota', content: quota }], ctx.query.get('tab') === 'quota' ? 'quota' : 'info');
    app.append(coreError, outerTabs.root); renderPreview();
  }
  // Additional Services views are declared below.
}
