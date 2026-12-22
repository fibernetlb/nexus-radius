import test from 'node:test';
import assert from 'node:assert/strict';
import {pulseNavigation, REFERENCE_NAVIGATION,formatUptime} from '../public/reference-layout.js';
import {renderPulseDashboard} from '../public/pulse-dashboard.js';

test('24-hour uptime preserves seconds and elapsed days at midnight',()=>{
  for(const [input,value] of [[null,'—'],[-1,'—'],[0,'00:00:00'],[61,'00:01:01'],[86399,'23:59:59'],
    [86400,'1d 00:00:00'],[226801,'2d 15:00:01']])assert.equal(formatUptime(input),value);
});

class Element {
  constructor(tag){this.tag=tag;this.children=[];this.style={};this.events={};this.attrs={};}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  get firstElementChild(){return this.children.find(n=>n instanceof Element);}
  get lastElementChild(){return this.children.findLast(n=>n instanceof Element);}
  get textContent(){return this.children.map(child=>child.textContent??child).join('');}
  set textContent(value){this.replaceChildren(value);}
  setAttribute(name,value){this.attrs[name]=value;}
  addEventListener(name,fn){this.events[name]=fn;}
  all(tag){return [this,...this.children.flatMap(c=>c instanceof Element?c.all(tag):[])].filter(n=>n.tag===tag);}
  links(){return this.all('a').map(n=>n.attrs.href);}
}
function setup(t){
  const document={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:text=>text};
  for(const [key,value] of Object.entries({document,Node:Element})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    globalThis[key]=value;
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  return new Element('main');
}
const admin={role:'admin'};
const data={
  generated_at:'2026-12-17T12:00:00Z',definitions:{timezone:'UTC'},
  metrics:{online:1205,offline:95,subscribers:1300,new_this_month:49,unpaid_invoices:2,
    income_by_currency:[{currency:'EUR',amount_cents:325},{currency:'USD',amount_cents:100101}],
    outstanding_cents:899,currency:'USD'},
  top_services:[{id:'fiber/10',name:'Fiber',users:1299,fup:0},{name:'Basic',users:1}],
  fup:{by_service:[{name:'Basic',users:1}]},
  server:{uptime_seconds:90180,cpu_percent:25.33},collector:{last_seen:'2026-12-17T11:59:20Z'}
};

test('Pulse preserves Reference routes and admin restrictions while adding four shortcuts',()=>{
  const routes=nav=>nav.flatMap(section=>section.items.flatMap(item=>item.children??[item]))
    .map(item=>[item.path,!!item.adminOnly]).sort();
  const original=structuredClone(REFERENCE_NAVIGATION);
  const expected=[...routes(original),['/users?status=online',false],['/billing',false],['/company-expenses',true],['/updates',true]].sort();
  assert.deepEqual(routes(pulseNavigation()),expected);
  assert.deepEqual(REFERENCE_NAVIGATION,original);
});

test('Pulse shows distinct currencies, real counts, service usage and actionable links',t=>{
  const main=setup(t);
  renderPulseDashboard(main,data,{actor:admin});
  const linkText=href=>main.all('a').filter(a=>a.attrs.href===href).map(a=>a.textContent);
  assert.deepEqual(linkText('#ref/users?status=online'),['Online now1,205']);
  assert.deepEqual(linkText('#ref/users?status=new_this_month'),['49 new this month']);
  assert.deepEqual(linkText('#ref/users?status=offline'),['95 offline']);
  assert.deepEqual(linkText('#ref/billing?filter=paid_this_month'),['Monthly incomeEUR 3.25USD 1,001.01']);
  assert.deepEqual(linkText('#ref/billing?filter=pending'),['Unpaid invoices2','Outstanding balance$8.99']);
  assert.deepEqual(linkText('#ref/services/edit/fiber%2F10'),['Fiber']);
  assert.deepEqual(main.all('td').map(td=>td.textContent),['1,299','0','1','1']);
  assert.match(main.textContent,/1d 01:03:00CPU25\.3%/);
  assert.deepEqual(linkText('#ref/nases'),['NetFlowLast seen 11:59:20']);
  for(const path of ['/users/fup-log','/users/add','/resellers/list','/radius-logs']){
    assert.ok(main.links().includes('#ref'+path),path);
  }
});

test('Pulse hides server details and administrative links when changing roles',t=>{
  const main=setup(t);
  renderPulseDashboard(main,data,{actor:admin});
  for(const actor of [{role:'reseller',navigation_permissions:['view_users','add_users']},{role:'admin',read_only:true,permissions:['view_users','view_dashboard_active']}]){
    renderPulseDashboard(main,data,{actor});
    if(actor.role==='reseller'){
      assert.match(main.textContent,/Network traffic/);
      assert.doesNotMatch(main.textContent,/Growth|Network overview|Quick links|Top services|Add user|RADIUS server/);
      assert.deepEqual(main.links(),[]);
      continue;
    }
    assert.equal(main.links().includes('#ref/users/add'),!actor.read_only);
    assert.ok(main.links().includes('#ref/users'));
    assert.ok(!main.links().some(path=>/^#ref\/(services\/edit|resellers|radius-logs|nases)/.test(path)));
    assert.doesNotMatch(main.textContent,/RADIUS server|NetFlow|25\.3%/);
  }
});

test('Pulse distinguishes missing metrics, zero amounts and stale NetFlow samples',t=>{
  const main=setup(t);
  renderPulseDashboard(main,{metrics:{online:0,income_cents:0,income_currency:'USD'}},{actor:admin});
  assert.match(main.textContent,/Online now0— offline/);
  assert.match(main.textContent,/Monthly income\$0\.00/);
  assert.match(main.textContent,/Outstanding balance—/);
  assert.match(main.textContent,/No subscribers have an assigned service/);
  assert.match(main.textContent,/NetFlowAwaiting data/);
  assert.doesNotMatch(main.textContent,/NaN|undefined|Invalid Date/);
  renderPulseDashboard(main,{...data,collector:{last_seen:'2026-12-17T11:55:00Z'}},{actor:admin});
  assert.match(main.textContent,/NetFlowNo recent flows/);
});
