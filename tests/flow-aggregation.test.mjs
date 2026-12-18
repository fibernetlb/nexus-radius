import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { protectConnection } from '../src/sql-policy.mjs';
import { compileNetworks, matchesCidr, networkRuleReader } from '../src/ip.mjs';

const client='100.64.0.2',peer='100.64.0.3',remote='198.51.100.1',cache='198.51.100.20';
const iso=ms=>new Date(ms).toISOString();
const packet=(suffix,records)=>({exporter_ip:'192.0.2.46',batch_id:'aggregate-'+suffix,records});
const flow=(src,dst,bytes,ago=500)=>({src,dst,bytes,started_at:iso(Date.now()-ago-100),ended_at:iso(Date.now()-ago)});

function fixture(t){
  // Local midnight in Kathmandu is 18:15 UTC. Two policy days can fall
  // into one UTC bucket in a single small group of flow datagrams.
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2030-01-31T18:16:00Z')});
  const secret=randomBytes(20).toString('hex')+'Aa!';
  const s=createService({timezone:'UTC',encryptionKey:randomBytes(32).toString('hex'),adminEmail:'aggregate-test',adminPassword:secret});
  t.after(()=>s.close());
  const actor=s.login('aggregate-test',secret).actor;
  const zone='Asia/Kathmandu';
  s.updateBillingSettings(actor,{currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:zone,revision:s.getBillingSettings(actor).revision});
  const plan=s.createPlan(actor,{name:'Aggregate',price_cents:500,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  const nas=s.createNas(actor,{name:'Aggregate NAS',ip:'192.0.2.45',exporter_ip:'192.0.2.46',secret});
  function subscribe(username,address){
    const user=s.createSubscriber(actor,{name:username,username,password:secret,plan_id:plan.id});
    s.accounting({'NAS-IP-Address':nas.ip,'User-Name':username,'Acct-Session-Id':username+'-session','Acct-Status-Type':'Start',
      'Framed-IP-Address':address,'Event-Timestamp':iso(Date.now()-150000)});
    return user.id;
  }
  function configure(){
    s.referenceRequest({actor,method:'PATCH',path:'/settings/preferences/expiry',query:{},body:{revision:0,values:{peak_from:'00:00',peak_till:'00:01'}}});
    const extras=s.getPlanExtras(actor,plan.id);
    extras.settings.free_time={enabled:true,start_time:'00:00',end_time:'00:01',days:[0,1,2,3,4,5,6],timezone:zone,download_percent:25,upload_percent:75};
    s.updatePlanExtras(actor,plan.id,extras);
    s.createBypass(actor,{name:'Local',cidr:cache+'/32'});
    const subnets=['198.51.100.0/24'];
    for(const free_percent of [10,50])s.createCounter(actor,{name:'Partial '+free_percent,subnets,action:'bypass',free_percent});
    s.createTrafficQueue(actor,{name:'CDN',subnets});
  }
  const id=subscribe('batched',client);
  protectConnection(s.db);
  return {s,db:s.db,actor,configure,id,subscribe};
}

test('address reuse resolves each flow interval within the same packet, including exact boundaries',t=>{
  const {s,db,id,subscribe}=fixture(t),next=subscribe('next',peer);
  const move=db.prepare('UPDATE sessions SET framed_ip=?,started_at=?,ended_at=?,last_seen=? WHERE subscriber_id=?');
  const at=seconds=>iso(Date.now()+seconds*1000);
  move.run(client,at(-600),at(-300),at(-300),id);
  move.run(client,at(-300),null,at(-178),next);
  const row=(start,end,bytes)=>({src:remote,dst:client,bytes,started_at:at(start),ended_at:at(end)});
  const result=s.ingestFlow(packet('reuse',[
    row(-299,2,31),row(-450,-300,23),row(-301,-299,41),
    row(-300,-300,43),row(-299,3,61),row(-601,-501,71)
  ]));
  assert.deepEqual(result,{duplicate:false,accepted:2,rejected:0,ambiguous:1,unmapped:3});
  const usage=db.prepare('SELECT sum(chargeable_bytes) AS bytes FROM daily_usage WHERE subscriber_id=?');
  assert.equal(usage.get(id).bytes,23);
  assert.equal(usage.get(next).bytes,31);
});

test('one group resolves reassigned addresses per flow and preserves each packet outcome',t=>{
  const {s,db,id,subscribe}=fixture(t),next=subscribe('next',peer);
  const at=seconds=>iso(Date.now()+seconds*1000);
  const move=db.prepare('UPDATE sessions SET framed_ip=?,started_at=?,ended_at=?,last_seen=? WHERE subscriber_id=?');
  move.run(client,at(-600),at(-300),at(-300),id);
  move.run(client,at(-300),null,at(-178),next);
  const row=(start,end,bytes)=>({src:remote,dst:client,bytes,started_at:at(start),ended_at:at(end)});
  const a=packet('first-owner',[row(-400,-300,7),row(-301,-299,21)]);
  const b=packet('second-owner',[row(-299,2,11),row(-299,3,9),row(-300,-300,20),row(-301,-501,15)]);
  const empty={duplicate:false,accepted:0,rejected:0,unmapped:0,ambiguous:0};
  const results=s.ingestFlowBatches([a,a,b,packet('alone',[row(-601,-510,22)])]);
  assert.deepEqual(results,[{...empty,accepted:1,unmapped:1},{...empty,duplicate:true},
    {...empty,accepted:1,rejected:1,unmapped:1,ambiguous:1},{...empty,unmapped:1}]);
  const read=db.prepare('SELECT sum(chargeable_bytes) n FROM daily_usage WHERE subscriber_id=?');
  assert.equal(read.get(id).n,7);
  assert.equal(read.get(next).n,11);
  const stats=db.prepare('SELECT * FROM collector_stats WHERE id=1').get();
  assert.deepEqual([stats.accepted_batches,stats.rejected_records,stats.unmapped_records,stats.ambiguous_records],[3,1,3,1]);
});

test('an ambiguous endpoint never inherits the owner of a covering session in another datagram',t=>{
  const {s,db,id,subscribe}=fixture(t),next=subscribe('overlap',peer);
  const at=seconds=>iso(Date.now()+seconds*1000);
  db.prepare('UPDATE sessions SET framed_ip=?,started_at=?,ended_at=? WHERE subscriber_id=?')
    .run(client,at(-90),at(-60),next);
  const result=s.ingestFlowBatches([packet('in-overlap',[flow(remote,client,81,70000)]),
    packet('after-overlap',[flow(remote,client,82,1000)])]);
  assert.deepEqual(result.map(x=>[x.ambiguous,x.accepted]),[[1,0],[0,1]]);
  assert.deepEqual(db.prepare('SELECT subscriber_id,chargeable_bytes FROM daily_usage').all().map(x=>[x.subscriber_id,x.chargeable_bytes]),[[id,82]]);
});

test('guarded daily additions reject stored overflow and allow the same group after correction',t=>{
  const {s,db,id,actor}=fixture(t);
  s.createBypass(actor,{name:'Cache',cidr:cache+'/32'});
  s.ingestFlow(packet('seed',[flow(remote,client,1)]));
  const before=()=>['flow_batches','daily_usage','daily_usage_split','policy_monthly_usage','reference_hourly_usage','collector_stats']
    .map(table=>db.prepare('SELECT * FROM '+table).all());
  const retry=[packet('regular',[flow(remote,client,2)]),packet('free',[flow(cache,client,3)])];
  const set=db.prepare('UPDATE daily_usage SET chargeable_bytes=?,bypass_bytes=? WHERE subscriber_id=?');
  const max=Number.MAX_SAFE_INTEGER;
  for(const [charged,free] of [[max-1,0],[1,max-2]]){
    set.run(charged,free,id);
    const state=before();
    assert.throws(()=>s.ingestFlowBatches(retry),/Daily usage exceeds safe integer capacity/);
    assert.deepEqual(before(),state);
  }
  set.run(max-2,max-3,id);
  assert.deepEqual(s.ingestFlowBatches(retry).map(r=>r.accepted),[1,1]);
  const row=db.prepare('SELECT chargeable_bytes,bypass_bytes FROM daily_usage').get();
  assert.equal(row.chargeable_bytes,max);
  assert.equal(row.bypass_bytes,max);
});

test('compiled IPv4 matches the CIDR reference for every prefix and unsigned edge',()=>{
  const groups=Array.from({length:33},(_,prefix)=>({prefix,subnets:['203.0.113.255/'+prefix,'255.255.255.255/'+prefix]}));
  groups.push({prefix:128,subnets:['::/0','2001:db8::1/128']});
  const lookup=compileNetworks(groups);
  const probes=['0.0.0.0','127.255.255.255','128.0.0.0','203.0.113.255','255.255.255.255','::1','::ffff:203.0.113.255','2001:db8::1'];
  for(let b=0;b<32;b++){
    const flip=(0xcb0071ff^(1<<b))>>>0;
    probes.push([24,16,8,0].map(s=>(flip>>>s)&255).join('.'));
  }
  for(const ip of probes)assert.deepEqual(lookup(ip),groups.filter(g=>g.subnets.some(net=>matchesCidr(ip,net))),ip);
  for(const value of ['192.0.2.01','1.2.3',' 255.255.255.255','1.2.3.256','::1%eth0',null])assert.throws(()=>lookup(value));
});

test('compiled prefixes match all original groups exactly and notice changes between transactions',()=>{
  const subnets=Array.from({length:256},(_,i)=>'198.51.'+i+'.0/24');
  let rows=[{id:'a',subnets:JSON.stringify([...subnets,'198.51.100.1/32','2001:db8::1/128'])},
    {id:'b',subnets:'["0.0.0.0/0","::/0"]'},{id:'c',subnets:'["2001:db8::/32","198.51.100.0/24"]'}];
  const parse=row=>({...row,subnets:JSON.parse(row.subnets)});
  const index=networkRuleReader(()=>rows.map(x=>({...x})),entries=>compileNetworks(entries.map(parse)));
  const first=index();
  assert.equal(index(),first);
  for(const ip of [remote,client,'198.51.255.255','2001:db8::1','2001:db8::2','::ffff:192.0.2.1','::']){
    assert.deepEqual(first(ip),rows.map(parse).filter(g=>g.subnets.some(net=>matchesCidr(ip,net))));
  }
  rows[0].subnets='["192.0.2.0/24"]';
  assert.deepEqual(index()(remote).map(x=>x.id),['b','c']);
  rows.reverse();
  assert.deepEqual(index()(remote).map(x=>x.id),['c','b']);
  rows=[];
  assert.deepEqual(index()(remote),[]);
});

test('512 repeated mapped flows write each aggregate once and reconcile only after the whole group commits',t=>{
  const {s,db,configure,id}=fixture(t);
  configure();
  const changes=()=>db.prepare('SELECT total_changes() n').get().n;
  const before=changes();
  let calls=0;
  s.reconcile=targets=>{
    calls++;
    assert.deepEqual(targets,[id]);
    assert.equal(db.isTransaction,false);
    assert.equal(db.prepare('SELECT chargeable_bytes n FROM daily_usage').get().n,256*(26+51));
  };
  const pair=[flow(remote,client,101),flow(client,remote,101)];
  const packets=Array.from({length:16},(_,i)=>packet(i,Array(16).fill(pair).flat()));
  assert.equal(s.ingestFlowBatches(packets).reduce((n,result)=>n+result.accepted,0),512);
  // 16 replay keys, one stats row, day/month/hour, three split rows,
  // two counters, and one queue. No per-record quota or report writes.
  assert.equal(changes()-before,16+1+3+3+2+1);
  assert.equal(calls,1);
  const after=changes();
  assert.ok(s.ingestFlowBatches(packets).every(result=>result.duplicate));
  assert.equal(changes(),after);
  assert.equal(calls,1);
  const row=db.prepare('SELECT * FROM daily_usage').get();
  assert.deepEqual([row.chargeable_download_bytes,row.chargeable_upload_bytes,row.bypass_download_bytes,row.bypass_upload_bytes],
    [26,51,75,50].map(n=>n*256));
  const split=db.prepare('SELECT * FROM monthly_usage_split').get();
  assert.deepEqual([split.free_time_bytes,split.network_bypass_bytes],[25*256,100*256]);
});

test('out-of-order records across local midnight retain the same ledger, peak and dimensions as individual writes',t=>{
  const {s,db,configure,id,subscribe}=fixture(t);
  configure();
  const control=subscribe('single',peer);
  const records=address=>[
    flow(remote,address,101,60000),flow(address,remote,101,60001),flow(cache,address,97,60100),
    flow(remote,address,1,55000),flow(address,remote,101,54000),flow(remote,address,1,51000),
    flow(remote,address,101,0),flow(remote,address,0,59000),flow(address,cache,19,53000)
  ];
  for(const [index,row] of records(peer).entries())s.ingestFlow(packet('single-'+index,[row]));
  const batched=records(client);
  s.ingestFlow(packet('prior',[batched[0]]));
  s.ingestFlowBatches([packet('first',batched.slice(1,4)),packet('second',batched.slice(4))]);
  for(const table of ['daily_usage','daily_usage_split','policy_monthly_usage','monthly_usage_split','reference_hourly_usage',
    'hourly_usage_split','service_counter_usage','traffic_queue_usage']){
    const read=target=>db.prepare('SELECT * FROM '+table+' WHERE subscriber_id=? ORDER BY rowid').all(target)
      .map(({subscriber_id,id,...fields})=>fields);
    assert.ok(read(id).length>0,table);
    assert.deepEqual(read(id),read(control),table);
  }
  const dimensions=JSON.parse(db.prepare('SELECT dimensions_json FROM reference_hourly_usage WHERE subscriber_id=?').get(id).dimensions_json);
  assert.deepEqual(dimensions.map(row=>row.policy_day),['2030-02-01','2030-01-31']);
  assert.deepEqual(db.prepare('SELECT day,peak_quota_bytes FROM service_counter_usage WHERE subscriber_id=? ORDER BY day').all(id)
    .map(row=>row.peak_quota_bytes),[0,0,130,130]);
});

test('unsafe increments roll back stored and pending usage, replay markers and reports together',t=>{
  const {s,db,configure}=fixture(t);
  configure();
  const first=packet('first',[flow(remote,client,1)]);
  const last=packet('last',[flow(remote,client,2),flow(remote,client,3)]);
  s.ingestFlow(first);
  const max=Number.MAX_SAFE_INTEGER;
  db.prepare('UPDATE traffic_queue_usage SET download_bytes=?').run(max-4);
  const baseline=()=>['daily_usage','policy_monthly_usage','service_counter_usage','reference_hourly_usage','traffic_queue_usage','flow_batches','collector_stats']
    .map(table=>db.prepare('SELECT * FROM '+table).all());
  const stored=baseline();
  assert.throws(()=>s.ingestFlow(last),/Usage exceeds safe integer capacity/);
  assert.deepEqual(baseline(),stored);
  db.prepare('UPDATE traffic_queue_usage SET download_bytes=?').run(max-5);
  assert.equal(s.ingestFlow(last).accepted,2);
  assert.equal(db.prepare('SELECT download_bytes n FROM traffic_queue_usage').get().n,max);
});

test('monthly bypass overflow leaves just that direction unknown, without losing valid daily totals',t=>{
  const {s,db,actor}=fixture(t);
  const bypass='203.0.113.1';
  s.createBypass(actor,{name:'Local',cidr:bypass+'/32'});
  db.prepare('UPDATE sessions SET started_at=?').run(iso(Date.now()-3600000));
  const huge=ago=>Array(5).fill(flow(bypass,client,1000000000000000,ago));
  // 17:59 UTC and 18:15 UTC fall in distinct hours and reset days.
  s.ingestFlow(packet('late',[...huge(17*60000),...huge(500),flow(client,bypass,13),flow(remote,client,17)]));
  const row=db.prepare('SELECT * FROM policy_monthly_usage').get();
  assert.deepEqual([row.chargeable_bytes,row.bypass_download_bytes,row.bypass_upload_bytes],[17,null,13]);
  assert.deepEqual(db.prepare('SELECT bypass_bytes FROM daily_usage ORDER BY day').all().map(row=>row.bypass_bytes),[5000000000000000,5000000000000013]);
});

test('independent monthly, daily and hourly capacity failures leave retention and replay state untouched',t=>{
  const {s,db,id,actor}=fixture(t);
  s.createBypass(actor,{name:'Local',cidr:cache+'/32'});
  const hour=3600000,start=Math.floor(Date.now()/hour)*hour;
  for(const age of [744,743]){
    db.prepare('INSERT INTO reference_hourly_usage(subscriber_id,hour_utc,chargeable_bytes,bypass_bytes,dimensions_json,updated_at) VALUES(?,?,0,0,?,?)')
      .run(id,iso(start-age*hour),'[]',iso(start-age*hour));
  }
  const huge=(ip,ago)=>Array(5).fill(flow(ip,client,1000000000000000,ago));
  // One UTC hour spans two reset days here. Overflow the hourly total
  // independently of each day's byte limit and the chargeable month.
  const ingest=(...records)=>s.ingestFlow(packet('retry',records));
  assert.throws(()=>ingest(...huge(remote,60001),...huge(remote,500)),/Monthly usage exceeds safe integer capacity/);
  assert.throws(()=>ingest(...huge(cache,1000),...huge(cache,500)),/Daily usage exceeds safe integer capacity/);
  assert.throws(()=>ingest(...huge(cache,60001),...huge(cache,500)),/Hourly usage exceeds safe integer capacity/);
  assert.equal(db.prepare('SELECT count(*) n FROM flow_batches').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM daily_usage').get().n,0);
  const hours=()=>db.prepare('SELECT hour_utc FROM reference_hourly_usage ORDER BY hour_utc').all().map(row=>row.hour_utc);
  assert.deepEqual(hours(),[iso(start-744*hour),iso(start-743*hour)]);
  assert.equal(ingest(flow(cache,client,1),flow(client,remote,1)).accepted,2);
  assert.deepEqual(hours(),[iso(start-743*hour),iso(start)]);
});
