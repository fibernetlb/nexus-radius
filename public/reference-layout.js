/* Optional reference interface. All navigation uses public, source-shaped paths. */
import { passwordField } from './password-visibility.js';
export function formatUptime(seconds,missing='—'){
  if(!Number.isFinite(seconds)||seconds<0)return missing;
  const total=Math.floor(seconds),days=Math.floor(total/86400);
  const clock=[Math.floor(total/3600)%24,Math.floor(total/60)%60,total%60]
    .map(part=>String(part).padStart(2,'0')).join(':');
  return days?days+'d '+clock:clock;
}
const NAV = (label, path, icon) => ({ label, path, icon });
const GROUP = (label, icon, entries) => ({ label, icon, children: entries.map(([name, path]) => NAV(name, path)) });
export const REFERENCE_NAVIGATION = [
  { label: '', items: [NAV('Dashboard', '/', 'grid')] },
  { label: 'SUBSCRIBERS', items: [
    GROUP('Users', 'users', [['List Users', '/users'], ['Users Locations', '/users/locations'], ['Add User', '/users/add'], ['Archived Users', '/users/archived'], ['Cancel Line Requests', '/users/cancel-line'], ['Add Bulk', '/users/add-bulk'], ['Update Bulk', '/users/update-bulk'], ['FUP Log', '/users/fup-log'], ['Counter FUP Log', '/users/counter-fup-log'], ['Counter Statistics', '/users/counter-statistics']]),
    GROUP('Addons', 'package', [['List Addons', '/addons'], ['Addon Users', '/addons/users']]), NAV('Customers', '/customers', 'contact')
  ] },
  { label: 'SALES & MONEY', items: [
    GROUP('Resellers', 'briefcase', [['Add Reseller', '/resellers/add'], ['List Resellers', '/resellers/list'], ['List Admin Resellers', '/resellers/admin-list']]),
    GROUP('Money', 'wallet', [['Transfer Money', '/money/transfer'], ['Withdraw Money', '/money/withdraw'], ['Pending Transfers', '/money/pending'], ['Customer Invoices', '/retail-invoices']])
  ] },
  { label: 'NETWORK', items: [
    GROUP('Services', 'layers', [['Add Service', '/services/add'], ['List Services', '/services'], ['Service Reseller', '/services/reseller'], ['Static IP', '/services/static-ip'], ['Static Price', '/services/static-price'], ['Service Distribution', '/services/distribution'], ['List Counters', '/services/counters'], ['List Adjust Bandwidth', '/services/adjust-bandwidth/list'], ['Traffic Queues', '/services/traffic-queues']]),
    NAV('Nases', '/nases', 'network'), {...NAV('PPPoE Clients', '/pppoe-clients', 'users'),adminOnly:true}, {...NAV('RADIUS Logs', '/radius-logs', 'activity'),adminOnly:true}, GROUP('CPE Management', 'router', [['CPE Devices', '/cpe/list'], ['Firmware', '/cpe/firmware']]), NAV('LB Detection', '/load-balance/list-reports', 'activity')
  ] },
  { label: 'ENGAGE', items: [
    GROUP('Tickets', 'ticket', [['Dashboard', '/tickets/dashboard'], ['Board', '/tickets/board']]),
    GROUP('Helpdesk', 'headset', [['Queue', '/helpdesk/queue'], ['My Tickets', '/helpdesk/my-tickets'], ['All Tickets', '/helpdesk/all'], ['Dashboard', '/helpdesk/dashboard']]), NAV('Notifications', '/notifications', 'bell')
  ] },
  { label: 'INSIGHTS', items: [GROUP('Reports', 'chart', [['List Transactions', '/transactions/list'], ['Wallet Transactions', '/reports/wallet-transactions'], ['Admin Transfers', '/transactions/admin-transfers'], ['AuditLog', '/audit/list'], ['Generate Reports', '/report'], ['Active Users Report', '/reports/active-users'], ['New vs Expired', '/reports/new-vs-expired'], ['Heavy Users Report', '/reports/heavy-users'], ['FUP per Reseller', '/reports/fup-per-reseller'], ['Plan Analysis', '/reports/plan-analysis'], ['Online Users per Service', '/reports/online-users-per-service'], ['IP Audit', '/reports/ip-audit']])] },
  { label: 'SYSTEM', items: [
    GROUP('Readonly Users', 'eye', [['Add Readonly User', '/readonly-users/add'], ['List Readonly Users', '/readonly-users/list']]), NAV('Permission Groups', '/permissions/groups', 'shield'),
    GROUP('Settings', 'settings', [['Network', '/settings/network'], ['Preferences', '/settings/preferences'], ['Change Bulk', '/settings/change-bulk'], ['Two Factor Authentication', '/settings/two-factor-auth'], ['Database Backups', '/settings/backups'], ['Services', '/settings/services'], ['License', '/settings/license'], ['Domains', '/settings/domains'], ['SSL Certificates', '/settings/ssl']])
  ] }
];

const ICONS = {
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z', download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  tv: 'M3 7h18v14H3zM8 3l4 4 4-4', package: 'm12 3 9 5v9l-9 5-9-5V8zM3 8l9 5 9-5M12 13v9M7.5 5.5l9 5',
  contact: 'M4 3h16v18H4zM9 8a3 3 0 1 0 6 0 3 3 0 0 0-6 0M7 18v-1a5 5 0 0 1 10 0v1',
  briefcase: 'M3 7h18v14H3zM8 7V3h8v4M3 12a20 20 0 0 0 18 0M12 11v4', wallet: 'M20 7V4H4a2 2 0 0 0 0 4h17v12H4a2 2 0 0 1-2-2V6M21 12h-6v4h6M17 14h.01',
  layers: 'm12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5', network: 'M9 3h6v6H9zM2 16h6v6H2zM16 16h6v6h-6zM12 9v4M5 16v-3h14v3',
  router: 'M3 13h18v8H3zM6 17h.01M10 17h.01M18 13V3M2 5a8 8 0 0 1 10 0M5 8a3 3 0 0 1 4 0', activity: 'M2 12h5l3-8 4 16 3-8h5',
  ticket: 'M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4zM15 5v3m0 3v2m0 3v3', headset: 'M4 14v-3a8 8 0 0 1 16 0v3M4 12H2v7h5v-7zM20 12h2v7h-5v-7zM20 19a3 3 0 0 1-3 3h-5',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4', chart: 'M3 3v18h18M7 16v-5m5 5V7m5 9v-8', eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  shield: 'M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6zM8 12l3 3 5-6', settings: 'M9 3h6l1 4 4 1v8l-4 1-1 4H9l-1-4-4-1V8l4-1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  search: 'M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0', chevron: 'm9 5 7 7-7 7', down: 'm6 9 6 6 6-6', menu: 'M3 5h18M3 12h18M3 19h18', collapse: 'M4 3h16v18H4zM9 3v18M16 9l-3 3 3 3', close: 'M6 6l12 12M18 6 6 18',
  clock: 'M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0', sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0', moon: 'M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13',
  sparkles: 'm12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5zM20 2v4m-2-2h4', logout: 'M9 3H3v18h6M14 8l5 4-5 4M7 12h12', user: 'M20 21v-2a8 8 0 0 0-16 0v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0', lock: 'M5 10h14v11H5zM8 10V6a4 4 0 0 1 8 0v4M12 14v3',
  expand: 'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6', refresh: 'M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 2M18 18a8 8 0 0 1-13-2', info: 'M12 11v6M12 7h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0', check: 'M4 12l5 5L20 6', arrow: 'M5 12h14m-5-5 5 5-5 5', cpu: 'M6 6h12v12H6zM9 9h6v6H9zM9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4', disk: 'M4 3h16v18H4zM4 15h16M8 18h.01M12 18h.01', memory: 'M3 7h18v10H3zM7 10v4m5-4v4m5-4v4M6 17v4m4-4v4m4-4v4m4-4v4', receipt: 'M6 3h12v19l-3-2-3 2-3-2-3 2zM9 7h6M9 11h6M9 15h3'
};
let sequence = 0;
export function referenceElement(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || (value === false && !key.startsWith('aria-') && !key.startsWith('data-'))) continue;
    if (/^on/i.test(key)) { if (typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value); }
    else if (key === 'class' || key === 'className') node.className = value;
    else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'indeterminate') node[key] = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key !== 'innerHTML' && key !== 'outerHTML') node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
const el = referenceElement;
function svg(tag, props, ...children) { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(props)) n.setAttribute(k, String(v)); children.flat().filter(x => x != null).forEach(x => n.append(x instanceof Node ? x : document.createTextNode(String(x)))); return n; }
export function referenceIcon(name, className = '') { return svg('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: `rf-icon ${className}`, 'aria-hidden': 'true', focusable: 'false' }, svg('path', { d: ICONS[name] || ICONS.info })); }
export function referenceButton(label, onClick, options = {}) {
  if (typeof options === 'string') options = { variant: options };
  const { icon, variant = 'secondary', className = '', ...props } = options;
  return el('button', { type: 'button', class: `rf-button rf-button--${variant} ${className}`, ...props, onclick: onClick }, icon ? referenceIcon(icon) : null, el('span', {}, label));
}
export function referenceHeading(title, actions = []) { return el('div', { class: 'rf-page-heading' }, el('h1', {}, title), el('div', { class: 'rf-heading-actions' }, actions)); }
export function referencePanel(title, ...children) {
  const options = title && typeof title === 'object' && !(title instanceof Node) ? title : { title };
  return el('section', { class: `rf-panel ${options.className || ''}`, ...(options.label ? { 'aria-label': options.label } : {}) }, options.title || options.actions ? el('div', { class: 'rf-panel-heading' }, options.title ? el('h2', {}, options.title) : null, el('div', { class: 'rf-panel-actions' }, options.actions || [])) : null, ...children);
}
const routePath = value => { const path = String(value || '/').replace(/^#ref\/?/, '/'); return path === '/overview' || path === '' ? '/' : path.startsWith('/') ? path : `/${path}`; };
const routeHref = path => path === '/' ? '#ref/overview' : `#ref${path}`;
const flatNavigation = (sections=REFERENCE_NAVIGATION) => sections.flatMap(section => section.items.flatMap(item => item.children ? item.children.map(child => ({ ...child, parent: item.label, section: section.label })) : [{ ...item, section: section.label }]));
// Reuse the route objects so menu permissions and service shortcuts stay in sync.
export function pulseNavigation(){
  const items=new Map(REFERENCE_NAVIGATION.flatMap(s=>s.items.map(item=>[item.label,item])));
  const take=(...labels)=>labels.map(label=>{const item=items.get(label);items.delete(label);return item;});
  const [users]=take('Users');
  const userPages=[...users.children];
  userPages.splice(1,0,NAV('Online users','/users?status=online','activity'));
  const sections=[
    {label:'',items:take('Dashboard')},
    {label:'NETWORK',items:[{...users,children:userPages},...take('Services'),
      {...take('Nases')[0],label:'NAS servers'},...take('PPPoE Clients','RADIUS Logs')]},
    {label:'BUSINESS',items:[NAV('Invoices','/billing','receipt'),...take('Resellers','Money','Customers','Addons')]},
    {label:'OPERATIONS',items:take('Reports','CPE Management','LB Detection','Tickets','Helpdesk','Notifications')},
    {label:'SYSTEM',items:[...take('Settings','Readonly Users','Permission Groups'),{...NAV('Updates','/updates','download'),adminOnly:true}]}
  ];
  if(items.size)sections.push({label:'OTHER',items:[...items.values()]});
  return sections;
}
// A group opens a useful landing page. Its children are ordinary deep links
// in the workspace, so opening a section never requires a second menu click.
const pulseLanding = {
  Services:'/services',Resellers:'/resellers/list',Money:'/money/pending',
  Reports:'/reports/heavy-users',Settings:'/settings/preferences','Readonly Users':'/readonly-users/list'
};
function pulseSidebarItem(item,administrator){
  if(!item.children)return item;
  const allowed=item.children.filter(child=>!child.adminOnly||administrator);
  const start=allowed.find(child=>child.path===pulseLanding[item.label])||allowed[0];
  return start?NAV(item.label,start.path,item.icon):null;
}
function pulseSectionTabs(sections,administrator,listen,go){
  const owners=new Map();
  for(const item of sections.flatMap(section=>section.items)){
    if(!item.children||item.adminOnly&&!administrator)continue;
    const start=pulseSidebarItem(item,administrator);
    if(!start)continue;
    const children=item.children.filter(child=>!child.adminOnly||administrator);
    if(item.label==='Services'&&administrator)children.splice(2,0,NAV('Table editor','/services/table'));
    const ordered=[children.find(child=>child.path===start.path),...children.filter(child=>child.path!==start.path)];
    const group={start,ordered};
    for(const child of children)owners.set(child.path,group);
  }
  const track=el('div',{class:'pl-tab-track'});
  function step(direction,label){
    return el('button',{type:'button',class:'pl-tab-scroll','aria-label':label,title:label,hidden:true,
      onclick:()=>track.scrollBy({left:direction*Math.max(120,track.clientWidth*.75)})},referenceIcon('chevron'));
  }
  const back=step(-1,'Previous tabs'),next=step(1,'More tabs');
  const bar=el('nav',{class:'pl-section-tabs','aria-label':'Section pages'},back,track,next);
  let links=[],selected;
  function edges(){
    back.disabled=track.scrollLeft<=1;
    next.disabled=track.scrollLeft+track.clientWidth>=track.scrollWidth-1;
  }
  function fit(){
    if(!bar.isConnected||bar.hidden)return;
    const overflow=track.scrollWidth>bar.clientWidth+1;
    back.hidden=next.hidden=!overflow;
    if(selected&&overflow)track.scrollLeft=selected.offsetLeft-(track.clientWidth-selected.offsetWidth)/2;
    edges();
  }
  listen(track,'scroll',edges);
  listen(window,'resize',fit);
  listen(track,'keydown',event=>{
    if(event.ctrlKey||event.altKey||event.metaKey)return;
    const at=links.indexOf(event.target);
    if(at<0||!['Home','End','ArrowLeft','ArrowRight'].includes(event.key))return;
    event.preventDefault();
    const index=event.key==='Home'?0:event.key==='End'?links.length-1:
      (at+links.length+(event.key==='ArrowLeft'?-1:1))%links.length;
    links[index].focus();
  });
  return {bar,fit,setActive(path){
    const group=owners.get(path);
    bar.hidden=!group;
    track.replaceChildren();
    selected=null;links=[];
    if(!group)return path;
    bar.setAttribute('aria-label',group.start.label+' pages');
    for(const child of group.ordered){
      const link=el('a',{href:routeHref(child.path),class:'pl-section-tab',onclick:e=>go(child.path,e)},child.label);
      if(child.path===path){link.setAttribute('aria-current','page');selected=link;}
      links.push(link);track.append(link);
    }
    window.requestAnimationFrame?.(fit);
    return group.start.path;
  }};
}
function pulseBrand(){
  const mark=svg('svg',{viewBox:'0 0 36 36',width:34,height:34,'aria-hidden':'true',fill:'none'},
    svg('rect',{x:0,y:0,width:36,height:36,rx:10,fill:'var(--pl-brand)'}),
    svg('path',{d:'M5 20h6l4-11 6 18 4-11h6',stroke:'var(--pl-on-brand)','stroke-linejoin':'round','stroke-linecap':'round','stroke-width':2.9}),
    svg('circle',{cx:30,cy:16,r:3,fill:'white'}));
  return [el('span',{class:'pl-mark'},mark),el('span',{class:'rf-brand-name'},'Nexus',el('span',{},'RADIUS'))];
}
function focusable(root) { return [...root.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex="0"]')].filter(node => !node.hidden && node.getClientRects().length); }

export function resellerViewBanner(actor,onReturnToAdmin){
  const view=actor?.admin_view;
  if(!view)return null;
  const identity=(label,login)=>el('span',{class:'rv-identity'},label,el('bdi',{title:login},login));
  const error=el('span',{class:'rv-error',role:'alert',hidden:true},'Could not return to admin. Try again or sign out.');
  const back=el('button',{type:'button',disabled:typeof onReturnToAdmin!=='function',onclick:async event=>{
    if(back.disabled)return;
    back.disabled=true;
    error.hidden=true;
    try{await onReturnToAdmin(event);}
    catch{error.hidden=false;}
    finally{back.disabled=false;}
  }},'Return to admin');
  if(view.expires_at)back.title='Reseller access expires at '+new Date(view.expires_at).toLocaleTimeString();
  return el('div',{class:'rv-banner',role:'region','aria-label':'Reseller view'},
    el('div',{class:'rv-identities'},identity('Signed in as ',view.admin_login),identity('Reseller ',view.login)),back,error);
}

// Build a separate navigation tree so the sidebar, section tabs and page
// search all omit account controls without changing the normal dashboard.
function resellerViewSections(sections){
  return sections.filter(section=>section.label!=='SYSTEM').map(section=>({
    ...section,items:section.items.filter(item=>item.path!=='/nases').map(item=>
      item.label==='Resellers'?{...item,children:item.children.filter(child=>child.path==='/resellers/list')}:item)
  }));
}

export function createReferenceShell({ actor = {}, version = '', route = '/', theme, wallet, pulse=false, onNavigate, onStyleChange, onThemeChange, onAccountAction, onSignOut, onReturnToAdmin } = {}) {
  const banner=resellerViewBanner(actor,onReturnToAdmin);
  const administrator=!banner&&actor.role==='admin'&&!actor.read_only;
  const navigation=pulse?pulseNavigation():REFERENCE_NAVIGATION;
  const sections=banner?resellerViewSections(navigation):navigation;
  const handlers = [], links = new Map(), groups = [], allRoutes = flatNavigation(sections).filter(item=>!item.adminOnly||administrator);
  const listen = (target, event, fn) => { target.addEventListener(event, fn); handlers.push(() => target.removeEventListener(event, fn)); };
  let currentRoute = routePath(route), drawerOpen = false, previousFocus, collapsed = false, destroyed = false;
  let currentTheme = theme || document.documentElement.dataset.referenceTheme || 'light';
  const main = el('main', { id: 'reference-main', class: 'rf-main', tabindex: '-1' });
  const content = el('div', { class: 'rf-content' }, main);
  const brand = el('a', { class: 'rf-brand', href: '#ref/overview', 'aria-label': 'Nexus RADIUS dashboard' }, el('span', { class: 'rf-brand-mark', 'aria-hidden': 'true' }, referenceIcon('network')), el('span', { class: 'rf-brand-name' }, 'NEXUS', el('small', {}, 'RADIUS')));
  const jump = referenceButton('Jump to...', () => openJump(), { icon: 'search', className: 'rf-jump' }); jump.append(el('kbd', {}, 'Ctrl K'));
  if(pulse){brand.replaceChildren(...pulseBrand());jump.querySelector('span').textContent='Find a page';jump.setAttribute('aria-label','Find a page');}
  const nav = el('nav', { class: 'rf-navigation', 'aria-label': 'Main navigation' });
  const drawerClose = referenceButton('Close navigation', () => closeDrawer(), { icon: 'close', className: 'rf-icon-button rf-drawer-close', 'aria-label': 'Close navigation' });
  const sidebar = el('aside', { class: 'rf-sidebar', id: 'reference-navigation' }, el('div', { class: 'rf-sidebar-top' }, brand, drawerClose), jump, nav);
  const go = (path, event) => { if (event && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0)) return; event?.preventDefault(); closeDrawer(); if (onNavigate) onNavigate(path); else window.location.hash = routeHref(path); };
  listen(brand, 'click', e => go('/', e));
  const sectionTabs=pulse?pulseSectionTabs(sections,administrator,listen,go):null;
  for (const section of sections) {
    const block = el('div', { class: 'rf-nav-section' });
    if (section.label) block.append(el('div', { class: 'rf-nav-section-label' }, section.label));
    for (const original of section.items) {
      if(original.adminOnly&&!administrator)continue;
      const item=pulse?pulseSidebarItem(original,administrator):original;
      if(!item)continue;
      if(item.adminOnly&&!administrator)continue;
      if (item.children) {
        const id = `rf-nav-${++sequence}`;
        const trigger = el('button', { type: 'button', class: 'rf-nav-link rf-nav-group', 'aria-expanded': 'false', 'aria-controls': id, title: item.label }, referenceIcon(item.icon), el('span', { class: 'rf-nav-text' }, item.label), referenceIcon('chevron', 'rf-nav-chevron'));
        const list = el('div', { id, class: 'rf-nav-children', hidden: true });
        const group = { trigger, list, children: item.children, manuallyOpen: false }; groups.push(group);
        listen(trigger, 'click', () => { if (collapsed) setCollapsed(false); group.manuallyOpen = list.hidden; list.hidden = !list.hidden; trigger.setAttribute('aria-expanded', String(!list.hidden)); });
        for (const child of item.children) { const link = el('a', { class: 'rf-nav-child', href: routeHref(child.path), title: child.label }, child.label); listen(link, 'click', e => go(child.path, e)); links.set(child.path, link); list.append(link); }
        block.append(trigger, list);
      } else {
        const link = el('a', { class: 'rf-nav-link', href: routeHref(item.path), title: item.label }, referenceIcon(item.icon), el('span', { class: 'rf-nav-text' }, item.label)); listen(link, 'click', e => go(item.path, e)); links.set(item.path, link); block.append(link);
      }
    }
    nav.append(block);
  }
  const collapseButton = referenceButton('Collapse menu', () => setCollapsed(!collapsed), { icon: 'collapse', className: 'rf-collapse' });
  const license = el('a', { href: routeHref('/settings/license') }, 'License'); listen(license, 'click', e => go('/settings/license', e));
  sidebar.append(el('div', { class: 'rf-sidebar-footer' }, collapseButton, el('div', { class: 'rf-version' }, el('span', {}, version ? `Nexus ${version}` : 'Nexus RADIUS'), banner?null:license)));
  const mobileButton = referenceButton('Open navigation', () => openDrawer(), { icon: 'menu', className: 'rf-icon-button rf-mobile-menu', 'aria-label': 'Open navigation', 'aria-controls': 'reference-navigation', 'aria-expanded': 'false' });
  const breadcrumb = el('nav', { class: 'rf-breadcrumb', 'aria-label': 'Breadcrumb' });
  const clock = el('time', { class: 'rf-clock' });
  const walletValue = el('span', { class: 'rf-wallet-value' }, wallet == null ? '—' : String(wallet));
  const walletBlock = el('div', { class: 'rf-header-wallet', title: 'Account balance' }, referenceIcon('wallet'), walletValue);
  const styleSelect = el('select', { class: 'rf-style-select', 'aria-label': 'Dashboard style' }, el('option', { value: 'reference' }, 'Reference style'), el('option', { value: 'clearline' }, 'Clearline style'));
  styleSelect.append(el('option',{value:'pulse'},'Pulse'));
  styleSelect.value = pulse?'pulse':'reference';
  listen(styleSelect, 'change', async () => {
    styleSelect.disabled=true;
    try{await onStyleChange?.(styleSelect.value);}finally{if(!destroyed)styleSelect.disabled=false;}
  });
  if (!onStyleChange) styleSelect.disabled = true;
  const themeButton = referenceButton('Dark mode', () => { currentTheme = currentTheme === 'dark' ? 'light' : 'dark'; setTheme(currentTheme); onThemeChange?.(currentTheme); }, { icon: 'moon', className: 'rf-icon-button', 'aria-label': 'Dark mode' });
  const assistant = referenceButton('Quick Assistant', () => onAccountAction?.('assistant'), { icon: 'sparkles', className: 'rf-assistant', disabled: !onAccountAction });
  const identity = actor.display_name || actor.name || actor.username || 'Account';
  const avatar = el('span', { class: 'rf-avatar', 'aria-hidden': 'true' }, String(identity).slice(0, 1).toUpperCase());
  const accountButton = el('button', { type: 'button', class: 'rf-account-button', 'aria-label': `Account menu for ${identity}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'rf-account-menu' }, avatar, referenceIcon('down'));
  const accountMenu = el('div', { class: 'rf-account-menu', id: 'rf-account-menu', role: 'menu', hidden: true }, el('div', { class: 'rf-account-identity' }, el('strong', {}, identity), el('span', {}, actor.role || 'Account')));
  const closeAccount = () => { accountMenu.hidden = true; accountButton.setAttribute('aria-expanded', 'false'); };
  const menuItems = [['Edit profile', 'user', 'profile'], ['Change password', 'lock', 'password'], ['Full screen', 'expand', 'fullscreen'], ['Log out', 'logout', 'signout']];
  for (const [label, icon, action] of menuItems) {
    if(banner&&(action==='profile'||action==='password'))continue;
    const callback = action === 'signout' ? onSignOut : onAccountAction;
    accountMenu.append(referenceButton(label, () => { closeAccount(); callback?.(action); }, { icon, className: `rf-account-item ${action === 'signout' ? 'rf-text-danger' : ''}`, role: 'menuitem', disabled: !callback }));
  }
  listen(accountButton, 'click', () => { accountMenu.hidden = !accountMenu.hidden; accountButton.setAttribute('aria-expanded', String(!accountMenu.hidden)); if (!accountMenu.hidden) focusable(accountMenu)[0]?.focus(); });
  const account = el('div', { class: 'rf-account' }, accountButton, accountMenu);
  const header = el('header', { class: 'rf-header' }, el('div', { class: 'rf-header-location' }, mobileButton, breadcrumb), el('div', { class: 'rf-header-tools' }, clock, walletBlock, banner?null:[styleSelect,assistant,themeButton], account));
  const workspace = el('div', { class: 'rf-workspace' }, banner?el('div',{class:'rv-header'},banner,header):header, sectionTabs?.bar, content);
  if(pulse){
    if(wallet==null)walletBlock.hidden=true;
    accountButton.insertBefore(el('span',{class:'pl-identity'},identity),accountButton.lastElementChild);
    header.querySelector('.rf-header-location').append(jump);
  }
  const scrim = el('button', { type: 'button', class: 'rf-drawer-scrim', hidden: true, tabindex: '-1', 'aria-label': 'Close navigation', onclick: () => closeDrawer() });
  const element = el('div', { class: 'rf-shell' }, el('a', { class: 'rf-skip-link', href: '#reference-main', onclick: e => { e.preventDefault(); main.focus(); } }, 'Skip to content'), sidebar, scrim, workspace);
  const mobile = window.matchMedia('(max-width: 900px)');
  if(pulse)element.classList.add('pl-shell');
  if(sectionTabs&&typeof ResizeObserver==='function'){
    const observer=new ResizeObserver(sectionTabs.fit);
    observer.observe(sectionTabs.bar);
    handlers.push(()=>observer.disconnect());
  }
  function openDrawer() { if (!mobile.matches) return; drawerOpen = true; previousFocus = document.activeElement; sidebar.inert = false; element.classList.add('rf-drawer-open'); sidebar.setAttribute('role', 'dialog'); sidebar.setAttribute('aria-modal', 'true'); sidebar.setAttribute('aria-label', 'Navigation'); workspace.inert = true; scrim.hidden = false; mobileButton.setAttribute('aria-expanded', 'true'); drawerClose.focus(); }
  function closeDrawer() { if (!drawerOpen) return; drawerOpen = false; element.classList.remove('rf-drawer-open'); sidebar.removeAttribute('role'); sidebar.removeAttribute('aria-modal'); sidebar.removeAttribute('aria-label'); workspace.inert = false; sidebar.inert = mobile.matches; scrim.hidden = true; mobileButton.setAttribute('aria-expanded', 'false'); previousFocus?.focus(); }
  function setCollapsed(value) { collapsed = value; element.classList.toggle('rf-sidebar-collapsed', value); collapseButton.setAttribute('aria-label', value ? 'Expand menu' : 'Collapse menu'); collapseButton.title = value ? 'Expand menu' : 'Collapse menu'; collapseButton.querySelector('span').textContent = value ? 'Expand menu' : 'Collapse menu'; }
  function setTheme(value) { currentTheme = value === 'dark' ? 'dark' : 'light'; document.documentElement.dataset.referenceTheme = currentTheme; themeButton.replaceChildren(referenceIcon(currentTheme === 'dark' ? 'sun' : 'moon')); themeButton.setAttribute('aria-label', currentTheme === 'dark' ? 'Light mode' : 'Dark mode'); themeButton.title = currentTheme === 'dark' ? 'Light mode' : 'Dark mode'; }
  function setRoute(value) {
    currentRoute = routePath(value); const activePath = currentRoute.split('?')[0]; let active = allRoutes.find(item => item.path === activePath) || allRoutes.filter(item => activePath.startsWith(`${item.path}/`) && item.path !== '/').sort((a, b) => b.path.length - a.path.length)[0];
    const online=pulse&&activePath==='/users'&&['1','online'].includes(new URLSearchParams(currentRoute.split('?')[1]).get('status'));
    if(online)active=allRoutes.find(item=>item.path==='/users?status=online');
    if(pulse){
      if(activePath==='/services/table'&&administrator)active={label:'Table editor',parent:'Services',path:activePath};
      if(activePath.startsWith('/resellers/edit/'))active=allRoutes.find(item=>item.path==='/resellers/list');
      if(activePath.startsWith('/money/transfers/'))active=allRoutes.find(item=>item.path==='/money/pending');
    }
    const sidebarPath=sectionTabs?sectionTabs.setActive(active?.path):active?.path;
    for (const [path, link] of links) {
      const selected=path===sidebarPath;
      link.classList.toggle('is-active',selected);
      if(selected)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');
      if(selected&&pulse)window.requestAnimationFrame?.(()=>{
        if(link.isConnected&&!mobile.matches&&link.offsetTop+link.offsetHeight>nav.clientHeight)
          nav.scrollTop=link.offsetTop-nav.clientHeight/2;
      });
    }
    for (const group of groups) { const selected = group.children.some(child => child.path === active?.path); group.trigger.classList.toggle('is-active-group', selected); group.list.hidden = !(selected || group.manuallyOpen); group.trigger.setAttribute('aria-expanded', String(!group.list.hidden)); }
    breadcrumb.replaceChildren(el('a', { href: '#ref/overview', onclick: e => go('/', e) }, 'Dashboard'));
    if (active && active.path !== '/') breadcrumb.append(referenceIcon('chevron'), ...(active.parent ? [el('span', { class: 'rf-breadcrumb-parent' }, active.parent), referenceIcon('chevron')] : []), el('span', { 'aria-current': 'page' }, active.label));
    closeAccount();
  }
  let jumpDialog;
  function openJump() {
    if (jumpDialog?.open) return;
    closeDrawer();
    const search = el('input', { type: 'search', class: 'rf-input', placeholder: 'Search pages...', 'aria-label': 'Search pages', autocomplete: 'off' });
    const results = el('div', { class: 'rf-jump-results' });
    const update = () => { const query = search.value.trim().toLocaleLowerCase(); const matches = allRoutes.filter(item => `${item.label} ${item.parent || ''} ${item.section}`.toLocaleLowerCase().includes(query)); results.replaceChildren(...matches.map(item => el('a', { class: 'rf-jump-result', href: routeHref(item.path), onclick: e => { jumpDialog.close(); go(item.path, e); } }, el('span', {}, item.label), el('small', {}, item.parent || item.section || 'Dashboard')))); if (!matches.length) results.append(el('p', { class: 'rf-empty' }, 'No matching pages.')); };
    search.addEventListener('input', update); update();
    jumpDialog = referenceDialog('Jump to', el('div', { class: 'rf-jump-body' }, search, results), { className: 'rf-jump-dialog', onClose: () => { jumpDialog?.remove(); jumpDialog = null; } });
    element.append(jumpDialog); jumpDialog.showModal(); search.focus();
  }
  listen(document, 'pointerdown', e => { if (!account.contains(e.target)) closeAccount(); });
  listen(document, 'keydown', e => {
    if (destroyed) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openJump(); }
    if (e.key === 'Escape') { if (drawerOpen) { e.preventDefault(); closeDrawer(); } if (!accountMenu.hidden) { closeAccount(); accountButton.focus(); } }
    if (drawerOpen && e.key === 'Tab') { const nodes = focusable(sidebar), first = nodes[0], last = nodes.at(-1); if (!first) return; if (!sidebar.contains(document.activeElement)) { e.preventDefault(); first.focus(); } else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); } }
    if (!accountMenu.hidden && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) { e.preventDefault(); const nodes = focusable(accountMenu), index = nodes.indexOf(document.activeElement); nodes[e.key === 'Home' ? 0 : e.key === 'End' ? nodes.length - 1 : (index + (e.key === 'ArrowUp' ? -1 : 1) + nodes.length) % nodes.length]?.focus(); }
  });
  const changeViewport = () => { closeDrawer(); sidebar.inert = mobile.matches && !drawerOpen; };
  listen(mobile, 'change', changeViewport);
  const tick = () => { const now = new Date(); clock.dateTime = now.toISOString(); clock.textContent = now.toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); }; tick(); const timer = setInterval(tick, 30000);
  setRoute(currentRoute); setTheme(currentTheme); changeViewport();
  return { element, main, setRoute, setTheme, setWallet(value) { walletValue.textContent = value == null ? '—' : String(value); }, destroy() { destroyed = true; clearInterval(timer); handlers.forEach(fn => fn()); closeDrawer(); jumpDialog?.close(); jumpDialog?.remove(); element.remove(); } };
}

export function referenceTabs(items, onChange, options = {}) {
  const id = `rf-tabs-${++sequence}`, tabs = el('div', { class: `rf-tabs ${options.className || ''}`, role: 'tablist', 'aria-label': options.label || 'Sections' });
  const entries = items.map((item, index) => typeof item === 'string' ? { label: item, value: item } : { ...item, value: item.value ?? item.id ?? index });
  let selected = options.value ?? entries[0]?.value;
  function select(value, notify = true) { const item = entries.find(entry => String(entry.value) === String(value)); if (!item || item.disabled) return; selected = item.value; [...tabs.children].forEach((button, index) => { const active = entries[index].value === selected; button.setAttribute('aria-selected', String(active)); button.tabIndex = active ? 0 : -1; }); if (notify) onChange?.(selected, item); }
  entries.forEach((item, index) => { const button = el('button', { type: 'button', role: 'tab', id: `${id}-${index}`, class: 'rf-tab', disabled: item.disabled, ...(item.panelId ? { 'aria-controls': item.panelId } : {}), onclick: () => select(item.value) }, item.icon ? referenceIcon(item.icon) : null, item.label, item.count != null ? el('span', { class: 'rf-tab-count' }, item.count) : null); button.addEventListener('keydown', e => { if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return; e.preventDefault(); const enabled = [...tabs.children].filter(n => !n.disabled), current = enabled.indexOf(button), next = e.key === 'Home' ? enabled[0] : e.key === 'End' ? enabled.at(-1) : enabled[(current + (e.key === 'ArrowLeft' ? -1 : 1) + enabled.length) % enabled.length]; next?.focus(); next?.click(); }); tabs.append(button); });
  select(selected, false); tabs.select = select; tabs.getValue = () => selected; return tabs;
}

// A saved password is represented only by its status. Never send a mask or
// include a browser-filled replacement until the operator opens the field.
function profilePassword(input, form, configured) {
  const locked = Boolean(input.disabled || input.readOnly);
  const field = passwordField(input, form);
  const status = el('span', {class:'profile-password-status'},
    configured ? el('span', {'aria-hidden':'true'}, '••••••••') : null,
    configured ? 'Password set' : 'Not set');
  const change = el('button', {type:'button', class:'profile-password-change',
    disabled:locked, 'aria-controls':input.id});
  const wrapper = el('div', {class:'profile-password'}, status, field, change);
  const close = () => {
    input.value = '';
    input.disabled = true;
    field.hidden = true;
    status.hidden = false;
    change.textContent = configured ? 'Change password' : 'Set password';
    change.setAttribute('aria-expanded','false');
  };
  change.addEventListener('click', () => {
    if (locked || form.getAttribute('aria-busy') === 'true') return;
    if (field.hidden) {
      input.value = '';
      field.hidden = false;
      status.hidden = true;
      change.textContent = 'Cancel';
      change.setAttribute('aria-expanded','true');
      input.disabled = false;
      input.focus();
    } else {
      field.hidePassword();
      close();
      change.focus();
      input.dispatchEvent(new Event('input', {bubbles:true}));
    }
  });
  form.addEventListener('reset',close);
  close();
  return wrapper;
}

export function referenceForm(fields = [], options = {}) {
  const form = el('form', { class: `rf-form ${options.className || ''}`, ...(options.id ? { id: options.id } : {}) });
  const controls = new Map();
  fields.forEach(field => {
    if (field.type === 'section') { form.append(el('h3', { class: 'rf-form-section' }, field.label)); return; }
    const id = field.id || `rf-field-${++sequence}`, type = field.type || 'text', helpId = field.help ? `${id}-help` : null;
    const props = { id, name: field.name, class: 'rf-input', required: field.required, disabled: field.disabled, readonly: field.readOnly, placeholder: field.placeholder, min: field.min, max: field.max, step: field.step, autocomplete: field.autocomplete, ...(helpId ? { 'aria-describedby': helpId } : {}), ...(field.props || {}) };
    let input;
    if (type === 'select' || type === 'multiselect') { input = el('select', { ...props, ...(type === 'multiselect' ? { multiple: true, size: field.size || Math.min(6, Math.max(3, field.options?.length || 3)) } : {}) }, ...(field.options || []).map(item => { const option = typeof item === 'object' ? item : { value: item, label: item }; return el('option', { value: option.value, disabled: option.disabled }, option.label); })); if (type === 'multiselect') { const selectedValues = new Set((Array.isArray(field.value) ? field.value : []).map(String)); [...input.options].forEach(option => option.selected = selectedValues.has(option.value)); } else input.value = field.value ?? input.options[0]?.value ?? ''; }
    else if (type === 'textarea') input = el('textarea', { ...props, rows: field.rows || 3, value: field.value ?? '' });
    else input = el('input', { ...props, type, ...(type === 'checkbox' || type === 'radio' ? { checked: !!field.value } : { value: field.value ?? '' }) });
    if (field.onChange) input.addEventListener('change', () => field.onChange(type === 'checkbox' ? input.checked : type === 'multiselect' ? [...input.selectedOptions].map(option => option.value) : input.value, input));
    controls.set(field.name, input);
    const label = el('label', { for: id }, field.label || field.name, field.required ? el('span', { class: 'rf-required', 'aria-hidden': 'true' }, ' *') : null);
    const control = type === 'password' && field.revealPassword
      ? typeof field.savedPassword === 'boolean' ? profilePassword(input,form,field.savedPassword) : passwordField(input,form)
      : input;
    const fieldNode = el('div', { class: `rf-field ${type === 'checkbox' ? 'rf-field--checkbox' : ''} ${field.wide ? 'rf-field--wide' : ''}` }, ...(type === 'checkbox' ? [el('div', { class: 'rf-checkbox-label' }, input, label)] : [label, control]), field.help ? el('small', { id: helpId, class: 'rf-field-help' }, field.help) : null);
    form.append(fieldNode);
  });
  if (options.actions) form.append(el('div', { class: 'rf-form-actions' }, options.actions));
  form.addEventListener('submit', e => { e.preventDefault(); if (!form.reportValidity()) return; const values = Object.fromEntries([...controls].map(([name, control]) => [name, control.type === 'checkbox' ? control.checked : control.multiple ? [...control.selectedOptions].map(option => option.value) : control.type === 'number' ? control.value === '' ? null : Number(control.value) : control.value])); options.onSubmit?.(values, form); });
  form.controls = controls; form.setValues = values => { for (const [name, value] of Object.entries(values)) { const control = controls.get(name); if (control) { if (control.type === 'checkbox') control.checked = !!value; else if (control.multiple) { const selectedValues = new Set((Array.isArray(value) ? value : []).map(String)); [...control.options].forEach(option => option.selected = selectedValues.has(option.value)); } else control.value = value ?? ''; } } }; return form;
}

export function referenceDialog(title, content, options = {}) {
  const headingId = `rf-dialog-${++sequence}`, dialog = el('dialog', { class: `rf-dialog ${options.className || ''}`, 'aria-labelledby': headingId });
  const close = referenceButton('Close', () => dialog.close(), { icon: 'close', className: 'rf-icon-button', 'aria-label': 'Close dialog' });
  dialog.append(el('div', { class: 'rf-dialog-heading' }, el('h2', { id: headingId }, title), close), el('div', { class: 'rf-dialog-content' }, content));
  if(options.actions)dialog.append(el('div', { class: 'rf-dialog-actions' }, options.actions));
  dialog.addEventListener('close', () => options.onClose?.(dialog.returnValue));
  dialog.addEventListener('click', e => { if (e.target === dialog) { const rect = dialog.getBoundingClientRect(); if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) dialog.close(); } });
  return dialog;
}

export function referenceTable({ columns = [], rows = [], search = false, pagination = true, pageSize = 15, pageSizes = [5, 10, 15, 30, 50, 100, 500], emptyText = 'No records found.', rowKey = row => row.id, liveRows = false, selectable = false, selectOnRowClick = false, selectMatching = false, onSelectionChange, onRowClick, className = '', caption } = {}) {
  let source = [...rows], query = '', filters = {}, sortKey = null, ascending = true, page = 1; const selected = new Set();
  const rowSelection = selectable && selectOnRowClick;
  const wrapper = el('div', { class: `rf-table-component ${className}` }), table = el('table', { class: 'rf-table' }), tbody = el('tbody'), thead = el('thead');
  const state = el('div', { class: 'rf-table-status', 'aria-live': 'polite' }), pager = el('div', { class: 'rf-pagination' });
  if (caption) table.append(el('caption', { class: 'rf-visually-hidden' }, caption));
  const value = (row, column) => column.value ? column.value(row) : row[column.key];
  const filterValue = (row, column) => String(column.searchValue ? column.searchValue(row) : value(row, column) ?? '').toLocaleLowerCase();
  const headerRow = el('tr'), filterRow = el('tr', { class: 'rf-table-filters' }); let selectAll;
  if (selectable) {
    selectAll = el('input', { type: 'checkbox', 'aria-label': 'Select all records on this page', onchange: () => {
      const keys = rowSelection ? mounted.keys() : visibleRows().map(rowKey);
      for (const key of keys) selectAll.checked ? selected.add(key) : selected.delete(key);
      selectionChanged();
    } });
    headerRow.append(el('th', { scope: 'col', class: 'rf-check-column' }, selectAll)); filterRow.append(el('th', {}));
  }
  const sortHeaders = new Map();
  columns.forEach(column => {
    const th = el('th', { scope: 'col', ...(column.width ? { style: { width: column.width } } : {}), ...(column.sortable === false ? {} : { 'aria-sort': 'none' }) });
    if (column.sortable === false) th.append(column.label || ''); else { const button = el('button', { type: 'button', class: 'rf-sort-button', onclick: () => { ascending = sortKey === column.key ? !ascending : true; sortKey = column.key; page = 1; render(); } }, column.label, referenceIcon('down')); th.append(button); sortHeaders.set(column.key, th); }
    headerRow.append(th);
    filterRow.append(el('th', {}, column.filter === false ? null : el('input', { class: 'rf-input rf-column-search', type: 'search', 'aria-label': `Filter ${column.label}`, placeholder: column.filterPlaceholder || '...', oninput: e => { filters[column.key] = e.target.value.toLocaleLowerCase(); page = 1; render(); } })));
  });
  thead.append(headerRow); if (columns.some(column => column.filter === true)) thead.append(filterRow);
  table.append(thead, tbody);
  const matchingLimit = 10000;
  let matches, matchingButton, matchingNote;
  if (rowSelection && selectMatching) {
    matchingButton = referenceButton('', () => {
      if (!matches?.length || matches.length > matchingLimit) return;
      // Replace any hidden selection with a snapshot. Later live arrivals
      // can change the displayed match count but must never select themselves.
      wrapper.setSelected(matches.map(rowKey));
    }, { variant: 'quiet', title: 'Replace the current selection with matching users across all pages' });
    matchingNote = el('span', { class: 'rf-table-status', role: 'status' });
  }
  if (search || matchingButton) {
    const field = search ? el('div', { class: 'rf-search-field' }, referenceIcon('search'),
      el('input', { type: 'search', class: 'rf-input', placeholder: typeof search === 'string' ? search : 'Search records', 'aria-label': typeof search === 'string' ? search : 'Search records', oninput: e => { query = e.target.value.trim().toLocaleLowerCase(); page = 1; render(); } })) : null;
    wrapper.append(el('div', { class: 'rf-table-toolbar', style: matchingButton ? { flexWrap: 'wrap' } : null }, field, matchingNote, matchingButton));
  }
  wrapper.append(el('div', { class: 'rf-table-scroll', tabindex: '0', role: 'region', 'aria-label': caption || 'Records' }, table), el('div', { class: 'rf-table-footer' }, state, pager));
  function filteredRows() { const output = source.filter(row => (!query || columns.some(column => filterValue(row, column).includes(query))) && columns.every(column => !filters[column.key] || filterValue(row, column).includes(filters[column.key]))); if (sortKey) { const column = columns.find(c => c.key === sortKey); output.sort((a, b) => { const av = value(a, column), bv = value(b, column); return (column.compare ? column.compare(a, b) : typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av ?? '').localeCompare(String(bv ?? ''), undefined, { numeric: true })) * (ascending ? 1 : -1); }); } return output; }
  function visibleRows() { const filtered = filteredRows(); return pagination ? filtered.slice((page - 1) * pageSize, page * pageSize) : filtered; }
  // Keep the current page's live controls and keyboard focus through selection changes.
  let mounted = new Map();
  function syncHeader(count,total) {
    selectAll.checked = total > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
    selectAll.disabled = !total;
  }
  function selectionChanged() {
    if (rowSelection) {
      let count = 0;
      for (const [key,{tr,checkbox}] of mounted) {
        const checked = selected.has(key);
        if (checked) count++;
        if (checkbox.checked !== checked) checkbox.checked = checked;
        if (tr.classList.contains('is-selected') !== checked) {
          tr.classList.toggle('is-selected',checked);
          tr.setAttribute('aria-selected',String(checked));
        }
      }
      syncHeader(count,mounted.size);
    }
    onSelectionChange?.([...selected]);
    if (!rowSelection) render();
  }
  function selectRow(key,checked) {
    if (checked) selected.add(key); else selected.delete(key);
    selectionChanged();
  }
  function enableRowSelection(tr,key) {
    tr.tabIndex = 0;
    tr.classList.toggle('rf-clickable-row',true);
    tr.setAttribute('aria-selected',String(selected.has(key)));
    tr.addEventListener('click',event=>{
      if (event.defaultPrevented || event.target.closest?.('button,a,input,select,textarea,label,summary,[contenteditable],[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="menuitem"],[data-no-row-select],.ae-cell,.rf-row-actions')) return;
      tr.focus({preventScroll:true});
      selectRow(key,!selected.has(key));
    });
    tr.addEventListener('keydown',event=>{
      if (event.defaultPrevented || event.target!==tr || (event.key!=='Enter' && event.key!==' ')) return;
      event.preventDefault();
      if (!event.repeat) selectRow(key,!selected.has(key));
    });
  }
  const emptyRow = el('tr', {}, el('td', { colspan: columns.length + Number(selectable), class: 'rf-empty' },el('span',{class:'rf-empty-text'},emptyText)));
  function render(patch = false) {
    const filtered = filteredRows(), pages = Math.max(1, Math.ceil(filtered.length / pageSize)); page = Math.max(1, Math.min(page, pages));
    if (matchingButton) {
      if (matches?.length !== filtered.length) {
        const overLimit = filtered.length > matchingLimit;
        matchingButton.textContent = `Select all matching (${filtered.length.toLocaleString()})`;
        matchingButton.disabled = !filtered.length || overLimit;
        matchingNote.hidden = !overLimit;
        matchingNote.textContent = overLimit ? `Narrow the filters to ${matchingLimit.toLocaleString()} users or fewer.` : '';
      }
      matches = filtered;
    }
    const visible = pagination ? filtered.slice((page-1)*pageSize,page*pageSize) : filtered;
    const next = new Map(), desired = [];
    if (!patch) tbody.replaceChildren();
    for (const row of visible) {
      const key = rowKey(row), previous = patch && mounted.get(key);
      const values = liveRows && columns.map(column => column.liveRate ? null : column.liveKey ? column.liveKey(row) : value(row,column));
      if (previous) {
        columns.forEach((column,index) => {
          if (Object.is(previous.values[index],values[index])) return;
          const td = previous.tr.children[index+Number(selectable)];
          td.replaceChildren(column.render ? column.render(row,value(row,column)) : String(values[index] ?? '—'));
        });
        const label = row.username || row.name || key;
        if (rowSelection && previous.label !== label) previous.checkbox.setAttribute('aria-label','Select '+String(label));
        next.set(key,{tr:previous.tr,checkbox:previous.checkbox,values,label});desired.push(previous.tr);continue;
      }
      const tr = el('tr', { class: selected.has(key) ? 'is-selected' : '' });
      let checkbox;
      if (selectable) {
        checkbox = el('input', { type: 'checkbox', checked:selected.has(key), 'aria-label':'Select '+String(row.username || row.name || key), onchange:e=>selectRow(key,e.target.checked) });
        tr.append(el('td', {class:'rf-check-column'},checkbox));
      }
      columns.forEach(column => tr.append(el('td', { class: column.className || '', ...(column.align ? { style: { textAlign: column.align } } : {}) }, column.render ? column.render(row, value(row, column)) : value(row, column) ?? '—')));
      if (rowSelection) enableRowSelection(tr,key);
      else if (onRowClick) { tr.tabIndex = 0; tr.classList.add('rf-clickable-row'); const act = e => { if (e.target.closest('button,a,input,select,textarea,label')) return; onRowClick(row); }; tr.addEventListener('click', act); tr.addEventListener('keydown', e => { if (e.target === tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onRowClick(row); } }); }
      if (liveRows || rowSelection) next.set(key,{tr,checkbox,values,label:row.username || row.name || key});
      desired.push(tr);
    }
    if (!visible.length) desired.push(emptyRow);
    if (patch) {
      const keep = new Set(desired), focused = document.activeElement;
      for (const tr of [...tbody.children]) if (!keep.has(tr)) tr.remove();
      let before=tbody.firstElementChild;
      for(const tr of desired){
        if(tr===before){before=tr.nextElementSibling;continue;}
        if(tr.parentNode===tbody && typeof tbody.moveBefore==='function')tbody.moveBefore(tr,before);
        else tbody.insertBefore(tr,before);
      }
      if(focused?.isConnected && document.activeElement!==focused && tbody.contains(focused))focused.focus({preventScroll:true});
    } else for(const tr of desired)tbody.append(tr);
    mounted=next;
    if(!patch)for (const [key, th] of sortHeaders) th.setAttribute('aria-sort', key !== sortKey ? 'none' : ascending ? 'ascending' : 'descending');
    if (selectAll) syncHeader(visible.filter(row=>selected.has(rowKey(row))).length,visible.length);
    const range=filtered.length ? `${pagination ? (page - 1) * pageSize + 1 : 1}–${pagination ? Math.min(page * pageSize, filtered.length) : filtered.length} of ${filtered.length.toLocaleString()}` : '0 records';
    if(state.textContent!==range)state.textContent=range;
    if(patch){
      if(pagination){
        const [,prev,number,nextPage]=pager.children, text=page+' / '+pages;
        if(number.textContent!==text)number.textContent=text;
        if(prev.disabled!==(page===1))prev.disabled=page===1;
        if(nextPage.disabled!==(page===pages))nextPage.disabled=page===pages;
      }
      return;
    }
    pager.replaceChildren(); if (pagination) { const size = el('select', { 'aria-label': 'Rows per page', class: 'rf-page-size', onchange: e => { pageSize = Number(e.target.value); page = 1; render(); } }, ...[...new Set([...pageSizes, pageSize])].sort((a,b)=>a-b).map(n => el('option', { value: n }, n))); size.value = String(pageSize); pager.append(el('label', {}, 'Rows per page:', size), referenceButton('Previous', () => { page--; render(); }, { icon: 'chevron', className: 'rf-page-previous', 'aria-label': 'Previous page', disabled: page === 1 }), el('span', { class: 'rf-page-number' }, `${page} / ${pages}`), referenceButton('Next', () => { page++; render(); }, { icon: 'chevron', 'aria-label': 'Next page', disabled: page === pages })); }
  }
  wrapper.setRows = next => {
    source = [...next];
    const count = selected.size;
    if (count) {
      const valid = new Set(source.map(rowKey));
      for (const key of selected) if (!valid.has(key)) selected.delete(key);
    }
    render(liveRows);
    if (rowSelection && selected.size !== count) onSelectionChange?.([...selected]);
  };
  wrapper.hasLiveQuery = () => Boolean(query || columns.some(c=>c.liveRate&&(sortKey===c.key||filters[c.key])));
  wrapper.getSelected = () => [...selected];
  wrapper.setSelected = ids => {
    if (!selectable) return;
    const valid = new Set(source.map(rowKey));
    selected.clear();
    for (const key of ids) if (valid.has(key)) selected.add(key);
    selectionChanged();
  };
  wrapper.clearSelection = () => { selected.clear(); selectionChanged(); };
  render(); return wrapper;
}

const number = value => value == null || !Number.isFinite(Number(value)) ? '—' : Number(value).toLocaleString();
const money = (cents, currency = 'USD') => { if (cents == null || !Number.isFinite(Number(cents))) return '—'; try { return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(Number(cents) / 100); } catch { return `${currency} ${(Number(cents) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; } };
const financial = (values, total, currency) => { const amounts = Array.isArray(values) ? values.filter(item => /^[A-Z]{3}$/.test(String(item.currency)) && Number.isFinite(Number(item.amount_cents))) : []; return amounts.length ? amounts.map(item => money(item.amount_cents, item.currency)).join(' · ') : /^[A-Z]{3}$/.test(String(currency)) ? money(total, currency) : '—'; };
function dashboardLink(label, path, navigate, className = '') { return el('a', { class: className, href: routeHref(path), onclick: e => { if (!e.ctrlKey && !e.metaKey && !e.shiftKey && navigate) { e.preventDefault(); navigate(path); } } }, label); }
function growthChart(rows) {
  if (!rows?.length) return el('div', { class: 'rf-chart-empty' }, referenceIcon('chart'), el('p', {}, 'No growth data yet.'));
  const draw=width=>{
  const height = 212, left = 38, right = 14, top = 12, bottom = 32;
  const maximum = Math.max(1, ...rows.flatMap(row => [Number(row.new) || 0, Number(row.expired) || 0]));
  const upper = Math.max(4, Math.ceil(maximum / 4) * 4), plotWidth = width - left - right, plotHeight = height - top - bottom;
  const chart = svg('svg', { class: 'rf-growth-chart '+(width===320?'rf-chart-narrow':'rf-chart-wide'), viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `New and expired users over ${rows.length} months` });
  for (let i = 0; i <= 4; i++) { const y = top + plotHeight * i / 4; chart.append(svg('line', { x1: left, x2: width - right, y1: y, y2: y, class: 'rf-chart-grid' }), svg('text', { x: left - 10, y: y + 4, 'text-anchor': 'end', class: 'rf-chart-axis' }, String(upper * (4 - i) / 4))); }
  const x = index => left + (rows.length === 1 ? plotWidth / 2 : index * plotWidth / (rows.length - 1));
  ['new', 'expired'].forEach(key => { const d = rows.map((row, index) => `${index ? 'L' : 'M'}${x(index)},${top + plotHeight - (Number(row[key]) || 0) / upper * plotHeight}`).join(' '); chart.append(svg('path', { d, fill: 'none', class: `rf-chart-line rf-chart-line--${key}` })); rows.forEach((row, index) => chart.append(svg('circle', { cx: x(index), cy: top + plotHeight - (Number(row[key]) || 0) / upper * plotHeight, r: 3, class: `rf-chart-point rf-chart-point--${key}` }, svg('title', {}, `${row.month}: ${number(row[key])} ${key}`)))); });
  rows.forEach((row, index) => {const label=width===320&&/^\d{4}-\d{2}$/.test(row.month)?new Date(row.month+'-15T12:00:00Z').toLocaleString(undefined,{month:'short',timeZone:'UTC'}):row.month;chart.append(svg('text', { x: x(index), y: height - 8, 'text-anchor':index===0?'start':index===rows.length-1?'end':'middle', class: 'rf-chart-axis' }, label,svg('title',{},row.month)));});
  return chart;
  };
  return el('div',{class:'rf-responsive-chart'},draw(700),draw(320));
}
export function renderReferenceDashboard(main, data = {}, { navigate, refresh } = {}) {
  const metrics = data.metrics || {}, currency = data.currency || metrics.currency || 'USD';
  const paid = financial(metrics.income_by_currency, metrics.income_cents, metrics.income_currency || currency);
  const outstanding = financial(metrics.outstanding_by_currency, metrics.outstanding_cents, metrics.currency || currency);
  const updatedAt = data.updated_at || data.generated_at;
  const updated = el('span', { class: 'rf-updated', role: 'status' }, updatedAt && !Number.isNaN(Date.parse(updatedAt)) ? `Updated ${new Date(updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Current overview');
  const refreshButton = referenceButton('Refresh', async () => { refreshButton.disabled = true; refreshButton.setAttribute('aria-busy', 'true'); try { await refresh?.(); } finally { refreshButton.disabled = !refresh; refreshButton.removeAttribute('aria-busy'); } }, { icon: 'refresh', variant: 'primary', disabled: !refresh });
  const heading = referenceHeading('DASHBOARD', [updated, refreshButton]);
  const cards = [
    ['Online', number(metrics.online), 'Offline', number(metrics.offline), '/users?status=1&usersFilter=all', 'activity', 'green'],
    ['Active', number(metrics.active), 'Inactive', number(metrics.inactive), '/users?status=3&usersFilter=all', 'users', 'purple'],
    ['Stopped', number(metrics.stopped), 'Expiring soon', number(metrics.expiring_soon), '/users?status=5&usersFilter=all', 'lock', 'orange'],
    ['Unpaid invoices', number(metrics.unpaid_invoices), 'Income', paid, '/billing?filter=pending', 'receipt', 'pink'],
    ['New this month', number(metrics.new_this_month), 'Total', number(metrics.subscribers), '/users', 'user', 'blue'],
    ['Resellers', number(metrics.resellers), 'Balance', outstanding, '/resellers/list', 'briefcase', 'purple']
  ];
  const metricGrid = el('div', { class: 'rf-metric-grid' }, ...cards.map(([label, value, secondary, detail, path, icon, tone]) => {
    const link = dashboardLink('', path, navigate, `rf-metric rf-tone-${tone}`); if(label==='Unpaid invoices'&&metrics.billing_by_currency?.length)link.title=metrics.billing_by_currency.map(x=>'Gross '+money(x.gross_cents,x.currency)+' · Manual '+money(x.manual_cents,x.currency)+' · Wallet '+money(x.wallet_cents,x.currency)+' · Refunded '+money(x.refund_cents,x.currency)+' · Net '+money(x.net_cents,x.currency)).join('\n');link.append(el('div', { class: 'rf-metric-top' }, el('span', { class: 'rf-metric-icon' }, referenceIcon(icon)), el('span', { class: 'rf-metric-label' }, label), el('strong', {}, value)), el('div', { class: 'rf-metric-bottom' }, el('span', {}, secondary), el('span', {}, detail))); return link;
  }));
  const range=data.growth?.length?`${data.growth[0].month}–${data.growth.at(-1).month}`:'';
  const growth = referencePanel({ title: 'Growth', className: 'rf-growth-panel' }, el('div', { class: 'rf-chart-legend' }, el('span', { class: 'rf-legend-new' }, 'New users'), el('span', { class: 'rf-legend-expired' }, 'Expired users')), growthChart(data.growth),el('p',{class:'rf-chart-caption',title:data.growth_basis},`Current creation and expiry dates${range?' · '+range:''}`));
  const attentionItems = [['Expiring soon', metrics.expiring_soon, '/users?status=6'], ['Unpaid invoices', metrics.unpaid_invoices, '/billing?filter=pending'], ['Stopped users', metrics.stopped, '/users?status=5']];
  const attention = referencePanel({ title: 'Needs attention', className: 'rf-attention-panel' }, el('div', { class: 'rf-attention-list' }, ...attentionItems.map(([label, count, path]) => { const link = dashboardLink('', path, navigate, 'rf-attention-item'); link.append(el('span', {}, label), el('strong', {}, number(count)), referenceIcon('chevron')); return link; })));
  const services = referencePanel('Top 5 services', data.top_services?.length ? el('div', { class: 'rf-service-ranking' }, ...data.top_services.slice(0, 5).map((service, index) => { const link = dashboardLink('', service.id != null ? `/services/edit/${encodeURIComponent(service.id)}` : '/services', navigate, 'rf-ranked-service'); link.append(el('span', { class: 'rf-rank' }, index + 1), el('span', {}, service.name), el('strong', {}, number(service.users))); return link; })) : el('p', { class: 'rf-empty' }, 'No services with assigned users yet.'));
  const fup = data.fup || {};
  const fupPanel = referencePanel('FUP', el('div', { class: 'rf-fup-summary' }, el('div', {}, el('strong', {}, number(fup.users ?? metrics.fup)), el('span', {}, 'Users in FUP')), el('div', {}, el('strong', {}, number(fup.active)), el('span', {}, 'Active users'))), fup.by_service?.length ? el('div', { class: 'rf-fup-services' }, ...fup.by_service.slice(0, 5).map(service => el('div', {}, el('span', {}, service.name), el('strong', {}, number(service.users))))) : el('p', { class: 'rf-empty rf-empty--compact' }, 'No FUP service breakdown yet.'));
  const server = data.server || {};
  const uptime = formatUptime(server.uptime_seconds,'Unavailable');
  const serverPanel = referencePanel('Server', el('div', { class: 'rf-server-uptime' }, referenceIcon('clock'), el('span', {}, 'Uptime'), el('strong', {}, uptime)), el('div', { class: 'rf-resource-list' }, ...[['CPU', 'cpu', server.cpu_percent], ['Memory', 'memory', server.memory_percent], ['Disk', 'disk', server.disk_percent]].map(([label, icon, value]) => { const available = value != null && Number.isFinite(Number(value)), percent = available ? Math.max(0, Math.min(100, Number(value))) : 0; return el('div', { class: 'rf-resource' }, el('div', { class: 'rf-resource-label' }, referenceIcon(icon), el('span', {}, label), el('strong', {}, available ? `${Number(percent.toFixed(1))}%` : 'Unavailable')), el('div', { class: 'rf-resource-track', ...(available ? { role: 'progressbar', 'aria-label': label, 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 } : { 'aria-hidden': 'true' }) }, el('span', { style: { width: `${percent}%` } }))); })));
  main.replaceChildren(heading, metricGrid, el('div', { class: 'rf-dashboard-middle' }, growth, attention), el('div', { class: 'rf-dashboard-bottom' }, services, fupPanel, serverPanel));
}
