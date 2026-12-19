import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { databaseDump } from '../src/database-dump.mjs';
import { createService } from '../src/service.mjs';
import { createFlowQueue } from '../src/flow-ingest.mjs';
import { protectConnection } from '../src/sql-policy.mjs';
import { restoreUsageSchema21 } from './fixtures/migration-tools.mjs';

const client = '100.64.100.1', remote = '198.51.100.1';
const iso = ms => new Date(ms).toISOString();
function fixture(t, dbPath = ':memory:') {
  t.mock.timers.enable({apis:['Date'],now: Date.parse('2030-01-31T22:01:00Z')});
  const options = {dbPath,timezone:'UTC',encryptionKey:'aa'.repeat(32),adminEmail:'flow-history',adminPassword:'FlowHistoryFixture!123'};
  let service = createService(options);
  t.after(() => service.close());
  const actor = service.login(options.adminEmail,options.adminPassword).actor;
  const plan = service.createPlan(actor,{name:'Flow demo',price_cents:500,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  const nas = service.createNas(actor,{name:'Flow NAS',ip:'192.0.2.45',exporter_ip:'192.0.2.46',secret:'FlowHistoryExampleSecret!'});
  function subscribe(name,address) {
    const sub = service.createSubscriber(actor,{name,username:name,password:'FlowHistoryExamplePPP!234',plan_id:plan.id});
    service.accounting({'NAS-IP-Address':nas.ip,'User-Name':name,'Acct-Session-Id':name+'-session','Acct-Status-Type':'Start',
      'Framed-IP-Address':address,'Event-Timestamp':iso(Date.now()-150000)});
    return sub;
  }
  const sub = subscribe('flow-user',client);
  const flow = (src,dst,bytes,ago=1000) => ({src,dst,bytes,started_at:iso(Date.now()-ago-100),ended_at:iso(Date.now()-ago)});
  const ingest = (records,batch_id='flow-history-0001') => service.ingestFlow({exporter_ip:nas.exporter_ip,batch_id,records});
  function history(id=sub.id) {
    const get = suffix => service.referenceRequest({actor,method:'GET',path:'/users/'+id+suffix,query:{},body:{}}).data;
    const {daily,monthly} = get('').tabs.quota;
    return {daily,monthly,hourly:get('/quota/hourly').items};
  }
  async function upgrade() {
    restoreUsageSchema21(service.db);
    service.db.exec('PRAGMA user_version=21');
    await reopen();
  }
  async function reopen() {
    await service.close();
    service = createService(options);
    assert.equal(service.db.prepare('PRAGMA user_version').get().user_version,26);
  }
  return {get service(){return service;},actor,sub,plan,nas,subscribe,flow,ingest,history,upgrade,reopen};
}

function check(row,down,up,freeDown=0,freeUp=0) {
  assert.equal(row.directions_complete,true);
  assert.equal(row.chargeable_bytes,down+up);
  assert.equal(row.bypass_bytes,freeDown+freeUp);
  assert.equal(row.download_bytes,down+freeDown);
  assert.equal(row.upload_bytes,up+freeUp);
  assert.equal(row.chargeable_download_bytes,down);
  assert.equal(row.chargeable_upload_bytes,up);
  assert.equal(row.bypass_download_bytes,freeDown);
  assert.equal(row.bypass_upload_bytes,freeUp);
}

const packet=(id,...records)=>({exporter_ip:'192.0.2.46',batch_id:'queued-flow-'+id,records});
const split=db=>db.prepare('SELECT day,free_time_bytes,network_bypass_bytes FROM daily_usage_split ORDER BY day').all().map(row=>({...row}));
const splitHours=db=>db.prepare('SELECT hour_utc,free_time_bytes,network_bypass_bytes FROM hourly_usage_split ORDER BY hour_utc').all().map(row=>({...row}));
const splitMonths=db=>db.prepare('SELECT month,free_time_bytes,network_bypass_bytes FROM monthly_usage_split ORDER BY month').all().map(row=>({...row}));
test('daily exclusions attribute overlapping network and time rules once after rounding, replay and rollback',t=>{
  const f=fixture(t),s=f.service,normal='192.0.2.80',cache='203.0.113.5';
  const extras=s.getPlanExtras(f.actor,f.plan.id);
  extras.settings.free_time={enabled:true,start_time:'22:00',end_time:'23:00',days:[0,1,2,3,4,5,6],timezone:'UTC',download_percent:25,upload_percent:75};
  s.updatePlanExtras(f.actor,f.plan.id,extras);
  s.createCounter(f.actor,{name:'Half free',subnets:['198.51.100.0/24'],action:'bypass',free_percent:50});
  s.createBypass(f.actor,{name:'Free cache',cidr:'203.0.113.0/24'});
  protectConnection(s.db);
  const first=packet(1,f.flow(remote,client,101),f.flow(client,remote,101));
  const next=packet(2,f.flow(remote,client,101),f.flow(cache,client,101),f.flow(normal,client,91));
  s.ingestFlowBatches([first,next,first]);
  // Each 101-byte download would cost 51 after the counter and 26 after the schedule.
  assert.deepEqual(split(s.db),[{day:'2030-01-31',free_time_bytes:118,network_bypass_bytes:251}]);
  for(const series of Object.values(f.history()))check(series[0],75,51,319,50);
  const request=(method,body={})=>s.referenceRequest({actor:f.actor,method,path:'/nases/'+f.nas.id,query:{},body}).data;
  const {revision,metadata_revision}=request('GET');
  request('PATCH',{revision,metadata_revision,counters_enabled:false});
  const third=packet(3,f.flow(normal,client,10));
  const overflow=packet(4,...Array(10).fill(f.flow(normal,client,1000000000000000)));
  assert.throws(()=>s.ingestFlowBatches([third,overflow]),{status:400});
  assert.deepEqual(split(s.db),[{day:'2030-01-31',free_time_bytes:118,network_bypass_bytes:251}]);
  assert.equal(s.ingestFlowBatches([third])[0].accepted,1);
  assert.deepEqual(split(s.db),[{day:'2030-01-31',free_time_bytes:118,network_bypass_bytes:261}]);
  assert.deepEqual(splitHours(s.db),[{hour_utc:'2030-01-31T22:00:00.000Z',free_time_bytes:118,network_bypass_bytes:261}]);
  assert.deepEqual(splitMonths(s.db),[{month:'2030-01',free_time_bytes:118,network_bypass_bytes:261}]);
  for(const series of Object.values(f.history()))check(series[0],75,51,329,50);
});

test('same-version upgrades leave old exclusions unattributed and new daily splits survive restart and SQL restore',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flow-split-'));
  const f=fixture(t,join(dir,'flow.sqlite'));
  t.after(()=>{for(const name of readdirSync(dir)){assert.match(name,/^flow\.sqlite(?:-wal|-shm)?$/);unlinkSync(join(dir,name));}rmdirSync(dir);});
  f.service.createBypass(f.actor,{name:'Cache',cidr:'198.51.100.0/24'});
  f.ingest([f.flow(remote,client,99)]);
  f.service.db.exec('DROP TABLE daily_usage_split; DROP TABLE monthly_usage_split; DROP TABLE hourly_usage_split');
  await f.reopen();
  for(const read of [split,splitHours,splitMonths])assert.deepEqual(read(f.service.db),[]);
  f.ingest([f.flow(remote,client,21)],'flow-new-cache');
  await f.reopen();
  check(f.history().daily[0],0,0,120,0);
  assert.deepEqual(split(f.service.db),[{day:'2030-01-31',free_time_bytes:0,network_bypass_bytes:21}]);
  const restored=new DatabaseSync(':memory:');
  t.after(()=>restored.close());
  restored.exec(gunzipSync(await databaseDump(f.service.db)).toString('utf8'));
  assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(),[]);
  for(const read of [split,splitHours,splitMonths]){
    assert.deepEqual(read(restored),read(f.service.db));
    assert.equal(read(restored)[0].network_bypass_bytes,21);
  }
  restored.exec('DELETE FROM reference_hourly_usage');
  assert.deepEqual(splitHours(restored),[]);
  assert.equal(split(restored).length,1);assert.equal(splitMonths(restored).length,1);
  restored.exec('DELETE FROM daily_usage; DELETE FROM policy_monthly_usage');
  assert.deepEqual(split(restored),[]);assert.deepEqual(splitMonths(restored),[]);
});

test('split buckets follow distinct UTC hours, local reset dates and plan months, even on monthly overflow',t=>{
  const f=fixture(t),s=f.service,settings=s.getBillingSettings(f.actor);
  s.updateBillingSettings(f.actor,{currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:'Asia/Beirut',revision:settings.revision});
  s.createBypass(f.actor,{name:'Cache',cidr:'198.51.100.0/24'});
  f.ingest([f.flow(client,remote,20,60001),f.flow(remote,client,30,60000)]);
  assert.deepEqual(split(s.db),[{day:'2030-01-31',free_time_bytes:0,network_bypass_bytes:20},
    {day:'2030-02-01',free_time_bytes:0,network_bypass_bytes:30}]);
  assert.deepEqual(splitHours(s.db),[{hour_utc:'2030-01-31T21:00:00.000Z',free_time_bytes:0,network_bypass_bytes:20},
    {hour_utc:'2030-01-31T22:00:00.000Z',free_time_bytes:0,network_bypass_bytes:30}]);
  assert.deepEqual(splitMonths(s.db),[{month:'2030-01',free_time_bytes:0,network_bypass_bytes:50}]);
  const large=ago=>Array(5).fill(f.flow(remote,client,1000000000000000,ago));
  assert.equal(f.ingest([...large(60001),...large(60000)],'flow-overflow-month').accepted,10);
  assert.deepEqual(splitMonths(s.db),[{month:'2030-01',free_time_bytes:0,network_bypass_bytes:null}]);
  assert.deepEqual(split(s.db).map(row=>row.network_bypass_bytes),[5000000000000020,5000000000000030]);
  assert.deepEqual(splitHours(s.db).map(row=>row.network_bypass_bytes),[5000000000000020,5000000000000030]);
});

test('short flow groups keep replay identity, counter rounding and exact ledger totals',t=>{
  const f=fixture(t),s=f.service;
  s.createCounter(f.actor,{name:'Half free',subnets:['198.51.100.0/24'],action:'bypass',free_percent:50});
  protectConnection(s.db);
  const first=packet(1,f.flow(remote,client,101),f.flow(client,remote,11));
  const next=packet(2,f.flow(remote,client,101),f.flow(remote,client,-1),f.flow(remote,'203.0.113.1',123));
  const [a,b,c]=s.ingestFlowBatches([first,next,first]);
  assert.deepEqual(a,{accepted:2,rejected:0,unmapped:0,ambiguous:0,duplicate:false});
  assert.deepEqual(b,{accepted:1,rejected:1,unmapped:1,ambiguous:0,duplicate:false});
  assert.equal(c.duplicate,true);
  assert.ok(s.ingestFlowBatches([next,first]).every(row=>row.duplicate));
  const stats=s.db.prepare('SELECT accepted_batches,rejected_records,unmapped_records FROM collector_stats').get();
  assert.deepEqual({...stats},{accepted_batches:2,rejected_records:1,unmapped_records:1});
  for(const series of Object.values(f.history()))check(series[0],102,6,100,5);
  s.createBypass(f.actor,{name:'New exemption',cidr:'198.51.100.0/24'});
  s.ingestFlowBatches([packet(3,f.flow(remote,client,101))]);
  for(const series of Object.values(f.history()))check(series[0],102,6,201,5);
});

test('collector retries valid neighbours on rollback and drains its bounded queue once',t=>{
  const f=fixture(t),s=f.service,rejected=[],sizes=[],timers=new Set();
  const q=createFlowQueue({
    ingest:group=>{sizes.push(group.length);return s.ingestFlowBatches(group);},
    onError:(e,p)=>rejected.push(p.batch_id),
    schedule:(fn,ms)=>{assert.equal(ms,20);timers.add(fn);return fn;},cancel:fn=>timers.delete(fn)
  });
  const record=f.flow(remote,client,20),bad={...packet(2,record),batch_id:'bad'};
  q.push(packet(1,record));q.push(bad);q.push(packet(3,record));
  assert.equal(timers.size,1);assert.deepEqual(sizes,[]);
  [...timers][0]();
  assert.deepEqual(sizes,[3,1,1,1]);assert.deepEqual(rejected,['bad']);
  assert.equal(timers.size,0);
  for(let i=4;i<20;i++)q.push(packet(i,record));
  assert.equal(sizes.at(-1),16);assert.equal(timers.size,0);
  q.push(packet(21,record));q.flush();q.flush();
  assert.equal(timers.size,0);
  for(const series of Object.values(f.history()))check(series[0],19*20,0);
  // A retired exporter must not pass ownership to a different NAS in the queue.
  q.push({...packet(22,record),nas_id:'previous-registration'});q.flush();
  assert.deepEqual(rejected,['bad','queued-flow-22']);
  assert.equal(s.db.prepare('SELECT count(*) n FROM flow_batches').get().n,19);
});

test('ambiguous flow endpoints do not count and an unrelated packet still commits',t=>{
  const f=fixture(t),s=f.service;
  f.subscribe('conflicting-user',client);
  const other='100.64.100.99',peer=f.subscribe('other-user',other);
  const [a,b]=s.ingestFlowBatches([packet(1,f.flow(client,other,100)),packet(2,f.flow(remote,other,200))]);
  assert.equal(a.ambiguous,1);assert.equal(b.accepted,1);
  for(const series of Object.values(f.history(peer.id)))check(series[0],200,0);
});

test('subscriber traffic retains each direction once after rounding, bypass, duplicate and rejected flows',t=>{
  const f=fixture(t),cache='203.0.113.1';
  f.service.createBypass(f.actor,{name:'Free cache',cidr:'203.0.113.0/24'});
  f.service.createCounter(f.actor,{name:'Quarter free',subnets:['198.51.100.0/24'],action:'bypass',free_percent:25});
  const records=[f.flow(remote,client,101),f.flow(client,remote,40),f.flow(cache,client,30),f.flow(client,cache,20),f.flow(remote,client,-1),f.flow(cache,remote,123)];
  const accepted=f.ingest(records);
  assert.equal(accepted.accepted,4);assert.equal(accepted.rejected,1);assert.equal(accepted.unmapped,1);
  assert.equal(f.ingest(records).duplicate,true);
  for(const series of Object.values(f.history())){assert.equal(series.length,1);check(series[0],76,30,55,30);}
  assert.equal(f.service.listSubscribers(f.actor)[0].used_bytes,106);
});

test('subscriber-to-subscriber records count once per endpoint, and only once for the same subscriber',t=>{
  const f=fixture(t),other='100.64.100.2',peer=f.subscribe('flow-peer',other);
  f.ingest([f.flow(client,other,500),f.flow(other,client,300),f.flow(client,client,123)]);
  for(const series of Object.values(f.history()))check(series[0],300,623);
  for(const series of Object.values(f.history(peer.id)))check(series[0],500,300);
});

test('flow-end UTC hour, local daily reset day and billing calendar month stay independent',t=>{
  const f=fixture(t),settings=f.service.getBillingSettings(f.actor);
  f.service.updateBillingSettings(f.actor,{currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:'Asia/Beirut',revision:settings.revision});
  f.ingest([f.flow(client,remote,20,60001),f.flow(remote,client,30,60000)]);
  const {daily,monthly,hourly}=f.history();
  assert.deepEqual(daily.map(row=>row.day),['2030-02-01','2030-01-31']);
  assert.deepEqual(monthly.map(row=>row.month),['2030-01']);
  assert.deepEqual(hourly.map(row=>row.hour_utc),['2030-01-31T21:00:00.000Z','2030-01-31T22:00:00.000Z']);
  check(daily[0],30,0);check(daily[1],0,20);check(monthly[0],30,20);check(hourly[0],0,20);check(hourly[1],30,0);
});

test('upgrading v21 keeps historical and mixed totals unknown by direction, new buckets record normally',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flow-history-'));
  const f=fixture(t,join(dir,'flow.sqlite'));
  t.after(()=>{for(const name of readdirSync(dir)){assert.match(name,/^flow\.sqlite(?:-wal|-shm)?$/);unlinkSync(join(dir,name));}rmdirSync(dir);});
  f.ingest([f.flow(remote,client,100)]);
  await f.upgrade();
  f.ingest([f.flow(client,remote,55)],'flow-history-late');
  for(const [period,[row]] of Object.entries(f.history())){
    assert.equal(row.chargeable_bytes,155);
    assert.equal(row.bypass_bytes,period==='monthly'?null:0);
    assert.equal(row.directions_complete,false);
    for(const key of ['download_bytes','upload_bytes','chargeable_download_bytes','chargeable_upload_bytes','bypass_download_bytes','bypass_upload_bytes'])assert.equal(row[key],null);
  }
  t.mock.timers.tick(2*3600000);
  f.service.accounting({'NAS-IP-Address':'192.0.2.45','User-Name':f.sub.username,'Acct-Session-Id':f.sub.username+'-session','Acct-Status-Type':'Interim-Update',
    'Framed-IP-Address':client,'Acct-Session-Time':7340,'Event-Timestamp':iso(Date.now()-10000)});
  assert.equal(f.ingest([f.flow(client,remote,39)],'flow-history-next').accepted,1);
  const {daily,monthly,hourly}=f.history();
  check(daily[0],0,39);check(monthly[0],0,39);check(hourly.at(-1),0,39);
});
