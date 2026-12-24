import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {createService} from '../src/service.mjs';
import {openDatabase} from '../src/db.mjs';
import {restoreNasSchema20} from './fixtures/migration-tools.mjs';

const key='d3'.repeat(32),password='SyntheticRetirementMigration!123';
function tables(db){return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row=>row.name);}
function records(db){return Object.fromEntries(tables(db).map(name=>[name,db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row=>({...row}))]));}
function definitions(db,excludeNas=false){return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'"+(excludeNas?" AND tbl_name<>'nas'":'')+' ORDER BY type,name').all().map(row=>({...row}));}
function foreignKeys(db){return Object.fromEntries(tables(db).map(name=>[name,db.prepare(`PRAGMA foreign_key_list("${name}")`).all().map(row=>({...row}))]));}
async function legacy(t){
 const parent=realpathSync(tmpdir()),directory=mkdtempSync(join(parent,'nas-retirement-migration-')),file=join(directory,'legacy.sqlite'),connections=[];
 t.after(()=>{for(const connection of connections)try{connection.close();}catch{}const checked=realpathSync(directory);assert.equal(dirname(checked),parent);assert.ok(basename(checked).startsWith('nas-retirement-migration-'));rmSync(checked,{recursive:true,force:true,maxRetries:3});});
 const s=createService({dbPath:file,encryptionKey:key,timezone:'UTC',adminEmail:'nas-migration-admin',adminPassword:password}),actor=s.login('nas-migration-admin',password).actor;
 const plan=s.createPlan(actor,{name:'Synthetic linked migration service',price_cents:1500,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const user=s.createSubscriber(actor,{name:'Synthetic migration subscriber',username:'nas-migration-user',password:'SyntheticPPP!123',plan_id:plan.id}),invoice=s.listInvoices(actor)[0];s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'SYNTHETIC-NAS-MIGRATION'});
 const first=s.createNas(actor,{name:'Original linked NAS',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:'SyntheticOriginalSecret!',coa_port:1700}),second=s.createNas(actor,{name:'Second linked NAS',ip:'127.0.0.3',exporter_ip:'127.0.0.3',secret:'SyntheticSecondSecret!'});
 const event=Date.now()-20000;
 for(const [index,nas]of[first,second].entries()){
  const attrs={'NAS-IP-Address':nas.ip,'User-Name':user.username,'Acct-Session-Id':'retained-session-'+index,'Framed-IP-Address':'100.64.240.'+(index+2)};
  s.accounting({...attrs,'Acct-Status-Type':'Start','Event-Timestamp':new Date(event).toISOString()});
  s.accounting({...attrs,'Acct-Status-Type':'Stop','Event-Timestamp':new Date(event+10000).toISOString(),'Acct-Session-Time':10,'Acct-Input-Octets':100+index,'Acct-Output-Octets':200+index});
  s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(user.username).toString('hex'),reply_code:index?'Access-Reject':'Access-Accept'});
 }
 s.referenceRequest({actor,method:'PATCH',path:'/nases/'+first.id,query:{},body:{revision:first.revision,metadata_revision:0,type:'linux',api_password:'SyntheticEncryptedAPI!'}});
 const nonNasSchema=definitions(s.db,true),links=foreignKeys(s.db);
 // A pre-v25 database must acquire recovery and usage detail tables on upgrade.
 // The fixture's two completed native sessions must not create recovery facts.
 for(const table of ['accounting_admissions','accounting_recovery','daily_usage_split','monthly_usage_split','hourly_usage_split',
   'lb_abuse_days','lb_abuse_cases','lb_abuse_baseline','lb_abuse_settings']){
  assert.equal(s.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,0);
  s.db.exec(`DROP TABLE ${table}`);
 }
 // Existing sessions predate the collector revision signal on older installs.
 s.db.exec('DROP TRIGGER wake_scheduled_renewals; DROP TABLE recharge_schedule');
 s.db.exec('DROP TRIGGER clear_subreseller_markup; DROP TABLE subreseller_service_markups; DROP TABLE subreseller_markups');
 s.db.exec('DROP TRIGGER flow_address_insert; DROP TRIGGER flow_address_move; DROP TRIGGER flow_address_time; DROP TABLE flow_address_revisions');
 s.db.exec('DROP TABLE refund_expiry_changes; DROP TABLE service_payment_periods');
 s.db.exec('DROP TABLE company_debt_details; DROP TABLE company_share_entries; DROP TABLE company_share_rules; DROP TABLE company_categories; DROP TABLE company_bandwidth_rates; DROP TABLE company_directory; DROP TABLE company_bill_wallets; DROP TABLE company_bill_edits; DROP TABLE company_receipts; DROP TABLE company_bills');restoreNasSchema20(s.db);s.db.exec('PRAGMA user_version=20');
 const before=records(s.db),schema=definitions(s.db);
 assert.equal(tables(s.db).length,73);assert.ok(before.sessions.length>=2);assert.ok(before.reference_auth_reply_events.length>=2);assert.ok(before.reference_accounting_samples.length>=4);
 await s.close();return{file,before,schema,nonNasSchema,links,first,second,user,actor,track:connection=>{connections.push(connection);return connection;}};
}

test('NAS rebuild through schema 26 preserves linked history and restores all non-NAS definitions',async t=>{
 const f=await legacy(t),d=f.track(openDatabase(f.file));
 assert.equal(d.prepare('PRAGMA user_version').get().user_version,26);assert.equal(d.prepare('PRAGMA foreign_keys').get().foreign_keys,1);assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[]);assert.equal(tables(d).length,99);
 assert.deepEqual(definitions(d,true),f.nonNasSchema);assert.deepEqual(foreignKeys(d),f.links);
 const after=records(d);assert.deepEqual(after.recharge_schedule,[]);
 assert.deepEqual(after.company_categories.map(r=>r.name).sort(),['Bandwidth','Company bills','Other expenses','Rent','Salaries']);
 assert.deepEqual(after.service_payment_periods,[]);assert.deepEqual(after.refund_expiry_changes,[]);
 for(const key of ['lb_abuse_days','lb_abuse_cases','lb_abuse_baseline','lb_abuse_settings'])assert.deepEqual(after[key],[]);
 assert.deepEqual(after.subreseller_markups,[]);assert.deepEqual(after.subreseller_service_markups,[]);
 assert.deepEqual(after.flow_address_revisions,[]);assert.deepEqual(after.company_share_entries,[]);assert.deepEqual(after.company_share_rules,[]);assert.deepEqual(after.company_directory,[]);assert.deepEqual(after.company_bandwidth_rates,[]);assert.deepEqual(after.company_bill_wallets,[]);assert.deepEqual(after.company_debt_details,[]);assert.deepEqual(after.company_bills,[]);assert.deepEqual(after.company_receipts,[]);assert.deepEqual(after.company_bill_edits,[]);
 assert.deepEqual(after.accounting_admissions,[]);assert.deepEqual(after.accounting_recovery,[]);
 assert.deepEqual(after.daily_usage_split,[]);assert.deepEqual(after.monthly_usage_split,[]);assert.deepEqual(after.hourly_usage_split,[]);
 for(const name of Object.keys(f.before)){
  if(name==='nas')assert.deepEqual(after.nas.map(({deleted_at,...old})=>{assert.equal(deleted_at,null);return old;}),f.before.nas);
  else assert.deepEqual(after[name],f.before[name],`${name} facts must remain byte-for-byte identical`);
 }
 assert.deepEqual(after.sessions.map(row=>[row.id,row.nas_id]),f.before.sessions.map(row=>[row.id,row.nas_id]));
 assert.deepEqual(after.reference_auth_reply_events.map(row=>[row.id,row.nas_id]),f.before.reference_auth_reply_events.map(row=>[row.id,row.nas_id]));
 const indexes=d.prepare('PRAGMA index_list(nas)').all().filter(row=>row.origin==='c');assert.deepEqual(indexes.map(row=>row.name).sort(),['nas_active_exporter_ip','nas_active_ip']);assert.ok(indexes.every(row=>row.unique===1&&row.partial===1));
 const snapshot=records(d),schema=definitions(d);
 const reopened=openDatabase(f.file);assert.deepEqual(records(reopened),snapshot);assert.deepEqual(definitions(reopened),schema);reopened.close();
});

test('partial uniqueness frees a deleted NAS address for a new identity while history remains linked to the original identity',async t=>{
 const f=await legacy(t),d=f.track(openDatabase(f.file));
 const old=f.before.nas[0],time=new Date().toISOString();d.prepare('UPDATE nas SET deleted_at=? WHERE id=?').run(time,old.id);
 d.prepare('INSERT INTO nas(id,name,ip,coa_port,secret,exporter_ip,created_at,rate_profile) VALUES(?,?,?,?,?,?,?,?)').run('new-registration-id','Replacement registration',old.ip,old.coa_port,old.secret,old.exporter_ip,time,old.rate_profile);
 assert.equal(d.prepare('SELECT COUNT(*) n FROM nas WHERE ip=?').get(old.ip).n,2);
 assert.throws(()=>d.prepare('INSERT INTO nas(id,name,ip,coa_port,secret,exporter_ip,created_at,rate_profile) VALUES(?,?,?,?,?,?,?,?)').run('conflicting-live-id','Cannot duplicate live IP',old.ip,3799,old.secret,'127.0.0.44',time,old.rate_profile),/UNIQUE/);
 assert.deepEqual(d.prepare('SELECT * FROM sessions ORDER BY rowid').all().map(row=>({...row})),f.before.sessions);assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[]);
});

for(const kind of['index','trigger','inline-check'])test(`unexpected native NAS ${kind} fails closed without changing any schema or records`,async t=>{
 const f=await legacy(t),d=new DatabaseSync(f.file);d.exec('PRAGMA foreign_keys=OFF');
 if(kind==='index')d.exec('CREATE INDEX operator_custom_nas_name ON nas(name)');
 else if(kind==='trigger')d.exec("CREATE TRIGGER operator_custom_nas_guard BEFORE UPDATE ON nas BEGIN SELECT RAISE(ABORT,'Custom operator guard'); END");
 else{
  d.exec(`BEGIN; CREATE TEMP TABLE old_nas_rows AS SELECT * FROM nas; DROP TABLE nas;
   CREATE TABLE nas(id TEXT PRIMARY KEY,name TEXT NOT NULL,ip TEXT NOT NULL UNIQUE,coa_port INTEGER NOT NULL CHECK(coa_port>0),secret TEXT NOT NULL,exporter_ip TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL, rate_profile TEXT NOT NULL DEFAULT 'filter-id');
   INSERT INTO nas SELECT * FROM old_nas_rows; DROP TABLE old_nas_rows; COMMIT;`);
 }
 const before=records(d),schema=definitions(d);d.close();
 assert.throws(()=>openDatabase(f.file),/unsupported custom definitions/);
 const after=new DatabaseSync(f.file);assert.equal(after.prepare('PRAGMA user_version').get().user_version,20);assert.deepEqual(records(after),before);assert.deepEqual(definitions(after),schema);after.exec('BEGIN IMMEDIATE; ROLLBACK');after.close();
});

test('late foreign-key verification failure rolls the table rebuild back and preserves all source facts',async t=>{
 const f=await legacy(t),d=new DatabaseSync(f.file);d.exec('PRAGMA foreign_keys=OFF');d.prepare('UPDATE sessions SET nas_id=? WHERE id=?').run('deliberately-missing-nas',f.before.sessions[0].id);
 const before=records(d),schema=definitions(d);d.close();assert.throws(()=>openDatabase(f.file),/foreign key check/);
 const after=new DatabaseSync(f.file);assert.equal(after.prepare('PRAGMA user_version').get().user_version,20);assert.deepEqual(records(after),before);assert.deepEqual(definitions(after),schema);assert.ok(after.prepare('PRAGMA foreign_key_check').all().length);after.exec('BEGIN IMMEDIATE; ROLLBACK');after.close();
});
