import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createPingController,validatePingResult} from '../public/user-diagnostics.js';
import {pingStats} from '../public/ping-panel.js';

const sample=(delta=0,overrides={})=>({
  source:'nas_api',target:'192.0.2.1',subscriber_id:'demo',session_id:'current',
  observed_at:new Date(1900000000000+delta).toISOString(),reachable:true,completed:true,
  packets:{transmitted:1,received:1,loss_percent:0},timed_out:false,output_truncated:false,
  rtt_ms:{avg:8},ttl:62,raw:'internal only',...overrides
});
const result=overrides=>validatePingResult(sample(0,overrides),'demo');

test('Live Ping distinguishes loss, incomplete measurements and real zero latency',()=>{
  const reply=result({}),zero=result({rtt_ms:{avg:0}});
  const loss=result({reachable:false,rtt_ms:null,packets:{transmitted:1,received:0,loss_percent:100}});
  const incomplete=result({completed:false,reachable:null,packets:null,rtt_ms:null,timed_out:true});
  assert.equal(loss.outcome,'No reply');
  assert.equal(incomplete.outcome,'Timed out');
  assert.equal(reply.raw,undefined);
  assert.equal(pingStats([incomplete]).loss,null);
  assert.deepEqual(pingStats([reply,zero,loss,incomplete]),{known:3,received:2,loss:100/3,average:4,peak:8});
  assert.equal(pingStats([loss]).average,null);
  for(const changes of [{target:'not valid'},{subscriber_id:'other'},{source:'other'},{rtt_ms:{avg:Infinity}},
      {packets:{transmitted:1,received:1,loss_percent:100}},{packets:null},{observed_at:'invalid'}])
    assert.throws(()=>result(changes));
});

test('Ping stops before mixing sources, sessions or targets and discards replayed readings',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  for(const change of [{session_id:'new'},{source:'radius'},{target:'192.0.2.2'},{observed_at:sample().observed_at}]){
    const calls=[];
    const c=createPingController({subscriberId:'demo',request:async(path,{body})=>{
      calls.push(body);return calls.length===1?sample():sample(1000,change);
    }});
    await c.start();t.mock.timers.tick(1000);await setImmediate();
    assert.deepEqual(calls,[{live:true},{live:true,expected_source:'nas_api',expected_session_id:'current'}]);
    assert.equal(c.state.live,false);assert.equal(c.state.result,null);assert.ok(c.state.error);
    c.destroy();
  }
});

test('Hiding the page stops Ping, ignores late replies and never restarts in the background',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const page=new EventTarget(),view=new EventTarget(),pending=Promise.withResolvers();
  let calls=0;
  const c=createPingController({subscriberId:'demo',page,view,request:()=>{calls++;return pending.promise;}});
  const p=c.start();page.hidden=true;page.dispatchEvent(new Event('visibilitychange'));
  pending.resolve(sample());await p;page.hidden=false;page.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(30000);await setImmediate();
  assert.equal(calls,1);assert.equal(c.state.live,false);assert.equal(c.state.result,null);
  c.destroy();
});
