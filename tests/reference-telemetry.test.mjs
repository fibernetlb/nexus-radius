import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createReferenceTelemetry, REFERENCE_TELEMETRY_SCHEMA, REFERENCE_SPEED_HISTORY_SCHEMA } from '../src/reference-telemetry.mjs';
import { directionSchema } from '../src/flow-directions.mjs';
import { HOURLY_USAGE_SPLIT_SCHEMA } from '../src/db.mjs';
const HOUR=3600000,DAY=86400000;
function fixture(t,{timezone='UTC'}={}){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE resellers(id TEXT PRIMARY KEY,name TEXT,status TEXT);INSERT INTO resellers VALUES('r1','One','active'),('r2','Two','active');
 CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT,reseller_id TEXT,status TEXT);INSERT INTO operators VALUES('a1','admin',NULL,'active'),('o1','reseller','r1','active'),('o2','reseller','r2','active'),('ro','reseller','r1','active');
 CREATE TABLE reference_operator_access(operator_id TEXT PRIMARY KEY);
 CREATE TABLE plans(id TEXT PRIMARY KEY,name TEXT);INSERT INTO plans VALUES('p1','Plan One'),('p2','Plan Two');
 CREATE TABLE subscribers(id TEXT PRIMARY KEY,reseller_id TEXT,plan_id TEXT,status TEXT,valid_until TEXT);INSERT INTO subscribers VALUES('s1','r1','p1','active','2027-03-01T00:00:00.000Z'),('s2','r2','p2','active','2027-03-01T00:00:00.000Z');
 CREATE TABLE sessions(id TEXT PRIMARY KEY,subscriber_id TEXT,acct_session_id TEXT,framed_ip TEXT,started_at TEXT,ended_at TEXT,last_seen TEXT,last_event TEXT,session_time INTEGER,input_bytes INTEGER,output_bytes INTEGER);
 CREATE TABLE billing_settings(id INTEGER PRIMARY KEY,daily_reset_timezone TEXT);
 CREATE TABLE reference_settings(section TEXT PRIMARY KEY,payload_json TEXT);
 CREATE TABLE daily_usage(subscriber_id TEXT,day TEXT,chargeable_bytes INTEGER,bypass_bytes INTEGER,PRIMARY KEY(subscriber_id,day));
 CREATE TABLE telemetry_audit(action TEXT,detail TEXT);
 ${REFERENCE_TELEMETRY_SCHEMA}
 ${REFERENCE_SPEED_HISTORY_SCHEMA}
 ${HOURLY_USAGE_SPLIT_SCHEMA}
 ${directionSchema('reference_hourly_usage')}`);
 const clock={now:Date.parse('2026-12-15T12:00:00.000Z')},state={auditFailure:false,snapshotReads:0};
 const get=(sql,...args)=>db.prepare(sql).get(...args),all=(sql,...args)=>db.prepare(sql).all(...args).map(r=>({...r})),run=(sql,...args)=>db.prepare(sql).run(...args);
 run('INSERT INTO billing_settings VALUES(1,?)',timezone);const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
 const service={listSubscribers(actor,at){assert.equal(actor.role,'admin');state.snapshotReads++;return all('SELECT s.*,p.name plan_name,r.name reseller_name,r.status reseller_status FROM subscribers s JOIN plans p ON p.id=s.plan_id LEFT JOIN resellers r ON r.id=s.reseller_id').map(s=>({...s,active:s.status==='active'&&Date.parse(s.valid_until)>at&&(!s.reseller_id||s.reseller_status==='active'),online:!!get('SELECT id FROM sessions WHERE subscriber_id=? AND ended_at IS NULL AND last_seen>? LIMIT 1',s.id,new Date(at-180000).toISOString())}));}};
 const ctx={db,get,all,run,tx,service,now:()=>clock.now,check(actor){if(!actor)throw Object.assign(Error('Sign in'),{status:401});},audit(actor,action,detail){if(state.auditFailure)throw Error('Audit unavailable');run('INSERT INTO telemetry_audit VALUES(?,?)',action,detail);},fail(status,message){throw Object.assign(Error(message),{status});}};
 const api=createReferenceTelemetry(ctx),admin={id:'a1',role:'admin',reseller_id:null},owner={id:'o1',role:'reseller',reseller_id:'r1'},other={id:'o2',role:'reseller',reseller_id:'r2'},reader={id:'ro',role:'reseller',reseller_id:'r1',read_only:true};
 const session=(id='session1',sub='s1',at=clock.now,input=1000,output=2000,uptime=60)=>{const iso=new Date(at).toISOString();run('INSERT INTO sessions VALUES(?,?,?,?,?,NULL,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen,last_event=excluded.last_event,session_time=excluded.session_time,input_bytes=excluded.input_bytes,output_bytes=excluded.output_bytes',id,sub,id,'198.18.0.20',iso,iso,iso,uptime,input,output);};
 const sample=(id='session1')=>tx(()=>api.recordAccounting({id}));
 const flow=(values={})=>({subscriber_id:'s1',plan_id:'p1',policy_day:new Date(clock.now).toISOString().slice(0,10),timestamp:clock.now,chargeable_bytes:100,bypass_bytes:20,...values});
 const ingest=(values={})=>tx(()=>api.recordFlow(flow(values)));
 const call=(path,query={},actor=owner)=>api.handle({actor,method:'GET',path,query}).data;
 const prefs=values=>run('INSERT INTO reference_settings VALUES(?,?) ON CONFLICT(section) DO UPDATE SET payload_json=excluded.payload_json','online-users-log',JSON.stringify({enabled:true,snapshot_time:'12:00',retention_days:0,...values}));
 return{db,get,all,run,tx,ctx,clock,state,service,api,admin,owner,other,reader,session,sample,flow,ingest,call,prefs};
}

test('accounting rates use actual positive elapsed/unwrapped counters, first/reset/duplicate samples are honest',t=>{
 const f=fixture(t);f.session('session1','s1',f.clock.now,4294967290,5000,60);f.sample();f.clock.now+=2000;f.session('session1','s1',f.clock.now,4294967306,5080,62);f.sample();let result=f.call('/users/s1/live-graph');assert.equal(result.series[0].upload_bps,null);assert.equal(result.series[1].upload_bps,64);assert.equal(result.series[1].download_bps,320);assert.match(result.basis,/not per-second/);assert.equal(f.sample().recorded,false);
 f.clock.now+=1000;f.session('session1','s1',f.clock.now,5,8,63);f.sample();result=f.call('/users/s1/live-graph');assert.equal(result.series.at(-1).counter_reset,true);assert.equal(result.series.at(-1).upload_bps,null);f.clock.now+=1000;f.session('session1','s1',f.clock.now,5,8,64);f.sample();assert.equal(f.call('/users/s1/live-graph').series.at(-1).upload_bps,0);
});

test('samples are bounded120 per subscriber across sessions and reject invalid stored facts atomically',t=>{
 const f=fixture(t);for(let i=0;i<130;i++){f.clock.now+=60000;const id=i%2?'one':'two';f.session(id,'s1',f.clock.now,i*1000,i*2000,i*60);f.sample(id);}assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples WHERE subscriber_id=?','s1').n,120);assert.equal(f.call('/users/s1/live-graph').series.length,120);
 f.run("UPDATE sessions SET input_bytes=9007199254740992 WHERE id='one'");assert.throws(()=>f.sample('one'),{status:400});f.run("UPDATE sessions SET input_bytes=-1 WHERE id='one'");assert.throws(()=>f.sample('one'),{status:400});f.run("UPDATE sessions SET input_bytes=1,last_event='not-a-date' WHERE id='one'");assert.throws(()=>f.sample('one'),{status:400});assert.throws(()=>f.api.recordAccounting({id:'one'}),{status:500});
});

test('accepted flow hooks accumulate exact UTC-hour bytes and retain plan/policy-day dimensions',t=>{
 const f=fixture(t);f.clock.now+=30*60000;f.ingest({policy_day:'2026-12-14',timestamp:'2026-12-15T12:15:00.000Z'});f.ingest({chargeable_bytes:40,bypass_bytes:3,policy_day:'2026-12-15'});const data=f.call('/users/s1/quota/hourly'),bucket=data.items[0];assert.equal(bucket.hour_utc,'2026-12-15T12:00:00.000Z');assert.equal(bucket.chargeable_bytes,140);assert.equal(bucket.bypass_bytes,23);assert.equal(bucket.dimensions.length,2);assert.equal(bucket.dimensions[0].policy_day,'2026-12-14');assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,0);assert.match(data.basis,/missing buckets are unrecorded/);assert.equal(data.items.length,1);
});

test('flow and native usage writes roll back together; no duplicate flow ID is invented',t=>{
 const f=fixture(t);assert.throws(()=>f.api.recordFlow(f.flow()),{status:500});assert.throws(()=>f.tx(()=>{f.run('INSERT INTO daily_usage VALUES(?,?,?,?)','s1','2026-12-15',100,20);f.api.recordFlow(f.flow());throw Error('Failure after accepted flow');}),/Failure after/);assert.equal(f.get('SELECT COUNT(*) n FROM daily_usage').n,0);assert.equal(f.get('SELECT COUNT(*) n FROM reference_hourly_usage').n,0);f.ingest();f.ingest();assert.equal(f.call('/users/s1/quota/hourly').items[0].chargeable_bytes,200);
});

test('invalid/negative/unsafe flow values and timestamp overflow cannot write a bucket',t=>{
 const f=fixture(t);for(const values of[{chargeable_bytes:-1},{chargeable_bytes:Number.MAX_SAFE_INTEGER+1},{bypass_bytes:1.5},{timestamp:-1},{timestamp:'2026-02-30T00:00:00Z'},{timestamp:'2026-12-15T12:00:00+02:00'},{policy_day:'2026-02-30'},{plan_id:'p2'},{timestamp:f.clock.now+300001}])assert.throws(()=>f.ingest(values),{status:400});f.ingest({chargeable_bytes:Number.MAX_SAFE_INTEGER,bypass_bytes:0});assert.throws(()=>f.ingest({chargeable_bytes:1,bypass_bytes:0}),{status:400});assert.equal(f.get('SELECT chargeable_bytes FROM reference_hourly_usage').chargeable_bytes,Number.MAX_SAFE_INTEGER);
});

test('hourly data is bounded744 buckets/user, stale cleanup is indexed and future-tolerance cannot add745th hour',t=>{
 const f=fixture(t),start=f.clock.now;for(let i=0;i<745;i++){f.clock.now=start+i*HOUR;f.ingest();}assert.equal(f.get('SELECT COUNT(*) n FROM reference_hourly_usage').n,744);assert.equal(f.call('/users/s1/quota/hourly').items.length,744);f.clock.now=Math.floor(f.clock.now/HOUR)*HOUR+3590000;f.ingest({timestamp:f.clock.now+20000});assert.equal(f.get('SELECT COUNT(*) n FROM reference_hourly_usage').n,744);f.ingest({timestamp:Math.floor(f.clock.now/HOUR)*HOUR-743*HOUR});assert.equal(f.get('SELECT COUNT(*) n FROM reference_hourly_usage').n,744);f.clock.now+=32*DAY;assert.equal(f.call('/users/s1/quota/hourly').items.length,0);assert.ok(f.api.tick().hourly_pruned>0);assert.equal(f.get('SELECT COUNT(*) n FROM reference_hourly_usage').n,0);
});

test('stored role/scope and central readonly view grants protect all telemetry reads',t=>{
 const f=fixture(t);f.session();f.sample();f.ingest();assert.throws(()=>f.call('/users/s1/live-graph',{},f.other),{status:404});assert.throws(()=>f.call('/users/s1/quota/hourly',{}, {...f.other,role:'admin'}),{status:404});f.run("INSERT INTO reference_operator_access VALUES('ro')");assert.throws(()=>f.call('/users/s1/live-graph',{}, {...f.reader,read_only:false}),{status:403});const permissions=['view_users'],guarded=createReferenceTelemetry({...f.ctx,authorizeRequest:actor=>({...actor,read_only:true,permissions})});assert.throws(()=>guarded.handle({actor:f.reader,method:'GET',path:'/users/s1/live-graph'}),{status:403});permissions.push('view_user_graph');assert.equal(guarded.handle({actor:f.reader,method:'GET',path:'/users/s1/live-graph'}).data.series.length,1);assert.equal(guarded.handle({actor:f.reader,method:'GET',path:'/users/s1/quota/hourly'}).data.items.length,1);
});

test('snapshot preference defaultsdisabled; due time, daily idempotency and timezone/DST use actual captures',t=>{
 const f=fixture(t,{timezone:'Asia/Beirut'});assert.equal(f.api.tick().reason,'disabled');assert.equal(f.state.snapshotReads,0);f.prefs({snapshot_time:'21:30'});f.clock.now=Date.parse('2026-03-28T19:29:00Z');assert.equal(f.api.tick().reason,'not_due');f.clock.now+=60000;f.session();assert.equal(f.api.tick().captured,true);assert.equal(f.api.tick().reason,'already_captured');assert.equal(f.state.snapshotReads,1);f.clock.now=Date.parse('2026-03-29T18:29:00Z');assert.equal(f.api.tick().reason,'not_due');f.clock.now+=60000;assert.equal(f.api.tick().policy_day,'2026-03-29');assert.equal(f.state.snapshotReads,2);assert.deepEqual(f.all('SELECT policy_day,timezone FROM reference_daily_snapshots ORDER BY policy_day').map(row=>row.policy_day),['2026-03-28','2026-03-29']);
});

test('historical active/online reports contain only retained owned groups and never backfill missing days',t=>{
 const f=fixture(t);f.session();f.prefs();f.api.tick();const result=f.call('/reports/online-users-per-service');assert.equal(result.items.length,1);assert.equal(result.items[0].reseller_id,'r1');assert.equal(result.items[0].online_users,1);assert.equal(result.items[0].active_users,1);assert.equal(f.call('/reports/active-users',{},f.admin).items.length,2);assert.equal(f.call('/reports/active-users',{service_id:'p2'}).items.length,0);assert.throws(()=>f.call('/reports/active-users',{reseller_id:'r2'}),{status:404});const missing=f.call('/reports/active-users',{from:'2026-11-01',to:'2026-11-02'});assert.deepEqual(missing.items,[]);assert.equal(missing.capture_available,false);assert.match(missing.basis,/no historical backfill/);
});

test('source retention0 is honestly capped366, shorter retention applies, and audit failure rolls snapshot back',t=>{
 const f=fixture(t);f.prefs();let response=f.api.tick();assert.equal(response.recording.retention_requested_days,0);assert.equal(response.recording.effective_retention_days,366);assert.equal(response.recording.retention_capped,true);f.clock.now+=DAY;f.state.auditFailure=true;assert.throws(()=>f.api.tick(),/Audit unavailable/);assert.equal(f.get('SELECT COUNT(*) n FROM reference_daily_snapshots').n,1);f.state.auditFailure=false;f.prefs({retention_days:1});response=f.api.tick();assert.equal(response.snapshots_pruned,1);assert.equal(f.get('SELECT COUNT(*) n FROM reference_daily_snapshots').n,1);f.prefs({enabled:false});assert.equal(f.api.tick().reason,'disabled');assert.equal(f.call('/reports/active-users').recording.enabled,false);assert.equal(f.call('/reports/active-users').capture_available,true);
});

test('query types/date ranges are strict and telemetry exposes clear limits/capture availability',t=>{
 const f=fixture(t);for(const[path,query]of[['/users/s1/live-graph',{from:'2026-01-01'}],['/users/s1/quota/hourly',{from:'2026-01-01',to:'2026-03-01'}],['/users/s1/quota/hourly',{from:'bad'}],['/reports/active-users',{from:'2025-01-01',to:'2026-12-01'}],['/reports/active-users',{counter_id:'x'}]])assert.throws(()=>f.call(path,query),{status:400});const empty=f.call('/users/s1/live-graph');assert.deepEqual(empty.series,[]);assert.equal(empty.has_measurements,false);assert.equal(empty.limits.accounting_samples_per_subscriber,120);assert.equal(f.api.handle({path:'/report'}),undefined);assert.throws(()=>f.api.handle({actor:f.owner,method:'POST',path:'/users/s1/live-graph'}),{status:405});
});

test('an actual empty global capture remains distinct from a missing capture without leaking global totals to reseller scope',t=>{
 const f=fixture(t);f.run('DELETE FROM subscribers');f.prefs();assert.equal(f.api.tick().captured,true);const admin=f.call('/reports/active-users',{},f.admin);assert.equal(admin.capture_available,true);assert.deepEqual(admin.items,[]);assert.equal(admin.captures[0].total_users,0);const reseller=f.call('/reports/active-users');assert.equal(reseller.capture_available,false);assert.deepEqual(reseller.captures,[]);
});
