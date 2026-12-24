import test from 'node:test';
import assert from 'node:assert/strict';
import {applyQuotaUsage,createQuotaPoller,currentUptime,quotaFeedWarning,validateQuotaSnapshot} from '../public/online-traffic.js';
import {stableNasRates,formatTrafficRate,trafficRateView,trafficPollDelay,unavailableOnlineTraffic,expireNasPresence,validateOnlineTrafficSnapshot,mergeOnlineTraffic,createOnlineUsersPoller,pulseSubscriberRoute,onlineTrafficStateLabel,createTrafficCellBindings,retainTrafficRows,localOnlineRow} from '../public/online-traffic.js';

const now=Date.parse('2026-12-16T12:00:00.000Z');
const row=(id='one',extra={})=>({id,username:'user-'+id,online:true,line_type:'fiber',archived:false,download_bps:12e6,upload_bps:2e6,traffic:{source:'radius_accounting_interval',status:'measured',complete:true,observed_at:new Date(now-10000).toISOString(),active_sessions:1,measured_sessions:1,interval_seconds_min:60,interval_seconds_max:60,freshness_seconds:180},...extra});
const snapshot=items=>({items,total:items.length,complete:true,truncated:false,observed_at:new Date(now).toISOString()});
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function scheduling(){let next=0;const tasks=new Map(),delays=[];return{tasks,delays,schedule(fn,delay){assert.ok(Number.isFinite(delay)&&delay>=1&&delay<=180000);delays.push(delay);tasks.set(++next,fn);return next;},cancel(id){tasks.delete(id);},async run(){const[id,fn]=tasks.entries().next().value??[];assert.ok(fn);tasks.delete(id);fn();await settle();}};}
class Page extends EventTarget{hidden=false;change(hidden){this.hidden=hidden;this.dispatchEvent(new Event('visibilitychange'));}}
function poll(options={}){const scheduler=scheduling(),documentRef=new Page(),updates=[],states=[];const controller=createOnlineUsersPoller({initialRows:[row()],loadTraffic:async()=>snapshot([row()]),reloadRows:async()=>[row()],onRows:(rows,value)=>updates.push({rows,value}),onState:state=>states.push(state),documentRef,schedule:scheduler.schedule,cancel:scheduler.cancel,...options});return{controller,scheduler,documentRef,updates,states};}

const quotaSample=(used_bytes=1045)=>({...snapshot([{id:'one',used_bytes,bypass_bytes:86}]),day:'2026-12-16'});
test('quota overlay updates only matching daily counters, including a new day with zero usage',()=>{
 const rows=[row('one',{used_bytes:2,username:'retained'}),row('two',{used_bytes:7})],original=rows[0];
 const update=value=>applyQuotaUsage(rows,new Map(validateQuotaSnapshot(value).items.map(item=>[item.id,item])));
 assert.equal(update(quotaSample()),true);assert.equal(update(quotaSample()),false);
 assert.equal(rows[0],original);assert.equal(rows[0].username,'retained');
 assert.equal(rows[0].used_bytes,1045);assert.equal(rows[0].bypass_bytes,86);
 assert.equal(rows[0].download_bps,12e6);assert.equal(rows[1].used_bytes,7);
 assert.equal(update({...quotaSample(0),day:'2026-12-17'}),true);assert.equal(rows[0].used_bytes,0);
 const value=quotaSample(),[first]=value.items;
 for(const invalid of [{truncated:true},{complete:false},{total:2},{items:[first,first],total:2},
   {items:[{...first,bypass_bytes:-1}]},{items:[{...first,used_bytes:1.5}]}]){
  assert.throws(()=>update({...value,...invalid}),/Invalid quota/);
 }
 assert.equal(rows[0].used_bytes,0);
});
test('quota collection warning uses server time and requires collector visibility',()=>{
 const status=collector=>quotaFeedWarning(validateQuotaSnapshot({...quotaSample(),collector}));
 assert.equal(status(undefined),'');
 assert.match(status({accepted_batches:0,last_seen:null}),/No NetFlow batches accepted/);
 const age=ms=>status({accepted_batches:14,last_seen:new Date(now-ms).toISOString()});
 assert.equal(age(299999),'');assert.match(age(300000),/5 minutes/);
});
test('quota poll waits for completion, retries failed loads, skips hidden tabs and discards late responses',async()=>{
 const page=new Page(),queue=scheduling(),updates=[],pending=[],errors=[];
 const poller=createQuotaPoller({load:({signal})=>new Promise(resolve=>pending.push({signal,resolve})),
  onSnapshot:value=>updates.push(value.items[0].used_bytes),onError:e=>errors.push(e),
  documentRef:page,schedule:queue.schedule,cancel:queue.cancel});
 poller.start();poller.start();assert.equal(pending.length,1);assert.equal(queue.tasks.size,0);
 pending[0].resolve(quotaSample(43));await settle();assert.deepEqual(updates,[43]);assert.deepEqual(queue.delays,[20000]);
 await queue.run();pending[1].resolve(quotaSample(-1));await settle();assert.equal(errors.length,1);
 assert.deepEqual(updates,[43]);await queue.run();page.change(true);assert.equal(pending[2].signal.aborted,true);
 assert.equal(queue.tasks.size,0);page.change(false);pending[3].resolve(quotaSample(51));await settle();
 pending[2].resolve(quotaSample(49));await settle();assert.deepEqual(updates,[43,51]);assert.equal(queue.tasks.size,1);
 await queue.run();poller.stop();pending[4].resolve(quotaSample(56));await settle();
 assert.deepEqual(updates,[43,51]);assert.equal(queue.tasks.size,0);page.change(true);page.change(false);assert.equal(pending.length,5);
});

test('uptime advances between measurements, expires on stale accounting and resets after reconnect',t=>{
 let tick=200;
 t.mock.method(performance,'now',()=>tick);
 const measure=(seconds,remaining)=>validateOnlineTrafficSnapshot(snapshot([
   row('one',{uptime_seconds:seconds,uptime_valid_for_ms:remaining})
 ])).items;
 const [user]=mergeOnlineTraffic([row()],measure(86398,3250));
 assert.equal(currentUptime(user),86398);
 tick+=250;assert.equal(currentUptime(user),86399);
 tick+=1000;assert.equal(currentUptime(user),86400);
 const held=unavailableOnlineTraffic([user])[0];
 tick+=2000;assert.equal(currentUptime(held),null);
 const [fresh]=mergeOnlineTraffic([held],measure(0,180000));
 assert.equal(currentUptime(fresh),0);
 tick+=1000;assert.equal(currentUptime(fresh),1);
 assert.equal(currentUptime(mergeOnlineTraffic([fresh],[])[0]),null);
 for(const values of [[-2,1000],[0,180001],[5,0],[1.3,1],[1,undefined]])
   assert.throws(()=>measure(...values),/uptime/);
});

test('rate formatting keeps a measured zero distinct from missing values and uses decimal bit-rate units',()=>{
 assert.equal(formatTrafficRate(0),'0 bit/s');assert.equal(formatTrafficRate(320),'320 bit/s');assert.equal(formatTrafficRate(12000),'12 Kbit/s');assert.equal(formatTrafficRate(12e6),'12 Mbit/s');assert.equal(formatTrafficRate(1.5e9),'1.5 Gbit/s');
 assert.equal(formatTrafficRate(0.0001),'<0.1 bit/s');
 assert.equal(formatTrafficRate(12345678),'12.3 Mbit/s');
 assert.equal(formatTrafficRate(8765),'8.8 Kbit/s');
 for(const value of[null,undefined,NaN,Infinity,-1,Number.MAX_SAFE_INTEGER+1,'12000'])assert.equal(formatTrafficRate(value),'—');
 const idle=row('idle',{download_bps:0,upload_bps:0});assert.equal(trafficRateView(idle,'download',{now}).value,0);
});

test('stale, future, partial, restricted, offline and incomplete intervals never appear as live numbers',()=>{
 const measured=row();assert.equal(trafficRateView(measured,'download',{now}).text,'12 Mbit/s');assert.match(trafficRateView(measured,'upload',{now}).title,/RADIUS accounting average over 60 seconds/);
 for(const traffic of[{...measured.traffic,observed_at:new Date(now-180000).toISOString()},{...measured.traffic,observed_at:new Date(now+1).toISOString()},{...measured.traffic,complete:false},{...measured.traffic,interval_seconds_max:181},{...measured.traffic,status:'partial'},{...measured.traffic,status:'unavailable'},{...measured.traffic,status:'restricted'}])assert.equal(trafficRateView({...measured,traffic},'download',{now}).text,'—');
 assert.match(trafficRateView({...measured,traffic:{...measured.traffic,status:'restricted'}},'download',{now}).title,/permission/);
 assert.equal(trafficRateView({...measured,online:false},'upload',{now}).text,'—');assert.equal(trafficRateView({...measured,upload_bps:null},'download',{now}).text,'—');
});

test('only complete bounded online membership responses are accepted',()=>{
 assert.equal(validateOnlineTrafficSnapshot(snapshot([row()])).items.length,1);
 for(const value of[{...snapshot([row()]),complete:false},{...snapshot([row()]),truncated:true},{...snapshot([row()]),total:2},snapshot([row(),row()]),snapshot([row('one',{online:false})]),snapshot([row('one',{download_bps:'12'})]),snapshot([row('one',{line_type:'unexpected'})])])assert.throws(()=>validateOnlineTrafficSnapshot(value));
});

test('merging removes disconnected online rows, preserves directory fields and keeps all-user offline rows honest',()=>{
 const original=[row('one'),row('two')],next=[row('two',{download_bps:0,upload_bps:0})];
 const online=mergeOnlineTraffic(original,next,{onlineOnly:true});assert.deepEqual(online.map(x=>x.id),['two']);assert.equal(online[0].username,'user-two');assert.equal(online[0].download_bps,0);assert.equal(original[0].online,true);
 const all=mergeOnlineTraffic(original,next);assert.equal(all[0].online,false);assert.equal(all[0].download_bps,null);assert.equal(all[0].traffic.status,'offline');
});

test('stable polls use one lightweight request and never reload the full directory or overlap',async()=>{
 let resolve,calls=0,reloads=0;const pending=new Promise(done=>{resolve=done;});const p=poll({loadTraffic:()=>{calls++;return pending;},reloadRows:()=>{reloads++;return[row()];}});
 const first=p.controller.refresh();await p.controller.refresh();assert.equal(calls,1);assert.equal(p.controller.busy,true);resolve(snapshot([row('one',{download_bps:3e6})]));await first;
 assert.equal(reloads,0);assert.equal(p.updates.at(-1).rows[0].download_bps,3e6);assert.equal(p.scheduler.tasks.size,1);p.controller.stop();assert.equal(p.scheduler.tasks.size,0);
});

test('new and disconnected online IDs trigger one directory reload, then merge new values without losing profile fields',async()=>{
 let reloads=0;const p=poll({onlineOnly:true,loadTraffic:async()=>snapshot([row('two')]),reloadRows:async()=>{reloads++;return[row('two',{name:'New directory name',download_bps:1})];}});
 await p.controller.refresh();assert.equal(reloads,1);assert.deepEqual(p.updates[0].rows.map(x=>x.id),['two']);assert.equal(p.updates[0].rows[0].name,'New directory name');assert.equal(p.updates[0].rows[0].download_bps,12e6);
 await p.controller.refresh();assert.equal(reloads,1);p.controller.stop();
});

test('line and archive filters avoid repeated full reloads for ineligible online IDs',async()=>{
 let reloads=0;const p=poll({loadTraffic:async()=>snapshot([row(),row('dsl',{line_type:'dsl'}),row('archived',{archived:true})]),reloadRows:async()=>{reloads++;return[row()];},eligible:item=>!item.archived&&item.line_type==='fiber'});
 await p.controller.refresh();await p.controller.refresh();assert.equal(reloads,0);assert.deepEqual(p.updates.at(-1).rows.map(x=>x.id),['one']);p.controller.stop();
});

test('request failures immediately withhold old numbers and the next successful poll restores measured values',async()=>{
 let fail=true;const p=poll({loadTraffic:async()=>{if(fail)throw Error('Synthetic read failure');return snapshot([row()]);}});
 await p.controller.refresh();assert.equal(p.states.at(-1),'unavailable');assert.equal(p.updates.at(-1).rows[0].download_bps,null);assert.equal(p.updates.at(-1).rows[0].traffic.observed_at,null);assert.equal(p.scheduler.tasks.size,1);
 fail=false;await p.controller.refresh();assert.equal(p.states.at(-1),'live');assert.equal(p.updates.at(-1).rows[0].download_bps,12e6);p.controller.stop();
});

test('hidden tabs pause requests, ignore in-flight results and resume once without overlap',async()=>{
 let resolve,calls=0,signal;const pending=new Promise(done=>{resolve=done;});const p=poll({loadTraffic:async options=>{calls++;signal=options.signal;return calls===1?pending:snapshot([row()]);}});
 const first=p.controller.refresh();p.documentRef.change(true);assert.equal(signal.aborted,true);assert.equal(p.scheduler.tasks.size,0);await p.controller.refresh();assert.equal(calls,1);
 assert.equal(p.updates.at(-1).rows[0].download_bps,null);p.documentRef.change(false);assert.equal(calls,1);resolve(snapshot([row('one',{download_bps:999})]));await first;await settle();assert.equal(calls,2);assert.equal(p.updates.length,2);assert.equal(p.updates.at(-1).rows[0].download_bps,12e6);p.controller.stop();
});

test('an incomplete directory refresh cannot strand a just-joined online ID outside later refreshes',async()=>{
 let reloads=0;const p=poll({onlineOnly:true,loadTraffic:async()=>snapshot([row('joined')]),reloadRows:async()=>++reloads===1?[]:[row('joined')]});
 await p.controller.refresh();assert.equal(p.states.at(-1),'unavailable');assert.equal(p.updates.at(-1).rows[0].id,'one');assert.equal(p.updates.at(-1).rows[0].download_bps,null);
 await p.controller.refresh();assert.equal(reloads,2);assert.equal(p.states.at(-1),'live');assert.deepEqual(p.updates.at(-1).rows.map(x=>x.id),['joined']);await p.controller.refresh();assert.equal(reloads,2);p.controller.stop();
});

test('disposal cancels queued refreshes and ignores late replies or directory reloads',async()=>{
 let resolve;const pending=new Promise(done=>{resolve=done;});const p=poll({loadTraffic:()=>pending});const request=p.controller.refresh();p.controller.stop();resolve(snapshot([row()]));await request;p.documentRef.change(false);assert.equal(p.updates.length,0);assert.equal(p.scheduler.tasks.size,0);
 let finish;const reload=new Promise(done=>{finish=done;});const q=poll({loadTraffic:async()=>snapshot([row('new')]),reloadRows:()=>reload});const second=q.controller.refresh();await settle();q.controller.stop();finish([row('new')]);await second;assert.equal(q.updates.length,0);
});

test('Pulse opens legacy user bookmarks and preserves existing status and line filters',()=>{
 for(const value of ['online','offline','active','inactive','stopped','expired','expiring_soon'])
  assert.equal(pulseSubscriberRoute('filter='+value),'/users?status='+value);
 assert.equal(pulseSubscriberRoute('filter=online&line_type=fiber'),'/users?line_type=fiber&status=online');
 assert.equal(pulseSubscriberRoute('status=offline&filter=online'),'/users?status=offline');
 assert.equal(pulseSubscriberRoute('filter=all'),'/users');
 assert.equal(pulseSubscriberRoute('filter=invalid'),'/users');
});

const counterRow=(id='one',extra={})=>row(id,{traffic:{...row().traffic,source:'nas_interface_counters',observed_at:new Date(now-1000).toISOString(),interval_seconds_min:1,interval_seconds_max:1,freshness_seconds:4},...extra});

test('PPP interface-counter measurements expire at four seconds and retain their explicit source',()=>{
 const current=counterRow();assert.equal(trafficRateView(current,'download',{now}).text,'12 Mbit/s');assert.match(trafficRateView(current,'upload',{now}).title,/PPP interface byte counters measured over 1 second/);
 assert.equal(trafficRateView(current,'download',{now:now+2999}).available,true);assert.equal(trafficRateView(current,'download',{now:now+3000}).available,false);
 assert.equal(trafficRateView({...current,traffic:{...current.traffic,status:'disabled'}},'download',{now}).text,'—');assert.match(trafficRateView({...current,traffic:{...current.traffic,status:'disabled'}},'download',{now}).title,/disabled/);
 assert.equal(trafficRateView({...current,traffic:{...current.traffic,interval_seconds_max:5}},'download',{now}).available,false);
});

test('endpoint cadence controls refresh independently of accounting measurement source',async()=>{
 const states=[];const p=poll({initialRows:[counterRow()],loadTraffic:async()=>({...snapshot([counterRow()]),poll_min_interval_seconds:1,reader_status:'live'}),onState:(state,context)=>states.push({state,context})});
 await p.controller.refresh();assert.equal(p.scheduler.delays.at(-1),1000);assert.equal(onlineTrafficStateLabel(states.at(-1).state,states.at(-1).context),'Live · every 1 second');p.controller.stop();
 const q=poll({loadTraffic:async()=>({...snapshot([row()]),poll_min_interval_seconds:1,reader_status:'live'})});await q.controller.refresh();assert.equal(q.scheduler.delays.at(-1),1000);assert.equal(onlineTrafficStateLabel('live',{source:'radius_accounting_interval',poll_interval_seconds:1,reader_status:'live'}),'Accounting · refresh every 1 second');q.controller.stop();
 const r=poll({loadTraffic:async()=>({...snapshot([row()]),reader_status:'not_configured'})});await r.controller.refresh();assert.equal(r.scheduler.delays.at(-1),10000);assert.equal(onlineTrafficStateLabel('live',{source:'radius_accounting_interval',poll_interval_seconds:10,reader_status:'not_configured'}),'Accounting · every 10 seconds');r.controller.stop();
});

test('a configured disabled or empty reader still polls status once per second without inventing rates',async()=>{
 for(const items of[[],[counterRow('one',{download_bps:null,upload_bps:null,traffic:{...counterRow().traffic,status:'disabled',complete:false}})]]){
  const p=poll({initialRows:items,loadTraffic:async()=>({...snapshot(items),poll_min_interval_seconds:1}),reloadRows:async()=>items});await p.controller.refresh();assert.equal(p.scheduler.delays.at(-1),1000);if(items.length)assert.equal(p.updates.at(-1).rows[0].download_bps,null);p.controller.stop();
 }
});

test('new counter IDs cannot force a full directory read every second while membership is unresolved',async()=>{
 let clock=now,reloads=0;const sample=()=>({...snapshot([counterRow('joined')]),poll_min_interval_seconds:1});const p=poll({initialRows:[],onlineOnly:true,loadTraffic:async()=>sample(),reloadRows:async()=>++reloads===1?[]:[counterRow('joined')],clock:()=>clock});
 await p.controller.refresh();assert.equal(reloads,1);assert.equal(p.states.at(-1),'list_pending');
 for(let n=0;n<9;n++){clock+=1000;await p.controller.refresh();}assert.equal(reloads,1);clock+=1000;await p.controller.refresh();assert.equal(reloads,2);assert.equal(p.updates.at(-1).rows[0].id,'joined');p.controller.stop();
});

test('stable cell updates retain the existing node and row references for focused table controls',()=>{
 const created=[],element=()=>{const node={isConnected:true,textContent:'',title:'',attributes:{},setAttribute(name,value){this.attributes[name]=value;}};created.push(node);return node;};
 const bindings=createTrafficCellBindings(element,{clock:()=>now}),original=counterRow(),cell=bindings.render(original,'download'),next=retainTrafficRows([original],[counterRow('one',{download_bps:2e6})]);
 assert.equal(next[0],original);bindings.update(next);assert.equal(created.length,1);assert.equal(cell.textContent,'2 Mbit/s');cell.isConnected=false;bindings.update([counterRow('one',{download_bps:3e6})]);assert.equal(cell.textContent,'2 Mbit/s');bindings.clear();
});

test('identical samples do not write to the DOM, and changing speed does not change the column width',()=>{
 let text='',writes=0;
 const node={style:{},isConnected:true,title:'',get textContent(){return text;},set textContent(v){writes++;text=v;},setAttribute(){writes++;}};
 const bindings=createTrafficCellBindings(()=>node,{clock:()=>now});
 bindings.render(counterRow(),'download');
 const width=node.style.width;
 assert.ok(width);writes=0;
 bindings.update([counterRow()]);assert.equal(writes,0);
 bindings.update([counterRow('one',{download_bps:0})]);assert.equal(node.textContent,'0 bit/s');assert.equal(node.style.width,width);
});

test('watch polls keep the live label steady and apply new directory membership only once',async()=>{
 const watch={seconds:2,size:1,query:'?watch=one',has:id=>id==='one',mask:r=>r,prune:()=>{},subscribe:()=>()=>{}};
 let members=[counterRow()];
 const p=poll({initialRows:members,watch,clock:()=>now,onlineOnly:true,loadTraffic:async()=>({...snapshot(members),poll_min_interval_seconds:1,reader_status:'live'}),reloadRows:async()=>members});
 await p.controller.refresh();p.states.length=0;p.updates.length=0;
 await p.controller.refresh();
 members=[counterRow(),counterRow('joined')];await p.controller.refresh();
 assert.deepEqual(p.states,['live','live']);assert.deepEqual(p.updates.map(update=>update.rows.length),[1,2]);
 p.controller.stop();
});



const presenceRow=(extra={})=>counterRow('one',{presence_source:'nas_api',presence_observed_at:new Date(now-1000).toISOString(),last_accounting_at:new Date(now-6*3600000).toISOString(),accounting_fresh:false,...extra});
const accountedPresence=(extra={})=>presenceRow({accounting_fresh:true,last_accounting_at:new Date(now-60000).toISOString(),...extra});
const pppoeOnlyRow=(extra={})=>presenceRow({presence_source:'pppoe_only',last_accounting_at:null,accounting_fresh:false,...extra});
test('a legacy username-only match is offline even when its NAS counters are fresh',()=>{
 const legacy=validateOnlineTrafficSnapshot(snapshot([pppoeOnlyRow()])).items[0];
 const current=localOnlineRow(legacy);
 assert.equal(current.online,false);
 assert.equal(current.presence_source,undefined);
 assert.equal(current.download_bps,null);
 assert.equal(current.upload_bps,null);
 assert.equal(trafficRateView(current,'download',{now}).available,false);
 for(const extra of [{last_accounting_at:new Date(now).toISOString()},{last_accounting_at:undefined},{accounting_fresh:true},
  {presence_observed_at:null},{traffic:row().traffic}]){
  assert.throws(()=>validateOnlineTrafficSnapshot(snapshot([pppoeOnlyRow(extra)])),/Invalid online presence/);
 }
 const switched=retainTrafficRows([current],mergeOnlineTraffic([current],[row()],{now}))[0];
 assert.equal(switched,current);assert.equal(switched.presence_source,undefined);assert.equal(switched.online,true);
 assert.match(trafficRateView(switched,'download',{now}).title,/RADIUS accounting average/);
 assert.doesNotMatch(trafficRateView(switched,'download',{now}).title,/username match/);
});
test('traffic poll scheduling accounts for request duration, expiry headroom and a bounded retry',()=>{
 assert.equal(trafficPollDelay(2000,175),1825);
 assert.equal(trafficPollDelay(2000,175,1700),1150);
 assert.equal(trafficPollDelay(3000,30,2200),1650);
 assert.equal(trafficPollDelay(1000,1100,0),500);
 assert.equal(trafficPollDelay(2000,50,-2000),500);
});
const watchingOne=seconds=>({seconds,size:1,query:'?watch=one',has:id=>id==='one',mask:r=>r,prune:()=>{},subscribe:()=>()=>{}});
test('watched rates and NAS presence renew before expiry without speeding up ordinary accounting',async()=>{
 for(const [sample,seconds,delay] of [
  [counterRow(),2,1900],
  [counterRow('one',{traffic:{...counterRow().traffic,observed_at:new Date(now-2200).toISOString()}}),2,1150],
  [accountedPresence({presence_observed_at:new Date(now-1700).toISOString()}),3,1650],
  [pppoeOnlyRow({presence_observed_at:new Date(now-1700).toISOString()}),3,3000],
  [presenceRow({presence_observed_at:new Date(now-1700).toISOString()}),3,3000],
  [accountedPresence({presence_observed_at:new Date(now-3500).toISOString()}),3,900],
  [row(),3,3000]
 ]){
  let at=now;
  const p=poll({watch:watchingOne(seconds),clock:()=>at,loadTraffic:async()=>{
   at+=100;return{...snapshot([sample]),poll_min_interval_seconds:1,reader_status:'live'};
  }});
  await p.controller.refresh();
  assert.equal(p.scheduler.delays.at(-1),delay);
  assert.equal(p.updates.length,1);
  p.controller.stop();assert.equal(p.scheduler.tasks.size,0);
 }
});
test('a delayed request cannot extend a watched NAS rate past four seconds on an accounting-backed user',async()=>{
 let at=now,finish;
 const p=poll({watch:watchingOne(2),clock:()=>at,initialRows:[counterRow()],loadTraffic:()=>new Promise(resolve=>{finish=resolve;})});
 const pending=p.controller.refresh();at+=3000;await p.scheduler.run();
 const expired=p.updates.at(-1).rows[0];
 assert.equal(expired.online,true);assert.equal(expired.download_bps,null);assert.equal(expired.upload_bps,null);
 const fresh=counterRow('one',{traffic:{...counterRow().traffic,observed_at:new Date(at-200).toISOString()}});
 finish({...snapshot([fresh]),poll_min_interval_seconds:1,reader_status:'live'});await pending;
 assert.equal(p.updates.at(-1).rows[0].download_bps,12e6);
 p.controller.stop();assert.equal(p.scheduler.tasks.size,0);
});
test('NAS presence metadata survives scoped snapshots and merge, including graph-restricted unknown rates',()=>{
 const current=accountedPresence(),validated=validateOnlineTrafficSnapshot({...snapshot([current]),poll_min_interval_seconds:1}).items[0];
 for(const key of['presence_source','presence_observed_at','last_accounting_at','accounting_fresh'])assert.equal(validated[key],current[key]);
 const merged=mergeOnlineTraffic([row()],[validated],{now})[0];assert.equal(merged.online,true);assert.equal(merged.accounting_fresh,true);assert.match(trafficRateView(merged,'download',{now}).title,/Presence verified by NAS API.*Last accounting: 16\/12\/2026\u00a013:59.*fresh/);
 const restricted=accountedPresence({download_bps:null,upload_bps:null,traffic:{...counterRow().traffic,status:'restricted',complete:false,observed_at:null,measured_sessions:null,interval_seconds_min:null,interval_seconds_max:null}});
 assert.equal(mergeOnlineTraffic([row()],[restricted],{now})[0].online,true);assert.match(trafficRateView(restricted,'download',{now}).title,/permission.*Presence verified by NAS API/);
 for(const extra of[{presence_source:'other'},{presence_observed_at:undefined},{last_accounting_at:'invalid'},{accounting_fresh:'true'}])assert.throws(()=>validateOnlineTrafficSnapshot(snapshot([presenceRow(extra)])));
 const accounting=mergeOnlineTraffic([current],[counterRow()],{now})[0];assert.equal(accounting.presence_source,undefined);assert.equal(unavailableOnlineTraffic([accounting],{now})[0].online,true);
});
test('only fresh local accounting can keep a subscriber online when NAS measurements expire',()=>{
 const current=accountedPresence();
 const expired=expireNasPresence([current],{now:now+3000})[0];assert.equal(expired.online,true);assert.equal(expired.download_bps,null);assert.match(trafficRateView(expired,'download',{now:now+3000}).title,/NAS presence is not currently verified/);
 assert.equal(unavailableOnlineTraffic([presenceRow()],{now})[0].online,false);
 assert.equal(unavailableOnlineTraffic([current],{now})[0].online,true);assert.equal(unavailableOnlineTraffic([current],{now})[0].presence_observed_at,null);
 for(const at of[now-180000,now+1])assert.equal(unavailableOnlineTraffic([presenceRow({accounting_fresh:true,last_accounting_at:new Date(at).toISOString()})],{now})[0].online,false);
});
test('jitter and a missing NAS sample withhold rates without dropping a current local session',async()=>{
 let clock=now,reloads=0;
 const pendingFrame=Promise.withResolvers();
 const p=poll({initialRows:[accountedPresence()],onlineOnly:true,watch:watchingOne(2),clock:()=>clock,
  reloadRows:async()=>{reloads++;return [row()];},
  loadTraffic:async()=>clock===now?pendingFrame.promise:{
   ...snapshot([accountedPresence({presence_observed_at:new Date(clock-100).toISOString(),
    traffic:{...counterRow().traffic,observed_at:new Date(clock-100).toISOString()}})]),
   poll_min_interval_seconds:1,reader_status:'live'}});
 const pending=p.controller.refresh();clock+=3000;await p.scheduler.run();
 assert.equal(p.controller.busy,true);
 assert.equal(p.updates.at(-1).rows[0].download_bps,null);
 const missing=counterRow('one',{download_bps:null,upload_bps:null,
   traffic:{...counterRow().traffic,status:'unavailable',observed_at:null,complete:false,measured_sessions:0}});
 pendingFrame.resolve({...snapshot([missing]),poll_min_interval_seconds:1,reader_status:'stale'});
 await pending;
 assert.equal(p.updates.at(-1).rows[0].upload_bps,null);
 assert.equal(trafficRateView(p.updates.at(-1).rows[0],'download',{now:clock}).available,false);
 clock+=2000;await p.controller.refresh();
 assert.equal(trafficRateView(p.updates.at(-1).rows[0],'download',{now:clock}).value,12e6);
 for(const update of p.updates)assert.deepEqual(update.rows.map(r=>[r.id,r.online]),[['one',true]]);
 assert.equal(reloads,0);
 p.controller.stop();assert.equal(p.scheduler.tasks.size,0);
});

test('username-only and stale accounting rows cannot create or restore online membership',async()=>{
 for(const onlineOnly of [false,true]){
  const external=[pppoeOnlyRow(),presenceRow({id:'stale'})];
  let reloads=0;
  const p=poll({onlineOnly,initialRows:external,clock:()=>now,
   reloadRows:async()=>{reloads++;return external;},
   loadTraffic:async()=>({...snapshot(external),poll_min_interval_seconds:1,reader_status:'live'})});
  p.documentRef.change(true);p.documentRef.change(false);await settle();
  await p.controller.refresh();
  assert.equal(p.updates.at(-1).value.total,0);
  for(const update of p.updates){
   assert.equal(update.rows.length,onlineOnly?0:2);
   for(const r of update.rows){
    assert.equal(r.online,false);assert.equal(r.download_bps,null);assert.equal(r.upload_bps,null);
   }
  }
  assert.equal(reloads,0);p.controller.stop();assert.equal(p.scheduler.tasks.size,0);
 }
});

test('after local accounting ends only renewed local membership restores the watched user',async()=>{
 let reloads=0;
 const frames=[presenceRow(),pppoeOnlyRow(),accountedPresence()];
 const p=poll({initialRows:[row()],onlineOnly:true,watch:watchingOne(2),clock:()=>now,
  reloadRows:async()=>{reloads++;return [row()];},
  loadTraffic:async()=>({...snapshot([frames.shift()]),poll_min_interval_seconds:1,reader_status:'live'})});
 for(let i=0;i<2;i++){
  await p.controller.refresh();
  assert.deepEqual(p.updates.at(-1).rows,[]);
  assert.equal(reloads,0);
 }
 await p.controller.refresh();
 assert.deepEqual(p.updates.at(-1).rows.map(r=>[r.id,r.online]),[['one',true]]);
 assert.equal(reloads,1);p.controller.stop();assert.equal(p.scheduler.tasks.size,0);
});

test('mixed local NAS rates and accounting averages keep one-second polling without directory reloads',async()=>{
 let clock=now,next=0,calls=0,reloads=0;const tasks=new Map(),updates=[],states=[],documentRef=new Page();
 const nas=()=>accountedPresence({presence_observed_at:new Date(clock-100).toISOString(),traffic:{...counterRow().traffic,observed_at:new Date(clock-100).toISOString()}}),accounting=()=>row('accounting');
 const controller=createOnlineUsersPoller({initialRows:[nas(),accounting()],clock:()=>clock,documentRef,loadTraffic:async()=>{calls++;return{...snapshot([nas(),accounting()]),observed_at:new Date(clock).toISOString(),poll_min_interval_seconds:1,reader_status:'live'};},reloadRows:async()=>{reloads++;return[nas(),accounting()];},schedule:(fn,delay)=>{const id=++next;tasks.set(id,{fn,due:clock+delay});return id;},cancel:id=>tasks.delete(id),onRows:rows=>updates.push(rows),onState:(state,context)=>states.push({state,context})});
 await controller.refresh();
 for(let tick=0;tick<6;tick++){clock+=1000;for(const[id,task]of[...tasks].filter(([,task])=>task.due<=clock).sort((a,b)=>a[1].due-b[1].due)){if(!tasks.has(id))continue;tasks.delete(id);task.fn();await settle();}assert.equal(updates.at(-1).find(row=>row.id==='one').online,true);}
 assert.equal(calls,7);assert.equal(reloads,0);assert.equal(states.at(-1).context.poll_interval_seconds,1);assert.equal(states.at(-1).context.source,'mixed');assert.match(onlineTrafficStateLabel(states.at(-1).state,states.at(-1).context),/^Live \+ accounting.*1 second/);
 assert.match(trafficRateView(updates.at(-1)[0],'download',{now:clock}).title,/PPP interface byte counters/);assert.match(trafficRateView(updates.at(-1)[1],'download',{now:clock}).title,/RADIUS accounting average over 60 seconds/);controller.stop();assert.equal(tasks.size,0);
});

test('only the fixed reader status enum is accepted and empty unavailable readers never claim live measurements',()=>{
 const allowed=['not_configured','credentials_required','disabled','connecting','live','stale','nas_disabled','unreachable','authentication_failed','protocol_error','configuration_error'];
 for(const reader_status of allowed)assert.equal(validateOnlineTrafficSnapshot({...snapshot([]),reader_status}).reader_status,reader_status);
 for(const reader_status of['raw server error',null,{},'live\n'])assert.throws(()=>validateOnlineTrafficSnapshot({...snapshot([]),reader_status}));
 for(const reader_status of['disabled','nas_disabled','unreachable','authentication_failed','protocol_error','configuration_error','credentials_required','connecting','stale'])assert.doesNotMatch(onlineTrafficStateLabel('live',{source:'none',reader_status,poll_interval_seconds:1}),/^Live/);
 for(const context of[{source:'none',reader_status:'live'},{source:'nas_interface_counters'},{source:'mixed'}])assert.match(onlineTrafficStateLabel('live',{...context,poll_interval_seconds:1}),/^Rates · refresh every 1 second$/);
});

test('omitted reader status clears a prior status without changing one-second cadence or leaking it in a restricted header',async()=>{
 let turn=0;const states=[];const p=poll({initialRows:[],loadTraffic:async()=>({...snapshot([]),poll_min_interval_seconds:1,...(++turn===1?{reader_status:'authentication_failed'}:{})}),onState:(state,context)=>states.push({state,context})});
 await p.controller.refresh();assert.match(onlineTrafficStateLabel(states.at(-1).state,states.at(-1).context),/authentication failed/);await p.controller.refresh();assert.equal(p.scheduler.delays.at(-1),1000);assert.equal(states.at(-1).context.reader_status,undefined);assert.equal(onlineTrafficStateLabel(states.at(-1).state,states.at(-1).context),'Rates · refresh every 1 second');p.controller.stop();
});

test('watched rates survive one missing sample across clock skew without extending freshness',()=>{
 const fresh=counterRow(),local=now-60000;
 const [first]=stableNasRates([], [fresh],now,local,local+100);
 const gap={...fresh,download_bps:null,upload_bps:null,traffic:{...fresh.traffic,status:'unavailable',complete:false,measured_sessions:0,observed_at:null}};
 const get=(item,ms=1500)=>stableNasRates([first],[item],now+ms,local+ms,local+ms)[0];
 assert.equal(trafficRateView(get(gap),'download',{now:local+2999}).value,12e6);
 assert.equal(get(gap,3000).download_bps,null);
 assert.equal(get({...fresh,download_bps:0}).download_bps,0);
 for(const status of ['restricted','offline','disabled','partial'])assert.equal(get({...gap,traffic:{...gap.traffic,status}}).download_bps,null);
});

test('a failed poll keeps only unexpired local owner evidence and withholds rates',()=>{
 const row={online:true,presence_source:'verified_owner',presence_observed_at:new Date(now).toISOString(),accounting_fresh:false,download_bps:900,upload_bps:200};
 const [held]=unavailableOnlineTraffic([row],{now:now+2000});
 assert.equal(held.online,true);
 assert.equal(held.download_bps,null);
 assert.equal(held.presence_observed_at,row.presence_observed_at);
 assert.equal(expireNasPresence([held],{now:now+4000})[0].online,false);
});

test('a slow directory refresh does not block traffic and uptime for existing users',async()=>{
 let resolve;
 const pending=new Promise(r=>{resolve=r});
 let seconds=50;
 const p=poll({backgroundDirectory:true,onlineOnly:true,clock:()=>now,loadTraffic:async()=>({...snapshot([row('one',{uptime_seconds:seconds++,uptime_valid_for_ms:120000}),row('two')]),poll_min_interval_seconds:1}),reloadRows:()=>pending});
 await p.controller.refresh();
 await p.controller.refresh();
 assert.equal(currentUptime(p.updates.at(-1).rows[0]),51);
 assert.equal(p.updates.at(-1).rows[0].download_bps,12e6);
 resolve([row(),row('two')]);await settle();await p.controller.refresh();
 assert.equal(p.updates.at(-1).rows.length,2);
 p.controller.stop();
});

test('time spent waiting before measurement does not falsely expire new rates',async()=>{
 let clock=now;
 const p=poll({watch:watchingOne(1),clock:()=>clock,loadTraffic:async()=>{
  clock+=5000;
  return {...snapshot([counterRow()]),poll_min_interval_seconds:1,reader_status:'live',before_sample_ms:4800};
 }});
 await p.controller.refresh();
 const r=p.updates.at(-1).rows[0];
 assert.equal(trafficRateView(r,'download',{now:clock}).available,true);
 assert.equal(trafficRateView(r,'download',{now:clock+2800}).available,false);
 p.controller.stop();
});
test('incomplete ownership indicates checking without asserting online or recycling uptime',async()=>{
 const user=presenceRow({presence_source:'verified_owner',uptime_seconds:99});
 let pending=true;
 const p=poll({watch:watchingOne(1),initialRows:[user],clock:()=>now,loadTraffic:async()=>({...snapshot([]),reader_status:'live',ownership_pending:pending,poll_min_interval_seconds:1})});
 await p.controller.refresh();
 const lost=p.updates.at(-1).rows[0];
 assert.equal(lost.checking,true);assert.equal(lost.online,false);assert.equal(currentUptime(lost),null);
 pending=false;await p.controller.refresh();
 assert.equal(p.updates.at(-1).rows[0].checking,false);p.controller.stop();
});
