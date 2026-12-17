import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {renderLogSettings} from '../public/log-settings.js';

// Run the page's actual DOM handlers with synthetic settings and no live listener.
class Element {
  constructor(tag){
    this.tag=tag;this.children=[];this.events={};this.checked=false;this.value='';this.isConnected=true;
  }
  setAttribute(key,value){this[key]=key==='hidden'?true:value;}
  removeAttribute(key){delete this[key];}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  get textContent(){return this.children.map(node=>node instanceof Element?node.textContent:String(node)).join('');}
  set textContent(value){this.replaceChildren(value);}
  addEventListener(type,fn){this.events[type]=fn;}
  emit(type){return this.events[type]({target:this,preventDefault(){}});}
  click(){if(!this.disabled)return this.emit('click');}
  edit(value){
    if(this.type==='checkbox'){this.checked=value;this.emit('change');}
    else{this.value=String(value);this.emit('input');}
  }
  focus(){document.activeElement=this;}
  get all(){return this.children.filter(n=>n instanceof Element).flatMap(n=>[n,...n.all]);}
  button(text){return this.all.find(node=>node.tag==='button'&&node.textContent===text);}
  field(name){return this.all.find(node=>node.name===name);}
}
const admin={role:'admin'};
const stamp='2026-12-16T01:02:03.000Z';
const output=(syslog={},destinations={},radius={})=>({
  syslog:{enabled:true,port:5514,revision:3,state:'listening',error_code:null,retention_days:30,max_rows:100000000,
    received:10,accepted:7,rejected:1,dropped:2,last_received_at:stamp,nases:[{opaque:'NEVER_DISPLAY'}],
    volume:{ready:true,device:'/dev/test',path:'/srv/test/logs',free_bytes:3*2**30,total_bytes:10*2**30},...syslog},
  destinations:{enabled:true,retention_hours:24,available:true,partial:false,last_flush_at:stamp,last_packet_at:stamp,port:9555,...destinations},
  radius:{available:true,retention_days:7,interim_retention_hours:24,stored_events:399,dropped_events:0,...radius}
});

function fixture(t,respond=()=>output()){
  const main=new Element('main'),calls=[],prompts=[],opened=[];
  const document={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:s=>s};
  const window={confirm:message=>{prompts.push(message);return window.answer===true;}};
  for(const [key,value]of Object.entries({Node:Element,document,window})){
    const before=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>before?Object.defineProperty(globalThis,key,before):delete globalThis[key]);
  }
  const api=async(path,{method='GET',body}={})=>{
    const call={method,path,body};calls.push(call);
    return respond(call);
  };
  return {main,calls,prompts,opened,
    render:(actor=admin)=>renderLogSettings(main,{api,actor,openLogs:()=>opened.push(true)}),
    submit:()=>main.all.find(el=>el.tag==='form').emit('submit')};
}

test('only writable administrators load log settings and demo controls remain locked',async t=>{
  const {render,main,calls,submit}=fixture(t,()=>output({state:'demo',volume:null}));
  for(const actor of [null,{role:'reseller'},{...admin,read_only:true}]){
    await render(actor);
    assert.equal(main.field('port'),undefined);
    assert.equal(calls.length,0);
  }
  await render();
  assert.match(main.textContent,/Demo workspace · read only/);
  assert.equal(main.button('Save settings').disabled,true);
  for(const input of main.all.filter(node=>node.tag==='input'))assert.equal(input.disabled,true);
  await submit();
  assert.deepEqual(calls,[{path:'/security/log-settings',method:'GET',body:undefined}]);
});

test('displays only named status, drive capacity and read-only metrics for the three sources',async t=>{
  const {render,main,opened}=fixture(t,()=>output({message:'NEVER_DISPLAY'},{partial:true}));
  await render();
  assert.equal(main.button('Save settings').disabled,true);
  assert.match(main.textContent,/Listening.*10 received · 7 accepted · 1 rejected · 2 dropped/);
  assert.match(main.textContent,/Dedicated log driveReady.*\/srv\/test\/logs.*\/dev\/test.*3.0 GiB free of 10.0 GiB/);
  assert.match(main.textContent,/Partial coverage.*16 GiB.*does not affect billing or quotas/);
  assert.match(main.textContent,/UDP 9555 \(read-only here\).*Last valid flow batch 2026-12-16 01:02:03 UTC/);
  assert.match(main.textContent,/RADIUS operational logsAvailable.*7 days · Interim updates 24 hours.*399 stored · 0 dropped/);
  assert.doesNotMatch(main.textContent,/NEVER_DISPLAY/);
  assert.equal(main.all.filter(node=>node.tag==='input').length,5);
  await main.button('RADIUS Logs').click();
  assert.equal(opened.length,1);
});

test('receiver and drive warnings leave destination settings independent and never echo diagnostics',async t=>{
  let reason='not_mounted';
  const {render,main}=fixture(t,()=>output({state:'error',error_code:'NEVER_DISPLAY',
    volume:{ready:false,path:'/test/logs',reason,error:'NEVER_DISPLAY'}}));
  await render();
  assert.match(main.textContent,/Mount a dedicated local filesystem/);
  for(const [code,expected] of [['unsafe_permissions',/mode 0700/],['low_space',/2 GiB/],['unsupported',/ext4, XFS or Btrfs/],
    ['NEVER_DISPLAY',/Unable to verify/]]){
    reason=code;
    await main.button('Refresh').click();
    assert.match(main.textContent,expected);
    assert.doesNotMatch(main.textContent,/NEVER_DISPLAY/);
    assert.equal(main.field('destinations_enabled').disabled,false);
  }
});

test('invalid ports and retention periods focus the first error and never submit',async t=>{
  const {render,main,calls,prompts,submit}=fixture(t);
  await render();
  for(const [name,values] of [['port',['',513,515,1023,1645,1646,1812,1813,3799,9555,1024.5,65536]],
    ['retention_days',['',0,366,3.5]],['destinations_hours',['',0,169,1.1]]]){
    const input=main.field(name),initial=input.value;
    for(const value of values){
      input.edit(value);await submit();
      assert.equal(document.activeElement,input);
      assert.equal(input['aria-invalid'],'true');
      assert.equal(calls.length,1);
      assert.equal(prompts.length,0);
    }
    input.edit(initial);
    assert.equal(input['aria-invalid'],undefined);
  }
  assert.equal(main.button('Save settings').disabled,true);
});

test('one revision-checked save for the full draft, no confirmation on increases, no parallel writes',async t=>{
  let finish;
  const {render,main,calls,prompts,submit}=fixture(t,({method})=>method==='GET'?output():new Promise(resolve=>{finish=resolve;}));
  await render();
  main.field('port').edit(514);main.field('retention_days').edit(365);main.field('enabled').edit(false);
  main.field('destinations_enabled').edit(false);main.field('destinations_hours').edit(168);
  await main.button('Refresh').click();
  assert.equal(main.field('port').value,'514');
  const pending=submit();
  assert.equal(main.field('enabled').disabled,true);
  assert.equal(main.button('Refresh').disabled,true);
  await submit();
  assert.equal(calls.length,3);
  assert.deepEqual(calls.at(-1),{path:'/security/log-settings',method:'POST',body:{
    enabled:false,port:514,retention_days:365,destinations_enabled:false,destinations_hours:168,revision:3}});
  finish(output({enabled:false,state:'disabled',port:514,retention_days:365,revision:4},{enabled:false,retention_hours:168}));
  await pending;
  assert.equal(prompts.length,0);
  assert.match(main.textContent,/Settings saved/);
  assert.equal(main.button('Save settings').disabled,true);
});

test('reductions are confirmed at save, cancellation preserves the draft, approval applies only once',async t=>{
  const {render,main,calls,prompts,submit}=fixture(t,({method,body})=>method==='GET'?output():
    output({revision:body.revision+1,retention_days:body.retention_days},{retention_hours:body.destinations_hours}));
  await render();
  main.field('retention_days').edit(1);
  main.field('destinations_hours').edit(1);
  assert.equal(prompts.length,0);
  await submit();
  assert.equal(calls.length,1);
  assert.match(prompts[0],/PPPoE syslog from 30 days to 1 day.*NetFlow destinations from 24 hours to 1 hour.*permanently delete/s);
  assert.equal(main.field('retention_days').value,'1');
  window.answer=true;
  await submit();
  assert.equal(prompts.length,2);
  assert.equal(calls.at(-1).body.confirm_retention_reduction,true);
  main.field('port').edit(65535);
  await submit();
  assert.equal(calls.at(-1).body.revision,4);
  assert.equal(Object.hasOwn(calls.at(-1).body,'confirm_retention_reduction'),false);
  assert.equal(prompts.length,2);
});

test('stale saves preserve user edits and require review of new values before another write',async t=>{
  let latest=output();
  const {render,main,calls,prompts,submit}=fixture(t,({method,body})=>{
    if(method==='GET')return latest;
    if(body.revision===3){
      latest=output({revision:4,port:1024},{retention_hours:48});
      throw Object.assign(Error('NEVER_DISPLAY'),{status:409});
    }
    return output({revision:5,port:1024},{retention_hours:body.destinations_hours});
  });
  await render();
  main.field('destinations_hours').edit(36);await submit();
  assert.equal(main.button('Save settings').disabled,true);
  assert.equal(main.field('destinations_hours').value,'36');
  assert.doesNotMatch(main.textContent,/NEVER_DISPLAY/);
  await main.button('Reload settings').click();
  await main.button('Refresh').click();
  assert.equal(main.field('port').value,'1024');
  assert.equal(main.field('destinations_hours').value,'36');
  assert.equal(main.button('Save settings').disabled,true);
  main.button('Keep my edits').click();
  window.answer=true;await submit();
  assert.match(prompts[0],/NetFlow destinations from 48 hours to 36 hours/);
  assert.equal(calls.at(-1).body.revision,4);
  assert.equal(calls.at(-1).body.confirm_retention_reduction,true);
  assert.equal(calls.at(-1).body.port,1024);
});

test('refresh catches a changed revision and offers explicit discard without writing',async t=>{
  let next=output();
  const {render,main,calls}=fixture(t,()=>next);
  await render();
  main.field('port').edit(6000);
  next=output({port:6100,revision:4});
  await main.button('Refresh').click();
  assert.equal(main.field('port').value,'6000');
  main.button('Use saved settings').click();
  assert.equal(main.field('port').value,'6100');
  assert.equal(main.button('Save settings').disabled,true);
  assert.equal(calls.length,2);
});

test('invalid reads and uncertain writes are recoverable without losing edits or exposing raw errors',async t=>{
  let broken=true;
  const {render,main,calls,submit}=fixture(t,({method})=>{
    if(method==='POST')throw Error('NEVER_DISPLAY');
    return broken?output({state:'NEVER_DISPLAY'}):output();
  });
  await render();
  assert.match(main.textContent,/Could not load/);
  assert.equal(main.button('Save settings').disabled,true);
  broken=false;
  await main.button('Refresh').click();
  main.field('port').edit(6000);await submit();
  assert.match(main.textContent,/Save could not be confirmed/);
  broken=true;await main.button('Reload settings').click();
  assert.equal(main.button('Save settings').disabled,true);
  assert.equal(main.field('port').value,'6000');
  broken=false;await main.button('Refresh').click();
  assert.equal(main.button('Save settings').disabled,false);
  assert.equal(main.field('port').value,'6000');
  assert.doesNotMatch(main.textContent,/NEVER_DISPLAY/);
  assert.equal(calls.filter(call=>call.method==='POST').length,1);
});

test('a starting receiver gets one follow-up read and manual Refresh reports later bind errors',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let saved={};
  const {render,main,calls,submit}=fixture(t,({method})=>{
    if(method==='POST'){
      saved={port:6000,revision:4};
      return output({...saved,state:'starting'});
    }
    return output(saved);
  });
  await render();
  main.field('port').edit(6000);await submit();
  assert.match(main.textContent,/Starting/);
  t.mock.timers.tick(1000);await setImmediate();
  assert.match(main.textContent,/Listening.*UDP 6000/);
  t.mock.timers.tick(1000);await setImmediate();
  assert.deepEqual(calls.map(call=>call.method),['GET','POST','GET']);
  saved={...saved,state:'error',error_code:'port_in_use'};
  await main.button('Refresh').click();
  assert.match(main.textContent,/Another service is using this UDP port/);
});
