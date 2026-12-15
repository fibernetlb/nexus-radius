import test from 'node:test';
import assert from 'node:assert/strict';
import {formatTrafficRate,trafficRateView,validateOnlineTrafficSnapshot,mergeOnlineTraffic,createOnlineUsersPoller,onlineUsersStyleRoute} from '../public/online-traffic.js';

const now=Date.parse('2026-12-16T12:00:00.000Z');
const row=(id='one',extra={})=>({id,username:'user-'+id,online:true,line_type:'fiber',archived:false,download_bps:12e6,upload_bps:2e6,traffic:{source:'radius_accounting_interval',status:'measured',complete:true,observed_at:new Date(now-10000).toISOString(),active_sessions:1,measured_sessions:1,interval_seconds_min:60,interval_seconds_max:60,freshness_seconds:180},...extra});
const snapshot=items=>({items,total:items.length,complete:true,truncated:false,observed_at:new Date(now).toISOString()});
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function scheduling(){let next=0;const tasks=new Map();return{tasks,schedule(fn,delay){assert.equal(delay,10000);tasks.set(++next,fn);return next;},cancel(id){tasks.delete(id);},async run(){const[id,fn]=tasks.entries().next().value??[];assert.ok(fn);tasks.delete(id);fn();await settle();}};}
class Page extends EventTarget{hidden=false;change(hidden){this.hidden=hidden;this.dispatchEvent(new Event('visibilitychange'));}}
function poll(options={}){const scheduler=scheduling(),documentRef=new Page(),updates=[],states=[];const controller=createOnlineUsersPoller({initialRows:[row()],loadTraffic:async()=>snapshot([row()]),reloadRows:async()=>[row()],onRows:(rows,value)=>updates.push({rows,value}),onState:state=>states.push(state),documentRef,schedule:scheduler.schedule,cancel:scheduler.cancel,...options});return{controller,scheduler,documentRef,updates,states};}

test('rate formatting keeps a measured zero distinct from missing values and uses decimal bit-rate units',()=>{
 assert.equal(formatTrafficRate(0),'0 bit/s');assert.equal(formatTrafficRate(320),'320 bit/s');assert.equal(formatTrafficRate(12000),'12 Kbit/s');assert.equal(formatTrafficRate(12e6),'12 Mbit/s');assert.equal(formatTrafficRate(1.5e9),'1.5 Gbit/s');
 assert.equal(formatTrafficRate(0.0001),'<0.001 bit/s');
 for(const value of[null,undefined,NaN,Infinity,-1,Number.MAX_SAFE_INTEGER+1,'12000'])assert.equal(formatTrafficRate(value),'—');
 const idle=row('idle',{download_bps:0,upload_bps:0});assert.equal(trafficRateView(idle,'download',{now}).value,0);
});

test('stale, future, partial, restricted, offline and incomplete intervals never appear as live numbers',()=>{
 const measured=row();assert.equal(trafficRateView(measured,'download',{now}).text,'12 Mbit/s');assert.match(trafficRateView(measured,'upload',{now}).title,/Average over 60 seconds/);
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

test('Online Users keeps its filter when switching dashboard styles without changing unrelated routes',()=>{
 assert.equal(onlineUsersStyleRoute('#subscribers?filter=online','reference'),'#ref/users?status=online');
 for(const status of['1','online'])assert.equal(onlineUsersStyleRoute('#ref/users?status='+status+'&usersFilter=all','clearline'),'#subscribers?filter=online');
 for(const hash of['#subscribers?filter=offline','#ref/users?status=3','#ref/users/archived?status=online','#ref/services'])assert.equal(onlineUsersStyleRoute(hash,'clearline'),null);
});
