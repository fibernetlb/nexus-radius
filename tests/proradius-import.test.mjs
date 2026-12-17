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
function sample(amount='13.0000',openings=null){
  const col=k=>'\x60'+k+'\x60',lines=['-- MySQL dump'];
  function table(name,cols,row){
    const fields=cols.split(' ').map(k=>col(k)+' text').join(',');
    lines.push('CREATE TABLE '+col(name)+' ('+fields+') ENGINE=InnoDB;');
    lines.push('INSERT INTO '+col(name)+' VALUES '+row+';');
  }
  table('invoices','id invoice_date issuedate type paid price remaining username reseller_id trans_id currency',
    "(71,'2026-02-02','2026-02-02 10:30:00','service',0,13.00,13.00,'client-a',21,80,'USD')");
  const client=openings?',900,'+openings.subscriber:'';
  const reseller=openings?',1000,'+openings.reseller:'';
  const reserved=openings?.reserved?",(1,'reserved',100,'Reserved','2019-01-01 12:00:00',0,700)":"";
  table('khclient','user_id username shortname reseller_id service_id date_created service_expiry'+(openings?' balance wallet':''),
    "(102,'client-a','Partner A',21,73,'2021-06-05 13:30:00','2030-01-05 12:00:00'"+client+")"+(openings?.extraClients??''));
  table('khreseller','id username user_id name creationdate'+(openings?' credit money':''),
    "(21,'branch',101,'Sample','2020-01-01 12:00:00'"+reseller+")"+reserved);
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
  const call=({token,body=sample(),sections=all,login=session,user=actor,commit=!!token,confirm}={})=>{
    const req=Readable.from([body]);
    req.method='POST';req.headers={'content-type':'application/gzip','content-length':String(body.length),'x-import-sections':sections,'x-import-preview':token};
    if(confirm!==undefined)req.headers['x-import-confirm-wallets']=confirm;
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

const walletSections='wallets,subscriberWallets';
const walletFile=(reseller='12.347',subscriber='5.25',reserved=false)=>sample('13.0000',{reseller,subscriber,reserved});
const ledger=db=>db.prepare(`SELECT a.owner_kind,a.currency,e.amount_cents,e.balance_after_cents,e.type
  FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id
  ORDER BY a.owner_kind,e.rowid`).all().map(row=>({...row}));
const walletGuards=db=>db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='reference_wallet_entries' ORDER BY name").all();
async function addProfiles(call,body){
  const sections='resellers,subscribers';
  const {token}=await call({body,sections});
  await call({body,sections,token});
}

test('wallets are opt-in and can be added independently to verified imported accounts',async t=>{
  const {call,db}=setup(t),body=walletFile();
  const initial=await call({body});
  await call({body,token:initial.token});
  assert.deepEqual(ledger(db),[]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_wallet_accounts').get().n,0);
  for(const [sections,kind,amount] of [['wallets','reseller',1235],['subscriberWallets','subscriber',525]]){
    const {summary,token}=await call({body,sections});
    assert.equal(summary[sections].add,1);
    assert.deepEqual(summary.walletTotals,{credit_cents:amount,debt_cents:0});
    assert.deepEqual(summary.walletRows.map(r=>[r.kind,r.amount_cents,r.status]),[[kind,amount,'add']]);
    const result=await call({body,sections,token,confirm:'yes'});
    assert.deepEqual(result.summary,summary);
    assert.equal(ledger(db).length,kind==='reseller'?1:2);
  }
  assert.deepEqual(ledger(db),[
    {owner_kind:'reseller',currency:'USD',amount_cents:1235,balance_after_cents:1235,type:'opening_balance'},
    {owner_kind:'subscriber',currency:'USD',amount_cents:525,balance_after_cents:525,type:'opening_balance'}
  ]);
  const repeat=await call({body,sections:walletSections});
  for(const key of walletSections.split(','))assert.equal(repeat.summary[key].existing,1);
  assert.deepEqual(repeat.summary.walletTotals,{credit_cents:0,debt_cents:0});
  await assert.rejects(call({body,sections:walletSections,token:repeat.token,confirm:'yes'}),{status:409});
  const changed=await call({body:walletFile('100.00','25.00'),sections:walletSections});
  for(const key of walletSections.split(','))assert.equal(changed.summary[key].conflicts,1);
  assert.equal(ledger(db).length,2);
});

test('confirmed signed openings import with profiles and history, excluding the reserved owner and leaving credit rules intact',async t=>{
  const {call,db}=setup(t),body=walletFile('-19.996','5.25',true),sections=all+','+walletSections;
  const before=walletGuards(db);
  const {summary,token}=await call({body,sections});
  assert.equal(summary.wallets.ignored,1);
  assert.equal(summary.wallets.add,1);
  assert.equal(summary.subscriberWallets.add,1);
  assert.deepEqual(summary.walletTotals,{credit_cents:525,debt_cents:2000});
  assert.equal(summary.walletRows.find(r=>r.kind==='reseller'&&r.status==='add').amount_cents,-2000);
  assert.equal(summary.walletRows.find(r=>r.status==='ignored').amount_cents,null);
  assert.deepEqual(ledger(db),[]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM resellers').get().n,0);
  const result=await call({body,sections,token,confirm:'yes'});
  assert.deepEqual(result.summary,summary);
  assert.deepEqual(ledger(db).map(row=>[row.owner_kind,row.amount_cents,row.balance_after_cents]),
    [['reseller',-2000,-2000],['subscriber',525,525]]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM billing_history').get().n,3);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM invoices').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM payments').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_money_transfers').get().n,0);
  assert.deepEqual(walletGuards(db),before);
  const wallet=db.prepare("SELECT id FROM reference_wallet_accounts WHERE owner_kind='reseller'").get();
  assert.throws(()=>db.prepare(`INSERT INTO reference_wallet_entries VALUES
    ('extra',?,-1,-2001,'opening_balance','another',NULL,NULL,'','test',?)`)
    .run(wallet.id,new Date().toISOString()),/credit limit exceeded/i);
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});

test('opening balances require a second explicit confirmation and a matching preview',async t=>{
  const {call,db}=setup(t),body=walletFile(),sections='resellers,subscribers,'+walletSections;
  for(const confirm of [undefined,'no','true']){
    const {token}=await call({body,sections});
    await assert.rejects(call({body,sections,token,confirm}),error=>[400,403,409].includes(error.status));
  }
  const {token}=await call({body,sections});
  await assert.rejects(call({body:walletFile('12.35','10.00'),sections,token,confirm:'yes'}),{status:409});
  await assert.rejects(call({body,sections:'wallets',token,confirm:'yes'}),{status:409});
  assert.deepEqual(ledger(db),[]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM resellers').get().n,0);
});

test('unlinked, zero, invalid, out-of-range and negative subscriber balances do not post money',async t=>{
  const {db,call}=setup(t),sections=walletSections;
  const unlinked=await call({body:walletFile(),sections});
  for(const key of sections.split(','))assert.equal(unlinked.summary[key].conflicts,1);
  const body=walletFile('0.00','-1.00'),mixed='resellers,subscribers,'+sections;
  const {summary,token}=await call({body,sections:mixed});
  assert.equal(summary.wallets.ignored,1);
  assert.equal(summary.subscriberWallets.conflicts,1);
  assert.deepEqual(summary.walletTotals,{credit_cents:0,debt_cents:0});
  await call({body,sections:mixed,token});
  const invalid=await call({body:walletFile("'invalid'","10000000.01"),sections});
  for(const key of sections.split(','))assert.equal(invalid.summary[key].conflicts,1);
  const zeros=await call({body:walletFile('0.00','0'),sections});
  for(const key of sections.split(','))assert.equal(zeros.summary[key].ignored,1);
  assert.deepEqual(ledger(db),[]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_wallet_accounts').get().n,0);
});

test('a wallet movement after preview invalidates the whole batch and a fresh preview preserves that wallet',async t=>{
  const {db,call}=setup(t),body=walletFile(),sections=walletSections;
  await addProfiles(call,body);
  const {token}=await call({body,sections});
  const now=new Date().toISOString();
  db.prepare("INSERT INTO reference_wallet_accounts SELECT 'current','reseller',id,'USD',1,? FROM resellers").run(now);
  db.prepare("INSERT INTO reference_wallet_entries VALUES('local','current',10,10,'deposit','local',NULL,NULL,'','test',?)").run(now);
  await assert.rejects(call({body,sections,token,confirm:'yes'}),{status:409});
  assert.deepEqual(ledger(db).map(row=>row.amount_cents),[10]);
  const fresh=await call({body,sections});
  assert.equal(fresh.summary.wallets.conflicts,1);
  assert.equal(fresh.summary.subscriberWallets.add,1);
  await call({body,sections,token:fresh.token,confirm:'yes'});
  assert.deepEqual(ledger(db).map(row=>row.amount_cents),[10,525]);
  db.prepare("INSERT INTO reference_wallet_entries VALUES('out','current',-10,0,'withdraw','out',NULL,NULL,'','test',?)").run(now);
  const empty=await call({body,sections:'wallets'});
  assert.equal(empty.summary.wallets.conflicts,1);
});

test('changing currency after preview prevents posting USD openings',async t=>{
  const {db,call}=setup(t),body=walletFile(),sections=walletSections;
  await addProfiles(call,body);
  const {token}=await call({body,sections});
  db.exec("UPDATE billing_settings SET currency='EUR',revision=revision+1");
  await assert.rejects(call({body,sections,token,confirm:'yes'}),{status:409});
  assert.deepEqual(ledger(db),[]);
});

test('matching login names do not replace verified owner identity for money',async t=>{
  const {db,call}=setup(t),body=walletFile(),sections=walletSections;
  await addProfiles(call,body);
  const {token}=await call({body,sections});
  db.exec("DELETE FROM source_identity WHERE kind='subscriber'");
  await assert.rejects(call({body,sections,token,confirm:'yes'}),{status:409});
  const {summary}=await call({body,sections});
  assert.equal(summary.subscriberWallets.conflicts,1);
  assert.equal(summary.wallets.add,1);
  db.exec("DELETE FROM source_identity WHERE kind='reseller'");
  const unlinked=await call({body,sections});
  assert.equal(unlinked.summary.wallets.conflicts,1);
  assert.equal(unlinked.summary.subscriberWallets.conflicts,1);
  assert.deepEqual(ledger(db),[]);
});

test('older zero-balance evidence protects an empty account from a second opening',async t=>{
  const {db,call}=setup(t),body=walletFile(),sections=walletSections;
  await addProfiles(call,body);
  db.exec(`INSERT INTO reference_wallet_accounts SELECT 'historical','subscriber',id,'USD',0,created_at FROM subscribers;
    CREATE TABLE import_wallet_openings(owner_kind TEXT,source_id TEXT,owner_id TEXT,source_balance_cents INTEGER,account_id TEXT);
    INSERT INTO import_wallet_openings SELECT 'subscriber','102',id,0,'historical' FROM subscribers;`);
  const {summary,token}=await call({body,sections});
  assert.equal(summary.subscriberWallets.conflicts,1);
  assert.equal(summary.wallets.add,1);
  await call({body,sections,token,confirm:'yes'});
  assert.deepEqual(ledger(db).map(row=>row.owner_kind),['reseller']);
  assert.equal(db.prepare('SELECT source_balance_cents FROM import_wallet_openings').get().source_balance_cents,0);
});

test('wallet preview caps detail, prioritizes nonzero balances and posts the full reviewed total',async t=>{
  const {db,call}=setup(t),sections='resellers,subscribers,subscriberWallets';
  const extraClients=Array.from({length:204},(_,i)=>
    ",("+(200+i)+",'sample-"+i+"','Sample',21,73,'2023-06-05 13:30:00','2030-01-05 12:00:00',0,"+(i<101?'0':'0.01')+")").join('');
  const body=sample('13.0000',{reseller:'2',subscriber:'0',extraClients});
  const {summary,token}=await call({body,sections});
  assert.equal(summary.subscriberWallets.total,205);
  assert.equal(summary.subscriberWallets.add,103);
  assert.equal(summary.subscriberWallets.ignored,102);
  assert.equal(summary.walletRows.length,100);
  assert.ok(summary.walletRows.every(row=>row.status==='add'&&row.amount_cents===1));
  assert.deepEqual(summary.walletTotals,{credit_cents:103,debt_cents:0});
  await call({body,sections,token,confirm:'yes'});
  assert.deepEqual({...db.prepare('SELECT count(*) n, sum(amount_cents) cents FROM reference_wallet_entries').get()},{n:103,cents:103});
});

test('audit failure rolls signed wallet postings and all related profiles back together',async t=>{
  const {db,call}=setup(t),body=walletFile('-2.50'),sections=all+','+walletSections;
  const before=walletGuards(db),{token}=await call({body,sections});
  db.exec(`CREATE TRIGGER abort_final_audit BEFORE INSERT ON audit WHEN NEW.action='PROradius import completed'
    BEGIN SELECT RAISE(ABORT,'fixture'); END;`);
  await assert.rejects(call({body,sections,token,confirm:'yes'}),{status:503});
  assert.deepEqual(walletGuards(db),before);
  assert.deepEqual(ledger(db),[]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM resellers').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_wallet_accounts').get().n,0);
  db.exec('DROP TRIGGER abort_final_audit');
  const retry=await call({body,sections});
  await call({body,sections,token:retry.token,confirm:'yes'});
  assert.deepEqual(ledger(db).map(row=>row.amount_cents),[-250,525]);
});
