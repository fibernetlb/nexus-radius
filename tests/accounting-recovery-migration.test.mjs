import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../src/db.mjs';

function seedV24(db) {
  // Recreate the previous schema before inserting any session or queued work.
  db.exec(`
    DROP TABLE accounting_admissions;
    DROP TABLE accounting_recovery;
    DROP TABLE reference_speed_buckets;
    PRAGMA user_version=24;
    CREATE TABLE source_identity(kind TEXT NOT NULL,source_id TEXT NOT NULL,native_id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,details_json TEXT NOT NULL CHECK(json_valid(details_json)),PRIMARY KEY(kind,source_id)) STRICT;
    INSERT INTO plans(id,name,price_cents,currency,cycle_days,daily_quota_bytes,down_kbps,up_kbps,fup_down_kbps,fup_up_kbps,created_at)
      VALUES('plan','Synthetic',1200,'USD',30,1000000,30000,10000,4000,2000,'2034-06-01T00:00:00Z');
    INSERT INTO nas(id,name,ip,coa_port,secret,exporter_ip,created_at)
      VALUES('edge','Example','192.0.2.1',3799,'unused','192.0.2.1','2034-06-01T00:00:00Z');
    INSERT INTO subscribers(id,name,username,secret,plan_id,created_at) VALUES
      ('imported','Imported','imported-user','unprovisioned:fixture','plan','2034-06-01T00:00:00Z'),
      ('native','Local','native-user','unused','plan','2034-06-01T00:00:00Z');
    INSERT INTO source_identity VALUES('subscriber','1','imported','192.0.2.10','{"username":"imported-user"}');
    INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes)
      VALUES('imported','2034-06-02',50123,985);
    INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes)
      VALUES('imported','2034-06',175428);
  `);
  const session=db.prepare(`INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,ended_at,
    last_seen,last_event,session_time,input_bytes,output_bytes,applied_policy)
    VALUES(?,'edge',?,?,?,'2034-06-02T10:00:00Z',?,'2034-06-02T10:10:00Z','2034-06-02T10:10:00Z',600,4294967395,8589934611,'30000/10000')`);
  const queued=db.prepare(`INSERT INTO coa_actions(id,session_id,policy,attempts,next_attempt,last_error,created_at)
    VALUES(?,?,?,2,'2034-06-02T10:10:15Z','previous attempt','2034-06-02T10:10:01Z')`);
  for(const [n,[id,owner,policy]] of [
    ['imported-rate','imported','4000/2000'],['imported-stop','imported','disconnect'],['closed','imported',null],
    ['native-rate','native','4000/2000'],['native-stop','native','disconnect']
  ].entries()){
    session.run(id,'session-'+n,owner,'100.64.0.'+(n+1),policy?null:'2034-06-02T10:10:00Z');
    if(policy)queued.run('action-'+id,id,policy);
  }
}

test('schema 24 to 26 preserves session evidence and disarms only imported open-session CoAs across restarts',t=>{
  const dir=mkdtempSync(join(tmpdir(),'radius-recovery-migration-')),file=join(dir,'fixture.sqlite');
  let db;
  t.after(()=>{db?.close();rmSync(dir,{recursive:true,force:true});});
  db=openDatabase(file);
  seedV24(db);
  const rows=sql=>db.prepare(sql).all().map(row=>({...row}));
  const facts=()=>Object.fromEntries(['sessions','daily_usage','policy_monthly_usage','source_identity','plans']
    .map(table=>[table,rows('SELECT * FROM '+table+' ORDER BY rowid')]));
  const version=()=>db.prepare('PRAGMA user_version').get().user_version;
  const actions=()=>rows('SELECT * FROM coa_actions ORDER BY id');
  assert.equal(version(),24);
  assert.equal(actions().length,4);
  const before=facts(),nativeOnly=actions().filter(row=>row.session_id.startsWith('native-'));
  assert.equal(nativeOnly.length,2);
  for(const stage of ['after upgrade','after restart']){
    db.close();db=null;
    db=openDatabase(file);
    assert.equal(version(),26);
    assert.deepEqual(facts(),before,stage);
    assert.deepEqual(actions(),nativeOnly,stage);
    assert.deepEqual(rows('SELECT * FROM accounting_recovery ORDER BY session_id'),
      ['imported-rate','imported-stop'].map(session_id=>({session_id,manual_action_id:null,requested_by:null,requested_at:null})),stage);
    assert.deepEqual(rows('SELECT * FROM accounting_admissions'),[],stage);
    assert.deepEqual(rows('PRAGMA foreign_key_check'),[],stage);
  }
});
