import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function fixture(t,{owned=false}={}){
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2034-06-16T12:00:00Z')});
  const iso=()=>new Date().toISOString(),password=randomUUID(),host='192.0.2.20';
  const row={sid:'SID01',username:'torch-fixture',ip:'198.51.100.20',instance:1,ifname:'ppp1',ifindex:1,
    interval_seconds:1,download_bps:3000,upload_bps:2000,observed_at:iso()};
  const frame={configured:true,host,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',
    has_credentials:true,interval_seconds:1,observed_at:iso(),items:[row]};
  const advance=ms=>{t.mock.timers.tick(ms);frame.observed_at=row.observed_at=iso();};
  const calls=[],client={
    snapshot:()=>frame,demand(){},invalidate(){},close(){},
    async diagnostic(action,identity){
      calls.push({action,identity});
      client.onSample?.();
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
  function account(status){
    if(status==='Start')s.recordRadiusPostAuth({nas_ip:host,username_hex:Buffer.from(sub.username).toString('hex'),reply_code:'Access-Accept'});
    s.accounting({'User-Name':sub.username,'NAS-IP-Address':host,'Acct-Session-Id':row.sid,
      'Framed-IP-Address':row.ip,'Acct-Status-Type':status,'Event-Timestamp':iso()});
  }
  account('Start');
  const request=async(body={},actor=admin,action='torch',query={})=>
    (await s.referenceRequest({actor,method:'POST',path:'/users/'+sub.id+'/actions/'+action,body,query})).data;
  return {s,admin,sub,owner,reseller,password,calls,client,row,request,advance,account};
}

test('Torch repeats after five seconds using the returned session and only the server-selected NAS identity',async t=>{
  const {request,calls,advance,row}=fixture(t);
  const first=await request(),body={expected_session_id:first.session_id};
  assert.ok(first.session_id);
  assert.notEqual(first.session_id,row.sid);
  assert.equal(first.target,row.ip);
  advance(4999);
  await assert.rejects(request(body),{status:429});
  assert.equal(calls.length,1);
  advance(1);
  const next=await request(body);
  assert.equal(next.session_id,first.session_id);
  assert.notEqual(next.at,first.at);
  assert.deepEqual(calls,Array(2).fill({action:'torch',identity:{instance:row.instance,sid:row.sid,username:row.username}}));
});

test('Torch accepts only an optional session ID, and NAS ping still requires an empty body',async t=>{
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
