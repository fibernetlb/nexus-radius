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
  const rates=async(session_id,actor=admin,{id=sub.id,method='GET',query={session_id},body={}}={})=>
    (await s.referenceRequest({actor,method,path:'/users/'+id+'/torch-rates',query,body})).data;
  return {s,admin,sub,owner,reseller,password,calls,client,row,frame,request:target(sub.id),rates,anotherSubscriber,advance,account};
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

test('Read-only operators cannot start, repeat or read Torch even with a valid session ID in their scope',async t=>{
  const {request,rates,s,admin,owner,calls}=fixture(t,{owned:true});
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
  await assert.rejects(rates(first.session_id,reader),{status:403});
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

test('Torch meters use the final verified interface counters and preserve measured zero independently of sampled flows',async t=>{
  const {request,rates,calls,client,sub,row,advance,frame}=fixture(t);
  client.onSample=()=>{row.download_bps=15005;row.upload_bps=0;};
  const sample=await request();
  assert.deepEqual(sample.flows,[]);
  const expected={download_bps:15005,upload_bps:0,observed_at:row.observed_at,valid_for_ms:4000};
  assert.deepEqual(sample.interface_rates,expected);
  const {session_id}=sample;
  let demands=0,reads=0;
  client.demand=()=>{demands++;};
  client.currentSnapshot=async()=>{reads++;};
  t.mock.timers.tick(381);
  assert.deepEqual(await rates(session_id),{subscriber_id:sub.id,session_id,target:row.ip,
    interface_rates:{...expected,valid_for_ms:3619}});
  assert.equal(demands,1);assert.equal(reads,1);assert.equal(calls.length,1);
  advance(619);
  row.download_bps=0;
  assert.equal((await rates(session_id)).interface_rates.download_bps,0);
  assert.equal(calls.length,1);
  row.download_bps=null;row.upload_bps=null;row.interval_seconds=null;
  assert.equal((await request({expected_session_id:session_id})).interface_rates,null);
  assert.equal(frame.items.length,1);
});

test('Torch rate reads reject alternate selectors, missing IDs and non-GET calls without requesting counters',async t=>{
  const {rates,client,calls}=fixture(t);
  let demands=0;client.demand=()=>{demands++;};
  for(const id of [undefined,null,0,[],{},true,'','a b','../id','x'.repeat(129)])
    await assert.rejects(rates(id),{status:400});
  for(const query of [null,[],{}, {target:'some-id'},{session_id:'id',username:'any'}, {session_id:'id',instance:1}])
    await assert.rejects(rates('id',undefined,{query}),{status:400});
  await assert.rejects(rates('id',undefined,{body:{session_id:'id'}}),{status:400});
  await assert.rejects(rates('id',undefined,{method:'POST'}),{status:405});
  await assert.rejects(rates('unknown-session'),{status:409});
  assert.equal(demands,0);assert.equal(calls.length,0);
});

test('Torch never fabricates zero for missing, reset, malformed, stale or disabled interface data',async t=>{
  const {rates,request,row,frame,calls}=fixture(t);
  const {session_id}=await request(),original={...row},snapshot={...frame};
  const read=async()=> (await rates(session_id)).interface_rates;
  for(const change of [{download_bps:null},{upload_bps:null},{download_bps:-1},{upload_bps:Infinity},
    {upload_bps:'0'},{download_bps:NaN},{interval_seconds:0},{interval_seconds:5},{interval_seconds:null},
    {observed_at:'invalid'},{observed_at:new Date(Date.now()+1).toISOString()},{ip:null}]){
    Object.assign(row,change);assert.equal(await read(),null);Object.assign(row,original);
  }
  for(const change of [{items:[]},{nas_enabled:false},{nas_reachable:false},{radius_enabled:false},
    {configured:false},{status:'stale'},{observed_at:null},{observed_at:new Date(Date.now()-4000).toISOString()}]){
    Object.assign(frame,change);assert.equal(await read(),null);Object.assign(frame,snapshot);
  }
  t.mock.timers.tick(3999);
  assert.equal((await read()).valid_for_ms,1);
  t.mock.timers.tick(1);
  assert.equal(await read(),null);
  assert.equal(calls.length,1);
});

test('Torch reads only the requested local session, with no cross-reseller, observed-only or stale fallback',async t=>{
  const {s,admin,owner,reseller,password,sub,request,row,frame,rates,advance,account,calls}=fixture(t,{owned:true});
  const other=reseller('other'),partner=s.login(owner.email,password).actor;
  const {session_id}=await request({},partner);
  await assert.rejects(rates(session_id,s.login(other.email,password).actor),{status:404});
  await assert.rejects(rates(session_id,admin,{id:'no-user'}),{status:404});
  advance(2000);
  const second={...row,sid:'SID02',ip:'198.51.100.21',instance:2,ifname:'ppp2',ifindex:2,download_bps:70000};
  frame.items.push(second);account('Start',second);
  const next=s.db.prepare('SELECT id FROM sessions WHERE subscriber_id=? AND acct_session_id=?').get(sub.id,second.sid);
  assert.equal((await rates(session_id,partner)).interface_rates.download_bps,3000);
  assert.equal((await rates(next.id,partner)).interface_rates.download_bps,70000);
  s.db.prepare('DELETE FROM accounting_admissions WHERE session_id=?').run(next.id);
  await assert.rejects(rates(next.id,partner),{status:409});
  advance(177999);
  assert.equal((await rates(session_id,partner)).interface_rates.valid_for_ms,1);
  advance(1);
  await assert.rejects(rates(session_id,partner),{status:409});
  account('Stop');await assert.rejects(rates(session_id,partner),{status:409});
  await assert.rejects(request({},partner),{status:409});
  assert.equal(calls.length,1);
});

test('Torch rejects ambiguous identities and conflicting stale evidence, and rechecks access after shared reads',async t=>{
  const {s,sub,owner,password,request,frame,row,rates,client,account,calls}=fixture(t,{owned:true});
  const actor=s.login(owner.email,password).actor;
  const {session_id}=await request({},actor);
  const read=()=>rates(session_id,actor);
  for(const change of [{},{instance:2},{username:'different'}]){
    frame.items.push({...row,...change});await assert.rejects(read(),{status:409});frame.items.pop();
  }
  const original={...row};
  for(const change of [{username:'different'},{instance:2},{instance:39},{ifindex:64},{ifname:'ppp64'},{ip:'198.51.100.99',observed_at:new Date(Date.now()-9000).toISOString()}]){
    Object.assign(row,change);await assert.rejects(read(),{status:409});Object.assign(row,original);
  }
  client.currentSnapshot=async()=>{s.db.prepare('UPDATE subscribers SET reseller_id=NULL WHERE id=?').run(sub.id);};
  await assert.rejects(read(),{status:404});
  client.currentSnapshot=async()=>account('Stop');
  await assert.rejects(rates(session_id),{status:409});
  assert.equal(calls.length,1);
});

test('Torch never probes a changed address on an otherwise matching repeat',async t=>{
  const {s,sub,row,advance,request,calls}=fixture(t);
  const {session_id}=await request();
  advance(1000);
  row.ip='198.51.100.40';
  s.db.prepare('UPDATE sessions SET framed_ip=? WHERE subscriber_id=?').run(row.ip,sub.id);
  await assert.rejects(request({expected_session_id:session_id}),{status:409});
  assert.equal(calls.length,1);
});

test('The initial capture must end on the very same PPP interface generation',async t=>{
  const {request,client,row}=fixture(t);
  client.onSample=()=>{row.ifindex++;};
  await assert.rejects(request(),{status:409});
});

test('Torch allows an idle shared reader to warm up, with one diagnostic and bounded waiting',async t=>{
  const {client,frame,row,advance,request,calls}=fixture(t,{timers:true});
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  frame.items=[];
  let reads=0;
  client.currentSnapshot=async()=>{
    if(++reads===3)frame.items=[{...row,observed_at:new Date().toISOString()}];
  };
  const pending=request();await settle();
  advance(1100);await settle();
  assert.equal(calls.length,0);
  advance(1100);const first=await pending;
  assert.equal(first.interface_rates.download_bps,3000);
  assert.equal(calls.length,1);
  advance(5000);frame.items=[];
  const missing=assert.rejects(request(),{status:409});await settle();
  for(let i=0;i<3;i++){advance(1100);await settle();}
  await missing;
  assert.equal(calls.length,1);
});
