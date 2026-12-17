import test from 'node:test';
import assert from 'node:assert/strict';
import {createReferencePages} from '../public/reference-pages.js';
import {REFERENCE_NAVIGATION} from '../public/reference-layout.js';

// Render the real subscriber tabs against synthetic, already-scoped data.
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.events={};this.style={};this.isConnected=true;}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  get textContent(){return this.children.map(value=>value?.textContent??String(value)).join('');}
  set textContent(value){this.replaceChildren(value);}
  setAttribute(key,value){this[key]=value;}
  removeAttribute(key){delete this[key];}
  addEventListener(key,fn){this.events[key]=fn;}
  emit(key){return this.events[key]({target:this,preventDefault(){}});}
  all(tag){return this.children.filter(node=>node instanceof Element).flatMap(node=>node.tag===tag?[node]:node.all(tag));}
}

function fixture(t,{daily=[],counters=[],actor={role:'admin'},destinations}={}){
  const main=new Element('main'),calls=[],routes=[];
  const globals={Element,Node:Element,document:{createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:s=>s}};
  for(const [key,value] of Object.entries(globals)){
    const before=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>before?Object.defineProperty(globalThis,key,before):delete globalThis[key]);
  }
  const api=async (path,{method='GET',body}={})=>{
    calls.push([method,path]);
    if(path.startsWith('/security/flow-destinations')){
      assert.equal(method,'GET');assert.equal(body,undefined);
      return destinations?.(Object.fromEntries(new URL(path,'http://example.test').searchParams));
    }
    return {user:{id:'sub',username:'demo+lab@example.org'},tabs:{overview:{invoices:{},sessions:[]},quota:{daily},counters:{items:counters,limit:1000},logs:{items:[]}}};
  };
  const pages=createReferencePages({actor:{id:'operator',...actor},settings:{},api,navigate:path=>routes.push(path),toast:()=>{}});
  t.after(()=>pages.dispose());
  return {main,routes,calls,render:tab=>pages.render('/users/edit/sub?tab='+tab,main),open:path=>pages.render(path,main)};
}

const today={day:'2026-12-17',download_bytes:800,upload_bytes:200,chargeable_bytes:750,bypass_bytes:250};
const earlier={day:'2026-12-15',download_bytes:null,upload_bytes:null,chargeable_bytes:0,bypass_bytes:8};
const counter=(name,row=today)=>({...row,counter_id:name,counter_name:name});
const cells=main=>main.all('tbody')[0].all('tr').map(row=>row.all('td').map(cell=>cell.textContent));
const control=(main,label)=>main.all('button').find(button=>button.textContent===label);

test('Reference navigation exposes the Log Settings route beside RADIUS Logs only for administrators',async t=>{
  const entries=REFERENCE_NAVIGATION.flatMap(section=>section.items);
  const row=entries[entries.findIndex(item=>item.path==='/radius-logs')+1];
  assert.equal(row.label,'Log Settings');assert.equal(row.adminOnly,true);
  for(const actor of [{role:'reseller'},{role:'admin',read_only:true},{role:'admin'}]){
    const {main,calls,open}=fixture(t,{actor});
    await open(row.path);
    if(actor.role==='admin'&&!actor.read_only){
      assert.deepEqual(calls,[['GET','/security/log-settings']]);
      assert.ok(control(main,'Save settings'));
    }else{
      assert.equal(calls.length,0);
      assert.match(main.textContent,/administrator access/);
    }
  }
});

const flow={remote_ip:'192.0.2.1',protocol:6,remote_port:443,download_bytes:34200,upload_bytes:328,flows:8,last_seen:null};
const hours=Array.from({length:24},(_,i)=>new Date(Date.UTC(2026,11,17,15-i)).toISOString().slice(0,13));
const current={hour:hours[0],hours,items:[flow],total:1,page:1,page_size:100,available:true,partial:false,last_flush_at:'2026-12-17T15:13:15.000Z'};

test('destination history follows the configured time window even when new collection is off',async t=>{
  const {main,render}=fixture(t,{destinations:()=>({...current,enabled:false,hours:hours.slice(0,6)})});
  await render('destinations');
  assert.match(main.textContent,/Last 6 hours \(UTC\)/);
  assert.match(main.textContent,/Collection is off/);
  assert.doesNotMatch(main.textContent,/Last 24 hours/);
  assert.equal(main.all('option').length,6);
  assert.equal(cells(main)[0][0],flow.remote_ip);
});

test('hourly destinations show only attributed server records with UTC labels and no write controls',async t=>{
  const {main,render,calls}=fixture(t,{destinations:()=>({...current,total:3,partial:true,items:[flow,
    {...flow,protocol:17,remote_port:53,last_seen:'2026-12-17T15:10:08.000Z'},{...flow,protocol:null,remote_port:null}]})});
  await render('destinations');
  assert.deepEqual(calls,[['GET','/reference/users/sub'],['GET','/security/flow-destinations?subscriber_id=sub']]);
  assert.match(main.textContent,/Last 24 hours \(UTC\)/);
  assert.match(main.textContent,/Partial data/);
  assert.match(main.textContent,/Last update 2026-12-17 15:13:15 UTC/);
  assert.equal(main.all('select').length,1);
  assert.deepEqual(main.all('option').map(o=>o.value),['',...hours.slice(1)]);
  assert.doesNotMatch(main.textContent,/Start 15 min|Stop & clear|Rows per page/);
  assert.deepEqual(cells(main)[0],[flow.remote_ip,'TCP','443','34.2 KB','328 B','8','—']);
  assert.deepEqual(cells(main)[1].slice(1,3),['UDP','53']);
  assert.equal(cells(main)[1].at(-1),'2026-12-17 15:10:08');
  assert.deepEqual(cells(main)[2].slice(1,3),['—','—']);
});

for(const actor of [{role:'admin',read_only:true},{role:'reseller'}]){
  test('destination tab and deep link are unavailable to '+JSON.stringify(actor),async t=>{
    const {main,render,calls}=fixture(t,{actor});
    await render('destinations');
    assert.equal(control(main,'Destinations'),undefined);
    assert.match(main.textContent,/Usage & billing/);
    assert.deepEqual(calls,[['GET','/reference/users/sub']]);
  });
}

test('historical hours, remote IP and port searches, and paging use the same subscriber on the server',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const queries=[];
  const {main,render,calls}=fixture(t,{destinations:query=>{
    queries.push(query);
    return {...current,hour:query.hour??current.hour,total:101,page:Number(query.page??1),
      items:Array.from({length:query.page?1:100},(_,i)=>({...flow,remote_ip:'2001:db8::'+i}))};
  }});
  await render('destinations');
  assert.equal(cells(main).length,100);
  assert.equal(control(main,'Previous').disabled,true);
  await control(main,'Next').emit('click');
  assert.deepEqual(queries.at(-1),{subscriber_id:'sub',page:'2'});
  assert.match(main.textContent,/Page 2 of 2/);
  assert.equal(control(main,'Next').disabled,true);
  await control(main,'Previous').emit('click');
  const selector=main.all('select')[0],input=main.all('input')[0],form=main.all('form')[0];
  selector.value=hours[1];await selector.emit('change');
  assert.deepEqual(queries.at(-1),{subscriber_id:'sub',hour:hours[1]});
  input.value='  2001:db8:: ';await form.emit('submit');
  await control(main,'Next').emit('click');
  assert.deepEqual(queries.at(-1),{subscriber_id:'sub',hour:hours[1],search:'2001:db8::',page:'2'});
  input.value='443';await form.emit('submit');
  assert.deepEqual(queries.at(-1),{subscriber_id:'sub',hour:hours[1],search:'443'});
  await control(main,'Clear').emit('click');
  assert.deepEqual(queries.at(-1),{subscriber_id:'sub',hour:hours[1]});
  const before=queries.length;
  t.mock.timers.tick(30000);
  assert.equal(queries.length,before);
  await control(main,'Refresh').emit('click');
  assert.equal(queries.length,before+1);
  assert.ok(calls.every(([method])=>method==='GET'));
});

test('current hour follows the UTC rollover and ignores an outstanding response after leaving',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let count=0,resolve;
  const next='2026-12-17T16',latest={...current,hour:next,hours:[next,...hours.slice(0,-1)]};
  const {main,render}=fixture(t,{destinations:()=>++count===1?current:count===2?latest:new Promise(done=>{resolve=done;})});
  await render('destinations');
  t.mock.timers.tick(9999);assert.equal(count,1);
  t.mock.timers.tick(1);await new Promise(done=>setImmediate(done));
  assert.match(main.textContent,/New hour · 2026-12-17 16:00 UTC/);
  t.mock.timers.tick(10000);assert.equal(count,3);
  control(main,'Counters').emit('click');
  resolve(latest);
  await new Promise(done=>setImmediate(done));
  t.mock.timers.tick(30000);
  assert.equal(count,3);
  assert.match(main.textContent,/No NetFlow measurements/);
  assert.doesNotMatch(main.textContent,/192\.0\.2\.1/);
});

test('new hour selection wins over a stale refresh and unavailable hours remain distinct from empty ones',async t=>{
  let count=0,resolve;
  const {main,render}=fixture(t,{destinations:query=>{
    if(++count===2)return new Promise(done=>{resolve=done;});
    return {...current,items:[],total:0,hour:query.hour??current.hour,available:!query.hour};
  }});
  await render('destinations');
  assert.match(main.textContent,/No NetFlow destinations recorded/);
  const old=control(main,'Refresh').emit('click'),selector=main.all('select')[0];
  selector.value=hours[3];await selector.emit('change');
  resolve(current);await old;
  assert.match(main.textContent,/Destination history is unavailable/);
  assert.equal(main.all('table').length,0);
});

test('category overlap does not inflate daily usage, and changing days needs no more requests',async t=>{
  const {main,render,calls}=fixture(t,{daily:[earlier,today],counters:[counter('Media'),counter('Local')]});
  await render('counters');
  const day=main.all('select').find(node=>node['aria-label']==='Usage day');
  assert.deepEqual(day.children.map(o=>o.value),[today.day,earlier.day]);
  const values=['1 KB','800 B','200 B','750 B','250 B'];
  assert.deepEqual(cells(main),[['All traffic',...values],['Media',...values],['Local',...values]]);
  assert.match(main.textContent,/may overlap/);
  day.value=earlier.day;day.emit('change');
  assert.deepEqual(cells(main),[['All traffic','8 B','—','—','0 B','8 B']]);
  assert.match(main.textContent,/download or upload measurement is unavailable/);
  assert.match(main.textContent,/No service counters recorded/);
  assert.deepEqual(calls,[['GET','/reference/users/sub']]);
});

test('a full counter response marks the oldest day as possibly partial and avoids false zeroes',async t=>{
  const counters=Array.from({length:1000},(_,i)=>counter('Counter '+i));
  const {main,render}=fixture(t,{daily:[earlier],counters});
  await render('counters');
  assert.match(main.textContent,/daily total is outside/);
  assert.match(main.textContent,/2026-12-17 may be incomplete/);
  assert.equal(cells(main)[0][0],'Counter 0');
  const day=main.all('select').find(node=>node['aria-label']==='Usage day');
  day.value=earlier.day;day.emit('change');
  assert.match(main.textContent,/Earlier days have no category details/);
  assert.doesNotMatch(main.textContent,/No service counters recorded/);
});

test('a subscriber with no flow history has no synthetic days or categories',async t=>{
  const {main,render}=fixture(t);
  await render('counters');
  assert.match(main.textContent,/No NetFlow measurements/);
  assert.equal(main.all('select').length,0);
  assert.equal(main.all('table').length,0);
});

for(const actor of [{role:'admin'},{role:'admin',read_only:true},{role:'reseller'}]){
  test('PPPoE username shortcut respects '+JSON.stringify(actor),async t=>{
    const {main,render,routes,calls}=fixture(t,{actor});
    await render('logs');
    const action=main.all('button').find(node=>node.textContent==='PPPoE logs');
    if(actor.role==='admin'&&!actor.read_only){
      assert.match(main.textContent,/exact username/);
      action.emit('click');
      assert.deepEqual(routes,['/radius-logs?category=pppoe-syslog&username=demo%2Blab%40example.org']);
    }else assert.equal(action,undefined);
    assert.deepEqual(calls,[['GET','/reference/users/sub']]);
  });
}
