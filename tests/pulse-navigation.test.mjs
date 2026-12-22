import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {applyDashboardName,createReferenceShell,pulseBrand,REFERENCE_NAVIGATION} from '../public/reference-layout.js';

// Exercise Pulse navigation with a small DOM, including focus and bubbling.
class Element {
  constructor(tag) {
    this.tag=tag;this.children=[];this.events={};this.style={};this.dataset={};this.className='';
    this.classList={
      contains:name=>this.className.split(/\s+/).includes(name),
      toggle:(name,force=!this.classList.contains(name))=>{
        const classes=new Set(this.className.split(/\s+/).filter(Boolean));
        if(force)classes.add(name);else classes.delete(name);
        this.className=[...classes].join(' ');return force;
      },
      add:name=>this.classList.toggle(name,true),remove:name=>this.classList.toggle(name,false)
    };
  }
  insertBefore(node,before) {
    if(node instanceof Element){node.remove();node.parentElement=this;}
    this.children.splice(before?this.children.indexOf(before):this.children.length,0,node);
  }
  append(...nodes){for(const node of nodes)this.insertBefore(node,null);}
  prepend(node){this.insertBefore(node,this.children[0]);}
  remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(n=>n!==this);this.parentElement=null;}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  get lastElementChild(){return this.children.findLast(n=>n instanceof Element);}
  get textContent(){return this.children.map(n=>n.textContent??n).join('');}
  set textContent(value){this.replaceChildren(value);}
  setAttribute(k,v){this[k]=k==='hidden'||String(v);}
  getAttribute(k){return this[k]??null;}
  removeAttribute(k){delete this[k];}
  addEventListener(type,fn){(this.events[type]??=new Set()).add(fn);}
  removeEventListener(type,fn){this.events[type]?.delete(fn);}
  emit(type,props={}){
    const event={target:this,preventDefault(){this.defaultPrevented=true;},...props};
    for(let node=this;node;node=node.parentElement){
      event.currentTarget=node;
      for(const fn of node.events[type]??[])fn(event);
    }
    return event;
  }
  focus(){document.activeElement=this;this.emit('focusin');}
  *tree(){yield this;for(const child of this.children)if(child instanceof Element)yield* child.tree();}
  contains(node){return [...this.tree()].includes(node);}
  querySelectorAll(s){return [...this.tree()].filter(n=>s.startsWith('.')?n.classList.contains(s.slice(1)):n.tag===s);}
  querySelector(s){return this.querySelectorAll(s)[0];}
}

function shell(t,options={},dashboardName,dashboardLogo) {
  const doc=Object.assign(new Element('document'),{
    documentElement:new Element('html'),createElement:tag=>new Element(tag),
    createElementNS:(_,tag)=>new Element(tag),createTextNode:String
  });
  const win=Object.assign(new Element('window'),{matchMedia:()=>Object.assign(new Element('media'),{matches:false})});
  if(dashboardName!==undefined)doc.documentElement.dataset.dashboardName=dashboardName;
  if(dashboardLogo!==undefined)doc.documentElement.dataset.dashboardLogo=dashboardLogo;
  const previous=new Map();
  const visited=[];
  let view;
  t.after(()=>{
    view?.destroy();
    for(const [name,descriptor] of previous)if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];
  });
  for(const [name,value] of Object.entries({document:doc,window:win,Node:Element})){
    previous.set(name,Object.getOwnPropertyDescriptor(globalThis,name));
    Object.defineProperty(globalThis,name,{value,configurable:true});
  }
  view=createReferenceShell({actor:{role:'admin'},route:'#ref/users',onNavigate:path=>visited.push(path),...options});
  doc.append(view.element);
  const sidebar=view.element.querySelector('aside');
  return {sidebar,view,visited};
}
const link=(root,path)=>root.querySelectorAll('a').find(a=>a.href==='#ref'+path);
const groups=REFERENCE_NAVIGATION.flatMap(s=>s.items.filter(item=>item.children));

test('Pulse uses the server dashboard name as text for login, navigation and the version label',t=>{
  const name='Fiber <b>Networks</b> & شركتي';
  const {sidebar}=shell(t,{version:'v1.2.3'},name);
  const brand=sidebar.querySelector('.rf-brand'),label=brand.querySelector('.rf-brand-name');
  const [,login]=pulseBrand();
  assert.equal(document.title,name+' · Network operations');
  assert.equal(brand['aria-label'],name+' dashboard');
  assert.equal(sidebar.querySelector('.rf-version-label').textContent,name+' v1.2.3');
  for(const node of [label,login]){
    assert.deepEqual(node.children,[name]);
    assert.equal(node.title,name);
    assert.equal(node.dir,'auto');
    assert.ok(node.classList.contains('is-custom'));
  }
});

test('saving and resetting the dashboard name updates existing and future labels without rebuilding the shell',t=>{
  const {sidebar,view}=shell(t,{version:'v1.2.3'});
  const brand=sidebar.querySelector('.rf-brand'),footer=sidebar.querySelector('.rf-version-label');
  const login=new Element('div');
  login.append(...pulseBrand());document.append(login);
  const labels=document.querySelectorAll('.rf-brand-name');
  assert.equal(labels.length,2);
  assert.equal(footer.textContent,'Nexus v1.2.3');
  assert.equal(brand['aria-label'],'Nexus RADIUS dashboard');
  const name='N'.repeat(64);
  applyDashboardName(name);
  view.changePage('/services');
  assert.equal(sidebar.querySelector('.rf-brand'),brand);
  assert.equal(document.documentElement.dataset.dashboardName,name);
  assert.equal(document.title,name+' · Network operations');
  assert.equal(brand['aria-label'],name+' dashboard');
  assert.equal(footer.textContent,name+' v1.2.3');
  assert.equal(footer.querySelector('bdi').title,name);
  for(const label of labels)assert.equal(label.textContent,name);
  assert.equal(pulseBrand()[1].textContent,name);
  applyDashboardName('Nexus RADIUS');
  assert.equal(document.title,'Nexus RADIUS · Network operations');
  assert.equal(footer.textContent,'Nexus v1.2.3');
  assert.equal(brand['aria-label'],'Nexus RADIUS dashboard');
  for(const label of labels){
    assert.equal(label.children[0],'Nexus');
    assert.equal(label.children[1].textContent,'RADIUS');
    assert.ok(!label.classList.contains('is-custom'));
  }
});

const redLogo='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const greenLogo='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==';

test('company logos follow the dashboard name across login, collapsed navigation, replacement and removal',t=>{
  const {sidebar,view}=shell(t,{},'Fiber',redLogo);
  const login=new Element('div');
  login.append(...pulseBrand());document.append(login);
  const marks=document.querySelectorAll('.pl-mark');
  assert.equal(marks.length,2);
  for(const mark of marks){
    assert.equal(mark['aria-hidden'],'true');
    assert.equal(mark.querySelector('img').alt,'');
    assert.equal(mark.querySelector('img').src,redLogo);
    assert.equal(mark.querySelector('svg'),undefined);
  }
  const first=marks[0].querySelector('img');
  sidebar.querySelector('.rf-collapse').emit('click');
  assert.ok(view.element.classList.contains('rf-sidebar-collapsed'));
  applyDashboardName('Fiber West');
  assert.equal(document.documentElement.dataset.dashboardLogo,redLogo);
  assert.equal(marks[0].querySelector('img'),first);
  assert.equal(sidebar.querySelector('.rf-brand')['aria-label'],'Fiber West dashboard');
  applyDashboardName('Fiber West',greenLogo);
  first.emit('error');
  for(const mark of marks)assert.equal(mark.querySelector('img').src,greenLogo);
  assert.equal(pulseBrand()[0].querySelector('img').src,greenLogo);
  applyDashboardName('Fiber West','');
  assert.equal(document.documentElement.dataset.dashboardLogo,'');
  for(const mark of [...marks,pulseBrand()[0]]){
    assert.equal(mark.querySelector('img'),undefined);
    assert.ok(mark.querySelector('svg'));
    assert.ok(!mark.classList.contains('has-logo'));
  }
  assert.equal(login.textContent,'Fiber West');
});

test('Pulse falls back to its mark for external URLs, invalid images and decoding errors',t=>{
  const {sidebar}=shell(t,{},'Fiber','https://example.invalid/logo.png');
  const mark=sidebar.querySelector('.pl-mark');
  assert.ok(mark.querySelector('svg'));
  assert.equal(mark.querySelector('img'),undefined);
  applyDashboardName('Fiber','data:image/svg+xml;base64,PHN2Zy8+');
  assert.equal(document.documentElement.dataset.dashboardLogo,'');
  assert.ok(mark.querySelector('svg'));
  applyDashboardName('Fiber',redLogo);
  mark.querySelector('img').emit('error');
  assert.ok(mark.querySelector('svg'));
  assert.equal(mark.querySelector('img'),undefined);
  assert.equal(sidebar.querySelector('.rf-brand-name').textContent,'Fiber');
});

test('Pulse brand controls, menu text and chart colors have contrast in both modes',()=>{
  const css=readFileSync(new URL('../public/pulse.css',import.meta.url),'utf8');
  const tokens=selector=>Object.fromEntries([...css.split(selector+'{')[1].split('}')[0].matchAll(/--([\w-]+):#([0-9a-f]{3,6})\b/gi)]
    .map(([,name,hex])=>[name,hex.length===3?[...hex].map(c=>c+c).join(''):hex]));
  const light=tokens('html[data-dashboard-style="reference"][data-pulse]');
  const dark={...light,...tokens('html[data-dashboard-style="reference"][data-pulse][data-reference-theme="dark"]')};
  function luminance(hex){
    const [r,g,b]=hex.match(/../g).map(part=>parseInt(part,16)/255)
      .map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    return r*.2126+g*.7152+b*.0722;
  }
  for(const palette of [light,dark]){
    for(const [fg,bg,minimum=4.5] of [['pl-on-brand','pl-brand'],['pl-on-brand','pl-brand-hover'],
      ['pl-link','pl-nav'],['pl-dim','pl-nav'],['rf-purple-ink','rf-purple-soft'],
      ['rf-muted','rf-surface'],['pl-chart-primary','rf-surface',3],['pl-chart-secondary','rf-surface',3]]){
      const a=luminance(palette[fg]),b=luminance(palette[bg]);
      assert.ok((Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=minimum,fg+' against '+bg);
    }
  }
});

function activeTabs(view) {
  const groups=view.element.querySelector('.rf-workspace').querySelectorAll('.pl-section-tabs');
  assert.equal(groups.length,1);
  const [tabs]=groups;
  assert.equal(tabs.tag,'nav');
  assert.ok(!tabs.hidden);
  assert.ok(tabs.querySelectorAll('button').every(button=>button.classList.contains('pl-tab-scroll')));
  assert.equal(tabs.querySelectorAll('select').length,0);
  return tabs;
}
const selected=root=>root.querySelectorAll('a').filter(a=>a['aria-current']==='page').map(a=>a.href);
test('Users keeps the pinned navigation on all subscriber pages and releases it on other routes',t=>{
  const {view}=shell(t);
  const bar=activeTabs(view),links=bar.querySelectorAll('a');
  assert.equal(links.length,11);
  for(const link of links){
    view.setRoute(link.href);
    assert.equal(activeTabs(view),bar);
    assert.ok(bar.classList.contains('pl-users-tabs'));
    assert.equal(bar.querySelectorAll('a').filter(a=>a.querySelector('svg')).length,11);
    assert.deepEqual(selected(bar),[link.href]);
  }
  view.setRoute('/users/edit/example');
  assert.ok(bar.classList.contains('pl-users-tabs'));
  view.setRoute('/services');
  assert.equal(bar.classList.contains('pl-users-tabs'),false);
  view.setRoute('/');
  assert.ok(bar.hidden);
});
function expectedTabs(group){
  const paths=group.children.map(child=>child.path);
  if(group.label==='Users')paths.push('/users?status=online');
  if(group.label==='Services')paths.push('/services/table');
  return paths.map(path=>'#ref'+path).sort();
}

test('Pulse keeps one direct sidebar link for every section with no dropdown navigation',t=>{
  const {sidebar,view}=shell(t);
  const nav=sidebar.querySelector('.rf-navigation');
  assert.equal(nav.querySelectorAll('button').length,0);
  assert.equal(nav.querySelectorAll('select').length,0);
  for(const className of ['.rf-nav-children','.rf-nav-group','.pl-menus','.pl-menu-toggle'])
    assert.equal(view.element.querySelectorAll(className).length,0);
  const landing={'Users':'/users','Services':'/services','Resellers':'/resellers/list','Readonly Users':'/readonly-users/list'};
  for(const group of groups){
    const anchors=nav.querySelectorAll('a').filter(a=>a.textContent===group.label);
    assert.equal(anchors.length,1,group.label);
    const path=anchors[0].href;
    assert.ok(group.children.some(child=>'#ref'+child.path===path),group.label);
    if(landing[group.label])assert.equal(path,'#ref'+landing[group.label]);
  }
  assert.deepEqual(selected(activeTabs(view)),['#ref/users']);
});

test('Changing pages retains the navigation and isolates the page from stale callbacks',t=>{
  const {view,sidebar}=shell(t);
  const header=view.element.querySelector('.rf-header');
  const before=view.main;
  before.classList.add('services-content');
  view.changePage('/users?status=online');
  assert.equal(view.element.querySelector('.rf-header'),header);
  assert.equal(view.element.querySelector('aside'),sidebar);
  assert.notEqual(view.main,before);
  before.append('An old request finished');
  assert.doesNotMatch(view.element.textContent,/An old request finished/);
  assert.ok(!view.main.classList.contains('services-content'));
  assert.deepEqual(selected(activeTabs(view)),['#ref/users?status=online']);
  view.changePage('/services');
  assert.deepEqual(selected(activeTabs(view)),['#ref/services']);
});

test('Online users stays inside Users and highlights the parent sidebar link',t=>{
  const {sidebar,view}=shell(t);
  for(const path of ['/users?status=online','/users?line_type=fiber&status=1']){
    view.setRoute(path);
    assert.equal(link(sidebar,'/users?status=online'),undefined);
    assert.deepEqual(selected(sidebar.querySelector('.rf-navigation')),['#ref/users']);
    assert.deepEqual(selected(activeTabs(view)),['#ref/users?status=online']);
  }
});

test('Every Pulse section exposes just its own page links and highlights the selected tab',t=>{
  const {view}=shell(t);
  for(const group of groups){
    const expected=expectedTabs(group);
    for(const destination of expected){
      view.setRoute(destination);
      const tabs=activeTabs(view);
      assert.deepEqual(tabs.querySelectorAll('a').map(a=>a.href).sort(),expected,destination);
      assert.deepEqual(selected(tabs),[destination],destination);
    }
  }
});

test('Pulse follows section and tab links without intercepting modified clicks',t=>{
  const {view,sidebar,visited}=shell(t);
  const services=link(sidebar,'/services');
  assert.equal(services.emit('click',{metaKey:true}).defaultPrevented,undefined);
  assert.deepEqual(visited,[]);
  services.emit('click');
  assert.deepEqual(visited,['/services']);
  view.setRoute('/services');
  const editor=link(activeTabs(view),'/services/table');
  assert.equal(editor.textContent,'Table editor');
  assert.equal(editor.emit('click',{ctrlKey:true}).defaultPrevented,undefined);
  assert.deepEqual(visited,['/services']);
  editor.emit('click');
  assert.deepEqual(visited,['/services','/services/table']);
});

test('Pulse tab keys move focus without changing the selected page',t=>{
  const {view,visited}=shell(t);
  const tabs=activeTabs(view),links=tabs.querySelectorAll('a');
  const first=links[0],last=links.at(-1);
  first.focus();
  for(const [key,target] of [['ArrowLeft',last],['ArrowRight',first],['End',last],['Home',first]]){
    assert.equal(document.activeElement.emit('keydown',{key}).defaultPrevented,true);
    assert.ok(document.activeElement===target,key);
  }
  assert.equal(first.emit('keydown',{key:'ArrowRight',ctrlKey:true}).defaultPrevented,undefined);
  assert.ok(document.activeElement===first);
  assert.deepEqual(selected(tabs),['#ref/users']);
  assert.deepEqual(visited,[]);
});

test('Pulse resolves filters and edit pages, then clears stale tabs on standalone or unknown routes',t=>{
  const {view}=shell(t);
  for(const [route,tab] of [
    ['/users?line_type=fiber&status=online','/users?status=online'],
    ['/users?status=1','/users?status=online'],
    ['/users?status=offline','/users'],
    ['/resellers/edit/sample','/resellers/list'],
    ['/settings/backups','/settings/backups']
  ]){
    view.setRoute(route);
    assert.deepEqual(selected(activeTabs(view)),['#ref'+tab],route);
  }
  for(const route of ['/not-a-section','/nases','#ref/overview']){
    view.setRoute('/users');
    view.setRoute(route);
    const tabs=view.element.querySelector('.pl-section-tabs');
    assert.ok(!tabs||tabs.hidden||!tabs.querySelectorAll('a').length,route);
  }
});

for(const actor of [{role:'admin',read_only:true,permissions:['list_services']},{role:'reseller',navigation_permissions:['list_services']}]){
  test('Pulse hides restricted destinations for '+(actor.read_only?'read-only operators':'resellers'),t=>{
    const {view}=shell(t,{actor,route:'/services'});
    assert.ok(link(activeTabs(view),'/services'));
    for(const path of ['/pppoe-clients','/radius-logs','/updates','/services/table'])
      assert.equal(link(view.element,path),undefined,path);
  });
}

test('Pulse is the only shell even when an old caller asks for the retired layout',t=>{
  const {sidebar,view}=shell(t,{pulse:false});
  assert.ok(view.element.classList.contains('pl-shell'));
  assert.ok(sidebar.querySelector('.pl-mark'));
  assert.equal(view.element.querySelectorAll('select').length,0);
  assert.equal(view.element.querySelector('.rf-assistant'),undefined);
  assert.equal(view.element.querySelector('.rf-header-location').querySelector('.rf-jump')['aria-label'],'Find a page');
  assert.deepEqual(selected(activeTabs(view)),['#ref/users']);
  assert.deepEqual(selected(sidebar.querySelector('.rf-navigation')),['#ref/users']);
});

test('Pulse toggles light and dark colors while keeping the active workspace',t=>{
  const saved=[];
  const {view}=shell(t,{theme:'dark',onThemeChange:value=>saved.push(value)});
  const button=view.element.querySelectorAll('button').find(node=>node['aria-label']==='Light mode');
  assert.ok(button);
  assert.equal(document.documentElement.dataset.referenceTheme,'dark');
  button.emit('click');
  assert.equal(button['aria-label'],'Dark mode');
  assert.equal(document.documentElement.dataset.referenceTheme,'light');
  button.emit('click');
  assert.equal(document.documentElement.dataset.referenceTheme,'dark');
  assert.deepEqual(saved,['light','dark']);
  assert.deepEqual(selected(activeTabs(view)),['#ref/users']);
});

test('restricted accounts see only granted navigation, including section tabs and direct routes',async t=>{
 const {groupHome,groupAllows,groupDetailTab}=await import('../public/reference-layout.js');
 const actor={role:'reseller',read_only:true,permissions:['view_users','view_fup_log','view_counters']};
 const {view}=shell(t,{actor,route:'/users'});
 assert.equal(groupHome(actor),'/users');
 for(const path of ['/users','/users/fup-log','/users/counter-fup-log'])assert.ok(link(activeTabs(view),path),path);
 for(const path of ['/services','/users/add','/users?status=online','/users/counter-statistics','/permissions/groups','/graph','/updates']){
  assert.equal(link(view.element,path),undefined,path);
  assert.equal(groupAllows(actor,path),false,path);
 }
 assert.ok(groupDetailTab(actor,'Counters'));
 assert.equal(groupDetailTab(actor,'Wallet'),false);
 assert.equal(groupHome({...actor,permissions:[]}),'/settings/two-factor-auth');
 assert.equal(groupHome({...actor,permissions:['list_services']}),'/services');
});

test('Services and Money tabs and direct routes honor the effective grants',async t=>{
 const {groupAllows,groupNavigation}=await import('../public/reference-layout.js');
 const paths=(actor,label)=>groupNavigation(actor).flatMap(s=>s.items).find(i=>i.label===label)?.children.map(c=>c.path)??[];
 const reseller={role:'reseller',navigation_permissions:['list_services','view_service_distribution']};
 assert.deepEqual(groupNavigation({role:'reseller'}),[]);
 assert.deepEqual(paths(reseller,'Services'),['/services','/services/distribution']);
 for(const read_only of [true,false]){
  const actor={role:'reseller',read_only,[read_only?'permissions':'navigation_permissions']:['view_service_distribution','view_transactions']};
  assert.deepEqual(paths(actor,'Services'),['/services/distribution']);
  assert.deepEqual(paths(actor,'Money'),read_only?['/money/pending']:['/money/pending','/retail-invoices']);
  for(const path of ['/services','/services/add','/services/edit/x','/services/table','/services/reseller?reseller_id=x','/money/transfer','/money/withdraw',...(read_only?['/retail-invoices']:[])])
   assert.equal(groupAllows(actor,path),false,path);
  assert.deepEqual(paths({...actor,permissions:[],navigation_permissions:[]},'Money'),[]);
 }
 const {view}=shell(t,{actor:{role:'reseller',read_only:true,permissions:['view_transactions']},route:'/money/pending'});
 assert.ok(link(activeTabs(view),'/money/pending'));
 for(const path of ['/money/transfer','/money/withdraw','/retail-invoices'])assert.equal(link(view.element,path),undefined);
});
