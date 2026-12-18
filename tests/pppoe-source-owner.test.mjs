import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createService} from '../src/service.mjs';
import {normalizeTrafficSources} from '../src/live-traffic-client.mjs';
import {sessionSource} from '../src/pppoe-directory.mjs';
import {sourceName,sourceHelp} from '../public/pppoe-clients.js';

const host='192.0.2.2',primary='192.0.2.10',backup='192.0.2.18';
const sample={sid:'sid-one',username:'example',ip:'198.51.100.32'};
const route={...sample,owner:primary};
function inventory(){
  const instances=Array.from({length:38},(_,i)=>({instance:i+1,target:host,local_known:false,local:[],radius:[]}));
  instances[0].radius.push({...route});
  return {schema:2,instances};
}

test('collector validates both versions of the read-only owner inventory', {skip:process.platform!=='linux'},()=>{
  const run=spawnSync('/usr/bin/python3',['-I','-B',fileURLToPath(new URL('../deploy/traffic/collector.test.py',import.meta.url))],
    {encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
  assert.equal(run.status,0,(run.stderr||run.error?.message||'').slice(-3000));
});

test('owner records are bounded, versioned, and cannot carry unrelated fields or ambiguities',()=>{
  const valid=inventory();
  assert.equal(normalizeTrafficSources(valid)[0].radius.get(sample.sid).owner,primary);
  for(const mutate of [
    x=>delete x.schema,x=>x.schema=3,x=>x.instances.pop(),x=>delete x.instances[37].radius,
    x=>x.instances[0].radius.push({...route}),x=>x.instances[0].radius[0].secret='extra',
    x=>x.instances[0].radius[0].username='',x=>x.instances[0].radius[0].sid='a|b',
    x=>x.instances[0].radius=Array.from({length:5001},(_,i)=>({...route,sid:'row'+i})),
    ...['0.0.0.0','224.0.0.1','255.255.255.255','::','fe80::1%tun0','example.org','192.0.2.1:1812'].map(ip=>x=>x.instances[0].radius[0].owner=ip)
  ]){
    const copy=structuredClone(valid);mutate(copy);
    assert.throws(()=>normalizeTrafficSources(copy),{code:'live_traffic_unavailable'});
  }
});

test('an exact proxy route overrides the current target, never grants admission, and cannot hide a conflict',()=>{
  const info=inventory(),unit=info.instances[0],local=new Set([backup]);
  const read=(row=sample,accepted=false,addresses=local)=>sessionSource(row,normalizeTrafficSources(info)[0],addresses,accepted,'',host);
  assert.equal(sourceName(read()),'Other RADIUS · '+primary);
  unit.target=backup;
  assert.equal(sourceName(read()),'Other RADIUS · '+primary);
  assert.equal(read(sample,false,new Set()).source,'radius_owner');
  assert.equal(read(sample,true).source,'conflict');
  unit.radius[0].owner=backup;
  assert.equal(sourceName(read()),'RADIUS owner · '+backup);
  assert.equal(sourceName(read(sample,true)),'This RADIUS · '+backup);
  for(const change of [{username:'reused'},{ip:'198.51.100.49'},{ip:null}]){
    const result=read({...sample,...change});
    assert.equal(result.source,'conflict');assert.ok(!result.owner);
  }
  unit.local_known=true;unit.local=[{sid:sample.sid,username:sample.username}];
  assert.equal(read().source,'conflict');
  unit.radius=[];
  assert.equal(sourceName(read()),'PPPoE server');
  unit.local=[];unit.target=host;
  assert.equal(read().source,'proxy_target');
  assert.ok(!sourceName(read()).includes(host));
  unit.target=primary;
  assert.match(sourceName(read()),/Configured target.*unconfirmed/);
  assert.match(sourceHelp(read()),/cannot identify/);
});

test('the admin directory revises an owner in place and never uses it to create a customer or count Online',async t=>{
  const now=Date.parse('2035-04-08T03:00:00Z');
  t.mock.timers.enable({apis:['Date'],now});
  const row={...sample,instance:1,ifname:'ppp1',ifindex:1,observed_at:new Date(now).toISOString()};
  const frame={host,items:[row],observed_at:row.observed_at,configured:true,status:'live',nas_reachable:true,radius_enabled:true,nas_enabled:true,instances_ok:38};
  const data=inventory(),unit=data.instances[0];
  let failed=false;
  const client={snapshot:()=>frame,demand(){},sources:async()=>{if(failed)throw Error();return normalizeTrafficSources(data);}};
  const pass=randomUUID(),s=createService({adminEmail:'synthetic',adminPassword:pass,encryptionKey:randomBytes(32).toString('hex'),liveTrafficClient:client});
  t.after(()=>s.close());
  const actor=s.login('synthetic',pass).actor;
  const read=async(revision)=> (await s.referenceRequest({actor,path:'/pppoe-clients',method:'GET',query:revision?{revision}:{}})).data;
  const tick=()=>{t.mock.timers.tick(5000);frame.observed_at=row.observed_at=new Date().toISOString();};
  const first=await read(),id=first.items[0].id;
  assert.equal(first.items[0].owner,primary);
  assert.equal((await read(first.revision)).items,null);
  unit.radius[0].owner=backup;tick();
  const changed=await read(first.revision);
  assert.equal(changed.items[0].owner,backup);assert.equal(changed.items[0].id,id);
  assert.ok(!('sid' in changed.items[0]));
  failed=true;tick();
  const lost=await read(changed.revision);
  assert.equal(lost.items[0].owner,null);assert.equal(lost.items[0].source,'unavailable');
  assert.equal(s.listSubscribers(actor).length,0);
  assert.equal(s.overview(actor).metrics.online,0);
  failed=false;tick();
  row.instance=2;
  assert.equal((await read()).items[0].owner,null);
  row.instance=1;
  frame.items.push({...row,ifname:'ppp2',ifindex:2});
  assert.ok((await read()).items.every(item=>item.source==='conflict'));
  frame.items[1].observed_at=new Date(Date.now()-5000).toISOString();
  assert.equal((await read()).items[0].owner,backup);
});

test('a unique framed IP resolves a reused ID and only local acceptance plus fresh accounting proves local login',async t=>{
  const now=Date.parse('2035-04-08T03:00:00Z'),observed_at=new Date(now).toISOString();
  t.mock.timers.enable({apis:['Date'],now});
  const row={...sample,instance:1,ifname:'ppp1',ifindex:1,observed_at};
  const frame={host,items:[row],observed_at,configured:true,status:'live',nas_reachable:true,radius_enabled:true,nas_enabled:true,instances_ok:38};
  const client={snapshot:()=>frame,demand(){},sources:async()=>[]};
  const pass=randomUUID(),s=createService({adminEmail:'synthetic',adminPassword:pass,encryptionKey:randomBytes(32).toString('hex'),liveTrafficClient:client});
  t.after(()=>s.close());
  const actor=s.login('synthetic',pass).actor;
  const read=async()=> (await s.referenceRequest({actor,path:'/pppoe-clients',method:'GET',query:{}})).data.items;
  const plan=s.createPlan(actor,{name:'Example',price_cents:1200,currency:'USD',cycle_days:30,daily_quota_bytes:100000,down_kbps:10000,up_kbps:5000,fup_down_kbps:500,fup_up_kbps:200});
  s.createSubscriber(actor,{name:'Example',username:sample.username,password:pass,plan_id:plan.id});
  s.createNas(actor,{name:'Synthetic',ip:host,exporter_ip:host,secret:randomUUID()});
  const event={'User-Name':row.username,'NAS-IP-Address':host,'Acct-Status-Type':'Start','Acct-Session-Id':row.sid,'Framed-IP-Address':row.ip};
  s.accounting(event);
  assert.equal((await read())[0].source,'accounting_only');
  s.accounting({...event,'Acct-Status-Type':'Stop'});
  row.sid=event['Acct-Session-Id']='next';
  s.recordRadiusPostAuth({nas_ip:host,username_hex:Buffer.from(row.username).toString('hex'),reply_code:'Access-Accept'});
  s.accounting(event);
  frame.items.push({...row,instance:2,ifindex:2,ifname:'ppp2',ip:'198.51.100.78'});
  assert.deepEqual((await read()).map(r=>r.source),['this_radius','unavailable']);
  frame.items[1].ip=row.ip;
  assert.ok((await read()).every(r=>r.source==='conflict'));
  frame.items[1].observed_at=new Date(now-4000).toISOString();
  assert.equal((await read())[0].source,'this_radius');
  row.ip='198.51.100.33';
  assert.equal((await read())[0].source,'conflict');
  row.ip=sample.ip;
  t.mock.timers.tick(180000);frame.observed_at=row.observed_at=new Date().toISOString();
  assert.equal((await read())[0].source,'unavailable');
});
