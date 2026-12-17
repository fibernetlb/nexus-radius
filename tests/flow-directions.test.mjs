import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../src/service.mjs';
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
    await service.close();
    service = createService(options);
    assert.equal(service.db.prepare('PRAGMA user_version').get().user_version,25);
  }
  return {get service(){return service;},actor,sub,subscribe,flow,ingest,history,upgrade};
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
