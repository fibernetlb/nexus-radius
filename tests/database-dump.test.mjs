import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {gunzipSync} from 'node:zlib';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createService} from '../src/service.mjs';
import {generateTotpCode} from '../src/reference-auth.mjs';
import {databaseDump} from '../src/database-dump.mjs';

function integrity(db){
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
}
async function restoreSynthetic(source,destination){
  source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
  const compressed=await databaseDump(source);
  assert.equal(Buffer.isBuffer(compressed),true);
  assert.equal(compressed.readUInt16BE(),0x1f8b);
  const sql=gunzipSync(compressed).toString('utf8');
  assert.equal(sql.includes('\0'),false);
  // Only the test's own synthetic fixture is restored into an empty database.
  destination.exec(sql);
  integrity(destination);
  return sql;
}

test('SQL gzip preserves SQLite values, quoted identifiers, generated columns and explicit rowids',async t=>{
  const db=new DatabaseSync(':memory:'),other=new DatabaseSync(':memory:');
  t.after(()=>{db.close();other.close();});
  db.exec(`PRAGMA user_version=13; PRAGMA application_id=4097;
    CREATE TABLE "quoted""name"("key""column" TEXT, value, extra, computed TEXT AS (length(extra)) STORED);
    CREATE TABLE "order"(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
    INSERT INTO "order" VALUES('one','two');
    CREATE TABLE shadow(rowid,oid,_rowid_,value);
    INSERT INTO shadow VALUES('a','b','c','d');
    CREATE TEMP TABLE not_in_main(value);
    ATTACH DATABASE ':memory:' AS sibling;
    CREATE TABLE sibling.not_in_main(id);`);
  const insert=db.prepare('INSERT INTO "quoted""name"(rowid,"key""column",value,extra) VALUES(?,?,?,?)');
  const values=[null,0n,9223372036854775807n,-9223372036854775808n,7.0,-0,0.004321,1e250,Infinity,-Infinity,
    'Résumé، تجريبي',"'quoted'\r\n.next line\0tail",Buffer.alloc(0),randomBytes(500000)];
  for(const [i,value] of values.entries())insert.run(2*i+1,'name '+i,value,'row'+i);
  db.exec(`INSERT INTO "quoted""name"(value) VALUES(CAST(X'FF007FFE' AS TEXT));`);
  const sql=await restoreSynthetic(db,other);
  assert.ok(!sql.includes('not_in_main'));
  assert.equal(other.prepare('PRAGMA user_version').get().user_version,13);
  assert.equal(other.prepare('PRAGMA application_id').get().application_id,4097);
  const data=conn=>{
    const query=conn.prepare('SELECT rowid,"key""column",typeof(value) AS kind,CASE WHEN typeof(value) IN (\'text\',\'blob\') THEN hex(value) ELSE value END AS original,computed FROM "quoted""name" ORDER BY rowid');
    query.setReadBigInts(true);
    return query.all();
  };
  assert.deepEqual(data(other),data(db));
  assert.deepEqual(other.prepare('SELECT * FROM "order"').all(),db.prepare('SELECT * FROM "order"').all());
  assert.deepEqual(other.prepare('SELECT * FROM shadow').all(),db.prepare('SELECT * FROM shadow').all());
});

test('SQL gzip preserves AUTOINCREMENT high-water marks, views, triggers, indexes and deferred loading order',async t=>{
  const db=new DatabaseSync(':memory:'),copy=new DatabaseSync(':memory:');
  t.after(()=>{db.close();copy.close();});
  db.exec(`CREATE TABLE child(parent_id REFERENCES parent(id), value INTEGER);
    CREATE TABLE parent(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL);
    CREATE TABLE empty(id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE changes(id INTEGER);
    CREATE UNIQUE INDEX unique_names ON parent(name);
    CREATE VIEW related AS SELECT name AS label,value FROM parent JOIN child ON child.parent_id=parent.id;
    CREATE TRIGGER record AFTER INSERT ON child BEGIN INSERT INTO changes VALUES(new.parent_id); END;
    INSERT INTO parent(id,name) VALUES(1,'first'),(999,'discarded');
    DELETE FROM parent WHERE id=999;
    INSERT INTO empty(id) VALUES(1432);
    DELETE FROM empty;
    WITH RECURSIVE counter(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM counter WHERE n<600)
    INSERT INTO child SELECT 1,n FROM counter;`);
  await restoreSynthetic(db,copy);
  assert.equal(copy.prepare('SELECT count(*) AS n FROM changes').get().n,600);
  assert.equal(copy.prepare('SELECT count(*) AS n FROM related WHERE label=?').get('first').n,600);
  assert.equal(copy.prepare('INSERT INTO parent(name) VALUES(?)').run('second').lastInsertRowid,1000);
  assert.equal(copy.prepare('INSERT INTO empty DEFAULT VALUES').run().lastInsertRowid,1433);
  copy.prepare('INSERT INTO child VALUES(?,?)').run(1000,80);
  assert.equal(copy.prepare('SELECT id FROM changes ORDER BY rowid DESC LIMIT 1').get().id,1000);
  assert.throws(()=>copy.prepare('INSERT INTO parent(name) VALUES(?)').run('second'),/UNIQUE/);
  assert.throws(()=>copy.prepare('INSERT INTO child VALUES(?,?)').run(2000,10),/FOREIGN KEY/);
});

test('Native Nexus SQLite schema restores offline with synthetic billing, settings, reseller and MFA state',async t=>{
  const parent=realpathSync(tmpdir()),directory=mkdtempSync(join(parent,'nx-dump-test-'));
  t.after(()=>{
    if(dirname(realpathSync(directory))!==parent||!basename(directory).startsWith('nx-dump-test-'))throw Error('Unexpected test directory');
    rmSync(directory,{recursive:true,force:true,maxRetries:3});
  });
  const options={adminEmail:'operator@example.test',adminPassword:randomBytes(14).toString('hex'),encryptionKey:randomBytes(32).toString('hex'),timezone:'UTC'};
  const path=join(directory,'synthetic.sqlite'),restored=join(directory,'restored.sqlite');
  const service=createService({...options,dbPath:path});
  let recovery,invoiceId,subscriberId,settings;
  try{
    const {actor}=service.login(options.adminEmail,options.adminPassword);
    service.updateBillingSettings(actor,{currency:'USD',quota_bytes_per_mb:1048576,revision:service.getBillingSettings(actor).revision});
    settings=service.getBillingSettings(actor);
    service.createReseller(actor,{name:'Sample shop',email:'demo-store@example.test',password:randomBytes(16).toString('hex')});
    const plan=service.createPlan(actor,{name:'Fiber test',price_cents:1250,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
    const account=service.createSubscriber(actor,{name:"Sample O'Connor",username:'sample-1',password:randomBytes(10).toString('hex'),plan_id:plan.id});
    subscriberId=account.id;
    const invoice=service.listInvoices(actor)[0];
    invoiceId=invoice.id;
    service.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'sample-payment'});
    const factor=(suffix,body)=>service.referenceRequest({actor,method:'POST',path:'/settings/two-factor-auth/'+suffix,body}).data;
    const pending=factor('enroll',{current_password:options.adminPassword});
    recovery=factor('confirm',{code:generateTotpCode(pending.secret,Date.now())}).recovery_codes[0];
  }finally{await service.close();}
  const source=new DatabaseSync(path,{readOnly:true,allowExtension:false}),target=new DatabaseSync(restored);
  try{
    const sql=await restoreSynthetic(source,target);
    assert.ok(!sql.includes(options.adminPassword)&&!sql.includes(options.encryptionKey)&&!sql.includes(recovery));
    const objects=db=>db.prepare("SELECT type,name FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all();
    assert.deepEqual(objects(target),objects(source));
    assert.equal(target.prepare('PRAGMA user_version').get().user_version,source.prepare('PRAGMA user_version').get().user_version);
  }finally{source.close();target.close();}
  const reopened=createService({...options,dbPath:restored});
  try{
    assert.throws(()=>reopened.login(options.adminEmail,options.adminPassword),{code:'TOTP_REQUIRED'});
    const {actor}=reopened.login(options.adminEmail,options.adminPassword,{recovery_code:recovery});
    assert.deepEqual(reopened.getBillingSettings(actor),settings);
    assert.equal(reopened.listResellers(actor)[0].name,'Sample shop');
    assert.equal(reopened.listSubscribers(actor)[0].id,subscriberId);
    assert.equal(reopened.listInvoices(actor).find(i=>i.id===invoiceId).status,'paid');
    assert.equal(reopened.db.prepare('SELECT reference FROM payments').get().reference,'sample-payment');
    assert.ok(reopened.createInvoice(actor,{subscriber_id:subscriberId}).id);
  }finally{await reopened.close();}
});
