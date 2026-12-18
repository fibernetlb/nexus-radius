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
  replaceWith(next){next.parentElement=this.parentElement;this.parentElement.children.splice(this.parentElement.children.indexOf(this),1,next);}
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
  querySelectorAll(s){
    const attribute=/^([a-z]*)\[([^=]+)="([^"]+)"\]$/.exec(s);
    return [...this.tree()].filter(n=>attribute?(!attribute[1]||n.tag===attribute[1])&&n[attribute[2]]===attribute[3]:
      s.startsWith('.')?n.classList.contains(s.slice(1)):s.split(',').includes(n.tag));
  }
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
  for(const [key,value] of Object.entries({Element,Node:Element,document,window,sessionStorage:storage,location:{hostname:'192.0.2.10'}})){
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
      if(row.id===rejectOnce){rejectOnce='';throw Object.assign(Error('Check this API port'),{status:400});}
      const sync_required=row.ip!==body.ip;
      Object.assign(row,body,{metadata_revision:row.metadata_revision+1});
      return {nas:{...row},sync_required};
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

function openNas({main,body},index=0){
  const row=main.querySelector('tbody').querySelectorAll('tr')[index];
  row.button('Connection settings').emit('click');
  const dialog=body.querySelector('dialog');
  assert.ok(dialog?.open);
  const field=name=>dialog.querySelector('[name="'+name+'"]');
  const save=async()=>{dialog.querySelector('form').emit('submit');await setImmediate();};
  return {dialog,field,save};
}

test('NAS rows stay read-only and Actions opens the connection form with revision checks and one apply',async t=>{
  const view=ui(t),{main,body,calls}=view;
  await view.render('/nases');
  const table=main.querySelector('tbody');
  assert.equal(main.button('Save all changes'),undefined);
  assert.equal(main.button('Discard'),undefined);
  assert.equal(table.querySelectorAll('.ae-cell').length,0);
  assert.equal(table.querySelectorAll('input,select,textarea').length,0);
  assert.match(table.textContent,/Server 1/);
  assert.match(table.textContent,/192\.0\.2\.1/);
  assert.match(table.textContent,/Unavailable/);
  assert.match(table.textContent,/198\.51\.100\.0\/24/);
  assert.match(table.textContent,/Disabled/);
  for(const cell of table.querySelectorAll('td'))cell.emit('click');
  assert.equal(body.querySelector('dialog'),undefined);
  assert.equal(table.querySelectorAll('input,select,textarea').length,0);
  assert.equal(table.querySelectorAll('.rf-nas-menu-trigger').length,2);
  assert.equal(table.querySelectorAll('.rf-nas-delete-action').length,2);
  const {field,save}=openNas(view);
  assert.equal(field('ping_via_api').disabled,true);
  field('ip').value='192.0.2.21';
  field('api_port').value='9443';
  field('counters_enabled').checked=false;
  assert.equal(calls.some(c=>c.method!=='GET'),false);
  await save();
  const updates=calls.filter(c=>c.method==='PATCH');
  assert.deepEqual(updates.map(c=>c.path),['/reference/nases/nas1']);
  const {revision,metadata_revision,ip,api_port,counters_enabled}=updates[0].body;
  assert.deepEqual({revision,metadata_revision,ip,api_port,counters_enabled},
    {revision:'1'.repeat(64),metadata_revision:1,ip:'192.0.2.21',api_port:9443,counters_enabled:false});
  assert.equal(calls.filter(c=>c.path==='/nas/sync').length,1);
  const next=openNas(view);
  next.field('name').value='New name';
  await next.save();
  assert.equal(calls.filter(c=>c.path==='/nas/sync').length,1);
  assert.equal(calls.filter(c=>c.method==='PATCH').at(-1).body.metadata_revision,2);
});

test('NAS connector enables API ping in the form and Cancel abandons the changes',async t=>{
  const view=ui(t,{ping:true});
  await view.render('/nases');
  const {field,dialog}=openNas(view);
  assert.ok(!field('ping_via_api').disabled);
  field('ping_via_api').checked=true;
  field('rate_profile').value='dashboard-split';
  dialog.button('Cancel').emit('click');
  assert.equal(dialog.open,false);
  assert.equal(view.calls.some(c=>c.method!=='GET'),false);
  assert.equal(openNas(view).field('rate_profile').value,'filter-id');
});

test('the NAS dialog preserves unrelated subnets and clearing one pool requires no RADIUS apply',async t=>{
  const view=ui(t),{calls,nases}=view;
  await view.render('/nases');
  const second=openNas(view,1);
  assert.match(second.dialog.textContent,/routing rules/);
  second.field('expired_pool_cidr').value=' 203.0.113.0/24 ';
  await second.save();
  const first=openNas(view);
  first.field('api_port').value='9090';
  await first.save();
  const updates=calls.filter(c=>c.method==='PATCH');
  assert.equal(updates[0].body.expired_pool_cidr,'203.0.113.0/24');
  assert.equal(Object.hasOwn(updates[1].body,'expired_pool_cidr'),false);
  assert.deepEqual(nases.map(n=>n.expired_pool_cidr),['198.51.100.0/24','203.0.113.0/24']);
  const clear=openNas(view,1);
  clear.field('expired_pool_cidr').value='';
  await clear.save();
  const last=calls.filter(c=>c.method==='PATCH').at(-1);
  assert.equal(last.body.expired_pool_cidr,'');
  assert.equal(last.body.metadata_revision,3);
  assert.equal(calls.some(c=>c.path==='/nas/sync'),false);
});

test('NAS form rejects invalid subnets and keeps a stale draft without overwriting another edit',async t=>{
  const view=ui(t),{calls,nases}=view;
  await view.render('/nases');
  const {field,save,dialog}=openNas(view);
  field('expired_pool_cidr').value='0.0.0.0/0';
  await save();
  assert.equal(calls.some(c=>c.method==='PATCH'),false);
  assert.match(dialog.textContent,/Enter an IPv4 subnet/);
  field('expired_pool_cidr').value='203.0.113.0/24';
  nases[0].metadata_revision++;
  await save();
  assert.match(dialog.textContent,/NAS changed/);
  assert.equal(field('expired_pool_cidr').value,'203.0.113.0/24');
  assert.equal(nases[0].expired_pool_cidr,'198.51.100.0/24');
  assert.equal(calls.filter(c=>c.method==='PATCH').length,1);
  assert.equal(calls.some(c=>c.path==='/nas/sync'),false);
});

test('a failed NAS form save retries only the selected record',async t=>{
  const view=ui(t,{rejectOnce:'nas2'}),{calls}=view;
  await view.render('/nases');
  const {field,save,dialog}=openNas(view,1);
  field('api_port').value='9443';
  await save();
  assert.match(dialog.textContent,/Check the NAS address/);
  assert.equal(dialog.open,true);
  field('api_port').value='9444';
  await save();
  const updated=calls.filter(c=>c.method==='PATCH');
  assert.deepEqual(updated.map(c=>c.path),['/reference/nases/nas2','/reference/nases/nas2']);
  assert.equal(updated[1].body.api_port,9444);
  assert.equal(updated[1].body.metadata_revision,2);
  assert.equal(calls.filter(c=>c.path==='/nas/sync').length,0);
});

function recordForm({main,body},label='Edit'){
  assert.equal(main.button('Save all changes'),undefined);
  assert.equal(main.querySelectorAll('.ae-cell').length,0);
  main.button(label).emit('click');
  const dialog=body.querySelector('dialog');
  assert.ok(dialog?.open);
  const form=dialog.querySelector('form');
  return {dialog,control:name=>form.controls.get(name),save:async()=>{
    form.emit('submit');await setImmediate();
  }};
}

for(const route of ['/tickets/dashboard','/tickets/board']){
  test('admin saves only the ticket form changes from '+route,async t=>{
    const view=ui(t),{render,calls,routes}=view;
    await render(route);
    const {control,save}=recordForm(view);
    control('assignee_id').value='o1';
    control('subscriber_id').value='';
    control('description').value='Checked traffic';
    await save();
    assert.deepEqual(calls.filter(c=>c.method==='PATCH'),[{path:'/reference/tickets/t1',method:'PATCH',body:{assignee_id:'o1',subscriber_id:null,description:'Checked traffic',revision:3}}]);
    assert.deepEqual(routes,[route]);
  });
}

test('ticket form scopes assignees and subscribers and can clear both links',async t=>{
  const view=ui(t),{render,main,calls}=view;
  await render('/tickets/dashboard');
  assert.match(main.textContent,/first-client/);
  const {control,save}=recordForm(view),assignee=control('assignee_id'),user=control('subscriber_id');
  assert.deepEqual(assignee.options.map(o=>o.value),['','a1','a2','o1']);
  assert.deepEqual(user.options.map(o=>o.value),['','s1']);
  assert.equal(user.value,'s1');
  assignee.value='';user.value='';
  await save();
  const updated=calls.find(c=>c.method==='PATCH');
  assert.equal(updated.path,'/reference/tickets/t1');
  assert.deepEqual(updated.body,{revision:3,subscriber_id:null,assignee_id:null});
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

test('helpdesk limits assignment and hides edits for tickets held by another operator',async t=>{
  const view=ui(t),{render,main}=view;
  await render('/helpdesk/all');
  assert.equal(main.querySelectorAll('button').filter(button=>button.textContent==='Edit').length,1);
  assert.ok(main.button('Claim'));
  const {control}=recordForm(view);
  assert.equal(control('subscriber_id'),undefined);
  assert.deepEqual(control('assignee_id').options.map(o=>o.value),['','a1','a2']);
});

test('closing an edit discards changes and reopening loads the saved customer',async t=>{
  const view=ui(t),{render,calls}=view;
  await render('/customers');
  const first=recordForm(view);
  first.control('name').value='Cancelled';
  first.control('name').emit('input');
  first.dialog.close();
  const reopened=recordForm(view);
  assert.equal(reopened.control('name').value,'Sample');
  await reopened.save();
  assert.ok(!calls.some(c=>c.method==='PATCH'));
  reopened.control('name').value='Kept';
  await reopened.save();
  assert.deepEqual(calls.find(c=>c.method==='PATCH').body,{revision:5,name:'Kept'});
});

test('customer forms keep login credentials separate and clear ownership with null',async t=>{
  const view=ui(t),{render,calls,main}=view;
  await render('/customers');
  assert.ok(main.button('Portal login'));
  const {control,save}=recordForm(view);
  assert.equal(control('password'),undefined);
  assert.equal(control('portal_login'),undefined);
  control('reseller_id').value='';
  control('name').value='Sample customer';
  await save();
  assert.deepEqual(calls.filter(c=>c.method==='PATCH'),[{path:'/reference/customers/c1',method:'PATCH',body:{revision:5,reseller_id:null,name:'Sample customer'}}]);
});
test('schema-driven addon form fields and displayed price share one patch',async t=>{
  const view=ui(t),{render,calls}=view;
  await render('/addons');
  const {control,save}=recordForm(view);
  control('price_cents').value='1.15';
  control('primary_dns').value='192.0.2.8';
  await save();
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
