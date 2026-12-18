import { passwordField } from './password-visibility.js';
import {subscriberEditor} from './subscriber-editor.js';
import {createAdminCells,leaveAdminPage} from './admin-cells.js';
import {resellerGrid} from './admin-resellers.js';
import {resellerEditor} from './reseller-editor.js';
import {personalCopy} from './personal-copy.js';
import {createUserSelection} from './user-selection.js';
import {canRunUserDiagnostics,canShowOnlineTorch,TORCH_HELP,createTorchController} from './user-diagnostics.js';
import { createDraft as createMatrixDraft, buildPayload as buildMatrixPayload, parseQos as parseMatrixQos, setQosEntry as setMatrixQosEntry, getCustomText as getMatrixCustomText, setCustomText as setMatrixCustomText, addFup as addMatrixFup, removeFup as removeMatrixFup, removeQosFamilies as removeMatrixQosFamilies, groupKey as matrixGroupKey, SERVICE_GROUPS as matrixGroups } from './service-matrix.js';
import { mountServicesWorkspace, resetServicesWorkspace } from './services-workspace.js';
import { pendingGroups as matrixPendingGroups, addPendingGroup as addMatrixPendingGroup, removePendingGroup as removeMatrixPendingGroup, setPendingGroup as setMatrixPendingGroup } from './service-matrix.js';
import { fitMatrixColumns } from './matrix-layout.js';
import { fetchJsonWithTimeout } from './api-request.js';
import { createReferenceShell, resellerViewBanner } from './reference-layout.js';
import {quotaGauge} from './quota-candles.js';
import { createReferencePages } from './reference-pages.js';
import { createRadiusLogs } from './radius-logs.js';
import { createOnlineUsersPoller, createTrafficWatch, onlineTrafficStateLabel, onlineUsersStyleRoute, createTrafficCellBindings, retainTrafficRows, sameTrafficDirectory, localOnlineRow, ONLINE_TRAFFIC_HELP } from './online-traffic.js';
import { createQuotaPoller, formatTrafficRate, applyQuotaUsage, quotaFeedWarning } from './online-traffic.js';
import { createLiveTrafficSettings } from './live-traffic-settings.js';
import { showSecurityDialog, factorInput, verificationRejected } from './security-dialog.js';

const $ = (selector, base = document) => base.querySelector(selector);
const app = $('#app');
document.querySelector('.skip-link')?.addEventListener('click',event=>{event.preventDefault();$('#main')?.focus({preventScroll:true});});
const defaultSettings = { timezone: 'UTC', demo: false, version: '1.0.0', billing_currency: 'USD', quota_bytes_per_mb: 1000000 };
const state = { actor: null, settings: { ...defaultSettings }, page: 'overview', data: {}, query: '', filter: 'all', busy: false, planTab: 'basic', planEditors: new Set(), planTableEditing: false, planTableDrafts: new Map(), planPageTabs: null, matrixDrafts: new Map() };
let runtimeActor=null,startingActor=null,navigationTurn=0,editorTurn=0;
const editorChoices=new Map();
let updatesView = null, updateIntent = null, navigationView = null, nasView = null, nasIntent = null;
let referenceShell=null, referencePages=null;
let radiusLogsView=null;
let onlineUsersView=null;
let quotaView=null;
let liveTrafficSettingsView=null;
let securityView=null;
let securitySummary=null;
const onlineTrafficCells=createTrafficCellBindings(e);
state.appearance={dashboard_style:'clearline',reference_theme:'light'};
const referencePaths={overview:'/',subscribers:'/users',services:'/services','service-add':'/services/add','service-resellers':'/services/reseller','static-ips':'/services/static-ip','static-prices':'/services/static-price','service-distribution':'/services/distribution','service-counters':'/services/counters','bandwidth-rules':'/services/adjust-bandwidth/list','traffic-queues':'/services/traffic-queues',plans:'/services/table',resellers:'/resellers/list',invoices:'/billing',nas:'/nases','radius-logs':'/radius-logs',settings:'/settings/preferences',updates:'/updates',sessions:'/reports/ip-audit',bypasses:'/services/counters'};
function referencePathForLegacy(page,query='') {if(page==='service-edit'){const p=new URLSearchParams(query);return '/services/edit/'+encodeURIComponent(p.get('id')||'');}return(referencePaths[page]||'/')+(query?'?'+query:'');}
async function changeDashboardStyle(style) {
  if(!['clearline','reference','pulse'].includes(style))return;
  if(!leaveAdminPage()){const picker=document.querySelector('.rf-style-select,.dashboard-style-switch');if(picker)picker.value=state.appearance.dashboard_style;return;}
  const actor=state.actor;
  try{
    const appearance=await api('/ui-preferences',{method:'PATCH',body:{dashboard_style:style}});
    if(!actor||actor!==state.actor)return;
    state.appearance=appearance;
    const current=location.hash.slice(1);
    const onlineRoute=onlineUsersStyleRoute(location.hash,style==='pulse'?'reference':style);
    if(onlineRoute)location.hash=onlineRoute;
    else if(style!=='clearline'){
      // Pulse and Reference share deep links, including the current user's filters.
      if(!current.startsWith('ref/')){
        const [page,query='']=current.split('?');location.hash='#ref'+referencePathForLegacy(page||'overview',query);
      }
    }
    else {const path=current.startsWith('ref')?current.slice(3).split('?')[0]:null;const legacyPage=Object.keys(referencePaths).find(key=>referencePaths[key]===path)||'overview';location.hash='#'+legacyPage;}
    // A changed hash already schedules a navigation.
    if(location.hash.slice(1)===current)await loadPage();
  }catch(error){if(actor===state.actor){
    const select=document.querySelector('.rf-style-select,.dashboard-style-switch');
    if(select)select.value=select.classList.contains('rf-style-select')?(state.appearance.dashboard_style==='pulse'?'pulse':'reference'):'clearline';
    toast(error.message,true);
  }}
}
function pulseColorMode(actor,value){
  // Keep Pulse's local light/dark choice independent of the Reference preference.
  try{
    const key='nexus.pulse.theme.'+actor.id;
    if(value)localStorage.setItem(key,value);
    return localStorage.getItem(key)==='dark'?'dark':'light';
  }catch{return value||'light';}
}
async function renderReferenceWorkspace({focusMain,current,runtimeReady}) {
  const hash=location.hash.slice(1),[page,query='']=hash.split('?');const route=hash.startsWith('ref')?hash.slice(3):referencePathForLegacy(page||'overview',query);
  if(!runtimeReady && !(runtimeActor===state.actor && route.split('?')[0]==='/users')){
    try{await refreshRuntime(current);}catch(error){if(!current())return;toast(error.message,true);}
  }
  if(!current())return;
  navigationView?.dispose();navigationView=null;referenceShell?.destroy();
  const pulse=state.appearance.dashboard_style==='pulse';
  const theme=pulse?pulseColorMode(state.actor):state.appearance.reference_theme;
  document.documentElement.dataset.dashboardStyle='reference';document.documentElement.dataset.referenceTheme=theme;
  if(pulse)document.documentElement.dataset.pulse='true';else delete document.documentElement.dataset.pulse;
  referenceShell=createReferenceShell({onReturnToAdmin:returnToAdmin,actor:state.actor,version:state.settings.version,route,theme,pulse,onNavigate:(path)=>{const hash='#ref'+(path==='/'?'/overview':path);if(location.hash===hash)loadPage();else location.hash=hash;},onStyleChange:changeDashboardStyle,onThemeChange:async theme=>{
    if(pulse){pulseColorMode(state.actor,theme);return;}
    try{state.appearance=await api('/ui-preferences',{method:'PATCH',body:{reference_theme:theme}});referenceShell?.setTheme(state.appearance.reference_theme);}catch(error){referenceShell?.setTheme(state.appearance.reference_theme);toast(error.message,true);}},onAccountAction:action=>{
    if(action==='fullscreen'){if(document.fullscreenElement)document.exitFullscreen();else document.documentElement.requestFullscreen().catch(e=>toast(e.message,true));}
    else if(action==='assistant'){toast('The assistant requires a configured provider in Preferences.');}
    else location.hash='#ref'+(action==='password'?'/account/password':'/account');
  },onSignOut:signOut});
  const main=referenceShell.main;main.id='main';const refSkip=referenceShell.element.querySelector('a[href="#reference-main"]');if(refSkip&&document.querySelector('.skip-link'))refSkip.remove();app.replaceChildren(referenceShell.element);
  if(isAdmin())referenceShell.element.querySelector('.rf-header-tools')?.prepend(securityButton());
  if(state.settings.demo)referenceShell.element.querySelector('.rf-header-location')?.append(e('span',{class:'environment demo','aria-label':'Demonstration data'},e('span',{class:'rf-demo-wide'},'Demonstration data'),e('span',{class:'rf-demo-short','aria-hidden':'true'},'Demo')));
  if(!referencePages)referencePages=createReferencePages({api,loginAs:loginAsReseller,actor:state.actor,onlineBack:()=>state.appearance.dashboard_style==='clearline'?'#subscribers?filter=online':'#ref/users?status=online',settings:new Proxy({},{get:(_,key)=>state.settings[key]}),toast,navigate:(route,{reload=false}={})=>{const target='#ref'+(route==='/'?'/overview':route);if(reload||location.hash===target)loadPage();else location.hash=target;},legacy:renderReferenceLegacy});
  await referencePages.render(route,main);if(!current()||!referencePages||!main.isConnected)return;focusMainAfterNavigation(main,focusMain);app.setAttribute('aria-busy','false');
  const pending=referencePages.pendingActions();if(pending.length)referenceShell?.element.querySelector('.rf-header-tools')?.prepend(button(`${pending.length} pending`,()=>referencePages.reviewPending(pending[0]),'','clock'));
}
async function renderReferenceLegacy(page,main,query=new URLSearchParams()) {
  const turn=navigationTurn,actor=state.actor;
  state.page=page;state.query='';state.filter=query.get('filter')||'all';state.invoiceFocus=query.get('id');
  if(pages[page]?.admin&&!isAdmin())throw Error('Administrator access is required');
  if(pages[page]?.service){main.classList.add('services-content');return mountServicesWorkspace(main,{route:page,query,actor:state.actor,settings:state.settings,api,navigate:(route,params={})=>{location.hash='#ref'+referencePathForLegacy(route,new URLSearchParams(params).toString());},help,toast,loading,openBulk:()=>{location.hash='#ref/services/table';}});}
  const result=await api(page==='settings'?'/billing-settings':'/'+page);
  if(turn!==navigationTurn||state.actor!==actor||!main.isConnected)return;
  state.data[page==='settings'?'billingSettings':page]=result;
  if(page==='updates')state.updatesLoadError='';
  renderPage(main);
}
const paths = {
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  sliders: 'M4 3v7m0 4v7M12 3v12m0 4v2M20 3v3m0 4v11M1 10h6m2 9h6m2-13h6',
  briefcase: 'M3 7h18v14H3zM8 7V3h8v4M3 12a20 20 0 0 0 18 0M12 11v4',
  receipt: 'M6 3h12v19l-3-2-3 2-3-2-3 2zM9 7h6M9 11h6M9 15h3',
  shield: 'M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6zM8 12l3 3 5-6',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  network: 'M9 3h6v6H9zM2 16h6v6H2zM16 16h6v6h-6zM12 9v4M5 16v-3h14v3',
  plus: 'M12 5v14M5 12h14', search: 'M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  refresh: 'M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 2M18 18a8 8 0 0 1-13-2',
  logout: 'M9 3H3v18h6M14 8l5 4-5 4M7 12h12', help: 'M9 9a3 3 0 0 1 6 0c0 2-3 2-3 4M12 17h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  close: 'M6 6l12 12M18 6 6 18', menu: 'M3 5h18M3 12h18M3 19h18', chevron: 'M6 9l6 6 6-6',
  check: 'M4 12l5 5L20 6', info: 'M12 11v6M12 7h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  clock: 'M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  lock: 'M5 10h14v11H5zM8 10V6a4 4 0 0 1 8 0v4M12 14v3',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5', globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2a18 18 0 0 1 0 20 18 18 0 0 1 0-20',
  edit: 'm16 3 5 5-12 12-6 1 1-6zM13 6l5 5', trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7',
  attention: 'M12 7v6M12 17h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
};
function e(tag, props = {}, ...children) {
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
function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
  children.flat().forEach(c => node.append(c instanceof Node ? c : document.createTextNode(String(c))));
  return node;
}
function icon(name) { return svg('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: 'icon', 'aria-hidden': 'true' }, svg('path', { d: paths[name] || paths.info })); }
function button(label, fn, variant = '', iconName) { return e('button', { type: 'button', class: `btn ${variant}`, onclick: fn }, iconName ? icon(iconName) : null, e('span', {}, label)); }
function badge(label, variant = '') { return e('span', { class: `badge ${variant}` }, label); }
let helpSequence = 0, activeHelp = null, helpTimer;
function closeHelp() {
  clearTimeout(helpTimer);
  if (!activeHelp) return;
  const current = activeHelp; activeHelp = null;
  current.trigger.setAttribute('aria-expanded', 'false');
  if (current.tooltip.matches(':popover-open')) current.tooltip.hidePopover();
  current.wrap.append(current.tooltip);
}
function help(text, label = 'More information') {
  const id = `context-help-${++helpSequence}`;
  const tooltip = e('span', { id, class: 'help-tooltip', role: 'tooltip', popover: 'manual' }, text);
  const trigger = e('button', { type: 'button', class: 'help-trigger', 'aria-label': `Help: ${label}`, 'aria-describedby': id, 'aria-expanded': 'false' }, icon('attention'));
  const wrap = e('span', { class: 'help-wrap', 'data-help-id': id }, trigger, tooltip);
  const show = (pinned = false) => {
    clearTimeout(helpTimer);
    if (activeHelp?.trigger === trigger) { activeHelp.pinned ||= pinned; return; }
    closeHelp();
    (trigger.closest('dialog[open]') || document.body).append(tooltip);
    activeHelp = { trigger, tooltip, wrap, pinned };
    trigger.setAttribute('aria-expanded', 'true'); tooltip.showPopover();
    const anchor = trigger.getBoundingClientRect(), box = tooltip.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth, viewportHeight = innerHeight;
    tooltip.style.left = `${Math.max(16, Math.min(anchor.left, viewportWidth - box.width - 16))}px`;
    tooltip.style.top = `${Math.max(16, Math.min(anchor.bottom + 8 + box.height <= viewportHeight - 16 ? anchor.bottom + 8 : anchor.top - box.height - 8, viewportHeight - box.height - 16))}px`;
  };
  const leave = () => {
    clearTimeout(helpTimer);
    helpTimer = setTimeout(() => {
      if (activeHelp?.trigger === trigger && !activeHelp.pinned && document.activeElement !== trigger && !tooltip.matches(':hover')) closeHelp();
    }, 150);
  };
  trigger.addEventListener('pointerenter', ev => { if (ev.pointerType !== 'touch') show(); });
  trigger.addEventListener('pointerleave', leave);
  trigger.addEventListener('focus', () => show()); trigger.addEventListener('blur', leave);
  trigger.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); if (activeHelp?.trigger === trigger && activeHelp.pinned) closeHelp(); else show(true); });
  tooltip.addEventListener('pointerenter', () => clearTimeout(helpTimer)); tooltip.addEventListener('pointerleave', leave);
  return wrap;
}
function helpHeading(tag, cls, title, text) { return e(tag, { class: `${cls} heading-with-help` }, title, text ? help(text, title) : null); }
function hintedCell(primary, text, label) { return e('span', { class: 'cell-with-help' }, primary, help(text, label)); }
let settingsTabSequence = 0;
function settingsTabs(label, entries, { active = 'basic', onChange } = {}) {
  const prefix = `settings-tabs-${++settingsTabSequence}`, panels = new Map(), controls = new Map();
  const list = e('div', { class: 'settings-tab-list', role: 'tablist', 'aria-label': label });
  const element = e('div', { class: 'settings-tabs' }, list);
  const activate = (key, focus = false, notify = true) => {
    if (!controls.has(key)) key = entries[0].key;
    closeHelp(); active = key;
    for (const entry of entries) { const selected = entry.key === key; controls.get(entry.key).setAttribute('aria-selected', String(selected)); controls.get(entry.key).tabIndex = selected ? 0 : -1; panels.get(entry.key).hidden = !selected; }
    if (focus) controls.get(key).focus();
    if (notify) onChange?.(key, panels.get(key));
  };
  for (const entry of entries) {
    const id = `${prefix}-${entry.key}`, panel = e('div', { class: 'settings-tab-panel', role: 'tabpanel', id: `${id}-panel`, 'aria-labelledby': id, tabindex: 0 }, entry.content);
    const tab = e('button', { type: 'button', class: 'settings-tab', role: 'tab', id, 'aria-controls': panel.id, onclick: () => activate(entry.key) }, entry.label);
    tab.addEventListener('keydown', ev => {
      const at = entries.findIndex(item => item.key === entry.key); let next;
      if (ev.key === 'ArrowRight') next = (at + 1) % entries.length;
      else if (ev.key === 'ArrowLeft') next = (at + entries.length - 1) % entries.length;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = entries.length - 1;
      if (next !== undefined) { ev.preventDefault(); activate(entries[next].key, true); }
    });
    panels.set(entry.key, panel); controls.set(entry.key, tab); list.append(tab); element.append(panel);
  }
  activate(active, false, false);
  return { element, panels, activate, get active() { return active; }, reveal(control) { const entry = entries.find(item => panels.get(item.key).contains(control)); if (entry) activate(entry.key); } };
}
function validateSettingsForm(form, tabs) {
  const invalid = form.querySelector('input:invalid,select:invalid,textarea:invalid');
  if (!invalid) return true;
  tabs?.reveal(invalid);
  for (let details = invalid.closest('details'); details; details = details.parentElement?.closest('details')) details.open = true;
  invalid.reportValidity(); return false;
}
document.addEventListener('pointerdown', ev => { if (activeHelp && !activeHelp.wrap.contains(ev.target) && !activeHelp.tooltip.contains(ev.target)) closeHelp(); });
document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && activeHelp) { ev.preventDefault(); ev.stopPropagation(); closeHelp(); } }, true);
document.addEventListener('scroll', ev => { if (activeHelp && !activeHelp.tooltip.contains(ev.target)) closeHelp(); }, true);
document.addEventListener('close', () => closeHelp(), true);
window.addEventListener('resize', () => closeHelp());
new MutationObserver(() => { if (activeHelp && !activeHelp.trigger.isConnected) closeHelp(); }).observe(app, { childList: true, subtree: true });
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
const countFormat=new Intl.NumberFormat(),byteFormats=[1,2].map(maximumFractionDigits=>new Intl.NumberFormat(undefined,{maximumFractionDigits}));
const dateFormats=new Map();
function count(v) { return countFormat.format(num(v)); }
function bytes(v) { const n = Math.max(0, num(v)); if (n < 1024) return `${count(n)} B`; const i = Math.min(4, Math.floor(Math.log(n) / Math.log(1024))); return `${byteFormats[i>2?1:0].format(n / 1024 ** i)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][i]}`; }
function money(v, currency = 'USD') { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(num(v) / 100); } catch { return `${(num(v) / 100).toFixed(2)} ${currency}`; } }
function date(v, withTime = false) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const timeZone=state.settings.timezone, key=timeZone+(withTime?'/time':'/date');
  if(!dateFormats.has(key))dateFormats.set(key,new Intl.DateTimeFormat(undefined,{timeZone,year:'numeric',month:'short',day:'numeric',...(withTime?{hour:'2-digit',minute:'2-digit'}:{})}));
  return dateFormats.get(key).format(d);
}
function dailyResetTimezone() { return state.settings.daily_reset_timezone || state.settings.timezone; }
function dailyDate(value) { return new Intl.DateTimeFormat(undefined, { timeZone: dailyResetTimezone(), year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(value)); }
function syncDailyResetContext() { const label = $('.sidebar-context .caption-5'); if (label) label.textContent = dailyResetTimezone(); }
function rate(value) { return num(value) === 0 ? 'Unlimited' : `${(num(value) / 1000).toLocaleString()} Mbps`; }
function speed(down, up) { return `${rate(down)} down / ${rate(up)} up`; }
function importedPlan(row) { return row?.service_settings?.schema === 1 || Boolean(row?.service_settings?.base); }
function servicePeriod(row) { const term = row.billing_terms || row.service_settings?.billing; return term?.unit === 'month' ? `${count(term.count || 1)} calendar month${num(term.count || 1) === 1 ? '' : 's'}` : `${count(row.cycle_days)} days`; }
function plural(n, text) { return `${count(n)} ${text}${num(n) === 1 ? '' : 's'}`; }
function isAdmin() { return state.actor?.role === 'admin'; }
function updateSecurityCount(actor,count) {
  if(!isAdmin()||state.actor!==actor)return;
  const badge=$('.security-trigger .security-count');
  if(!badge)return;
  const unread=Number.isSafeInteger(count)&&count>0?count:0;
  badge.textContent=unread>99?'99+':String(unread);badge.hidden=!unread;
  badge.closest('button').title=unread?`Security · ${unread} unread alerts`:'Security';
}
function refreshSecurityCount(actor,force=false) {
  if(!isAdmin()||state.actor!==actor)return;
  if(force||securitySummary?.actor!==actor||securitySummary.expires<=Date.now()) {
    securitySummary={actor,expires:Date.now()+60000,request:api('/security/summary')};
  }
  const current=securitySummary;
  current.request.then(summary=>{if(securitySummary===current)updateSecurityCount(actor,summary.unread_count);}).catch(()=>{});
}
function securityButton() {
  const actor=state.actor;
  const control=button('Security',()=>{
    if(!isAdmin()||state.actor!==actor||securityView?.open)return;
    securityView=showSecurityDialog({api,actor,toast,e,icon,button,
      onUnreadCount:count=>updateSecurityCount(actor,count),
      onDismiss:()=>refreshSecurityCount(actor,true),
      onSignInRequired:()=>{
        if(state.actor!==actor)return;
        state.actor=null;state.matrixDrafts.clear();state.planTableDrafts.clear();
        renderLogin();
      }});
  },'security-trigger','shield');
  control.setAttribute('aria-label','Security');control.setAttribute('aria-haspopup','dialog');
  control.append(e('span',{class:'security-count',hidden:true,'aria-hidden':'true'}));
  control.title='Security';
  refreshSecurityCount(actor);
  return control;
}
function expired(s) { return !s.valid_until || new Date(s.valid_until) <= new Date(); }
function notice(title, body, variant = '') { return variant === 'warning' ? e('div', { class: 'notice warning' }, icon('clock'), e('div', {}, e('p', { class: 'title-4' }, title), body ? e('p', {}, body) : null)) : e('div', { class: 'compact-note' }, e('span', { class: 'title-4' }, title), body ? help(body, title) : null); }
function cell(primary, secondary, cls = '') { return e('div', { class: cls }, e('span', { class: 'cell-primary' }, primary ?? '—'), secondary ? e('span', { class: 'cell-secondary' }, secondary) : null); }
function toast(message, error = false) { const n = e('div', { class: `toast${error ? ' error' : ''}` }, e('span', {}, message), e('button', { type: 'button', 'aria-label': 'Dismiss notification', onclick: () => n.remove() }, icon('close'))); $('#notifications').append(n); setTimeout(() => n.remove(), 6500); }
// A full navigation discards the old account's data, dialogs and polling jobs.
// Keep the original admin cookie. The server controls the active reseller scope.
let changingView=false;
function reloadAccount(hash){
  changingView=true;
  history.replaceState(null,'',hash);
  location.reload();
}
async function switchAccount(path,data,hash){
  if(changingView||!leaveAdminPage())return;
  changingView=true;
  try{
    await api(path,{method:'POST',body:data});
    reloadAccount(hash);
  }catch(error){
    changingView=false;
    if(error.code==='RESELLER_VIEW_CHANGED'||error.code==='REQUEST_TIMEOUT')reloadAccount('#overview');
    else throw error;
  }
}
function loginAsReseller(row){
  if(!isAdmin()||state.actor.read_only||state.actor.admin_view)return;
  return switchAccount('/auth/reseller-view',{reseller_id:row.id,login:row.login,revision:row.revision},'#overview');
}
function returnToAdmin(){
  if(state.actor?.admin_view)return switchAccount('/auth/reseller-view/exit',{},'#resellers');
}
async function api(path, { method = 'GET', body, timeoutMs = 30000 } = {}) {
  const actor=state.actor;
  const { response, payload } = await fetchJsonWithTimeout(`/api${path}`, { method, credentials: 'same-origin', headers: { ...(actor?.admin_view?{'X-Nexus-View':actor.admin_view.id}:{}), 'X-Requested-With': 'accel-radius', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, timeoutMs);
  if (!response.ok) {
    if(payload.code==='RESELLER_VIEW_CHANGED'&&!changingView&&actor&&actor===state.actor)reloadAccount('#overview');
    if (response.status === 401 && actor && actor===state.actor && !verificationRejected(path,payload.code)) { state.actor = null; state.matrixDrafts.clear(); state.planTableDrafts.clear(); renderLogin('Your session expired. Sign in to continue.'); }
    const message = payload.error === 'Source DNS must be IPv4' ? 'DNS must be IPv4' : payload.error;
    throw Object.assign(new Error(message || `Request failed (${response.status}). Try again.`), { status: response.status, ...(typeof payload.code==='string'?{code:payload.code}:{}), ...(typeof payload.plan_id === 'string' ? { plan_id: payload.plan_id } : {}), ...(typeof payload.field === 'string' ? { field: payload.field } : {}) });
  }
  if(actor && actor===state.actor && method!=='GET' && (path==='/billing-settings'||path==='/reference/settings/preferences/currency'))runtimeActor=null;
  return payload.data;
}
const pages = {
  overview: { title: 'Network overview', nav: 'Overview', icon: 'grid', description: 'Subscriber access, daily usage and prepaid service in one place.' },
  subscribers: { title: 'Subscribers', nav: 'Subscribers', icon: 'users', description: 'Manage access, service periods and each subscriber’s daily allowance.' },
  plans: { title: 'Plans & daily FUP', nav: 'Plans & FUP', icon: 'sliders', description: 'Set service prices, daily allowances and speeds after the allowance is used.' },
  services: { title: 'Services', nav: 'List services', icon: 'sliders', service: true },
  'service-add': { title: 'Add service', nav: 'Add service', icon: 'plus', service: true, admin: true },
  'service-edit': { title: 'Edit service', nav: 'Edit service', icon: 'edit', service: true, admin: true, hidden: true },
  'service-resellers': { title: 'Reseller services', nav: 'Service reseller', icon: 'briefcase', service: true, admin: true },
  'static-ips': { title: 'Static IPs', nav: 'Static IP', icon: 'network', service: true, admin: true },
  'static-prices': { title: 'Static IP prices', nav: 'Static price', icon: 'receipt', service: true, admin: true },
  'service-distribution': { title: 'Service distribution', nav: 'Service distribution', icon: 'grid', service: true },
  'service-counters': { title: 'Counters', nav: 'List counters', icon: 'activity', service: true, admin: true },
  'bandwidth-rules': { title: 'Bandwidth adjustments', nav: 'Adjust bandwidth', icon: 'sliders', service: true, admin: true },
  'traffic-queues': { title: 'Traffic queues', nav: 'Traffic queues', icon: 'activity', service: true, admin: true },
  resellers: { title: 'Resellers', nav: 'Resellers', icon: 'briefcase', admin: true, description: 'Create independent reseller logins with access to their own subscribers and billing.' },
  invoices: { title: 'Prepaid billing', nav: 'Billing', icon: 'receipt', description: 'Issue renewal invoices and activate service when a payment is recorded.' },
  settings: { title: 'Settings', nav: 'Settings', icon: 'sliders', admin: true, description: 'Set the billing currency, quota unit and daily reset timezone used across your services.' },
  updates: { title: 'Updates', nav: 'Updates', icon: 'download', admin: true, description: 'Check for a new release and choose when to install it. Daily checks never install an update.' },
  bypasses: { title: 'Quota bypass', nav: 'Quota bypass', icon: 'shield', description: 'Exclude traffic to selected remote subnets from daily FUP allowances.' },
  sessions: { title: 'Subscriber sessions', nav: 'Sessions', icon: 'activity', description: 'RADIUS accounting sessions and the most recent access information.' },
  nas: { title: 'NAS settings', nav: 'NAS settings', icon: 'network', admin: true, description: 'Manage accel-ppp access servers, CoA endpoints and trusted flow exporters.' },
  'radius-logs': { title: 'RADIUS Logs', nav: 'RADIUS Logs', icon: 'activity', admin: true },
};
const recordFilters = {
  subscribers: [['all', 'All subscribers'], ['online', 'Online'], ['offline', 'Offline'], ['active', 'Active'], ['inactive', 'Inactive'], ['stopped', 'Stopped'], ['expiring_soon', 'Expiring within 7 days'], ['new_this_month', 'New this month'], ['fup', 'Using FUP'], ['expired', 'Expired'], ['suspended', 'Suspended']],
  invoices: [['all', 'All invoices'], ['pending', 'Unpaid invoices'], ['paid', 'Paid'], ['paid_this_month', 'Paid this month'], ['cancelled', 'Cancelled']],
};
function pageHelp() {
  const information = {
    plans: `Chargeable usage selects the highest daily FUP level reached. Profiles reset at midnight in the global daily reset timezone. Service profiles support separate group and flow limits. A zero manual allowance means unlimited usage.`,
    bypasses: 'Matching remote subnets are measured separately and do not consume daily quota. Rules apply to future flows; connection speed limits still apply.',
    nas: 'Save an access server to apply its RADIUS client settings automatically. The NAS must send accounting and unsampled flows from the registered addresses. Use the shared secret and shaper already configured on the access server.',
    sessions: 'Accounting counters describe the full connection, including bypass traffic. Daily chargeable usage comes from flow records.',
    invoices: 'Record the exact invoice amount with a unique reference. A payment activates or extends service once; duplicate payments cannot extend it again.',
  };
  return [pages[state.page]?.description, information[state.page]].filter(Boolean).join(' ');
}
function brand() { return e('div', { class: 'brand' }, e('span', { class: 'brand-mark', 'aria-hidden': 'true' }, 'N'), e('div', {}, e('div', { class: 'heading-6' }, 'Nexus'), e('p', {}, 'RADIUS'))); }
function mountNavigation(shellNode, sidebar, workspace, trigger, close, overlay) {
  const mobile = window.matchMedia('(max-width: 900px)');
  let open = false;
  const focusable = () => [...sidebar.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')].filter(node => !node.closest('[hidden]') && node.getClientRects().length);
  const setOpen = (value, restoreFocus = false) => {
    const wasOpen = open;
    open = Boolean(value && mobile.matches);
    closeHelp();
    shellNode.classList.toggle('menu-open', open);
    trigger.setAttribute('aria-expanded', String(open));
    trigger.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
    sidebar.inert = mobile.matches && !open;
    workspace.inert = open;
    overlay.hidden = !open;
    if (mobile.matches) sidebar.setAttribute('aria-hidden', String(!open)); else sidebar.removeAttribute('aria-hidden');
    if (open) { sidebar.setAttribute('role', 'dialog'); sidebar.setAttribute('aria-modal', 'true'); }
    else { sidebar.removeAttribute('role'); sidebar.removeAttribute('aria-modal'); }
    if (open && !wasOpen) { const controls = focusable(), current = sidebar.querySelector('[aria-current="page"]'); (controls.includes(current) ? current : controls[0] || close).focus({ preventScroll: true }); }
    else if (!open && restoreFocus && mobile.matches && trigger.isConnected) trigger.focus({ preventScroll: true });
  };
  const keydown = event => {
    if (!open || event.defaultPrevented) return;
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false, true); return; }
    if (event.key !== 'Tab') return;
    const controls = focusable(), first = controls[0], last = controls.at(-1);
    if (!first) { event.preventDefault(); close.focus(); return; }
    if (!sidebar.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  const resize = () => {
    const focusWasInSidebar = sidebar.contains(document.activeElement);
    setOpen(false, mobile.matches && focusWasInSidebar);
  };
  trigger.addEventListener('click', () => setOpen(!open, open));
  close.addEventListener('click', () => setOpen(false, true));
  overlay.addEventListener('click', () => setOpen(false, true));
  document.addEventListener('keydown', keydown);
  mobile.addEventListener('change', resize);
  setOpen(false);
  return { close: () => setOpen(false, true), dispose() { document.removeEventListener('keydown', keydown); mobile.removeEventListener('change', resize); workspace.inert = false; sidebar.inert = false; shellNode.classList.remove('menu-open'); } };
}
function renderLogin(errorMessage = '') {
  delete document.documentElement.dataset.pulse;
  securityView?.sessionEnded();
  securitySummary=null;
  navigationTurn++;runtimeActor=null;startingActor=null;editorChoices.clear();state.data={};
  stopQuotaView();
  stopOnlineUsersView();
  liveTrafficSettingsView?.destroy();liveTrafficSettingsView=null;
  radiusLogsView?.destroy();radiusLogsView=null;
  referenceShell?.destroy();referenceShell=null;referencePages?.dispose();referencePages=null;document.documentElement.dataset.dashboardStyle='clearline';delete document.documentElement.dataset.referenceTheme;
  navigationView?.dispose(); navigationView = null;
  stopUpdatesView(); updateIntent = null;
  stopNasView(); nasIntent = null; state.nasSyncError = ''; state.nasSaveNotice = '';
  clearMatrixColumnFit();
  resetServicesWorkspace();
  state.matrixView = null;
  state.matrixBulk = null;
  state.planTableDrafts.clear(); state.planTableEditing = false;
  closeHelp();
  app.replaceChildren(); app.setAttribute('aria-busy', 'false');
  const form = e('form', { class: 'login-form' }, e('div', { class: 'login-brand' }, brand()), helpHeading('h2', 'heading-4', 'Sign in', 'Use your administrator or reseller account. Accounts are limited to their assigned network access.'));
  if (state.settings.demo) form.append(notice('Demonstration workspace', 'This workspace contains simulated subscribers and usage.'));
  const fields = e('div', { class: 'login-fields' });
  fields.append(field({ name: 'username', label: 'Username or email', type: 'text', required: true, autocomplete: 'username', placeholder: 'admin', maxlength: 254 }), field({ name: 'password', label: 'Password', type: 'password', required: true, autocomplete: 'current-password' }));
  form.append(fields);
  const secondFactor=e('div',{class:'login-fields',hidden:true},field({name:'factor',label:'Authenticator or recovery code',type:'text',autocomplete:'one-time-code',maxlength:128}));form.append(secondFactor);
  const factorField=secondFactor.querySelector('input');
  fields.addEventListener('input',()=>{factorField.value='';factorField.required=false;secondFactor.hidden=true;});
  const error = e('div', { class: `form-error${errorMessage ? '' : ' hide'}`, role: 'alert' }, errorMessage);
  const submit = e('button', { class: 'btn primary', type: 'submit' }, 'Sign in');
  form.append(error, submit);
  form.addEventListener('submit', async ev => {
    ev.preventDefault();submit.disabled=true;submit.ariaBusy='true';submit.textContent='Signing in…';error.classList.add('hide');
    try {
      const d=new FormData(form),factor=String(d.get('factor')||'').trim();
      const response=await api('/auth/login',{method:'POST',body:{username:d.get('username'),password:d.get('password'),...(!secondFactor.hidden&&factor?factorInput(factor):{})}});
      state.actor=response.actor||response;await startWorkspace();
    }catch(err){
      if(err.code==='TOTP_REQUIRED'||err.code==='TOTP_INVALID'){secondFactor.hidden=false;factorField.value='';factorField.required=true;factorField.focus();}
      error.textContent=err.message;error.classList.remove('hide');
    }finally{submit.disabled=false;submit.textContent='Sign in';submit.ariaBusy=null;}
  });
  app.append(e('div', { class: 'login' }, e('section', { class: 'login-intro' }, brand(), e('div', { class: 'login-message' }, helpHeading('h1', '', 'Network operations', 'Manage subscriber access, fair usage and prepaid billing across your accel-ppp network.'))), e('main', { class: 'login-form-wrap', id: 'main' }, form)));
}
function shell() {
  delete document.documentElement.dataset.pulse;
  referenceShell?.destroy();referenceShell=null;document.documentElement.dataset.dashboardStyle='clearline';delete document.documentElement.dataset.referenceTheme;
  navigationView?.dispose(); navigationView = null;
  const p = pages[state.page] || pages.overview;
  const nav = e('nav', { class: 'nav', 'aria-label': 'Main navigation' });
  const navLink = (id, sub = false) => { const page = pages[id], current = id === state.page || id === 'services' && state.page === 'service-edit'; return e('a', { href: `#${id}`, class: sub ? 'nav-sub-link' : '', ...(current ? { 'aria-current': 'page' } : {}), onclick: () => navigationView?.close() }, sub ? null : icon(page.icon), id === 'plans' ? 'Edit all services' : page.nav); };
  for (const id of ['overview', 'subscribers', 'services', 'resellers', 'invoices', 'bypasses', 'sessions', 'nas', 'radius-logs', 'settings', 'updates']) {
    if (pages[id].admin && !isAdmin()) continue;
    if(id==='radius-logs'&&state.actor.read_only)continue;
    if (id !== 'services') { nav.append(navLink(id)); continue; }
    const expanded = state.servicesOpen ?? (Boolean(pages[state.page]?.service) || state.page === 'plans');
    const links = e('div', { class: 'nav-service-links', id: 'services-navigation', hidden: !expanded });
    for (const child of ['services', 'service-resellers', 'static-ips', 'static-prices', 'service-distribution', 'service-counters', 'bandwidth-rules', 'traffic-queues']) if (!pages[child].admin || isAdmin()) links.append(navLink(child, true));
    const toggle = e('button', { type: 'button', class: `nav-group-toggle${pages[state.page]?.service || state.page === 'plans' ? ' is-current' : ''}`, 'aria-expanded': expanded ? 'true' : 'false', 'aria-controls': 'services-navigation', onclick: () => { state.servicesOpen = toggle.getAttribute('aria-expanded') !== 'true'; toggle.setAttribute('aria-expanded', String(state.servicesOpen)); links.hidden = !state.servicesOpen; } }, icon('sliders'), e('span', {}, 'Services'), icon('chevron'));
    nav.append(e('div', { class: 'nav-services' }, toggle, links));
  }
  const initials = (state.actor.name || state.actor.email || 'OP').split(/[\s@.]+/).slice(0, 2).map(s => s[0]).join('').toUpperCase();
  const closeNavigation = e('button', { type: 'button', class: 'icon-button menu-button navigation-close', 'aria-label': 'Close navigation' }, icon('close'));
  const accountName = state.actor.name || state.actor.email;
  const sidebar = e('aside', { class: 'sidebar', id: 'primary-navigation', 'aria-label': 'Navigation panel' }, brand(), closeNavigation, nav, e('div', { class: 'sidebar-bottom' }, e('div', { class: 'sidebar-context' }, e('span', { class: 'caption-5' }, dailyResetTimezone()), help('Daily allowances reset at midnight in the timezone selected in Settings.', 'Daily policy window')), e('div', { class: 'account' }, e('span', { class: 'avatar', 'aria-hidden': 'true' }, initials), e('div', { class: 'account-copy' }, e('p', { class: 'account-name title-4', title: accountName }, accountName), e('p', { class: 'caption-5' }, isAdmin() ? 'Admin' : 'Reseller')), e('button', { type: 'button', class: 'icon-button', 'aria-label': 'Sign out', title: 'Sign out', onclick: signOut }, icon('logout')))));
  const main = e('main', { class: 'content', id: 'main', tabindex: '-1' });
  const menu = e('button', { type: 'button', class: 'icon-button menu-button', 'aria-label': 'Open navigation', 'aria-expanded': 'false', 'aria-controls': sidebar.id, 'aria-haspopup': 'dialog' }, icon('menu'));
  const topbar = e('header', { class: 'topbar' }, e('div', { class: 'topbar-left' }, menu, e('div', { class: 'breadcrumb' }, e('span', {}, p.nav))), e('div', { class: 'topbar-right' }, e('span', { class: 'topbar-date caption-2 muted' }, date(new Date())), state.settings.demo ? e('span', { class: 'environment demo' }, 'Demonstration data') : null, help(`Daily allowances follow the service timezone. NetFlow separates chargeable and bypass traffic; accounting identifies sessions. Reached allowances apply FUP through CoA, expired or suspended accounts disconnect, and a recorded prepaid payment extends service once. Bypass rules affect future flow ingestion; connection speeds still apply. Nexus RADIUS ${state.settings.version}.`, 'How daily policy works')));
  const styleSelect=e('select',{class:'control dashboard-style-switch','aria-label':'Dashboard style',onchange:async event=>{event.target.disabled=true;await changeDashboardStyle(event.target.value);if(event.target.isConnected)event.target.disabled=false;}},e('option',{value:'clearline'},'Clearline'),e('option',{value:'reference'},'Reference style'),e('option',{value:'pulse'},'Pulse'));styleSelect.value='clearline';if(!state.actor.admin_view)$('.topbar-right',topbar).prepend(styleSelect);
  if(isAdmin())$('.topbar-right',topbar).prepend(securityButton());
  const overlay = e('button', { type: 'button', class: 'mobile-overlay', 'aria-label': 'Close navigation', tabindex: -1, hidden: true });
  const workspace = e('div', { class: 'workspace' }, resellerViewBanner(state.actor,returnToAdmin), topbar, main), shellNode = e('div', { class: 'shell' }, sidebar, overlay, workspace);
  app.replaceChildren(shellNode);
  navigationView = mountNavigation(shellNode, sidebar, workspace, menu, closeNavigation, overlay);
  const currentLink = $('[aria-current=page]', nav);
  if (currentLink) { const box = currentLink.getBoundingClientRect(), bounds = nav.getBoundingClientRect(); if (box.bottom > bounds.bottom) nav.scrollTop += box.bottom - bounds.bottom + 8; else if (box.top < bounds.top) nav.scrollTop -= bounds.top - box.top + 8; }
  app.setAttribute('aria-busy', 'false'); return main;
}
async function signOut(event) { const control = event?.currentTarget; if (control?.ariaBusy === 'true') return; if (control) { control.disabled = true; control.ariaBusy = 'true'; } try { await api('/auth/logout', { method: 'POST' }); state.actor = null; state.data = {}; state.matrixDrafts.clear(); state.planTableDrafts.clear(); renderLogin(); } catch (err) { toast(err.message, true); } finally { if (control) { control.disabled = false; control.ariaBusy = null; } } }
function heading(actions = []) { const p = pages[state.page]; return e('div', { class: 'page-heading' }, helpHeading('h1', 'heading-4', p.title, pageHelp()), e('div', { class: 'page-actions' }, button('Refresh', () => loadPage(), '', 'refresh'), actions)); }
function loading() { return e('div', { class: 'loading-page', role: 'status', 'aria-live': 'polite' }, e('span', { class: 'sr-only' }, 'Loading workspace…'), e('div', { class: 'skeleton', 'aria-hidden': 'true' }), e('div', { class: 'skeleton', 'aria-hidden': 'true' }), e('div', { class: 'skeleton', 'aria-hidden': 'true' })); }
async function refreshRuntime(current) {
  const runtime=await api('/settings');
  if(!current())return;
  Object.assign(state.settings,runtime);
  runtimeActor=state.actor;
}
async function startWorkspace() {
  const actor=state.actor;
  startingActor=actor;runtimeActor=null;
  state.settings={...defaultSettings};
  // Settings require authentication. Fetch once alongside this login's UI preferences.
  const [runtime,appearance]=await Promise.all([
    api('/settings').catch(()=>null),
    api('/ui-preferences').catch(()=>({dashboard_style:'clearline',reference_theme:'light'}))
  ]);
  if(!actor||actor!==state.actor)return;
  startingActor=null;
  if(runtime){Object.assign(state.settings,runtime);runtimeActor=actor;}
  state.appearance=appearance;
  if(actor.read_only&&!actor.permissions.includes('view_dashboard_active')&&['','#overview','#ref/overview','#ref/'].includes(location.hash))
    history.replaceState(null,'',appearance.dashboard_style!=='clearline'?'#ref/users':'#subscribers');
  await loadPage({runtimeReady:runtimeActor===actor});
}
function focusMainAfterNavigation(main, requested) { if (requested && main.isConnected && !main.contains(document.activeElement)) main.focus({ preventScroll: true }); }
async function loadPage({ focusMain = false, runtimeReady = false } = {}) {
  if (!state.actor || startingActor===state.actor || !leaveAdminPage()) return;
  const actor=state.actor,turn=++navigationTurn,hash=location.hash;
  const current=()=>turn===navigationTurn&&actor===state.actor&&hash===location.hash;
  editorChoices.clear();
  stopQuotaView();
  stopOnlineUsersView();
  liveTrafficSettingsView?.destroy();liveTrafficSettingsView=null;
  radiusLogsView?.destroy();radiusLogsView=null;referencePages?.stopLiveView();
  stopUpdatesView();
  stopNasView();
  clearMatrixColumnFit();
  closeHelp();
  if(['reference','pulse'].includes(state.appearance.dashboard_style)||location.hash.startsWith('#ref/'))return renderReferenceWorkspace({focusMain,current,runtimeReady});
  const [pageName, search = ''] = location.hash.slice(1).split('?');
  state.page = pageName || 'overview'; state.query = '';
  const requestedFilter = new URLSearchParams(search).get('filter');
  state.invoiceFocus = state.page === 'invoices' ? new URLSearchParams(search).get('id') : null;
  state.filter = recordFilters[state.page]?.some(([value]) => value === requestedFilter) ? requestedFilter : 'all';
  if (!pages[state.page]) { const main = shell(); main.append(e('div', { class: 'empty' }, e('h1', { class: 'heading-4' }, 'This view could not be found'), e('p', {}, 'Choose a workspace view to continue.'), e('a', { class: 'btn primary', href: '#overview' }, 'Open overview'))); focusMainAfterNavigation(main, focusMain); return; }
  if (pages[state.page].admin && !isAdmin()) { location.hash = 'overview'; return; }
  if(state.page==='radius-logs'&&state.actor.read_only){location.hash='overview';return;}
  const page = state.page; const main = shell(); main.append(loading());
  if(page==='radius-logs'){
    const view=createRadiusLogs({api,actor:state.actor,toast,style:'clearline'});radiusLogsView=view;
    await view.render(main,new URLSearchParams(search));if(radiusLogsView===view&&state.actor&&main.isConnected)focusMainAfterNavigation(main,focusMain);return;
  }
  if (page === 'updates') {
    state.updatesLoadError = '';
    try {
      const value = await api('/updates');
      if (page !== state.page || !state.actor || !main.isConnected || $('#main') !== main) return;
      state.data.updates = value;
    } catch (failure) {
      if (page !== state.page || !state.actor || !main.isConnected || $('#main') !== main) return;
      state.updatesLoadError = failure.message;
    }
    if (page === state.page && state.actor && main.isConnected && $('#main') === main) { renderPage(main); focusMainAfterNavigation(main, focusMain); }
    return;
  }
  try {
    if(!runtimeReady && !(runtimeActor===actor && page==='subscribers'))await refreshRuntime(current);
    if(!current()||!main.isConnected)return;
    syncDailyResetContext();
    if (pages[page].service) {
      main.classList.add('services-content');
      await mountServicesWorkspace(main, { route: page, query: new URLSearchParams(search), actor: state.actor, settings: state.settings, api, navigate: navigateServices, help, toast, loading, openBulk: () => navigateServices('plans') });
      focusMainAfterNavigation(main, focusMain);
      return;
    }
    const value=page==='resellers'&&isAdmin()&&!actor.read_only
      ?await adminResellerRows():await api(page==='settings'?'/billing-settings':'/'+page);
    if(!current()||!main.isConnected)return;
    state.data[page==='settings'?'billingSettings':page]=value??[];
    renderPage(main);
    focusMainAfterNavigation(main, focusMain);
  } catch (err) {
    if (!current()||!main.isConnected) return;
    main.replaceChildren(heading(), e('div', { class: 'panel' }, e('div', { class: 'empty' }, icon('info'), e('h2', { class: 'heading-6' }, 'This view could not be loaded'), e('p', {}, err.message), button('Try again', () => loadPage(), 'primary', 'refresh'))));
    focusMainAfterNavigation(main, focusMain);
  }
}
function navigateServices(route, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== null));
  const hash = `#${route}${query.size ? `?${query}` : ''}`;
  if (location.hash === hash) loadPage(); else location.hash = hash;
}
function renderPage(main = $('#main')) {
  closeHelp();
  state.planEditors.clear();
  main.classList.toggle('service-plans-page', state.page === 'plans');
  main.replaceChildren();
  if (state.page === 'updates') return renderUpdates(main);
  const actionMap = { subscribers: ['Add subscriber', () => editSubscriber()], plans: ['Create plan', () => editPlan()], resellers: ['Create reseller', () => editReseller()], invoices: ['Create invoice', () => editInvoice()], bypasses: ['Add bypass subnet', () => editBypass()], nas: ['Add access server', () => editNas()] };
  const a = actionMap[state.page]; const editable = !state.actor.read_only && (!['plans', 'bypasses', 'resellers', 'nas'].includes(state.page) || isAdmin());
  const pageActions = a && editable ? [button(a[0], a[1], 'primary', 'plus')] : [];
  if(state.page==='invoices'&&!state.actor.read_only)pageActions.unshift(button('Customer invoices',()=>{location.hash='#ref/retail-invoices';},'quiet','receipt'));
  main.append(heading(pageActions));
  if (state.page === 'overview') return renderOverview(main);
  if (state.page === 'settings') return renderSettings(main);
  if (state.page === 'nas') mountNasStatus(main);
  const editorHost = e('div', { id: 'editor-host' }), records = listPanel();
  state.planPageTabs = null;
  main.append(editorHost, records);
  if(state.page==='subscribers'){
    state.data.subscribers=(state.data.subscribers||[]).map(localOnlineRow);
    syncOnlineUsersView(records);
    renderTable($('#table-content',records));
    mountQuotaView(records);
  }
  if (state.page === 'invoices' && state.invoiceFocus) {
    const selected = state.data.invoices?.find(row => row.id === state.invoiceFocus);
    if (selected?.status === 'pending') editPayment(selected);
  }
}
function stopNasView() { nasView?.dispose(); nasView = null; }
function stopQuotaView(){
  quotaView?.poller.stop();
  quotaView=null;
}
// Daily totals belong to every subscriber filter, independently of Live watches.
function mountQuotaView(panel){
  stopQuotaView();
  const actor=state.actor,host=$('#table-content',panel);
  const status=e('span',{role:'status',hidden:true});
  $('.panel-footer',panel).append(status);
  const view=quotaView={byId:null};
  const current=()=>quotaView===view&&state.actor===actor&&state.page==='subscribers'&&panel.isConnected;
  function showStatus(text){
    if(status.textContent!==text)status.textContent=text;
    status.hidden=!text;
  }
  view.poller=createQuotaPoller({
    load:()=>api('/reference/users/quota-usage',{timeoutMs:8000}),
    onSnapshot:snapshot=>{
      if(!current())return;
      showStatus(quotaFeedWarning(snapshot));
      view.byId=new Map(snapshot.items.map(item=>[item.id,item]));
      if(applyQuotaUsage(state.data.subscribers,view.byId))host.refreshQuota?.();
    },
    onError:()=>{if(current())showStatus('Quota refresh failed. Showing last known usage.');}
  });
  view.poller.start();
}
function stopOnlineUsersView(){
  if(!onlineUsersView)return;
  const {poller,watch,clients}=onlineUsersView;
  onlineUsersView=null;
  poller?.stop();clients?.remove();watch.controls.remove();watch.destroy();onlineTrafficCells.clear();
}
function onlineRateCell(row,direction){
  const cell=onlineTrafficCells.render(row,direction);
  cell.style.textAlign='right';
  return cell;
}
function onlineIdentityChanged(previous,row){
  return previous.username!==row.username||previous.ifname!==row.ifname||
    (previous.traffic?.status==='restricted')!==(row.traffic?.status==='restricted');
}
function syncOnlineUsersView(panel){
  const indicator=$('.online-traffic-state',panel),enabled=state.page==='subscribers'&&state.filter==='online';
  if(indicator)indicator.hidden=!enabled;
  if(!enabled){stopOnlineUsersView();return;}if(onlineUsersView?.panel===panel)return;
  stopOnlineUsersView();
  const actorId=state.actor.id,watch=createTrafficWatch({element:e,actorId});
  const toolbar=$('.table-toolbar',panel);
  const clients=isAdmin()&&!state.actor.read_only?e('a',{class:'btn small',href:'#ref/pppoe-clients'},'All PPPoE clients'):null;
  if(clients)toolbar.append(clients);
  toolbar.style.flexWrap='wrap';toolbar.append(watch.controls);
  state.data.subscribers=(state.data.subscribers||[]).map(row=>watch.mask(row));
  const view=onlineUsersView={panel,watch,clients};
  view.poller=createOnlineUsersPoller({
    watch,initialRows:state.data.subscribers,startImmediately:true,requireCompleteMembership:true,
    loadTraffic:({query})=>api('/reference/users/online-traffic'+query,{timeoutMs:3000}),
    reloadRows:async()=>(await api('/subscribers',{timeoutMs:3000})).map(localOnlineRow),
    onRows:rows=>{
      const previous=state.data.subscribers;
      // Rate samples carry a copy of the directory from before the last quota poll.
      if(quotaView?.byId)applyQuotaUsage(rows,quotaView.byId);
      const changed=!sameTrafficDirectory(previous,rows)||rows.some((row,i)=>onlineIdentityChanged(previous[i],row)||previous[i].presence_source!==row.presence_source);
      state.data.subscribers=retainTrafficRows(previous,rows);
      if(changed)view.updateDirectory?.();
      onlineTrafficCells.update(state.data.subscribers);
    },
    onState:(value,context)=>{
      const label=onlineTrafficStateLabel(value,context);
      if(indicator&&indicator.textContent!==label)indicator.textContent=label;
    },
    isActive:()=>state.actor?.id===actorId&&state.page==='subscribers'&&state.filter==='online'&&panel.isConnected&&!location.hash.startsWith('#ref/')
  });
}
function nasJobBusy(value) { return Boolean(value?.busy || updateJobBusy(value?.job)); }
function adoptNasStatus(value, actor) {
  if (state.actor?.id !== actor) return;
  state.data.nasStatus = value;
  if (nasIntent?.actor === actor && (value?.job?.id === nasIntent.id || value?.supported === false)) nasIntent = null;
  state.nasSyncError = '';
}
async function requestNasApply({ afterSave = false, retryIntent = null } = {}) {
  if (!isAdmin() || nasIntent?.submitting) return;
  const actor = state.actor.id;
  if (afterSave) state.nasSaveNotice = 'Settings saved.';
  if (nasIntent?.actor === actor && !retryIntent) { nasView?.paint(); return; }
  let snapshot;
  try {
    snapshot = await api('/nas/status', { timeoutMs: 10000 });
    if (state.actor?.id !== actor) return;
    adoptNasStatus(snapshot, actor);
  } catch {
    if (state.actor?.id === actor) { state.nasSyncError = afterSave ? 'Settings were saved. Apply is pending because the RADIUS service could not be reached.' : 'The RADIUS service could not be reached. Check status before trying again.'; nasView?.paint(); }
    return;
  }
  if (retryIntent && nasIntent !== retryIntent) { nasView?.paint(); return; }
  if (snapshot.supported === false) {
    state.nasSaveNotice = afterSave ? 'Settings saved in the demonstration workspace. RADIUS apply is available on an installed server.' : '';
    nasView?.paint(); return;
  }
  if (nasJobBusy(snapshot) || snapshot.can_sync !== true) {
    state.nasSyncError = afterSave ? 'Settings were saved. Another operation is running; apply these settings when it finishes.' : 'Another operation is running. Check status before applying NAS settings.';
    nasView?.paint(); return;
  }
  const intent = retryIntent || { id: crypto.randomUUID(), actor };
  nasIntent = intent; intent.submitting = true; intent.uncertain = false;
  state.nasSyncError = ''; nasView?.paint();
  try {
    const value = await api('/nas/sync', { method: 'POST', body: { request_id: intent.id }, timeoutMs: 10000 });
    if (state.actor?.id !== actor) return;
    adoptNasStatus(value, actor);
    if (nasIntent === intent) nasIntent = null;
  } catch (failure) {
    if (state.actor?.id !== actor) return;
    intent.uncertain = !failure.status || failure.status >= 500;
    if (!intent.uncertain && nasIntent === intent) nasIntent = null;
    state.nasSyncError = intent.uncertain ? 'Apply was requested, but its result is unconfirmed. Check status before retrying the same request.' : 'Settings are saved; apply is pending. Check status and retry when the RADIUS service is ready.';
  } finally {
    intent.submitting = false;
    if (state.actor?.id === actor) { nasView?.paint(); nasView?.refresh(); }
  }
}
function mountNasStatus(main) {
  stopNasView();
  const actor = state.actor?.id;
  let disposed = false, polling = false, timer, sequence = 0;
  const active = () => !disposed && state.page === 'nas' && isAdmin() && state.actor?.id === actor && main.isConnected;
  const status = e('span', { class: 'badge' });
  const message = e('span', { class: 'caption-2 muted' });
  const error = e('div', { class: 'form-error', role: 'alert', hidden: true });
  const apply = button('Apply NAS settings', () => requestNasApply(), '', 'check');
  const check = button('Check status', refreshStatus, 'quiet', 'refresh');
  const retry = button('Retry same request', () => requestNasApply({ retryIntent: nasIntent }), '', 'refresh');
  const panel = e('section', { class: 'panel nas-sync-panel', 'aria-label': 'RADIUS client configuration' },
    e('div', { class: 'nas-sync-line' }, e('div', { class: 'nas-sync-status', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, status,
      help('Saving applies the trusted RADIUS clients automatically. When client addresses or shared secrets change, only the local RADIUS service restarts briefly. Select Check status if an operation is interrupted.', 'Applying NAS settings'), message), e('div', { class: 'nas-sync-actions' }, check, retry, apply)), error);
  main.append(panel);
  const view = { paint, refresh: refreshStatus, dispose() { disposed = true; ++sequence; clearTimeout(timer); } };
  nasView = view;
  function schedule() { clearTimeout(timer); if (active()) timer = setTimeout(refreshStatus, nasJobBusy(state.data.nasStatus) || nasIntent?.uncertain ? 1500 : 12000); }
  function paint() {
    if (!active()) return;
    const value = state.data.nasStatus, intent = nasIntent?.actor === actor ? nasIntent : null;
    const busy = nasJobBusy(value), pending = Boolean(intent?.submitting), uncertain = Boolean(intent?.uncertain);
    const failed = value?.job?.status === 'failed';
    let label = 'Checking status', detail = '', variant = '';
    if (pending) { label = 'Applying settings'; detail = 'Submitting RADIUS settings…'; }
    else if (busy) { label = updateJobBusy(value?.job) ? 'Applying settings' : 'Waiting to apply'; detail = updateJobBusy(value?.job) ? value.job.message : 'Waiting for the current operation to finish.'; }
    else if (uncertain) { label = 'Apply unconfirmed'; detail = 'Check the saved result or retry the same request.'; variant = 'warning'; }
    else if (!value) { label = 'Status unavailable'; detail = 'Check status to reconnect.'; variant = 'warning'; }
    else if (value.supported === false) { label = 'Demonstration'; detail = 'RADIUS apply is available on an installed server.'; }
    else if (failed) { label = 'Apply pending'; detail = value.job.error || value.job.message || 'Check status and retry apply.'; variant = 'warning'; }
    else if (value.pending || !value.applied_revision) { label = 'Apply pending'; detail = 'Saved NAS settings are ready to apply.'; variant = 'warning'; }
    else { label = 'Applied'; detail = value.last_applied_at ? `Last applied ${date(value.last_applied_at, true)}` : 'The RADIUS clients match the saved settings.'; variant = 'success'; }
    status.className = `badge ${variant}`;
    setUpdatesText(status, label); setUpdatesText(message, `${state.nasSaveNotice ? state.nasSaveNotice + ' ' : ''}${detail}`);
    const errorText = state.nasSyncError || '';
    setUpdatesText(error, errorText); error.hidden = !errorText;
    apply.disabled = value?.supported !== true || value?.can_sync !== true || busy || pending || uncertain;
    apply.ariaBusy = pending || busy ? 'true' : null;
    setUpdatesText($('span', apply), pending || busy ? 'Applying…' : failed ? 'Retry apply' : 'Apply NAS settings');
    check.disabled = polling || pending; check.ariaBusy = polling ? 'true' : null;
    retry.hidden = !uncertain; retry.disabled = polling || pending || busy;
  }
  async function refreshStatus() {
    if (!active() || polling) return;
    if (nasIntent?.submitting) { schedule(); return; }
    polling = true; const request = ++sequence; paint();
    try {
      const value = await api('/nas/status', { timeoutMs: 10000 });
      if (!active() || request !== sequence) return;
      adoptNasStatus(value, actor);
    } catch {
      if (!active() || request !== sequence) return;
      state.nasSyncError = state.nasSaveNotice ? 'Settings are saved. Apply status is unavailable; check again shortly.' : 'Apply status is unavailable. Check again shortly.';
    } finally { polling = false; if (active()) { paint(); schedule(); } }
  }
  paint(); refreshStatus();
}
function stopUpdatesView() {
  updatesView?.dispose();
  updatesView = null;
}
function updateJobBusy(job) { return Boolean(job && ['queued', 'running'].includes(job.status)); }
function setUpdatesText(node, value) { const text = String(value ?? ''); if (node.textContent !== text) node.textContent = text; }
function renderUpdates(main) {
  if (!main?.isConnected || state.page !== 'updates' || !isAdmin()) return;
  stopUpdatesView();
  const actor = state.actor?.id;
  let disposed = false, timer, polling = false, sequence = 0, confirmationVersion = null;
  let snapshot = state.data.updates || null, errorText = state.updatesLoadError || '', reconnecting = false;
  const active = () => !disposed && state.page === 'updates' && state.actor?.id === actor && isAdmin() && main.isConnected;
  const current = e('dd', { class: 'title-4' }), latest = e('dd', { class: 'title-4' }), checked = e('dd', { class: 'title-4' });
  const status = e('span', { class: 'badge', id: 'updates-status' });
  const stage = e('p', { class: 'title-4', id: 'updates-stage' });
  const message = e('p', { class: 'caption-2 muted' });
  const progress = e('progress', { class: 'updates-progress', 'aria-label': 'Update operation in progress', hidden: true });
  const error = e('div', { class: 'form-error updates-error', role: 'alert', hidden: true });
  const check = button('Check for updates', () => submit('check'), '', 'refresh');
  const apply = button('Update', () => {
    if (!snapshot?.can_apply || updateIntent || updateJobBusy(snapshot.job)) return;
    confirmationVersion = snapshot.latest_version; paint(); confirm.focus();
  }, 'primary', 'download');
  const retry = button('Retry request', () => { if (updateIntent?.uncertain) submit(updateIntent.action, updateIntent); }, 'small');
  const refresh = button('Check status', () => refreshStatus(), 'small', 'refresh');
  const cancel = button('Cancel', () => { confirmationVersion = null; paint(); apply.focus(); });
  const confirm = button('Update now', () => {
    if (!confirmationVersion || !snapshot?.can_apply || confirmationVersion !== snapshot.latest_version || updateIntent) return;
    const version = confirmationVersion; confirmationVersion = null; submit('apply', null, version);
  }, 'primary', 'download');
  const confirmTitle = e('h2', { class: 'title-4', id: 'updates-confirmation-title' });
  const confirmation = e('div', { class: 'updates-confirmation', role: 'group', 'aria-labelledby': confirmTitle.id, hidden: true }, confirmTitle,
    e('p', { class: 'caption-2' }, 'The dashboard and RADIUS services will restart briefly. Keep this page open to follow the update.'),
    e('div', { class: 'form-actions' }, cancel, confirm));
  main.append(e('div', { class: 'page-heading' }, helpHeading('h1', 'heading-4', 'Updates', pages.updates.description), e('div', { class: 'page-actions' }, check, apply)),
    e('section', { class: 'panel updates-panel', 'aria-label': 'Software updates' },
      e('dl', { class: 'settings-list updates-details' },
        e('div', {}, e('dt', {}, 'Current version'), current), e('div', {}, e('dt', {}, 'Latest version'), latest), e('div', {}, e('dt', {}, 'Last checked'), checked)),
      e('div', { class: 'updates-body' }, e('div', { class: 'updates-state', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, status, stage, message), progress,
        e('p', { class: 'caption-2 muted updates-policy' }, 'Checks run daily. Updates install only after you click Update and confirm.'), error,
        e('div', { class: 'updates-recovery' }, refresh, retry), confirmation)));
  const view = { dispose() { disposed = true; clearTimeout(timer); }, refresh: refreshStatus };
  updatesView = view;
  function schedule() {
    clearTimeout(timer);
    if (active()) timer = setTimeout(refreshStatus, updateJobBusy(snapshot?.job) || updateIntent || reconnecting || !snapshot ? 2500 : 30000);
  }
  function adopt(value) {
    snapshot = value; state.data.updates = value;
    if (value?.current_version) state.settings.version = value.current_version;
    if (updateIntent && value?.job?.id === updateIntent.id) updateIntent = null;
    errorText = ''; reconnecting = false;
  }
  function paint() {
    if (!active()) return;
    const job = snapshot?.job, busy = updateJobBusy(job), pending = Boolean(updateIntent?.submitting), uncertain = Boolean(updateIntent?.uncertain);
    const supported = snapshot?.supported === true;
    const operation = updateIntent?.action || (busy ? job.action : null);
    setUpdatesText(current, snapshot?.current_version || state.settings.version || '—');
    setUpdatesText(latest, snapshot?.latest_version || 'Not checked');
    setUpdatesText(checked, snapshot?.last_checked ? date(snapshot.last_checked, true) : 'Not checked');
    let label = 'Checking status', detail = '', variant = '';
    if (reconnecting) { label = 'Reconnecting'; detail = busy && job.action === 'apply' ? 'The update is running. Saved progress will return when the dashboard reconnects.' : 'The dashboard could not be reached. Checking its saved status again shortly.'; variant = 'warning'; }
    else if (pending || busy) { label = operation === 'apply' ? 'Updating' : 'Checking for updates'; detail = job?.message || (operation === 'apply' ? 'Starting the update…' : 'Checking the latest release…'); }
    else if (uncertain) { label = 'Request unconfirmed'; detail = 'Check the saved status or retry the same request. An update request is never sent again automatically.'; variant = 'warning'; }
    else if (!snapshot) { label = 'Status unavailable'; detail = 'Check status to reconnect.'; variant = 'warning'; }
    else if (!supported) { label = 'Unavailable'; detail = snapshot.message || 'Updates are available on an installed server.'; }
    else if (job?.status === 'failed') { label = job.action === 'apply' ? 'Update failed' : 'Check failed'; detail = job.message || 'The operation did not complete. Check for updates before trying again.'; variant = 'danger'; }
    else if (snapshot.available) { label = 'Update available'; detail = 'Review the latest version, then choose Update when you are ready.'; variant = 'warning'; }
    else if (snapshot.last_checked) { label = 'Up to date'; detail = job?.action === 'apply' && job.status === 'succeeded' ? 'The update finished and the dashboard reconnected.' : 'The installed version is current.'; variant = 'success'; }
    else { label = 'Ready to check'; detail = 'Check for the latest release.'; }
    status.className = `badge ${variant}`; setUpdatesText(status, label);
    const stages = { queued: 'Queued', checking: 'Checking release', downloading: 'Downloading update', verifying: 'Verifying update', backing_up: 'Preparing backup', installing: 'Installing update', probing: 'Checking the new version', restarting: 'Restarting services', reconnecting: 'Reconnecting', complete: 'Complete' };
    setUpdatesText(stage, busy && job.stage ? stages[job.stage] || String(job.stage).replaceAll('_', ' ') : '');
    stage.hidden = !stage.textContent; setUpdatesText(message, detail);
    progress.hidden = !(pending || busy || reconnecting);
    setUpdatesText(error, errorText || (job?.status === 'failed' ? job.error || '' : '')); error.hidden = !error.textContent || reconnecting;
    check.disabled = !supported || pending || busy || uncertain || reconnecting;
    apply.disabled = !supported || snapshot?.can_apply !== true || pending || busy || uncertain || reconnecting;
    check.ariaBusy = (pending || busy) && operation === 'check' ? 'true' : null;
    apply.ariaBusy = (pending || busy) && operation === 'apply' ? 'true' : null;
    setUpdatesText(check.querySelector('span'), (pending || busy) && operation === 'check' ? 'Checking…' : 'Check for updates');
    setUpdatesText(apply.querySelector('span'), (pending || busy) && operation === 'apply' ? 'Updating…' : 'Update');
    refresh.hidden = !(errorText || reconnecting || uncertain || !snapshot); refresh.disabled = polling || pending;
    refresh.ariaBusy = polling ? 'true' : null;
    retry.hidden = !uncertain; retry.disabled = polling || pending || reconnecting;
    setUpdatesText(retry.querySelector('span'), updateIntent?.action === 'apply' ? 'Retry update request' : 'Retry check request');
    if (confirmationVersion && (snapshot?.can_apply !== true || snapshot.latest_version !== confirmationVersion || busy || updateIntent)) confirmationVersion = null;
    confirmation.hidden = !confirmationVersion;
    setUpdatesText(confirmTitle, confirmationVersion ? `Install ${confirmationVersion}?` : '');
    confirm.disabled = pending || busy || uncertain; cancel.disabled = pending;
  }
  async function refreshStatus() {
    if (!active() || polling) return;
    if (updateIntent?.submitting) { schedule(); return; }
    polling = true; const request = ++sequence; paint();
    try {
      const value = await api('/updates');
      if (!active() || request !== sequence) return;
      adopt(value);
    } catch (failure) {
      if (!active() || request !== sequence) return;
      reconnecting = !failure.status || failure.status >= 500;
      errorText = reconnecting ? '' : failure.message;
    } finally { polling = false; if (active()) { paint(); schedule(); } }
  }
  async function submit(action, retryIntent = null, version = null) {
    if (!active() || updateIntent?.submitting || (!retryIntent && (updateIntent || updateJobBusy(snapshot?.job)))) return;
    if (!retryIntent && (snapshot?.supported !== true || action === 'apply' && snapshot.can_apply !== true)) return;
    const intent = retryIntent || { id: crypto.randomUUID(), action, version, actor };
    updateIntent = intent; intent.submitting = true; intent.uncertain = false;
    clearTimeout(timer); ++sequence; errorText = ''; reconnecting = false; confirmationVersion = null; paint();
    try {
      const value = await api(`/updates/${action}`, { method: 'POST', body: { request_id: intent.id, ...(action === 'apply' ? { version: intent.version } : {}) } });
      if (state.actor?.id !== actor) return;
      if (updateIntent === intent) updateIntent = null;
      state.data.updates = value;
      if (active()) adopt(value);
    } catch (failure) {
      if (state.actor?.id !== actor) return;
      if (updateIntent === intent) {
        intent.uncertain = !failure.status || failure.status >= 500;
        if (!intent.uncertain) updateIntent = null;
      }
      if (active()) errorText = intent.uncertain ? 'The request result could not be confirmed. Checking saved update status…' : failure.message;
    } finally {
      intent.submitting = false;
      if (active()) { paint(); schedule(); }
      else if (state.actor?.id === actor) updatesView?.refresh();
    }
  }
  paint(); schedule();
}
function renderSettings(main){
  if(!isAdmin()||state.actor.read_only)return renderBillingSettings(main);
  const actorId=state.actor.id,billing=e('div'),live=e('div');let viewTabs;
  renderBillingSettings(billing);
  const widget=createLiveTrafficSettings({actorId,request:api,element:e,button:(label,action)=>button(label,action,'small'),panel:(title,...contents)=>e('section',{class:'panel'},e('div',{class:'panel-head'},e('h2',{class:'heading-6'},title)),e('div',{class:'panel-body'},...contents)),noteClass:'caption-2 muted',isActive:()=>state.actor?.id===actorId&&state.page==='settings'&&main.isConnected&&viewTabs?.active==='live-traffic'});
  live.append(widget.element);liveTrafficSettingsView=widget;
  const initial=new URLSearchParams(location.hash.split('?')[1]||'').get('tab')==='live-traffic'?'live-traffic':'billing';
  viewTabs=settingsTabs('Settings sections',[{key:'billing',label:'Billing & quota',content:billing},{key:'live-traffic',label:'Live Traffic',content:live}],{active:initial,onChange:key=>{if(key==='live-traffic')void widget.load();}});main.append(viewTabs.element);if(initial==='live-traffic')void widget.load();
}
function renderBillingSettings(main) {
  const saved = state.data.billingSettings, actor = state.actor?.id;
  const currencyNames = new Intl.DisplayNames([navigator.language || 'en'], { type: 'currency' });
  const currencies = Intl.supportedValuesOf('currency').filter(code => new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits <= 2);
  const code = e('select', { class: 'control', id: 'billing-currency', required: true }, currencies.map(value => e('option', { value, selected: value === saved.currency }, `${value} · ${currencyNames.of(value)}`)));
  const quota = e('select', { class: 'control', id: 'billing-quota-unit', required: true }, [[1000000, 'Decimal MB · 1,000,000 bytes'], [1048576, 'Binary MiB · 1,048,576 bytes']].map(([value, label]) => e('option', { value, selected: value === saved.quota_bytes_per_mb }, label)));
  const resetTimezone = e('input', { class: 'control', id: 'billing-daily-reset-timezone', list: 'daily-reset-timezones', required: true, maxlength: 80, value: saved.daily_reset_timezone || dailyResetTimezone(), placeholder: 'Asia/Beirut' });
  const timezones = e('datalist', { id: 'daily-reset-timezones' }, [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone'), resetTimezone.value])].sort().map(value => e('option', { value })));
  const error = e('div', { class: 'form-error', role: 'alert', hidden: true });
  const feedback = e('p', { class: 'caption-2', role: 'status', 'aria-live': 'polite' });
  const submit = e('button', { type: 'submit', class: 'btn primary' }, 'Save settings');
  const reload = button('Reload saved settings', () => loadPage(), 'small'); reload.hidden = true;
  let mustReload = false;
  const form = e('form', {}, e('div', { class: 'form-grid' },
    e('div', { class: 'field' }, e('div', { class: 'field-label-line' }, e('label', { for: code.id }, 'Billing currency'), help('Used for all service prices, reseller overrides, static IP prices, refill packages and new invoices. Billing prices use two decimal places, including LBP. Currencies requiring three decimal places are not supported.', 'Billing currency')), code),
    e('div', { class: 'field' }, e('div', { class: 'field-label-line' }, e('label', { for: quota.id }, 'Quota unit'), help('Controls grouped-service thresholds and refill packages. Threshold numbers stay the same and their byte allowances are recalculated, which may change the active FUP profile. Existing usage remains recorded. Manual service allowances remain in GiB.', 'Quota unit')), quota),
    e('div', { class: 'field' }, e('div', { class: 'field-label-line' }, e('label', { for: resetTimezone.id }, 'Daily reset timezone'), help('Daily quotas reset at midnight in this timezone. Changes affect future daily usage grouping and the current FUP window. Recorded usage is retained; billing periods and scheduled windows keep their existing timezones.', 'Daily reset timezone')), resetTimezone, timezones)),
    e('p', { class: 'caption-2 muted' }, 'Changing currency keeps numeric prices; existing invoices keep their currency. Changing quota unit recalculates allowances from the existing threshold numbers.'),
    error, feedback, e('div', { class: 'form-actions' }, submit, reload));
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (mustReload) return; error.hidden = true; reload.hidden = true; feedback.textContent = '';
    const zone = resetTimezone.value.trim();
    try { if (!zone) throw new Error(); new Intl.DateTimeFormat('en', { timeZone: zone }).format(); }
    catch { error.textContent = 'Enter a valid timezone, for example Asia/Beirut.'; error.hidden = false; resetTimezone.focus(); return; }
    for (const control of [code, quota, resetTimezone, submit]) control.disabled = true;
    submit.ariaBusy = 'true';
    submit.textContent = 'Saving…';
    try {
      const updated = await api('/billing-settings', { method: 'PATCH', body: { currency: code.value, quota_bytes_per_mb: Number(quota.value), daily_reset_timezone: zone, revision: saved.revision } });
      if (state.actor?.id !== actor) return;
      Object.assign(saved, updated); state.settings.billing_currency = updated.currency; state.settings.quota_bytes_per_mb = updated.quota_bytes_per_mb; state.settings.daily_reset_timezone = updated.daily_reset_timezone; syncDailyResetContext();
      for (const [id, entry] of state.matrixDrafts) if (!entry.dirty && !entry.saving) state.matrixDrafts.delete(id);
      for (const [id, entry] of state.planTableDrafts) if (!entry.dirty && !entry.saving) state.planTableDrafts.delete(id);
      feedback.textContent = 'Settings saved.'; toast('Billing and quota settings saved.');
    } catch (failure) {
      const uncertain = !failure.status || failure.status >= 500; mustReload = uncertain || failure.status === 409;
      error.textContent = uncertain ? 'The save result could not be confirmed. Reload saved settings before trying again.' : failure.message;
      error.hidden = false; reload.hidden = !mustReload;
    }
    finally { code.disabled = false; quota.disabled = false; resetTimezone.disabled = false; submit.disabled = mustReload; submit.ariaBusy = null; submit.textContent = 'Save settings'; }
  });
  main.append(e('section', { class: 'panel editor', 'aria-label': 'Billing and quota settings' }, e('div', { class: 'panel-head' }, helpHeading('h2', 'heading-6', 'Billing and quota', 'These settings apply across the service catalogue. Open service drafts keep their edits and may need reloading if their saved revision changes.')), form));
}
function overviewMetric(label, value, detail, href, meta) {
  const valueText = value instanceof Node ? value.textContent : String(value ?? '');
  return e('div', { class: 'overview-stat' }, e('a', { class: 'overview-stat-link', href, 'aria-label': `View ${label.toLowerCase()}: ${valueText}${meta ? `, ${meta}` : ''}` }, e('span', { class: 'overview-stat-label' }, label), e('div', { class: 'overview-stat-value' }, value), meta ? e('span', { class: 'overview-stat-meta caption-5 muted' }, meta) : null), detail ? help(detail, label) : null);
}
function overviewFinancial(values, total, currency) {
  let amounts = Array.isArray(values) ? values.filter(item => /^[A-Z]{3}$/.test(String(item.currency)) && Number.isFinite(Number(item.amount_cents))) : [];
  if (!amounts.length && Number.isFinite(Number(total)) && /^[A-Z]{3}$/.test(String(currency))) amounts = [{ currency, amount_cents: total }];
  if (!amounts.length) return e('span', {}, '—');
  return e('div', { class: 'overview-financial' }, amounts.map(item => e('span', { class: 'overview-currency-value' }, money(item.amount_cents, item.currency), amounts.length > 1 ? ' ' : null, amounts.length > 1 ? e('span', { class: 'overview-currency-code caption-5' }, item.currency) : null)));
}
function overviewActivity(event) {
  const action = String(event.action || 'Activity').replaceAll('_', ' '), detail = String(event.detail || '');
  if (action === 'Service catalogue imported') return { title: detail.match(/\d+ created, \d+ updated, \d+ unchanged$/)?.[0] || 'Service plans configured', action: 'Services configured' };
  if (action === 'Service settings updated') {
    const divider = detail.lastIndexOf(': '), name = divider < 0 ? '' : detail.slice(0, divider);
    const labels = { name: 'Service name', price_cents: 'Prepaid price', currency: 'Billing currency', billing: 'Billing and validity', quota: 'Daily quota', 'base.upload_kbps': 'Basic upload', 'base.download_kbps': 'Basic download', 'base.custom': 'Group profiles and shaping', 'base.framed_pool': 'Address pool', 'base.dns_primary': 'Primary DNS', 'base.dns_secondary': 'Secondary DNS', 'base.address_list': 'Network policy', 'base.editor_profile_settings': 'Grouped profile settings', daily_fup: 'Daily FUP' };
    const fields = divider < 0 ? [] : [...new Set(detail.slice(divider + 2).split(', ').map(key => labels[key] || 'Service settings'))];
    return { title: name || 'Service settings', action: 'Service updated', help: fields.length ? `Changed: ${fields.join(', ')}.` : '' };
  }
  if (action === 'Billing settings updated') return { title: 'Billing and quota settings', action: 'Settings updated', help: detail };
  const payment = action === 'Payment recorded' && /^(.+): (\d+) ([A-Z]{3}) cents$/.exec(detail);
  if (payment) return { title: `${payment[1]} · ${money(payment[2], payment[3])}`, action };
  const friendly = { 'Plan updated': 'Service updated', 'Plan created': 'Service created', 'Service quota settings updated': 'Quota settings updated', 'NAS registered': 'Access server registered' };
  return { title: detail || friendly[action] || action, action: friendly[action] || action };
}
function renderOverview(main) {
  const o = state.data.overview || {}, m = o.metrics || {}, c = o.collector || {}, definitions = o.definitions || {};
  const definition = (key, fallback) => typeof definitions[key] === 'string' ? definitions[key] : fallback;
  const period = definitions.period_label || 'This month', days = num(definitions.expiring_days) || 7;
  const group = (...metrics) => e('div', { class: 'overview-stat-group' }, metrics);
  main.append(e('section', { class: 'overview-stats', 'aria-label': 'Network summary' },
    group(overviewMetric('Online', count(m.online), definition('online', 'Subscribers with a session on this RADIUS server updated within the last 180 seconds.'), '#subscribers?filter=online'), overviewMetric('Offline', count(m.offline ?? Math.max(0, num(m.subscribers) - num(m.online))), definition('offline', 'Subscribers without a current session on this RADIUS server.'), '#subscribers?filter=offline')),
    group(overviewMetric('Active', count(m.active), definition('active', 'Enabled subscriber accounts with a future prepaid expiry and an enabled reseller, when assigned.'), '#subscribers?filter=active'), overviewMetric('Inactive', count(m.inactive), definition('inactive', 'Subscribers without active access, including unpaid, expired, suspended or reseller-disabled accounts.'), '#subscribers?filter=inactive')),
    group(overviewMetric('Stopped', count(m.stopped), definition('stopped', 'Subscriber accounts explicitly suspended.'), '#subscribers?filter=stopped'), overviewMetric('Expiring soon', count(m.expiring_soon), definition('expiring_soon', `Active subscribers whose prepaid service expires within the next ${days} days.`), '#subscribers?filter=expiring_soon')),
    group(overviewMetric('Unpaid invoices', count(m.unpaid_invoices), definition('unpaid_invoices', 'Issued invoices still awaiting payment.'), '#invoices?filter=pending'), overviewMetric('Income', overviewFinancial(m.income_by_currency, m.income_cents, m.income_currency), definition('income', 'Gross payments received during the current calendar month, shown separately by currency.'), '#invoices?filter=paid_this_month', period)),
    group(overviewMetric('New this month', count(m.new_this_month), definition('new_this_month', 'Subscriber accounts created during the current calendar month in the policy timezone.'), '#subscribers?filter=new_this_month'), overviewMetric('Total', count(m.subscribers), 'All subscriber accounts in your workspace.', '#subscribers?filter=all')),
    group(isAdmin() ? overviewMetric('Resellers', count(m.resellers), 'Registered reseller accounts.', '#resellers') : null, overviewMetric('Outstanding balance', overviewFinancial(m.outstanding_by_currency, m.outstanding_cents, m.currency), definition('outstanding', 'The sum of unpaid invoices, shown separately by currency.'), '#invoices?filter=pending'))
  ));
  const traffic = o.traffic || [];
  const chartPanel = e('section', { class: 'panel' }, e('div', { class: 'panel-head' }, helpHeading('h2', 'heading-6', 'Traffic this week', 'Chargeable and bypass usage by policy day. Each flow is attributed to the day it ends.'), e('div', { class: 'legend' }, e('span', { class: 'legend-item' }, e('i', { class: 'swatch' }), 'Chargeable'), e('span', { class: 'legend-item' }, e('i', { class: 'swatch bypass' }), 'Bypass'))));
  const chartBody = e('div', { class: 'panel-body' }, e('div', { class: 'chart-total' }, e('div', {}, e('strong', {}, bytes(m.chargeable_bytes)), e('span', {}, 'Chargeable today')), e('div', {}, e('strong', {}, bytes(m.bypass_bytes)), e('span', {}, 'Bypass today'))));
  if (traffic.some(t => num(t.chargeable_bytes) + num(t.bypass_bytes) > 0)) chartBody.append(trafficChart(traffic));
  else chartBody.append(e('div', { class: 'empty' }, helpHeading('h3', 'title-3', 'Waiting for usage data', 'Traffic appears when a trusted exporter sends flows for an identified subscriber session.')));
  chartPanel.append(chartBody, e('div', { class: 'panel-footer' }, e('span', {}, dailyResetTimezone())));
  const recent = Boolean(c.last_seen) && Date.now() - new Date(c.last_seen).getTime() < 5 * 60 * 1000;
  const exporterSetup = hintedCell(isAdmin() ? e('a', { href: '#nas' }, 'Configure exporter') : 'Flow exporter setup', isAdmin() ? 'Register an access server and its trusted flow exporter in NAS settings.' : 'An administrator can register the access server and trusted flow exporter in NAS settings.', 'Flow exporter setup');
  const policy = e('section', { class: 'panel' }, e('div', { class: 'panel-head' }, helpHeading('h2', 'heading-6', 'Daily policy', 'Current allowance window. Bypass subnet traffic is measured separately and never reduces the allowance.')), e('div', { class: 'policy-summary' }, policyRow('Policy day', dailyDate(new Date())), policyRow('Reset time', '00:00'), policyRow('Timezone', dailyResetTimezone()), policyRow('Quota source', 'Unsampled NetFlow')), e('div', { class: 'collector-health' }, e('span', { class: `health-icon${recent ? '' : ' warning'}` }, icon(recent ? 'check' : 'clock')), e('div', {}, e('p', { class: 'title-4' }, recent ? 'Flow ingestion active' : c.last_seen ? 'No recent flows' : 'No flows received yet'), e('p', { class: 'caption-5 muted' }, c.last_seen ? `Last received ${date(c.last_seen, true)}` : exporterSetup))));
  $('.policy-summary', policy).append(policyRow('Using FUP speed', e('a', { href: '#subscribers?filter=fup', 'aria-label': 'View subscribers using FUP speed' }, count(m.fup))));
  main.append(e('div', { class: 'dashboard-grid' }, chartPanel, policy));
  const events = o.events || [];
  const activity = e('section', { class: 'panel' }, e('div', { class: 'panel-head' }, helpHeading('h2', 'heading-6', 'Recent activity', 'Changes and billing actions. Refresh this view for the latest events.'), e('span', { class: 'caption-5 muted' }, `${count(c.accepted_batches)} flow batches accepted`)));
  if (events.length) activity.append(e('ul', { class: 'activity-list' }, events.slice(0, 7).map(event => { const item = overviewActivity(event); return e('li', {}, e('div', { class: 'activity-copy' }, e('p', {}, item.help ? hintedCell(item.title, item.help, item.action) : item.title), e('p', { class: 'caption-5 muted' }, item.action)), e('time', { datetime: event.created_at }, date(event.created_at, true))); })));
  else activity.append(emptyState('No activity yet', 'Add a service plan and your first subscriber to begin managing access and prepaid billing.', 'grid'));
  activity.append(e('div', { class: 'panel-footer' }, e('span', {}, `${count(c.rejected_batches)} flow batches rejected`)));
  main.append(activity);
}
function policyRow(label, value) { return e('div', { class: 'policy-row' }, e('span', { class: 'muted' }, label), e('strong', {}, value)); }
function trafficChart(traffic) {
  const rows = traffic.slice(-7), max = Math.max(1, ...rows.map(t => Math.max(num(t.chargeable_bytes), num(t.bypass_bytes)))), w = 560, h = 220, step = w / Math.max(rows.length, 1);
  const chart = svg('svg', { viewBox: `0 0 ${w} ${h}`, class: 'traffic-svg', role: 'img', 'aria-label': 'Daily chargeable and bypass traffic in the last seven days' });
  [0, 1, 2, 3].forEach(i => chart.append(svg('line', { x1: 0, x2: w, y1: 16 + i * 56, y2: 16 + i * 56, class: 'chart-grid' })));
  rows.forEach((t, i) => {
    const x = step * i + step / 2; const bw = Math.min(24, step / 3);
    [['chargeable_bytes', 'chargeable', -bw - 2], ['bypass_bytes', 'bypass', 2]].forEach(([key, cls, offset]) => { const bh = Math.max(num(t[key]) ? 2 : 0, num(t[key]) / max * 160); chart.append(svg('rect', { x: x + offset, y: 184 - bh, width: bw, height: bh, rx: 3, class: `chart-bar ${cls}` }, svg('title', {}, `${t.day}: ${bytes(t[key])} ${cls}`))); });
    const d = new Date(`${t.day}T12:00:00Z`); const label = Number.isNaN(d.getTime()) ? String(t.day).slice(-5) : d.toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' }); chart.append(svg('text', { x, y: 212, 'text-anchor': 'middle', class: 'chart-axis' }, label));
  }); return chart;
}
function emptyState(title, message, iconName, action) { return e('div', { class: 'empty' }, helpHeading('h3', 'heading-6', title, message), action); }
async function adminResellerRows(){
  const rows=[];
  for(let page=1;;page++){
    const data=await api('/reference/resellers?page='+page+'&page_size=500');
    if(Array.isArray(data))return data;
    rows.push(...data.items);
    if(!data.items.length||rows.length>=data.total||!data.total)return rows;
  }
}
function clearlineGrid(page,rows) {
  const actor=state.actor;
  if(!actor||actor.role!=='admin'||actor.read_only)return null;
  const options={actor,api,request:(path,opts)=>api('/reference'+path,opts),toast,refresh:()=>loadPage()};
  if(page==='resellers')return resellerGrid({...options,rows,settings:state.settings,
    openAccount:row=>editReseller(row),loginAs:loginAsReseller});
  if(page==='nas')return createAdminCells({...options,
    save:async(row,changes)=>{
      await api('/nas/'+encodeURIComponent(row.id),{method:'PATCH',body:{...changes,revision:row.revision}});
    },afterSave:()=>requestNasApply({afterSave:true})});
  return null;
}
function openOnlineTorch(row){
  const actor=state.actor;
  if(!canShowOnlineTorch(actor,row))return;
  const {id,username}=row;
  const current=()=>canShowOnlineTorch(actor,row)&&row.id===id&&row.username===username;
  const {dialog,body,actions}=detailsDialog('Torch '+username,TORCH_HELP);
  const status=e('p',{role:'status'},'Choose Run Torch to collect one short sample.');
  const result=e('div');
  const run=button('Run Torch',()=>void controller.run(),'primary');
  const controller=createTorchController({
    subscriberId:id,request:(path,options)=>{
      if(!current())throw Object.assign(Error('Session changed'),{status:409});
      return api('/reference'+path,options);
    },
    isActive:()=>dialog.open&&state.actor===actor,
    onChange:({busy,error,result:value})=>{
      run.disabled=busy;
      run.textContent=busy?'Sampling…':'Run Torch';
      body.setAttribute('aria-busy',String(busy));
      status.textContent=busy?'Collecting one short NAS sample…':error||'';
      result.replaceChildren();
      if(!current()){run.disabled=true;status.textContent='The user changed or went offline. Reopen Torch from Online Users.';return;}
      if(!value)return;
      status.textContent=value.target+' · '+date(value.at,true)+' · '+value.packets+' packets in '+value.sample_seconds.toLocaleString(undefined,{maximumFractionDigits:3})+' s'+(value.limited?' · sample limit reached':'');
      if(!value.flows.length){result.append(e('p',{},'No traffic observed during this sample.'));return;}
      const headers=['Source','Destination','Protocol','Ports (src / dst)','Upload','Download','Packets'];
      result.append(e('div',{class:'table-wrap',role:'region',tabindex:0,'aria-label':'Sampled traffic flows'},
        e('table',{class:'data-table'},
          e('thead',{},e('tr',{},headers.map(label=>e('th',{scope:'col'},label)))),
          e('tbody',{},value.flows.map(flow=>e('tr',{},[flow.src,flow.dst,flow.protocol,
            (flow.src_port??'—')+' / '+(flow.dst_port??'—'),formatTrafficRate(flow.upload_bps),
            formatTrafficRate(flow.download_bps),flow.packets].map(text=>e('td',{},String(text)))))))));
    }
  });
  body.append(status,result);
  actions.replaceChildren(button('Close',()=>dialog.close()),run);
  dialog.addEventListener('close',()=>controller.destroy(),{once:true});
}
function onlineTorchAction(row){
  return canShowOnlineTorch(state.actor,row)?rowActions(planAction('Torch','Torch for '+row.username,()=>openOnlineTorch(row))):'—';
}
function subscriberIdentity(row) {
  const login=state.actor.read_only?row.username:e('button',{
    type:'button',class:'subscriber-login',onclick:()=>editSubscriber(row),
    'aria-label':'Open subscriber '+row.username
  },row.username);
  return cell(row.name,[login,row.provisioning_required?' · PPP password needed':null]);
}
function clearlineUserSelection() {
  const actor=state.actor;
  if(!actor||actor.read_only||!['admin','reseller'].includes(actor.role))return null;
  const selected=new Map(),entries=new Map(),limit=10000;
  const all=e('input',{type:'checkbox','aria-label':'Select all visible subscribers',onchange:()=>selectAll(all.checked)});
  const actions=createUserSelection({actor,settings:state.settings,request:(path,opts)=>api('/reference'+path,opts),
    toast,refresh:()=>loadPage(),clear:()=>selectAll(false)});
  function publish(){
    all.disabled=!entries.size||entries.size>limit;
    all.title=entries.size>limit?'Narrow the list to '+limit+' users to select all.':'Select all visible subscribers';
    all.checked=!!entries.size&&selected.size===entries.size;
    all.indeterminate=!!selected.size&&!all.checked;
    actions.update([...selected.keys()].map(id=>entries.get(id).row));
  }
  function mark(entry,checked){
    const {row,node,input}=entry;
    if(checked&&!selected.has(row.id)&&selected.size>=limit){
      input.checked=false;
      toast('Choose up to '+limit+' users per action.',true);
      return;
    }
    if(checked)selected.set(row.id,row.username);
    else selected.delete(row.id);
    input.checked=checked;
    node.classList.toggle('is-selected',checked);
    node.setAttribute('aria-selected',String(checked));
  }
  function selectAll(checked){
    if(checked&&entries.size>limit)return;
    for(const entry of entries.values())mark(entry,checked);
    publish();
  }
  function attach(row,node){
    const input=node.cells[0].firstElementChild,entry={row,node,input};
    entries.set(row.id,entry);
    node.classList.add('is-selectable');
    mark(entry,selected.get(row.id)===row.username);
    input.onchange=()=>{mark(entry,input.checked);publish();};
    node.addEventListener('click',event=>{
      if(event.target.closest('button,a,input,label,select,textarea,summary,[role="button"]'))return;
      mark(entry,!input.checked);publish();
    });
  }
  // Remove hidden and renamed accounts from the selection on a filter or live refresh.
  function sync(rows){
    const visible=new Set(rows.map(row=>row.id));
    for(const id of entries.keys())if(!visible.has(id)){entries.delete(id);selected.delete(id);}
    for(const row of rows){
      const entry=entries.get(row.id);
      entry.row=row;
      if(selected.has(row.id)&&selected.get(row.id)!==row.username)mark(entry,false);
    }
    publish();
  }
  return {element:actions.element,attach,sync,column:[all,row=>e('input',{type:'checkbox','aria-label':'Select '+row.username})]};
}
function listPanel() {
  const page = state.page, rows = state.data[page] || [];
  const input = e('input', { type: 'search', class: 'control', placeholder: `Search ${pages[page].nav.toLowerCase()}…`, 'aria-label': `Search ${pages[page].nav.toLowerCase()}`, oninput: ev => { state.query = ev.target.value.toLowerCase(); renderTable($('#table-content')); } });
  const toolbar = e('div', { class: 'table-toolbar' }, e('div', { class: 'search' }, icon('search'), input));
  if (recordFilters[page]) toolbar.append(e('select', { class: 'control filter-select', 'aria-label': `Filter ${page}`, onchange: ev => { state.filter = ev.target.value; history.replaceState(null, '', `#${page}${state.filter === 'all' ? '' : `?filter=${encodeURIComponent(state.filter)}`}`); if(page==='subscribers')syncOnlineUsersView(panel);renderTable(tableContent); } }, recordFilters[page].map(([value, label]) => e('option', { value, selected: value === state.filter }, label))));
  else toolbar.append(e('span', { class: 'caption-5 muted' }, plural(rows.length, 'record')));
  const tableContent = e('div', { id: 'table-content' });
  const grid=tableContent.adminGrid=clearlineGrid(page,rows);
  const selection=tableContent.userSelection=page==='subscribers'?clearlineUserSelection():null;
  const panel = e('section', { class: 'panel', 'aria-label': pages[page].nav }, toolbar, grid?(page==='resellers'?grid.bar:grid.bar()):null, selection?.element, tableContent, e('div', { class: 'panel-footer' }, e('span', { id: 'result-count' }, plural(rows.length, 'record')), page === 'subscribers' ? e('span', {}, `Daily usage · ${dailyResetTimezone()}`) : help('Values reflect the last refresh.', 'Record freshness')));
  if(page==='subscribers')$('.panel-footer',panel).append(e('span',{class:'online-traffic-state',title:ONLINE_TRAFFIC_HELP,hidden:state.filter!=='online'},'Checking rates…'));
  // Subscriber rows need the active view's Live controls before first paint.
  if(page!=='subscribers')renderTable(tableContent);
  return panel;
}
const trafficSampleFields=new Set(['download_bps','upload_bps','presence_source','presence_observed_at','last_accounting_at','accounting_fresh']);
function visibleListRows(host) {
  const page=state.page,online=page==='subscribers'&&state.filter==='online';
  let rows=state.data[page]||[];
  if (page === 'subscribers' && state.filter !== 'all') rows = rows.filter(r => state.filter === 'expired' ? expired(r) : state.filter === 'suspended' ? r.status === 'suspended' : state.filter === 'offline' ? !r.online : Boolean(r[state.filter]));
  if (page === 'invoices' && state.filter !== 'all') rows = rows.filter(r => state.filter === 'paid_this_month' ? r.paid_this_month : r.status === state.filter);
  // Subscriber search should not start matching a timestamp or a passing bit rate.
  if(state.query)rows=rows.filter(row=>{
    const values=online?Object.keys(row).filter(key=>!trafficSampleFields.has(key)).map(key=>row[key]):Object.values(row);
    return (values.filter(value=>typeof value!=='object').join(' ')+' '+(state.matrixDrafts.get(row.id)?.draft.fields.name||'')).toLowerCase().includes(state.query);
  });
  const countNode=$('#result-count',host.closest('.panel')||document),label=plural(rows.length,'record');
  if(countNode&&countNode.textContent!==label)countNode.textContent=label;
  return rows;
}
function onlineDirectoryUpdater(host,body,columns,makeRow){
  const entries=new Map();
  const empty=e('tr',{},e('td',{colspan:columns.length},'No matching records'));
  // Reuse selection and rate controls when live samples arrive.
  const fields={
    Subscriber:['name','username','provisioning_required'],'Service plan':['plan_name','reseller_name'],
    'Daily quota':['quota_bytes','used_bytes','bypass_bytes','free_time_bytes','network_bypass_bytes','fup'],
    Access:['status','reseller_status','valid_until','fup','monthly_fup','fup_level','online','presence_source'],
    'Service until':['valid_until']
  };
  return function updateDirectory(rows=visibleListRows(host)){
    const visible=new Set(rows.map(row=>row.id));
    for(const [id,entry] of entries)if(!visible.has(id)){entry.node.remove();entries.delete(id);}
    if(!rows.length){host.userSelection?.sync(rows);if(!empty.parentNode)body.append(empty);return;}
    empty.remove();
    let cursor=body.firstElementChild;
    for(const row of rows){
      let entry=entries.get(row.id);
      if(!entry){
        const node=makeRow(row);
        entry={node};entries.set(row.id,entry);
      }else{
        const before=entry.before;
        if(host.userSelection&&before.username!==row.username)entry.node.cells[0].firstElementChild.setAttribute('aria-label','Select '+row.username);
        columns.forEach(([label,render],i)=>{
          const changed=label==='Actions'?canShowOnlineTorch(state.actor,before)!==canShowOnlineTorch(state.actor,row)||before.username!==row.username:
            label==='Live'?onlineIdentityChanged(before,row):fields[label]?.some(key=>before[key]!==row[key]);
          if(changed)entry.node.cells[i].replaceChildren(render(row));
        });
      }
      entry.before={...row};
      if(entry.node===cursor)cursor=cursor.nextElementSibling;
      else if(entry.node.parentNode&&body.moveBefore)body.moveBefore(entry.node,cursor);
      else body.insertBefore(entry.node,cursor);
    }
    host.userSelection?.sync(rows);
  };
}
function renderTable(host) {
  if (!host) return;
  const page=state.page,view=page==='subscribers'&&state.filter==='online'?onlineUsersView:null;
  if(view?.updateDirectory)return view.updateDirectory();
  if(page==='subscribers')host.refreshQuota=null;
  const scrollLeft=$('.table-wrap',host)?.scrollLeft??0;
  const rows=visibleListRows(host);
  if (page === 'plans') return renderServiceMatrix(host, rows);
  if (!rows.length&&!view) {
    host.userSelection?.sync(rows);
    const messages = { subscribers: ['Your subscriber directory starts here', 'Create a plan, then add a subscriber. Issue an invoice and record payment to activate their service.'], plans: ['Create your first service plan', 'Define the prepaid price, normal speed, daily allowance and FUP speed for your subscribers.'], resellers: ['Give resellers their own workspace', 'Each reseller receives a separate login and can manage only their assigned subscribers and invoices.'], invoices: ['No invoices to show', 'Create an invoice for a subscriber, then record a payment to activate or renew service.'], bypasses: ['Choose which traffic is free of quota', 'Add a remote IPv4 or IPv6 subnet. Matching traffic will appear as bypass usage.'], sessions: ['Waiting for RADIUS accounting', 'Sessions will appear when accel-ppp sends Start or Interim accounting records for a registered subscriber.'], nas: ['Connect your access network', 'Register the NAS address, CoA secret and flow exporter address of your accel-ppp server.'] };
    const [title, desc] = state.query || state.filter !== 'all' ? ['No matching records', 'Try another search or change the current filter.'] : messages[page]; host.replaceChildren(emptyState(title, desc, pages[page].icon)); return;
  }
  const definitions = {
    subscribers: [['Subscriber', subscriberIdentity], ['Service plan', r => cell(r.plan_name, r.reseller_name || 'Direct account')], ...(state.filter==='online'?[['Live',r=>onlineUsersView.watch.checkbox(r)],['Download',r=>onlineRateCell(r,'download')],['Upload',r=>onlineRateCell(r,'upload')]]:[]), ['Daily quota', quotaCell], ['Access', subscriberStatus], ['Service until', r => cell(date(r.valid_until), expired(r) ? 'Payment required' : null)]],
    plans: planColumns(),
    resellers: [['Reseller', r => cell(r.name, r.email)], ['Subscribers', r => count(r.subscriber_count)], ['Outstanding', r => overviewFinancial(r.outstanding_by_currency,r.outstanding_cents,r.currency)], ['Account', r => badge(r.status || 'Active', r.status === 'suspended' ? 'danger' : 'success')], ['Created', r => date(r.created_at)]],
    invoices: [['Invoice', r => cell(r.number || r.id, date(r.created_at))], ['Subscriber', r => cell(r.subscriber_name || r.username, r.username)], ['Item', r => cell(r.plan_name, r.kind === 'refill' ? 'Daily quota refill' : servicePeriod(r))], ['Amount', r => money(r.amount_cents, r.currency)], ['Status', r => badge(r.status === 'paid' ? 'Paid' : r.status === 'cancelled' ? 'Cancelled' : 'Awaiting payment', r.status === 'paid' ? 'success' : r.status === 'cancelled' ? '' : 'warning')], ['', r => rowActions(r.status === 'pending' ? button('Record payment', () => editPayment(r), 'small', 'receipt') : e('span', { class: 'caption-5 muted' }, r.status === 'paid' ? r.payment_reference || 'Payment recorded' : 'Cancelled'))]],
    bypasses: [['Subnet name', r => cell(r.name)], ['Remote subnet', r => e('span', { class: 'mono' }, r.cidr)], ['Scope', () => badge('All subscribers', 'success')], ['Added', r => date(r.created_at)], ...(isAdmin() ? [['', r => rowActions(button('Remove', () => deleteBypass(r), 'small danger', 'trash'))]] : [])],
    sessions: [['Subscriber', r => cell(r.subscriber_name || r.name || r.username, r.username)], ['Address', r => e('span', { class: 'mono' }, r.framed_ip || '—')], ['Access server', r => cell(r.nas_name || r.nas_ip, r.session_id || r.acct_session_id)], ['Accounting traffic', r => hintedCell(`${bytes(r.input_bytes)} up / ${bytes(r.output_bytes)} down`, 'Accounting totals include bypass traffic.', 'Accounting traffic')], ['Status', r => r.ended_at || r.stopped_at || r.status === 'stopped' ? badge('Ended') : r.online === false ? badge('Stale accounting', 'warning') : badge('Online', 'success')], ['Policy delivery', r => r.ended_at || r.online === false ? '—' : r.coa_error ? cell(badge('Retrying CoA', 'warning'), `${count(r.coa_attempts)} attempts · ${r.coa_error}`) : r.applied_policy ? badge('Acknowledged', 'success') : badge('Pending')], ['Last update', r => date(r.updated_at || r.last_seen, true)]],
    nas: [['Access server', r => cell(r.name, r.ip)], ['Flow exporter', r => e('span', { class: 'mono' }, r.exporter_ip)], ['Shaper profile', r => badge(r.rate_profile === 'dashboard-split' ? 'Dashboard split' : 'Standard Filter-Id')], ['CoA port', r => String(r.coa_port)], ['Added', r => date(r.created_at)], ['', r => rowActions(planAction('Settings', `Settings for ${r.name}`, () => editNas(r), 'sliders'))]],
  };
  const grid=host.adminGrid;
  if(page==='subscribers'&&state.filter==='online'&&canRunUserDiagnostics(state.actor))definitions.subscribers.push(['Actions',onlineTorchAction]);
  if(host.userSelection)definitions.subscribers.unshift(host.userSelection.column);
  if(grid&&page==='resellers'){
    definitions.resellers=grid.columns.map(c=>[c.label,r=>{
      const v=c.value?c.value(r):r[c.key];
      return c.render?c.render(r,v):String(v??'—');
    }]);
  }
  if(grid&&page==='nas'){
    const edit=(name,label,config={})=>[label,r=>grid.cell(r,{name,label,required:true,...config},r[name])];
    definitions.nas=[edit('name','Access server'),edit('ip','NAS IP'),edit('exporter_ip','Flow exporter'),
      edit('rate_profile','Shaper profile',{type:'select',options:['filter-id','dashboard-split']}),
      edit('coa_port','CoA port',{type:'number',min:1,max:65535,step:1}),...definitions.nas.slice(-2)];
  }
  const columns = definitions[page];
  const makeRow=row=>{
    const node=e('tr',view?{'data-traffic-id':row.id}:{},columns.map(([,render])=>e('td',{},render(row))));
    host.userSelection?.attach(row,node);
    return node;
  };
  const body=e('tbody',{},page==='subscribers'?[]:rows.map(makeRow));
  if(page==='subscribers'){
    host.refreshQuota=onlineDirectoryUpdater(host,body,columns,makeRow);
    if(view)view.updateDirectory=host.refreshQuota;
    host.refreshQuota(rows);
  }else host.userSelection?.sync(rows);
  const table = e('table', { class: 'data-table', 'data-page': page }, e('caption', { class: 'sr-only' }, pages[page].nav), e('thead', {}, e('tr', {}, columns.map(([label]) => e('th', { scope: 'col' }, label || e('span', { class: 'sr-only' }, 'Actions'))))),body);
  host.replaceChildren(e('div', { class: 'table-wrap', role: 'region', tabindex: '0', 'aria-label': `${pages[page].nav} table; scroll horizontally for more columns` }, table));
  const wrap=$('.table-wrap',host);wrap.scrollLeft=scrollLeft;
}
function serviceMatrixEntry(row) {
  let entry = state.matrixDrafts.get(row.id);
  if (!entry || (!entry.dirty && !entry.saving && entry.draft.base.edit_revision !== row.edit_revision)) {
    entry = { draft: createMatrixDraft(row), dirty: false, saving: false, error: '', conflict: false, bindings: [] };
    state.matrixDrafts.set(row.id, entry);
  }
  return entry;
}
function serviceMatrixQos(stage) {
  try { return parseMatrixQos(stage); }
  catch { return { groups: new Map(), flows: new Map(), queues: new Map(), categories: new Map() }; }
}
function matrixRateValue(value) { const match = /^(\d+)k$/.exec(String(value ?? '')); return match ? match[1] : ''; }
function clearMatrixColumnFit() {
  state.matrixFitCleanup?.(); state.matrixFitCleanup = null;
}
function serviceMatrixBulkState() {
  const actor = state.actor?.id || '';
  if (!state.matrixBulk || state.matrixBulk.actor !== actor) state.matrixBulk = { actor, saving: false, error: '', message: '', ambiguous: false };
  return state.matrixBulk;
}
function syncMatrixSaveBar() {
  const bulk = serviceMatrixBulkState(), dirty = [...state.matrixDrafts.values()].filter(entry => entry.dirty).length, busy = bulk.saving || bulk.checking || bulk.reloading;
  const summary = dirty ? `${plural(dirty, 'service')} with unsaved changes` : 'No unsaved service changes';
  if (bulk.summaryNode) bulk.summaryNode.textContent = bulk.saving ? `Saving ${plural(bulk.submitted || dirty, 'service')}…` : `${summary}${bulk.message ? ` · ${bulk.message}` : ''}`;
  if (bulk.saveNode) { bulk.saveNode.disabled = busy || dirty === 0; bulk.saveNode.ariaBusy = bulk.saving ? 'true' : null; bulk.saveNode.textContent = bulk.saving ? 'Saving all changes…' : 'Save all changes'; }
  if (bulk.revertNode) bulk.revertNode.disabled = busy || dirty === 0;
  if (bulk.errorNode) { bulk.errorNode.textContent = bulk.error; bulk.errorNode.hidden = !bulk.error; }
  if (bulk.checkNode) { bulk.checkNode.hidden = !bulk.ambiguous; bulk.checkNode.disabled = busy; bulk.checkNode.ariaBusy = bulk.checking ? 'true' : null; }
  if (bulk.addGroupNode) bulk.addGroupNode.disabled = busy || !(state.data.plans || []).some(importedPlan);
  if (bulk.addFupNode) bulk.addFupNode.disabled = busy || !(state.data.plans || []).some(importedPlan);
}
function renderMatrixSaveBar() {
  const bulk = serviceMatrixBulkState();
  bulk.summaryNode = e('span', { class: 'matrix-save-summary caption-5', 'aria-live': 'polite' });
  bulk.saveNode = button('Save all changes', saveAllServiceMatrixChanges, 'primary');
  bulk.revertNode = button('Revert all changes', revertAllServiceMatrixChanges);
  bulk.checkNode = button('Check saved revisions', checkMatrixSavedRevisions, 'small');
  bulk.addGroupNode = button('Add group', () => {
    bulk.groupDraft ||= { name: '', speed: '1000' };
    bulk.groupDraft.open = true; if (bulk.fupDraft) bulk.fupDraft.open = false; renderTable($('#table-content'));
    $('#matrix-new-group-name')?.focus();
  }, 'small', 'plus');
  bulk.addFupNode = button('Add FUP level', () => {
    bulk.fupDraft ||= { plan: 'all', threshold: '' };
    bulk.fupDraft.open = true; if (bulk.groupDraft) bulk.groupDraft.open = false; renderTable($('#table-content'));
    $('#matrix-new-fup-service')?.focus();
  }, 'small', 'plus');
  bulk.errorNode = e('div', { class: 'matrix-global-error form-error', role: 'alert', tabindex: -1, hidden: !bulk.error });
  const bar = e('div', { class: 'matrix-global-actions' }, bulk.summaryNode, e('div', { class: 'matrix-global-buttons' }, bulk.addGroupNode, bulk.addFupNode, bulk.saveNode, bulk.revertNode, bulk.checkNode), bulk.errorNode);
  syncMatrixSaveBar(); return bar;
}
function renderMatrixFupCreator() {
  const bulk = serviceMatrixBulkState(), draft = bulk.fupDraft;
  if (!isAdmin() || !draft?.open) return null;
  const plans = (state.data.plans || []).filter(importedPlan);
  const service = e('select', { class: 'control', id: 'matrix-new-fup-service', onchange: event => { draft.plan = event.target.value; } }, e('option', { value: 'all', selected: draft.plan === 'all' }, 'All grouped services'), plans.map(plan => e('option', { value: plan.id, selected: draft.plan === plan.id }, plan.name)));
  const threshold = e('input', { class: 'control', id: 'matrix-new-fup-threshold', type: 'number', required: true, min: 0.000001, max: 9000000000, step: 'any', value: draft.threshold, oninput: event => { draft.threshold = event.target.value; } });
  const error = e('div', { class: 'form-error', role: 'alert', hidden: !draft.error }, draft.error);
  const submit = e('button', { class: 'btn primary', type: 'submit' }, 'Add FUP level to drafts');
  const cancel = button('Cancel', () => { draft.open = false; draft.error = ''; renderTable($('#table-content')); bulk.addFupNode?.focus(); });
  const form = e('form', { class: 'matrix-add-group' }, helpHeading('h3', 'title-3', 'Add FUP level', 'Adds one level to the selected service or all grouped services, including hidden services. Rates start from each service’s last profile. Save all changes persists the new level.'),
    e('div', { class: 'form-grid' }, e('div', { class: 'field' }, e('label', { for: service.id }, 'Services'), service), e('div', { class: 'field' }, e('label', { for: threshold.id }, `Daily threshold (${state.settings.quota_bytes_per_mb === 1048576 ? 'MiB' : 'MB'})`), threshold)),
    error, e('div', { class: 'form-actions' }, submit, cancel));
  const busy = bulk.saving || bulk.checking || bulk.reloading;
  for (const control of [service, threshold, submit, cancel]) control.disabled = busy;
  form.addEventListener('submit', event => {
    event.preventDefault(); if (bulk.saving || bulk.checking || bulk.reloading) return;
    try {
      const targets = plans.filter(plan => draft.plan === 'all' || plan.id === draft.plan).map(serviceMatrixEntry);
      if (!targets.length) throw new Error('Choose a grouped service.');
      const amount = Number(draft.threshold);
      if (!draft.threshold.trim() || !Number.isFinite(amount) || amount <= 0) throw new Error('Enter a positive daily threshold.');
      const prepared = targets.map(entry => {
        const next = structuredClone(entry.draft), mb = Number(next.fields.mb);
        if (!Number.isSafeInteger(amount * mb)) throw new Error('The threshold must represent a whole number of bytes for every selected service.');
        if (next.stages.slice(1).some(stage => !String(stage.threshold_mb).trim() || !Number.isFinite(Number(stage.threshold_mb)))) throw new Error(`Correct the existing thresholds for ${entry.draft.base.name} first.`);
        if (amount <= Math.max(0, ...next.stages.slice(1).map(stage => Number(stage.threshold_mb)))) throw new Error(`The threshold must exceed the last level for ${entry.draft.base.name}.`);
        const added = addMatrixFup(next); added.threshold_mb = amount.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
        return { entry, next, index: next.stages.length - 1 };
      });
      for (const { entry, next } of prepared) { entry.draft = next; entry.dirty = true; entry.error = ''; entry.conflict = false; }
      const target = prepared.reduce((latest, item) => item.index > latest.index ? item : latest);
      if (state.matrixView) state.matrixView.activeGroup = `FUP profile ${target.index}`;
      bulk.fupDraft = { plan: 'all', threshold: '', open: false }; bulk.message = ''; if (!bulk.ambiguous) bulk.error = '';
      renderTable($('#table-content')); revealServiceMatrixEntry(target.entry, `stages.${target.index}.threshold_mb`);
    } catch (failure) { draft.error = failure.message; error.textContent = failure.message; error.hidden = false; }
  });
  return form;
}
function renderMatrixGroupCreator() {
  const bulk = serviceMatrixBulkState(), draft = bulk.groupDraft;
  if (!isAdmin() || !draft?.open) return null;
  const name = e('input', { class: 'control', id: 'matrix-new-group-name', required: true, maxlength: 120, value: draft.name, oninput: event => { draft.name = event.target.value; } });
  const speed = e('input', { class: 'control', id: 'matrix-new-group-speed', type: 'number', required: true, min: 0, max: 1000000, step: 1, value: draft.speed, oninput: event => { draft.speed = event.target.value; } });
  const error = e('div', { class: 'form-error', role: 'alert', hidden: !draft.error }, draft.error);
  const submit = e('button', { class: 'btn primary', type: 'submit' }, 'Add group to drafts');
  const cancel = button('Cancel', () => { draft.open = false; draft.error = ''; renderTable($('#table-content')); bulk.addGroupNode?.focus(); });
  const form = e('form', { class: 'matrix-add-group' },
    e('div', { class: 'matrix-add-group-heading' }, helpHeading('h3', 'title-3', 'Add group', 'Adds a pending group to every grouped service, including services hidden by searches. Each base and daily FUP profile starts with the selected speed. Use Save all changes to persist it.'), badge('Pending NAS support', 'warning')),
    e('div', { class: 'form-grid' }, e('div', { class: 'field' }, e('label', { for: name.id }, 'Group name'), name), e('div', { class: 'field' }, e('div', { class: 'field-label-line' }, e('label', { for: speed.id }, 'Initial speed (Kbit/s)'), help('Enter 0 for unlimited or a whole number from 64 to 1,000,000.', 'Initial group speed')), speed)),
    error, e('div', { class: 'form-actions' }, submit, cancel));
  const busy = bulk.saving || bulk.checking || bulk.reloading;
  for (const control of [name, speed, submit, cancel]) control.disabled = busy;
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (bulk.saving || bulk.checking || bulk.reloading) return;
    try {
      const targets = (state.data.plans || []).filter(importedPlan).map(serviceMatrixEntry);
      if (!targets.length) throw new Error('Add a grouped service before adding a group.');
      const selectedName = draft.name.trim(), reserved = new Set(targets.flatMap(entry => entry.draft.stages.flatMap(stage => matrixPendingGroups(stage).map(group => group.name.toLocaleLowerCase()))));
      if (reserved.has(selectedName.toLocaleLowerCase())) throw new Error('A group with this name already exists. Choose a different name.');
      const group = { id: `group-${crypto.randomUUID()}`, name: selectedName, speed_kbps: draft.speed };
      const prepared = targets.map(entry => { const next = structuredClone(entry.draft); addMatrixPendingGroup(next, group); return { entry, next }; });
      for (const { entry, next } of prepared) { entry.draft = next; entry.dirty = true; entry.error = ''; entry.conflict = false; }
      if (state.matrixView) state.matrixView.activeGroup = `${selectedName} · Pending`;
      bulk.groupDraft = { name: '', speed: '1000', open: false }; bulk.message = ''; if (!bulk.ambiguous) bulk.error = '';
      renderTable($('#table-content'));
      const tab = [...document.querySelectorAll('.matrix-group-tab')].find(control => control.textContent === `${selectedName} · Pending`);
      tab?.focus();
    } catch (failure) { draft.error = failure.message; error.textContent = failure.message; error.hidden = false; }
  });
  return form;
}
function matrixColumnStatus(entry) {
  if (entry.statusNode) entry.statusNode.textContent = entry.reloading ? 'Reloading…' : entry.saving ? 'Saving…' : entry.dirty ? 'Unsaved changes' : 'Saved';
  if (entry.errorNode) { entry.errorNode.textContent = entry.error; entry.errorNode.hidden = !entry.error; }
  for (const action of entry.actionNodes || []) action.disabled = entry.saving || serviceMatrixBulkState().saving;
  if (entry.reloadNode) entry.reloadNode.hidden = !entry.conflict;
  syncMatrixSaveBar();
}
function syncServiceMatrixColumn(entry, origin) {
  matrixColumnStatus(entry);
  for (const binding of entry.bindings || []) {
    const { control, read, spec } = binding;
    if (control.isConnected === false) continue;
    control.disabled = !isAdmin() || entry.saving || serviceMatrixBulkState().saving || Boolean(spec.disabled?.());
    if (spec.min !== undefined) control.min = typeof spec.min === 'function' ? spec.min() : spec.min;
    if (spec.max !== undefined) control.max = typeof spec.max === 'function' ? spec.max() : spec.max;
    if (control === origin || control === document.activeElement) continue;
    const value = read();
    if (control.type === 'checkbox') control.checked = Boolean(value);
    else if (control.value !== String(value ?? '')) control.value = value ?? '';
  }
}
function serviceMatrixControl(entry, path, label, read, write, spec = {}) {
  if (!isAdmin()) {
    const value = read();
    const numeric = spec.type === 'number' && String(value ?? '').trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : undefined;
    return e('span', { class: 'matrix-readonly', 'data-matrix-numeric': numeric }, spec.type === 'checkbox' ? value ? 'Yes' : 'No' : spec.choices ? spec.choices.find(([key]) => String(key) === String(value))?.[1] || value || 'Not set' : value === '' || value === undefined ? 'Not set' : value);
  }
  const props = { class: `control matrix-control${spec.multiline ? ' matrix-raw-attributes' : ''}`, 'aria-label': `${entry.draft.base.name} ${label}`, 'data-plan-id': entry.draft.base.id, 'data-matrix-field': path, disabled: entry.saving || serviceMatrixBulkState().saving || Boolean(spec.disabled?.()), required: spec.required, maxlength: spec.maxlength, ...(spec.pattern ? { pattern: spec.pattern } : {}), ...(spec.placeholder ? { placeholder: spec.placeholder } : {}) };
  if (!spec.choices && !spec.multiline) Object.assign(props, { type: spec.type || 'text', step: spec.step ?? 1 });
  if (spec.min !== undefined) props.min = typeof spec.min === 'function' ? spec.min() : spec.min;
  if (spec.max !== undefined) props.max = typeof spec.max === 'function' ? spec.max() : spec.max;
  const value = read();
  const control = spec.choices ? e('select', props, spec.choices.map(([key, text]) => e('option', { value: key, selected: String(key) === String(value) }, text))) : spec.multiline ? e('textarea', { ...props, rows: 6, value: value ?? '' }) : e('input', { ...props, ...(spec.type === 'checkbox' ? { checked: Boolean(value) } : { value: value ?? '' }) });
  const binding = { control, path, label, read, spec }; entry.bindings.push(binding);
  control.addEventListener(spec.choices || spec.type === 'checkbox' ? 'change' : 'input', () => {
    if (serviceMatrixBulkState().saving) return;
    try { write(spec.type === 'checkbox' ? control.checked : control.value); entry.dirty = true; entry.error = ''; entry.conflict = false; const bulk = serviceMatrixBulkState(); bulk.message = ''; if (!bulk.ambiguous) bulk.error = ''; syncServiceMatrixColumn(entry, control); }
    catch (error) { entry.error = error.message; matrixColumnStatus(entry); }
  });
  return control;
}
function focusServiceMatrixField(entry, field) {
  const binding = entry.bindings.find(item => item.path === field) || (field?.match(/^stages\.\d+\.level$/) ? entry.bindings.find(item => item.path === field.replace(/\.level$/, '.threshold_mb')) : null) || (field?.startsWith('stages.') ? entry.bindings.find(item => item.path === field.split('.').slice(0, 2).join('.') + '.custom') : null);
  const target = binding?.control || entry.errorNode;
  if (!target) return;
  const tableWrap = target.closest('.service-matrix-wrap');
  if (target.closest('tr')?.hidden || target.closest('td')?.hidden) tableWrap?.dispatchEvent(new CustomEvent('matrix-reveal-service', { detail: { id: entry.draft.base.id, group: target.closest('td')?.getAttribute('data-matrix-group'), sharedProfile: target.closest('td')?.getAttribute('data-matrix-shared-profile') } }));
  target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); target.focus({ preventScroll: true });
  const wrap = target.closest('.service-matrix-wrap');
  if (wrap) {
    const header = $('thead', wrap)?.getBoundingClientRect().height || 0, boundary = wrap.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    if (box.top < boundary.top + header + 8) wrap.scrollTop -= boundary.top + header + 8 - box.top;
  }
}
function revealServiceMatrixEntry(entry, field) {
  if (state.page !== 'plans') return;
  if (!entry.errorNode?.isConnected) {
    state.query = '';
    const search = $('.table-toolbar .search input', $('#table-content')?.closest('.panel') || document); if (search) search.value = '';
    renderTable($('#table-content'));
  }
  focusServiceMatrixField(entry, field);
}
async function saveAllServiceMatrixChanges() {
  const bulk = serviceMatrixBulkState();
  if (bulk.saving || bulk.checking || bulk.reloading || !isAdmin()) return;
  const dirty = [...state.matrixDrafts.values()].filter(entry => entry.dirty);
  if (!dirty.length) return;
  const submitted = [];
  bulk.error = ''; bulk.message = ''; bulk.ambiguous = false;
  for (const entry of dirty) {
    try {
      const invalid = (entry.bindings || []).find(item => item.control.isConnected && !item.control.disabled && item.control.matches('input:invalid,select:invalid,textarea:invalid'));
      if (invalid) throw Object.assign(new Error(`Check ${invalid.label.toLowerCase()}.`), { field: invalid.path });
      const payload = buildMatrixPayload(entry.draft);
      submitted.push({ entry, id: entry.draft.base.id, payload, fingerprint: JSON.stringify(payload) });
    } catch (error) {
      entry.error = error.message; entry.conflict = false;
      bulk.error = `No changes saved. Check ${entry.draft.base.name}: ${error.message}`;
      matrixColumnStatus(entry); revealServiceMatrixEntry(entry, error.field); syncMatrixSaveBar(); return;
    }
  }
  let failedEntry, failedField, preparingEntry, requestStarted = false;
  try {
    bulk.saving = true; bulk.submitted = submitted.length;
    for (const entry of state.matrixDrafts.values()) { preparingEntry = entry; if (entry.dirty) { entry.saving = true; entry.error = ''; } syncServiceMatrixColumn(entry); }
    preparingEntry = null; requestStarted = true;
    const saved = await api('/plans/bulk', { method: 'POST', body: { updates: submitted.map(item => ({ id: item.id, ...item.payload })) } });
    if (state.matrixBulk !== bulk || state.actor?.id !== bulk.actor) return;
    if (!Array.isArray(saved) || saved.length !== submitted.length || submitted.some(item => !saved.some(row => row.id === item.id))) throw new Error('The save response could not be verified.');
    for (const row of saved) {
      const snapshot = submitted.find(item => item.id === row.id), current = state.matrixDrafts.get(row.id);
      let unchanged = false;
      try { unchanged = current === snapshot.entry && JSON.stringify(buildMatrixPayload(current.draft)) === snapshot.fingerprint; } catch {}
      if (unchanged) state.matrixDrafts.set(row.id, { draft: createMatrixDraft(row), dirty: false, saving: false, error: '', conflict: false, bindings: [] });
      const at = (state.data.plans || []).findIndex(plan => plan.id === row.id); if (at >= 0) state.data.plans[at] = row;
    }
    bulk.message = `${plural(saved.length, 'service')} saved.`;
    toast(bulk.message);
  } catch (error) {
    if (state.matrixBulk !== bulk || state.actor?.id !== bulk.actor) return;
    const ambiguous = requestStarted && (!error.status || error.status >= 500);
    bulk.ambiguous = ambiguous;
    bulk.error = !requestStarted ? 'No changes were sent. The editor could not prepare this save. Your drafts are kept; try Save all changes again.' : ambiguous ? 'The Save all result could not be confirmed. All drafts are kept. Check saved revisions before retrying; reload only the services you want to replace with saved settings.' : `No changes saved. ${error.message} All drafts are kept.`;
    const affected = error.plan_id ? submitted.find(item => item.id === error.plan_id)?.entry : preparingEntry;
    if (affected) {
      affected.conflict = error.status === 409 || error.status === 428;
      affected.error = !requestStarted ? 'The editor could not prepare this service. Your draft is kept; try saving again.' : error.message + (affected.conflict ? ' Reload this service to review its latest saved settings. Other drafts are kept.' : ' Correct this service and save all again.');
      failedEntry = affected; failedField = error.field;
    } else if (ambiguous) for (const item of submitted) { item.entry.conflict = true; item.entry.error = 'Save result unconfirmed. Check saved revisions before retrying.'; }
  } finally {
    bulk.saving = false;
    for (const item of submitted) item.entry.saving = false;
    if (state.matrixBulk === bulk && state.actor?.id === bulk.actor) {
      for (const entry of state.matrixDrafts.values()) entry.saving = false;
      let refreshFailed = false;
      for (const entry of state.matrixDrafts.values()) { try { syncServiceMatrixColumn(entry); } catch { refreshFailed = true; } }
      try { if (state.page === 'plans') renderTable($('#table-content')); } catch { refreshFailed = true; }
      try { if (failedEntry) revealServiceMatrixEntry(failedEntry, failedField); } catch { refreshFailed = true; }
      if (refreshFailed && !bulk.error) bulk.error = 'The editor could not refresh. Your current drafts are kept; check saved revisions before reloading.';
      syncMatrixSaveBar();
    }
  }
}
function revertAllServiceMatrixChanges() {
  const bulk = serviceMatrixBulkState(), dirty = [...state.matrixDrafts.values()].filter(entry => entry.dirty).length;
  if (bulk.saving || bulk.checking || bulk.reloading || !dirty || !isAdmin()) return;
  const dialog = e('dialog', { class: 'dialog' }, e('h2', { class: 'heading-5' }, 'Revert all service changes?'), e('p', {}, `Discard unsaved changes to ${plural(dirty, 'service')}, including services hidden by searches? Saved settings will stay unchanged.`));
  const close = () => { if (dialog.open) dialog.close(); dialog.remove(); }, errorNode = e('div', { class: 'form-error', role: 'alert', hidden: true });
  const discard = button('Revert all changes', async () => {
    if (bulk.saving || bulk.checking || bulk.reloading || state.matrixBulk !== bulk) return;
    try {
      if (bulk.ambiguous) {
        bulk.checking = true; discard.disabled = true; discard.textContent = 'Loading saved settings…'; syncMatrixSaveBar();
        const latest = await api('/plans');
        if (state.matrixBulk !== bulk || state.actor?.id !== bulk.actor) { close(); return; }
        if (!dialog.isConnected || !dialog.open) return;
        state.data.plans = latest;
      }
      state.matrixDrafts.clear(); bulk.error = ''; bulk.message = ''; bulk.ambiguous = false; close();
      if (state.page === 'plans') renderTable($('#table-content'));
    } catch (error) { if (state.matrixBulk === bulk && dialog.isConnected) { errorNode.textContent = error.message + ' Your drafts are kept.'; errorNode.hidden = false; } }
    finally { if (state.matrixBulk === bulk) { bulk.checking = false; discard.disabled = false; discard.textContent = 'Revert all changes'; syncMatrixSaveBar(); } }
  }, 'danger');
  dialog.append(errorNode, e('div', { class: 'form-actions' }, button('Keep editing', close), discard));
  dialog.addEventListener('cancel', () => dialog.remove()); document.body.append(dialog); dialog.showModal();
}
async function checkMatrixSavedRevisions() {
  const bulk = serviceMatrixBulkState(); if (bulk.saving || bulk.checking || bulk.reloading || !isAdmin()) return;
  bulk.checking = true; syncMatrixSaveBar();
  try {
    const rows = await api('/plans'); if (state.matrixBulk !== bulk || state.actor?.id !== bulk.actor) return;
    let changed = 0;
    for (const entry of state.matrixDrafts.values()) if (entry.dirty) {
      const saved = rows.find(row => row.id === entry.draft.base.id), stale = !saved || saved.edit_revision !== entry.draft.base.edit_revision;
      entry.conflict = stale; entry.error = stale ? 'Saved settings changed. Your draft is kept. Reload this service to review its latest saved settings.' : '';
      if (stale) changed++;
    }
    state.data.plans = rows; bulk.ambiguous = false;
    bulk.error = changed ? `${plural(changed, 'service')} has a different saved revision. All drafts are kept; reload those services before saving all again.` : '';
    bulk.message = changed ? '' : 'Saved revisions are unchanged. Your drafts are kept and Save all can be retried.';
    if (state.page === 'plans') renderTable($('#table-content')); syncMatrixSaveBar();
  } catch (error) { if (state.matrixBulk === bulk) bulk.error = error.message + ' All drafts are kept.'; }
  finally { if (state.matrixBulk === bulk) { bulk.checking = false; syncMatrixSaveBar(); } }
}
async function reloadServiceMatrixColumn(entry) {
  const bulk = serviceMatrixBulkState();
  if (entry.saving || bulk.saving || bulk.checking || bulk.reloading) return;
  bulk.reloading = true; entry.saving = true; entry.reloading = true; syncServiceMatrixColumn(entry);
  try {
    const row = (await api('/plans')).find(item => item.id === entry.draft.base.id);
    if (state.matrixBulk !== bulk || state.actor?.id !== bulk.actor || state.matrixDrafts.get(entry.draft.base.id) !== entry) return;
    if (!row) throw new Error('This service no longer exists.');
    state.matrixDrafts.delete(row.id); const at = state.data.plans.findIndex(item => item.id === row.id); if (at >= 0) state.data.plans[at] = row;
    bulk.message = ''; if (!bulk.ambiguous) bulk.error = '';
  } catch (error) { if (state.matrixBulk === bulk && state.matrixDrafts.get(entry.draft.base.id) === entry) entry.error = error.message; }
  finally { if (state.matrixBulk === bulk) { bulk.reloading = false; entry.saving = false; entry.reloading = false; if (state.page === 'plans') renderTable($('#table-content')); syncMatrixSaveBar(); } }
}
function renderServiceMatrix(host, rows) {
  clearMatrixColumnFit();
  closeHelp();
  const priorWrap = $('.service-matrix-wrap', host), scroll = { left: priorWrap?.scrollLeft || 0, top: priorWrap?.scrollTop || 0 };
  if (priorWrap && state.matrixView?.actor === (state.actor?.id || '')) {
    for (const input of priorWrap.querySelectorAll('.matrix-column-search[data-matrix-column]')) {
      const key = input.getAttribute('data-matrix-column');
      if (input.value) state.matrixView.filters[key] = input.value; else delete state.matrixView.filters[key];
    }
    const sorted = $('th[data-matrix-column][aria-sort="ascending"],th[data-matrix-column][aria-sort="descending"]', priorWrap);
    const priorGroup = priorWrap.getAttribute('data-matrix-active-group'), priorView = priorGroup === 'Shared limits' ? `${priorGroup}::profile-${priorWrap.getAttribute('data-matrix-shared-profile') || 0}` : priorGroup;
    if (sorted) { state.matrixView.sort = { key: sorted.getAttribute('data-matrix-column'), direction: sorted.getAttribute('aria-sort') }; if (priorView) { state.matrixView.groupSorts ||= {}; state.matrixView.groupSorts[priorView] = state.matrixView.sort; } }
    if (priorView) { state.matrixView.groupScrollLeft ||= {}; state.matrixView.groupScrollLeft[priorView] = scroll.left; }
  }
  const active = document.activeElement, focus = active?.closest('.service-matrix') && active.hasAttribute('data-matrix-field') ? { plan: active.getAttribute('data-plan-id'), path: active.getAttribute('data-matrix-field'), start: active.selectionStart, end: active.selectionEnd } : null;
  const globalActions = isAdmin() ? [renderMatrixSaveBar(), renderMatrixGroupCreator(), renderMatrixFupCreator()].filter(Boolean) : [];
  if (!rows.length) { host.replaceChildren(...globalActions, emptyState('No matching services', 'Try another search. Your other service drafts are kept.')); const result = $('#result-count', host.closest('.panel') || document); if (result) result.textContent = plural(0, 'service'); return; }
  const entries = rows.map(serviceMatrixEntry); entries.forEach(entry => { entry.bindings = []; });
  const table = e('table', { class: 'service-matrix matrix-services-rows matrix-fluid-columns', width: '100%', 'data-page': 'plans' }, e('caption', { class: 'sr-only' }, 'All service settings. Each service is a row. Use the tabs to choose setting columns, then use Save all changes to save every changed service together, including services and settings hidden by searches or tabs.'));
  const matrixCols = e('colgroup'); table.append(matrixCols);
  const serviceHeads = new Map();
  for (const entry of entries) {
    entry.statusNode = e('span', { class: 'matrix-service-status caption-5', 'aria-live': 'polite' });
    entry.errorNode = e('div', { class: 'matrix-service-error form-error', role: 'alert', tabindex: -1, hidden: !entry.error }, entry.error);
    entry.actionNodes = [];
    entry.reloadNode = null;
    const actions = e('div', { class: 'matrix-service-actions' });
    if (isAdmin()) {
      const reload = button('Reload saved service', () => reloadServiceMatrixColumn(entry), 'small'); reload.hidden = !entry.conflict; reload.setAttribute('aria-label', `Reload saved ${entry.draft.base.name}`); entry.reloadNode = reload;
      entry.actionNodes.push(reload); actions.append(reload);
    }
    serviceHeads.set(entry, e('th', { class: 'matrix-service-head', scope: 'row', id: `matrix-service-${entry.draft.base.id}`, 'data-plan-id': entry.draft.base.id }, e('div', { class: 'matrix-service-title' }, e('span', { class: 'matrix-service-name' }, entry.draft.base.name), entry.statusNode), actions, entry.errorNode));
    matrixColumnStatus(entry);
  }
  const groups = [], columns = [];
  let currentGroup;
  const absent = () => e('span', { class: 'matrix-not-applicable caption-5 muted' }, 'Not applicable');
  const addRow = (label, render, description, kind = '') => {
    const column = { label, render, description, kind, group: currentGroup, key: `${currentGroup.label}::${label}` };
    columns.push(column); currentGroup.columns.push(column);
  };
  const section = (label, render, description) => {
    currentGroup = { label, description, columns: [] }; groups.push(currentGroup);
    if (render) { addRow('Actions', render); currentGroup.columns[0].actions = true; }
  };
  const field = (entry, key, label, spec = {}) => serviceMatrixControl(entry, `fields.${key}`, label, () => entry.draft.fields[key], value => { entry.draft.fields[key] = value; }, spec);
  section('Basic settings', undefined, 'Edit billing, validity, daily quota conventions, base-profile rates and network defaults, and add FUP profiles. Save all changes applies every draft; issued invoices retain their original terms.');
  addRow('Service name', entry => field(entry, 'name', 'service name', { required: true, maxlength: 160 }));
  addRow('Prepaid price', entry => field(entry, 'price', 'prepaid price', { type: 'number', required: true, min: 0, max: 10000000, step: 0.01 }), undefined, 'matrix-numeric-column');
  addRow('Service period unit', entry => entry.draft.imported ? field(entry, 'unit', 'service period unit', { choices: [['month', 'Calendar months'], ['day', 'Days']] }) : e('span', {}, 'Days'));
  addRow('Service period length', entry => field(entry, 'period', 'service period length', { type: 'number', required: true, min: 1, max: () => entry.draft.imported ? entry.draft.fields.unit === 'month' ? 120 : 3660 : 366 }), undefined, 'matrix-numeric-column');
  const changeTiers = (entry, action, index) => {
    if (entry.saving || serviceMatrixBulkState().saving) return;
    try { const changed = action(entry.draft, index); entry.dirty = true; entry.error = ''; const bulk = serviceMatrixBulkState(); bulk.message = ''; if (!bulk.ambiguous) bulk.error = ''; if (action === addMatrixFup && state.matrixView) state.matrixView.activeGroup = `FUP profile ${entry.draft.stages.indexOf(changed)}`; renderTable($('#table-content')); if (action === addMatrixFup) focusServiceMatrixField(entry, `stages.${entry.draft.stages.indexOf(changed)}.threshold_mb`); }
    catch (error) { entry.error = error.message; matrixColumnStatus(entry); }
  };
  const tierButton = (entry, label, action, variant, iconName) => { const control = button(label, action, variant, iconName); control.disabled = entry.saving || serviceMatrixBulkState().saving; entry.actionNodes.push(control); return control; };
  const stageAt = (entry, index) => entry.draft.stages[index];
  const stageField = (entry, index, key, profile, label, spec = {}) => {
    if (!stageAt(entry, index)) return absent();
    return serviceMatrixControl(entry, `stages.${index}.${key}`, `${profile} ${label}`, () => stageAt(entry, index)[key], value => { stageAt(entry, index)[key] = value; }, spec);
  };
  const renderProfile = index => {
    const base = index === 0, profile = base ? 'Base profile' : `FUP profile ${index}`;
    if (!base) section(profile, entry => entry.draft.imported && stageAt(entry, index) && isAdmin() ? tierButton(entry, 'Remove FUP level', () => changeTiers(entry, removeMatrixFup, index), 'small danger', 'trash') : null, 'Each service keeps its own level and threshold. Removing a level changes only the draft until Save all changes.');
    if (!base) {
      addRow('Daily threshold', entry => stageField(entry, index, 'threshold_mb', profile, `daily threshold (${entry.draft.imported ? 'MB' : 'GiB'})`, { type: 'number', required: true, min: entry.draft.imported ? 0.000001 : 0, max: entry.draft.imported ? 9000000000 : 100000, step: 'any' }), 'Thresholds increase with their FUP levels. A manual plan allowance of zero is unlimited.');
    }
    addRow('Basic download (Kbit/s)', entry => stageField(entry, index, 'download_kbps', profile, 'basic download (Kbit/s)', { type: 'number', required: true, min: entry.draft.imported ? 64 : 1, max: entry.draft.imported ? 1000000 : 100000000 }));
    addRow('Basic Upload (Kbit/s)', entry => !stageAt(entry, index) ? absent() : entry.draft.imported ? e('span', { class: 'matrix-readonly' }, 'Unlimited (0)') : stageField(entry, index, 'upload_kbps', profile, 'basic upload (Kbit/s)', { type: 'number', required: true, min: 1, max: 100000000 }), 'The installed split shaper requires unlimited upload. Manual plans with a compatible profile can specify upload rates.');
    for (const [key, label, max] of [['framed_pool', 'Address pool', 253], ['dns_primary', 'Primary DNS', 80], ['dns_secondary', 'Secondary DNS', 80]]) {
      addRow(label, entry => !entry.draft.imported ? absent() : stageField(entry, index, key, profile, label.toLowerCase(), { maxlength: max }), key === 'framed_pool' ? 'Use an exact existing NAS pool name. A blank value removes this service pool attribute.' : key.startsWith('dns_') ? 'Use a numeric IPv4 address. Blank removes this DNS attribute.' : 'Blank removes this service address-list attribute.');
    }
  };
  const renderTrafficGroup = (index, name, id) => {
    const profile = index === 0 ? 'Base profile' : `FUP profile ${index}`, stageLabel = index === 0 ? 'Base' : `FUP ${index}`;
    const qosControl = (entry, family, kind, suffix, spec) => {
      const stage = stageAt(entry, index); if (!entry.draft.imported || !stage) return absent();
      const read = () => { const map = serviceMatrixQos(stage)[kind], key = matrixGroupKey(map, name, id); return family === 'QOS-QUEUE' ? map.get(key) || '' : matrixRateValue(map.get(key)); };
      return serviceMatrixControl(entry, `stages.${index}.${family}.${name}`, `${profile} ${name} ${suffix}`, read, value => {
        const map = serviceMatrixQos(stage)[kind], key = matrixGroupKey(map, name, id); setMatrixQosEntry(stage, family, key, family === 'QOS' ? `${value}k` : value === '' ? '' : family === 'QOS-QUEUE' ? value : `${value}k`);
      }, spec);
    };
    addRow(`${stageLabel} speed (Kbit/s)`, entry => qosControl(entry, 'QOS', 'groups', 'group speed (Kbit/s)', { type: 'number', required: true, min: name === 'Unlimited' ? 0 : 64, max: 1000000 }), 'Only Unlimited may use zero speed.', 'matrix-numeric-column');
    addRow(`${stageLabel} flow cap (Kbit/s)`, entry => qosControl(entry, 'QOS-FLOW', 'flows', 'per-flow cap (Kbit/s)', { type: 'number', min: 64, max: 1000000 }), 'Blank removes the per-flow cap. A cap cannot exceed its group speed.', 'matrix-numeric-column');
    addRow(`${stageLabel} queue`, entry => qosControl(entry, 'QOS-QUEUE', 'queues', 'queue', { choices: [['', 'NAS default'], ['fq_codel', 'fq_codel'], ['cake', 'cake']] }), 'A blank queue uses the NAS setting.', 'matrix-queue-column');
  };
  const renderGroupedProfile = index => {
    const profile = index === 0 ? 'Base profile' : `FUP profile ${index}`, stageLabel = index === 0 ? 'Base' : `FUP ${index}`;
    for (const [family, label] of [['CDN', 'CDN'], ['INTERNATIONAL', 'International']]) {
      const categoryAt = stage => serviceMatrixQos(stage).categories.get(family);
      addRow(`${stageLabel} ${label}`, entry => {
        const stage = stageAt(entry, index); if (!entry.draft.imported || !stage) return absent();
        const enabled = serviceMatrixControl(entry, `stages.${index}.category.${family}.enabled`, `${profile} ${label} shared limit enabled`, () => Boolean(categoryAt(stage)?.total), checked => {
          if (!checked) removeMatrixQosFamilies(stage, [`QOS-${family}`, `QOS-${family}-MEMBERS`]);
          else setMatrixQosEntry(stage, `QOS-${family}`, 'total', `${stage.download_kbps || '1000'}k`);
        }, { type: 'checkbox' });
        const total = serviceMatrixControl(entry, `stages.${index}.category.${family}.total`, `${profile} ${label} shared speed (Kbit/s)`, () => matrixRateValue(categoryAt(stage)?.total), value => setMatrixQosEntry(stage, `QOS-${family}`, 'total', `${value}k`), { type: 'number', min: 64, max: 1000000, required: true, disabled: () => !categoryAt(stage)?.total });
        const members = e('div', { class: 'matrix-members' }, matrixGroups.map(([name, id]) => {
          const read = () => { const members = categoryAt(stage)?.members || []; return members.includes(name) || members.includes(String(id)); };
          const control = serviceMatrixControl(entry, `stages.${index}.category.${family}.member.${name}`, `${profile} ${label} member ${name}`, read, checked => {
            const members = categoryAt(stage)?.members || [], key = members.includes(String(id)) ? String(id) : name; setMatrixQosEntry(stage, `QOS-${family}-MEMBERS`, key, checked ? '1' : '');
          }, { type: 'checkbox', disabled: () => !categoryAt(stage)?.total });
          return e('label', {}, control, e('span', {}, name));
        }));
        return e('div', { class: 'matrix-shared-settings' },
          e('label', { class: 'matrix-check-label' }, enabled, e('span', {}, 'Enabled')),
          e('label', { class: 'matrix-shared-speed' }, e('span', { class: 'caption-5' }, 'Total speed (Kbit/s)'), total),
          e('fieldset', { class: 'matrix-shared-members' }, e('legend', { class: 'caption-5' }, 'Groups'), members));
      }, 'Enabled, total speed and selected groups form one shared download limit. Individual group limits still apply. Search matches these settings; sorting compares their combined text.', 'matrix-shared-column');
      const column = currentGroup.columns.at(-1);
      column.sharedProfile = index; column.title = label;
    }
  };
  renderProfile(0);
  const count = Math.max(0, ...(state.data.plans || rows).map(row => { const length = state.matrixDrafts.get(row.id)?.draft.stages.length; return length === undefined ? row.service_settings?.daily_fup.length ?? 1 : length - 1; }));
  for (let index = 1; index <= count; index++) renderProfile(index);
  for (const [name, id] of matrixGroups) {
    section(name, undefined, `Set ${name} group speeds, flow caps and queues across the base and daily FUP profiles. Changes apply only after Save all changes.`);
    currentGroup.numericMinimumWidth = 144;
    for (let index = 0; index <= count; index++) renderTrafficGroup(index, name, id);
  }
  section('Shared limits', undefined, 'Choose a Base or FUP profile. Enable a CDN or International total speed, then check the groups that share it. The checked groups share one combined download cap; their individual group limits still apply.');
  for (let index = 0; index <= count; index++) renderGroupedProfile(index);
  section('Ordered Cisco attributes', undefined, 'Edit ordered Cisco AVPairs for the base and daily FUP profiles. Structured traffic-group and shared-limit controls stay in sync. Save all changes includes every profile.');
  for (let index = 0; index <= count; index++) {
    const profile = index === 0 ? 'Base profile' : `FUP profile ${index}`;
    addRow(profile, entry => {
      const stage = stageAt(entry, index); if (!entry.draft.imported || !stage) return absent();
      return serviceMatrixControl(entry, `stages.${index}.custom`, `${profile} ordered Cisco attributes`, () => getMatrixCustomText(stage), text => setMatrixCustomText(stage, text), { multiline: true });
    }, 'One Cisco AVPair per line, in transmitted order. Invalid drafts are kept for correction.', 'matrix-raw-column');
  }
  const pending = new Map(), tabLabels = new Set(groups.map(group => group.label));
  for (const row of state.data.plans || rows) {
    const entry = serviceMatrixEntry(row); if (!entry.draft.imported) continue;
    for (const stage of entry.draft.stages) for (const group of matrixPendingGroups(stage)) if (!pending.has(group.id)) {
      const title = `${group.name} · Pending`; let label = title, suffix = 2;
      while (tabLabels.has(label)) label = `${title} ${suffix++}`;
      tabLabels.add(label); pending.set(group.id, { ...group, label });
    }
  }
  for (const group of pending.values()) {
    section(group.label, entry => {
      if (!entry.draft.imported) return absent();
      const present = entry.draft.stages.some(stage => matrixPendingGroups(stage).some(item => item.id === group.id));
      if (!isAdmin()) return present ? badge('Pending NAS support', 'warning') : absent();
      return tierButton(entry, present ? 'Remove group' : 'Add group to service', () => {
        const bulk = serviceMatrixBulkState(); if (entry.saving || bulk.saving || bulk.checking || bulk.reloading) return;
        try {
          if (present) removeMatrixPendingGroup(entry.draft, group.id);
          else addMatrixPendingGroup(entry.draft, group);
          entry.dirty = true; entry.error = ''; entry.conflict = false;
          bulk.message = ''; if (!bulk.ambiguous) bulk.error = ''; renderTable($('#table-content'));
          $('.matrix-group-tab[aria-selected="true"]')?.focus();
        } catch (failure) { entry.error = failure.message; matrixColumnStatus(entry); entry.errorNode?.focus(); }
      }, present ? 'small danger' : 'small', present ? 'trash' : 'plus');
    }, 'Pending NAS support. These editable settings are saved for later setup and are not sent to the current NAS. Save all changes includes this group.');
    currentGroup.numericMinimumWidth = 144;
    for (let index = 0; index <= count; index++) {
      const profile = index === 0 ? 'Base' : `FUP ${index}`;
      const control = (entry, key, label, spec) => {
        const stage = stageAt(entry, index), item = stage && matrixPendingGroups(stage).find(item => item.id === group.id);
        if (!entry.draft.imported || !item) return absent();
        return serviceMatrixControl(entry, `stages.${index}.pending.${group.id}.${key}`, `${profile} ${group.name} ${label}`, () => item[key] ?? '', value => setMatrixPendingGroup(stage, group.id, key, value), spec);
      };
      addRow(`${profile} speed (Kbit/s)`, entry => control(entry, 'speed_kbps', 'speed', { type: 'number', required: true, min: 0, max: 1000000 }), 'Pending configuration. Enter 0 for unlimited or at least 64 Kbit/s.', 'matrix-numeric-column');
      addRow(`${profile} flow cap (Kbit/s)`, entry => control(entry, 'flow_kbps', 'flow cap', { type: 'number', min: 64, max: 1000000 }), 'Pending configuration. Blank clears the cap. A cap cannot exceed a finite group speed.', 'matrix-numeric-column');
      addRow(`${profile} queue`, entry => control(entry, 'queue', 'queue', { choices: [['', 'NAS default'], ['fq_codel', 'fq_codel'], ['cake', 'cake']] }), 'Pending configuration. Blank uses the NAS default after compatible NAS setup.', 'matrix-queue-column');
    }
  }
  const actorKey = state.actor?.id || '';
  if (!state.matrixView || state.matrixView.actor !== actorKey) state.matrixView = { actor: actorKey, filters: {}, sort: null };
  const view = state.matrixView, headSettings = e('tr', { class: 'matrix-setting-row' }), headers = new Map(), searches = new Map(), forcedVisible = new Set();
  view.groupSorts ||= {}; view.groupScrollLeft ||= {};
  view.sharedProfile = Number.isInteger(view.sharedProfile) ? Math.max(0, Math.min(count, view.sharedProfile)) : 0;
  const groupViewKey = (label = view.activeGroup, profile = view.sharedProfile) => label === 'Shared limits' ? `${label}::profile-${profile}` : label;
  const activeColumns = (group = groups.find(item => item.label === view.activeGroup)) => group.columns.filter(column => column.sharedProfile === undefined || column.sharedProfile === view.sharedProfile);
  if (view.sort && !Object.keys(view.groupSorts).length) view.groupSorts[view.sort.key === 'service' ? view.activeGroup || groups[0].label : view.sort.key.split('::')[0]] = view.sort;
  if (!groups.some(group => group.label === view.activeGroup)) {
    const removedIndex = /^FUP profile (\d+)$/.exec(view.activeGroup || '')?.[1];
    view.activeGroup = removedIndex ? [...groups].reverse().find(group => /^FUP profile (\d+)$/.test(group.label) && Number(group.label.match(/\d+$/)[0]) < Number(removedIndex))?.label || 'Basic settings' : groups[0].label;
  }
  view.sort = view.groupSorts[groupViewKey()] || null;
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const columnHead = (key, label, description, props = {}) => {
    const arrow = e('span', { class: 'matrix-sort-icon', 'data-direction': 'none', 'aria-hidden': 'true' }, icon('chevron'));
    const sort = e('button', { type: 'button', class: 'matrix-sort-button', onclick: () => { view.sort = { key, direction: view.sort?.key === key && view.sort.direction === 'ascending' ? 'descending' : 'ascending' }; view.groupSorts[groupViewKey()] = view.sort; applyView(); } }, e('span', {}, label), arrow);
    const search = e('input', { type: 'search', class: 'control matrix-column-search', 'data-matrix-column': key, value: view.filters[key] || '', placeholder: 'Search…', 'aria-label': `Filter ${key === 'service' ? 'services' : key.replace('::', ' ')}`, oninput: () => { if (search.value) view.filters[key] = search.value; else delete view.filters[key]; forcedVisible.clear(); applyView(); } });
    const head = e('th', { ...props, 'data-matrix-column': key, 'aria-sort': 'none' }, e('div', { class: 'matrix-column-title' }, sort, description ? help(description, label) : null), search);
    headers.set(key, { head, sort, arrow, label }); searches.set(key, search); return head;
  };
  headSettings.append(columnHead('service', 'Service', 'Each service is a row. Search this service column across all tabs, and search setting columns within the selected tab. Save all changes includes services and settings hidden by searches or tabs.', { class: 'matrix-corner', scope: 'col', id: 'matrix-service-column' }));
  const groupTabs = new Map(), tabList = e('div', { class: 'matrix-group-tabs', role: 'tablist', 'aria-label': 'Service settings groups' }), activeDescription = e('div', { class: 'matrix-group-description' });
  groups.forEach((group, index) => {
    group.id = `matrix-group-tab-${index}`;
    const tab = e('button', { class: 'matrix-group-tab', type: 'button', id: group.id, role: 'tab', 'aria-controls': 'matrix-settings-panel', onclick: () => activateGroup(group.label) }, group.label);
    tab.addEventListener('keydown', event => { const next = event.key === 'ArrowRight' ? (index + 1) % groups.length : event.key === 'ArrowLeft' ? (index + groups.length - 1) % groups.length : event.key === 'Home' ? 0 : event.key === 'End' ? groups.length - 1 : -1; if (next >= 0) { event.preventDefault(); activateGroup(groups[next].label, true); } });
    groupTabs.set(group.label, tab); tabList.append(tab);
  });
  const navigation = e('div', { class: 'matrix-group-navigation' }, tabList, activeDescription);
  const sharedSelect = e('select', { class: 'control', id: 'matrix-shared-profile', 'aria-label': 'Shared limits profile', onchange: () => { view.sharedProfile = Number(sharedSelect.value); activateGroup('Shared limits'); } }, Array.from({ length: count + 1 }, (_, index) => e('option', { value: index, selected: view.sharedProfile === index }, index === 0 ? 'Base profile' : `FUP profile ${index}`)));
  const sharedBar = e('div', { class: 'matrix-shared-profile-bar', hidden: true }, e('label', { for: sharedSelect.id, class: 'title-4' }, 'Profile'), sharedSelect, help('Selected traffic groups share one total download limit. Use each group’s own tab to change its individual speed.', 'How shared limits work'));
  columns.forEach((column, index) => {
    column.id = `matrix-setting-${index}`;
    headSettings.append(columnHead(column.key, column.title || column.label, column.description, { class: `matrix-setting ${column.kind}${column.actions ? ' matrix-actions-column' : ''}`, id: column.id, scope: 'col', 'data-matrix-group': column.group.label, 'data-matrix-shared-profile': column.sharedProfile }));
  });
  const body = e('tbody'); table.append(e('thead', {}, headSettings), body);
  const records = entries.map((entry, index) => {
    const cells = new Map(), row = e('tr', { class: 'matrix-service-row', 'data-plan-id': entry.draft.base.id }, serviceHeads.get(entry));
    for (const column of columns) {
      const cell = e('td', { class: `matrix-value-cell ${column.kind}${column.actions ? ' matrix-actions-column' : ''}`, 'data-plan-id': entry.draft.base.id, 'data-matrix-group': column.group.label, 'data-matrix-shared-profile': column.sharedProfile, headers: `matrix-service-${entry.draft.base.id} ${column.id}` }, column.render(entry));
      cells.set(column.key, cell); row.append(cell);
    }
    body.append(row); return { entry, row, cells, index };
  });
  const empty = e('tr', { class: 'matrix-no-matches', hidden: true }, e('td', { colspan: columns.length + 1 }, 'No services match these active column searches. Clear active filters or change a search above.')); body.append(empty);
  const filterCount = e('span', { class: 'caption-5 muted', 'aria-live': 'polite' });
  const clearFilters = button('Clear active filters', () => { for (const key of ['service', ...activeColumns().map(column => column.key)]) { delete view.filters[key]; searches.get(key).value = ''; } forcedVisible.clear(); applyView(); }, 'small');
  const filterSummary = e('div', { class: 'matrix-filter-summary' }, filterCount, clearFilters);
  const wrap = e('div', { class: 'service-matrix-wrap matrix-group-tabs-view', id: 'matrix-settings-panel', role: 'tabpanel', tabindex: 0 }, table);
  let activeLayoutGroup, lastLayoutKey = '', fitting = true;
  const fitColumns = () => {
    if (!fitting || !wrap.isConnected || !activeLayoutGroup || wrap.clientWidth <= 0) return;
    const serviceWidth = Number.parseFloat(getComputedStyle(wrap).getPropertyValue('--matrix-service-width')) || 200;
    const minima = activeLayoutGroup.columns.map(column => column.actions ? 144 : column.kind.includes('matrix-shared-column') ? 320 : column.kind.includes('matrix-raw-column') ? 224 : column.kind.includes('matrix-members-column') ? 192 : column.kind.includes('matrix-queue-column') ? 112 : column.kind.includes('matrix-numeric-column') ? (column.group.numericMinimumWidth || 88) : 112);
    const key = `${wrap.clientWidth}:${serviceWidth}:${minima.join(',')}`;
    if (lastLayoutKey === key) return;
    const layout = fitMatrixColumns(wrap.clientWidth, serviceWidth, minima);
    matrixCols.children[0].setAttribute('width', String(layout.serviceWidth));
    layout.settingWidths.forEach((width, index) => matrixCols.children[index + 1].setAttribute('width', String(width)));
    table.setAttribute('width', String(layout.tableWidth)); lastLayoutKey = key;
  };
  const columnResize = typeof ResizeObserver === 'function' ? new ResizeObserver(fitColumns) : null;
  columnResize?.observe(wrap); window.addEventListener('resize', fitColumns);
  state.matrixFitCleanup = () => { fitting = false; columnResize?.disconnect(); window.removeEventListener('resize', fitColumns); };
  function activateGroup(label, focusTab = false, initial = false) {
    const group = groups.find(item => item.label === label); if (!group) return;
    const prior = wrap.getAttribute('data-matrix-active-group'), priorKey = groupViewKey(prior, Number(wrap.getAttribute('data-matrix-shared-profile') || 0)), nextKey = groupViewKey(label);
    if (prior && priorKey !== nextKey) { view.groupScrollLeft[priorKey] = wrap.scrollLeft; closeHelp(); forcedVisible.clear(); }
    view.activeGroup = label; view.sort = view.groupSorts[nextKey] || null;
    wrap.setAttribute('data-matrix-active-group', label); wrap.setAttribute('aria-labelledby', group.id);
    wrap.setAttribute('data-matrix-shared-profile', String(view.sharedProfile));
    sharedBar.hidden = label !== 'Shared limits'; sharedSelect.value = String(view.sharedProfile);
    for (const [key, tab] of groupTabs) { tab.setAttribute('aria-selected', String(key === label)); tab.tabIndex = key === label ? 0 : -1; }
    const shown = activeColumns(group), shownSet = new Set(shown);
    for (const column of columns) { const hidden = !shownSet.has(column); headers.get(column.key).head.hidden = hidden; for (const record of records) record.cells.get(column.key).hidden = hidden; }
    activeLayoutGroup = { columns: shown }; lastLayoutKey = '';
    matrixCols.replaceChildren(e('col', { class: 'matrix-service-col' }), ...shown.map(() => e('col')));
    fitColumns();
    activeDescription.replaceChildren(...(group.description ? [help(group.description, group.label)] : []));
    empty.firstElementChild.colSpan = shown.length + 1;
    applyView(); wrap.scrollLeft = initial ? view.groupScrollLeft[nextKey] ?? scroll.left : view.groupScrollLeft[nextKey] || 0;
    if (focusTab) { const tab = groupTabs.get(label); tab.focus({ preventScroll: true }); tab.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  }
  function cellValue(record, key) {
    if (key === 'service') { const text = String(record.entry.draft.fields.name || '').trim(); return { text, missing: !text }; }
    const cell = record.cells.get(key); if (!cell || $('.matrix-not-applicable', cell)) return { text: '', missing: true };
    const readonlyNumber = $('[data-matrix-numeric]', cell);
    if (readonlyNumber) return { text: readonlyNumber.textContent.trim(), numeric: Number(readonlyNumber.getAttribute('data-matrix-numeric')), missing: false };
    const controls = [...cell.querySelectorAll('input,select,textarea')];
    if (controls.length === 1 && controls[0].type === 'checkbox') return { text: controls[0].checked ? 'Yes true enabled' : 'No false disabled', numeric: Number(controls[0].checked), missing: false };
    if (controls.length === 1 && controls[0].type === 'number') { const text = controls[0].value.trim(); return { text, numeric: text && Number.isFinite(Number(text)) ? Number(text) : undefined, missing: !text }; }
    if (controls.length === 1 && controls[0].tagName === 'SELECT') return { text: `${controls[0].value} ${controls[0].selectedOptions[0]?.textContent || ''}`.trim(), missing: !controls[0].value };
    if (controls.length) {
      const text = controls.map(control => control.type === 'checkbox' ? control.checked ? control.closest('label')?.textContent.trim() || control.getAttribute('aria-label') || 'Yes' : '' : control.tagName === 'SELECT' ? `${control.value} ${control.selectedOptions[0]?.textContent || ''}`.trim() : control.value).filter(Boolean).join(' ').trim();
      return { text, missing: !text };
    }
    const text = cell.textContent.trim(); return { text: text === 'Not set' ? '' : text, missing: !text || text === 'Not set' };
  }
  function applyView() {
    const activeKeys = new Set(['service', ...activeColumns().map(column => column.key)]);
    const filters = Object.entries(view.filters).filter(([key, value]) => activeKeys.has(key) && searches.has(key) && value.trim()), values = new Map();
    const read = (record, key) => { let cache = values.get(record); if (!cache) { cache = new Map(); values.set(record, cache); } if (!cache.has(key)) cache.set(key, cellValue(record, key)); return cache.get(key); };
    let visible = 0;
    for (const record of records) { const match = filters.every(([key, term]) => read(record, key).text.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase())); record.row.hidden = !match && !forcedVisible.has(record.entry.draft.base.id); if (!record.row.hidden) visible++; }
    const ordered = [...records];
    if (view.sort && activeKeys.has(view.sort.key) && headers.has(view.sort.key)) ordered.sort((a, b) => { const x = read(a, view.sort.key), y = read(b, view.sort.key); if (x.missing !== y.missing) return x.missing ? 1 : -1; const delta = x.numeric !== undefined && y.numeric !== undefined ? x.numeric - y.numeric : collator.compare(x.text, y.text); return (view.sort.direction === 'descending' ? -delta : delta) || a.index - b.index; });
    const focused = document.activeElement, selection = focused?.classList.contains('matrix-control') ? { start: focused.selectionStart, end: focused.selectionEnd } : null;
    ordered.forEach((record, index) => { if (body.children[index] !== record.row) body.insertBefore(record.row, body.children[index] || empty); });
    if (selection && focused.isConnected && !focused.closest('tr')?.hidden && document.activeElement !== focused) { focused.focus({ preventScroll: true }); if (selection.start !== null) { try { focused.setSelectionRange(selection.start, selection.end); } catch {} } }
    for (const [key, header] of headers) { const direction = activeKeys.has(key) && view.sort?.key === key ? view.sort.direction : 'none'; header.head.setAttribute('aria-sort', direction); header.arrow.setAttribute('data-direction', direction); header.sort.setAttribute('aria-label', `Sort ${key === 'service' ? 'services' : key.replace('::', ' ')} ${direction === 'ascending' ? 'descending' : 'ascending'}`); }
    empty.hidden = visible !== 0; clearFilters.hidden = filters.length === 0; filterSummary.hidden = filters.length === 0;
    filterCount.textContent = `${visible} of ${records.length} services shown`;
    const result = $('#result-count', host.closest('.panel') || document); if (result) result.textContent = plural(visible, 'service');
  }
  wrap.addEventListener('matrix-reveal-service', event => {
    const requestedProfile = event.detail.sharedProfile;
    const revealProfile = requestedProfile !== null && requestedProfile !== undefined && Number.isInteger(Number(requestedProfile));
    if (revealProfile) view.sharedProfile = Math.max(0, Math.min(count, Number(requestedProfile)));
    if (event.detail.group && (event.detail.group !== view.activeGroup || revealProfile)) activateGroup(event.detail.group);
    forcedVisible.add(event.detail.id); applyView();
  });
  wrap.addEventListener('focusin', event => {
    const control = event.target.closest('.matrix-control'); if (!control) return;
    const first = $('.matrix-corner', table).getBoundingClientRect(), boundary = wrap.getBoundingClientRect(), box = control.getBoundingClientRect();
    const right = boundary.left + wrap.clientWidth - 8, bottom = boundary.top + wrap.clientHeight - 8;
    if (box.right > right) wrap.scrollLeft += box.right - right;
    if (box.bottom > bottom) wrap.scrollTop += box.bottom - bottom;
    const visible = control.getBoundingClientRect();
    if (visible.top < first.bottom + 8) wrap.scrollTop -= first.bottom + 8 - visible.top;
    if (visible.left < first.right + 8) wrap.scrollLeft -= first.right + 8 - visible.left;
  });
  host.replaceChildren(...globalActions, navigation, sharedBar, filterSummary, wrap); wrap.scrollTop = scroll.top;
  entries.forEach(entry => syncServiceMatrixColumn(entry));
  activateGroup(view.activeGroup, false, true);
  if (focus) {
    const entry = state.matrixDrafts.get(focus.plan), binding = entry?.bindings.find(item => item.path === focus.path);
    if (binding && !binding.control.disabled) { binding.control.focus({ preventScroll: true }); if (focus.start !== null && focus.start !== undefined) { try { binding.control.setSelectionRange(focus.start, focus.end); } catch {} } }
  }
}
function createPlanTableDraft(row) {
  const imported = importedPlan(row), settings = row.service_settings;
  return { base: structuredClone(row), dirty: false, saving: false, error: '', conflict: false, detailHost: null, detailTabs: null, raw: {
    name: row.name, price: String(row.price_cents / 100), currency: row.currency,
    unit: imported ? settings.billing.unit === 'days' ? 'day' : settings.billing.unit : 'day', period: String(imported ? settings.billing.count : row.cycle_days),
    down: String(imported ? settings.base.download_kbps : row.down_kbps), up: String(row.up_kbps),
    mb: String(imported ? settings.quota.bytes_per_mb : 1000000), timezone: imported ? settings.quota.timezone : dailyResetTimezone(),
    quota: String(row.daily_quota_bytes / 1024 ** 3),
    tiers: imported ? settings.daily_fup.map(stage => ({ level: stage.level, threshold: String(stage.threshold_mb), down: String(stage.download_kbps), up: '0' })) : [{ level: 1, threshold: String(row.daily_quota_bytes / 1024 ** 3), down: String(row.fup_down_kbps), up: String(row.fup_up_kbps) }],
  } };
}
function planTableDraft(row) {
  let entry = state.planTableDrafts.get(row.id);
  if (!entry || (!entry.dirty && !entry.saving && !entry.detailHost && entry.base.edit_revision !== row.edit_revision)) { entry = createPlanTableDraft(row); state.planTableDrafts.set(row.id, entry); }
  return entry;
}
function beginPlanTableEditing(focusId) {
  if (!isAdmin()) return;
  state.planTableEditing = true; state.planEditors.clear(); $('#editor-host')?.replaceChildren();
  renderTable($('#table-content'));
  const target = focusId ? $(`.service-matrix [data-plan-id="${CSS.escape(focusId)}"] .matrix-control`) : $('.service-matrix .matrix-control');
  target?.focus();
}
function tableDraftError(message, key, tab = 'basic', index) { throw Object.assign(new Error(message), { field: key, tab, index }); }
function planTablePayload(entry) {
  const r = entry.raw, base = entry.base, imported = importedPlan(base);
  const integer = (value, key, title, min, max, tab = 'basic', index) => {
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) tableDraftError(`${title} must be a whole number from ${min} to ${max}.`, key, tab, index);
    return Number(value);
  };
  const decimal = (value, key, title, min, max, tab = 'basic', index) => {
    if (String(value).trim() === '') tableDraftError(`Enter ${title.toLowerCase()}.`, key, tab, index);
    if (!/^(?:\d+)(?:\.\d+)?$/.test(String(value)) || !Number.isFinite(Number(value))) tableDraftError(`${title} must be a valid number.`, key, tab, index);
    if (min === Number.MIN_VALUE && Number(value) <= 0) tableDraftError(`${title} must be greater than zero.`, key, tab, index);
    if (Number(value) < min || Number(value) > max) tableDraftError(min === Number.MIN_VALUE ? `${title} is too large. Enter a smaller positive value.` : `${title} must be a number from ${min} to ${max}.`, key, tab, index);
    return Number(value);
  };
  if (!String(r.name).trim() || String(r.name).length > 120) tableDraftError('Enter a service name of up to 120 characters.', 'name');
  if (!/^[A-Za-z]{3}$/.test(r.currency)) tableDraftError('Enter a three letter currency code.', 'currency');
  if (!/^\d+(?:\.\d{1,2})?$/.test(r.price)) tableDraftError('Enter a price with up to two decimal places.', 'price');
  const price = decimal(r.price, 'price', 'Price', 0, 10000000);
  const payload = { name: r.name.trim(), price_cents: Math.round(price * 100), currency: r.currency.toUpperCase(), edit_revision: base.edit_revision ?? 0 };
  const down = integer(r.down, 'down', 'Basic download', imported ? 64 : 1, imported ? 1000000 : 100000000);
  if (imported) {
    if (!['day', 'month'].includes(r.unit)) tableDraftError('Choose days or calendar months.', 'unit');
    const period = integer(r.period, 'period', 'Service period', 1, r.unit === 'month' ? 120 : 3660);
    const settings = structuredClone(base.service_settings); settings.billing.unit = r.unit; settings.billing.count = period; settings.base.download_kbps = down;
    const mb = Number(r.mb); if (![1000000, 1048576].includes(mb)) tableDraftError('Choose a supported MB definition.', 'mb', 'fup');
    try { if (!r.timezone.trim()) throw new Error(); new Intl.DateTimeFormat('en-CA', { timeZone: r.timezone }).format(); } catch { tableDraftError('Enter a valid daily reset timezone.', 'timezone', 'fup'); }
    settings.quota.bytes_per_mb = mb; settings.quota.timezone = r.timezone;
    for (let index = 0; index < r.tiers.length; index++) {
      const raw = r.tiers[index], stage = settings.daily_fup[index];
      const threshold = decimal(raw.threshold, 'threshold', `Level ${raw.level} threshold`, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER / mb, 'fup', index);
      if (!Number.isSafeInteger(threshold * mb)) tableDraftError(`Level ${raw.level} threshold cannot be represented exactly in bytes.`, 'threshold', 'fup', index);
      if (index && threshold <= Number(r.tiers[index - 1].threshold)) tableDraftError('Daily thresholds must increase with their FUP levels.', 'threshold', 'fup', index);
      stage.threshold_mb = threshold; stage.download_kbps = integer(raw.down, 'tier-down', `Level ${raw.level} download`, 64, 1000000, 'fup', index);
    }
    payload.service_settings = settings;
  } else {
    const quota = decimal(r.tiers[0].threshold, 'threshold', 'Daily allowance', 0, 100000, 'fup', 0), quotaBytes = quota * 1024 ** 3;
    if (!Number.isSafeInteger(quotaBytes)) tableDraftError('Daily allowance cannot be represented exactly in bytes.', 'threshold', 'fup', 0);
    Object.assign(payload, { cycle_days: integer(r.period, 'period', 'Service period', 1, 366), daily_quota_bytes: quotaBytes, down_kbps: down, up_kbps: integer(r.up, 'up', 'Upload', 1, 100000000), fup_down_kbps: integer(r.tiers[0].down, 'tier-down', 'FUP download', 1, 100000000, 'fup', 0), fup_up_kbps: integer(r.tiers[0].up, 'tier-up', 'FUP upload', 1, 100000000, 'fup', 0) });
  }
  return payload;
}
function acceptPlanTableSave(entry, saved) {
  if (entry.detailTabs) state.planEditors.delete(entry.detailTabs);
  state.planTableDrafts.set(saved.id, createPlanTableDraft(saved));
  const at = state.data.plans.findIndex(row => row.id === saved.id); if (at >= 0) state.data.plans[at] = saved;
  renderTable($('#table-content')); toast(`${saved.name} saved.`);
}
function showPlanTableError(entry, error) {
  entry.error = error.message; entry.conflict = error.status === 409 || error.status === 428;
  if (entry.conflict) entry.error += ' Your draft is kept. Reload this service before applying a newer version.';
  if (error.tab && error.tab !== state.planTab) state.planPageTabs?.activate(error.tab);
  else renderTable($('#table-content'));
  const row = $(`.plan-edit-row[data-plan-id="${CSS.escape(entry.base.id)}"]`);
  const target = error.field ? $(`[data-table-field="${error.field}"]${error.index === undefined ? '' : `[data-table-index="${error.index}"]`}`, row) : $(`.plan-edit-feedback[data-plan-id="${CSS.escape(entry.base.id)}"] .form-error`);
  target?.focus();
}
async function savePlanTableRow(entry) {
  if (entry.saving || entry.detailHost) return;
  let payload; try { payload = planTablePayload(entry); } catch (error) { showPlanTableError(entry, error); return; }
  entry.saving = true; entry.error = ''; renderTable($('#table-content'));
  try { acceptPlanTableSave(entry, await api(`/plans/${encodeURIComponent(entry.base.id)}`, { method: 'PATCH', body: payload })); }
  catch (error) { entry.saving = false; showPlanTableError(entry, error); }
}
function closePlanTableDetails(entry) {
  if (entry.detailTabs) state.planEditors.delete(entry.detailTabs);
  entry.detailHost = null; entry.detailTabs = null; renderTable($('#table-content'));
}
function openPlanTableDetails(entry) {
  if (entry.detailHost) { closePlanTableDetails(entry); return; }
  let payload; try { payload = planTablePayload(entry); } catch (error) { showPlanTableError(entry, error); return; }
  entry.detailHost = e('div', { class: 'table-detail-host' }); entry.error = '';
  const working = { ...structuredClone(entry.base), ...payload };
  const options = { host: entry.detailHost, embedded: true, tableDetail: true, initialTab: state.planTab, onCancel: () => { if (!entry.saving) closePlanTableDetails(entry); }, onSaved: saved => acceptPlanTableSave(entry, saved), onSaving: saving => { entry.saving = saving; if (state.planTableDrafts.get(entry.base.id) === entry) renderTable($('#table-content')); } };
  entry.detailTabs = importedPlan(working) ? editImportedService(working, options) : editPlan(working, options);
  renderTable($('#table-content')); $('.table-wrap:has(>.editable-plans-table)')?.scrollTo({ left: 0 });
}
function renderEditablePlans(host, rows) {
  const scrollLeft = $('.table-wrap', host)?.scrollLeft || 0;
  const columns = state.planTab === 'fup' ? ['Service', 'Level', 'Daily threshold', 'Download (Kbit/s)', 'Upload (Kbit/s)', 'Actions'] : ['Service', 'Price', 'Service period', 'Download (Kbit/s)', 'Upload (Kbit/s)', 'Actions'];
  const tbody = e('tbody');
  const table = e('table', { class: 'data-table editable-plans-table', 'data-page': 'plans' }, e('caption', { class: 'sr-only' }, `${state.planTab === 'fup' ? 'FUP' : 'Basic'} service settings. Save each service independently.`), e('thead', {}, e('tr', {}, columns.map(text => e('th', { scope: 'col' }, text)))), tbody);
  for (const row of rows) {
    const entry = planTableDraft(row), imported = importedPlan(entry.base), r = entry.raw, disabled = entry.saving || Boolean(entry.detailHost);
    const status = e('span', { class: 'table-draft-status caption-5 muted', 'aria-live': 'polite' }, entry.dirty ? 'Unsaved' : '');
    const input = (key, label, value, props = {}, index) => {
      const control = e('input', { class: `control table-edit-control ${key === 'name' ? 'table-edit-name' : props.type === 'number' ? 'table-edit-number' : ''}`, value, 'aria-label': `${entry.base.name} ${label}`, 'data-table-field': key, ...(index === undefined ? {} : { 'data-table-index': index }), disabled, ...props });
      control.addEventListener('input', () => { if (index === undefined) r[key] = control.value; else r.tiers[index][key === 'tier-down' ? 'down' : key === 'tier-up' ? 'up' : key] = control.value; entry.dirty = true; status.textContent = 'Unsaved'; }); return control;
    };
    const select = (key, label, choices) => {
      const control = e('select', { class: 'control table-edit-control table-edit-select', 'aria-label': `${entry.base.name} ${label}`, 'data-table-field': key, disabled }, choices.map(([value, text]) => e('option', { value, selected: String(value) === r[key] }, text)));
      control.addEventListener('change', () => {
        r[key] = control.value; entry.dirty = true; status.textContent = 'Unsaved';
        if (key === 'unit') { const period = $('[data-table-field="period"]', control.closest('tr')); if (period) period.max = control.value === 'month' ? '120' : '3660'; }
        if (key === 'mb') for (const threshold of control.closest('tr').querySelectorAll('[data-table-field="threshold"]')) threshold.max = String(Number.MAX_SAFE_INTEGER / Number(control.value));
      }); return control;
    };
    const numeric = (key, label, value, min, max, index, step = 1) => input(key, label, value, { type: 'number', min, max, step, required: true }, index);
    const service = e('div', { class: 'table-edit-stack' }, state.planTab === 'basic' ? input('name', 'service name', r.name, { required: true, maxlength: 120 }) : e('strong', {}, r.name || entry.base.name), status);
    const saveButton = button(entry.saving ? 'Saving…' : 'Save', () => savePlanTableRow(entry), 'small primary'); saveButton.disabled = disabled; saveButton.setAttribute('aria-label', `Save ${entry.base.name}`);
    const revert = button('Revert', () => { state.planTableDrafts.set(row.id, createPlanTableDraft(entry.base)); renderTable($('#table-content')); }, 'small'); revert.disabled = disabled; revert.setAttribute('aria-label', `Revert ${entry.base.name}`);
    const details = button(entry.detailHost ? 'Close details' : 'Details', () => openPlanTableDetails(entry), 'small'); details.disabled = entry.saving; details.setAttribute('aria-label', `${entry.detailHost ? 'Close details for' : 'Details for'} ${entry.base.name}`);
    const actions = e('div', { class: 'table-edit-actions' }, saveButton, revert, details);
    let values;
    if (state.planTab === 'fup') {
      const levels = r.tiers.length ? e('div', { class: 'table-edit-stack' }, r.tiers.map(tier => e('span', { class: 'table-edit-level' }, `Level ${tier.level}`))) : 'Unlimited';
      const thresholds = r.tiers.length ? e('div', { class: 'table-edit-stack' }, r.tiers.map((tier, index) => numeric('threshold', `level ${tier.level} threshold (${imported ? 'MB' : 'GiB'})`, tier.threshold, imported ? 0.000001 : 0, imported ? Number.MAX_SAFE_INTEGER / Number(r.mb) : 100000, index, 'any'))) : 'No daily levels';
      const downloads = e('div', { class: 'table-edit-stack' }, r.tiers.map((tier, index) => numeric('tier-down', `level ${tier.level} download (Kbit/s)`, tier.down, imported ? 64 : 1, imported ? 1000000 : 100000000, index)));
      const uploads = imported ? e('span', {}, 'Unlimited') : e('div', { class: 'table-edit-stack' }, r.tiers.map((tier, index) => numeric('tier-up', `level ${tier.level} upload (Kbit/s)`, tier.up, 1, 100000000, index)));
      values = [service, levels, thresholds, downloads, uploads, actions];
    } else {
      const period = e('div', { class: 'table-edit-stack' }, numeric('period', 'service period length', r.period, 1, imported ? r.unit === 'month' ? 120 : 3660 : 366), imported ? select('unit', 'service period unit', [['month', 'Months'], ['day', 'Days']]) : e('span', { class: 'caption-5 muted' }, 'Days'));
      values = [service, numeric('price', 'price', r.price, 0, 10000000, undefined, 0.01), period, numeric('down', 'basic download (Kbit/s)', r.down, imported ? 64 : 1, imported ? 1000000 : 100000000), imported ? e('span', {}, 'Unlimited') : numeric('up', 'upload (Kbit/s)', r.up, 1, 100000000), actions];
    }
    tbody.append(e('tr', { class: 'plan-edit-row', 'data-plan-id': row.id, 'aria-label': `${entry.base.name} settings` }, values.map(value => e('td', {}, value))));
    if (entry.error) {
      const error = e('div', { class: 'form-error', role: 'alert', tabindex: '-1' }, entry.error);
      if (entry.conflict) error.append(button('Reload saved service', async () => { try { const saved = (await api('/plans')).find(plan => plan.id === row.id); if (saved) { state.planTableDrafts.set(row.id, createPlanTableDraft(saved)); const at = state.data.plans.findIndex(plan => plan.id === row.id); if (at >= 0) state.data.plans[at] = saved; renderTable($('#table-content')); } } catch (err) { toast(err.message, true); } }, 'small'));
      tbody.append(e('tr', { class: 'plan-edit-feedback', 'data-plan-id': row.id }, e('td', { colspan: columns.length }, error)));
    }
    if (entry.detailHost) { tbody.append(e('tr', { class: 'plan-edit-detail', 'data-plan-id': row.id }, e('td', { colspan: columns.length }, entry.detailHost))); if (entry.detailTabs) { state.planEditors.add(entry.detailTabs); entry.detailTabs.activate(state.planTab); } }
  }
  if (!rows.length) tbody.append(e('tr', {}, e('td', { colspan: columns.length }, emptyState('No matching services', 'Try another search. Your drafts are kept.'))));
  host.replaceChildren(e('div', { class: 'table-wrap', tabindex: 0, 'aria-label': 'Editable services table; scroll horizontally for more columns' }, table));
  $('.table-wrap', host).scrollLeft = scrollLeft;
}
function planAction(label, accessibleLabel, action, iconName) { const control = button(label, action, 'small', iconName); control.setAttribute('aria-label', accessibleLabel); return control; }
function planColumns() {
  const identity = ['Plan', row => cell(e('span', { class: 'plan-name' }, row.name), servicePeriod(row))];
  const actions = ['', row => importedPlan(row) ? rowActions(planAction('View', 'View settings', () => viewImportedPlan(row), 'sliders'), isAdmin() ? planAction('Edit', 'Edit service', () => beginPlanTableEditing(row.id), 'edit') : null) : isAdmin() ? rowActions(button('Edit', () => beginPlanTableEditing(row.id), 'small', 'edit')) : '—'];
  if (state.planTab === 'fup') return [identity, ['Daily FUP thresholds', row => importedPlan(row) ? e('div', { class: 'tier-thresholds' }, row.service_settings.daily_fup.length ? row.service_settings.daily_fup.map(stage => e('span', { class: 'cell-primary' }, `Level ${stage.level} · ${count(stage.threshold_mb)} MB`)) : 'Unlimited') : num(row.daily_quota_bytes) ? bytes(row.daily_quota_bytes) : 'Unlimited'], ['FUP profiles', row => importedPlan(row) ? e('div', { class: 'tier-thresholds' }, row.service_settings.daily_fup.length ? row.service_settings.daily_fup.map(stage => e('span', { class: 'cell-primary' }, `Level ${stage.level} · ${rate(stage.download_kbps)} basic`)) : 'Base profile throughout') : cell(speed(row.fup_down_kbps, row.fup_up_kbps), `${rate(row.fup_international_kbps || row.fup_down_kbps)} international`)], actions];
  return [identity, ['Price', row => money(row.price_cents, row.currency)], ['Base profile', row => importedPlan(row) ? hintedCell(`${rate(row.down_kbps)} basic`, 'Traffic groups have independent limits. Upload remains unlimited in the installed split shaper.', 'Base profile') : speed(row.down_kbps, row.up_kbps)], ['International', row => hintedCell(rate(row.international_kbps || row.down_kbps), importedPlan(row) ? 'Real traffic group' : 'International rate for the dashboard split profile.', 'International speed')], actions];
}
function rowActions(...actions) { return e('div', { class: 'row-actions' }, actions); }
function quotaCell(r) {
  return quotaGauge({id:r.id,used:r.used_bytes,limit:r.quota_bytes,free:r.bypass_bytes,
    time:r.free_time_bytes,bypass:r.network_bypass_bytes});
}
function subscriberStatus(r) {
  let access;
  if (r.status === 'suspended') access=badge('Suspended','danger');
  else if (r.reseller_status === 'suspended') access=badge('Reseller suspended','danger');
  else if (expired(r)) access=badge('Expired','warning');
  else if (r.fup) access=badge(r.monthly_fup?'Monthly FUP':r.fup_level?`FUP level ${r.fup_level}`:'FUP speed','warning');
  return access||badge(r.online?'Online':'Offline',r.online?'success':'');
}
function field(spec) {
  const id = `field-${spec.name}`, hint = spec.help ? help(spec.help, spec.label) : null;
  const wrap = e('div', { class: `field${spec.full ? ' full' : ''}` }, e('div', { class: 'field-label-line' }, e('label', { for: id }, spec.label), hint));
  const props = { class: 'control', id, name: spec.name, required: spec.required, ...(spec.type === 'select' ? {} : { type: spec.type || 'text' }), ...(spec.value === undefined ? {} : { value: spec.value }), ...(spec.min === undefined ? {} : { min: spec.min }), ...(spec.max === undefined ? {} : { max: spec.max }), ...(spec.step === undefined ? {} : { step: spec.step }), ...(spec.pattern ? { pattern: spec.pattern } : {}), ...(spec.autocomplete ? { autocomplete: spec.autocomplete } : {}), ...(spec.placeholder ? { placeholder: spec.placeholder } : {}), ...(spec.minlength ? { minlength: spec.minlength } : {}), ...(spec.maxlength ? { maxlength: spec.maxlength } : {}) };
  const input = spec.type === 'select' ? e('select', props, spec.options.map(([value, label]) => e('option', { value, selected: String(value) === String(spec.value) }, label))) : e('input', props);
  if (hint) input.setAttribute('aria-describedby', hint.getAttribute('data-help-id'));
  wrap.append(input);
  return wrap;
}
function editor(title, description, fields, submitLabel, onSubmit, options = {}) {
  editorTurn++;
  const host = options.host || $('#editor-host'); if (!host) return;
  if (!options.embedded) state.planEditors.clear();
  const form = e('form', options.planTabs ? { novalidate: true } : {});
  let tabs;
  const cancel = () => { if (tabs) state.planEditors.delete(tabs); if (options.onCancel) options.onCancel(); else host.replaceChildren(); };
  const unique = `editor-${++settingsTabSequence}`;
  const buildField = spec => { const wrapper = field(spec), control = $('input,select', wrapper), label = $('label', wrapper); const id = `${unique}-${control.id}`; control.id = id; label.htmlFor = id;
    if (spec.type === 'password' && spec.revealPassword) {
      wrapper.append(passwordField(control, form));
      spec.onPasswordInput?.(control);
    }
    return wrapper; };
  if (options.planTabs) {
    const basic = e('div', { class: 'form-grid' }), fup = e('div', { class: 'form-grid' });
    for (const spec of fields) (spec.name === 'quota_gib' || spec.name.startsWith('fup_') ? fup : basic).append(buildField(spec));
    tabs = settingsTabs(title, [{ key: 'basic', label: 'Basic settings', content: basic }, { key: 'fup', label: 'FUP settings', content: fup }], { active: options.initialTab || state.planTab }); form.append(tabs.element); state.planEditors.add(tabs);
  } else form.append(e('div', { class: 'form-grid' }, fields.map(buildField)));
  const error = e('div', { class: 'form-error hide', role: 'alert' });
  const submit = e('button', { type: 'submit', class: 'btn primary' }, submitLabel);
  form.append(error, e('div', { class: 'form-actions' }, submit, button('Cancel', cancel)));
  form.addEventListener('submit', async ev => {
    ev.preventDefault(); if (tabs && !validateSettingsForm(form, tabs)) return;
    submit.disabled = true; submit.ariaBusy = 'true'; const original = submit.textContent; submit.textContent = 'Saving…'; error.classList.add('hide'); options.onSaving?.(true);
    try {
      const saved = await onSubmit(new FormData(form));
      if (options.embedded && !options.tableDetail) { submit.disabled = false; submit.textContent = saved?.name ? `Save ${saved.name}` : original; if (saved?.name) { const panel = form.closest('.editor'), headingNode = $('.panel-head h2', panel); headingNode.firstChild.textContent = `Edit service · ${saved.name}`; $('.help-trigger', headingNode)?.setAttribute('aria-label', `Help: Edit service · ${saved.name}`); panel.setAttribute('aria-label', `Edit service ${saved.name}`); } }
    } catch (err) { error.textContent = err.message; error.classList.remove('hide'); submit.disabled = false; submit.textContent = original; }
    finally { submit.ariaBusy = null; options.onSaving?.(false); }
  });
  host.replaceChildren(e('section', { class: `panel editor${options.embedded ? ' bulk-service-editor' : ''}`, 'aria-label': title }, e('div', { class: 'panel-head' }, description instanceof Node ? e('div', {}, e('h2', { class: 'heading-6' }, title), description) : helpHeading('h2', 'heading-6', title, description), options.embedded ? null : button('Close', cancel, 'quiet', 'close')), form));
  if (!options.embedded) { host.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' }); $('input, select', tabs ? tabs.panels.get(tabs.active) : form)?.focus({ preventScroll: true }); }
  return tabs;
}
async function save(path, method, data, message) { await api(path, { method, body: data }); await loadPage(); toast(message); }
async function assignedPurchase(data,id=null,afterPassword){
  const view=createReferencePages({api,actor:state.actor,settings:state.settings,toast,navigate:path=>{location.hash='#ref'+path;}});
  try{
    const owner=isAdmin()?data.reseller_id:state.actor.reseller_id;
    const base=id?'/users/'+encodeURIComponent(id):'/users';
    const quote=id?await view.request(base+'/renewal-quote'):await view.request('/user-purchase-quote',{method:'POST',body:{plan_id:data.plan_id,reseller_id:owner}});
    if(quote.payment_mode!=='reseller_wallet')throw Error('Subscriber assignment changed. Reload and review billing again.');
    const body=id?{expected_valid_until:quote.expected_valid_until??null}:{...data,reseller_id:owner};
    const intent=crypto.randomUUID();
    const result=await view.confirmPurchase(quote,()=>view.request(id?base+'/renew':base,{method:'POST',body:{...body,quote_token:quote.quote_token,request_id:intent}}),id?'renew':'add user');
    if(!id&&data.password)await afterPassword?.(result.user?.id,data.password);
    await loadPage();toast('Service purchased from the reseller wallet.');
  }finally{view.dispose();}
}
// The lists already contain the labels they display. Only request potentially
// large option lists when opening an editor, and share them on this page only.
async function loadEditorChoices(paths) {
  const actor=state.actor,host=$('#editor-host'),page=navigationTurn,turn=++editorTurn;
  if(!actor||actor.read_only||!host)return;
  const active=()=>actor===state.actor&&page===navigationTurn&&turn===editorTurn&&host.isConnected;
  const status=e('p',{role:'status',class:'caption-2 muted'},'Loading options…');
  host.append(status);
  try{
    const choices=await Promise.all(paths.map(path=>{
      if(!editorChoices.has(path)){
        const entry=api(path).catch(error=>{
          if(editorChoices.get(path)===entry)editorChoices.delete(path);
          throw error;
        });
        editorChoices.set(path,entry);
      }
      return editorChoices.get(path);
    }));
    if(active())return choices;
  }catch(error){if(active())toast(error.message,true);}
  finally{status.remove();}
}
async function manageSubscriber(row) {
  const actor=state.actor,host=$('#editor-host'),page=navigationTurn,turn=++editorTurn;
  if(!actor||actor.read_only||!host)return;
  const active=()=>actor===state.actor&&page===navigationTurn&&turn===editorTurn&&host.isConnected;
  const loading=e('p',{role:'status',class:'caption-2 muted'},'Loading subscriber…');
  host.append(loading);
  try{
    const id=encodeURIComponent(row.id);
    const response=await api('/reference/users/'+id),data={...response,user:localOnlineRow(response.user)};
    if(!active())return;
    const view=await subscriberEditor({api,data,actor,currency:state.settings.billing_currency,
      onCancel:()=>{if(active())host.replaceChildren();},
      onChangeService:()=>{if(active())location.hash='#ref/users/edit/'+id+'?tab=change-service';},
      onActions:()=>{if(active())location.hash='#ref/users/edit/'+id+'?tab=actions';},
      onSaved:()=>{if(active()){toast('Subscriber updated.');loadPage();}}});
    if(!active())return;
    host.replaceChildren(view);
    host.scrollIntoView({block:'start'});
    view.querySelector('[name="name"]')?.focus({preventScroll:true});
  }catch(error){if(active())toast(error.message,true);}
  finally{loading.remove();}
}
async function editSubscriber(r) {
  if(r)return manageSubscriber(r);
  const options=await loadEditorChoices(isAdmin()?['/plans','/resellers']:['/plans']);
  if(!options)return;
  const [plans,resellers]=options;
  let afterPassword;
  if (!plans?.length) { toast('Create a service plan before adding a subscriber.'); location.hash = 'plans'; return; }
  const fields = [
    { name:'name',label:'Full name',required:true,maxlength:120 },
    { name:'username',label:'PPP username',required:true,maxlength:64,autocomplete:'off',help:'The login used on the subscriber’s router.' },
    { name:'password',label:'PPP password',type:'password',revealPassword: true, minlength: 1, autocomplete:'new-password',help:'Optional. PPP login stays off until a password is set.',
      onPasswordInput:input=>{afterPassword=personalCopy(input,{actor:state.actor,api,kind:'subscriber'});} },
    { name:'plan_id',label:'Service plan',type:'select',options:plans.map(p=>[p.id,`${p.name} · ${money(p.price_cents,p.currency)}`]),required:true },
    { name:'framed_ip',label:'Static subscriber IPv4 (optional)',autocomplete:'off',placeholder:'10.20.0.15',help:'Leave blank to use an address pool or the NAS default.' },
    { name:'framed_pool',label:'NAS address pool (optional)',autocomplete:'off',placeholder:'subscribers',help:'Choose either a static IP or an address pool configured on accel-ppp.' },
    ...(isAdmin()?[{name:'reseller_id',label:'Account owner',type:'select',options:[['','Direct account'],...(resellers||[]).map(p=>[p.id,p.name])],value:''}]:[]),
    { name:'email',label:'Subscriber email',type:'email',autocomplete:'email' }
  ];
  editor('Add subscriber','Assigned accounts use a reviewed reseller wallet charge. Direct accounts activate after manual payment.',fields,'Create subscriber',async d=>{
    const data=Object.fromEntries(d);
    if (!data.password) delete data.password;
    if(!data.reseller_id)delete data.reseller_id;
    if(!data.email)delete data.email;
    data.framed_ip=data.framed_ip||null;
    data.framed_pool=data.framed_pool||null;
    if(data.framed_ip&&data.framed_pool)throw new Error('Choose a static subscriber IP or a NAS pool. Clear the other field to continue.');
    if(data.reseller_id||!isAdmin())return assignedPurchase(data,null,afterPassword);
    const result=await api('/subscribers',{method:'POST',body:data});
    if(data.password)await afterPassword?.(result.id,data.password);
    await loadPage();toast('Subscriber created with a pending invoice. Record payment in Billing to activate service.');
  });
}
function editPlan(r, options = {}) {
  if (importedPlan(r)) return editImportedService(r, options);
  const fields = [{ name: 'name', label: 'Plan name', value: r?.name, required: true, maxlength: 120 }, { name: 'price', label: 'Prepaid price', type: 'number', value: r ? num(r.price_cents) / 100 : '', min: 0.01, step: '0.01', max: 10000000, required: true }, { name: 'cycle_days', label: 'Service period (days)', type: 'number', value: r?.cycle_days || 30, min: 1, max: 366, step: 1, required: true }, { name: 'quota_gib', label: 'Daily allowance (GiB)', type: 'number', value: r ? num(r.daily_quota_bytes) / 1024 ** 3 : '', min: 0, max: 100000, step: 'any', required: true, help: 'Upload and download combined. Enter 0 for unlimited.' }, { name: 'down_mbps', label: 'Download speed (Mbps)', type: 'number', value: r ? num(r.down_kbps) / 1000 : '', min: 0.001, step: '0.001', max: 100000, required: true }, { name: 'up_mbps', label: 'Upload speed (Mbps)', type: 'number', value: r ? num(r.up_kbps) / 1000 : '', min: 0.001, step: '0.001', max: 100000, required: true }, { name: 'fup_down_mbps', label: 'FUP download speed (Mbps)', type: 'number', value: r ? num(r.fup_down_kbps) / 1000 : '', min: 0.001, step: '0.001', max: 100000, required: true }, { name: 'fup_up_mbps', label: 'FUP upload speed (Mbps)', type: 'number', value: r ? num(r.fup_up_kbps) / 1000 : '', min: 0.001, step: '0.001', max: 100000, required: true }];
  return editor(options.embedded ? `Edit service · ${r.name}` : r ? 'Edit service plan' : 'Create service plan', 'Basic and FUP settings are saved together for this service.', fields, options.embedded ? `Save ${r.name}` : r ? 'Save plan' : 'Create plan', async d => {
    const body = { name: d.get('name'), price_cents: Math.round(num(d.get('price')) * 100), currency: state.settings.billing_currency, cycle_days: num(d.get('cycle_days')), daily_quota_bytes: Math.round(num(d.get('quota_gib')) * 1024 ** 3), down_kbps: Math.round(num(d.get('down_mbps')) * 1000), up_kbps: Math.round(num(d.get('up_mbps')) * 1000), fup_down_kbps: Math.round(num(d.get('fup_down_mbps')) * 1000), fup_up_kbps: Math.round(num(d.get('fup_up_mbps')) * 1000), international_kbps: r?.international_kbps ?? null, fup_international_kbps: r?.fup_international_kbps ?? null };
    if (r) body.edit_revision = r.edit_revision ?? 0;
    const saved = await api(`/plans${r ? `/${encodeURIComponent(r.id)}` : ''}`, { method: r ? 'PATCH' : 'POST', body });
    if (options.onSaved) { await options.onSaved(saved); return saved; }
    if (options.embedded) { r = saved; const at = state.data.plans.findIndex(item => item.id === saved.id); if (at >= 0) state.data.plans[at] = saved; renderTable($('#table-content')); toast(`${saved.name} saved.`); }
    else { await loadPage(); toast(r ? 'Service plan updated.' : 'Service plan created.'); }
    return saved;
  }, { ...options, planTabs: true });
}
function definitionList(items) {
  return e('dl', { class: 'settings-list' }, items.map(([label, value]) => e('div', {}, e('dt', {}, label), e('dd', {}, value === undefined || value === null || value === '' ? '—' : value))));
}
function settingsTable(label, columns, rows) {
  return e('div', { class: 'table-wrap settings-table-wrap', tabindex: '0', 'aria-label': `${label}; scroll horizontally for more columns` }, e('table', { class: 'data-table settings-table' }, e('thead', {}, e('tr', {}, columns.map(title => e('th', { scope: 'col' }, title)))), e('tbody', {}, rows.map(values => e('tr', {}, values.map(value => e('td', {}, value ?? '—')))))));
}
function detailsDialog(title, description) {
  const d = e('dialog', { class: 'dialog service-dialog', 'aria-labelledby': 'service-dialog-title' });
  const titleNode = helpHeading('h2', 'heading-5', title, description); titleNode.id = 'service-dialog-title';
  d.append(e('div', { class: 'service-dialog-head' }, titleNode, e('button', { type: 'button', class: 'icon-button', 'aria-label': 'Close settings', autofocus: true, onclick: () => d.close() }, icon('close'))));
  const body = e('div', { class: 'service-dialog-body' }); d.append(body);
  const actions = e('div', { class: 'form-actions service-dialog-actions' }, button('Close', () => d.close(), 'primary'));
  d.append(actions); d.addEventListener('close', () => d.remove()); document.body.append(d); d.showModal();
  return { dialog: d, body, actions };
}
function qosParts(stage) {
  const groups = new Map(), flows = new Map(), queues = new Map(), categories = new Map();
  for (const item of stage.custom || []) {
    if (item.name !== 'Cisco-AVPair') continue;
    const [family, ...parts] = String(item.value).split(';');
    const entries = parts.map(part => { const at = part.indexOf('='); return at < 0 ? [part, ''] : [part.slice(0, at), part.slice(at + 1)]; });
    if (family === 'QOS') entries.forEach(([name, value]) => groups.set(name, value));
    else if (family === 'QOS-FLOW') entries.forEach(([name, value]) => flows.set(name, value));
    else if (family === 'QOS-QUEUE') entries.forEach(([name, value]) => queues.set(name, value));
    else if (family.startsWith('QOS-')) {
      const members = family.endsWith('-MEMBERS'), name = family.slice(4, members ? -8 : undefined);
      const category = categories.get(name) || { name, members: [], total: '' };
      if (members) category.members = entries.filter(([, enabled]) => enabled === '1').map(([member]) => member);
      else category.total = entries.find(([key]) => key === 'total')?.[1] || '';
      categories.set(name, category);
    }
  }
  return { groups, flows, queues, categories };
}
function sourceRate(value) {
  const match = /^([0-9]+)k$/.exec(String(value));
  return match ? rate(Number(match[1])) : String(value || '—');
}
function importedStage(stage, settings, open = false) {
  const title = stage.kind === 'base' ? 'Base service profile' : `Daily FUP level ${stage.level}`;
  const threshold = stage.kind === 'base' ? 'Before the first daily threshold' : `At ${count(stage.threshold_mb)} MB of daily chargeable usage`;
  const d = e('details', { class: 'service-stage', open }, e('summary', {}, e('span', { class: 'stage-heading' }, e('strong', { class: 'title-3' }, title), e('span', { class: 'caption-2 muted' }, threshold)), e('span', { class: 'stage-basic caption-2' }, `${rate(stage.download_kbps)} basic`), icon('chevron')));
  const body = e('div', { class: 'service-stage-body' });
  body.append(definitionList([['Basic download', rate(stage.download_kbps)], ['Upload', rate(stage.upload_kbps)], ['Address pool', stage.framed_pool], ['Primary DNS', stage.dns_primary], ['Secondary DNS', stage.dns_secondary]]));
  const q = qosParts(stage);
  if (q.groups.size) {
    body.append(helpHeading('h3', 'title-3', 'Traffic group limits', 'Traffic groups have independent limits. The basic rate does not replace these group limits.'));
    body.append(settingsTable(`${title} traffic groups`, ['Traffic group', 'Group speed', 'Per-flow limit', ...(q.queues.size ? ['Queue'] : [])], [...q.groups].map(([name, value]) => [name, sourceRate(value), q.flows.has(name) ? sourceRate(q.flows.get(name)) : 'Not set', ...(q.queues.size ? [q.queues.get(name) || 'NAS default'] : [])])));
  }
  if (q.categories.size) {
    body.append(e('h3', { class: 'title-3' }, 'Shared category limits'));
    body.append(settingsTable(`${title} category limits`, ['Category', 'Shared speed', 'Members'], [...q.categories.values()].map(category => [category.name === 'INTERNATIONAL' ? 'International' : category.name, sourceRate(category.total), category.members.join(', ') || 'Not set'])));
  }
  const attributes = stage.reply_attributes || stage.coa_attributes || stage.custom || [];
  body.append(e('details', { class: 'wire-details' }, e('summary', { class: 'title-4' }, 'RADIUS reply attributes'), e('div', { class: 'compact-note' }, help('Repeated attributes remain separate and keep their configured order.', 'RADIUS attribute ordering')), e('ul', { class: 'wire-attributes' }, attributes.map(item => e('li', {}, e('span', { class: 'title-4' }, item.name), e('code', {}, item.value))))));
  d.append(body); return d;
}
function viewImportedPlan(row, options = {}) {
  const settings = row.service_settings; if (!settings?.base) return;
  const billing = settings.billing || {}, quota = settings.quota || {};
  const { dialog, body, actions } = detailsDialog(row.name, 'Current billing, daily FUP, traffic limits and network settings.');
  const activation = billing.unit === 'month' ? 'The listed price covers a full period. Billing cycle settings determine the renewal date and any first-period proration. Check the quote before purchase.' : 'The listed price covers a full service period.';
  const basic = e('div', {}, e('section', { class: 'settings-section' }, helpHeading('h3', 'heading-6', 'Billing and service period', activation), definitionList([['Full-period price', money(row.price_cents, row.currency)], ['Service period', servicePeriod(row)]])), importedStage(settings.base, settings, true));
  const fup = e('section', { class: 'settings-section' }, e('h3', { class: 'heading-6' }, 'Daily FUP policy'), definitionList([['Reset timezone', dailyResetTimezone()], ['Reset time', quota.reset === 'daily' ? 'Midnight' : quota.reset], ['Threshold unit', quota.unit || 'MB'], ['Bytes per MB', quota.bytes_per_mb ? count(quota.bytes_per_mb) : '—']]), settings.daily_fup.length ? settings.daily_fup.map(stage => importedStage(stage, settings)) : e('p', { class: 'caption-2 muted' }, 'No FUP levels. The base profile applies throughout the day.'));
  const tabs = settingsTabs(`${row.name} settings`, [{ key: 'basic', label: 'Basic settings', content: basic }, { key: 'fup', label: 'FUP settings', content: fup }], { active: options.initialTab || state.planTab }); body.append(tabs.element);
  if (isAdmin() && options.allowEdit !== false) actions.prepend(button('Edit service', () => { dialog.close(); editImportedService(row, { initialTab: tabs.active }); }, '', 'edit'));
}
function editImportedBilling(row) {
  editImportedService(row);
}
const serviceGroups = [['Unlimited', 1120], ['Real', 1220], ['WhatsApp', 1320], ['FBCache', 1420], ['GGCache', 1520], ['Akamai', 1620], ['Media', 1720], ['Cache', 1820], ['Online', 1920]];
function editImportedService(row, options = {}) {
  if (!isAdmin() || !importedPlan(row)) return;
  const host = options.host || $('#editor-host'); if (!host) return;
  if (!options.embedded) state.planEditors.clear();
  const editorId = `service-editor-${++settingsTabSequence}`;
  const draft = structuredClone(row.service_settings); let serial = 0;
  const editorHeading = helpHeading('h2', 'heading-6', `Edit service · ${row.name}`, 'Basic and FUP settings are saved together for this service.');
  const form = e('form', { class: 'complete-service-form', novalidate: true });
  const basicPanel = e('div'), fupPanel = e('div');
  const tabs = settingsTabs(`${row.name} settings`, [{ key: 'basic', label: 'Basic settings', content: basicPanel }, { key: 'fup', label: 'FUP settings', content: fupPanel }], { active: options.initialTab || state.planTab }); form.append(tabs.element); state.planEditors.add(tabs);
  const cancel = () => { state.planEditors.delete(tabs); if (options.onCancel) options.onCancel(); else host.replaceChildren(); };
  const top = {};
  function bind(spec, changed) {
    const wrapper = field({ ...spec, name: spec.name.startsWith(editorId) ? spec.name : `${editorId}_${spec.name}` }), control = $('input,select', wrapper);
    control.addEventListener('input', () => changed(control.value)); return wrapper;
  }
  function section(title, description, ...children) { return e('section', { class: 'service-edit-section' }, helpHeading('h3', 'heading-6', title, description), children); }
  const identity = e('div', { class: 'form-grid' });
  for (const spec of [{ name: 'service_name', label: 'Service name', value: row.name, required: true, maxlength: 120 }, { name: 'service_price', label: 'Prepaid price', type: 'number', value: num(row.price_cents) / 100, min: 0, max: 10000000, step: '0.01', required: true }]) { const wrapper = field({ ...spec, name: `${editorId}_${spec.name}` }); top[spec.name] = $('input,select', wrapper); identity.append(wrapper); }
  identity.append(bind({ name: 'period_unit', label: 'Service period unit', type: 'select', value: draft.billing.unit === 'days' ? 'day' : draft.billing.unit, options: [['month', 'Calendar months'], ['day', 'Days']] }, value => draft.billing.unit = value), bind({ name: 'period_count', label: 'Service period length', type: 'number', value: draft.billing.count, min: 1, max: 3660, step: 1, required: true }, value => draft.billing.count = Number(value)));
  basicPanel.append(section('Billing and validity', 'Enter the full-period price. Billing cycle settings control first-period proration for monthly plans. Existing invoices keep their original terms.', identity));
  const stagesHost = e('div', { class: 'service-edit-stages' });
  const openStages = new Set(options.embedded ? [] : [draft.base]), stageNodes = new Map();
  function familyName(attribute) { return String(attribute.value || '').split(';')[0]; }
  function removeFamilies(stage, families) { stage.custom = stage.custom.filter(attribute => attribute.name !== 'Cisco-AVPair' || !families.includes(familyName(attribute))); }
  function setEntry(stage, family, key, value) {
    let first = null;
    for (let i = 0; i < stage.custom.length; i++) {
      const attribute = stage.custom[i]; if (attribute.name !== 'Cisco-AVPair' || familyName(attribute) !== family) continue;
      if (!first) first = attribute;
      const parts = String(attribute.value).split(';'), at = parts.findIndex((part, index) => index && part.slice(0, part.indexOf('=')) === key);
      if (at < 0) continue;
      if (value === '') parts.splice(at, 1); else parts[at] = key + '=' + value;
      if (parts.length === 1) stage.custom.splice(i, 1); else attribute.value = parts.join(';'); return;
    }
    if (value === '') return;
    if (first) first.value += ';' + key + '=' + value;
    else stage.custom.push({ name: 'Cisco-AVPair', value: family + ';' + key + '=' + value });
  }
  function stageEditor(stage, base = false) {
    const uid = `${editorId}_policy_${++serial}`, label = base ? 'Base service' : `FUP level ${stage.level}`;
    stage.custom ||= [];
    const headingNode = e('h3', { class: 'heading-6' }, base ? 'Base service profile' : `Daily FUP level ${stage.level}`);
    const stageSummary = e('span', { class: 'stage-basic caption-2' });
    const updateSummary = () => { stageSummary.textContent = `${base ? 'Before FUP' : stage.threshold_mb === '' ? 'Set threshold' : `${count(stage.threshold_mb)} MB`} · ${rate(stage.download_kbps)} basic`; };
    updateSummary();
    const toggleIcon = icon('chevron'); toggleIcon.classList.add('stage-toggle-icon');
    const block = e('div', { class: 'policy-stage-content' });
    const disclosure = e('details', { class: 'policy-stage-editor', open: openStages.has(stage) }, e('summary', { class: 'policy-stage-summary' }, headingNode, stageSummary, toggleIcon), block);
    disclosure.addEventListener('toggle', () => { if (disclosure.open) openStages.add(stage); else openStages.delete(stage); });
    if (!base) {
      const confirmation = e('div', { class: 'remove-level-confirm hide' });
      const remove = button('Remove FUP level', () => { confirmation.replaceChildren(e('p', { class: 'caption-2' }, 'Remove this level from your draft? It will remain active until you save the service.'), e('div', { class: 'form-actions' }, button('Remove from draft', () => { draft.daily_fup = draft.daily_fup.filter(item => item !== stage); renderStages(); }, 'danger'), button('Keep level', () => confirmation.classList.add('hide')))); confirmation.classList.remove('hide'); }, 'small danger', 'trash');
      block.append(e('div', { class: 'policy-edit-head' }, remove), confirmation);
    }
    const network = e('div', { class: 'form-grid' });
    if (!base) network.append(bind({ name: uid + '_level', label: 'FUP level number', type: 'number', value: stage.level, min: 1, max: 1000, step: 1, required: true }, value => { stage.level = Number(value); headingNode.textContent = `Daily FUP level ${value}`; }), bind({ name: uid + '_threshold', label: 'Daily threshold (MB)', type: 'number', value: stage.threshold_mb, min: 0.001, max: 1000000000, step: 'any', required: true }, value => { stage.threshold_mb = Number(value); updateSummary(); }));
    network.append(bind({ name: uid + '_download', label: `${label} basic download (Kbit/s)`, type: 'number', value: stage.download_kbps, min: 64, max: 1000000, step: 1, required: true, help: 'Group speeds are independent and are configured below.' }, value => { stage.download_kbps = Number(value); updateSummary(); }), field({ name: uid + '_upload', label: `${label} upload`, value: 'Unlimited (0k)', help: 'The installed dashboard shaper requires unlimited upload.' }));
    const upload = $(`#field-${uid}_upload`, network); upload.readOnly = true; upload.setAttribute('aria-readonly', 'true'); stage.upload_kbps = 0;
    for (const [key, title, max] of [['framed_pool', 'Address pool', 253], ['dns_primary', 'Primary DNS', 80], ['dns_secondary', 'Secondary DNS', 80]]) network.append(bind({ name: uid + '_' + key, label: `${label} ${title.toLowerCase()}`, value: stage[key] || '', maxlength: max, help: key === 'framed_pool' ? 'An exact existing NAS pool name, including spaces. Blank clears the service pool.' : key.startsWith('dns_') ? 'Numeric IPv4 address. Blank removes this service DNS attribute.' : 'Blank removes this RADIUS address-list value.' }, value => stage[key] = value));
    block.append(network);
    const qosHost = e('div', { class: 'qos-edit-host' });
    const advanced = e('details', { class: 'advanced-attributes' }, e('summary', { class: 'title-3' }, 'Advanced RADIUS attributes'), e('div', { class: 'compact-note' }, help('Edit ordered Cisco AVPair values directly. Structured controls stay in sync. All values are validated before saving.', `${label} advanced RADIUS attributes`)));
    const attributeRows = e('div', { class: 'attribute-edit-rows' }); advanced.append(attributeRows);
    function renderAdvanced() {
      attributeRows.replaceChildren(...stage.custom.map((attribute, index) => {
        const name = e('label', { for: `${uid}_attribute_${index}`, class: 'title-4' }, `Cisco AVPair ${index + 1}`);
        const textarea = e('textarea', { class: 'control attribute-value-input', id: `${uid}_attribute_${index}`, rows: 3, required: true, maxlength: 247, value: attribute.value, 'aria-label': `${label} Cisco AVPair ${index + 1}`, oninput: ev => { attribute.value = ev.target.value; renderQos(); } });
        return e('div', { class: 'attribute-edit-row' }, name, textarea, e('div', { class: 'attribute-order-actions' }, button('Move earlier', () => { if (index) [stage.custom[index - 1], stage.custom[index]] = [stage.custom[index], stage.custom[index - 1]]; renderAdvanced(); }, 'small'), button('Move later', () => { if (index < stage.custom.length - 1) [stage.custom[index], stage.custom[index + 1]] = [stage.custom[index + 1], stage.custom[index]]; renderAdvanced(); }, 'small'), button('Remove attribute', () => { stage.custom.splice(index, 1); renderAdvanced(); renderQos(); }, 'small danger', 'trash')));
      }));
    }
    function renderQos() {
      const parsed = qosParts(stage);
      function entryKey(map, group, id) { return map.has(group) ? group : map.has(String(id)) ? String(id) : group; }
      function numericWire(value) { const match = /^([0-9]+)k$/.exec(value || ''); return match ? match[1] : ''; }
      function rateInput(title, value, min, required, changed) { return e('input', { class: 'control qos-rate-input', type: 'number', value: numericWire(value), min, max: 1000000, step: 1, required, 'aria-label': title, oninput: ev => { if (ev.target.value === '' && ev.target.required) return; changed(ev.target.value === '' ? '' : ev.target.value + 'k'); renderAdvanced(); } }); }
      const table = settingsTable(`${label} editable traffic group limits`, ['Traffic group', 'Speed (Kbit/s)', 'Per-flow cap (Kbit/s)', 'Queue'], serviceGroups.map(([group, id]) => {
        const groupKey = entryKey(parsed.groups, group, id), flowKey = entryKey(parsed.flows, group, id), queueKey = entryKey(parsed.queues, group, id);
        const queue = e('select', { class: 'control', 'aria-label': `${label} ${group} queue`, onchange: ev => { setEntry(stage, 'QOS-QUEUE', queueKey, ev.target.value); renderAdvanced(); } }, [['', 'NAS default'], ['fq_codel', 'fq_codel'], ['cake', 'cake']].map(([value, title]) => e('option', { value, selected: (parsed.queues.get(queueKey) || '') === value }, title)));
        return [group, rateInput(`${label} ${group} group speed (Kbit/s)`, parsed.groups.get(groupKey), group === 'Unlimited' ? 0 : 64, true, value => setEntry(stage, 'QOS', groupKey, value)), rateInput(`${label} ${group} per-flow cap (Kbit/s)`, parsed.flows.get(flowKey), 64, false, value => setEntry(stage, 'QOS-FLOW', flowKey, value)), queue];
      }));
      qosHost.replaceChildren(helpHeading('h4', 'title-3', 'Traffic groups and per-flow limits', 'All nine group speeds are required. Only Unlimited may use 0. Leave a per-flow cap blank to remove it.'), table);
      const categories = e('div', { class: 'category-edit-grid' });
      for (const [family, title] of [['CDN', 'CDN'], ['INTERNATIONAL', 'International']]) {
        const config = parsed.categories.get(family), enabled = Boolean(config?.total);
        const checkbox = e('input', { type: 'checkbox', checked: enabled, 'aria-label': `${label} enable ${title} shared limit` });
        const total = rateInput(`${label} ${title} shared speed (Kbit/s)`, config?.total, 64, enabled, value => { if (value) setEntry(stage, `QOS-${family}`, 'total', value); });
        total.disabled = !enabled;
        const members = e('div', { class: 'category-member-options' });
        for (const [group, id] of serviceGroups) {
          const sourceKey = config?.members?.includes(String(id)) ? String(id) : group;
          const input = e('input', { type: 'checkbox', checked: config?.members?.includes(group) || config?.members?.includes(String(id)), disabled: !enabled, 'aria-label': `${label} ${title} member ${group}`, onchange: ev => { setEntry(stage, `QOS-${family}-MEMBERS`, sourceKey, ev.target.checked ? '1' : ''); renderAdvanced(); } });
          members.append(e('label', {}, input, e('span', {}, group)));
        }
        checkbox.addEventListener('change', () => {
          total.disabled = !checkbox.checked; total.required = checkbox.checked;
          for (const input of members.querySelectorAll('input')) { input.disabled = !checkbox.checked; if (!checkbox.checked) input.checked = false; }
          if (!checkbox.checked) { removeFamilies(stage, [`QOS-${family}`, `QOS-${family}-MEMBERS`]); total.value = ''; }
          else total.focus();
          renderAdvanced();
        });
        categories.append(e('fieldset', { class: 'category-edit' }, e('legend', { class: 'title-4' }, title), e('label', { class: 'checkbox-label' }, checkbox, 'Use a shared category limit'), e('label', { class: 'category-speed-label' }, e('span', { class: 'caption-2' }, 'Shared speed (Kbit/s)'), total), e('p', { class: 'caption-2 muted' }, 'Category members'), members));
      }
      qosHost.append(e('h4', { class: 'title-3' }, 'Shared category limits'), categories);
    }
    advanced.append(button('Add Cisco AVPair', () => { stage.custom.push({ name: 'Cisco-AVPair', value: '' }); renderAdvanced(); const inputs = attributeRows.querySelectorAll('textarea'); inputs[inputs.length - 1]?.focus(); }, 'small', 'plus'));
    block.append(qosHost, advanced); renderQos(); renderAdvanced(); return disclosure;
  }
  const addLevel = button('Add FUP level', () => {
    if (draft.daily_fup.length >= 32) return;
    const usedLevels = new Set(draft.daily_fup.map(item => num(item.level)));
    let nextLevel = Math.max(0, ...usedLevels) + 1;
    if (nextLevel > 1000) { nextLevel = 1; while (usedLevels.has(nextLevel) && nextLevel <= 1000) nextLevel++; }
    if (nextLevel > 1000) return;
    const previous = draft.daily_fup[draft.daily_fup.length - 1] || draft.base, stage = structuredClone(previous);
    delete stage.source_id; stage.kind = 'daily'; stage.level = nextLevel; stage.threshold_mb = '';
    draft.daily_fup.push(stage); openStages.add(stage); renderStages();
    const last = stagesHost.lastElementChild; last?.scrollIntoView({ behavior: 'smooth', block: 'start' }); $('input[id$="_threshold"]', last)?.focus({ preventScroll: true });
  }, '', 'plus');
  function renderStages() {
    for (const stage of stageNodes.keys()) if (!draft.daily_fup.includes(stage)) stageNodes.delete(stage);
    stagesHost.replaceChildren(...draft.daily_fup.map(stage => { if (!stageNodes.has(stage)) stageNodes.set(stage, stageEditor(stage)); return stageNodes.get(stage); }));
    addLevel.disabled = draft.daily_fup.length >= 32;
  }
  basicPanel.append(section('Base service profile', 'The normal profile applies before the first FUP threshold. Network defaults may reconnect active subscribers; shaping changes use CoA.', stageEditor(draft.base, true)));
  renderStages(); fupPanel.append(section('Daily FUP profiles', 'The highest reached threshold selects the active profile. Changes take effect after saving.', stagesHost, e('div', { class: 'add-level-actions' }, addLevel, help('Up to 32 daily levels. Added and removed levels take effect only after saving.', 'Adding FUP levels'))));
  const error = e('div', { class: 'form-error hide', role: 'alert', tabindex: '-1' }), conflictActions = e('div', { class: 'conflict-actions hide' });
  const saveLabel = options.embedded ? `Save ${row.name}` : 'Save service settings';
  const submit = e('button', { type: 'submit', class: 'btn primary' }, saveLabel);
  conflictActions.append(button('View latest saved settings', async () => { try { const latest = (await api('/plans')).find(plan => plan.id === row.id); if (latest) viewImportedPlan(latest, { allowEdit: false }); else toast('This service no longer exists.', true); } catch (err) { toast(err.message, true); } }, 'small'));
  form.append(error, conflictActions, e('div', { class: 'form-actions service-save-actions' }, submit, button('Cancel', cancel)));
  form.addEventListener('submit', async ev => {
    ev.preventDefault(); if (!validateSettingsForm(form, tabs)) return;
    error.classList.add('hide'); conflictActions.classList.add('hide'); submit.disabled = true; submit.ariaBusy = 'true'; submit.textContent = 'Saving service…'; options.onSaving?.(true);
    try {
      const saved = await api(`/plans/${encodeURIComponent(row.id)}`, { method: 'PATCH', body: { name: top.service_name.value, price_cents: Math.round(Number(top.service_price.value) * 100), currency: state.settings.billing_currency, edit_revision: row.edit_revision ?? 0, service_settings: draft } });
      if (options.onSaved) { await options.onSaved(saved); return; }
      if (options.embedded) {
        row = saved;
        for (const stage of draft.daily_fup) { const stored = saved.service_settings.daily_fup.find(item => item.level === stage.level); if (stored) { stage.source_id = stored.source_id; if (stored.local) stage.local = true; } }
        if (saved.service_settings.local_edits) draft.local_edits = structuredClone(saved.service_settings.local_edits);
        const at = state.data.plans.findIndex(item => item.id === saved.id); if (at >= 0) state.data.plans[at] = saved;
        editorHeading.firstChild.textContent = `Edit service · ${saved.name}`; $('.help-trigger', editorHeading)?.setAttribute('aria-label', `Help: Edit service · ${saved.name}`); $('.full-service-editor', host)?.setAttribute('aria-label', `Edit service ${saved.name}`);
        renderTable($('#table-content')); submit.disabled = false; submit.textContent = `Save ${saved.name}`; toast(`${saved.name} saved.`);
      } else { await loadPage(); toast('Service settings saved. Active policy updates are queued where needed.'); }
    } catch (err) {
      const conflict = err.status === 409 || err.status === 428;
      error.textContent = err.message + (conflict ? ' Your unsaved settings remain in this form. Compare the latest saved version before reopening the editor.' : ' Your unsaved settings are kept so you can correct the values.');
      error.classList.remove('hide'); if (conflict) conflictActions.classList.remove('hide'); error.focus(); submit.disabled = false; submit.textContent = options.embedded ? `Save ${row.name}` : saveLabel;
    } finally { submit.ariaBusy = null; options.onSaving?.(false); }
  });
  host.replaceChildren(e('section', { class: `panel editor full-service-editor${options.embedded ? ' bulk-service-editor' : ''}`, 'aria-label': `Edit service ${row.name}` }, e('div', { class: 'panel-head' }, editorHeading, options.embedded ? null : button('Close', cancel, 'quiet', 'close')), form));
  if (!options.embedded) { host.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' }); (tabs.active === 'basic' ? top.service_name : $('input,select', fupPanel))?.focus({ preventScroll: true }); }
  return tabs;
}
function editAllServices() {
  beginPlanTableEditing();
}
async function editReseller(selected) {
  const actor=state.actor,host=$('#editor-host'),page=navigationTurn;
  if(!host||!isAdmin()||actor.read_only||!leaveAdminPage())return;
  const turn=++editorTurn,active=()=>actor===state.actor&&page===navigationTurn&&turn===editorTurn&&host.isConnected;
  const request=(path,opts)=>api('/reference'+path,opts);
  host.replaceChildren(loading());
  try{
    const row=selected?await request('/resellers/'+encodeURIComponent(selected.id)):null;
    if(!active())return;
    const view=resellerEditor({actor,api,rows:state.data.resellers,row,settings:state.settings,request,
      onCancel:()=>{if(active())host.replaceChildren();},
      onServices:()=>{if(active()&&row)navigateServices('service-resellers',{reseller_id:row.id});},
      onSaved:()=>{if(active()){toast(row?'Reseller updated.':'Reseller created.');loadPage();}}});
    host.replaceChildren(view);
    host.scrollIntoView({block:'start'});
    view.querySelector('[name="login"]')?.focus({preventScroll:true});
  }catch(error){if(active()){host.replaceChildren();toast(error.message,true);}}
}
async function editInvoice() {
  const options=await loadEditorChoices(['/subscribers']);
  if(!options)return;
  const [subscribers]=options;
  if (!subscribers?.length) { toast('Add a subscriber before creating an invoice.'); location.hash = 'subscribers'; return; }
  editor('Create renewal invoice', 'Review assigned reseller charges before renewing. Direct accounts use manual payment.', [{ name: 'subscriber_id', label: 'Subscriber', type: 'select', required: true, options: subscribers.map(s => [s.id, `${s.name} · ${s.username} · ${s.plan_name}`]), full: true }], 'Create invoice', d => {
    const data=Object.fromEntries(d),subscriber=subscribers.find(s=>s.id===data.subscriber_id);
    if(subscriber?.reseller_id||!isAdmin())return assignedPurchase(data,data.subscriber_id);
    return save('/invoices','POST',data,'Renewal invoice is ready.');
  });
}
function editPayment(r) {
  const type = r.kind || 'service';
  const copy = type === 'static_ip' ? { term: servicePeriod(r), help: 'This payment activates or extends only the static IP rental. The subscriber service period stays unchanged.', action: 'Record payment & activate rental', success: 'Payment recorded. Static IP rental activated.' } : type === 'refill' ? { term: 'Daily quota refill', help: 'This payment applies the quoted quota credit once, until its daily expiry. The subscriber service period stays unchanged.', action: 'Record payment & apply refill', success: 'Payment recorded. Daily quota credit applied.' } : { term: servicePeriod(r), help: 'Recording this payment activates or extends subscriber service once.', action: 'Record payment & activate service', success: 'Payment recorded. Subscriber service period extended.' };
  editor(`Record payment · ${r.number || r.id}`, e('p', { class: 'editor-context caption-2' }, `${r.subscriber_name || r.username} · ${money(r.amount_cents, r.currency)} · ${copy.term}`, help(copy.help, 'Payment activation')), [{ name: 'amount', label: `Amount received (${r.currency})`, type: 'number', value: num(r.amount_cents) / 100, min: num(r.amount_cents) / 100, max: num(r.amount_cents) / 100, step: '0.01', required: true, help: 'The amount must match this invoice exactly.' }, { name: 'reference', label: 'Payment reference', required: true, minlength: 3, maxlength: 120, autocomplete: 'off', placeholder: 'Receipt or bank transaction reference', help: 'Use a unique reference so this collection can be audited.' }], copy.action, d => save(`/invoices/${encodeURIComponent(r.id)}/payments`, 'POST', { amount_cents: Math.round(num(d.get('amount')) * 100), reference: d.get('reference') }, copy.success));
}
function editBypass() { editor('Add quota bypass subnet', 'The remote endpoint is matched in both traffic directions. Only future ingested flows use this rule.', [{ name: 'name', label: 'Subnet name', required: true, maxlength: 120, placeholder: 'For example, local content cache' }, { name: 'cidr', label: 'IPv4 or IPv6 subnet', required: true, autocomplete: 'off', placeholder: '192.0.2.0/24', help: 'Use CIDR notation. The network address is normalized on save.' }], 'Add bypass subnet', d => save('/bypasses', 'POST', Object.fromEntries(d), 'Quota bypass subnet added for future flows.')); }
function deleteBypass(r) {
  const id = `bypass-confirm-${crypto.randomUUID()}`;
  const d = e('dialog', { class: 'dialog', 'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-description` }, e('h2', { class: 'heading-5', id: `${id}-title` }, 'Remove quota bypass?'), e('p', { id: `${id}-description` }, `New traffic to ${r.cidr} will consume daily allowance unless another bypass rule matches. Previously recorded usage is kept.`), e('div', { class: 'form-error hide', role: 'alert' }));
  const remove = button('Remove bypass', async () => { remove.disabled = true; remove.ariaBusy = 'true'; try { await api(`/bypasses/${encodeURIComponent(r.id)}`, { method: 'DELETE' }); d.close(); await loadPage(); toast('Quota bypass removed for future flows.'); } catch (err) { const error = $('.form-error', d); error.textContent = err.message; error.classList.remove('hide'); remove.disabled = false; } finally { remove.ariaBusy = null; } }, 'danger', 'trash');
  d.append(e('div', { class: 'form-actions' }, button('Keep bypass', () => d.close()), remove)); d.addEventListener('close', () => d.remove()); document.body.append(d); d.showModal();
}
function editNas(row) {
  const actor = state.actor?.id, session = {}, host = $('#editor-host');
  state.nasEditorSession = session;
  const fields = [
    { name: 'name', label: 'Access server name', value: row?.name, required: true, maxlength: 120 },
    { name: 'ip', label: 'NAS IP address', value: row?.ip, required: true, autocomplete: 'off', placeholder: '192.0.2.10', help: 'Must match the request source and NAS-IP-Address sent by accel-ppp.' },
    { name: 'exporter_ip', label: 'Flow exporter source IP', value: row?.exporter_ip, required: true, autocomplete: 'off', placeholder: '192.0.2.10', help: 'Use the exporter source address. Each exporter maps to one access server.' },
    { name: 'coa_port', label: 'CoA UDP port', type: 'number', value: row?.coa_port ?? 3799, min: 1, max: 65535, step: 1, required: true, help: 'Use the CoA port already configured on accel-ppp.' },
    { name: 'rate_profile', label: 'Shaper profile', type: 'select', value: row?.rate_profile || 'filter-id', options: [['filter-id', 'Standard accel-ppp · Filter-Id'], ['dashboard-split', 'Installed dashboard split shaper']], help: 'Choose the shaper installed on the access server. Dashboard split uses the existing traffic groups and keeps upload unlimited.' },
    { name: 'secret', label: row ? 'Replace shared secret (optional)' : 'RADIUS & CoA shared secret', type: 'password', minlength: 8, maxlength: 256, required: !row, autocomplete: 'new-password', help: row ? 'Leave blank to keep the current RADIUS and CoA secret. A replacement must match accel-ppp.' : 'Use the shared secret configured on accel-ppp. It is encrypted and never returned to this form.' }
  ];
  editor(row ? `NAS settings · ${row.name}` : 'Add accel-ppp access server', 'Save to apply the RADIUS clients automatically. Connection and shaping values must match the existing accel-ppp configuration.', fields, state.settings.demo ? 'Save NAS settings' : 'Save & apply', async form => {
    const body = Object.fromEntries(form); body.coa_port = num(body.coa_port);
    if (row) { body.revision = row.revision; if (body.secret === '') delete body.secret; }
    let saved;
    try { saved = await api(`/nas${row ? `/${encodeURIComponent(row.id)}` : ''}`, { method: row ? 'PATCH' : 'POST', body }); }
    catch (failure) { if (row && (failure.status === 428 || failure.status === 409 && /reload|revision|another edit/i.test(failure.message))) throw new Error('This NAS has changed since you opened it. Your entries are kept here. Copy any changes you need, then close this form and refresh before editing again.'); throw failure; }
    if (state.actor?.id !== actor) return;
    const rows = state.data.nas || [], index = rows.findIndex(item => item.id === saved.id);
    if (index >= 0) rows[index] = saved; else rows.push(saved);
    state.data.nas = rows;
    state.nasSaveNotice = 'Settings saved.';
    if (state.data.nasStatus) state.data.nasStatus = { ...state.data.nasStatus, pending: true };
    if (state.page === 'nas') {
      if (state.nasEditorSession === session) { host?.replaceChildren(); state.nasEditorSession = null; }
      renderTable($('#table-content')); nasView?.paint();
    }
    await requestNasApply({ afterSave: true });
  }, { onCancel() { if (state.nasEditorSession === session) state.nasEditorSession = null; host?.replaceChildren(); } });
}
window.addEventListener('hashchange', event => {
  if (state.actor && (!event.newURL || event.newURL===location.href)) {
    if(!leaveAdminPage()){if(event.oldURL)history.replaceState(null,'',event.oldURL);return;}
    loadPage({ focusMain: true });
  }
});
async function boot() { try { const actor = await api('/auth/me'); state.actor = actor.actor || actor; await startWorkspace(); } catch { state.actor=null;renderLogin(); } }
boot();
