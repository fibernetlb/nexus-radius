import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFlowWriter, createService } from '../src/service.mjs';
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

test('only candidate addresses reach the interval query and a new generation refreshes the set',async t=>{
  const {db,nas,account,service,one,usage}=await fixture(t);
  let now=1000;
  t.mock.method(performance,'now',()=>now);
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
  account('first','Start',client);
  const send=(key,...records)=>writer.ingest([packet(nas,key,...records)])[0];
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
