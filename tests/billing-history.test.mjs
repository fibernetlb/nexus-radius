import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {BILLING_HISTORY_SCHEMA,createBillingHistory,normalizeBillingHistoryDetails} from '../src/billing-history.mjs';

const admin={id:'admin',role:'admin'},owner={id:'actor',role:'reseller',reseller_id:'r1'};
function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE resellers(id TEXT PRIMARY KEY);
    CREATE TABLE subscribers(id TEXT PRIMARY KEY,reseller_id TEXT REFERENCES resellers(id));
    CREATE TABLE plans(id TEXT PRIMARY KEY);
    INSERT INTO resellers VALUES ('r1'),('r2');
    INSERT INTO subscribers VALUES ('u1','r1'),('u2','r2');
    INSERT INTO plans VALUES ('p1'),('p2');`);
  const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
  const get=(sql,...args)=>db.prepare(sql).get(...args);
  const all=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row}));
  const {handle}=createBillingHistory({db,get,all,fail,check:actor=>{if(!actor)fail(401,'Sign in');}});
  const request=(query={},actor=admin)=>handle({method:'GET',path:'/transactions',query:{history:'transactions',...query},actor}).data;
  const install=()=>db.exec(BILLING_HISTORY_SCHEMA);
  const insert=(id,extra={})=>{
    const row={source:'legacy',source_id:id,history:'transactions',occurred_at:'2025-01-31T22:15:36.010Z',currency:'USD',
      category:'Renewal',status:'Paid',reseller_id:'r1',source_reseller_id:'11',source_subscriber_id:'99',subscriber_id:'u1',
      username:'old_login',reseller_name:'Old name',product:'Monthly',source_service_id:'1',service_id:'p1',amount:'10.00',...extra};
    db.prepare('INSERT INTO billing_history ('+Object.keys(row).join(',')+') VALUES ('+Object.keys(row).map(()=>'?').join(',')+')').run(...Object.values(row));
  };
  return {db,get,install,handle,request,insert};
}

test('only history GET requests are routed and missing archive storage remains untouched',t=>{
  const f=fixture(t);
  for(const [method,path,query] of [['GET','/transactions',{}],['GET','/report',{history:'invoices'}],['POST','/transactions',{history:'invoices'}]])
    assert.equal(f.handle({method,path,query,actor:admin}),undefined);
  const empty=f.request({history:'receipts'});
  assert.equal(empty.available,false);
  assert.deepEqual(empty.items,[]);assert.equal(empty.total,0);assert.deepEqual(empty.totals_by_currency,[]);
  assert.equal(f.get("SELECT 1 FROM sqlite_master WHERE name='billing_history'"),undefined);
  f.install();f.install();
  assert.equal(f.request().available,true);
  assert.equal(f.request().total,0);
});

test('signed totals use exact source precision across all pages and remain separate by currency and record type',t=>{
  const f=fixture(t);f.install();
  f.insert('1',{amount:'-900719925474099312.000000000005',paid:'0.5000',debt:'-1'});
  f.insert('2',{amount:'+900719925474099313.000000000006',paid:'0.005'});
  f.insert('3',{amount:null,paid:null,debt:'2.10'});
  f.insert('4',{amount:'01000.560',currency:'LBP'});
  f.insert('5',{amount:null,currency:'UNKNOWN',occurred_at:null});
  f.insert('1',{history:'receipts',amount:'0.50',invoice_ref:'000123',transaction_ref:'1'});
  f.insert('1',{history:'invoices',amount:'1.00'});
  const data=f.request({page_size:'2'});
  assert.equal(data.total,5);assert.equal(data.page,1);assert.equal(data.page_size,2);
  assert.deepEqual(data.items.map(r=>r.source_id),['4','3']);
  assert.equal(data.items[0].amount,'01000.560');
  const next=f.request({page:'2',page_size:'2'});
  assert.deepEqual(next.items.map(r=>r.source_id),['2','1']);
  assert.deepEqual(next.totals_by_currency,data.totals_by_currency);
  assert.deepEqual(data.totals_by_currency,[
    {currency:'LBP',count:1,amount_count:1,amount:'1000.560',paid_count:0,paid:null,debt_count:0,debt:null},
    {currency:'UNKNOWN',count:1,amount_count:0,amount:null,paid_count:0,paid:null,debt_count:0,debt:null},
    {currency:'USD',count:3,amount_count:2,amount:'1.000000000001',paid_count:2,paid:'0.5050',debt_count:2,debt:'1.10'}
  ]);
  assert.equal(f.request({history:'invoices'}).total,1);
  assert.equal(f.request({history:'receipts'}).items[0].invoice_ref,'000123');
  assert.equal(f.request({history:'receipts'}).items[0].transaction_ref,'1');
});

test('resellers require matching archived and current ownership, with unresolved imports visible only to administrators',t=>{
  const f=fixture(t);f.install();
  f.insert('own');f.insert('other',{reseller_id:'r2',subscriber_id:'u2'});
  f.insert('unmatched-reseller',{reseller_id:null});
  f.insert('unmatched-user',{subscriber_id:null});
  f.insert('unmatched-service',{service_id:null});
  f.insert('moved',{subscriber_id:'u2'});
  f.insert('reseller-only',{source_subscriber_id:null,subscriber_id:null,username:null,service_id:null,source_service_id:null});
  assert.equal(f.request().total,7);
  assert.deepEqual(f.request({},owner).items.map(r=>r.source_id),['reseller-only','own']);
  assert.equal(f.request({subscriber_id:'u2'},owner).total,0);
  assert.equal(f.request({reseller_id:'r1',subscriber_id:'u1',service_id:'p1'},owner).total,1);
  assert.throws(()=>f.request({reseller_id:'r2'},owner),{status:404});
  for(const permissions of [[],['view_users'],['view_transactions']])
    assert.throws(()=>f.request({},{...owner,read_only:true,permissions}),{status:403});
  assert.equal(f.request({},{...owner,read_only:true,permissions:['view_users','view_transactions']}).total,2);
  f.db.exec("UPDATE subscribers SET reseller_id='r2' WHERE id='u1'");
  assert.deepEqual(f.request({},owner).items.map(r=>r.source_id),['reseller-only']);
  assert.equal(f.request({subscriber_id:'u1'},{...owner,reseller_id:'r2'}).total,0);
});

test('search is literal, dates are inclusive UTC days, source fields remain a safe projection',t=>{
  const f=fixture(t);f.install();
  const raw={payment_method:'Cash',old_service:'5GB',discount:'0.005',is_paid:true,secret:'omitted',password:'omitted',
    email:'omitted',note:'omitted',raw_response:{access:'omitted'},price:1.5,operator_name:'omitted\nline'};
  const safe={payment_method:'Cash',old_service:'5GB',discount:'0.005',is_paid:true};
  assert.deepEqual(normalizeBillingHistoryDetails(raw),safe);
  f.insert('1',{occurred_at:'2025-02-01T00:00:00.000Z',invoice_ref:'A_5%',details_json:JSON.stringify(raw)});
  f.insert('2',{occurred_at:'2025-02-01T23:59:59.999Z',invoice_ref:'A-5%',status:'pending'});
  f.insert('3',{occurred_at:'2025-02-02T00:00:00.000Z'});
  f.insert('4',{occurred_at:null});
  const query={from:'2025-02-01',to:'2025-02-01',category:'RENEWAL'};
  assert.equal(f.request(query).total,2);
  assert.equal(f.request({...query,status:'paid'}).total,1);
  const row=f.request({...query,search:'a_5%'}).items[0];
  assert.equal(row.source_id,'1');assert.deepEqual(row.details,{...safe,source_reseller_id:'11',source_subscriber_id:'99',source_service_id:'1'});
  assert.deepEqual(f.request({...query,search:'a_5%'},owner).items[0].details,safe);
  assert.equal(row.details_json,undefined);assert.equal(row.source,undefined);
  assert.equal(f.request({search:'Old Name'}).total,4);
  assert.equal(f.request({search:'%'}).total,2);
  assert.equal(f.request({search:'omitted'}).total,0);
});

test('supported source details survive import with account IDs and annotations reserved for administrators',t=>{
  const f=fixture(t);f.install();
  const fields='invoice_date issuedate duedate paid_on type paid price tax remaining collector_id item_id trans_id created_by exchange_rate description transdate comment paidon method oldbalance newbalance expiry_date servicename done_by reference_number basic_amount payee_id payer_id payee payer original_currency translog_id created_at'.split(' ');
  const original=Object.fromEntries(fields.map(key=>[key,'000012.5000']));
  original.comment='First line\nSecond line';
  assert.deepEqual(normalizeBillingHistoryDetails(original),original);
  f.insert('source',{details_json:JSON.stringify(original)});
  const details=f.request().items[0].details,limited=f.request({},owner).items[0].details;
  for(const key of fields)assert.equal(details[key],original[key]);
  for(const key of ['comment','description','created_by','collector_id','done_by','payee_id','payer_id','source_subscriber_id'])assert.equal(limited[key],undefined);
  assert.equal(limited.basic_amount,'000012.5000');
});

test('cached totals are refreshed on append and exclude rolled-back inserts',t=>{
  const f=fixture(t);f.install();f.insert('one',{amount:'1.00'});
  const sum=()=>f.request().totals_by_currency[0].amount;
  assert.equal(sum(),'1.00');
  f.db.exec('BEGIN');
  f.insert('aborted',{amount:'1000.00'});
  assert.equal(sum(),'1001.00');
  f.db.exec('ROLLBACK');
  f.insert('two',{amount:'-0.99'});
  assert.equal(sum(),'0.01');
  f.request().totals_by_currency[0].amount='changed in response';
  assert.equal(sum(),'0.01');
});

test('history rejects invalid filters, duplicate identities, edits and malformed dates or decimal values',t=>{
  const f=fixture(t);f.install();f.insert('one');
  for(const bad of [{history:'all'},{page:'0'},{page_size:'501'},{page_size:'-1'},{page:'1.1'}, {page:2}, {unknown:'x'},
    {from:'2024-02-30'},{from:'2025-04-01',to:'2025-03-31'},{search:'x'.repeat(161)},{service_id:'not an id'}]){
    assert.throws(()=>f.request(bad),{status:400});
    assert.equal(f.db.isTransaction,false);
  }
  for(const amount of ['', ' ', '1.2.3', '-.1', '2x', '3+', '1e2', 'NaN', '1-2', '00.'])
    assert.throws(()=>f.insert('invalid',{amount}),/CHECK/);
  assert.throws(()=>f.insert('invalid',{occurred_at:'not-a-date'}),/CHECK/);
  assert.throws(()=>f.insert('one'),/UNIQUE/);
  assert.throws(()=>f.db.exec('DELETE FROM billing_history'),/retained/);
  assert.throws(()=>f.db.exec("UPDATE billing_history SET amount='0'"),/immutable/);
  assert.equal(f.request().total,1);
});

test('more than ten thousand historical records stay pageable without mutating native tables',t=>{
  const f=fixture(t);f.install();
  f.db.exec(`WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM ids WHERE n<10002)
    INSERT INTO billing_history(source,history,source_id,currency,amount)
    SELECT 'legacy','invoices',CAST(n AS TEXT),'USD','0.01' FROM ids`);
  const before=f.get('SELECT total_changes() n').n;
  f.db.exec('PRAGMA query_only=ON');
  const data=f.request({history:'invoices',page:'21',page_size:'500'});
  assert.equal(data.total,10002);assert.equal(data.items.length,2);
  assert.equal(data.totals_by_currency[0].amount,'100.02');
  assert.equal(f.get('SELECT total_changes() n').n,before);
});

test('subscriber archive is admin-only, returns only the visible snapshot, and supports nullable text across pages',t=>{
  const f=fixture(t),query={history:'archives'};
  assert.deepEqual(f.request(query),{items:[],total:0,page:1,page_size:30});
  assert.throws(()=>f.request(query,owner),{status:403});
  f.install();
  const original={source_id:'0004',username:'arch_12%',shortname:'Synthetic Archive',mobile:'000001',reseller:'Test Partner',
    service:'Example',address:'Example building',service_expiry:'2030-02-01',date_created:'2028-01-01',deleted_date:'2030-02-02',price:'18.000010'};
  const insert=f.db.prepare(`INSERT INTO imported_archives(source,source_id,username,shortname,mobile,reseller,service,address,
    service_expiry,date_created,deleted_date,price,details_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run('a',...Object.values(original),'{"other":"hidden field"}');
  insert.run('b',...Object.values({...original,username:'arch-12%'}),'{}');
  f.db.exec("INSERT INTO imported_archives(source,source_id) VALUES ('a','unknown')");
  assert.throws(()=>f.request(query,owner),{status:403});
  assert.throws(()=>f.request(query,{...admin,read_only:true,permissions:['view_users','view_transactions']}),{status:403});
  assert.deepEqual(f.request({...query,page_size:'1'}),{items:[original],total:3,page:1,page_size:1});
  assert.equal(f.request({...query,page_size:'1',page:'2'}).items[0].username,'arch-12%');
  const missing=f.request({...query,page_size:'1',page:'3'}).items[0];
  assert.equal(missing.source_id,'unknown');
  assert.ok(Object.entries(missing).every(([k,v])=>k==='source_id'||v===null));
  assert.deepEqual(f.request({...query,search:'ARCH_12%'}).items,[original]);
  assert.equal(f.request({...query,search:'000001'}).total,2);
  assert.equal(f.request({...query,search:'example building'}).total,2);
  assert.equal(f.request({...query,search:'hidden field'}).total,0);
  assert.equal(f.request().total,0);
  assert.deepEqual(f.request({...query,page:'100'}).items,[]);
  assert.equal(f.get('SELECT COUNT(*) n FROM subscribers').n,2);
});

test('subscriber archive rejects invalid filters, duplicate snapshots and changes',t=>{
  const f=fixture(t);f.install();
  for(const bad of [{search:'x'.repeat(161)},{search:'bad\nline'},{search:1},{reseller_id:'r1'},{page:'0'},{page_size:'501'}])
    assert.throws(()=>f.request({history:'archives',...bad}),{status:400});
  const sql="INSERT INTO imported_archives(source,source_id) VALUES ('legacy','record')";
  f.db.exec(sql);
  assert.throws(()=>f.db.exec(sql),/UNIQUE/);
  assert.equal(f.get('SELECT details_json FROM imported_archives').details_json,'{}');
  assert.throws(()=>f.db.exec("UPDATE imported_archives SET price='0'"),/immutable/);
  assert.throws(()=>f.db.exec('DELETE FROM imported_archives'),/retained/);
});

test('archive rows have no effect on native payments, expiry, renewal, income, wallet balances or NAS actions',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2030-07-07T12:00:00Z')});
  const password=randomUUID();
  const service=createService({dbPath:':memory:',encryptionKey:'ab'.repeat(32),timezone:'UTC',adminEmail:'demo',adminPassword:password});
  t.after(()=>service.close());
  const actor=service.login('demo',password).actor,db=service.db;
  const plan=service.createPlan(actor,{name:'Test',price_cents:900,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,
    down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  const reseller=service.createReseller(actor,{name:'Sales',email:'reseller@example.test',password});
  const user=service.createSubscriber(actor,{name:'User',username:'user001',password,plan_id:plan.id,reseller_id:reseller.id});
  const [invoice]=service.listInvoices(actor);
  service.recordPayment(actor,invoice.id,{amount_cents:900,reference:randomUUID()});
  function state(){
    return {
      metrics:service.overview(actor).metrics,invoices:service.listInvoices(actor),
      validity:db.prepare('SELECT id,valid_until FROM subscribers').all(),
      records:['payments','reference_wallet_entries','reference_refunds','retail_invoices','retail_payments',
        'reference_money_transfers','reseller_commissions','auto_recharge','coa_actions']
        .map(name=>db.prepare('SELECT * FROM '+name).all())
    };
  }
  const before=state();
  db.exec(BILLING_HISTORY_SCHEMA);
  db.exec("INSERT INTO imported_archives(source,source_id,username,service_expiry) VALUES ('legacy','archived','user001','2002-01-01')");
  for(const kind of ['invoices','transactions','receipts']){
    db.prepare(`INSERT INTO billing_history(source,history,source_id,occurred_at,reseller_id,subscriber_id,service_id,
      invoice_ref,status,currency,amount,paid,debt) VALUES ('legacy',?,?,?,?,?,?,?,?, 'USD','123.456','1.00','122.456')`)
      .run(kind,invoice.id,new Date().toISOString(),reseller.id,user.id,plan.id,invoice.number,kind==='invoices'?'pending':'paid');
  }
  assert.deepEqual(state(),before);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  for(const history of ['archives','invoices','transactions','receipts']){
    const page=service.referenceRequest({method:'GET',actor,path:'/transactions',query:{history}}).data;
    assert.equal(page.total,1);
  }
  service.createNas(actor,{name:'Test edge',ip:'192.0.2.20',exporter_ip:'192.0.2.20',secret:randomUUID()});
  const attrs={'User-Name':'user001','NAS-IP-Address':'192.0.2.20','Acct-Session-Id':'test','Acct-Status-Type':'Start'};
  db.prepare('UPDATE subscribers SET secret=? WHERE id=?').run('unprovisioned:'+randomUUID(),user.id);
  assert.equal(service.listSubscribers(actor)[0].provisioning_required,true);
  assert.throws(()=>service.authorize(attrs),error=>error.status===403);
  assert.throws(()=>service.accounting(attrs),error=>error.status===404);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n,0);
  service.updateSubscriber(actor,user.id,{password:randomUUID()});
  assert.equal(service.listSubscribers(actor)[0].provisioning_required,undefined);
  assert.ok(service.authorize(attrs)['control:Cleartext-Password']);
});
