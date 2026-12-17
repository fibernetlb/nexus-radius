import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {gzipSync} from 'node:zlib';
import {mkdtempSync,realpathSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {openDatabase} from '../src/db.mjs';
import {createProradiusImport} from '../src/proradius-import.mjs';

const all='resellers,subscribers,invoices,transactions,receipts';
function sample(amount='13.0000'){
  const col=k=>'\x60'+k+'\x60',lines=['-- MySQL dump'];
  function table(name,cols,row){
    const fields=cols.split(' ').map(k=>col(k)+' text').join(',');
    lines.push('CREATE TABLE '+col(name)+' ('+fields+') ENGINE=InnoDB;');
    lines.push('INSERT INTO '+col(name)+' VALUES '+row+';');
  }
  table('invoices','id invoice_date issuedate type paid price remaining username reseller_id trans_id currency',
    "(71,'2026-02-02','2026-02-02 10:30:00','service',0,13.00,13.00,'client-a',21,80,'USD')");
  table('khclient','user_id username shortname reseller_id service_id date_created service_expiry',
    "(102,'client-a','Partner A',21,73,'2021-06-05 13:30:00','2030-01-05 12:00:00')");
  table('khreseller','id username user_id name creationdate',"(21,'branch',101,'Sample','2020-01-01 12:00:00')");
  table('servicequota','id servicename',"(73,'Standard')");
  table('translog','id amount transdate type paid payer_id payee_id username servicename currency remaining',
    "(80,"+amount+",'2026-02-02 10:30:00','sale',0,21,1,'client-a','Standard','USD',13)");
  table('translog_payment','id amount translog_id paid_on',"(93,8.500,80,'2026-02-03 12:00:00')");
  return gzipSync(lines.concat('-- Dump completed on 2026-03-20').join('\n'));
}
function setup(t){
  const root=realpathSync(tmpdir()),dir=mkdtempSync(join(root,'proradius-dry-'));
  const dbPath=join(dir,'fixture.sqlite'),db=openDatabase(dbPath);
  t.after(()=>{db.close();if(dirname(dir)===root&&basename(dir).startsWith('proradius-dry-'))rmSync(dir,{recursive:true,force:true});});
  const actor={id:'test',role:'admin'},session=randomBytes(32).toString('hex');
  db.prepare("INSERT INTO operators(id,role,email,name,password_hash,created_at) VALUES(?,'admin','ops@example.test','Sample','unprovisioned',?)").run(actor.id,new Date().toISOString());
  db.prepare('INSERT INTO login_sessions VALUES(?,?,?)').run(session,actor.id,new Date(Date.now()+600000).toISOString());
  db.prepare("INSERT INTO plans(id,name,source_id,price_cents,currency,cycle_days,daily_quota_bytes,down_kbps,up_kbps,fup_down_kbps,fup_up_kbps,created_at) VALUES('plan','Standard',73,1500,'USD',30,5000000,10000,1000,1000,100,?)").run(new Date().toISOString());
  const endpoint=createProradiusImport({dbPath});
  const call=({token,body=sample(),sections=all,login=session,user=actor,commit=!!token}={})=>{
    const req=Readable.from([body]);
    req.method='POST';req.headers={'content-type':'application/gzip','content-length':String(body.length),'x-import-sections':sections,'x-import-preview':token};
    return endpoint(req,user,login,commit);
  };
  return {db,dir,call};
}
test('preview is read only, import links all three archives and repeat uploads are skipped',async t=>{
  const {db,dir,call}=setup(t);
  const {token,summary}=await call();
  for(const key of all.split(','))assert.equal(summary[key].add,1,key);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,0);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='billing_history'").get(),undefined);
  const result=await call({token});
  assert.equal(result.applied,true);
  assert.deepEqual(result.summary,summary);
  assert.equal(db.prepare("SELECT count(*) n FROM billing_history WHERE subscriber_id IS NOT NULL AND reseller_id IS NOT NULL AND service_id='plan' AND invoice_ref='71' AND transaction_ref='80'").get().n,3);
  assert.equal(db.prepare("SELECT amount FROM billing_history WHERE history='transactions'").get().amount,'13.0000');
  assert.equal(db.prepare("SELECT count(*) n FROM invoices").get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM reference_wallet_entries').get().n,0);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
  await assert.rejects(call({token}),{status:409});
  const repeat=await call();
  for(const key of all.split(','))assert.equal(repeat.summary[key].existing,1,key);
  assert.equal((await call({body:sample('19.500')})).summary.transactions.conflicts,1);
  assert.ok(readdirSync(dir).every(name=>name.startsWith('fixture.sqlite')));
});
test('apply requires the reviewed file, operator, selection, current session and unchanged mappings',async t=>{
  const {db,call}=setup(t);
  await assert.rejects(call({user:{id:'x',role:'reseller'}}),{status:403});
  await assert.rejects(call({user:{id:'test',role:'admin',read_only:true}}),{status:403});
  await assert.rejects(call({commit:true}),{status:409});
  const {token}=await call();
  await assert.rejects(call({token,body:sample('17')}),{status:409});
  await assert.rejects(call({token,login:'different'}),{status:409});
  await assert.rejects(call({token,sections:'subscribers'}),{status:409});
  db.exec('DELETE FROM plans');
  await assert.rejects(call({token}),{status:409});
  assert.equal(db.prepare('SELECT count(*) n FROM resellers').get().n,0);
  const second=await call({sections:'resellers'});
  db.exec('DELETE FROM login_sessions');
  await assert.rejects(call({token:second.token,sections:'resellers'}),{status:403});
});
test('independent selections never post money or create unrelated profiles',async t=>{
  const {db,call}=setup(t);
  for(const sections of ['invoices','transactions','receipts','resellers','subscribers']){
    const {token,summary}=await call({sections});
    assert.equal(summary[sections].add,1,sections);
    await call({token,sections});
    if(sections!=='subscribers')assert.equal(db.prepare('SELECT count(*) n FROM subscribers').get().n,0);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM billing_history WHERE reseller_id IS NULL').get().n,3);
  assert.equal(db.prepare('SELECT count(*) n FROM payments').get().n,0);
});
test('a failed audit rolls back every section and bad gzip is refused',async t=>{
  const {db,call}=setup(t);
  const {token}=await call();
  db.exec("CREATE TRIGGER fixture_abort BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'fixture'); END");
  await assert.rejects(call({token}),{status:503});
  assert.equal(db.prepare('SELECT count(*) n FROM resellers').get().n,0);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='billing_history'").get(),undefined);
  await assert.rejects(call({body:sample().subarray(0,-5)}),{status:400});
});
