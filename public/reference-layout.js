import {beirutTime,beirutStamp} from './beirut-date.js';
/* Pulse workspace and shared controls. Keep existing #ref links usable. */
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
    GROUP('Users', 'users', [['List Users', '/users'], ['Add User', '/users/add'], ['Add and edit bulk users', '/users/bulk'], ['Users Locations', '/users/locations'], ['Archived Users', '/users/archived'], ['Cancel Line Requests', '/users/cancel-line'], ['FUP Log', '/users/fup-log'], ['Counter FUP Log', '/users/counter-fup-log'], ['Counter Statistics', '/users/counter-statistics']]),
    GROUP('Addons', 'package', [['List Addons', '/addons'], ['Addon Users', '/addons/users']]), NAV('Customers', '/customers', 'contact')
  ] },
  { label: 'SALES & MONEY', items: [
    GROUP('Resellers', 'briefcase', [['Add Reseller', '/resellers/add'], ['List Resellers', '/resellers/list'], ['List Admin Resellers', '/resellers/admin-list']]),
    GROUP('Money', 'wallet', [['Transfer Money', '/money/transfer'], ['Withdraw Money', '/money/withdraw'], ['Pending Transfers', '/money/pending'], ['Customer Invoices', '/retail-invoices']])
  ] },
  { label: 'NETWORK', items: [
    GROUP('Services', 'layers', [['Add Service', '/services/add'], ['List Services', '/services'], ['Service Reseller', '/services/reseller'], ['Static IP', '/services/static-ip'], ['Static Price', '/services/static-price'], ['Service Distribution', '/services/distribution'], ['List Counters', '/services/counters'], ['List Adjust Bandwidth', '/services/adjust-bandwidth/list'], ['Traffic Queues', '/services/traffic-queues']]),
    NAV('Graph','/graph','activity'), NAV('Nases', '/nases', 'network'), {...NAV('PPPoE Clients', '/pppoe-clients', 'users'),adminOnly:true}, {...NAV('RADIUS Logs', '/radius-logs', 'activity'),adminOnly:true}, GROUP('CPE Management', 'router', [['CPE Devices', '/cpe/list'], ['Firmware', '/cpe/firmware']]), NAV('LB Detection', '/load-balance/list-reports', 'activity')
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
  pin:'M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 0 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  addUser:'M12 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1M18 7v8m-4-4h8',
  archive:'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  cancelLine:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM8 12h8',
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
  logout: 'M9 3H3v18h6M14 8l5 4-5 4M7 12h12', user: 'M20 21v-2a8 8 0 0 0-16 0v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0', lock: 'M5 10h14v11H5zM8 10V6a4 4 0 0 1 8 0v4M12 14v3',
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
  for (const child of children.flat(Infinity)) if (child !== undefined && child !== null && child !== false) {
    if(child instanceof Node){node.append(child);continue;}
    const text=String(child);
    if(text.includes('\u00a0')&&/\d\d\/\d\d\/\d{4}\u00a0\d\d:\d\d/.test(text)&&!['option','textarea','script','style'].includes(tag)){
      for(const part of text.split(/(\d\d\/\d\d\/\d{4}\u00a0\d\d:\d\d)/)){
        if(!part)continue;
        if(/^\d\d\/\d\d\/\d{4}\u00a0\d\d:\d\d$/.test(part)){
          const stamp=document.createElement('span');
          stamp.className='rf-beirut-stamp';stamp.textContent=part;
          stamp.title=part.replace('\u00a0',' ')+' · Asia/Beirut';
          node.append(stamp);
        }else node.append(document.createTextNode(part));
      }
    }else node.append(document.createTextNode(text));
  }
  return node;
}
const el = referenceElement;
function svg(tag, props, ...children) { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(props)) n.setAttribute(k, String(v)); children.flat().filter(x => x != null).forEach(x => n.append(x instanceof Node ? x : document.createTextNode(String(x)))); return n; }
export function referenceIcon(name, className = '') { return svg('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'data-symbol':name, class: `rf-icon ${className}`, 'aria-hidden': 'true', focusable: 'false' }, svg('path', { d: ICONS[name] || ICONS.info })); }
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
const flatNavigation = sections => sections.flatMap(section => section.items.flatMap(item => item.children ? item.children.map(child => ({ ...child, parent: item.label, section: section.label })) : [{ ...item, section: section.label }]));
// Reuse the route objects so menu permissions and service shortcuts stay in sync.
export function pulseNavigation(){
  const items=new Map(REFERENCE_NAVIGATION.flatMap(s=>s.items.map(item=>[item.label,item])));
  const take=(...labels)=>labels.map(label=>{const item=items.get(label);items.delete(label);return item;});
  const [users]=take('Users');
  const userPages=[...users.children];
  const sections=[
    {label:'',items:take('Dashboard')},
    {label:'NETWORK',items:[{...users,children:userPages},...take('Graph','Services'),
      {...take('Nases')[0],label:'NAS servers'},...take('PPPoE Clients','RADIUS Logs')]},
    {label:'BUSINESS',items:[NAV('Invoices','/billing','receipt'),{...NAV('Accounting','/company-expenses','wallet'),adminOnly:true},...take('Resellers','Money','Customers','Addons')]},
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
// The server supplies effective grants, excluding unsupported permissions.
const pageGrants=new Map([
  ['/', 'view_users view_dashboard_active'],['/overview','view_users view_dashboard_active'],
  ['/users','view_users'],['/users?status=online','view_users view_sessions_users'],
  ['/users/locations','view_users'],['/users/archived','view_users'],
  ['/users/fup-log','view_users view_fup_log'],['/users/counter-fup-log','view_users view_counters'],
  ['/users/counter-statistics','view_users view_counter_statistics'],['/graph','view_users view_user_graph'],
  ['/services','list_services'],['/services/distribution','view_service_distribution'],
  ['/resellers/list','view_resellers'],['/billing','view_users view_transactions'],
  ['/money/pending','view_transactions'],['/transactions/list','view_users view_transactions'],
  ['/reports/wallet-transactions','view_users view_transactions'],['/audit/list','view_users view_audit'],
  ['/report','view_users generate_reports'],['/reports/new-vs-expired','view_users generate_reports'],
  ['/reports/active-users','view_users view_dashboard_active'],['/reports/online-users-per-service','view_users view_dashboard_active'],
  ['/reports/heavy-users','view_users view_user_graph'],['/reports/fup-per-reseller','view_users view_fup'],
  ['/reports/plan-analysis','view_users view_service_distribution'],['/reports/ip-audit','view_users view_ip_audit'],
  ['/tickets/dashboard','view_all_tickets'],['/tickets/board','view_all_tickets']
]);
const featurePages=new Map([
 [
  "/permissions/groups",
  "manage_permission_groups"
 ],
 [
  "/nases",
  "view_nas_credentials"
 ],
 [
  "/readonly-users/add",
  "manage_readonly_accounts"
 ],
 [
  "/readonly-users/list",
  "manage_readonly_accounts"
 ],
 [
  "/cpe/list",
  "manage_cpe_devices"
 ],
 [
  "/cpe/firmware",
  "manage_cpe_firmware"
 ],
 [
  "/addons",
  "manage_addons"
 ],
 [
  "/notifications",
  "manage_notifications"
 ],
 [
  "/tickets/dashboard",
  "manage_tickets"
 ],
 [
  "/tickets/board",
  "manage_tickets"
 ],
 [
  "/helpdesk/queue",
  "manage_helpdesk"
 ],
 [
  "/helpdesk/dashboard",
  "manage_helpdesk"
 ],
 [
  "/helpdesk/my-tickets",
  "manage_helpdesk"
 ],
 [
  "/helpdesk/all",
  "manage_helpdesk"
 ],
 [
  "/services/counters",
  "manage_counters"
 ],
 [
  "/services/traffic-queues",
  "manage_traffic_queues"
 ],
 [
  "/services/adjust-bandwidth/list",
  "manage_bandwidth_rules"
 ],
 [
  "/services/static-ip",
  "manage_static_ips"
 ],
 [
  "/services/static-price",
  "manage_static_prices"
 ],
 [
  "/services/reseller",
  "manage_reseller_services"
 ],
 [
  "/users/cancel-line",
  "manage_line_requests"
 ],
 [
  "/money/pending",
  "manage_transfers"
 ],
 [
  "/resellers/list",
  "manage_resellers"
 ],
 [
  "/resellers/add",
  "manage_resellers"
 ],
 [
  "/resellers/admin-list",
  "manage_resellers"
 ],
 [
  "/settings/license",
  "manage_system_information"
 ],
 [
  "/settings/ssl",
  "manage_system_information"
 ]
]);
const resellerPages=new Map([
 ['/resellers/subservices','manage_subreseller_services'],
 ['/nases','manage_nas'],['/settings/backups','manage_backups'],['/updates','manage_updates'],
 ['/settings/services','manage_system_services'],['/settings/network','view_network_settings'],
 ['/settings/domains','manage_domains'],['/settings/preferences','manage_preferences'],
 ['/radius-logs','view_radius_logs'],['/pppoe-clients','view_pppoe_clients'],
 ['/services/add','manage_services'],['/services/table','manage_services'],
 ['/users/add','add_users'],['/users/add-bulk','admin_add_bulk'],['/users/update-bulk','change_bulk_users'],
 ['/users/cancel-line','line_cancel_requests'],['/money/transfer','add_money'],['/money/withdraw','withdraw_money'],
 ['/retail-invoices','view_transactions'],['/customers','manage_customers'],['/addons','edit_addons'],
 ['/addons/users','addon_user'],['/cpe/list','list_cpe'],['/cpe/firmware','firmware_cpe'],
 ['/load-balance/list-reports','manage_lb_detection'],['/notifications','reseller_notification'],
 ['/helpdesk/queue','view_all_tickets'],['/helpdesk/my-tickets','issue_tickets'],
 ['/helpdesk/all','view_all_tickets'],['/helpdesk/dashboard','view_all_tickets']
]);
const navigationGrants=actor=>actor?.read_only?actor.permissions:actor?.navigation_permissions;
export function groupAllows(actor,route){
  if(route.split('?')[0]==='/users/subresellers'&&actor?.role!=='reseller')return false;
  if(!actor?.read_only&&actor?.role!=='reseller')return true;
  const url=new URL(route,'http://nexus.local'),path=url.pathname;
  if(['/account','/account/password','/settings/two-factor-auth'].includes(path))return true;
  const permissions=navigationGrants(actor);
  if(!Array.isArray(permissions))return false;
  if(path==='/users/bulk')return !actor.read_only&&(permissions.includes('admin_add_bulk')||permissions.includes('change_bulk_users'));
  if(path==='/users/subresellers')return permissions.includes('view_users')&&permissions.includes('view_resellers');
  const alternative={'/resellers/list':'login_as_reseller_accounts','/money/pending':'manage_transfer_settlements','/users/archived':'manage_billing_history'}[path];
  if(!actor.read_only&&alternative&&permissions.includes(alternative))return true;
  if(!actor.read_only&&featurePages.has(path)&&permissions.includes(featurePages.get(path)))return true;
  if(!actor.read_only&&path.startsWith('/resellers/edit/')&&permissions.includes('manage_resellers'))return true;
  if(!actor.read_only&&permissions.includes('manage_services')&&(path==='/services'||/^\/services\/edit\/[^/]+$/.test(path)))return true;
  if(!actor.read_only&&permissions.includes('manage_live_traffic')&&path==='/settings/preferences')return true;
  if(/^\/users\/edit\/[^/]+$/.test(path))return permissions.includes('view_users');
  const target=path==='/users'&&['online','1'].includes(url.searchParams.get('status'))?'/users?status=online':path;
  const grants=pageGrants.get(target)||(!actor.read_only&&resellerPages.get(target));
  return !!grants&&grants.split(' ').every(key=>permissions.includes(key));
}
export function groupHome(actor){
  if(!actor?.read_only&&actor?.role!=='reseller')return '/';
  return [...pageGrants.keys(),...resellerPages.keys(),...featurePages.keys()].find(path=>groupAllows(actor,path))||'/settings/two-factor-auth';
}
export function groupNavigation(actor){
  const sections=pulseNavigation();
  if(!actor?.read_only&&actor?.role!=='reseller')return sections;
  return sections.map(section=>({...section,items:section.items.flatMap(item=>{
    if(!item.children)return groupAllows(actor,item.path)?[{...item,adminOnly:false}]:[];
    const children=item.children.filter(c=>groupAllows(actor,c.path)&&(actor.role!=='reseller'||c.path!=='/settings/two-factor-auth')).map(c=>({...c,adminOnly:false}));
    if(item.label==='Resellers'&&actor.role==='reseller'&&groupAllows(actor,'/resellers/subservices'))children.push(NAV('Subreseller Services','/resellers/subservices','layers'));
    if(item.label==='Users'&&groupAllows(actor,'/users/subresellers'))children.splice(children.filter(c=>['/users','/users/add','/users/bulk'].includes(c.path)).length,0,NAV('Subreseller Users','/users/subresellers','users'));
    if(item.label==='Services'&&groupAllows(actor,'/services/table'))children.push(NAV('Table editor','/services/table'));
    return children.length?[{...item,adminOnly:false,children}]:[];
  })})).filter(section=>section.items.length);
}
const detailGrants={'Live graph':'view_user_graph','Speed history':'view_user_graph',Quota:'view_fup',Counters:'view_counters',Logs:'view_logs',Invoices:'view_transactions',Wallet:'view_transactions',Refills:'view_transactions'};
export function groupDetailTab(actor,label){
  return (!actor?.read_only&&actor?.role!=='reseller')||!detailGrants[label]||navigationGrants(actor)?.includes(detailGrants[label])===true;
}
function pulseSidebarItem(item,administrator){
  if(!item.children)return item;
  const allowed=item.children.filter(child=>!child.adminOnly||administrator);
  const start=allowed.find(child=>child.path===pulseLanding[item.label])||allowed[0];
  return start?NAV(item.label,start.path,item.icon):null;
}
function pulseSectionTabs(sections,administrator,listen,go){
  const userIcons={
    '/users':'users','/users/locations':'pin',
    '/users/add':'addUser','/users/archived':'archive','/users/cancel-line':'cancelLine',
    '/users/bulk':'layers','/users/fup-log':'clock',
    '/users/counter-fup-log':'receipt','/users/counter-statistics':'chart'
  };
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
    const users=group?.start.path==='/users';
    bar.classList.toggle('pl-users-tabs',users);
    bar.hidden=!group;
    track.replaceChildren();
    selected=null;links=[];
    if(!group)return path;
    bar.setAttribute('aria-label',group.start.label+' pages');
    for(const child of group.ordered){
      const link=el('a',{href:routeHref(child.path),class:'pl-section-tab',onclick:e=>go(child.path,e)},
        users&&userIcons[child.path]?referenceIcon(userIcons[child.path]):null,child.label);
      if(child.path===path){link.setAttribute('aria-current','page');selected=link;}
      links.push(link);track.append(link);
    }
    window.requestAnimationFrame?.(fit);
    return group.start.path;
  }};
}
const defaultDashboardName='Nexus RADIUS';
const dashboardName=(name=globalThis.document?.documentElement?.dataset?.dashboardName)=>
  typeof name==='string'&&name.trim()?name.trim():defaultDashboardName;
const dashboardTitle=name=>name+' · Network operations';
function paintBrand(node,name){
  const custom=name!==defaultDashboardName;
  node.classList.toggle('is-custom',custom);
  node.title=name;
  if(custom)node.textContent=name;
  else node.replaceChildren('Nexus',el('span',{},'RADIUS'));
}
function paintVersion(node,name){
  const {version}=node.dataset;
  const product=version&&name===defaultDashboardName?'Nexus':name;
  node.replaceChildren(el('bdi',{title:name},product));
  if(version)node.append(el('span',{},' '+version));
}
const dashboardLogo=value=>typeof value==='string'&&/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(value)?value:'';
function paintMark(node,logo){
  node.classList.toggle('has-logo',!!logo);
  if(!logo){
    node.replaceChildren(svg('svg',{viewBox:'0 0 36 36',width:34,height:34,'aria-hidden':'true',fill:'none'},
      svg('rect',{x:0,y:0,width:36,height:36,rx:10,fill:'var(--pl-brand)'}),
      svg('path',{d:'M5 20h6l4-11 6 18 4-11h6',stroke:'var(--pl-on-brand)','stroke-linejoin':'round','stroke-linecap':'round','stroke-width':2.9}),
      svg('circle',{cx:30,cy:16,r:3,fill:'white'})));
    return;
  }
  const image=el('img',{alt:'',width:30,height:30});
  image.addEventListener('error',()=>{
    // A delayed error for a previous upload must not replace a newer mark.
    if(node.lastElementChild===image)paintMark(node,'');
  });
  node.replaceChildren(image);
  image.setAttribute('src',logo);
}
export function applyDashboardName(value,logo){
  const doc=globalThis.document;
  if(!doc)return;
  const name=dashboardName(value);
  if(doc.documentElement?.dataset)doc.documentElement.dataset.dashboardName=name;
  if(logo!==undefined){
    const source=dashboardLogo(logo);
    if(doc.documentElement?.dataset)doc.documentElement.dataset.dashboardLogo=source;
    for(const node of doc.querySelectorAll?.('.pl-mark')??[])paintMark(node,source);
  }
  doc.title=dashboardTitle(name);
  for(const node of doc.querySelectorAll?.('.rf-brand-name')??[])paintBrand(node,name);
  for(const link of doc.querySelectorAll?.('.rf-brand')??[])link.setAttribute('aria-label',name+' dashboard');
  for(const label of doc.querySelectorAll?.('.rf-version-label')??[])paintVersion(label,name);
}
export function pulseBrand(){
  if(!globalThis.document)return [];
  const name=dashboardName();
  document.title=dashboardTitle(name);
  const mark=el('span',{class:'pl-mark','aria-hidden':'true'});
  paintMark(mark,dashboardLogo(document.documentElement?.dataset?.dashboardLogo));
  const label=el('span',{class:'rf-brand-name',dir:'auto'});
  paintBrand(label,name);
  return [mark,label];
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
  if(view.expires_at)back.title='Reseller access expires at '+beirutTime(view.expires_at);
  return el('div',{class:'rv-banner',role:'region','aria-label':'Reseller view'},
    el('div',{class:'rv-identities'},identity('Signed in as ',view.admin_login),identity('Reseller ',view.login)),back,error);
}

// Build a separate navigation tree so the sidebar, section tabs and page
// search all omit account controls without changing the normal dashboard.
function resellerViewSections(sections){
  return sections.filter(section=>section.label!=='SYSTEM').map(section=>({
    ...section,items:section.items.filter(item=>item.path!=='/nases').map(item=>
      item.label==='Resellers'?{...item,children:item.children.filter(child=>['/resellers/list','/resellers/subservices'].includes(child.path))}:item)
  }));
}

// Shared by Users and independently rendered dashboard tables.
  function addResizeHandle(th,column,wrapper,resizers){
    const grip=el('span',{class:'rf-resize-grip',role:'separator',tabindex:0,'aria-orientation':'vertical',
      'aria-label':'Resize '+column.label,'aria-valuemin':6,'aria-valuemax':200,title:'Drag to resize · Arrow keys adjust width'});
    const gauge=el('span',{class:'rf-width-gauge','aria-hidden':'true'});
    th.append(grip,gauge);
    let state;
    const show=(n,fixed)=>{
      column.maxChars=n;column.fixedWidth=fixed;
      th.style.minWidth=fixed?th.style.maxWidth:'';
      grip.setAttribute('aria-valuenow',String(n));
      grip.setAttribute('aria-valuetext',n+' characters');
    };
    resizers.set(column.key,show);
    show(column.maxChars,column.fixedWidth);
    const measured=()=>Math.max(1,gauge.getBoundingClientRect().width/10);
    const limit=n=>Math.min(200,Math.max(6,Math.round(n)));
    function change(n){wrapper.setColumnWidth(column.key,n,true);}
    grip.addEventListener('pointerdown',e=>{
      if(state||!e.isPrimary||e.button!==0)return;
      e.preventDefault();e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      state={id:e.pointerId,x:e.clientX,unit:measured(),width:th.getBoundingClientRect().width,old:column.maxChars,fixed:column.fixedWidth};
      grip.classList.add('is-sizing');
    });
    grip.addEventListener('pointermove',e=>{
      if(!state||state.id!==e.pointerId)return;
      const dx=e.clientX-state.x;
      if(!state.moved&&Math.abs(dx)<3)return;
      state.moved=true;
      change(limit((state.width+dx)/state.unit));
    });
    function finish(e){
      if(!state||state.id!==e.pointerId)return;
      const drag=state;state=null;
      grip.classList.remove('is-sizing');
      if(e.type==='pointerup'&&drag.moved)column.onResize(column.maxChars);
      else wrapper.setColumnWidth(column.key,drag.old,drag.fixed);
    }
    for(const name of ['pointerup','pointercancel','lostpointercapture'])grip.addEventListener(name,finish);
    grip.addEventListener('click',e=>e.stopPropagation());
    grip.addEventListener('keydown',e=>{
      if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
      e.preventDefault();e.stopPropagation();
      const start=column.fixedWidth?column.maxChars:th.getBoundingClientRect().width/measured();
      change(limit(start+(e.key==='ArrowRight'?1:-1)));
      column.onResize(column.maxChars);
    });
  }

function watchDashboardTables(actor,route){
  if(typeof MutationObserver==='undefined'||!document.body)return ()=>{};
  const tables=new WeakMap(),profile=[actor.id,actor.role,!!actor.read_only,actor.admin_view?.id??null];
  function scopeFor(table,heads){
    const label=table.caption?.textContent||table.getAttribute('aria-label')||table.parentElement.getAttribute('aria-label')||'';
    const path=route().split('?')[0];
    const text=JSON.stringify([path,table.className,label.replace(/\b20\d{2}\b/g,'year'),heads.map(h=>h.textContent.trim())]);
    let hash=2166136261;
    for(let i=0;i<text.length;i++)hash=Math.imul(hash^text.charCodeAt(i),16777619);
    return 'nexus.table-widths.v1.'+JSON.stringify([...profile,hash>>>0]);
  }
  function prepare(table){
    if(!table.isConnected||!table.tHead||table.querySelector(':scope > thead .rf-sized-cell'))return;
    const heads=[...table.tHead.rows].flatMap(r=>[...r.cells]).filter(h=>h.tagName==='TH'&&h.colSpan===1&&h.textContent.trim()&&!h.matches('.rf-check-column,.rl-toggle-column'));
    if(!heads.length||heads.every(h=>h.querySelector('.rf-resize-grip')))return;
    const scope=scopeFor(table,heads),resizers=new Map(),applied=new Set();
    const read=()=>{try{const w=JSON.parse(localStorage.getItem(scope));return w&&typeof w==='object'&&!Array.isArray(w)?w:{};}catch{return {};}};
    const saved=read();
    function applyRow(row,i){
      const cell=row.cells[i];
      if(!cell||cell.colSpan!==1||cell.tagName==='TH'&&row.parentElement!==table.tHead)return;
      cell.style.maxWidth='var(--dash-col-'+i+')';
      cell.classList.add('rf-dashboard-sized');
    }
    function setColumnWidth(i,n,fixed){
      const h=table.tHead.querySelector('[data-width-index="'+i+'"]');
      if(!h)return;
      if(fixed){
        table.style.setProperty('--dash-col-'+i,'min('+n+'ch,75vw)');
        if(!applied.has(i)){
          applied.add(i);
          table.classList.add('rf-dashboard-resized');
          for(const row of table.rows)applyRow(row,i);
        }
        h.style.maxWidth='var(--dash-col-'+i+')';
      }else if(applied.delete(i)){
        for(const row of table.rows){
          const cell=row.cells[i];
          if(cell?.classList.contains('rf-dashboard-sized')){cell.style.maxWidth='';cell.classList.remove('rf-dashboard-sized');}
        }
        if(!applied.size)table.classList.remove('rf-dashboard-resized');
      }
      resizers.get(i)?.(n,fixed);
    }
    tables.set(table,row=>{for(const i of applied)applyRow(row,i);});
    const used=new Set();
    for(const h of heads){
      const i=[...h.parentElement.cells].slice(0,h.cellIndex).reduce((n,c)=>n+c.colSpan,0);
      if(used.has(i)||h.querySelector('.rf-resize-grip')||h.closest('table')!==table)continue;
      used.add(i);
      h.dataset.widthIndex=i;
      h.classList.add('rf-dashboard-head');
      const n=saved[i],valid=Number.isInteger(n)&&n>=6&&n<=200;
      addResizeHandle(h,{key:i,label:h.textContent.trim(),maxChars:valid?n:50,fixedWidth:false,onResize:value=>{
        const widths=read();widths[i]=value;
        try{if(actor.id&&(!actor.admin_view||actor.admin_view.id))localStorage.setItem(scope,JSON.stringify(widths));}catch{}
      }},{setColumnWidth},resizers);
      if(valid)setColumnWidth(i,n,true);
    }
  }
  const observer=new MutationObserver(changes=>{
    const pending=new Set();
    for(const change of changes)for(const node of change.addedNodes){
      if(node.nodeType!==1)continue;
      if(node.tagName==='TR'&&node.parentElement?.tagName==='TBODY'){
        tables.get(node.closest('table'))?.(node);
        continue;
      }
      if(node.matches('thead,tr,th'))pending.add(node.closest('table'));
      else if(node.tagName==='TABLE')pending.add(node);
      else if(node.childElementCount&&!node.closest('td,th')){
        if(node.tagName==='TBODY'){
          const apply=tables.get(node.closest('table'));
          if(apply)for(const row of node.rows)apply(row);
        }
        for(const table of node.querySelectorAll('table'))pending.add(table);
      }
    }
    for(const table of pending)if(table)prepare(table);
  });
  observer.observe(document.body,{childList:true,subtree:true});
  return ()=>observer.disconnect();
}

export function createReferenceShell({ actor = {}, version = '', route = '/', theme, wallet, readWallet, onNavigate, onThemeChange, onAccountAction, onSignOut, onReturnToAdmin } = {}) {
  const banner=resellerViewBanner(actor,onReturnToAdmin);
  const administrator=!banner&&actor.role==='admin'&&!actor.read_only;
  const navigation=groupNavigation(actor),home=groupHome(actor);
  const sections=banner?resellerViewSections(navigation):navigation;
  const handlers = [], links = new Map(), allRoutes = flatNavigation(sections).filter(item=>!item.adminOnly||administrator);
  const listen = (target, event, fn) => { target.addEventListener(event, fn); handlers.push(() => target.removeEventListener(event, fn)); };
  let currentRoute = routePath(route), drawerOpen = false, previousFocus, collapsed = false, destroyed = false;
  handlers.push(watchDashboardTables(actor,()=>currentRoute));
  let currentTheme = theme || document.documentElement.dataset.referenceTheme || 'light';
  const newPage=()=>el('main', { id: 'reference-main', class: 'rf-main', tabindex: '-1' });
  let main = newPage();
  const content = el('div', { class: 'rf-content' }, main);
  const brand = el('a', { class: 'rf-brand', href: routeHref(home), 'aria-label': dashboardName()+' dashboard' }, ...pulseBrand());
  const jump = referenceButton('Find a page', openJump, { icon: 'search', className: 'rf-jump', 'aria-label': 'Find a page' });
  jump.append(el('kbd', {}, 'Ctrl K'));
  const nav = el('nav', { class: 'rf-navigation', 'aria-label': 'Main navigation' });
  const drawerClose = referenceButton('Close navigation', () => closeDrawer(), { icon: 'close', className: 'rf-icon-button rf-drawer-close', 'aria-label': 'Close navigation' });
  const sidebar = el('aside', { class: 'rf-sidebar', id: 'reference-navigation' }, el('div', { class: 'rf-sidebar-top' }, brand, drawerClose), nav);
  const go = (path, event) => { if (event && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0)) return; event?.preventDefault(); closeDrawer(); if (onNavigate) onNavigate(path); else window.location.hash = routeHref(path); };
  listen(brand, 'click', e => go(home, e));
  const sectionTabs=pulseSectionTabs(sections,administrator,listen,go);
  for (const section of sections) {
    const block = el('div', { class: 'rf-nav-section' });
    if (section.label) block.append(el('div', { class: 'rf-nav-section-label' }, section.label));
    for (const original of section.items) {
      if(original.adminOnly&&!administrator)continue;
      const item=pulseSidebarItem(original,administrator);
      if(!item)continue;
      const link = el('a', { class: 'rf-nav-link', href: routeHref(item.path), title: item.label }, referenceIcon(item.icon), el('span', { class: 'rf-nav-text' }, item.label));
      listen(link, 'click', e => go(item.path, e));
      links.set(item.path, link);
      block.append(link);
    }
    nav.append(block);
  }
  const collapseButton = referenceButton('Collapse menu', () => setCollapsed(!collapsed), { icon: 'collapse', className: 'rf-collapse' });
  const license = el('a', { href: routeHref('/settings/license') }, 'License'); listen(license, 'click', e => go('/settings/license', e));
  const versionLabel=el('span',{class:'rf-version-label',dataset:{version}});
  paintVersion(versionLabel,dashboardName());
  sidebar.append(el('div', { class: 'rf-sidebar-footer' }, collapseButton, el('div', { class: 'rf-version' }, versionLabel, banner||actor.read_only?null:license)));
  const mobileButton = referenceButton('Open navigation', () => openDrawer(), { icon: 'menu', className: 'rf-icon-button rf-mobile-menu', 'aria-label': 'Open navigation', 'aria-controls': 'reference-navigation', 'aria-expanded': 'false' });
  const breadcrumb = el('nav', { class: 'rf-breadcrumb', 'aria-label': 'Breadcrumb' });
  const clock = el('time', { class: 'rf-clock' });
  const walletValue = el('span', { class: 'rf-wallet-value' }, wallet == null ? '—' : String(wallet));
  const walletBlock = el('div', { class: 'rf-header-wallet', title: 'Account balance' }, referenceIcon('wallet'), walletValue);
  walletBlock.hidden = wallet == null&&!readWallet;
  let walletRequest=0;
  async function refreshWallet(){
    if(!readWallet||destroyed||document.hidden)return;
    const token=++walletRequest;
    try{
      const value=await readWallet();
      if(!destroyed&&token===walletRequest)walletValue.textContent=value;
    }catch{
      if(!destroyed&&token===walletRequest)walletValue.textContent='Unavailable';
    }
  }
  if(readWallet){
    walletValue.setAttribute('aria-label','Wallet balance');
    listen(document,'visibilitychange',refreshWallet);
    refreshWallet();
  }
  const themeButton = referenceButton('Dark mode', () => { currentTheme = currentTheme === 'dark' ? 'light' : 'dark'; setTheme(currentTheme); onThemeChange?.(currentTheme); }, { icon: 'moon', className: 'rf-icon-button', 'aria-label': 'Dark mode' });
  const identity = actor.display_name || actor.name || actor.username || 'Account';
  const avatar = el('span', { class: 'rf-avatar', 'aria-hidden': 'true' }, String(identity).slice(0, 1).toUpperCase());
  const accountButton = el('button', { type: 'button', class: 'rf-account-button', 'aria-label': `Account menu for ${identity}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'rf-account-menu' }, avatar, el('span', { class: 'pl-identity' }, identity), referenceIcon('down'));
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
  const header = el('header', { class: 'rf-header' },
    el('div', { class: 'rf-header-location' }, mobileButton, breadcrumb, jump),
    el('div', { class: 'rf-header-tools' }, clock, walletBlock, banner ? null : themeButton, account));
  const topBar=banner?el('div',{class:'rv-header'},banner,header):header;
  const workspace = el('div', { class: 'rf-workspace' }, topBar, sectionTabs.bar, content);
  const scrim = el('button', { type: 'button', class: 'rf-drawer-scrim', hidden: true, tabindex: '-1', 'aria-label': 'Close navigation', onclick: () => closeDrawer() });
  const element = el('div', { class: 'rf-shell pl-shell' }, el('a', { class: 'rf-skip-link', href: '#reference-main', onclick: e => { e.preventDefault(); main.focus(); } }, 'Skip to content'), sidebar, scrim, workspace);
  const mobile = window.matchMedia('(max-width: 900px)');
  if(typeof ResizeObserver==='function'){
    // The account banner and compact header can wrap independently of the tabs.
    const observer=new ResizeObserver(entries=>{
      for(const entry of entries){
        const prop=entry.target===topBar?'--pl-top-height':'--pl-tabs-height';
        workspace.style.setProperty(prop,(entry.borderBoxSize?.[0]?.blockSize??entry.target.offsetHeight)+'px');
      }
      sectionTabs.fit();
    });
    observer.observe(topBar);
    observer.observe(sectionTabs.bar);
    handlers.push(()=>observer.disconnect());
  }
  function openDrawer() { if (!mobile.matches) return; drawerOpen = true; previousFocus = document.activeElement; sidebar.inert = false; element.classList.add('rf-drawer-open'); sidebar.setAttribute('role', 'dialog'); sidebar.setAttribute('aria-modal', 'true'); sidebar.setAttribute('aria-label', 'Navigation'); workspace.inert = true; scrim.hidden = false; mobileButton.setAttribute('aria-expanded', 'true'); drawerClose.focus(); }
  function closeDrawer() { if (!drawerOpen) return; drawerOpen = false; element.classList.remove('rf-drawer-open'); sidebar.removeAttribute('role'); sidebar.removeAttribute('aria-modal'); sidebar.removeAttribute('aria-label'); workspace.inert = false; sidebar.inert = mobile.matches; scrim.hidden = true; mobileButton.setAttribute('aria-expanded', 'false'); previousFocus?.focus(); }
  function setCollapsed(value) { collapsed = value; element.classList.toggle('rf-sidebar-collapsed', value); collapseButton.setAttribute('aria-label', value ? 'Expand menu' : 'Collapse menu'); collapseButton.title = value ? 'Expand menu' : 'Collapse menu'; collapseButton.querySelector('span').textContent = value ? 'Expand menu' : 'Collapse menu'; }
  function setTheme(value) { currentTheme = value === 'dark' ? 'dark' : 'light'; document.documentElement.dataset.referenceTheme = currentTheme; themeButton.replaceChildren(referenceIcon(currentTheme === 'dark' ? 'sun' : 'moon')); themeButton.setAttribute('aria-label', currentTheme === 'dark' ? 'Light mode' : 'Dark mode'); themeButton.title = currentTheme === 'dark' ? 'Light mode' : 'Dark mode'; }
  function setRoute(value) {
    currentRoute = routePath(value); const activePath = currentRoute.split('?')[0]; let active = allRoutes.find(item => item.path === activePath) || allRoutes.filter(item => activePath.startsWith(`${item.path}/`) && item.path !== '/').sort((a, b) => b.path.length - a.path.length)[0];
    if(activePath==='/services/table'&&administrator)active={label:'Table editor',parent:'Services',path:activePath};
    if(['/users/add-bulk','/users/update-bulk'].includes(activePath))active=allRoutes.find(item=>item.path==='/users/bulk');
    if(activePath.startsWith('/resellers/edit/'))active=allRoutes.find(item=>item.path==='/resellers/list');
    if(activePath.startsWith('/money/transfers/'))active=allRoutes.find(item=>item.path==='/money/pending');
    const sidebarPath=sectionTabs.setActive(active?.path);
    for (const [path, link] of links) {
      const selected=path===sidebarPath;
      link.classList.toggle('is-active',selected);
      if(selected)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');
      if(selected)window.requestAnimationFrame?.(()=>{
        if(!link.isConnected||mobile.matches||!link.classList.contains('is-active'))return;
        const item=link.getBoundingClientRect(),viewport=nav.getBoundingClientRect();
        if(item.top<viewport.top||item.bottom>viewport.bottom)
          nav.scrollTop+=item.top-viewport.top-(viewport.height-item.height)/2;
      });
    }
    breadcrumb.replaceChildren(el('a', { href: routeHref(home), onclick: e => go(home, e) }, home==='/'?'Dashboard':'Home'));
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
  const tick = () => { const now = new Date(); clock.dateTime = now.toISOString(); clock.textContent = beirutStamp(now); }; tick(); const timer = setInterval(()=>{tick();refreshWallet();}, 30000);
  setRoute(currentRoute); setTheme(currentTheme); changeViewport();
  function changePage(route){
    // Async responses for the previous page must only be able to paint a detached root.
    closeDrawer();jumpDialog?.close();jumpDialog?.remove();jumpDialog=null;
    main=newPage();content.replaceChildren(main);content.scrollTop=0;
    setRoute(route);
  }
  return { element, get main(){return main;}, changePage, setRoute, setTheme, refreshWallet, setWallet(value) { walletBlock.hidden = value == null; walletValue.textContent = value == null ? '—' : String(value); }, destroy() { destroyed = true; clearInterval(timer); handlers.forEach(fn => fn()); closeDrawer(); jumpDialog?.close(); jumpDialog?.remove(); element.remove(); } };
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
    if (type === 'checklist') {
      const count=el('span',{class:'rf-check-count','aria-live':'polite'});
      const group=el('fieldset',{id,class:'rf-check-list rf-field--wide',disabled:field.disabled},
        el('legend',{},field.label,' ',count));
      const panes=el('div',{class:'rf-permission-panes'});
      group.append(panes);
      const sides=['Unselected','Selected'].map((title,index)=>{
        const search=el('input',{type:'search',class:'rf-input',placeholder:'Search '+title.toLowerCase(),'aria-label':'Search '+title.toLowerCase()+' permissions'});
        const action=el('button',{type:'button',class:'rf-btn'});
        search.addEventListener('input',()=>update());
        search.addEventListener('keydown',e=>{if(e.key==='Enter')e.preventDefault();});
        action.addEventListener('click',()=>{
          for(const box of sides[index].visible)if(!box.disabled)box.checked=!index;
          update();
          group.dispatchEvent(new Event('change',{bubbles:true}));
        });
        const head=el('th',{scope:'col'}),body=el('tbody',{});
        panes.append(el('div',{},el('div',{class:'rf-permission-tools'},search,action),
          el('div',{class:'rf-permission-scroll'},el('table',{'aria-label':title+' permissions'},
          el('thead',{},el('tr',{},head)),body))));
        return {title,head,body,search,action};
      });
      const rows=[];
      const boxes=(field.options||[]).map(item=>{
        const box=el('input',{type:'checkbox',value:item.value,disabled:item.disabled});
        rows.push(el('tr',{},el('td',{},el('label',{},box,el('span',{},item.label)))));
        return box;
      });
      const update=event=>{
        const origin=event?.target;
        let next;
        sides.forEach((side,index)=>{
          const {title,head,body,search,action}=side;
          const query=(search.value||'').trim().toLowerCase();
          const members=boxes.filter(box=>Number(box.checked)===index);
          side.visible=members.filter(box=>{
            const item=field.options[boxes.indexOf(box)];
            return (item.label+' '+item.value).toLowerCase().includes(query);
          });
          const enabled=side.visible.filter(box=>!box.disabled);
          if(origin && Number(origin.checked)!==index)
            next=enabled.find(box=>boxes.indexOf(box)>boxes.indexOf(origin)) || enabled.at(-1) || search;
          action.disabled=!enabled.length;
          action.textContent=(index?'Unselect all':'Select all')+(query?' matches':'');
          head.textContent=title+' ('+(query?side.visible.length+' of ':'')+members.length+')';
          const items=side.visible.map(box=>rows[boxes.indexOf(box)]);
          body.replaceChildren(...(items.length?items:[el('tr',{},el('td',{},query?'No matches':'None'))]));
        });
        count.textContent=boxes.filter(box=>box.checked).length+' of '+boxes.length+' selected';
        if(origin)(next||origin).focus({preventScroll:true});
      };
      Object.defineProperty(group,'value',{
        get(){return boxes.filter(box=>box.checked).map(box=>box.value);},
        set(values){
          const selected=new Set(Array.isArray(values)?values.map(String):[]);
          for(const box of boxes)box.checked=selected.has(box.value);
          update();
        }
      });
      group.value=field.value;
      group.addEventListener('change',event=>{if(boxes.includes(event.target))update(event);});
      controls.set(field.name,group);
      form.append(group);
      return;
    }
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
  const readValues = () => Object.fromEntries([...controls].map(([name, control]) => [name, control.type === 'checkbox' ? control.checked : control.multiple ? [...control.selectedOptions].map(option => option.value) : control.type === 'number' ? control.value === '' ? null : Number(control.value) : control.value]));
  const original = options.changedOnly ? readValues() : null;
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    const values = readValues();
    if (original) for (const name of Object.keys(values)) {
      if (JSON.stringify(values[name]) === JSON.stringify(original[name])) delete values[name];
    }
    options.onSubmit?.(values, form);
  });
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

const compareNatural=new Intl.Collator(undefined,{numeric:true}).compare;
export function referenceTable({ footer, columns = [], rows = [], initialSort = null, search = false, toolbarHost, pagination = true, pageSize = 15, pageSizes = [5, 10, 15, 30, 50, 100, 500], emptyText = 'No records found.', rowKey = row => row.id, liveRows = false, selectable = false, selectOnRowClick = false, selectMatching = false, onSelectionChange, onRowClick, onVisibleRows, onColumnMove, className = '', caption } = {}) {
  let source = [...rows], query = '', filters = {}, sortKey = initialSort, ascending = true, page = 1; const selected = new Set();
  const rowSelection = selectable && selectOnRowClick;
  const wrapper = el('div', { class: `rf-table-component ${className}` }), table = el('table', { class: 'rf-table' }), tbody = el('tbody'), thead = el('thead');
  const state = el('div', { class: 'rf-table-status', 'aria-live': 'polite' }), pager = el('div', { class: 'rf-pagination' });
  if (caption) table.append(el('caption', { class: 'rf-visually-hidden' }, caption));
  function displayCell(column,raw){
    if(typeof raw!=='string'||!/(?:^|_)(?:at|day|date|due|until|on|received|expiry|start|end|activity)$/.test(column.key??''))return raw;
    if(!/^\d{4}-\d\d-\d\d(?:T[0-9:.]+(?:Z|[+-]\d\d:\d\d))?$/.test(raw))return raw;
    return beirutStamp(raw);
  }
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
  const movable=column=>typeof onColumnMove==='function'&&column.movable===true&&column.key!=='live';
  let drag,dropTarget;
  function clearTarget(){
    if(!dropTarget)return;
    dropTarget.classList.toggle('is-column-before',false);
    dropTarget.classList.toggle('is-column-after',false);
    dropTarget=null;
  }
  function endDrag(){
    clearTarget();
    drag?.th.classList.toggle('is-column-dragging',false);
    drag=null;
  }
  function enableColumnMove(th,column){
    const button=column.sortable===false?null:th.firstElementChild;
    th.classList.toggle('rf-movable-column',true);
    th.setAttribute('draggable','true');
    th.title='Drag to move this column, or press Alt + Left or Right arrow.';
    if(!button)th.tabIndex=0;
    (button??th).setAttribute('aria-keyshortcuts','Alt+ArrowLeft Alt+ArrowRight');
    th.addEventListener('keydown',event=>{
      if(!event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||
         !['ArrowLeft','ArrowRight'].includes(event.key))return;
      event.preventDefault();
      const available=columns.filter(movable);
      const target=available[available.indexOf(column)+(event.key==='ArrowLeft'?-1:1)];
      if(target)onColumnMove(column.key,target.key);
    });
    th.addEventListener('dragstart',event=>{
      endDrag();
      drag={th,column};
      th.classList.toggle('is-column-dragging',true);
      if(event.dataTransfer){
        event.dataTransfer.effectAllowed='move';
        event.dataTransfer.setData?.('application/x-rf-column',column.key);
      }
    });
    const preview=event=>{
      if(!drag||drag.th===th)return;
      event.preventDefault();
      if(event.dataTransfer)event.dataTransfer.dropEffect='move';
      if(dropTarget===th)return;
      clearTarget();
      dropTarget=th;
      th.classList.toggle(columns.indexOf(drag.column)<columns.indexOf(column)?'is-column-after':'is-column-before',true);
    };
    th.addEventListener('dragenter',preview);
    th.addEventListener('dragover',preview);
    th.addEventListener('dragleave',event=>{
      if(dropTarget===th&&!th.contains?.(event.relatedTarget))clearTarget();
    });
    th.addEventListener('dragend',endDrag);
    th.addEventListener('drop',event=>{
      if(!drag)return;
      event.preventDefault();
      const from=drag.column;
      endDrag();
      if(from!==column)onColumnMove(from.key,column.key);
    });
  }
  const widthKeys=new Map(),resizers=new Map();
  function sizeCell(cell,column){
    const variable=widthKeys.get(column.key);
    if(variable){
      cell.classList.toggle('rf-sized-cell',true);
      cell.style.maxWidth='min(var('+variable+'),75vw)';
    }
  }
  wrapper.setColumnWidth=(key,n,fixed=false)=>{
    if(!widthKeys.has(key)||!Number.isInteger(n)||n<6||n>200)return;
    table.style.setProperty(widthKeys.get(key),n+'ch');
    resizers.get(key)?.(n,fixed);
  };
  const sortHeaders = new Map();
  columns.forEach(column => {
    const th = el('th', { scope: 'col', ...(column.width ? { style: { width: column.width } } : {}), ...(column.sortable === false ? {} : { 'aria-sort': 'none' }) });
    if (column.sortable === false) th.append(column.label || ''); else { const button = el('button', { type: 'button', class: 'rf-sort-button', onclick: () => { ascending = sortKey === column.key ? !ascending : true; sortKey = column.key; page = 1; renderFromTop(); } }, column.label, referenceIcon('down')); th.append(button); sortHeaders.set(column.key, th); }
    if(column.maxChars&&typeof table.style?.setProperty==='function'){
      widthKeys.set(column.key,'--rf-width-'+widthKeys.size);
      wrapper.setColumnWidth(column.key,column.maxChars);
      sizeCell(th,column);
      if(column.onResize)addResizeHandle(th,column,wrapper,resizers);
    }
    if(movable(column))enableColumnMove(th,column);
    headerRow.append(th);
    filterRow.append(el('th', {}, column.filter === false ? null : el('input', { class: 'rf-input rf-column-search', type: 'search', 'aria-label': `Filter ${column.label}`, placeholder: column.filterPlaceholder || '...', oninput: e => { filters[column.key] = e.target.value.toLocaleLowerCase(); page = 1; renderFromTop(); } })));
  });
  if(widthKeys.size)columns.forEach((c,i)=>sizeCell(filterRow.children[i+Number(selectable)],c));
  thead.append(headerRow); if (columns.some(column => column.filter === true)) thead.append(filterRow);
  table.append(thead, tbody);
  if(footer)table.append(footer);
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
    // A column change replaces the table. Keep the visible search in its external toolbar.
    const previous=toolbarHost?.querySelector('input')?.value||'';
    query=previous.trim().toLocaleLowerCase();
    const field = search ? el('div', { class: 'rf-search-field' }, referenceIcon('search'),
      el('input', { type: 'search', class: 'rf-input', value:previous, placeholder: typeof search === 'string' ? search : 'Search records', 'aria-label': typeof search === 'string' ? search : 'Search records', oninput: e => { query = e.target.value.trim().toLocaleLowerCase(); page = 1; renderFromTop(); } })) : null;
    if(toolbarHost)toolbarHost.replaceChildren(...[field,matchingNote,matchingButton].filter(Boolean));
    else wrapper.append(el('div', { class: 'rf-table-toolbar', style: matchingButton ? { flexWrap: 'wrap' } : null }, field, matchingNote, matchingButton));
  }
  const viewport=el('div', { class: 'rf-table-scroll', tabindex: '0', role: 'region', 'aria-label': caption || 'Records' }, table);
  wrapper.append(viewport, el('div', { class: 'rf-table-footer' }, state, pager));
  // Only explicit changes to the result set reset the vertical position.
  function renderFromTop(){ viewport.scrollTop=0; render(); }
  function filteredRows() {
    const activeFilters=columns.filter(column=>filters[column.key]);
    const output=query||activeFilters.length?source.filter(row=>
      (!query||columns.some(column=>filterValue(row,column).includes(query)))&&
      activeFilters.every(column=>filterValue(row,column).includes(filters[column.key]))):source;
    if(!sortKey)return output;
    const column=columns.find(c=>c.key===sortKey)??{key:sortKey},direction=ascending?1:-1;
    // Extract once per row rather than reformatting every pair during the sort.
    if(column.compare)return (output===source?source.slice():output).sort((a,b)=>direction*column.compare(a,b));
    return output.map(row=>({row,v:value(row,column)}))
      .sort(({v:a},{v:b})=>direction*(typeof a==='number'&&typeof b==='number'?a-b:compareNatural(a??'',b??'')))
      .map(entry=>entry.row);
  }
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
      if (event.defaultPrevented || event.target.closest?.('button,a,input,select,textarea,label,summary,[contenteditable],[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="menuitem"],[data-no-row-select],.rf-row-actions')) return;
      tr.focus({preventScroll:true});
      selectRow(key,!selected.has(key));
    });
    tr.addEventListener('keydown',event=>{
      if (event.defaultPrevented || event.target!==tr || (event.key!=='Enter' && event.key!==' ')) return;
      event.preventDefault();
      if (!event.repeat) selectRow(key,!selected.has(key));
    });
  }
  function wrapLongText(cell){
    const long=(cell.textContent||'').length>50;
    cell.classList?.toggle?.('rf-long-text',long&&!cell.querySelector?.('input,select,textarea,button,canvas,svg,[role="tooltip"]'));
  }
  let tip,owner,hold,suppress;
  function closeTip(){
    clearTimeout(hold);
    if(!tip)return;
    tip.remove();tip=owner=null;
    document.removeEventListener('scroll',closeTip,true);
    document.removeEventListener('keydown',closeTip);
    document.removeEventListener('pointerdown',closeTip,true);
  }
  function showTip(cell){
    closeTip();
    if(!cell.isConnected||cell.querySelector('input,select,textarea,canvas,[role="tooltip"]'))return;
    if(cell.scrollWidth<=cell.clientWidth&&![...cell.children].some(c=>c.scrollWidth>c.clientWidth))return;
    const text=cell.innerText.trim();
    if(!text)return;
    tip=el('div',{class:'rf-cell-tip',role:'tooltip',dir:'auto'},text);
    owner=cell;
    (cell.closest('dialog')||document.body).append(tip);
    const r=cell.getBoundingClientRect();
    tip.style.left=Math.max(10,Math.min(r.left,window.innerWidth-tip.offsetWidth-10))+'px';
    tip.style.top=Math.max(8,r.bottom+tip.offsetHeight+14<window.innerHeight?r.bottom+6:r.top-tip.offsetHeight-6)+'px';
    document.addEventListener('scroll',closeTip,true);
    document.addEventListener('keydown',closeTip);
    document.addEventListener('pointerdown',closeTip,true);
  }
  table.addEventListener('pointerover',e=>{
    if(e.pointerType==='touch')return;
    const cell=e.target.closest('td,th');
    if(cell&&cell!==owner&&!e.target.closest('[title],button,input,select,textarea'))showTip(cell);
  });
  table.addEventListener('pointerout',e=>{
    if(e.pointerType!=='touch'&&owner&&!owner.contains(e.relatedTarget))closeTip();
  });
  table.addEventListener('pointerdown',e=>{
    if(e.pointerType!=='touch'||e.target.closest('a,button,input,select,textarea,[role="button"]'))return;
    const cell=e.target.closest('td,th');
    if(cell)hold=setTimeout(()=>{showTip(cell);if(owner===cell)suppress={cell,until:Date.now()+1200};},450);
  });
  for(const event of ['pointercancel','pointerup','pointermove'])table.addEventListener(event,()=>clearTimeout(hold));
  table.addEventListener('click',e=>{
    if(suppress&&suppress.until>Date.now()&&suppress.cell.contains(e.target)){e.preventDefault();e.stopImmediatePropagation();}
    suppress=null;
  },true);
  for(const th of headerRow.children)wrapLongText(th);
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
          const updated=displayCell(column,column.render ? column.render(row,value(row,column)) : String(values[index] ?? '—'));
          td.replaceChildren(typeof updated==='string'&&updated.includes('\u00a0')?el('span',{},updated):updated);
          wrapLongText(td);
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
      columns.forEach(column => tr.append(el('td', { class: column.className || '', ...(column.align ? { style: { textAlign: column.align } } : {}) }, displayCell(column,column.render ? column.render(row, value(row, column)) : value(row, column) ?? '—'))));
      if(widthKeys.size)columns.forEach((c,i)=>sizeCell(tr.children[i+Number(selectable)],c));
      for(const cell of tr.children)wrapLongText(cell);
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
    onVisibleRows?.(visible);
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
    pager.replaceChildren(); if (pagination) { const size = el('select', { 'aria-label': 'Rows per page', class: 'rf-page-size', onchange: e => { pageSize = Number(e.target.value); page = 1; renderFromTop(); } }, ...[...new Set([...pageSizes, pageSize])].sort((a,b)=>a-b).map(n => el('option', { value: n }, n))); size.value = String(pageSize); pager.append(el('label', {}, 'Rows per page:', size), referenceButton('Previous', () => { page--; renderFromTop(); }, { icon: 'chevron', className: 'rf-page-previous', 'aria-label': 'Previous page', disabled: page === 1 }), el('span', { class: 'rf-page-number' }, `${page} / ${pages}`), referenceButton('Next', () => { page++; renderFromTop(); }, { icon: 'chevron', 'aria-label': 'Next page', disabled: page === pages })); }
  }
  // Move the mounted cells and their change-detection values together. A render
  // would discard filter focus, current live controls and their event handlers.
  wrapper.reorderColumns=orderedKeys=>{
    if(!Array.isArray(orderedKeys)||orderedKeys.length!==columns.length)return false;
    const position=new Map(columns.map((column,i)=>[column.key,i]));
    const order=Array.from(orderedKeys,key=>position.get(key));
    if(order.includes(undefined)||new Set(order).size!==columns.length)return false;
    const first=order.findIndex((index,i)=>index!==i);
    if(first===-1)return true;
    // For a rightward drag, start at the right edge so the source moves once
    // instead of moving every intervening cell in every visible row.
    const fromRight=order[first]===first+1;
    const offset=Number(selectable),focused=document.activeElement;
    function moveCells(tr){
      const cells=[...tr.children],next=order.map(index=>cells[index+offset]);
      const move=tr.moveBefore??tr.insertBefore;
      if(!move||cells[0]?.parentNode!==tr){
        tr.replaceChildren(...cells.slice(0,offset),...next);
        return;
      }
      for(let step=0;step<next.length;step++){
        const i=fromRight?next.length-1-step:step;
        if(next[i]!==tr.children[i+offset])move.call(tr,next[i],tr.children[i+offset+Number(fromRight)]??null);
      }
    }
    endDrag();
    moveCells(headerRow);
    moveCells(filterRow);
    for(const tr of tbody.children)if(tr!==emptyRow)moveCells(tr);
    for(const current of mounted.values())if(current.values)current.values=order.map(index=>current.values[index]);
    columns=order.map(index=>columns[index]);
    if(focused&&document.activeElement!==focused&&wrapper.contains?.(focused))focused.focus?.({preventScroll:true});
    return true;
  };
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
