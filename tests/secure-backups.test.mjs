import {test} from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {openDatabase} from '../src/db.mjs';
import { randomBytes } from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,readFileSync,readdirSync,writeFileSync,statSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {recoverSnapshot,runSecureBackup,startSecureBackups} from '../src/secure-backups.mjs';

const day=86400000;
const supported=typeof DatabaseSync.prototype.serialize==='function'&&typeof DatabaseSync.prototype.deserialize==='function';
const needsSQLite={skip:!supported&&'Needs Node.js with native SQLite serialization'};
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'secure-snapshot-')));
  const dbPath=join(root,'test.sqlite'),directory=join(root,'secure-backups');
  const db=new DatabaseSync(dbPath);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=25; CREATE TABLE subscribers(id INTEGER PRIMARY KEY,name TEXT); CREATE TABLE operators(id); CREATE TABLE plans(id); CREATE TABLE resellers(id); INSERT INTO subscribers(name) VALUES('first client')");
  db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  db.prepare('INSERT INTO subscribers(name) VALUES(?)').run('committed WAL client');
  writeFileSync(join(root,'unrelated.txt'),'unrelated material');
  const key=randomBytes(32).toString('hex'),now=Date.now();
  const files=()=>readdirSync(directory).filter(n=>n.endsWith('.nxb')).sort().map(n=>join(directory,n));
  return {db,dbPath,directory,root,key,now,files,run:(time=now)=>runSecureBackup({dbPath,key,now:time})};
}
test('WAL snapshot contains committed state only and restores privately without touching the source',needsSQLite,t=>{
  const {db,key,dbPath,now,root,run,files,directory}=fixture(t);
  db.exec("BEGIN; INSERT INTO subscribers(name) VALUES('uncommitted client')");
  assert.deepEqual(run(),{retained:1,created:now});
  assert.equal(db.isTransaction,true);
  db.exec('ROLLBACK');
  const [file]=files(),bytes=readFileSync(file);
  assert.deepEqual(readdirSync(directory).map(n=>join(directory,n)),[file]);
  for(const s of ['SQLite format 3','committed WAL client',key,'unrelated material'])assert.equal(bytes.includes(s),false);
  if(process.platform!=='win32')assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(recoverSnapshot(file,key),now);
  assert.throws(()=>recoverSnapshot(file,key,dbPath),{code:'EEXIST'});
  const restored=join(root,'recovered.sqlite');
  assert.equal(recoverSnapshot(file,key,restored),now);
  assert.throws(()=>recoverSnapshot(file,key,restored),{code:'EEXIST'});
  const copy=new DatabaseSync(restored,{readOnly:true});
  try{
    assert.deepEqual(copy.prepare('SELECT name FROM subscribers ORDER BY id').all().map(row=>row.name),['first client','committed WAL client']);
    assert.equal(copy.prepare('PRAGMA user_version').get().user_version,25);
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{copy.close();}
});
test('recovery rejects different keys, modified contents and incomplete archives before producing output',needsSQLite,t=>{
  const {root,run,files,key}=fixture(t);
  run();
  const [file]=files(),bytes=readFileSync(file),out=join(root,'never-created.sqlite');
  assert.throws(()=>recoverSnapshot(file,randomBytes(32).toString('hex'),out),/authentication failed/);
  for(const offset of [10,32,75,bytes.length-1]){
    const copy=Buffer.from(bytes);
    copy[offset]^=1;
    writeFileSync(file,copy);
    assert.throws(()=>recoverSnapshot(file,key,out),/authentication failed|header/);
  }
  writeFileSync(file,bytes.subarray(0,bytes.length-7));
  assert.throws(()=>recoverSnapshot(file,key,out),/header/);
  assert.throws(()=>statSync(out),{code:'ENOENT'});
});
test('daily scheduling rechecks the latest archive and prunes only after a verified replacement',needsSQLite,t=>{
  const {db,directory,run,files,now,key}=fixture(t);
  run();
  assert.deepEqual(run(now+day-1),{retained:1,created:now});
  const special=join(directory,'keep-me');
  mkdirSync(special);
  for(let i=1;i<=7;i++)assert.equal(run(now+day*i).retained,Math.min(i+1,7));
  const retained=files();
  assert.equal(retained.length,7);
  assert.equal(recoverSnapshot(retained[0],key),now+day);
  assert.equal(recoverSnapshot(retained.at(-1),key),now+day*7);
  db.exec('DROP TABLE operators');
  assert.throws(()=>run(now+8*day),/schema/);
  assert.deepEqual(files(),retained);
  assert.equal(readdirSync(directory).length,8);
  assert.ok(statSync(special).isDirectory());
});
test('scheduler reports verified status from its background worker and no private data',needsSQLite,async t=>{
  const {dbPath,key}=fixture(t);
  const scheduler=startSecureBackups({dbPath,key,delay:5});
  t.after(()=>scheduler.stop());
  const deadline=Date.now()+15000;
  while(!scheduler.status().last_verified_at&&!scheduler.status().last_error&&Date.now()<deadline)await wait(30);
  const status=scheduler.status();
  assert.equal(status.last_error,null);
  assert.equal(status.retained,1);
  assert.equal(status.running,false);
  assert.equal(Date.parse(status.next_run_at)-Date.parse(status.last_verified_at)>=day-1000,true);
  assert.equal(JSON.stringify(status).includes(key),false);
  assert.equal(JSON.stringify(status).includes(dbPath),false);
  scheduler.stop();
  assert.equal(scheduler.status().next_run_at,null);
});
test('scheduler remains off in demo and for in-memory fixtures',()=>{
  for(const options of [{dbPath:'example',enabled:false},{dbPath:':memory:'}]){
    const scheduler=startSecureBackups(options);
    assert.equal(scheduler.status().enabled,false);
    assert.equal(scheduler.status().next_run_at,null);
    scheduler.stop();
  }
});

test('compact recovery preserves native accounts, billing, settings and quota while removing only copied transient data',needsSQLite,t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'native-snapshot-')));
  const dbPath=join(root,'test.sqlite'),output=join(root,'copy.sqlite');
  const db=openDatabase(dbPath),key=randomBytes(32).toString('hex');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.exec(`
    INSERT INTO operators(id,role,email,name,password_hash,created_at) VALUES('a','admin','admin@example.test','Admin','fixture',CURRENT_TIMESTAMP);
    INSERT INTO login_sessions VALUES('sample session','a',CURRENT_TIMESTAMP);
    INSERT INTO reference_totp(operator_id,enabled,secret,pending_secret,pending_expires_at,updated_at)
      VALUES('a',1,'retained MFA','unconfirmed MFA',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
    INSERT INTO plans(id,name,price_cents,currency,cycle_days,daily_quota_bytes,down_kbps,up_kbps,fup_down_kbps,fup_up_kbps,created_at)
      VALUES('p','Example',100,'USD',30,900,800,700,600,500,CURRENT_TIMESTAMP);
    INSERT INTO subscribers(id,name,username,secret,plan_id,created_at) VALUES('u','Customer','user','encrypted fixture','p',CURRENT_TIMESTAMP);
    INSERT INTO invoices(id,subscriber_id,plan_id,plan_name,amount_cents,currency,cycle_days,created_at)
      VALUES('inv','u','p','Example',100,'USD',30,CURRENT_TIMESTAMP);
    INSERT INTO nas(id,name,ip,coa_port,secret,exporter_ip,created_at) VALUES('n','NAS','192.0.2.1',3799,'test','192.0.2.1',CURRENT_TIMESTAMP);
    INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes) VALUES('u','2026-01-01',42);
    INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,started_at,last_seen,last_event) VALUES('s','n','acct','u',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
    INSERT INTO coa_actions(id,session_id,policy,next_attempt,created_at) VALUES('action','s','disconnect',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
    INSERT INTO accounting_recovery(session_id,manual_action_id) VALUES('s','action');
    INSERT INTO reference_accounting_samples(subscriber_id,session_id,observed_at,input_bytes,output_bytes,session_time,counter_reset)
      VALUES('u','s',CURRENT_TIMESTAMP,0,0,0,0);
    UPDATE collector_stats SET accepted_batches=10;
    INSERT INTO flow_batches VALUES('192.0.2.1',hex(zeroblob(524288)),CURRENT_TIMESTAMP);
    INSERT INTO audit(id,operator_id,action,detail,created_at) VALUES('event','a','Payment received','Synthetic',CURRENT_TIMESTAMP);
  `);
  runSecureBackup({dbPath,key});
  const directory=join(root,'secure-backups');
  recoverSnapshot(join(directory,readdirSync(directory)[0]),key,output);
  const restored=openDatabase(output);
  try{
    for(const query of ['SELECT 1 FROM login_sessions','SELECT 1 FROM sessions','SELECT 1 FROM coa_actions',
      'SELECT 1 FROM reference_accounting_samples','SELECT 1 FROM accounting_recovery','SELECT 1 FROM flow_batches']){
      assert.ok(db.prepare(query).get());
      assert.equal(restored.prepare(query).get(),undefined);
    }
    assert.equal(db.prepare('SELECT pending_secret FROM reference_totp').get().pending_secret,'unconfirmed MFA');
    assert.equal(restored.prepare('SELECT pending_secret FROM reference_totp').get().pending_secret,null);
    assert.equal(restored.prepare('SELECT secret FROM reference_totp').get().secret,'retained MFA');
    assert.equal(restored.prepare('SELECT accepted_batches FROM collector_stats').get().accepted_batches,0);
    for(const query of ['SELECT * FROM plans','SELECT * FROM subscribers','SELECT * FROM invoices','SELECT * FROM daily_usage',
      'SELECT * FROM operators','SELECT * FROM audit','SELECT * FROM nas','SELECT * FROM billing_settings']){
      assert.ok(db.prepare(query).get());
      assert.deepEqual(restored.prepare(query).all(),db.prepare(query).all());
    }
    assert.ok(statSync(output).size+524288<db.prepare('PRAGMA page_count').get().page_count*db.prepare('PRAGMA page_size').get().page_size);
    const bytes=readFileSync(output);
    assert.equal(bytes.includes('sample session'),false);
    assert.equal(bytes.includes('unconfirmed MFA'),false);
  }finally{restored.close();}
});
test('selective backup retains generated values, sequence high water, views and triggers without replaying them',needsSQLite,t=>{
  const {db,run,files,key,root}=fixture(t);
  db.exec(`
    CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT, value INTEGER, doubled AS (value*2) STORED);
    CREATE TABLE ledger(k TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE VIEW report AS SELECT doubled FROM records;
    CREATE UNIQUE INDEX idx_value ON records(value);
    CREATE TRIGGER on_record AFTER INSERT ON records BEGIN INSERT INTO ledger VALUES(NEW.id); END;
    INSERT INTO records(value) VALUES(3),(5);
    DELETE FROM records WHERE id=2;
    PRAGMA application_id=1234;
  `);
  run();
  const output=join(root,'verified.sqlite');
  recoverSnapshot(files()[0],key,output);
  const restored=new DatabaseSync(output);
  try{
    assert.equal(restored.prepare('PRAGMA application_id').get().application_id,1234);
    assert.equal(restored.prepare('SELECT doubled FROM report').get().doubled,6);
    assert.throws(()=>restored.exec('INSERT INTO records(value) VALUES(3)'),/UNIQUE/);
    assert.equal(restored.prepare('INSERT INTO records(value) VALUES(8)').run().lastInsertRowid,3);
    assert.equal(restored.prepare('SELECT count(*) n FROM ledger').get().n,3);
  }finally{restored.close();}
});
