import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function fixture(t,{owned=false,timers=false}={}){
  t.mock.timers.enable({apis:timers?['Date','setTimeout']:['Date'],now:Date.parse('2034-06-16T12:00:00Z')});
  const iso=()=>new Date().toISOString(),password=randomUUID(),host='192.0.2.20';
  const row={sid:'SID01',username:'torch-fixture',ip:'198.51.100.20',instance:1,ifname:'ppp1',ifindex:1,
    interval_seconds:1,download_bps:3000,upload_bps:2000,observed_at:iso()};
  const frame={configured:true,host,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',
    has_credentials:true,interval_seconds:1,observed_at:iso(),items:[row]};
  const advance=ms=>{
    t.mock.timers.tick(ms);
    frame.observed_at=iso();
    for(const item of frame.items)item.observed_at=frame.observed_at;
  };
  const calls=[],client={
    snapshot:()=>frame,demand(){},invalidate(){},close(){},
    async diagnostic(action,identity){
      calls.push({action,identity});
      await client.onSample?.();
      return action==='ping'?{at:iso(),reachable:true,rtt_ms:2,bytes:64,ttl:64}:
        {at:iso(),packets:0,flows:[],sample_seconds:1,packet_limit:512,limited:false};
    }
  };
  const s=createService({dbPath:':memory:',timezone:'UTC',encryptionKey:randomBytes(32).toString('hex'),
    adminEmail:'torch-admin',adminPassword:password,liveTrafficClient:client});
  t.after(()=>s.close());
  const admin=s.login('torch-admin',password).actor;
  const reseller=name=>s.createReseller(admin,{name,email:name+'@example.test',password});
  const owner=owned?reseller('owner'):null;
  const plan=s.createPlan(admin,{name:'Daily',price_cents:1200,currency:'USD',cycle_days:30,daily_quota_bytes:100000,
    down_kbps:10000,up_kbps:5000,fup_down_kbps:500,fup_up_kbps:200});
  const sub=s.createSubscriber(admin,{name:'Torch fixture',username:row.username,password,plan_id:plan.id,reseller_id:owner?.id});
  s.referenceRequest({actor:admin,method:'POST',path:'/nases',query:{},body:{type:'linux',name:'Fixture',
    ip:host,exporter_ip:host,secret:randomUUID(),api_user:'fixture',api_password:randomUUID(),api_port:8443,ping_via_api:true}});
  function account(status,reading=row){
    if(status==='Start')s.recordRadiusPostAuth({nas_ip:host,username_hex:Buffer.from(reading.username).toString('hex'),reply_code:'Access-Accept'});
    s.accounting({'User-Name':reading.username,'NAS-IP-Address':host,'Acct-Session-Id':reading.sid,
      'Framed-IP-Address':reading.ip,'Acct-Status-Type':status,'Event-Timestamp':iso()});
  }
  account('Start');
  const target=id=>async(body={},actor=admin,action='torch',query={})=>
    (await s.referenceRequest({actor,method:'POST',path:'/users/'+id+'/actions/'+action,body,query})).data;
  function anotherSubscriber(resellerId){
    const reading={...row,username:'another-fixture',sid:'SID99',ip:'198.51.100.99',ifname:'ppp99',ifindex:99};
    const user=s.createSubscriber(admin,{name:'Another fixture',username:reading.username,password,plan_id:plan.id,reseller_id:resellerId});
    frame.items.push(reading);
    account('Start',reading);
    return target(user.id);
  }
  return {s,admin,sub,owner,reseller,password,calls,client,row,request:target(sub.id),anotherSubscriber,advance,account};
}

test('Torch repeats at one second using the returned session and only the server-selected NAS identity',async t=>{
  const {request,calls,advance,row}=fixture(t);
  const first=await request(),body={expected_session_id:first.session_id};
  assert.ok(first.session_id);
  assert.notEqual(first.session_id,row.sid);
  assert.equal(first.target,row.ip);
  advance(850);
  await assert.rejects(request(body),{status:429});
  assert.equal(calls.length,1);
  advance(150);
  const next=await request(body);
  assert.equal(next.session_id,first.session_id);
  assert.notEqual(next.at,first.at);
  advance(899);
  await assert.rejects(request(body),{status:429});
  advance(101);
  assert.equal((await request(body)).session_id,first.session_id);
  assert.deepEqual(calls,Array(3).fill({action:'torch',identity:{instance:row.instance,sid:row.sid,username:row.username}}));
});

test('early same-session refresh reserves its slot, waits for one second and checks again before sampling',async t=>{
  const {request,advance,account,calls}=fixture(t,{timers:true});
  const first=await request(),body={expected_session_id:first.session_id};
  advance(990);
  const pending=request(body);
  await assert.rejects(request(body),{status:429});
  advance(9);
  await Promise.resolve();
  assert.equal(calls.length,1);
  advance(1);
  assert.equal(Date.parse((await pending).at)-Date.parse(first.at),1000);
  assert.equal(calls.length,2);
  advance(900);
  const stopped=request(body);
  advance(50);
  account('Stop');
  advance(50);
  await assert.rejects(stopped,{status:409});
  assert.equal(calls.length,2);
});

test('fast refresh is specific to the previous operator, subscriber and successful Torch session',async t=>{
  const {s,owner,password,request,advance,calls,anotherSubscriber}=fixture(t,{owned:true});
  const other=anotherSubscriber(owner.id),partner=s.login(owner.email,password).actor;
  const body={expected_session_id:(await request()).session_id};
  const ping=await request({},partner,'ping');
  assert.equal(ping.session_id,body.expected_session_id);
  advance(1000);
  await assert.rejects(request(body,partner),{status:429});
  await assert.rejects(other(body),{status:429});
  await assert.rejects(request({expected_session_id:'different-session'}),{status:429});
  assert.equal(calls.length,2);
  await request(body);
  advance(4999);
  await assert.rejects(request(),{status:429});
  await assert.rejects(other(),{status:429});
  await assert.rejects(request({},undefined,'ping'),{status:429});
  advance(1);
  await request({},undefined,'ping');
  advance(4999);
  await assert.rejects(request(body),{status:429});
  await assert.rejects(request({},undefined,'ping'),{status:429});
  advance(1);
  await other();
  assert.deepEqual(calls.map(call=>call.action),['torch','ping','torch','ping','torch']);
});

test('Torch measures start to start and a failed sample loses fast refresh eligibility',async t=>{
  const {request,client,advance,calls}=fixture(t);
  client.onSample=()=>advance(850);
  const body={expected_session_id:(await request()).session_id};
  advance(150);
  assert.equal((await request(body)).session_id,body.expected_session_id);
  client.onSample=()=>{throw new Error('Synthetic sample unavailable');};
  advance(150);
  await assert.rejects(request(body),/Synthetic sample unavailable/);
  client.onSample=undefined;
  advance(4999);
  await assert.rejects(request(body),{status:429});
  advance(1);
  await request(body);
  assert.equal(calls.length,4);
});

test('long samples never overlap for one operator and keep the shared two-job limit',async t=>{
  const {request,anotherSubscriber,s,owner,reseller,password,client,advance,calls}=fixture(t,{owned:true});
  const second=reseller('other'),other=anotherSubscriber(second.id);
  const partner=s.login(owner.email,password).actor,third=s.login(second.email,password).actor;
  const body={expected_session_id:(await request()).session_id};
  advance(1000);
  const hold=Promise.withResolvers();
  client.onSample=()=>hold.promise;
  const firstJob=request(body);
  advance(6000);
  await assert.rejects(request(body),{status:429});
  await assert.rejects(request({},undefined,'ping'),{status:429});
  const secondJob=request({},partner);
  await assert.rejects(other({},third),{status:429});
  assert.equal(calls.length,3);
  hold.resolve();
  await Promise.all([firstJob,secondJob]);
  await request(body);
  await other({},third);
  assert.equal(calls.length,5);
});

test('Torch accepts only an optional session ID, and one-shot NAS ping requires an empty body',async t=>{
  const {request,calls}=fixture(t);
  const valid={expected_session_id:'fixture-session'};
  for(const value of [null,0,false,{},[], '', 'a b','/target', 'x'.repeat(129)])
    await assert.rejects(request({expected_session_id:value}),{status:400});
  for(const body of [{target:'198.51.100.20'},{...valid,username:'other'},{...valid,instance:2},[]])
    await assert.rejects(request(body),{status:400});
  await assert.rejects(request({},undefined,'torch',valid),{status:400});
  await assert.rejects(request(valid,undefined,'ping'),{status:400});
  assert.equal(calls.length,0);
  assert.equal((await request({},undefined,'ping')).reachable,true);
  assert.deepEqual(calls.map(call=>call.action),['ping']);
});

test('live NAS Ping repeats for the same session without sharing accelerated cadence with Torch',async t=>{
  const {request,calls,advance,row}=fixture(t);
  const ping=body=>request(body,undefined,'ping');
  const first=await ping({live:true});
  const repeat={live:true,expected_session_id:first.session_id,expected_source:first.source};
  assert.equal(first.source,'nas_api');assert.equal(first.target,row.ip);
  assert.equal(first.packets.transmitted,1);assert.equal(first.rtt_ms.avg,2);
  advance(850);
  await assert.rejects(ping(repeat),{status:429});
  advance(150);
  await assert.rejects(request({expected_session_id:first.session_id}),{status:429});
  await assert.rejects(ping({live:true}),{status:429});
  assert.equal((await ping(repeat)).session_id,first.session_id);
  assert.deepEqual(calls,Array(2).fill({action:'ping',identity:{instance:row.instance,sid:row.sid,username:row.username}}));
  advance(5000);
  await request();
  advance(1000);
  await assert.rejects(ping(repeat),{status:429});
  assert.equal(calls.length,3);
});

test('live NAS Ping rejects changed source, mismatched session and any target selectors',async t=>{
  const {request,calls,advance,account,row}=fixture(t);
  const ping=body=>request(body,undefined,'ping');
  const first=await ping({live:true});
  const repeat={live:true,expected_session_id:first.session_id,expected_source:first.source};
  for(const body of [{live:'1'},{...repeat,target:row.ip},{live:true,expected_source:'nas_api'},
    {...repeat,expected_session_id:''},{...repeat,expected_source:'other'}])
    await assert.rejects(ping(body),{status:400});
  await assert.rejects(ping({...repeat,expected_source:'radius'}),{status:409});
  await assert.rejects(ping({...repeat,expected_session_id:'different'}),{status:409});
  advance(5000);account('Stop');row.sid='new-sid';account('Start');
  await assert.rejects(ping(repeat),{status:409});
  assert.equal(calls.length,1);
});

test('live NAS Ping rechecks the route, active accounting and access after sampling',async t=>{
  for(const [reason,status,change] of [
    ['accounting stopped',409,f=>f.account('Stop')],
    ['accounting stale',409,f=>f.advance(180000)],
    ['address changed',409,f=>{f.row.ip='198.51.100.199';}],
    ['source changed',409,f=>f.s.db.prepare("UPDATE reference_settings SET payload_json='{}' WHERE section LIKE 'nas:%'").run()],
    ['ownership changed',404,f=>f.s.db.prepare('UPDATE subscribers SET reseller_id=NULL WHERE id=?').run(f.sub.id)]
  ]){
    await t.test(reason,async child=>{
      const f=fixture(child,{owned:true}),actor=f.s.login(f.owner.email,f.password).actor;
      const ping=body=>f.request(body,actor,'ping');
      const first=await ping({live:true});
      f.advance(1000);
      f.client.onSample=()=>change(f);
      await assert.rejects(ping({live:true,expected_source:first.source,expected_session_id:first.session_id}),{status});
      assert.equal(f.calls.length,2);
    });
  }
});

test('Torch stops before sampling an ended session, even after the same subscriber reconnects',async t=>{
  const {request,account,row,advance,calls}=fixture(t);
  const first=await request(),body={expected_session_id:first.session_id};
  advance(5000);
  account('Stop');
  await assert.rejects(request(body),{status:409});
  advance(5000);
  row.sid='SID02';
  account('Start');
  await assert.rejects(request(body),{status:409});
  assert.equal(calls.length,1);
  advance(5000);
  assert.notEqual((await request()).session_id,first.session_id);
  assert.equal(calls[1].identity.sid,'SID02');
});

test('Read-only operators cannot start or repeat Torch even with a valid session ID in their scope',async t=>{
  const {request,s,admin,owner,calls}=fixture(t,{owned:true});
  const write=(path,body)=>s.referenceRequest({actor:admin,method:'POST',path,body,query:{}}).data;
  const group=write('/permissions/groups',{name:'Subscriber viewers',permissions:['view_users']});
  const profile=write('/readonly-users',{name:'Viewer',username:'torch-viewer',disabled:false,
    reseller_ids:[owner.id],permission_group_ids:[group.id]});
  const password=randomUUID();
  write('/readonly-users/'+profile.id+'/activate',{revision:profile.revision,reseller_id:owner.id,password});
  const reader=s.login('torch-viewer',password).actor;
  assert.equal(reader.read_only,true);
  await assert.rejects(request({},reader),{status:403});
  const first=await request();
  await assert.rejects(request({expected_session_id:first.session_id},reader),{status:403});
  assert.equal(calls.length,1);
});

test('Torch session IDs grant no access across resellers and a transfer during sampling discards the result',async t=>{
  const {request,advance,s,sub,owner,reseller,password,client,calls}=fixture(t,{owned:true});
  const other=reseller('other'),actor=s.login(owner.email,password).actor;
  const body={expected_session_id:(await request({},actor)).session_id};
  advance(5000);
  await assert.rejects(request(body,s.login(other.email,password).actor),{status:404});
  assert.equal(calls.length,1);
  client.onSample=()=>s.db.prepare('UPDATE subscribers SET reseller_id=? WHERE id=?').run(other.id,sub.id);
  await assert.rejects(request(body,actor),{status:404});
  assert.equal(calls.length,2);
});

for(const [cause,change] of [
  ['stale accounting',f=>f.advance(180001)],
  ['a different subscriber IP in the NAS reading',f=>{f.row.ip='198.51.100.21';}],
  ['a changed accounting IP',f=>f.s.db.prepare('UPDATE sessions SET framed_ip=? WHERE subscriber_id=?').run('198.51.100.21',f.sub.id)],
  ['an accounting stop',f=>f.account('Stop')]
]){
  test('Torch rejects '+cause+' before sampling and discards results if detected during sampling',async t=>{
    const f=fixture(t);
    const body={expected_session_id:(await f.request()).session_id};
    f.advance(5000);
    f.client.onSample=()=>change(f);
    await assert.rejects(f.request(body),{status:409});
    assert.equal(f.calls.length,2);
    f.advance(5000);
    await assert.rejects(f.request(body),{status:409});
    assert.equal(f.calls.length,2);
  });
}
