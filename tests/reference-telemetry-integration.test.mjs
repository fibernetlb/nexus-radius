import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { createService } from '../src/service.mjs';
import { restoreNasSchema20 } from './fixtures/migration-tools.mjs';

function fixture(t,{timezone='UTC',dbPath=':memory:'}={}){
 const s=createService({dbPath,timezone,encryptionKey:randomBytes(32).toString('hex'),adminEmail:'telemetry-fixture-admin',adminPassword:'SyntheticTelemetryAdmin!123'});
 t.after(()=>s.close());const admin=s.login('telemetry-fixture-admin','SyntheticTelemetryAdmin!123').actor;
 const plan=s.createPlan(admin,{name:'Telemetry fixture plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const nas=s.createNas(admin,{name:'Telemetry fixture NAS',ip:'192.0.2.31',exporter_ip:'192.0.2.32',coa_port:3799,secret:'SyntheticTelemetryRadius!123'});
 const sub=s.createSubscriber(admin,{name:'Telemetry fixture user',username:'telemetry-fixture-user',password:'SyntheticTelemetryPPP!123',plan_id:plan.id});
 const get=(sql,...args)=>s.db.prepare(sql).get(...args),all=(sql,...args)=>s.db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>s.db.prepare(sql).run(...args);
 const ref=(path,actor=admin,query={})=>s.referenceRequest({actor,method:'GET',path,query,body:{}}).data;
 const write=(method,path,body,actor=admin)=>s.referenceRequest({actor,method,path,query:{},body}).data;
 const account=(patch={})=>s.accounting({'User-Name':sub.username,'NAS-IP-Address':nas.ip,'Acct-Session-Id':'native-telemetry-session','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.31.2','Event-Timestamp':new Date(Date.now()-120000).toISOString(),'Acct-Session-Time':0,...patch});
 const flow=(records,batch_id='native-telemetry-batch')=>s.ingestFlow({exporter_ip:nas.exporter_ip,batch_id,records});
 const record=(bytes=100,extra={})=>({src:'100.64.31.2',dst:'198.18.31.2',bytes,started_at:new Date(Date.now()-90000).toISOString(),ended_at:new Date(Date.now()-60000).toISOString(),...extra});
 return{s,admin,plan,nas,sub,get,all,run,ref,write,account,flow,record};
}

test('telemetry migration upgrades schema18 through the current schema without changing native facts',async t=>{
 const temporary=realpathSync(tmpdir()),directory=mkdtempSync(join(temporary,'nexus-telemetry-')),dbPath=join(directory,'application.sqlite'),key=randomBytes(32).toString('hex');
 t.after(()=>{const checked=realpathSync(directory);assert.equal(dirname(checked),temporary);assert.ok(basename(checked).startsWith('nexus-telemetry-'));rmSync(checked,{recursive:true,force:true,maxRetries:3});});
 let s=createService({dbPath,encryptionKey:key,timezone:'UTC',adminEmail:'migration-fixture',adminPassword:'SyntheticMigration!123'});const original=s.db.prepare('SELECT id,email,password_hash FROM operators').get();
 s.db.exec('DROP TABLE reference_auth_reply_events; DROP TABLE reference_accounting_samples; DROP TABLE reference_hourly_usage; DROP TABLE reference_daily_snapshots; DROP TABLE reference_speed_buckets; PRAGMA user_version=18;');restoreNasSchema20(s.db);await s.close();
 s=createService({dbPath,encryptionKey:key,timezone:'UTC'});try{assert.equal(s.db.prepare('PRAGMA user_version').get().user_version,26);assert.deepEqual(s.db.prepare('SELECT id,email,password_hash FROM operators').get(),original);for(const name of['reference_accounting_samples','reference_hourly_usage','reference_daily_snapshots','reference_speed_buckets'])assert.ok(s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));}finally{await s.close();}
});

test('native accounting records accepted persisted counters once and excludes rejected/duplicate/out-of-order events',t=>{
 const f=fixture(t),start=Date.now()-120000;f.account({'Event-Timestamp':new Date(start).toISOString(),'Acct-Input-Octets':4294967290,'Acct-Output-Octets':1000});
 const interim={'Acct-Status-Type':'Interim-Update','Event-Timestamp':new Date(start+60000).toISOString(),'Acct-Session-Time':60,'Acct-Input-Octets':10,'Acct-Input-Gigawords':1,'Acct-Output-Octets':1600};f.account(interim);f.account(interim);
 f.account({...interim,'Event-Timestamp':new Date(start+30000).toISOString(),'Acct-Session-Time':30});f.account({...interim,'Event-Timestamp':new Date(start+70000).toISOString(),'Acct-Session-Time':20});
 assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,2);let data=f.ref(`/users/${f.sub.id}/live-graph`);assert.equal(data.series[0].upload_bps,null);assert.equal(data.series[1].input_bytes,4294967306);assert.equal(data.series[1].upload_bps,16/60*8);assert.equal(data.series[1].download_bps,80);
 f.account({...interim,'Acct-Status-Type':'Stop','Event-Timestamp':new Date(start+90000).toISOString(),'Acct-Session-Time':90});f.account({...interim,'Event-Timestamp':new Date(start+100000).toISOString(),'Acct-Session-Time':100});assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,3);
 f.account({'Acct-Status-Type':'Accounting-Off','Event-Timestamp':new Date(start+110000).toISOString()});assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,3);assert.equal(f.get('SELECT COUNT(*) n FROM reference_hourly_usage').n,0);
 assert.throws(()=>f.account({...interim,'NAS-IP-Address':'192.0.2.99'}),{status:403});assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,3);assert.equal(f.ref(`/users/${f.sub.id}`).capabilities.accounting_interval_graph,true);
});

test('an accounting telemetry failure rolls native session and policy-time writes back atomically',t=>{
 const f=fixture(t);f.s.db.exec("CREATE TRIGGER telemetry_fixture_fail BEFORE INSERT ON reference_accounting_samples BEGIN SELECT RAISE(ABORT,'Synthetic telemetry failure'); END;");assert.throws(()=>f.account({'Acct-Session-Time':60}),/Synthetic telemetry failure/);
 for(const table of['sessions','policy_accounting_time','policy_daily_time','reference_accounting_samples'])assert.equal(f.get(`SELECT COUNT(*) n FROM ${table}`).n,0);
 f.s.db.exec('DROP TRIGGER telemetry_fixture_fail');f.account({'Acct-Session-Time':60});assert.equal(f.get('SELECT COUNT(*) n FROM sessions').n,1);assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,1);
});

test('native flow classification/deduplication records exact hourly bytes with the accepted policy day',t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,15,12,30)});const f=fixture(t,{timezone:'Pacific/Kiritimati'});f.account();f.s.createBypass(f.admin,{name:'Synthetic cache bypass',cidr:'198.18.32.0/24'});
 const records=[f.record(100),f.record(200,{dst:'198.18.32.2'}),f.record(-1),f.record(700,{src:'100.64.99.2'})];const first=f.flow(records);assert.equal(first.accepted,2);assert.equal(first.rejected,1);assert.equal(first.unmapped,1);assert.equal(f.flow(records).duplicate,true);
 const hourly=f.ref(`/users/${f.sub.id}/quota/hourly`);assert.equal(hourly.items.length,1);const row=hourly.items[0];assert.equal(row.hour_utc,'2026-12-15T12:00:00.000Z');assert.equal(row.chargeable_bytes,100);assert.equal(row.bypass_bytes,200);assert.deepEqual(row.dimensions,[{plan_id:f.plan.id,policy_day:'2026-12-16',chargeable_bytes:100,bypass_bytes:200}]);assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,1);assert.deepEqual(f.all('SELECT day,chargeable_bytes,bypass_bytes FROM daily_usage'),[{day:'2026-12-16',chargeable_bytes:100,bypass_bytes:200}]);
});

test('a later hourly failure rolls the complete native flow batch, daily/monthly usage and prior bucket writes back',t=>{
 // Two records in the same hour now produce one write. Force failure in a
 // later bucket, after the prior hour has been written in this transaction.
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2030,1,3,12,1,30)});
 const f=fixture(t);f.account();
 const collector=f.get('SELECT accepted_batches FROM collector_stats').accepted_batches;
 const earlier=f.record(47,{started_at:new Date(Date.now()-110000).toISOString(),ended_at:new Date(Date.now()-100000).toISOString()});
 const records=[earlier,f.record(100),f.record(200)];
 f.s.db.exec("CREATE TRIGGER telemetry_fixture_fail BEFORE INSERT ON reference_hourly_usage WHEN NEW.chargeable_bytes=300 AND EXISTS (SELECT 1 FROM reference_hourly_usage WHERE chargeable_bytes=47) BEGIN SELECT RAISE(ABORT,'Synthetic hourly failure'); END;");
 assert.throws(()=>f.flow(records),/Synthetic hourly failure/);
 for(const table of ['flow_batches','daily_usage','policy_monthly_usage','reference_hourly_usage'])
  assert.equal(f.get(`SELECT COUNT(*) n FROM ${table}`).n,0);
 assert.equal(f.get('SELECT accepted_batches FROM collector_stats').accepted_batches,collector);
 assert.equal(f.get('SELECT COUNT(*) n FROM reference_accounting_samples').n,1);
 f.s.db.exec('DROP TRIGGER telemetry_fixture_fail');
 assert.equal(f.flow(records).duplicate,false);
 assert.deepEqual(f.ref(`/users/${f.sub.id}/quota/hourly`).items.map(x=>x.chargeable_bytes).sort((a,b)=>a-b),[47,300]);
 // A failure updating an existing bucket must preserve both original hours.
 f.s.db.exec("CREATE TRIGGER telemetry_fixture_fail BEFORE UPDATE ON reference_hourly_usage WHEN NEW.chargeable_bytes=600 BEGIN SELECT RAISE(ABORT,'Synthetic hourly failure'); END;");
 assert.throws(()=>f.flow(records,'native-second-batch'),/Synthetic hourly failure/);
 assert.deepEqual(f.ref(`/users/${f.sub.id}/quota/hourly`).items.map(x=>x.chargeable_bytes).sort((a,b)=>a-b),[47,300]);
 assert.equal(f.get('SELECT SUM(chargeable_bytes) n FROM daily_usage').n,347);
 assert.equal(f.get('SELECT COUNT(*) n FROM flow_batches').n,1);
});

test('integrated telemetry routes enforce live readonly grants, stored identity and reseller ownership',t=>{
 const f=fixture(t),partner=f.s.createReseller(f.admin,{name:'Telemetry scoped reseller',email:'telemetry-partner@example.test',password:'SyntheticTelemetryPartner!123'});f.run('UPDATE subscribers SET reseller_id=? WHERE id=?',partner.id,f.sub.id);f.account();f.flow([f.record()]);
 const owner=f.s.login(partner.email,'SyntheticTelemetryPartner!123').actor,group=f.write('POST','/permissions/groups',{name:'Telemetry readonly views',permissions:['view_users','view_user_graph','view_dashboard_active']}),profile=f.write('POST','/readonly-users',{name:'Telemetry readonly viewer',username:'telemetry-readonly',disabled:false,reseller_ids:[partner.id],permission_group_ids:[group.id]});const activated=f.write('POST',`/readonly-users/${profile.id}/activate`,{revision:profile.revision,password:'SyntheticTelemetryReadonly!123',reseller_id:partner.id}),reader=f.s.login(activated.username,'SyntheticTelemetryReadonly!123').actor;
 assert.equal(f.ref(`/users/${f.sub.id}/live-graph`,reader).series.length,1);assert.equal(f.ref(`/users/${f.sub.id}/quota/hourly`,reader).items.length,1);assert.equal(f.ref('/reports/active-users',reader).capture_available,false);
 const payload=JSON.parse(f.get('SELECT payload_json FROM reference_resources WHERE id=?',group.id).payload_json);payload.permissions=['view_users'];f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify(payload),group.id);assert.throws(()=>f.ref(`/users/${f.sub.id}/live-graph`,reader),{status:403});assert.equal(f.ref(`/users/${f.sub.id}/quota/hourly`,reader).items.length,1);assert.throws(()=>f.ref('/reports/active-users',reader),{status:403});
 const foreign=f.s.createSubscriber(f.admin,{name:'Foreign telemetry fixture',username:'foreign-telemetry-fixture',password:'SyntheticForeignTelemetry!123',plan_id:f.plan.id});assert.throws(()=>f.ref(`/users/${foreign.id}/quota/hourly`,{...owner,role:'admin'}),{status:404});assert.throws(()=>f.write('POST',`/users/${f.sub.id}/quota/hourly`,{},reader),{status:403});
});

test('existing minute maintenance honors disabled/due preferences and captures real native facts once even while a backup job is pending',async t=>{
 t.mock.timers.enable({apis:['Date','setInterval'],now:Date.UTC(2026,11,15,12,0)});const f=fixture(t),invoice=f.s.listInvoices(f.admin).find(row=>row.subscriber_id===f.sub.id);f.s.recordPayment(f.admin,invoice.id,{amount_cents:invoice.amount_cents,reference:'SYNTHETIC-TELEMETRY-PAYMENT'});
 f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:Buffer.from(f.sub.username).toString('hex'),reply_code:'Access-Accept'});
 f.account({'Event-Timestamp':new Date().toISOString()});f.s.startReferenceMaintenance();t.mock.timers.tick(60000);assert.equal(f.get('SELECT COUNT(*) n FROM reference_daily_snapshots').n,0);
 f.account({'Acct-Status-Type':'Interim-Update','Acct-Session-Time':60,'Event-Timestamp':new Date().toISOString()});const prefs=f.ref('/settings/preferences/online-users-log');f.write('PATCH','/settings/preferences/online-users-log',{revision:prefs.revision,values:{enabled:true,snapshot_time:'00:00',retention_days:0}});t.mock.timers.tick(60000);assert.equal(f.get('SELECT COUNT(*) n FROM reference_daily_snapshots').n,1);const report=f.ref('/reports/online-users-per-service');assert.equal(report.items.length,1);assert.equal(report.items[0].active_users,1);assert.equal(report.items[0].online_users,1);assert.equal(report.items[0].captured_at,new Date().toISOString());assert.equal(report.recording.effective_retention_days,366);
 t.mock.timers.tick(60000);assert.equal(f.get('SELECT COUNT(*) n FROM reference_daily_snapshots').n,1);f.s.stopReferenceMaintenance();await Promise.resolve();
});
