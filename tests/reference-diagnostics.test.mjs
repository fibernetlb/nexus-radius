import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createReferenceDiagnostics, normalizePingTarget, parsePingResult, runFixedPing } from '../src/reference-diagnostics.mjs';

const good = '3 packets transmitted, 3 received, 0% packet loss, time 2003ms\nrtt min/avg/max/mdev = 1.200/2.300/3.400/0.500 ms\n';
const lost = '3 packets transmitted, 0 received, +3 errors, 100% packet loss, time 2034ms\n';
const single = '1 packets transmitted, 1 received, 0% packet loss, time 0ms\nrtt min/avg/max/mdev = 2.230/2.230/2.230/0.000 ms\n';
function fixture(t,runner=async()=>({code:0,stdout:good,stderr:''})) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE resellers(id TEXT PRIMARY KEY,status TEXT NOT NULL);INSERT INTO resellers VALUES('r1','active'),('r2','active');
    CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT NOT NULL,reseller_id TEXT,status TEXT NOT NULL);INSERT INTO operators VALUES('a1','admin',NULL,'active'),('a2','admin',NULL,'active'),('o1','reseller','r1','active'),('o2','reseller','r2','active'),('ro','reseller','r1','active');
    CREATE TABLE subscribers(id TEXT PRIMARY KEY,reseller_id TEXT);INSERT INTO subscribers VALUES('s1','r1'),('s2','r2');
    CREATE TABLE sessions(id TEXT PRIMARY KEY,subscriber_id TEXT,framed_ip TEXT,last_seen TEXT,ended_at TEXT);
    CREATE TABLE reference_operator_access(operator_id TEXT PRIMARY KEY);
    CREATE TABLE ping_audit(actor_id TEXT,action TEXT,detail TEXT,reseller_id TEXT);`);
  const clock={now:Date.parse('2026-12-14T12:00:00Z')},calls=[],state={auditFailure:false};
  const get=(sql,...args)=>db.prepare(sql).get(...args),run=(sql,...args)=>db.prepare(sql).run(...args);
  run('INSERT INTO sessions VALUES(?,?,?,?,NULL)','fresh','s1','198.18.0.20',new Date(clock.now).toISOString());run('INSERT INTO sessions VALUES(?,?,?,?,NULL)','other','s2','198.18.0.30',new Date(clock.now).toISOString());
  const ctx={db,get,now:()=>clock.now,check(actor){if(!actor)throw Object.assign(Error('Sign in'),{status:401});},fail(status,message){throw Object.assign(Error(message),{status});},audit(actor,action,detail,resellerId){if(state.auditFailure)throw Error('Audit unavailable');run('INSERT INTO ping_audit VALUES(?,?,?,?)',actor.id,action,detail,resellerId);},runner:async(target,options)=>{calls.push({target,options});return runner(target,options);}};
  const api=createReferenceDiagnostics(ctx);t.after(()=>api.close());const admin={id:'a1',role:'admin'},second={id:'a2',role:'admin'},owner={id:'o1',role:'reseller',reseller_id:'r1'},other={id:'o2',role:'reseller',reseller_id:'r2'},reader={id:'ro',role:'reseller',reseller_id:'r1',read_only:true};
  const ping=(actor=admin,user='s1',body={})=>api.handle({actor,method:'POST',path:`/users/${user}/actions/ping`,body});
  return{db,get,run,clock,calls,state,ctx,api,admin,second,owner,other,reader,ping};
}
class Child extends EventEmitter {constructor(){super();this.stdout=new EventEmitter();this.stderr=new EventEmitter();this.kills=[];}kill(signal){this.kills.push(signal);queueMicrotask(()=>this.emit('close',null,signal));return true;}}
function spawnHarness(){const child=new Child(),calls=[],timers=[];let cleared=0;return{child,calls,timers,get cleared(){return cleared;},options:{platform:'linux',executableCheck:async()=>true,spawnImpl:(...args)=>{calls.push(args);return child;},setTimer:(fn,ms)=>{timers.push({fn,ms});return 1;},clearTimer:()=>cleared++}};}

test('only a fresh owned accounting session determines the diagnostic target and observed result',async t=>{
  const f=fixture(t);f.run('INSERT INTO sessions VALUES(?,?,?,?,NULL)','old','s1','198.18.0.99',new Date(f.clock.now-60000).toISOString());f.run('INSERT INTO sessions VALUES(?,?,?,?,?)','ended','s1','198.18.0.100',new Date(f.clock.now+1000).toISOString(),new Date(f.clock.now).toISOString());const response=await f.ping(f.owner);assert.equal(response.data.target,'198.18.0.20');assert.equal(response.data.session_id,'fresh');assert.equal(response.data.reachable,true);assert.deepEqual(response.data.packets,{transmitted:3,received:3,loss_percent:0});assert.equal(response.data.rtt_ms.avg,2.3);assert.equal(response.data.completed,true);assert.equal(f.calls.length,1);assert.equal(f.get('SELECT COUNT(*) n FROM ping_audit').n,2);assert.match(response.data.basis,/accounting/);
});

test('stored identity/scope, reseller status and live readonly links defeat forged or stale actors',async t=>{
  const f=fixture(t);await assert.rejects(f.ping(f.other),{status:404});await assert.rejects(f.ping({...f.other,role:'admin'}),{status:404});f.run("INSERT INTO reference_operator_access VALUES('ro')");await assert.rejects(f.ping({...f.reader,read_only:false}),{status:403});f.run("UPDATE operators SET status='suspended' WHERE id='o1'");await assert.rejects(f.ping(f.owner),{status:401});assert.equal(f.calls.length,0);
});

test('missing/stale/future/ended sessions and caller hosts or command arguments never run a probe',async t=>{
  const f=fixture(t);for(const body of [{host:'127.0.0.1'},{command:'id'},{count:999},{request_id:'not-financial'},[]])await assert.rejects(f.ping(f.admin,'s1',body),{status:400});f.run('UPDATE sessions SET last_seen=? WHERE subscriber_id=?',new Date(f.clock.now-180001).toISOString(),'s1');await assert.rejects(f.ping(),{status:409});f.run('UPDATE sessions SET last_seen=? WHERE subscriber_id=?',new Date(f.clock.now+6000).toISOString(),'s1');await assert.rejects(f.ping(),{status:409});f.run('UPDATE sessions SET last_seen=?,ended_at=? WHERE subscriber_id=?',new Date(f.clock.now).toISOString(),new Date(f.clock.now).toISOString(),'s1');await assert.rejects(f.ping(),{status:409});assert.equal(f.calls.length,0);assert.equal(f.api.handle({method:'GET',path:'/users'}),undefined);assert.throws(()=>f.api.handle({actor:f.admin,method:'GET',path:'/users/s1/actions/ping'}),{status:405});
});

test('numeric canonical IP restrictions reject loopback/link-local/multicast/broadcast and injection',()=>{
  for(const address of ['localhost','198.18.0.1;reboot','-c100',' 198.18.0.1','0.0.0.0','0.1.2.3','127.0.0.1','169.254.1.1','224.0.0.1','255.255.255.255','198.18.0.255','::','::1','fe80::1','ff02::1','::ffff:127.0.0.1','fe80::1%eth0'])assert.throws(()=>normalizePingTarget(address),{status:409},address);
  assert.deepEqual(normalizePingTarget('198.18.0.1'),{address:'198.18.0.1',family:4});assert.deepEqual(normalizePingTarget('2001:0DB8:0:0::12'),{address:'2001:db8::12',family:6});assert.equal(normalizePingTarget('fd00::12').family,6);
});

test('fixed runner builds only numeric Linux ping arguments, without a shell or network test traffic',async()=>{
  for(const address of ['198.18.0.20','2001:db8::12']){const h=spawnHarness(),promise=runFixedPing(address,h.options);await Promise.resolve();assert.equal(h.calls.length,1);const[binary,args,options]=h.calls[0];assert.equal(binary,'/usr/bin/ping');assert.deepEqual(args,['-n','-c','3','-W','1','-w','5',...(address.includes(':')?['-6']:[]),address]);assert.equal(options.shell,false);assert.equal(options.env.LC_ALL,'C');assert.equal(h.timers[0].ms,6000);h.child.stdout.emit('data',Buffer.from(good));h.child.emit('close',0,null);const result=await promise;assert.equal(result.stdout,good);assert.equal(result.timed_out,false);assert.equal(h.cleared,1);}
});

test('fixed runner reports platform/executable/spawn failures truthfully',async()=>{
  await assert.rejects(runFixedPing('198.18.0.1',{platform:'win32'}),{status:503});await assert.rejects(runFixedPing('198.18.0.1',{platform:'linux',executableCheck:async()=>false}),{status:503});const h=spawnHarness(),promise=runFixedPing('198.18.0.1',h.options);await Promise.resolve();h.child.emit('error',Error('EACCES'));await assert.rejects(promise,{status:503});
});

test('live RADIUS Ping keeps the fixed numeric target and sends one echo per sample',async()=>{
  const h=spawnHarness(),pending=runFixedPing('198.18.0.20',{...h.options,live:true});
  await Promise.resolve();
  assert.deepEqual(h.calls[0][1],['-n','-c','1','-W','1','-w','5','198.18.0.20']);
  assert.equal(h.calls[0][2].shell,false);
  h.child.stdout.emit('data',Buffer.from(single));
  h.child.emit('close',0,null);
  assert.equal((await pending).stdout,single);
});

test('live RADIUS Ping repeats only for the same successful session and respects early arrivals',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(t,async()=>({code:0,stdout:single}));
  const start={live:true},first=(await f.ping(f.owner,'s1',start)).data;
  assert.deepEqual(first.packets,{transmitted:1,received:1,loss_percent:0});
  assert.equal(first.raw,'');assert.equal(first.source,'radius');assert.equal(first.rtt_ms.avg,2.23);
  assert.equal(f.calls[0].options.live,true);
  const body={live:true,expected_session_id:first.session_id,expected_source:first.source};
  f.clock.now+=890;
  await assert.rejects(f.ping(f.owner,'s1',body),{status:429});
  f.clock.now+=90;
  const pending=f.ping(f.owner,'s1',body);
  assert.equal(f.calls.length,1);
  await assert.rejects(f.ping(f.owner,'s1',body),{status:429});
  f.clock.now+=20;t.mock.timers.tick(20);
  assert.equal((await pending).data.target,first.target);
  f.clock.now+=1000;
  await assert.rejects(f.ping(f.owner,'s1',{}),{status:429});
  await assert.rejects(f.ping(f.owner,'s1',start),{status:429});
  f.run("UPDATE sessions SET framed_ip='198.18.0.22' WHERE id='fresh'");
  await assert.rejects(f.ping(f.owner,'s1',body),{status:409});
  assert.equal(f.calls.length,2);
});

test('live RADIUS Ping rejects caller targets, unpaired guards and changed sessions before a probe',async t=>{
  const f=fixture(t),repeat={live:true,expected_session_id:'fresh',expected_source:'radius'};
  for(const body of [{live:0},{live:'true'},{live:true,host:'198.18.0.1'},{live:true,count:1},
    {live:true,expected_session_id:'fresh'},{live:true,expected_source:'radius'},{...repeat,expected_session_id:'../other'},
    {...repeat,expected_source:'other'},{...repeat,ip:'198.18.0.99'}])
    await assert.rejects(f.ping(f.owner,'s1',body),{status:400});
  await assert.rejects(f.api.handle({actor:f.admin,method:'POST',path:'/users/s1/actions/ping',body:{live:true},query:{target:'x'}}),{status:400});
  await assert.rejects(f.ping(f.owner,'s1',{...repeat,expected_source:'nas_api'}),{status:409});
  await assert.rejects(f.ping(f.owner,'s1',{...repeat,expected_session_id:'other'}),{status:409});
  await assert.rejects(f.ping(f.reader,'s1',repeat),{status:403});
  await assert.rejects(f.ping(f.other,'s1',repeat),{status:404});
  assert.equal(f.calls.length,0);
});

test('live RADIUS Ping rechecks the operator, target and freshness after awaiting a result',async t=>{
  for(const [status,alter] of [
    [401,f=>f.run("UPDATE operators SET status='suspended' WHERE id='o1'")],
    [404,f=>f.run("UPDATE subscribers SET reseller_id='r2' WHERE id='s1'")],
    [409,f=>f.run("UPDATE sessions SET ended_at=last_seen WHERE id='fresh'")],
    [409,f=>f.run("UPDATE sessions SET framed_ip='198.18.0.90' WHERE id='fresh'")],
    [409,f=>{f.clock.now+=180000;}]]){
    const f=fixture(t,async()=>{alter(f);return {code:0,stdout:single};});
    await assert.rejects(f.ping(f.owner,'s1',{live:true}),{status});
    assert.equal(f.calls.length,1);
  }
});

test('a measured lost echo can repeat while an incomplete RADIUS sample never grants fast repeats',async t=>{
  const f=fixture(t,async()=>f.calls.length===1?{code:1,stdout:'1 packets transmitted, 0 received, 100% packet loss'}:{code:null,timed_out:true});
  const first=(await f.ping(f.admin,'s1',{live:true})).data;
  assert.equal(first.reachable,false);assert.equal(first.completed,true);
  const body={live:true,expected_session_id:first.session_id,expected_source:first.source};
  f.clock.now+=1000;
  const unknown=(await f.ping(f.admin,'s1',body)).data;
  assert.equal(unknown.completed,false);assert.equal(unknown.reachable,null);
  f.clock.now+=1000;
  await assert.rejects(f.ping(f.admin,'s1',body),{status:429});
});

test('fixed runner kills on its six-second timeout, external cancellation and combined output limit',async()=>{
  const timeout=spawnHarness(),pending=runFixedPing('198.18.0.1',timeout.options);await Promise.resolve();timeout.timers[0].fn();const timed=await pending;assert.equal(timed.timed_out,true);assert.deepEqual(timeout.child.kills,['SIGKILL']);
  const cancel=spawnHarness(),controller=new AbortController(),aborting=runFixedPing('198.18.0.1',{...cancel.options,signal:controller.signal});await Promise.resolve();controller.abort();assert.equal((await aborting).aborted,true);assert.deepEqual(cancel.child.kills,['SIGKILL']);
  const large=spawnHarness(),overflow=runFixedPing('198.18.0.1',large.options);await Promise.resolve();large.child.stdout.emit('data',Buffer.alloc(8000,65));large.child.stderr.emit('data',Buffer.alloc(1000,66));const limited=await overflow;assert.equal(Buffer.byteLength(limited.stdout)+Buffer.byteLength(limited.stderr),8192);assert.equal(limited.output_truncated,true);assert.deepEqual(large.child.kills,['SIGKILL']);
});

test('global two-job bound and five-second operator cooldown are shared across module factories',async t=>{
  const resolvers=[],f=fixture(t,()=>new Promise(resolve=>resolvers.push(resolve))),second=createReferenceDiagnostics(f.ctx);t.after(()=>second.close());const one=f.ping(f.admin),two=second.handle({actor:f.owner,method:'POST',path:'/users/s1/actions/ping',body:{}});await assert.rejects(f.ping(f.second),{status:429,retry_after:1});assert.equal(f.calls.length,2);resolvers.forEach(resolve=>resolve({code:0,stdout:good}));await Promise.all([one,two]);await assert.rejects(second.handle({actor:f.admin,method:'POST',path:'/users/s1/actions/ping',body:{}}),{status:429,retry_after:5});f.clock.now+=5000;const next=f.ping(f.admin);resolvers.at(-1)({code:0,stdout:good});assert.equal((await next).data.completed,true);
});

test('loss, unknown summaries, timeout and oversized output are never fabricated as a successful echo',async t=>{
  for(const [result,expected]of [[{code:1,stdout:lost},false],[{code:0,stdout:'unrecognized ping output'},null],[{code:null,stdout:'',timed_out:true},null],[{code:0,stdout:good+'A'.repeat(9000)},true]]){const f=fixture(t,async()=>result),response=(await f.ping()).data;assert.equal(response.reachable,expected);if(result.timed_out||result.stdout.includes('AAAA')||!response.packets)assert.equal(response.completed,false);assert.ok(Buffer.byteLength(response.raw)<=8192);}
  assert.equal(parsePingResult('999 packets transmitted, 999 received, 0% packet loss').packets,null);
});

test('permission and route failures are clear, cooldowns remain bounded, and close aborts owned work',async t=>{
  const denied=fixture(t,async()=>({code:2,stderr:'ping: socket: Operation not permitted'}));await assert.rejects(denied.ping(),{status:503,message:/not permitted/});
  const route=fixture(t,async()=>({code:2,stderr:'ping: connect: Network is unreachable'}));await assert.rejects(route.ping(),{status:503,message:/no usable route/});
  const running=fixture(t,(target,{signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve({code:null,aborted:true}),{once:true})));const active=running.ping();const rejected=assert.rejects(active,{status:503});await running.api.close();await rejected;await assert.rejects(running.ping(running.second),{status:503,message:/closing/});
});
