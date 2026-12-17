import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createReferencePages} from '../public/reference-pages.js';

// Minimal DOM for the real Reference/Pulse page handlers. All data is synthetic.
class Element {
  constructor(tag) {
    this.tag=tag;this.tagName=tag.toUpperCase();this.events={};this.children=[];this.className='';this.style={};this.dataset={};
    this.classList={
      contains:name=>this.className.split(' ').includes(name),
      toggle:(name,on)=>{const names=new Set(this.className.split(' ').filter(Boolean));if(on)names.add(name);else names.delete(name);this.className=[...names].join(' ');},
      add:name=>this.classList.toggle(name,true),remove:name=>this.classList.toggle(name,false)
    };
  }
  append(...nodes){for(const node of nodes){if(node instanceof Element)node.parentElement=this;this.children.push(node);}}
  prepend(node){node.parentElement=this;this.children.unshift(node);}
  remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(n=>n!==this);this.parentElement=null;}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  get isConnected(){return this===document.body||!!this.parentElement?.isConnected;}
  get textContent(){return this.children.map(c=>c?.textContent??String(c)).join('');}
  set textContent(value){this.replaceChildren(value);}
  get options(){return this.querySelectorAll('option');}
  setAttribute(k,v){this[k]=v;}
  removeAttribute(k){delete this[k];}
  getAttribute(k){return this[k]??null;}
  addEventListener(k,fn){(this.events[k]??=new Set()).add(fn);}
  removeEventListener(k,fn){this.events[k]?.delete(fn);}
  emit(k,extra={}){for(const fn of this.events[k]||[])fn({target:this,currentTarget:this,preventDefault(){},stopPropagation(){},...extra});}
  focus(){document.activeElement=this;}
  blur(){document.activeElement=null;this.onblur?.();}
  click(){if(this.type==='checkbox'){this.checked=!this.checked;this.oninput?.();}return this.onclick?.({target:this,stopPropagation(){}});}
  select(){}
  reportValidity(){return true;}
  checkValidity(){return true;}
  showModal(){this.open=true;}
  close(){this.open=false;this.emit('close');}
  *tree(){yield this;for(const node of this.children)if(node instanceof Element)yield* node.tree();}
  contains(child){return [...this.tree()].includes(child);}
  querySelectorAll(s){return [...this.tree()].filter(n=>s.startsWith('.')?n.classList.contains(s.slice(1)):s.split(',').includes(n.tag));}
  querySelector(s){return this.querySelectorAll(s)[0];}
  button(label){return this.querySelectorAll('button').find(n=>n.textContent===label);}
}

function ui(t,{actor={},ping=false,rejectOnce=''}={}) {
  const body=new Element('body'),main=new Element('main'),calls=[],routes=[],notices=[],store=new Map();
  body.append(main);
  const document=Object.assign(new Element('document'),{body,createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:s=>s});
  document.append(body);
  const storage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
  const window=Object.assign(new Element('window'),{localStorage:storage});
  for(const [key,value] of Object.entries({Element,Node:Element,document,window,sessionStorage:storage})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const directory={
    resellers:[{id:'r1',name:'First partner'}],
    operators:[{id:'a1',role:'admin',name:'Manager'},{id:'a2',role:'admin',name:'Other admin'},{id:'o1',role:'reseller',reseller_id:'r1',name:'Partner operator'},{id:'o2',role:'reseller',reseller_id:'r2',name:'Unrelated operator'}],
    subscribers:[{id:'s1',username:'first-client',reseller_id:'r1'},{id:'s2',username:'other-client',reseller_id:'r2'}]
  };
  const ticket={id:'t1',reseller_id:'r1',title:'Connection help',description:'Check traffic',status:'open',priority:'medium',assignee_id:null,revision:3};
  const nases=[1,2].map(n=>({id:'nas'+n,name:'Server '+n,ip:'192.0.2.'+n,exporter_ip:'192.0.2.'+n,api_port:8443,api_user:'api',type:'linux',rate_profile:'filter-id',coa_port:3799,counters_enabled:true,ping_via_api:false,revision:String(n).repeat(64),metadata_revision:n}));
  nases[0].expired_pool_cidr='198.51.100.0/24';
  const status={supported:true,busy:false,can_sync:true,current_revision:'c'.repeat(64),applied_revision:'a'.repeat(64),pending:true,last_applied_at:null,job:null};
  async function api(path,{method='GET',body}={}){
    calls.push({path,method,body});
    if(path==='/reference/lookups')return directory;
    if(path==='/reference/resellers')return {items:directory.resellers};
    if(path==='/reference/customers')return {items:[{id:'c1',revision:5,name:'Sample',reseller_id:'r1',status:'active',users:[]}]};
    if(path==='/reference/addons')return {items:[{id:'plan',revision:2,name:'Bonus',price_cents:500,currency:'USD'}],
      schema:{name:{type:'string'},price_cents:{type:'integer',min:0,max:100000},primary_dns:{type:'ip'}}};
    if(path==='/nas/status'||path==='/nas/sync')return status;
    if(path==='/reference/nases')return {items:nases.map(row=>({...row})),summary:{nases:2},capabilities:{ping_via_api:ping}};
    if(method==='PATCH'&&path.startsWith('/reference/nases/')){
      const row=nases.find(n=>path.endsWith('/'+n.id));
      if(row.revision!==body.revision||row.metadata_revision!==body.metadata_revision)throw Object.assign(Error('Reload the NAS settings'),{status:409});
      if(row.id===rejectOnce){rejectOnce='';throw Error('Check this API port');}
      Object.assign(row,body,{metadata_revision:row.metadata_revision+1});
      return {nas:{...row},sync_required:'ip' in body};
    }
    if(method==='PATCH')return {...ticket,...body,revision:4};
    if(path.startsWith('/reference/tickets/'))return {items:[{...ticket,subscriber_id:'s1',assignee_id:'a1'}],statuses:['open','closed'],priorities:['low','medium'],counts:{}};
    if(path.startsWith('/reference/helpdesk/'))return {items:[ticket,{...ticket,id:'t2',title:'Claimed ticket',assignee_id:'a2'}],statuses:['open','closed'],priorities:['low','medium'],counts:{}};
    throw Error('Unexpected request '+path);
  }
  const pages=createReferencePages({actor:{id:'a1',role:'admin',...actor},settings:{},api,navigate:route=>routes.push(route),toast:text=>notices.push(text)});
  t.after(()=>pages.dispose());
  const render=async route=>{
    await pages.render(route,main);
    assert.doesNotMatch(main.textContent,/could not be loaded/);
  };
  return {render,main,body,calls,routes,notices,nases};
}

function cells(main,label){
  return main.querySelectorAll('.ae-cell').filter(c=>c.getAttribute('aria-label')?.startsWith(label+' · '));
}
function change(main,label,value,index=0){
  const cell=cells(main,label)[index];
  assert.ok(cell,'Missing editor for '+label);
  cell.click();
  const input=cell.querySelector('.ae-input');
  assert.ok(input,'Could not open '+label);
  if(input.type!=='checkbox'){input.value=value;input.oninput();}
  input.blur();
}

test('NAS table saves changed fields with both revisions, applies once and unlocks after refresh',async t=>{
  const {render,main,calls}=ui(t);
  await render('/nases');
  assert.equal(cells(main,'Ping through API').length,0);
  assert.equal(cells(main,'RADIUS secret').length,0);
  assert.equal(cells(main,'API password').length,0);
  change(main,'NAS address','192.0.2.21');
  change(main,'API port','9443');
  change(main,'Counters enabled',false);
  change(main,'NAS address','192.0.2.22',1);
  assert.equal(calls.some(c=>c.method==='PATCH'),false);
  await main.button('Save all changes').click();
  const updates=calls.filter(c=>c.method==='PATCH');
  assert.deepEqual(updates.map(c=>c.path),['/reference/nases/nas1','/reference/nases/nas2']);
  assert.deepEqual(updates[0].body,{revision:'1'.repeat(64),metadata_revision:1,ip:'192.0.2.21',api_port:9443,counters_enabled:false});
  assert.deepEqual(updates[1].body,{revision:'2'.repeat(64),metadata_revision:2,ip:'192.0.2.22'});
  assert.equal(calls.filter(c=>c.path==='/nas/sync').length,1);
  change(main,'NAS name','New name');
  await main.button('Save all changes').click();
  assert.equal(calls.filter(c=>c.path==='/nas/sync').length,1);
  assert.equal(calls.filter(c=>c.method==='PATCH').at(-1).body.metadata_revision,2);
});

test('NAS connector enables API ping; discard abandons the batch',async t=>{
  const {render,main,calls}=ui(t,{ping:true});
  await render('/nases');
  change(main,'Ping through API',true);
  change(main,'Shaper profile','dashboard-split');
  await main.button('Discard').click();
  assert.equal(main.button('Save all changes').disabled,true);
  assert.equal(calls.some(c=>c.method!=='GET'),false);
});

test('expired pool subnet can be set, preserved on unrelated edits and cleared without applying RADIUS clients',async t=>{
  const {render,main,calls,nases}=ui(t);
  const label='Expired subscriber subnet';
  await render('/nases');
  assert.deepEqual(cells(main,label).map(c=>c.textContent),['198.51.100.0/24','Disabled']);
  assert.match(cells(main,label)[0].title,/routing rules/);
  change(main,label,' 203.0.113.0/24 ',1);
  change(main,'API port','9090');
  await main.button('Save all changes').click();
  const updates=calls.filter(c=>c.method==='PATCH');
  assert.deepEqual(updates.map(c=>c.body),[
    {expired_pool_cidr:'203.0.113.0/24',revision:'2'.repeat(64),metadata_revision:2},
    {api_port:9090,revision:'1'.repeat(64),metadata_revision:1}
  ]);
  assert.deepEqual(nases.map(n=>n.expired_pool_cidr),['198.51.100.0/24','203.0.113.0/24']);
  change(main,label,'',1);
  await main.button('Save all changes').click();
  assert.deepEqual(calls.filter(c=>c.method==='PATCH').at(-1).body,{expired_pool_cidr:'',revision:'2'.repeat(64),metadata_revision:3});
  assert.equal(cells(main,label)[1].textContent,'Disabled');
  assert.equal(calls.some(c=>c.path==='/nas/sync'),false);
});

test('expired pool inline validation rejects invalid subnets and retains a stale draft without overwriting another edit',async t=>{
  const {render,main,calls,nases,notices}=ui(t);
  const label='Expired subscriber subnet';
  await render('/nases');
  change(main,label,'0.0.0.0/0');
  await main.button('Save all changes').click();
  assert.equal(calls.some(c=>c.method==='PATCH'),false);
  assert.match(notices.at(-1),/Enter an IPv4 subnet/);
  change(main,label,'203.0.113.0/24');
  nases[0].metadata_revision++;
  await main.button('Save all changes').click();
  assert.match(notices.at(-1),/Reload the NAS settings/);
  assert.equal(cells(main,label)[0].textContent,'203.0.113.0/24');
  assert.equal(nases[0].expired_pool_cidr,'198.51.100.0/24');
  assert.equal(calls.filter(c=>c.method==='PATCH').length,1);
  assert.equal(calls.some(c=>c.path==='/nas/sync'),false);
  await main.button('Discard').click();
});

test('a mixed NAS batch applies successful changes and retries only failed rows',async t=>{
  const {render,main,calls,notices}=ui(t,{rejectOnce:'nas2'});
  await render('/nases');
  change(main,'NAS address','192.0.2.21');
  change(main,'API port','9443',1);
  await main.button('Save all changes').click();
  assert.match(notices.at(-1),/Check this API port/);
  assert.equal(calls.filter(c=>c.path==='/nas/sync').length,1);
  change(main,'API port','9444',1);
  await main.button('Save all changes').click();
  const updated=calls.filter(c=>c.method==='PATCH');
  assert.deepEqual(updated.map(c=>c.path),['/reference/nases/nas1','/reference/nases/nas2','/reference/nases/nas2']);
  assert.deepEqual(updated[2].body,{api_port:9444,revision:'2'.repeat(64),metadata_revision:2});
  assert.equal(calls.filter(c=>c.path==='/nas/sync').length,1);
});

for(const route of ['/tickets/dashboard','/tickets/board']){
  test('admin saves only the ticket changes from '+route,async t=>{
    const {render,main,calls,routes}=ui(t);
    await render(route);
    change(main,'Assignee','o1');
    change(main,'Subscriber','');
    change(main,'Description','Checked traffic');
    await main.button('Save all changes').click();
    assert.deepEqual(calls.filter(c=>c.method==='PATCH'),[{path:'/reference/tickets/t1',method:'PATCH',body:{assignee_id:'o1',subscriber_id:null,description:'Checked traffic',revision:3}}]);
    assert.deepEqual(routes,[route]);
  });
}

test('admin ticket cells scope assignees and subscribers and can clear both links',async t=>{
  const {render,main,body,calls}=ui(t);
  await render('/tickets/dashboard');
  assert.match(main.textContent,/first-client/);
  assert.equal(main.button('Edit'),undefined);
  const assigneeCell=cells(main,'Assignee')[0],userCell=cells(main,'Subscriber')[0];
  assigneeCell.click();
  const assignee=assigneeCell.querySelector('.ae-input');
  assert.deepEqual(assignee.options.map(o=>o.value),['','a1','a2','o1']);
  assignee.value='';assignee.oninput();assignee.blur();
  userCell.click();
  const user=userCell.querySelector('.ae-input');
  assert.deepEqual(user.options.map(o=>o.value),['','s1']);
  assert.equal(user.options.find(o=>o.selected).value,'s1');
  user.value='';user.oninput();user.blur();
  await main.button('Save all changes').click();
  const updated=calls.find(c=>c.method==='PATCH');
  assert.equal(updated.path,'/reference/tickets/t1');
  assert.equal(updated.body.revision,3);
  assert.equal(updated.body.subscriber_id,null);
  assert.equal(updated.body.assignee_id,null);
  assert.ok(!('reseller_id' in updated.body));
});

test('new ticket follows the selected subscriber and clears incompatible choices on reseller change',async t=>{
  const {render,main,body}=ui(t);
  await render('/tickets/dashboard');
  main.button('New Ticket').emit('click');
  const controls=body.querySelector('form').controls,user=controls.get('subscriber_id'),owner=controls.get('reseller_id'),agent=controls.get('assignee_id');
  const allowed=()=>agent.options.filter(o=>!o.disabled).map(o=>o.value);
  assert.deepEqual(allowed(),['','a1','a2']);
  user.value='s2';user.emit('change');
  assert.deepEqual(allowed(),['','a1','a2','o2']);
  agent.value='o2';owner.value='r1';owner.emit('change');
  assert.equal(user.value,'');
  assert.equal(agent.value,'');
  assert.deepEqual(allowed(),['','a1','a2','o1']);
});

test('helpdesk limits assignments to staff, preserves claims and excludes subscriber links',async t=>{
  const {render,main,body}=ui(t);
  await render('/helpdesk/all');
  assert.equal(cells(main,'Assignee').length,1);
  assert.equal(cells(main,'Subscriber').length,0);
  assert.equal(main.button('Edit'),undefined);
  const assignee=cells(main,'Assignee')[0];
  assignee.click();
  assert.deepEqual(assignee.querySelector('.ae-input').options.map(o=>o.value),['','a1','a2']);
});

test('Escape ignores the change event on blur and restores the previous cell draft',async t=>{
  const {render,main,calls}=ui(t);
  await render('/customers');
  const cell=cells(main,'Customer name')[0];
  const cancel=value=>{
    cell.click();
    const input=cell.querySelector('.ae-input');
    input.value=value;input.oninput();
    input.blur=()=>{input.onchange?.();input.onblur();};
    input.onkeydown({key:'Escape',preventDefault(){},stopPropagation(){}});
  };
  cancel('Cancelled');
  assert.equal(cell.textContent,'Sample');
  assert.equal(main.button('Save all changes').disabled,true);
  change(main,'Customer name','Kept');
  cancel('Replaced');
  await main.button('Save all changes').click();
  assert.equal(calls.find(c=>c.method==='PATCH').body.name,'Kept');
});

test('customer edits keep login credentials separate and clear ownership with null',async t=>{
  const {render,main,calls}=ui(t);
  await render('/customers');
  assert.equal(main.button('Edit'),undefined);
  assert.equal(cells(main,'Portal password').length,0);
  change(main,'Reseller','');
  change(main,'Customer name','Sample customer');
  await main.button('Save all changes').click();
  assert.deepEqual(calls.filter(c=>c.method==='PATCH'),[{path:'/reference/customers/c1',method:'PATCH',body:{revision:5,reseller_id:null,name:'Sample customer'}}]);
});
test('schema-driven addon fields and the displayed price share one patch',async t=>{
  const {render,main,calls}=ui(t);
  await render('/addons');
  change(main,'Price','1.15');
  change(main,'Primary DNS','192.0.2.8');
  await main.button('Save all changes').click();
  assert.deepEqual(calls.filter(c=>c.method==='PATCH'),[{path:'/reference/addons/plan',method:'PATCH',body:{revision:2,price_cents:115,primary_dns:'192.0.2.8'}}]);
});

for(const actor of [{role:'reseller'},{role:'admin',read_only:true}]){
  test(actor.role+' without write privileges gets no admin editors or lookups',async t=>{
    const {render,main,calls}=ui(t,{actor});
    for(const route of ['/tickets/dashboard','/tickets/board','/helpdesk/all','/nases']){
      await render(route);
      assert.equal(main.button('Save all changes'),undefined);
      assert.equal(main.button('Claim'),undefined);
    }
    assert.ok(!calls.some(c=>c.path==='/reference/lookups'||c.path.includes('/nas')));
  });
}
