import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2031-02-10T12:00:00Z')});
  const password=randomUUID();
  const s=createService({dbPath:':memory:',encryptionKey:'3b'.repeat(32),timezone:'UTC',adminEmail:'transfer-tests',adminPassword:password});
  t.after(()=>s.close());
  const admin=s.login('transfer-tests',password).actor;
  function partner(name) {
    const row=s.createReseller(admin,{name,email:name+'@example.test',password});
    return {id:row.id,actor:s.login(row.email,password).actor};
  }
  const a=partner('first'),b=partner('second');
  const get=(path,query={},actor=admin)=>s.referenceRequest({actor,path,query,method:'GET',body:{}}).data;
  const post=(path,body,actor=admin,method='POST')=>s.referenceRequest({actor,path,query:{},method,body}).data;
  const policies='/settings/preferences/user-policies';
  const settings=(enabled=true,audit=false)=>post(policies,{revision:get(policies).revision,
    values:{fund_transfers_on_approval:enabled,audit_transfers:audit}},admin,'PATCH');
  const base='/money/transfers',path=row=>base+'/'+row.id;
  const transfer=(values={},actor=admin)=>post(base,{to_reseller_id:a.id,amount_cents:1310,confirm_amount_cents:1310,
    method:'cash',payment_status:'not_paid',comment:'Example',request_id:randomUUID(),...values},actor);
  const action=(row,verb,actor=admin)=>post(path(row)+'/'+verb,{revision:row.revision,request_id:randomUUID()},actor);
  const pay=(row,amount,values={},actor=admin)=>post(path(row)+'/payments',{revision:row.revision,request_id:randomUUID(),
    amount_cents:amount,confirm_amount_cents:amount,...values},actor);
  const history=(row,actor=admin)=>get(path(row)+'/payments',{},actor);
  const wallet=(partner=a,currency='USD')=>get('/money/wallet',{owner_kind:'reseller',owner_id:partner.id,currency});
  const entries=()=>s.db.prepare('SELECT * FROM reference_wallet_entries ORDER BY rowid').all();
  return {s,admin,a,b,get,post,settings,base,path,transfer,action,pay,history,wallet,entries};
}

test('an approved transfer funds once, installments record receipts without moving money again',t=>{
  const f=fixture(t),saved=f.settings();
  assert.equal(saved.application,'local_user_policies');
  assert.ok(saved.active_fields.includes('audit_transfers'));
  assert.ok(saved.active_fields.includes('pay_parent_commissions'));
  assert.equal(saved.values.pay_parent_commissions,false);
  assert.ok(saved.active_fields.includes('fund_transfers_on_approval'));
  assert.ok(saved.draft_fields.includes('automatic_static_ip'));
  const fees=f.get('/settings/preferences/fees');
  assert.deepEqual(fees.active_fields,['upgrade_fee_cents','downgrade_fee_cents']);
  assert.ok(fees.draft_fields.includes('rename_fee_cents'));
  const request_id=randomUUID(),row=f.transfer({request_id});
  assert.deepEqual(f.transfer({request_id}),row);
  assert.equal(row.funding_mode,'on_approval');assert.equal(row.status,'approved');assert.ok(row.posted_at);
  assert.equal(row.paid_cents,0);assert.equal(row.remaining_cents,1310);assert.ok(row.can_record_payment);
  assert.equal(f.wallet().balance_cents,1310);
  const walletBefore=f.entries(),original=f.s.db.prepare('SELECT * FROM reference_money_transfers WHERE id=?').get(row.id);
  const first={request_id:randomUUID(),reference:'PAY 1',comment:'First installment'};
  const partial=f.pay(row,210,first);
  assert.deepEqual(f.pay(row,210,first),partial);
  assert.throws(()=>f.pay(row,211,first),{status:409});
  assert.equal(partial.payment_status,'partial');assert.equal(partial.paid_cents,210);assert.equal(partial.remaining_cents,1100);
  assert.equal(f.get(f.base,{payment_status:'partial'}).total,1);
  const [reported]=f.get('/report',{type:'transfer',from:'2031-02-01',to:'2031-02-10'}).items;
  assert.equal(reported.payment_status,'partial');assert.equal(reported.to_reseller,'first');
  assert.equal(reported.paid_cents,210);assert.equal(reported.remaining_cents,1100);
  assert.equal(partial.to_reseller,'first');
  assert.throws(()=>f.action(row,'mark-paid'),{status:409});
  assert.equal(f.history(row).transfer.remaining_cents,1100);
  assert.throws(()=>f.pay(row,100),{status:409});
  assert.throws(()=>f.pay(partial,1101),{status:409});
  assert.throws(()=>f.pay(partial,10,{reference:'pay 1'}),{status:409});
  const final=f.pay(partial,1100,{reference:'PAY 2'});
  assert.equal(final.payment_status,'paid');assert.equal(final.paid_cents,1310);assert.equal(final.remaining_cents,0);
  assert.equal(final.can_record_payment,false);assert.equal(f.get(f.base,{payment_status:'partial'}).total,0);
  assert.equal(f.get('/money/pending').total,0);
  assert.throws(()=>f.pay(final,1),{status:409});
  assert.deepEqual(f.history(final).items.map(r=>r.amount_cents),[1100,210]);
  assert.deepEqual(f.entries(),walletBefore);
  assert.deepEqual(f.s.db.prepare('SELECT * FROM reference_money_transfers WHERE id=?').get(row.id),original);
  assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM payments').get().n,0);
  assert.throws(()=>f.s.db.exec('UPDATE reference_transfer_settlements SET amount_cents=1'),/immutable/);
  assert.throws(()=>f.s.db.exec('DELETE FROM reference_transfer_settlements'),/retained/);
});

test('reseller requests require approval regardless of audit setting, receipts remain party scoped',t=>{
  const f=fixture(t);f.settings();
  const row=f.transfer({},f.a.actor);
  assert.equal(row.status,'pending');assert.equal(row.posted_at,null);assert.equal(f.wallet().balance_cents,0);
  assert.throws(()=>f.pay(row,100),{status:409});
  assert.throws(()=>f.action(row,'approve',f.a.actor),{status:403});
  const approved=f.action(row,'approve');
  assert.equal(approved.status,'approved');assert.equal(approved.payment_status,'not_paid');
  assert.equal(f.wallet().balance_cents,1310);
  assert.throws(()=>f.pay(approved,100,{},f.a.actor),{status:403});
  assert.throws(()=>f.history(approved,f.b.actor),{status:404});
  assert.equal(f.get(f.base,{},f.b.actor).total,0);
  const partial=f.pay(approved,100);
  const own=f.history(partial,f.a.actor);
  assert.equal(own.transfer.can_record_payment,false);assert.equal(own.total,1);
  assert.throws(()=>f.action(partial,'reject'),{status:409});
  assert.equal(f.action(partial,'mark-paid').paid_cents,1310);
  assert.equal(f.wallet().balance_cents,1310);
});

test('only an explicit admin exception permits a direct recipient top-up to skip auditing',t=>{
  const f=fixture(t);f.settings(true,true);
  const path='/resellers/'+f.a.id;
  const update=skip=>f.post(path,{revision:f.get(path).revision,skip_transfer_approval:skip},f.admin,'PATCH');
  f.s.db.prepare("INSERT INTO reference_reseller_profiles(reseller_id,settings_json,created_at,updated_at) VALUES(?,?,?,?)")
    .run(f.a.id,JSON.stringify({skip_transfer_approval:true}),new Date().toISOString(),new Date().toISOString());
  assert.equal(f.get(path).skip_transfer_approval,false);
  assert.equal(f.transfer().status,'pending');
  assert.equal(update(true).skip_transfer_approval,true);
  assert.equal(f.transfer().status,'approved');
  assert.equal(f.transfer({},f.a.actor).status,'pending');
  assert.equal(f.transfer({from_reseller_id:f.b.id}).status,'pending');
  assert.equal(f.wallet().balance_cents,1310);
  assert.equal(update(false).skip_transfer_approval,false);
  assert.equal(f.transfer().status,'pending');
});

test('approval policy follows the original request even after settings change, legacy funding is preserved',t=>{
  const f=fixture(t),old=f.transfer();
  f.settings(true,true);
  const deferred=f.transfer();
  assert.equal(deferred.status,'pending');
  f.settings();
  const approved=f.action(old,'approve');
  assert.equal(approved.funding_mode,'prepaid');assert.equal(approved.posted_at,null);
  assert.throws(()=>f.pay(approved,100),{status:409});
  f.action(approved,'mark-paid');
  assert.equal(f.history(approved).history_available,false);assert.equal(f.history(approved).total,0);
  assert.equal(f.wallet().balance_cents,1310);
  f.settings(false);
  const posted=f.action(deferred,'approve');
  assert.equal(posted.funding_mode,'on_approval');assert.ok(posted.posted_at);
  assert.equal(f.wallet().balance_cents,2620);
  assert.equal(f.pay(posted,1310).payment_status,'paid');
  assert.equal(f.wallet().balance_cents,2620);
});

test('immediate paid transfers, audited approvals and withdrawals retain their distinct rules',t=>{
  const f=fixture(t);f.settings();
  const paid=f.transfer({payment_status:'paid',method:'whish'});
  assert.equal(paid.status,'approved');assert.ok(paid.posted_at);
  const [receipt]=f.history(paid).items;
  assert.equal(receipt.method,'whish');assert.equal(receipt.kind,'initial');assert.equal(receipt.amount_cents,1310);
  f.settings(true,true);
  const next=f.transfer({payment_status:'paid'});
  assert.equal(next.status,'pending');assert.equal(next.posted_at,null);
  assert.equal(f.wallet().balance_cents,1310);
  assert.ok(f.action(next,'approve').posted_at);
  assert.equal(f.wallet().balance_cents,2620);
  const rejected=f.action(f.transfer(),'reject');
  assert.throws(()=>f.pay(rejected,100),{status:409});
  const withdrawal=f.post('/money/withdrawals',{from_reseller_id:f.a.id,amount_cents:620,confirm_amount_cents:620,request_id:randomUUID()});
  assert.equal(withdrawal.funding_mode,'prepaid');assert.ok(withdrawal.posted_at);
  assert.throws(()=>f.pay(withdrawal,620),{status:409});
  assert.equal(f.wallet().balance_cents,2000);
});

test('amount validation, currency separation, open transfers and atomic receipt rollback',t=>{
  const f=fixture(t);f.settings();
  const row=f.transfer();
  for(const value of [0,-1,1.1,'10',null])assert.throws(()=>f.pay(row,value),{status:400});
  assert.throws(()=>f.pay(row,5,{confirm_amount_cents:6}),{status:400});
  f.s.updateBillingSettings(f.admin,{revision:0,currency:'EUR',quota_bytes_per_mb:1000000});
  assert.throws(()=>f.pay(row,5,{currency:'EUR'}),{status:400});
  f.s.db.exec("CREATE TRIGGER fail_receipt_audit BEFORE INSERT ON audit WHEN NEW.action='Transfer payment recorded' BEGIN SELECT RAISE(ABORT,'late failure'); END");
  const request_id=randomUUID();
  assert.throws(()=>f.pay(row,100,{request_id}),/late failure/);
  assert.equal(f.history(row).total,0);
  f.s.db.exec('DROP TRIGGER fail_receipt_audit');
  const partial=f.pay(row,100,{request_id});
  assert.equal(partial.currency,'USD');
  t.mock.timers.tick(40*86400000);
  assert.equal(f.get('/money/pending').total,1);
  assert.equal(f.get(f.base,{from:'2031-03-01',to:'2031-03-10'}).total,0);
  f.pay(partial,1210);
  assert.equal(f.get('/money/pending').total,0);
  assert.equal(f.wallet().balance_cents,1310);assert.equal(f.wallet(f.a,'EUR').balance_cents,0);
});

test('reseller-to-reseller transfers debit exactly once and preserve both wallets on rejection',t=>{
  const f=fixture(t);f.settings();
  const parties={from_reseller_id:f.a.id,to_reseller_id:f.b.id};
  assert.throws(()=>f.transfer(parties),{status:409});
  assert.equal(f.get(f.base).total,0);assert.equal(f.entries().length,0);
  f.transfer({payment_status:'paid'});
  const row=f.transfer(parties);
  const before=f.entries();
  assert.equal(f.wallet().balance_cents,0);assert.equal(f.wallet(f.b).balance_cents,1310);
  assert.throws(()=>f.post('/resellers/'+f.a.id,{revision:0},f.admin,'DELETE'),{status:409});
  f.pay(row,1310);
  assert.deepEqual(f.entries(),before);
  assert.deepEqual(f.s.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('company profit counts receipts by month once and includes unpaid monthly expenses',t=>{
  const f=fixture(t),path='/company-expenses';
  const result=month=>f.get(path,{month}).results[0];
  f.settings(false);
  f.transfer({payment_status:'paid'});
  f.settings(true);
  const row=f.transfer();
  assert.equal(result('2031-02').income_cents,1310);
  const partial=f.pay(row,210);
  f.transfer({payment_status:'paid'});
  f.post(path,{action:'add',id:randomUUID(),category:'Rent',due:'2031-02-28',monthly:true,payee:'Office',description:'',currency:'USD',cents:1500});
  assert.deepEqual(result('2031-02'),{currency:'USD',income_cents:2830,expenses_cents:1500,profit_cents:1330,payments:3});
  t.mock.timers.setTime(Date.parse('2031-03-01T00:00:00Z'));
  f.pay(partial,1100);
  const report=f.get(path,{month:'2031-02'});
  assert.equal(report.annual.length,12);
  assert.equal(report.annual[0].results[0].profit_cents,0);
  assert.deepEqual(report.annual[1].results,report.results);
  assert.equal(report.annual[2].results[0].profit_cents,-400);
  assert.equal(report.annual[11].results[0].profit_cents,-1500);
  assert.equal(report.resellers.length,1);
  assert.equal(report.resellers[0].cents,2830);
  assert.equal(report.resellers[0].payments,3);
  assert.equal(result('2031-02').profit_cents,1330);
  assert.deepEqual(result('2031-03'),{currency:'USD',income_cents:1100,expenses_cents:1500,profit_cents:-400,payments:1});
});

test('yearly details reconcile by reseller, category, currency and year',t=>{
  const f=fixture(t),path='/company-expenses';
  f.settings(true);
  const row=f.transfer();
  const partial=f.pay(row,100);
  f.transfer({to_reseller_id:f.b.id,payment_status:'paid'});
  f.s.updateBillingSettings(f.admin,{revision:0,currency:'EUR',quota_bytes_per_mb:1000000});
  f.transfer({currency:'EUR',payment_status:'paid'});
  f.s.updateBillingSettings(f.admin,{revision:1,currency:'USD',quota_bytes_per_mb:1000000});
  const bill={action:'add',category:'Rent',due:'2031-02-28',monthly:true,payee:'Office',description:'',currency:'USD',cents:500};
  f.post(path,{...bill,id:randomUUID()});
  f.post(path,{...bill,id:randomUUID(),monthly:false,category:'Bandwidth'});
  t.mock.timers.setTime(Date.parse('2031-03-01T00:00:00Z'));
  f.pay(partial,1210);
  const d=f.get(path,{month:'2031-10'});
  assert.deepEqual(d.yearIncome.filter(r=>r.currency==='USD').map(r=>[r.name,r.count,r.cents]).sort(),[['first',2,1310],['second',1,1310]]);
  assert.deepEqual(d.yearExpenses.map(r=>[r.name,r.count,r.cents]).sort(),[['Bandwidth',1,500],['Rent',11,5500]]);
  for(const code of ['USD','EUR']){
    for(const [rows,key] of [[d.yearIncome,'income_cents'],[d.yearExpenses,'expenses_cents']]){
      assert.equal(rows.filter(r=>r.currency===code).reduce((a,r)=>a+r.cents,0),
        d.annual.reduce((a,m)=>a+(m.results.find(r=>r.currency===code)?.[key]??0),0));
    }
  }
  for(const {month,results} of d.annual)for(const result of results){
    const sum=items=>items.filter(r=>r.currency===result.currency).reduce((n,r)=>n+(r.months[month]?.cents??0),0);
    assert.equal(sum(d.yearIncome),result.income_cents);
    assert.equal(sum(d.yearExpenses),result.expenses_cents);
    assert.equal(sum(d.yearIncome)-sum(d.yearExpenses),result.profit_cents);
  }
  assert.deepEqual(d.yearExpenses.find(r=>r.name==='Rent').months['2031-02'],{bills:1,cents:500});
  assert.ok(d.resellerRoster.some(r=>r.id===f.a.id));
  const emptyYear=f.get(path,{month:'2032-02'});
  assert.ok(emptyYear.resellerRoster.some(r=>r.id===f.b.id));
  assert.equal(emptyYear.yearIncome.length,0);
  const first=d.yearIncome.find(r=>r.currency==='USD'&&r.id===f.a.id);
  assert.deepEqual(first.months,{'2031-02':{payments:1,cents:100},'2031-03':{payments:1,cents:1210}});
  const q={month:'2031-10',category:'Rent',currency:'USD'};
  const {items}=f.get(path,q);
  assert.equal(items.length,11);
  const selected={...q,scope:'month'};
  assert.deepEqual(f.get(path,selected).items.map(r=>[r.category,r.due,r.cents]),[['Rent','2031-10-28',500]]);
  assert.deepEqual(f.get(path,{...selected,category:'Bandwidth'}).items,[]);
  assert.deepEqual(f.get(path,{...selected,currency:'EUR'}).items,[]);
  assert.throws(()=>f.get(path,selected,f.a.actor),{status:403});
  assert.throws(()=>f.get(path,{...selected,scope:'unknown'}),{status:400});
  assert.equal(items[0].due,'2031-02-28');
  assert.equal(items.at(-1).due,'2031-12-28');
  assert.equal(items.reduce((n,r)=>n+r.cents,0),5500);
  assert.equal(f.get(path,{...q,currency:'EUR'}).items.length,0);
  assert.throws(()=>f.get(path,q,f.a.actor),{status:403});
  assert.deepEqual(f.get(path,{month:'2032-01'}).yearIncome,[]);
});

test('monthly payment detail isolates reseller, currency, local month and individual methods',t=>{
  const f=fixture(t),path='/company-expenses';
  f.s.updateBillingSettings(f.admin,{revision:0,currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:'Asia/Beirut'});
  f.settings(false);
  f.transfer({payment_status:'paid',method:'cash'});
  f.settings(true);
  f.transfer({to_reseller_id:f.b.id,payment_status:'paid'});
  const row=f.transfer();
  t.mock.timers.setTime(Date.parse('2031-02-28T21:59:59Z'));
  const partial=f.pay(row,300,{method:'whish'});
  t.mock.timers.setTime(Date.parse('2031-02-28T22:00:00Z'));
  f.pay(partial,1010,{method:'cash'});
  const q={month:'2031-02',currency:'USD',reseller:f.a.id};
  const {items,zone}=f.get(path,q);
  assert.equal(zone,'Asia/Beirut');
  assert.deepEqual(items.map(r=>[r.cents,r.method]),[[300,'whish'],[1310,'cash']]);
  assert.equal(items[0].received,'2031-02-28T21:59:59.000Z');
  assert.deepEqual(f.get(path,{...q,month:'2031-03'}).items.map(r=>r.cents),[1010]);
  assert.deepEqual(f.get(path,{...q,currency:'EUR'}).items,[]);
  assert.throws(()=>f.get(path,q,f.a.actor),{status:403});
});

test('independent company shares allocate real receipts once and only debit recorded payments',t=>{
 const f=fixture(t),path='/company-expenses',report=()=>f.get(path),split=(revision,bandwidth,company,ceo)=>f.post(path,{id:randomUUID(),action:'shares',revision,bandwidth,company,ceo});
 f.settings(false);
 f.transfer({payment_status:'paid'});
 assert.throws(()=>split(0,5000,4000,2000),{status:400});
 split(0,5000,3000,2000);
 assert.throws(()=>split(0,5000,3000,2000),{status:409});
 assert.deepEqual(report().shares.entries,[]);
 const request_id=randomUUID();
 f.transfer({payment_status:'paid',request_id});
 f.transfer({payment_status:'paid',request_id});
 const balances=()=>Object.fromEntries(report().shares.balances.map(r=>[r.wallet,r.balance]));
 assert.deepEqual(balances(),{bandwidth:655,company:393,ceo:262});
 f.settings(true);
 const row=f.transfer();
 assert.equal(report().shares.entries.length,3);
 const partial=f.pay(row,1);
 assert.equal(balances().bandwidth,656);
 assert.throws(()=>f.s.db.exec("UPDATE company_share_entries SET cents=0"),/immutable/);
 assert.throws(()=>f.s.db.exec("DELETE FROM company_share_entries"),/immutable/);
 split(1,0,10000,0);
 f.pay(partial,1309);
 f.transfer({payment_status:'paid'});
 assert.deepEqual(balances(),{bandwidth:656,company:3012,ceo:262});
 const id=randomUUID();
 f.post(path,{action:'add',id,category:'Bandwidth',payee:'ISP',description:'',due:'2031-02-10',monthly:true,currency:'USD',cents:1200});
 assert.equal(report().internet.length,0);
 assert.equal(report().rows.find(row=>row.id===id).wallet,undefined);
 const pay={action:'pay',id,revision:0,paid_on:'2031-02-10',wallet:'bandwidth',split_revision:2};
 assert.throws(()=>f.post(path,{...pay,wallet:'other'}),{status:409});
 assert.throws(()=>f.post(path,{...pay,split_revision:1}),{status:409});
 f.post(path,pay);
 assert.equal(report().rows.find(row=>row.id===id).wallet,'bandwidth');
 assert.throws(()=>f.post(path,pay),{status:409});
 assert.equal(report().internet.length,1);
 assert.deepEqual(balances(),{bandwidth:-544,company:3012,ceo:262});
 const annual=(month,wallet)=>f.get(path,{month}).shares.balances.find(b=>b.wallet===wallet).year;
 const details=(wallet,direction,month='2031-02',currency='USD')=>f.get(path,{month,wallet,direction,currency}).items;
 for(const [wallet,total] of Object.entries({bandwidth:656,company:3012,ceo:262})){
   assert.equal(details(wallet,'income').reduce((sum,r)=>sum+r.cents,0),total);
 }
 assert.deepEqual(details('bandwidth','expenses').map(r=>[r.day,r.label,r.cents]),[['2031-02-10','ISP',-1200]]);
 assert.deepEqual(details('company','expenses'),[]);
 assert.deepEqual(details('bandwidth','income','2031-03'),[]);
 assert.deepEqual(details('bandwidth','income','2031-02','EUR'),[]);
 assert.throws(()=>details('other','income'),{status:400});
 assert.throws(()=>details('company','net'),{status:400});
 assert.throws(()=>f.get(path,{month:'2031-02',wallet:'company',direction:'income',currency:'USD'},f.a.actor),{status:403});
 const yearly=(wallet,direction,month='2031-12',currency='USD',scope='year')=>f.get(path,{month,wallet,direction,currency,scope}).items;
 for(const wallet of ['bandwidth','company','ceo']){
   for(const direction of ['income','expenses']){
     const items=yearly(wallet,direction);
     assert.deepEqual(items,details(wallet,direction));
     assert.equal(items.reduce((sum,r)=>sum+Math.abs(r.cents),0),annual('2031-12',wallet)[direction]);
     assert.deepEqual(yearly(wallet,direction,'2032-01'),[]);
     assert.deepEqual(yearly(wallet,direction,'2031-01','EUR'),[]);
   }
 }
 assert.throws(()=>yearly('company','income','2031-01','USD','all'),{status:400});
 const ledger=(month,scope='month',wallet='bandwidth',currency='USD')=>f.get(path,{month,wallet,currency,scope,direction:'closing'});
 for(const [wallet,expected] of Object.entries(balances())){
   const result=ledger('2031-02','month',wallet);
   assert.deepEqual(ledger('2031-12','year',wallet),result);
   assert.equal(result.opening,0);
   assert.equal(result.items.length,details(wallet,'income').length+details(wallet,'expenses').length);
   let running=0;
   for(const row of result.items){
     running+=row.cents;
     assert.equal(row.balance,running);
   }
   assert.equal(result.closing,expected);
   assert.deepEqual(ledger('2031-03','month',wallet),{opening:expected,closing:expected,items:[]});
   assert.deepEqual(ledger('2032-01','year',wallet),{opening:expected,closing:expected,items:[]});
 }
 assert.deepEqual(ledger('2031-02','year','bandwidth','EUR'),{opening:0,closing:0,items:[]});
 for(const [month,scope] of [['2031-02','month'],['2031-12','year'],['2032-01','year']]){
   const {statements}=ledger(month,scope,'all');
   for(const wallet of Object.keys(balances()))assert.deepEqual(statements[wallet],ledger(month,scope,wallet));
 }
 const combined=ledger('2031-02','month','combined');
 assert.equal(combined.opening,0);
 assert.equal(combined.closing,2730);
 assert.deepEqual(combined,ledger('2031-12','year','combined'));
 let running=0;
 for(const entry of combined.items){
   running+=entry.cents;
   assert.equal(entry.balance,running);
   assert.ok(['bandwidth','company','ceo'].includes(entry.wallet));
 }
 assert.equal(running,2730);
 assert.deepEqual(ledger('2032-01','year','combined'),{opening:2730,closing:2730,items:[]});
 assert.throws(()=>details('all','income'),{status:400});
 assert.throws(()=>f.get(path,{wallet:'all',direction:'closing',currency:'USD'},f.a.actor),{status:403});
 const range=(start,end,direction='summary',wallet='all')=>f.get(path,{scope:'range',start,end,direction,wallet,currency:'USD'});
 const single=range('2031-02-10','2031-02-10','closing','bandwidth');
 assert.equal(single.items.filter(r=>r.cents<0)[0].cents,-1200);
 assert.equal(range('2031-02-10','2031-02-10').balances.find(r=>r.wallet==='bandwidth').paid,1200);
 assert.equal(range('2031-03-01','2032-01-02').balances.find(r=>r.wallet==='bandwidth').opening,-544);
 assert.deepEqual(range('2030-12-31','2031-02-28','closing','combined'),combined);
 assert.throws(()=>range('2031-02-29','2031-03-01'),{status:400});
 assert.throws(()=>range('2031-02-11','2031-02-10'),{status:400});
 const year=annual('2031-03','bandwidth');
 assert.equal(year.months.length,12);
 assert.deepEqual(year.months[1],{month:'2031-02',income:656,expenses:1200,net:-544,closing:-544});
 assert.equal(year.months[0].closing,0);
 assert.equal(year.months[11].closing,-544);
 assert.equal(year.net,-544);
 assert.equal(year.closing,-544);
 assert.equal(annual('2031-01','company').income,3012);
 assert.equal(annual('2031-02','ceo').closing,262);
 assert.equal(annual('2032-02','bandwidth').opening,-544);
 assert.equal(annual('2032-02','bandwidth').net,0);
 assert.equal(annual('2032-02','bandwidth').closing,-544);
 const rent={id:randomUUID(),category:'Rent',payee:'Office',description:'',due:'2031-02-10',monthly:true,currency:'USD',cents:100};
 assert.throws(()=>f.post(path,{...rent,action:'add',saved_wallet:'bad'}),{status:400});
 f.post(path,{...rent,action:'add',saved_wallet:'ceo'});
 const bill=month=>f.get(path,{month}).rows.find(r=>r.id===rent.id);
 assert.equal(bill('2031-02').saved_wallet,'ceo');
 f.post(path,{...rent,action:'edit',revision:0,previous_paid_on:null,saved_wallet:'company'});
 assert.equal(bill('2031-03').saved_wallet,'ceo');
 const payment={...pay,id:rent.id,revision:1};
 assert.throws(()=>f.post(path,payment),{status:409});
 delete payment.wallet;
 f.post(path,payment);
 assert.equal(bill('2031-02').wallet,'company');
 assert.equal(balances().company,2912);
 for(const monthly of [true,false]){
   const other={...rent,monthly,id:randomUUID()};
   f.post(path,{...other,action:'add',saved_wallet:'bandwidth'});
   f.post(path,{...other,action:'edit',revision:0,previous_paid_on:null,saved_wallet:'company',onward:monthly});
   const override={...payment,id:other.id,override_wallet:true,wallet:'ceo'};
   assert.throws(()=>f.post(path,{...override,wallet:'unknown'}),{status:409});
   f.post(path,override);
   const paid=report().rows.find(r=>r.id===other.id);
   assert.equal(paid.wallet,'ceo');
   assert.equal(paid.saved_wallet,'company');
   if(monthly)assert.equal(f.get(path,{month:'2031-03'}).rows.find(r=>r.id===other.id).saved_wallet,'company');
   assert.throws(()=>f.post(path,override),{status:409});
 }
 assert.equal(balances().company,2912);
 assert.equal(balances().ceo,62);
 assert.equal(f.get(path,{month:'2031-03'}).shares.balances.find(b=>b.wallet==='bandwidth').opening,-544);
 assert.throws(()=>f.get(path,{},f.a.actor),{status:403});
});

test('quick share periods use Monday weeks and handle year, DST and leap day boundaries',async()=>{
 const {shareQuickDates:dates}=await import('../src/company-expenses.mjs');
 const day='2027-01-01';
 const expected={today:[day,day],yesterday:['2026-12-31','2026-12-31'],'this-week':['2026-12-28',day],
  'last-week':['2026-12-21','2026-12-27'],'this-month':[day,day],'last-month':['2026-12-01','2026-12-31'],
  'this-year':[day,day],'last-year':['2026-01-01','2026-12-31']};
 for(const [key,range] of Object.entries(expected))assert.deepEqual(dates(day,key),range);
 assert.deepEqual(dates('2024-03-01','last-month'),['2024-02-01','2024-02-29']);
 assert.deepEqual(dates('2026-03-29','this-week'),['2026-03-23','2026-03-29']);
 assert.deepEqual(dates('2026-03-30','this-week'),['2026-03-30','2026-03-30']);
 assert.deepEqual(dates(day,'invalid'),[]);
});

test('Debts debit a single share and credit partial repayments once without changing operating results',t=>{
 const f=fixture(t),path='/company-expenses',read=()=>f.get(path);
 f.post(path,{action:'shares',revision:0,id:randomUUID(),bandwidth:5000,company:3000,ceo:2000});
 const before=read().results;
 const loan={action:'loan',id:randomUUID(),label:'Demo',day:'2031-02-08',direction:'Lent',currency:'USD',cents:15000,wallet:'company',split_revision:1};
 assert.throws(()=>f.post(path,loan,f.a.actor),{status:403});
 assert.throws(()=>f.post(path,{...loan,direction:'Borrowed'}),{status:400});
 assert.throws(()=>f.post(path,{...loan,wallet:'invalid'}),{status:400});
 f.post(path,loan);
 assert.throws(()=>f.post(path,{...loan,wallet:'ceo'}),{status:409});
 const edit={action:'debt-details',id:loan.id,revision:1,category:'Equipment',description:'Advance',method:'Cash',due:'2031-03-10'};
 assert.throws(()=>f.post(path,{...edit,due:'2031-01-01'}),{status:400});
 f.post(path,edit);
 assert.throws(()=>f.post(path,edit),{status:409});
 assert.equal(read().loans[0].description,'Advance');
 assert.equal(read().shares.balances[0].balance,-15000);
 const payment={action:'repay',id:randomUUID(),loan:loan.id,wallet:'ceo',split_revision:1,remaining:15000,cents:4500,day:'2031-02-09',method:'Cash'};
 assert.throws(()=>f.post(path,{...payment,day:'2031-02-07'}),{status:409});
 assert.throws(()=>f.post(path,{...payment,cents:15001}),{status:409});
 f.post(path,payment);
 assert.throws(()=>f.post(path,payment),{status:409});
 assert.equal(read().loans[0].payments[0].method,'Cash');
 assert.equal(read().loans[0].remaining,10500);
 assert.equal(read().shares.balances.find(b=>b.wallet==='ceo').balance,4500);
 f.post(path,{...payment,id:randomUUID(),remaining:10500,cents:10500,wallet:'company'});
 assert.equal(read().loans[0].remaining,0);
 assert.equal(read().loans[0].payments.length,2);
 assert.deepEqual(read().results,before);
});

test('direct child requests follow directory and action grants without moving parent funds',t=>{
 const f=fixture(t),parent=f.a.actor,child=f.b.id;
 const group=f.post('/permissions/groups',{name:'Branch',permissions:['add_money','view_resellers']});
 const patch=(id,fields)=>f.post('/resellers/'+id,{revision:0,...fields},f.admin,'PATCH');
 patch(f.a.id,{dashboard_group_id:group.id});
 patch(child,{parent_reseller_id:f.a.id});
 const targets=kind=>f.get('/money/targets',{kind},parent).items.map(r=>r.id);
 const preview=(kind,rid=child,who=parent)=>f.get('/money/preview',{kind,reseller_id:rid},who);
 assert.equal(preview('transfer').balance_cents,0);
 assert.throws(()=>preview('withdrawal'));
 assert.ok(targets('transfer').includes(child));
 assert.throws(()=>targets('withdrawal'));
 const withdrawal=()=>f.post('/money/withdrawals',{from_reseller_id:child,amount_cents:300,confirm_amount_cents:300,request_id:randomUUID()},parent);
 assert.throws(withdrawal);
 const other=f.post('/resellers',{login:'other-branch',name:'Other',password:randomUUID()});
 assert.throws(()=>preview('transfer',other.id));
 assert.throws(()=>f.transfer({to_reseller_id:other.id},parent));
 assert.throws(()=>f.transfer({to_reseller_id:child,payment_status:'paid'},parent));
 assert.throws(()=>f.transfer({to_reseller_id:child,from_reseller_id:f.a.id},parent));
 f.settings(true,false);
 const row=f.transfer({to_reseller_id:child},parent);
 assert.equal(row.status,'pending');
 assert.equal(f.entries().length,0);
 const listed=f.get('/money/pending',{},parent).items[0];
 assert.equal(listed.request_only,true);
 assert.equal(listed.to_reseller_login,'second@example.test');
 assert.equal(listed.to_reseller,'second');
 assert.equal(f.history(row).transfer.to_reseller_login,listed.to_reseller_login);
 assert.throws(()=>f.action(row,'approve',parent));
 f.action(row,'approve');
 assert.equal(f.wallet(f.b).balance_cents,1310);
 const change=permissions=>f.post('/permissions/groups/'+group.id,{revision:f.get('/permissions/groups/'+group.id).revision,permissions},f.admin,'PATCH');
 change(['withdraw_money']);
 assert.deepEqual(targets('withdrawal'),[f.a.id]);
 assert.throws(withdrawal);
 change(['withdraw_money','view_resellers']);
 assert.throws(()=>f.transfer({to_reseller_id:child},parent));
 const out=withdrawal();
 assert.equal(preview('withdrawal').balance_cents,1310);
 assert.equal(preview('withdrawal',child,f.admin).balance_cents,1310);
 assert.equal(out.status,'pending');
 f.action(f.action(out,'approve'),'mark-paid');
 assert.equal(f.wallet(f.b).balance_cents,1010);
 assert.equal(preview('withdrawal').balance_cents,1010);
 assert.equal(f.wallet().balance_cents,0);
});

test('reseller header reads only its own billing wallet without ledger data',t=>{
 const f=fixture(t);
 const read=who=>f.get('/money/my-balance',{},who);
 assert.deepEqual(read(f.a.actor),{currency:'USD',balance_cents:0});
 f.transfer({payment_status:'paid'});
 assert.deepEqual(read(f.a.actor),{currency:'USD',balance_cents:1310});
 assert.equal(read(f.b.actor).balance_cents,0);
 assert.throws(()=>f.get('/money/my-balance',{reseller_id:f.a.id},f.b.actor));
 assert.throws(()=>read(f.admin));
});
