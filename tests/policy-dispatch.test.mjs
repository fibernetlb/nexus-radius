import test from 'node:test';
import assert from 'node:assert/strict';
import { createPolicyDispatcher, DISPATCH_INTERVAL_MS } from '../src/policy-dispatch.mjs';

function fixture(count){
  const due = Array.from({length:count},(_,i)=>({id:i+1,disconnect:false}));
  const log=[],done=[],requests=[],checks=[];
  let clock=0,closing=false;
  const service={
    async reconcilePeriodic(stop) { checks.push(clock);return !stop(); },
    pendingActions(options) { requests.push(options);return due.slice(0,options.limit); },
    isActionActive(id) { return due.some(a=>a.id===id); },
    logRadiusAction(id,code) { log.push([id,code]); },
    completeAction(id,ok) {
      done.push([id,ok]);due.splice(due.findIndex(a=>a.id===id),1);
    }
  };
  const make=send=>createPolicyDispatcher(service,{now:()=>clock,stopped:()=>closing,send});
  return {service,due,log,done,requests,checks,make,advance:()=>{clock+=DISPATCH_INTERVAL_MS;},stop:()=>{closing=true;}};
}

test('a full queue drains eight at a time without rechecking all subscribers every wave',async()=>{
  const f=fixture(2300);
  let active=0,peak=0;
  const d=f.make(async()=>{
    active++;peak=Math.max(peak,active);
    await Promise.resolve();active--;return {ok:true,detail:'CoA acknowledged'};
  });
  for(let i=0;i<288;i++){await d.tick();f.advance();}
  assert.equal(peak,8);
  assert.equal(new Set(f.done.map(([id])=>id)).size,2300);
  assert.equal(f.done.length,2300);
  assert.equal(f.due.length,0);
  assert.ok(f.requests.every(r=>r.reconcile===false&&r.limit===8));
  assert.equal(f.checks.length,8);
  assert.equal(d.busy,false);
});
test('an unresponsive batch cannot overlap a new wave, even if another action errors',async()=>{
  const f=fixture(9),pending=Promise.withResolvers();
  f.service.isActionActive=id=>{if(id===1)throw Error('local error');return true;};
  const d=f.make(()=>pending.promise);
  const tick=d.tick();await new Promise(r=>setImmediate(r));
  assert.equal(d.busy,true);
  await d.tick();assert.equal(f.requests.length,1);
  pending.resolve({ok:true,detail:'CoA acknowledged'});
  await assert.rejects(tick,/local error/);
  assert.equal(f.done.length,7);assert.equal(d.busy,false);
});
test('withdrawn actions, rejected packets, and shutdown never turn into false delivery',async()=>{
  const f=fixture(4);
  f.service.isActionActive=id=>id!==1;
  f.due[2].disconnect=true;
  const d=f.make(async({id})=>{
    if(id===2)throw Error('invalid packet');
    return {ok:false,detail:'NAS rejected'};
  });
  await d.tick();
  assert.deepEqual(f.done,[[2,false],[3,false],[4,false]]);
  assert.ok(f.log.some(([id,code])=>id===3&&code==='DISCONNECT_ATTEMPT'));
  assert.ok(f.log.every(([id])=>id!==1));
  f.stop();await d.tick();assert.equal(f.requests.length,1);
});
test('stopping during a periodic check leaves queued traffic for the next process',async()=>{
  const f=fixture(1);
  f.service.reconcilePeriodic=async stop=>{f.stop();return !stop();};
  await f.make(()=>assert.fail()).tick();assert.equal(f.requests.length,0);
});
