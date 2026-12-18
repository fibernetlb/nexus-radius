import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createTorchController} from '../public/user-diagnostics.js';

const sample=(i,changes={})=>({
 source:'nas_api',subscriber_id:'user',session_id:'session',target:'192.0.2.10',
 at:new Date(Date.UTC(2030,0,1,0,0,i)).toISOString(),sample_seconds:1,packet_limit:512,
 limited:false,flows:[],packets:0,...changes
});
function fixture(t,read=sample){
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-01T00:00:00Z')});
 const page=new EventTarget(),view=new EventTarget(),calls=[];
 const controller=createTorchController({subscriberId:'user',page,view,request:async(path,{body})=>{
  calls.push(body);return read(calls.length);
 }});
 t.after(()=>controller.destroy());
 const advance=async(ms=5000)=>{t.mock.timers.tick(ms);await setImmediate();};
 return {page,view,controller,calls,advance};
}

test('Live refresh defaults to one second, keeps the previous result and rejects overlapping starts',async t=>{
 const next=Promise.withResolvers();
 const {controller:c,calls,advance}=fixture(t,i=>i===2?next.promise:sample(i));
 assert.equal(c.state.intervalSeconds,1);
 await c.start();await c.run();await advance(999);
 assert.deepEqual(calls,[{}]);
 const previous=c.state.result;
 await advance(1);await advance(30000);
 assert.equal(c.state.busy,true);assert.equal(c.state.result,previous);
 assert.deepEqual(calls,[{},{expected_session_id:'session'}]);
 c.stop();await c.start();
 assert.equal(c.state.live,false);
 next.resolve(sample(2));await advance(50000);
 assert.equal(calls.length,2);assert.equal(c.state.result,null);
 await c.start();assert.deepEqual(calls[2],{});
});

test('Editing during a request uses the latest interval and a slow reading never queues catch-up requests',async t=>{
 const first=Promise.withResolvers(),second=Promise.withResolvers();
 const {controller:c,calls,advance}=fixture(t,i=>i===1?first.promise:i===2?second.promise:sample(i));
 const pending=c.start();
 await advance(400);
 assert.equal(c.setIntervalSeconds(4),true);
 first.resolve(sample(1));await pending;
 await advance(3599);assert.equal(calls.length,1);
 await advance(1);assert.equal(calls.length,2);
 c.setIntervalSeconds(1);await advance(7300);assert.equal(calls.length,2);
 second.resolve(sample(2));await setImmediate();await advance(0);
 assert.equal(calls.length,3);
 await advance(999);assert.equal(calls.length,3);
 await advance(1);assert.equal(calls.length,4);
});

test('Only whole seconds from 1 to 60 are accepted and reducing the interval removes the old timer',async t=>{
 const {controller:c,calls,advance}=fixture(t);
 assert.equal(c.setIntervalSeconds(60),true);
 for(const n of [0,-1,'3',1.5,61,NaN,Infinity,null])assert.equal(c.setIntervalSeconds(n),false);
 assert.equal(c.state.intervalSeconds,60);
 await c.start();await advance(59000);assert.equal(calls.length,1);
 c.setIntervalSeconds(2);await advance(0);assert.equal(calls.length,2);
 await advance(1000);assert.equal(calls.length,2);
 await advance(1000);assert.equal(calls.length,3);
});

test('Corrupt or blocked browser preferences leave a working one-second default',async t=>{
 for(const store of [{getItem:()=>'-9'},{getItem:()=>'3.1'},null]){
  const view={get localStorage(){if(!store)throw Error('Storage blocked');return store;}};
  const c=createTorchController({subscriberId:'user',operatorId:'local',view,request:async()=>sample(1)});
  t.after(()=>c.destroy());
  assert.equal(c.state.intervalSeconds,1);
  assert.equal(c.setIntervalSeconds(4),true);assert.equal(c.state.intervalSeconds,4);
 }
});

for(const event of ['visibilitychange','pagehide','hashchange']){
 test('Torch stops on '+event+' and requires an explicit restart',async t=>{
  const {page,view,controller:c,calls,advance}=fixture(t);
  await c.start();
  if(event==='visibilitychange'){
   page.hidden=true;page.dispatchEvent(new Event(event));await c.start();
   page.hidden=false;page.dispatchEvent(new Event(event));
  }else view.dispatchEvent(new Event(event));
  await advance(30000);
  assert.deepEqual(calls,[{}]);assert.equal(c.state.live,false);assert.equal(c.state.result,null);
  await c.start();await advance();assert.equal(calls.length,3);
 });
}

test('A busy NAS gets one delayed retry per sample, keeping the session check',async t=>{
 const {controller:c,calls,advance}=fixture(t,i=>{
  if(i>1)throw Object.assign(Error('transport detail'),{status:429});
  return sample(i);
 });
 await c.start();await advance();
 assert.equal(c.state.live,true);assert.match(c.state.status,/Retrying/);
 await advance(4999);assert.equal(calls.length,2);
 await advance(1);await advance();
 assert.deepEqual(calls,[{},{expected_session_id:'session'},{expected_session_id:'session'}]);
 assert.equal(c.state.live,false);assert.equal(c.state.result,null);
 assert.doesNotMatch(c.state.error,/transport detail/);
});

test('Live Torch fails closed on an invalid session, changed address, replay, lost permissions or invalid response',async t=>{
 for(const change of [{session_id:''},{session_id:'next'},{target:'192.0.2.23'},{at:sample(1).at},{source:'other'},403,409,503]){
  await t.test(JSON.stringify(change),async sub=>{
   const {controller:c,calls,advance}=fixture(sub,i=>{
    if(i===1)return sample(i);
    if(typeof change==='number')throw Object.assign(Error('diagnostic detail'),{status:change});
    return sample(i,change);
   });
   await c.start();await advance();await advance();
   assert.equal(c.state.live,false);assert.equal(c.state.result,null);
   assert.equal(calls.length,2);assert.ok(c.state.error);assert.doesNotMatch(c.state.error,/diagnostic detail/);
  });
 }
});
