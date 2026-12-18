import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createTorchController} from '../public/user-diagnostics.js';

const sample=(i,changes={})=>({
 source:'nas_api',subscriber_id:'user',session_id:'session',target:'192.0.2.10',
 at:new Date(Date.UTC(2030,0,1,0,0,i)).toISOString(),sample_seconds:1,packet_limit:512,
 limited:false,flows:[],packets:0,...changes
});
function fixture(t,read=sample,readRates){
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-01T00:00:00Z')});
 const page=new EventTarget(),view=new EventTarget(),calls=[],gets=[];
 const controller=createTorchController({subscriberId:'user',page,view,request:async(path,{body,method})=>{
  if(method==='GET'){
   gets.push(path);
   return readRates(gets.length);
  }
  calls.push(body);return read(calls.length);
 }});
 t.after(()=>controller.destroy());
 const advance=async(ms=5000)=>{t.mock.timers.tick(ms);await setImmediate();};
 const hide=hidden=>{page.hidden=hidden;page.dispatchEvent(new Event('visibilitychange'));};
 return {page,view,controller,calls,advance,hide,gets};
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

for(const event of ['pagehide','hashchange']){
 test('Torch stops on '+event+' and requires an explicit restart',async t=>{
  const {view,controller:c,calls,advance}=fixture(t);
  await c.start();
  view.dispatchEvent(new Event(event));
  await advance(30000);
  assert.deepEqual(calls,[{}]);assert.equal(c.state.live,false);assert.equal(c.state.result,null);
  await c.start();await advance();assert.equal(calls.length,3);
 });
}

const rates=(down,ms=3000)=>({download_bps:down,upload_bps:100,observed_at:new Date().toISOString(),valid_for_ms:ms});
const frame=(value,extra={})=>({subscriber_id:'user',session_id:'session',target:'192.0.2.10',interface_rates:value,...extra});
const measuredSample=i=>sample(i,{interface_rates:rates(500)});

test('Empty flow samples and a slow NAS do not interrupt the independent interface refresh clock',async t=>{
 const slow=Promise.withResolvers();
 const {controller:c,calls,gets,advance}=fixture(t,i=>i===2?slow.promise:measuredSample(i),i=>frame(rates(i*1000)));
 await c.start();
 assert.equal(c.state.result.flows.length,0);assert.equal(c.state.rates.download_bps,500);
 await advance(999);assert.equal(gets.length,0);
 await advance(1);assert.equal(c.state.rates.download_bps,1000);
 await advance(1000);assert.equal(c.state.rates.download_bps,2000);
 assert.deepEqual(calls,[{},{expected_session_id:'session'}]);
 assert.deepEqual(gets,Array(2).fill('/users/user/torch-rates?session_id=session'));
 slow.resolve(measuredSample(2));await setImmediate();
 assert.equal(c.state.rates.download_bps,2000,'a slower capture cannot replace a newer rate');
 c.stop();await advance(5000);
 assert.equal(gets.length,2);assert.equal(c.state.rates,null);
});

test('Measured zero is distinct from a missing, malformed, repeated or expired interface counter',async t=>{
 let first;
 const {controller:c,advance}=fixture(t,i=>sample(i,{interface_rates:first??=rates(0,1500)}),
  i=>frame([first,rates(NaN),null,rates(750),rates(0)][i-1]));
 await c.start();assert.equal(c.state.rates.download_bps,0);
 await advance(1000);assert.equal(c.state.rates.download_bps,0);
 await advance(500);assert.equal(c.state.rates,null);
 await advance(500);assert.equal(c.state.rates,null);
 await advance(1000);assert.equal(c.state.rates,null);
 await advance(1000);assert.equal(c.state.rates.download_bps,750);
 await advance(1000);assert.equal(c.state.rates.download_bps,0);
});

test('Hidden Torch pauses both loops, discards late replies and resumes only its pinned session',async t=>{
 const flow=Promise.withResolvers(),counter=Promise.withResolvers();
 const {controller:c,advance,calls,gets,hide}=fixture(t,i=>i===2?flow.promise:measuredSample(i),
  i=>i===1?counter.promise:frame(rates(1300)));
 await c.start();await advance(1000);
 hide(true);assert.ok(c.state.paused&&c.state.live);assert.equal(c.state.rates,null);assert.equal(c.state.result,null);
 flow.resolve(measuredSample(2));counter.resolve(frame(rates(9000)));await setImmediate();
 await advance(20000);assert.equal(calls.length,2);assert.equal(gets.length,1);
 assert.equal(c.state.result,null);assert.equal(c.state.rates,null);
 hide(false);await advance(0);
 assert.equal(c.state.paused,false);assert.equal(c.state.rates.download_bps,1300);
 assert.deepEqual(calls,[{},{expected_session_id:'session'},{expected_session_id:'session'}]);
 assert.equal(gets.length,2);
 hide(true);c.stop();hide(false);await advance(15000);
 assert.equal(c.state.live,false);assert.equal(calls.length,3);assert.equal(gets.length,2);
});

test('A tab switch during the first request keeps its binding but discards the pre-switch sample',async t=>{
 const first=Promise.withResolvers();
 const {controller:c,hide,calls,gets,advance}=fixture(t,i=>i===1?first.promise:measuredSample(i),()=>frame(rates(2200)));
 const pending=c.start();hide(true);await advance(5000);hide(false);
 assert.equal(calls.length,1);
 first.resolve(measuredSample(1));await pending;
 assert.equal(c.state.result,null);await advance(0);
 assert.deepEqual(calls,[{},{expected_session_id:'session'}]);assert.equal(gets.length,1);
 assert.equal(c.state.result.at,sample(2).at);assert.equal(c.state.rates.download_bps,2200);
});

test('Scope loss or changed session during rate refresh stops both loops even with a capture in flight',async t=>{
 for(const change of [{subscriber_id:'other'},{session_id:'other'},{target:'192.0.2.99'},401,403,404,409]){
  await t.test(JSON.stringify(change),async sub=>{
   const next=Promise.withResolvers();
   const {controller:c,advance,calls,gets}=fixture(sub,i=>i===2?next.promise:measuredSample(i),()=>{
    if(typeof change==='number')throw Object.assign(Error('private detail'),{status:change});
    return frame(rates(20),change);
   });
   await c.start();await advance(1000);assert.equal(c.state.live,false);
   next.resolve(measuredSample(2));await setImmediate();await advance(5000);
   assert.equal(c.state.rates,null);assert.equal(c.state.result,null);
   assert.ok(c.state.error);assert.doesNotMatch(c.state.error,/private detail/);
   assert.equal(gets.length,1);assert.equal(calls.length,2);
  });
 }
});

test('Slow counter reads never overlap, expire in transit and honor edited intervals and Close',async t=>{
 const pending=Promise.withResolvers(),last=Promise.withResolvers();
 const {controller:c,advance,gets}=fixture(t,i=>i===1?measuredSample(i):sample(i,{interface_rates:null}),
  i=>i===1?pending.promise:last.promise);
 await c.start();await advance(1000);await advance(4000);
 assert.equal(c.state.rates,null);assert.equal(gets.length,1);
 c.setIntervalSeconds(5);
 pending.resolve(frame(rates(2500)));await setImmediate();
 assert.equal(c.state.rates,null);
 await advance(999);assert.equal(gets.length,1);
 await advance(1);assert.equal(gets.length,2);
 c.destroy();last.resolve(frame(rates(15)));await setImmediate();await advance(10000);
 assert.equal(c.state.rates,null);assert.equal(gets.length,2);
});

test('A long interval can recover from idle counters as soon as the capture returns a verified meter',async t=>{
 const pending=Promise.withResolvers();
 const {controller:c,advance,gets}=fixture(t,i=>i===1?measuredSample(i):pending.promise,()=>frame(null));
 c.setIntervalSeconds(10);await c.start();await advance(4000);
 assert.equal(c.state.rates,null);
 await advance(6000);assert.equal(gets.length,1);assert.equal(c.state.rates,null);
 await advance(1300);pending.resolve(measuredSample(2));await setImmediate();
 assert.equal(c.state.rates.download_bps,500);
});

test('Returning to the tab cannot switch a subscriber onto a replacement session',async t=>{
 const {controller:c,hide,advance,calls}=fixture(t,i=>sample(i,i===1?{}:{session_id:'replacement'}));
 await c.start();hide(true);await advance(6000);hide(false);await advance(0);
 assert.deepEqual(calls,[{},{expected_session_id:'session'}]);
 assert.equal(c.state.live,false);assert.equal(c.state.result,null);
 assert.match(c.state.error,/No verified live NAS session/);
});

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
