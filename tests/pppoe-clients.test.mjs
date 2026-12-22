import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from '../src/service.mjs';
import {sessionSource,localAddresses} from '../src/pppoe-directory.mjs';
import {normalizeTrafficSources,normalizeLiveTrafficSnapshot} from '../src/live-traffic-client.mjs';
import {createTrafficWatch,trafficInterval,createOnlineUsersPoller,onlineTrafficStateLabel,trafficRateView} from '../public/online-traffic.js';
import {clientRates,clientSampleWindow,startingCounters} from '../public/pppoe-clients.js';

const makeSources=()=>({instances:Array.from({length:38},(_,i)=>({instance:i+1,target:'192.0.2.20',local_known:true,local:i===0?[{sid:'abc',username:'alice'}]:[]}))});
const time=Date.parse('2034-11-02T00:00:00Z'),stamp=new Date(time).toISOString();
const reading=(i=1)=>({instance:i,sid:'abc',username:'alice',ifname:'ppp'+i,ifindex:i,ip:'192.0.2.'+i,download_bps:12300,upload_bps:0,interval_seconds:1,observed_at:stamp});
const fixture=()=>({configured:true,host:'192.0.2.15',port:8443,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',has_credentials:true,interval_seconds:1,instances_ok:38,observed_at:stamp,items:[reading(),reading(2)]});

test('only transient first-poll states can start the bounded NAS warmup',()=>{
 for(const status of ['unreachable','stale','connecting']){
  assert.ok(startingCounters(status,0));assert.ok(startingCounters(status,3999));
  assert.equal(startingCounters(status,4000),false);
  assert.equal(startingCounters(status,Infinity),false);
 }
 for(const status of ['credentials_required','authentication_failed','disabled','nas_disabled','protocol_error','live']){
  assert.equal(startingCounters(status,1),false);
 }
});
test('NAS expiry ignores browser clock skew and allows only the remaining measured lifetime',t=>{
 const frame={observed_at:stamp,server_time:new Date(time+2300).toISOString(),processing_ms:330};
 for(const skew of [-90000,90000]){
  t.mock.method(Date,'now',()=>time+skew);
  const window=clientSampleWindow(frame,1000,1400);
  assert.deepEqual(window,{observed:time,expires:3030});
  assert.equal(clientSampleWindow(frame,1900,2000,window).expires,3030);
  assert.equal(clientSampleWindow(frame,3000,3030,window),null);
  t.mock.restoreAll();
 }
 assert.equal(clientSampleWindow({...frame,server_time:new Date(time-1).toISOString()},1000,1400),null);
 assert.equal(clientSampleWindow({...frame,server_time:'bad'},1000,1400),null);
 assert.equal(clientSampleWindow({...frame,server_time:new Date(time+4000).toISOString()},1000,1400),null);
 assert.equal(clientSampleWindow(frame,1000,3030),null);
 t.mock.method(Date,'now',()=>time+2500);
 assert.equal(clientSampleWindow({observed_at:stamp},1000,1400).expires,2900);
});
test('a local marker requires the same instance, session and username, independently of the instance target',()=>{
 const sources=normalizeTrafficSources(makeSources()),local=new Set(['192.0.2.20']);
 assert.deepEqual(sessionSource(reading(),sources[0],local),{source:'pppoe_local',target:null});
 assert.equal(sessionSource({...reading(),username:'different'},sources[0],local).source,'conflict');
 assert.equal(sessionSource(reading(2),sources[1],local).source,'unverified');
 assert.equal(sessionSource(reading(2),sources[1],local,true).source,'this_radius');
 assert.equal(sessionSource(reading(2),sources[1],new Set(['192.0.2.21'])).source,'other_radius');
 assert.equal(sessionSource(reading(2),sources[1],new Set()).source,'unverified');
 assert.equal(sessionSource(reading(2),{...sources[1],target:null},local).source,'unverified');
 for(const source of [undefined,{...sources[1],localKnown:false}])assert.equal(sessionSource(reading(2),source,local).source,'unavailable');
});
test('restricted address families can use the kernel selected local source without a datagram',async()=>{
 const restricted=()=>{throw Error('Restricted address families');};
 assert.deepEqual(await localAddresses('127.0.0.1',restricted),new Set(['127.0.0.1']));
 assert.equal((await localAddresses('invalid',restricted)).size,0);
});
test('source and measurement boundaries reject invalid targets, duplicated local identities and invalid coverage',()=>{
 for(const patch of[{target:'not-an-ip'},{local_known:false},{instance:3},{local:[{sid:'a',username:'u'},{sid:'a',username:'v'}]}]){
  const raw=makeSources();Object.assign(raw.instances[0],patch);assert.throws(()=>normalizeTrafficSources(raw));
 }
 assert.throws(()=>normalizeTrafficSources({instances:[]}));
 assert.throws(()=>normalizeLiveTrafficSnapshot({...fixture(),instances_ok:39}));
 assert.throws(()=>normalizeLiveTrafficSnapshot({...fixture(),items:[{...reading(),ip:'x'}]}));
 assert.equal(normalizeLiveTrafficSnapshot(fixture()).items[0].ip,'192.0.2.1');
});
test('only admins can read physical sessions without subscriber records, rates require exact watch and a reconnect invalidates it',async t=>{
 t.mock.method(Date,'now',()=>time);
 let frame=fixture(),demand=0,reads=0;
 const client={snapshot:()=>normalizeLiveTrafficSnapshot(frame),demand:()=>demand++,sources:async()=>{reads++;return normalizeTrafficSources(makeSources());}};
 const s=createService({encryptionKey:'b7'.repeat(32),adminEmail:'fixture-watch',adminPassword:'WatchFixture!1234567',liveTrafficClient:client});
 t.after(()=>s.close());
 const admin=s.login('fixture-watch','WatchFixture!1234567').actor;
 const partner=s.createReseller(admin,{email:'client-viewer@example.test',password:'SyntheticPartner!123',name:'Client viewer'});
 const actor=s.login(partner.email,'SyntheticPartner!123').actor;
 const read=async(query={},operator=admin,method='GET')=>(await s.referenceRequest({actor:operator,method,path:'/pppoe-clients',query,body:{}})).data;
 await assert.rejects(read({},actor),{status:403});
 await assert.rejects(read({},{...actor,role:'admin'}),{status:403});
 await assert.rejects(read({},admin,'POST'),{status:405});
 for(const q of [{watch:'a'},{revision:'!'},{user:'test'},{watch:'x'.repeat(4401)}])await assert.rejects(read(q),{status:400});
 assert.equal(demand,0);assert.equal(reads,0);
 const list=await read();assert.equal(list.total,2);assert.equal(list.instances_ok,38);assert.deepEqual(list.rates,[]);
 assert.equal(list.server_time,stamp);assert.equal(list.processing_ms,0);
 assert.equal(list.items[0].source,'pppoe_local');
 const local=await localAddresses(frame.host);
 assert.equal(list.items[1].source,local.size?'other_radius':'unverified');
 assert.ok(list.items.every(item=>!('sid'in item)&&!('download_bps'in item)));assert.notEqual(list.items[0].id,list.items[1].id);
 const watch=list.items[0].id,revision=list.revision;
 const byPosition=await read({positions:'0',revision});
 assert.deepEqual(byPosition.rates.map(row=>row.id),[watch]);
 assert.deepEqual((await read({positions:'0',revision:watch})).rates,[]);
 for(const positions of ['-1','1,1','0,','10000'])await assert.rejects(read({positions,revision}),{status:400});
 const result=await read({watch,revision});assert.equal(result.items,null);assert.equal(result.rates.length,1);assert.equal(result.rates[0].download_bps,12300);assert.equal(result.rates[0].upload_bps,0);
 const row=clientRates(list.items[0],result.rates[0]);assert.equal(trafficRateView(row,'upload',{now:time}).text,'0 bit/s');assert.equal(trafficRateView(row,'upload',{now:time+4000}).text,'—');
 frame.items[0].ifindex=69;
 const changed=await read({watch,revision});assert.notEqual(changed.revision,revision);assert.equal(changed.rates.length,0);assert.equal(reads,1);
 frame.status='disabled';assert.equal((await read({watch})).total,null);
 frame.status='live';frame.observed_at=new Date(time-4000).toISOString();assert.equal((await read({watch})).status,'stale');
 assert.equal(s.listSubscribers(admin).length,0);assert.equal(s.db.prepare('SELECT count(*) AS n FROM sessions').get().n,0);
});
const element=(tag,props,...children)=>({tag,...props,children,isConnected:true,style:{}});
const makeWatch=()=>createTrafficWatch({element,actorId:'tester'});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('interval defaults to two seconds, stays per operator, and clear never affects bulk selection',t=>{
 const previous=Object.getOwnPropertyDescriptor(globalThis,'localStorage'),store=new Map();
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:key=>store.get(key),setItem:(key,v)=>store.set(key,v)}});
 t.after(()=>{if(previous)Object.defineProperty(globalThis,'localStorage',previous);else delete globalThis.localStorage;});
 const watch=makeWatch(),[label,count,clear]=watch.controls.children,select=label.children[1];
 assert.equal(watch.seconds,2);assert.equal(watch.query,'?watch=');
 const box=watch.checkbox({id:'one',username:'demo'});box.checked=true;box.onchange();
 assert.equal(watch.query,'?watch=one');assert.equal(count.textContent,'1 watching');assert.equal(clear.disabled,false);
 select.value='3';select.onchange();assert.equal(watch.seconds,3);assert.equal(trafficInterval('tester'),3);assert.equal(trafficInterval('another'),2);
 select.value='0';select.onchange();assert.equal(watch.seconds,3);assert.equal(makeWatch().size,0);
 clear.onclick();assert.equal(watch.size,0);assert.equal(box.checked,false);
 assert.equal(watch.checkbox({id:'two',traffic:{status:'restricted'}}).disabled,true);watch.destroy();
});
test('membership survives empty selections, stale responses cannot restore cleared rates, and a new interval reschedules polling',async()=>{
 const watch=makeWatch(),box=watch.checkbox({id:'one',username:'demo'}),updates=[],delays=[],queries=[];
 const row={...clientRates({id:'one',username:'demo',line_type:'fiber',archived:false},reading()),online:true};
 const data={observed_at:stamp,reader_status:'live',items:[row],total:1,complete:true,truncated:false,poll_min_interval_seconds:1};
 let hold=false,release;
 const poller=createOnlineUsersPoller({watch,initialRows:[row],clock:()=>time,loadTraffic:async({query})=>{queries.push(query);if(hold)await new Promise(resolve=>release=resolve);return data;},reloadRows:async()=>[row],onRows:r=>updates.push(r),schedule:(_,delay)=>delays.push(delay),cancel:()=>{}});
 await poller.refresh();assert.equal(delays.at(-1),2000);assert.equal(queries[0],'?watch=');assert.equal(updates.at(-1)[0].download_bps,null);
 assert.equal(onlineTrafficStateLabel('live',{watching:0,reader_status:'live'}),'Select Live to watch traffic');
 box.checked=true;box.onchange();await tick();assert.equal(queries.at(-1),'?watch=one');assert.equal(updates.at(-1)[0].download_bps,12300);
 const select=watch.controls.children[0].children[1];select.value='1';select.onchange();await tick();assert.equal(delays.at(-1),1000);
 hold=true;const task=poller.refresh();box.checked=false;box.onchange();hold=false;release();await task;await tick();
 assert.equal(queries.at(-1),'?watch=');assert.equal(updates.at(-1)[0].download_bps,null);assert.equal(updates.at(-1)[0].online,true);
 poller.stop();watch.destroy();
});

test('visible live selection respects page boundaries, disabled accounts and a single refresh',()=>{
 const watch=makeWatch(),events=[];
 watch.subscribe(()=>events.push(watch.query));
 const rows=[{id:'a',online:true},{id:'b',online:true},{id:'c',online:false},{id:'d',traffic:{status:'restricted'}}];
 const boxes=rows.map(row=>watch.checkbox(row));
 watch.setVisible(rows);
 watch.pageBox.onchange();
 assert.deepEqual(events,['?watch=a,b']);
 assert.deepEqual(boxes.map(box=>box.checked),[true,true,false,false]);
 watch.setVisible([{id:'b'},{id:'e'}]);
 assert.equal(watch.pageBox.indeterminate,true);
 watch.pageBox.onchange();
 assert.equal(watch.query,'?watch=a,b,e');
 watch.pageBox.onchange();
 assert.equal(watch.query,'?watch=a');
 watch.setVisible([]);
 assert.equal(watch.pageBox.disabled,true);
 watch.destroy();
});

test('the live header can select a 500 row page in one update without a long request URL',()=>{
 const watch=makeWatch();
 watch.setVisible(Array.from({length:500},(_,i)=>({id:String(i),online:true})));
 watch.pageBox.onchange();
 assert.equal(watch.size,500);
 assert.equal(watch.query,'');
 assert.equal(watch.pageBox.checked,true);
 watch.pageBox.onchange();
 assert.equal(watch.size,0);
 watch.destroy();
});
