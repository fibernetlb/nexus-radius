import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFlowWriter, createService } from '../src/service.mjs';
import { NetflowDecoder, WireFlow } from '../src/netflow.mjs';
import { protectConnection } from '../src/sql-policy.mjs';

const client='100.64.0.2',peer='100.64.0.3',remote='198.51.100.10',cache='203.0.113.10';
const at=seconds=>new Date(Date.now()+seconds*1000).toISOString();
const flow=(src,dst,bytes,start=-2,end=-1)=>({src,dst,bytes,started_at:at(start),ended_at:at(end)});
const packet=(nas,key,...records)=>({exporter_ip:nas.exporter_ip,batch_id:'filter-'+key,records});
const outcome=overrides=>({duplicate:false,accepted:0,rejected:0,unmapped:0,ambiguous:0,...overrides});

// Separate WAL connections mirror accounting in the main service and the
// collector worker, without binding sockets or relying on scheduling.
async function fixture(t){
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2030-01-31T18:16:00Z')});
  const dir=await mkdtemp(join(tmpdir(),'nexus-flow-filter-'));
  const dbPath=join(dir,'test.sqlite'),timezone='UTC',adminPassword=randomUUID();
  let service,db;
  t.after(async()=>{
    db?.close();
    await service?.close();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  service=createService({dbPath,timezone,encryptionKey:randomBytes(32).toString('hex'),adminEmail:'flow-filter',adminPassword});
  const actor=service.login('flow-filter',adminPassword).actor;
  const plan=service.createPlan(actor,{name:'Filter',price_cents:500,currency:'USD',cycle_days:30,
    daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  const nas=service.createNas(actor,{name:'Origin',ip:'192.0.2.41',exporter_ip:'192.0.2.42',secret:randomUUID()});
  const other=service.createNas(actor,{name:'Other',ip:'192.0.2.43',exporter_ip:'192.0.2.44',secret:randomUUID()});
  const user=username=>service.createSubscriber(actor,{name:username,username,password:randomUUID(),plan_id:plan.id});
  const one=user('first'),two=user('second');
  service.createBypass(actor,{name:'Local',cidr:'203.0.113.0/24'});
  db=new DatabaseSync(dbPath);
  protectConnection(db);
  protectConnection(service.db);
  const reconciled=[];
  const writer=createFlowWriter({db,timezone,reconcile:ids=>reconciled.push(ids)});
  const ingest=(key,...rows)=>writer.ingest([packet(nas,key,...rows)])[0];
  const usage=id=>db.prepare('SELECT * FROM daily_usage WHERE subscriber_id=?').get(id);
  const stats=()=>db.prepare('SELECT * FROM collector_stats WHERE id=1').get();
  function account(username,status,address,seconds=-120){
    return service.accounting({'NAS-IP-Address':nas.ip,'User-Name':username,'Acct-Session-Id':username+'-session',
      'Acct-Status-Type':status,'Event-Timestamp':at(seconds),'Acct-Session-Time':seconds+120,
      ...(address?{'Framed-IP-Address':address}:{})});
  }
  return {service,db,nas,other,one,two,account,writer,ingest,usage,stats,reconciled};
}

test('the writer notices new sessions and addresses on another connection without recounting unmapped replays',async t=>{
  const {nas,one,two,account,writer,ingest,usage,stats,reconciled,db}=await fixture(t);
  const incoming=flow(remote,client,41),outgoing=flow(peer,remote,17);
  const cold=packet(nas,'cold',incoming,outgoing,flow(remote,peer,-1),flow(remote,peer,21,-1,-2));
  assert.deepEqual(writer.ingest([cold,cold]),[outcome({unmapped:2,rejected:2}),outcome({duplicate:true})]);
  assert.deepEqual(ingest('prime',incoming),outcome({unmapped:1}));
  assert.deepEqual(reconciled,[]);
  account('first','Start',client);
  account('second','Start',null);
  assert.deepEqual(ingest('started',incoming,outgoing),outcome({accepted:1,unmapped:1}));
  assert.deepEqual(reconciled,[[one.id]]);
  assert.equal(usage(two.id),undefined);
  account('second','Interim-Update',peer,-10);
  const warm=packet(nas,'both',outgoing,flow(client,peer,23),flow(cache,client,37),flow(peer,cache,19));
  assert.deepEqual(writer.ingest([cold,warm,warm]),[outcome({duplicate:true}),outcome({accepted:4}),outcome({duplicate:true})]);
  assert.deepEqual(new Set(reconciled[1]),new Set([one.id,two.id]));
  assert.equal(reconciled.length,2);
  const totals=id=>{
    const u=usage(id);
    const split=db.prepare('SELECT * FROM daily_usage_split WHERE subscriber_id=?').get(id);
    return [u.chargeable_download_bytes,u.chargeable_upload_bytes,u.bypass_download_bytes,u.bypass_upload_bytes,
      split.network_bypass_bytes,split.free_time_bytes];
  };
  assert.deepEqual(totals(one.id),[41,23,37,0,37,0]);
  assert.deepEqual(totals(two.id),[23,17,0,19,19,0]);
  const c=stats();
  assert.deepEqual([c.accepted_batches,c.unmapped_records,c.rejected_records,c.ambiguous_records],[4,4,2,0]);
  assert.equal(db.prepare('SELECT count(*) n FROM flow_batches').get().n,4);
});

test('membership changes follow the NAS and current IP while session intervals still determine attribution',async t=>{
  const {service,nas,other,one,account,writer,ingest,usage}=await fixture(t);
  account('first','Start',client);
  const traffic=flow(remote,client,11),viaOther=key=>writer.ingest([packet(other,key,traffic)])[0];
  assert.deepEqual(viaOther('empty'),outcome({unmapped:1}));
  assert.equal(viaOther('warm').unmapped,1);
  assert.equal(ingest('origin',traffic).accepted,1);
  const change=service.db.prepare('UPDATE sessions SET nas_id=?,framed_ip=? WHERE subscriber_id=?');
  change.run(other.id,client,one.id);
  assert.equal(viaOther('moved').accepted,1);
  assert.equal(ingest('old-nas',traffic).unmapped,1);
  change.run(nas.id,peer,one.id);
  assert.deepEqual(ingest('changed',traffic,flow(peer,remote,13)),outcome({accepted:1,unmapped:1}));
  assert.equal(viaOther('old-address').unmapped,1);
  assert.equal(usage(one.id).chargeable_bytes,35);
});

test('a first lookup after Stop includes late recovered traffic, excludes later bytes and detects overlap',async t=>{
  const {service,one,two,account,ingest,usage}=await fixture(t);
  const first=account('first','Start',client);
  account('first','Stop',client,-30);
  service.db.prepare('INSERT INTO accounting_recovery(session_id) VALUES(?)').run(first.session_id);
  assert.equal(ingest('cold',flow(remote,peer,3)).unmapped,1);
  assert.deepEqual(ingest('late',flow(remote,client,21,-65,-30),flow(remote,client,39,-31,-29),
    flow(client,remote,43,-29,-27)),outcome({accepted:1,unmapped:2}));
  account('second','Start',client);
  assert.deepEqual(ingest('overlap',flow(cache,client,57,-65,-45),flow(remote,client,16)),outcome({accepted:1,ambiguous:1}));
  assert.equal(usage(one.id).chargeable_bytes,21);
  assert.equal(usage(two.id).chargeable_bytes,16);
  assert.equal(usage(two.id).bypass_bytes,0);
});

test('rolled-back IP changes cannot poison the next transaction or a reused savepoint revision',async t=>{
  const {db,service,one,account,ingest,usage,stats}=await fixture(t);
  account('first','Start',client);
  const alternate='100.64.0.11',replacement='100.64.0.12';
  const move='UPDATE sessions SET framed_ip=? WHERE subscriber_id=?';
  const prior=flow(remote,client,2),attempt=flow(remote,peer,3),retry=flow(remote,alternate,5);
  assert.equal(ingest('cold',attempt).unmapped,1);
  assert.equal(ingest('seed',prior,attempt).accepted,1);
  db.exec('BEGIN IMMEDIATE; SAVEPOINT provisional');
  try {
    db.prepare(move).run(peer,one.id);
    assert.deepEqual(ingest('trial',attempt,prior),outcome({accepted:1,unmapped:1}));
    db.exec('ROLLBACK TO provisional; RELEASE provisional');
    db.prepare(move).run(alternate,one.id);
    assert.deepEqual(ingest('trial',attempt,retry),outcome({accepted:1,unmapped:1}));
    assert.equal(usage(one.id).chargeable_bytes,7);
  } finally {
    db.exec('ROLLBACK');
  }
  // A different connection commits a third IP at the same revision number.
  service.db.prepare(move).run(replacement,one.id);
  assert.deepEqual(ingest('trial',retry,flow(remote,replacement,7)),outcome({accepted:1,unmapped:1}));
  assert.equal(usage(one.id).chargeable_bytes,9);
  const c=stats();
  assert.deepEqual([c.accepted_batches,c.unmapped_records],[3,3]);
});

function trackedWriter(t,db,nas){
  const queries=[],prepare=db.prepare.bind(db);
  t.mock.method(db,'prepare',sql=>{
    const statement=prepare(sql);
    if(sql.includes('CROSS JOIN sessions s')){
      const iterate=statement.iterate.bind(statement);
      t.mock.method(statement,'iterate',(...args)=>{
        queries.push(JSON.parse(args[0]));
        return iterate(...args);
      });
    }
    return statement;
  });
  const writer=createFlowWriter({db,timezone:'UTC',reconcile:()=>{}});
  const send=(key,...records)=>writer.ingest([packet(nas,key,...records)])[0];
  return {send,queries};
}

test('only candidate addresses reach the interval query and a new generation refreshes the set',async t=>{
  const {db,nas,account,service,one,usage}=await fixture(t);
  let now=1000;
  t.mock.method(performance,'now',()=>now);
  const {send,queries}=trackedWriter(t,db,nas);
  account('first','Start',client);
  assert.equal(send('cold',flow(remote,peer,9)).unmapped,1);
  assert.deepEqual(queries.splice(0),[[remote,peer]]);
  assert.equal(send('absent',flow(remote,peer,9)).unmapped,1);
  assert.deepEqual(queries,[]);
  assert.equal(send('present',flow(cache,client,7),flow(remote,peer,9)).accepted,1);
  assert.deepEqual(queries,[[client]]);
  service.db.prepare('UPDATE sessions SET framed_ip=? WHERE subscriber_id=?').run(peer,one.id);
  now+=1000;
  assert.equal(send('again',flow(peer,remote,11),flow(remote,client,17)).accepted,1);
  assert.deepEqual(queries,[[client],[peer]]);
  assert.deepEqual([usage(one.id).chargeable_bytes,usage(one.id).bypass_bytes],[11,7]);
  // Fully mapped traffic returns to the ordinary resolver without a refresh.
  send('mapped',flow(peer,remote,11));
  send('steady',flow(peer,remote,11));
  assert.deepEqual(queries.slice(-2),[[peer],[peer,remote]]);
});

test('an oversized NAS address set falls back to the full resolver, including its last address',async t=>{
  const {service,nas,one,ingest,usage,account}=await fixture(t);
  const last='203.0.115.255';
  account('first','Start',last);
  service.db.prepare(`WITH RECURSIVE n(i) AS (
      VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<8191
    ) INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,last_seen,last_event)
      SELECT 'bulk-'||i,?,'session-'||i,?,'10.0.'||(i/256)||'.'||(i%256),?,?,? FROM n`)
    .run(nas.id,one.id,at(-50),at(-20),at(-20));
  assert.equal(ingest('cold',flow(remote,peer,1)).unmapped,1);
  assert.deepEqual(ingest('limit',flow(remote,last,17),flow(last,cache,13)),outcome({accepted:2}));
  assert.deepEqual([usage(one.id).chargeable_bytes,usage(one.id).bypass_bytes],[17,13]);
});

test('a large history uses the complete address index and retains late stopped traffic',async t=>{
  const {db,service,nas,one,two,account,usage}=await fixture(t);
  account('first','Start',client);
  service.db.prepare(`WITH RECURSIVE n(i) AS (
      VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<32767
    ) INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,last_seen,last_event,ended_at)
      SELECT 'past-'||i,?,'session-'||i,?,?,?,?,?,? FROM n`)
    .run(nas.id,two.id,peer,at(-10000),at(-9000),at(-9000),at(-9000));
  const {send,queries}=trackedWriter(t,db,nas);
  assert.equal(send('prime',flow(remote,peer,3)).unmapped,1);
  queries.length=0;
  assert.deepEqual(send('many',flow(remote,peer,3),flow(remote,client,11),flow(peer,cache,19,-9100,-9000)),
    outcome({accepted:2,unmapped:1}));
  assert.deepEqual(queries,[[peer,client]]);
  assert.equal(usage(one.id).chargeable_bytes,11);
  assert.equal(usage(two.id).bypass_bytes,19);
});

test('stale open and stopped addresses still count late flows up to the exact grace and Stop boundaries',async t=>{
  const {service,one,two,account,usage,db,nas}=await fixture(t);
  let time=1000;
  t.mock.method(performance,'now',()=>time);
  const {send,queries}=trackedWriter(t,db,nas);
  const session=account('first','Start',client);
  account('second','Start',peer);
  service.db.prepare('INSERT INTO accounting_recovery(session_id) VALUES(?)').run(session.session_id);
  const move=service.db.prepare('UPDATE sessions SET started_at=?,last_seen=?,ended_at=? WHERE subscriber_id=?');
  move.run(at(-12000),at(-7500),null,one.id);
  // Stop is authoritative, even if the nominal last_seen points to a later hour.
  move.run(at(-12000),at(-2),at(-7500),two.id);
  const fresh=flow(remote,client,29),stopped=flow(peer,cache,31);
  assert.equal(send('without',fresh,stopped).unmapped,2);
  queries.length=0;
  assert.equal(send('warm',fresh,stopped).unmapped,2);
  assert.deepEqual(queries,[]);
  const late=flow(remote,client,17,-7500,-7320),tooLate=flow(remote,client,33,-7500,-7319.999),
    atStop=flow(cache,peer,19,-7600,-7500),afterStop=flow(peer,remote,23,-7600,-7499.999);
  assert.deepEqual(send('past',late,tooLate,atStop,afterStop,fresh,stopped),outcome({accepted:2,unmapped:4}));
  assert.equal(usage(one.id).chargeable_bytes,17);
  assert.equal(usage(two.id).bypass_bytes,19);
  move.run(at(-12000),at(-2),null,one.id);
  time+=1000;
  assert.deepEqual(send('revive',fresh,stopped),outcome({accepted:1,unmapped:1}));
  move.run(at(-12000),at(-2),at(-1),two.id);
  time+=1000;
  assert.deepEqual(send('extend',fresh,stopped),outcome({accepted:2}));
  assert.equal(usage(one.id).chargeable_bytes,75);
  assert.equal(usage(two.id).bypass_bytes,50);
});

test('the UTC floor advances by receipt time and does not suppress the last millisecond of historical eligibility',async t=>{
  const {service,db,nas,one,account,usage}=await fixture(t);
  let monotonic=1000;
  t.mock.method(performance,'now',()=>monotonic);
  const {send,queries}=trackedWriter(t,db,nas);
  account('first','Start',client);
  const change=service.db.prepare('UPDATE sessions SET last_seen=? WHERE subscriber_id=?');
  const revision=()=>db.prepare('SELECT revision FROM flow_address_revisions WHERE nas_id=?').get(nas.id).revision;
  const recent=()=>flow(remote,client,11);
  t.mock.timers.tick(52*60000-1); // 19:07:59.999 UTC, still using the 18:00 floor.
  change.run('2030-01-31T18:59:59.999Z',one.id);
  assert.equal(send('cold',recent()).unmapped,1);
  queries.length=0;
  assert.equal(send('before',recent()).unmapped,1);
  assert.deepEqual(queries.splice(0),[[client]]);
  t.mock.timers.tick(1);
  monotonic+=1000;
  assert.equal(send('after',recent()).unmapped,1);
  assert.deepEqual(queries,[]);
  // Just below 19:03 the earlier session is still eligible by the 180 s grace.
  const edge=flow(remote,client,13,-305,-300),late=flow(cache,client,59,-305,-300.001);
  assert.deepEqual(send('edge',edge,late),outcome({accepted:1,unmapped:1}));
  const old=revision();
  change.run('2030-01-31T19:00:00.000Z',one.id);
  assert.ok(revision()>old);
  monotonic+=1000;
  assert.deepEqual(send('activate',edge,recent()),outcome({accepted:1,unmapped:1}));
  const active=revision();
  change.run(at(-20),one.id);
  assert.equal(revision(),active);
  assert.deepEqual(send('same-hour',recent(),flow(remote,peer,11)),outcome({accepted:1,unmapped:1}));
  assert.deepEqual([usage(one.id).chargeable_bytes,usage(one.id).bypass_bytes],[24,59]);
});

test('a nested rollback cannot leave an active time window attached to a different revived IP',async t=>{
  const {db,service,one,two,account,ingest,usage}=await fixture(t);
  let time=1000;
  t.mock.method(performance,'now',()=>time);
  account('first','Start',client);
  account('second','Start',peer);
  const move='UPDATE sessions SET last_seen=? WHERE subscriber_id=?';
  service.db.prepare('UPDATE sessions SET started_at=?,last_seen=?').run(at(-5000),at(-4800));
  const events=[flow(remote,client,17),flow(cache,peer,29)];
  assert.equal(ingest('prime',...events).unmapped,2);
  assert.equal(ingest('idle',...events).unmapped,2);
  time+=1000;
  db.exec('BEGIN IMMEDIATE');
  try{
    db.prepare(move).run(at(-2),one.id);
    assert.deepEqual(ingest('transient',...events),outcome({accepted:1,unmapped:1}));
    assert.equal(usage(one.id).chargeable_bytes,17);
  }finally{db.exec('ROLLBACK');}
  time+=1000;
  service.db.prepare(move).run(at(-2),two.id);
  assert.deepEqual(ingest('transient',...events),outcome({accepted:1,unmapped:1}));
  assert.equal(usage(one.id),undefined);
  assert.equal(usage(two.id).bypass_bytes,29);
});

test('compact v9 candidate keys preserve both directions, mixed address forms, bypass and replay',async t=>{
  const {service,one,two,nas,account,writer,usage,stats}=await fixture(t);
  const high='198.18.0.23'; // exercises the high bit of the unsigned candidate key
  account('first','Start',client);
  account('second','Start',high);
  service.accounting({'NAS-IP-Address':nas.ip,'User-Name':'second','Acct-Session-Id':'ipv6-session',
    'Acct-Status-Type':'Start','Event-Timestamp':at(-60),'Framed-IP-Address':'2001:db8::2'});
  const rows=[[client,high,13],[high,client,17],[cache,client,19],[high,cache,23],[remote,peer,29]];
  const data=Buffer.alloc(52+20*rows.length);
  data.writeUInt16BE(9);
  data.writeUInt16BE(rows.length+1,2);
  data.writeUInt32BE(100000,4);
  data.writeUInt32BE(Date.now()/1000,8);
  let offset=20;
  for(const field of [0,28,256,5,8,4,12,4,1,4,22,4,21,4,256,4+20*rows.length])offset=data.writeUInt16BE(field,offset);
  for(const [src,dst,n] of rows){
    for(const ip of [src,dst])offset+=Buffer.from(ip.split('.').map(Number)).copy(data,offset);
    for(const field of [n,98000,99000])offset=data.writeUInt32BE(field,offset);
  }
  const decoded=new NetflowDecoder({compact:true}).decode(data,nas.exporter_ip);
  assert.equal(decoded.records.length,rows.length);
  assert.ok(decoded.records.every(r=>r instanceof WireFlow));
  const batch={exporter_ip:nas.exporter_ip,batch_id:decoded.batch_id,records:decoded.records};
  const plain={...batch,records:new NetflowDecoder().decode(data,nas.exporter_ip).records};
  const other=packet(nas,'text',flow('2001:db8::9','2001:db8:0:0::2',31),flow(client,remote,7));
  assert.equal(writer.ingest([packet(nas,'prime',flow(peer,remote,1))])[0].unmapped,1);
  assert.deepEqual(writer.ingest([batch,other,plain]),[outcome({accepted:4,unmapped:1}),outcome({accepted:2}),outcome({duplicate:true})]);
  const directions=id=>{
    const row=usage(id);
    return [row.chargeable_download_bytes,row.chargeable_upload_bytes,row.bypass_download_bytes,row.bypass_upload_bytes];
  };
  assert.deepEqual(directions(one.id),[17,20,19,0]);
  assert.deepEqual(directions(two.id),[44,17,0,23]);
  assert.deepEqual([stats().accepted_batches,stats().unmapped_records],[3,2]);
});
