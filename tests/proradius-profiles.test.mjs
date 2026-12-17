import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {openDatabase,transaction} from '../src/db.mjs';
import {createService} from '../src/service.mjs';
import {importProfiles,sourceTime} from '../src/proradius-profiles.mjs';

const now='2030-01-01T00:00:00.000Z';
function dump(){
  return {
    khreseller:[{id:'21',user_id:'101',username:'Branch',name:'Branch name',parentreseller_id:'1',
      phone:'555-0101',monthlyaccount:'1',creationdate:'2022-08-04 15:00:00'}],
    khclient:[{username:'sample.client',user_id:'205',shortname:'Sample User',reseller_id:'21',service_id:'73',
      service_expiry:'2033-06-05 12:00:00.000000',date_created:'2024-01-01 08:15:05',
      line_type:'Fiber',discount:'3.25',override_price:'1',price:'17.20',mobile:'555-0102',duedate:'3'}],
    servicequota:[{id:'73',servicename:'Source service'}]
  };
}
function insertPlan(db,id='p',name='Local label',sourceId=73){
  db.prepare("INSERT INTO plans(id,name,source_id,price_cents,currency,cycle_days,daily_quota_bytes,down_kbps,up_kbps,fup_down_kbps,fup_up_kbps,created_at) VALUES(?,?,?,1500,'USD',30,5000000,10000,1000,1000,100,?)").run(id,name,sourceId,now);
}
function fixture(t){
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  insertPlan(db);
  return db;
}
const commit=(db,tables,sections)=>transaction(db,()=>importProfiles(db,tables,{apply:true,now,sections}));
const rows=(db,table)=>db.prepare('SELECT * FROM '+table).all();

test('Preview is read-only, maps stable IDs and leaves logins unprovisioned after commit',t=>{
  const service=createService({dbPath:':memory:',encryptionKey:randomBytes(32).toString('hex'),adminEmail:'test-admin',adminPassword:randomUUID()});
  t.after(()=>service.close());
  const {db}=service;
  insertPlan(db);
  db.prepare("INSERT INTO nas(id,name,ip,coa_port,secret,exporter_ip,created_at) VALUES('edge','Test','192.0.2.34',3799,?,'192.0.2.34',?)").run(randomUUID(),now);
  const data=dump();
  const before=db.prepare('SELECT total_changes() n').get();
  const preview=importProfiles(db,data,{now});
  assert.deepEqual(db.prepare('SELECT total_changes() n').get(),before);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='source_identity'").get(),undefined);
  assert.equal(preview.summary.resellers.add,1);
  assert.equal(preview.summary.subscribers.add,1);
  assert.equal(preview.plans.get('73'),'p');
  assert.equal(preview.plans.get('Source service'),'p');
  assert.doesNotMatch(JSON.stringify(preview.summary),/Sample|Branch|555-/);
  const applied=commit(db,data);
  assert.deepEqual(applied,preview);
  const [operator]=rows(db,'operators').filter(o=>o.role==='reseller');
  assert.equal(operator.status,'suspended');
  assert.equal(operator.email,'branch');
  assert.match(operator.password_hash,/^unprovisioned:/);
  const [sub]=rows(db,'subscribers');
  assert.equal(sub.id,applied.subscribers.get('sample.client'));
  assert.equal(sub.reseller_id,applied.resellers.get('21'));
  assert.equal(sub.valid_until,'2033-06-05T09:00:00.000Z');
  assert.equal(sub.created_at,'2024-01-01T06:15:05.000Z');
  assert.throws(()=>service.authorize({'NAS-IP-Address':'192.0.2.34','User-Name':sub.username}),/setup is required/);
  const settings=JSON.parse(rows(db,'reference_subscriber_profiles')[0].settings_json);
  assert.equal(settings.mobile,'555-0102');
  assert.equal(settings.line_type,'fiber');
  assert.equal(settings.own_price_cents,1720);
  assert.equal(settings.discount_percent,3.25);
  assert.equal(settings.invoice_due_days,3);
  const source=rows(db,'source_identity').find(x=>x.kind==='subscriber');
  assert.equal(source.source_id,'205');
  assert.deepEqual(JSON.parse(source.details_json),{username:sub.username});
  for(const table of ['invoices','payments','reseller_services','reference_wallet_accounts','reference_wallet_entries','sessions','coa_actions'])
    assert.equal(rows(db,table).length,0,table);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('Existing verified identities are not overwritten and link even when profile sections are off',t=>{
  const db=fixture(t),data=dump(),created=commit(db,data);
  db.exec("UPDATE subscribers SET name='Local edit',status='suspended';UPDATE resellers SET name='Local branch';UPDATE source_identity SET source='old-migration'");
  const snapshot=()=>['resellers','operators','subscribers','reference_subscriber_profiles','reference_reseller_profiles','source_identity'].map(k=>rows(db,k));
  const before=snapshot();
  data.khclient[0].shortname='Changed source';
  for(const sections of [undefined,{resellers:false,subscribers:false}]){
    const again=commit(db,data,sections);
    assert.equal(again.summary.resellers.existing,1);
    assert.equal(again.summary.subscribers.existing,1);
    assert.deepEqual(again.resellers,created.resellers);
    assert.deepEqual(again.subscribers,created.subscribers);
    assert.deepEqual(snapshot(),before);
  }
  data.khclient[0].user_id='206';
  assert.equal(commit(db,data).subscribers.size,0);
  data.khclient[0].user_id='205';
  data.khclient[0].username='new-name';
  assert.equal(commit(db,data).summary.subscribers.conflicts,1);
  assert.deepEqual(snapshot(),before);
});

test('Unverified local namesakes are skipped without assigning billing history or making duplicate accounts',t=>{
  const db=fixture(t),data=dump();
  commit(db,data);
  db.exec("DELETE FROM source_identity WHERE kind='subscriber'");
  let result=commit(db,data);
  assert.equal(result.summary.subscribers.conflicts,1);
  assert.equal(result.subscribers.size,0);
  db.exec('DELETE FROM source_identity');
  result=commit(db,data);
  assert.equal(result.summary.resellers.conflicts,1);
  assert.equal(result.resellers.size,0);
  assert.equal(rows(db,'resellers').length,1);
  assert.equal(rows(db,'subscribers').length,1);
  assert.equal(rows(db,'source_identity').length,0);
});

test('Independent sections require the correct reseller and support a parent later in the input',t=>{
  const db=fixture(t),data=dump();
  data.khreseller[0].parentreseller_id='22';
  data.khreseller.push({id:'22',user_id:'102',username:'Main',parentreseller_id:'1'});
  const onlyUsers={resellers:false,subscribers:true};
  assert.equal(commit(db,data,onlyUsers).summary.subscribers.conflicts,1);
  const result=commit(db,data,{resellers:true,subscribers:false});
  assert.equal(result.summary.resellers.add,2);
  assert.equal(result.summary.subscribers.ignored,1);
  assert.equal(result.subscribers.size,0);
  assert.equal(rows(db,'reference_reseller_profiles').find(r=>r.reseller_id===result.resellers.get('21')).parent_reseller_id,result.resellers.get('22'));
  data.khclient[0].system_blocked='1';
  const users=commit(db,data,onlyUsers);
  assert.equal(users.summary.subscribers.add,1);
  assert.equal(rows(db,'subscribers')[0].status,'suspended');
});

test('Exact-name fallback works for local plans and conflicting plan matches are rejected',t=>{
  const db=fixture(t),data=dump();
  insertPlan(db,'other','Source service',null);
  const conflict=importProfiles(db,data);
  assert.equal(conflict.summary.subscribers.conflicts,1);
  assert.equal(conflict.plans.size,0);
  data.servicequota[0].id=data.khclient[0].service_id='95';
  assert.equal(importProfiles(db,data).plans.get('95'),'other');
  insertPlan(db,'other-two','Source service',null);
  assert.equal(importProfiles(db,data).plans.size,0);
});

test('Numeric names cannot stand in for missing service IDs and duplicate service names are ambiguous',t=>{
  const db=fixture(t),data=dump();
  data.servicequota[0].servicename='17';
  data.khclient[0].service_id='17';
  assert.equal(importProfiles(db,data).summary.subscribers.conflicts,1);
  data.servicequota.push({id:'17',servicename:'17'});
  let stage=importProfiles(db,data);
  assert.equal(stage.plans.get('73'),'p');
  assert.equal(stage.plans.has('17'),false);
  insertPlan(db,'other','17',null);
  stage=importProfiles(db,data);
  assert.equal(stage.subscribers.size,0);
  assert.equal(stage.plans.has('17'),false);
});

test('Legacy reseller aliases repeat safely and cannot link a different username or source operator',t=>{
  const db=fixture(t),data=dump();
  data.khreseller[0].username='Branch West';
  const original=commit(db,data);
  assert.equal(rows(db,'operators')[0].email,'legacy-21');
  assert.deepEqual(commit(db,data).resellers,original.resellers);
  data.khreseller[0].username='Branch East';
  assert.equal(commit(db,data).resellers.size,0);
  data.khreseller[0].username='Branch West';
  data.khreseller[0].user_id='999';
  assert.equal(commit(db,data).resellers.size,0);
  assert.equal(rows(db,'operators').length,1);
});

test('A 3,000-subscriber preview and commit produce identical maps and repeat without duplicates',t=>{
  const db=fixture(t),data=dump();
  data.khclient=Array.from({length:3000},(_,i)=>({...data.khclient[0],username:'client-'+i,user_id:String(1000+i)}));
  const preview=importProfiles(db,data);
  const result=commit(db,data);
  assert.deepEqual(result.subscribers,preview.subscribers);
  assert.equal(result.summary.subscribers.add,3000);
  const again=commit(db,data);
  assert.equal(again.summary.subscribers.existing,3000);
  assert.equal(again.summary.subscribers.add,0);
  assert.equal(db.prepare('SELECT count(*) n FROM subscribers').get().n,3000);
});

test('Cycles, duplicate source rows, invalid fields and diagnostic limits fail closed',t=>{
  const db=fixture(t),data=dump();
  data.khreseller[0].parentreseller_id='21';
  data.khclient.push(...Array.from({length:110},()=>({...data.khclient[0]})));
  const result=commit(db,data);
  assert.equal(result.summary.subscribers.conflicts,111);
  assert.equal(result.summary.resellers.conflicts,1);
  assert.equal(result.summary.issues.length,100);
  assert.doesNotMatch(JSON.stringify(result.summary),/555-|Sample User/);
  assert.equal(result.resellers.size,0);
  assert.equal(result.subscribers.size,0);
  const good=dump();
  for(const change of [{service_expiry:'2033-02-31 12:00:00'},{price:'1.004'},{discount:'-1'},{username:'bad name'},{blocked:'unknown'}]){
    assert.equal(importProfiles(db,{...good,khclient:[{...good.khclient[0],...change}]}).summary.subscribers.conflicts,1);
  }
});

test('Commit runs in the caller transaction and rolls back on a later failure',t=>{
  const db=fixture(t);
  assert.throws(()=>importProfiles(db,dump(),{apply:true}),/transaction/);
  assert.throws(()=>transaction(db,()=>{
    importProfiles(db,dump(),{apply:true,now});
    throw Error('later section failed');
  }),/later section failed/);
  for(const table of ['operators','resellers','subscribers'])assert.equal(rows(db,table).length,0);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='source_identity'").get(),undefined);
});

test('Source timestamps follow Beirut seasonal offsets, gaps and repeated hours',()=>{
  assert.equal(sourceTime('2026-01-01'),'2025-12-31T22:00:00.000Z');
  assert.equal(sourceTime('2026-07-01 12:00:00.123456'),'2026-07-01T09:00:00.123Z');
  assert.equal(sourceTime('2026-03-29 00:30:00'),'2026-03-28T22:30:00.000Z');
  assert.equal(sourceTime('2026-03-29 01:30:00'),'2026-03-28T22:30:00.000Z');
  assert.equal(sourceTime('2026-10-24 23:30:00'),'2026-10-24T20:30:00.000Z');
  assert.equal(sourceTime('2026-01-01T00:00:00Z'),'2026-01-01T00:00:00.000Z');
  assert.equal(sourceTime('2026-01-01T00:00:00+01:00'),'2025-12-31T23:00:00.000Z');
  for(const value of [null,'','2026-02-29','0000-00-00','2026-01-01 25:00:00'])assert.equal(sourceTime(value),null);
});
