import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createRadiusLogs} from '../public/radius-logs.js';
import {createReferencePages} from '../public/reference-pages.js';

// Run the same DOM handlers used by both dashboards. No server or UDP listener.
class Element {
  constructor(tag){
    this.tag=tag;this.children=[];this.events={};this.style={};
    this.isConnected=true;this.value='';this.checked=false;this.hidden=false;
    this.classList={add:()=>{},toggle:()=>{}};
  }
  setAttribute(key,value){this[key]=key==='hidden'?true:value;}
  removeAttribute(key){delete this[key];}
  append(...nodes){for(const node of nodes){if(node instanceof Element)node.parent=this;this.children.push(node);}}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  remove(){this.parent.children=this.parent.children.filter(c=>c!==this);}
  get textContent(){return this.children.map(c=>c.textContent??String(c)).join('');}
  set textContent(value){this.replaceChildren(value);}
  addEventListener(type,fn){this.events[type]=fn;}
  removeEventListener(type){delete this.events[type];}
  emit(type,extra={}){return this.events[type]?.({target:this,currentTarget:this,preventDefault(){},...extra});}
  click(){if(!this.disabled)return this.emit('click');}
  focus(){document.activeElement=this;}
  get all(){return this.children.filter(c=>c instanceof Element).flatMap(c=>[c,...c.all]);}
  querySelector(tag){return this.all.find(el=>el.tag===tag);}
  button(name){return this.all.find(el=>el.tag==='button'&&(el.textContent===name||el['aria-label']===name));}
  named(name){return this.all.find(el=>el.name===name||el['aria-label']===name);}
}
const admin={id:'operator',role:'admin'};
const syslog='/security/pppoe-syslog';
const category='category=pppoe-syslog';
const stamp='2026-12-15T01:02:03.000Z';
const event={
  id:1,received_at:stamp,nas_id:'lab',nas_name:'Synthetic NAS',source_ip:'192.0.2.10',facility:3,severity:4,
  hostname:'lab.local',app:'accel-pppd',reported_at:null,kind:'auth_failure',username:'test+user@example.net',
  mac_address:'02:00:00:00:00:01',framed_ip:'192.0.2.20',interface:'ppp12',session_id:'abcd1234',
  reason:'credential_mismatch',download_bytes:0,upload_bytes:234,duration_seconds:null,
  raw:'NEVER_DISPLAY_BODY',message:'NEVER_DISPLAY_MESSAGE',details:{opaque:'NEVER_DISPLAY_SECRET'}
};
function response(status={},items=[],params={}){
  return {status:{enabled:true,port:5514,revision:0,state:'listening',error_code:null,
    received:0,accepted:0,rejected:0,dropped:0,last_received_at:null,retention_days:7,max_rows:40000,
    nases:[{id:'lab',name:'Synthetic NAS',ip:'192.0.2.10'}],...status},
    items,page:1,page_size:50,total:items.length,...params};
}
function fixture(t,respond=()=>response(),actor=admin,style='clearline'){
  const main=new Element('main'),calls=[],document=new Element('document');
  Object.assign(document,{createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:s=>s});
  for(const [key,value]of Object.entries({Node:Element,Element,document})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const api=async(path,{method='GET',body}={})=>{
    const url=new URL(path,'http://local.invalid');
    const call={path:url.pathname,query:Object.fromEntries(url.searchParams),method,body};
    calls.push(call);
    if(call.path==='/reference/radius-logs')return {items:[],total:0,page:1,page_size:50,coverage:{available:true},generated_at:stamp,from:stamp,to:stamp,snapshot:0};
    if(call.path==='/reference/radius-logs/native')return {events:[],observed_at:stamp,coverage:{file:'available',journal:'available',maximum_events:100,sanitized:true}};
    if(call.path==='/reference/users/sub')return {user:{id:'sub',username:event.username},tabs:{logs:{items:[]}}};
    return respond(call);
  };
  const view=createRadiusLogs({api,actor,style});
  const render=(search=category)=>view.render(main,new URLSearchParams(search));
  t.after(view.destroy);
  return {main,api,calls,render,view,panel:()=>main.all.find(el=>el.className==='pppoe-syslog')};
}

for(const style of ['clearline','reference'])test(style+' shares the keyboard tab, pausing application events and hiding their actions',async t=>{
  const {main,calls,render,panel}=fixture(t,undefined,admin,style);
  await render('');
  assert.equal(calls.some(call=>call.path===syslog),false);
  const tab=main.button('PPPoE syslog'),tabbar=tab.parent;
  tabbar.emit('keydown',{target:main.button('All'),key:'End'});
  await setImmediate();
  assert.equal(tab['aria-selected'],'true');
  assert.equal(tab['aria-controls'],panel().id);
  assert.equal(panel()['aria-labelledby'],tab.id);
  assert.equal(panel().hidden,false);
  assert.equal(main.button('Download logs').parent.hidden,true);
  assert.equal(main.named('Recent daemon events').hidden,true);
  assert.deepEqual(calls.at(-1).query,{page:'1'});
  assert.match(panel().textContent,/Listening.*UDP 5514/);
  assert.match(panel().textContent,/Waiting for PPPoE events/);
  assert.match(panel().textContent,/trusted network.*source IP.*NetFlow/);
  tabbar.emit('keydown',{target:tab,key:'Home'});
  await setImmediate();
  assert.equal(panel().hidden,true);
  assert.equal(main.button('Download logs').parent.hidden,false);
  assert.equal(main.named('Recent daemon events').hidden,false);
  assert.equal(calls.at(-2).query.category,'all');
});

test('read-only operators and resellers cannot mount the receiver or request logs',async t=>{
  const {api,main,calls}=fixture(t);
  for(const actor of [{role:'reseller'},{...admin,read_only:true}]){
    const view=createRadiusLogs({api,actor});
    await view.render(main,new URLSearchParams(category));
    assert.equal(main.button('PPPoE syslog'),undefined);
    assert.equal(calls.length,0);
    view.destroy();
  }
});

test('subscriber Logs opens an exact username search in the Reference dashboard for administrators only',async t=>{
  const {main,api,calls}=fixture(t);
  for(const actor of [{role:'reseller'},{...admin,read_only:true},admin]){
    const pages=createReferencePages({api,actor,settings:{},navigate:path=>pages.render(path,main)});
    await pages.render('/users/edit/sub?tab=logs',main);
    const button=main.button('PPPoE logs');
    if(actor!==admin)assert.equal(button,undefined);
    else{
      await button.click();
      assert.equal(calls.at(-1).path,syslog);
      assert.deepEqual(calls.at(-1).query,{username:event.username,page:'1'});
      assert.equal(main.named('username').value,event.username);
    }
    pages.dispose();
  }
});

test('event details use structured fields, UTC times and fixed reasons without raw data',async t=>{
  const {render,panel}=fixture(t,()=>response({received:5,accepted:2,dropped:1,rejected:2,last_received_at:stamp},
    [event,{...event,id:2,username:null,reason:'NEVER_DISPLAY_UNRECOGNIZED'}]));
  await render();
  const body=panel();
  assert.match(body.textContent,/5 received · 2 accepted · 2 rejected · 1 dropped/);
  assert.match(body.textContent,/Last received 2026-12-15 01:02:03 UTC/);
  assert.match(body.textContent,/Password verification failed/);
  assert.match(body.textContent,/02:00:00:00:00:01/);
  assert.doesNotMatch(body.textContent,/NEVER_DISPLAY/);
  const toggle=body.button('Details for Authentication failed at 2026-12-15 01:02:03 UTC');
  const details=body.all.find(node=>node.id===toggle['aria-controls']);
  assert.equal(details.hidden,true);
  toggle.click();
  assert.equal(toggle['aria-expanded'],'true');
  assert.equal(details.hidden,false);
  assert.match(details.textContent,/Session IDabcd1234/);
  assert.match(details.textContent,/Subscriber download \(bytes\)0Subscriber upload \(bytes\)234/);
  toggle.click();
  assert.equal(details.hidden,true);
});

test('filters, username shortcut, paging, refresh and clear send bounded requests',async t=>{
  const {main,calls,render,panel}=fixture(t,call=>response({},[event],{page:+call.query.page,page_size:1,total:2}));
  await render();
  const body=panel();
  body.named('nas_id').value='lab';body.named('kind').value='auth_failure';body.named('day').value='2026-12-15';
  await body.named('Filter PPPoE syslog').emit('submit');
  const selected={day:'2026-12-15',kind:'auth_failure',nas_id:'lab'};
  assert.deepEqual(calls.at(-1).query,{...selected,page:'1'});
  await body.button('Next').click();
  assert.deepEqual(calls.at(-1).query,{...selected,page:'2'});
  assert.equal(body.button('Next').disabled,true);
  await body.button(event.username).click();
  assert.deepEqual(calls.at(-1).query,{...selected,username:event.username,page:'1'});
  assert.equal(body.button('Previous').disabled,true);
  await main.button('Refresh PPPoE syslog').click();
  assert.deepEqual(calls.at(-1).query,calls.at(-2).query);
  await body.button('Clear').click();
  assert.deepEqual(calls.at(-1).query,{page:'1'});
  assert.ok(calls.every(call=>call.path===syslog&&call.method==='GET'));
});

test('paging recovers when older events expire between reads',async t=>{
  let pruned=false;
  const {calls,render,panel}=fixture(t,({query})=>{
    if(query.page==='2')pruned=true;
    return response({},query.page==='2'?[]:[event],{page:+query.page,page_size:1,total:pruned?1:2});
  });
  await render();
  await panel().button('Next').click();
  assert.deepEqual(calls.map(call=>call.query.page),['1','2','1']);
  assert.match(panel().textContent,/Page 1 of 1/);
  assert.equal(panel().button('Next').disabled,true);
});

test('settings validate ports, preserve drafts, check revisions and confirm startup with a follow-up read',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let status={enabled:false,state:'disabled'};
  const {main,calls,render,panel}=fixture(t,call=>{
    if(call.method==='POST'){
      status={enabled:true,port:514,revision:1,state:'listening'};
      return {status:response({...status,state:'starting'}).status};
    }
    return response(status);
  });
  await render();
  const body=panel(),port=body.named('port'),enabled=body.named('enabled'),form=body.named('PPPoE syslog receiver');
  assert.match(body.textContent,/Receiver disabled/);
  enabled.checked=true;enabled.emit('change');
  for(const n of [100,1023,1812,3799,65536]){
    port.value=String(n);port.emit('input');await form.emit('submit');
    assert.match(body.textContent,/outside RADIUS and NetFlow/);
  }
  assert.equal(calls.length,1);
  port.value='514';port.emit('input');
  await main.button('Refresh PPPoE syslog').click();
  assert.equal(port.value,'514');
  assert.equal(enabled.checked,true);
  await form.emit('submit');
  assert.deepEqual(calls.at(-1),{path:syslog,method:'POST',query:{},body:{enabled:true,port:514,revision:0}});
  assert.match(body.textContent,/Starting/);
  t.mock.timers.tick(1000);await setImmediate();
  assert.equal(calls.at(-1).method,'GET');
  assert.match(body.textContent,/ListeningUDP 514/);
  assert.equal(body.button('Save settings').disabled,true);
});

test('stale writes keep the draft until the operator reloads settings',async t=>{
  let status={};
  const {calls,render,panel}=fixture(t,call=>{
    if(call.method==='POST'){
      status={port:5515,revision:1};
      throw Object.assign(new Error('NEVER_DISPLAY'),{status:409});
    }
    return response(status);
  });
  await render();
  const body=panel(),port=body.named('port');
  port.value='5000';port.emit('input');
  await body.named('PPPoE syslog receiver').emit('submit');
  assert.equal(port.value,'5000');
  assert.equal(body.button('Save settings').disabled,true);
  assert.match(body.textContent,/settings changed/);
  assert.doesNotMatch(body.textContent,/NEVER_DISPLAY/);
  await body.button('Reload settings').click();
  assert.equal(port.value,'5515');
  assert.equal(calls.filter(call=>call.method==='POST').length,1);
});

test('demo settings are locked, load errors are recoverable, receiver errors reveal no server detail',async t=>{
  let attempt=0;
  const {main,render,panel}=fixture(t,()=>{
    if(!attempt++)throw new Error('NEVER_DISPLAY');
    if(attempt===2)return response({state:'demo',enabled:false});
    return response({state:'error',error_code:'port_in_use',error:'NEVER_DISPLAY'});
  });
  await render();
  assert.match(panel().textContent,/could not be loaded/);
  await panel().button('Try again').click();
  for(const name of ['enabled','port'])assert.equal(panel().named(name).disabled,true);
  assert.equal(panel().button('Save settings').disabled,true);
  await main.button('Refresh PPPoE syslog').click();
  assert.match(panel().textContent,/Another service is using this UDP port/);
  assert.doesNotMatch(panel().textContent,/NEVER_DISPLAY/);
});

test('dedicated volume readiness explains why events cannot be stored on the system disk',async t=>{
  const {render,panel}=fixture(t,()=>response({state:'error',error_code:'storage_unavailable',
    volume:{ready:false,reason:'not_mounted',path:'/var/lib/accel-radius/logs'}}));
  await render();
  assert.match(panel().textContent,/Waiting for log storage/);
  assert.match(panel().textContent,/Waiting for a dedicated filesystem/);
  assert.match(panel().textContent,/\/var\/lib\/accel-radius\/logs/);
});

test('destroy prevents pending reads from writing to the old view',async t=>{
  const {promise,resolve}=Promise.withResolvers();
  const {render,panel,view}=fixture(t,()=>promise);
  const pending=render();
  view.destroy();
  resolve(response({},[event]));
  await pending;
  assert.doesNotMatch(panel().textContent,/abcd1234/);
});
