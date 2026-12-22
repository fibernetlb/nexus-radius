import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createReferenceReports, REFERENCE_REPORT_TYPES } from '../src/reference-reports.mjs';

const WHEN='2026-12-10T12:00:00.000Z', SECRET='NEVER_EXPOSE_RAW_RESOURCE_OR_RECEIPT';
function fixture(t,{refunds=true}={}){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`
 CREATE TABLE resellers(id TEXT PRIMARY KEY,name TEXT,status TEXT);INSERT INTO resellers VALUES('r1','One','active'),('r2','Two','active');
 CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT,reseller_id TEXT,status TEXT);INSERT INTO operators VALUES('a1','admin',NULL,'active'),('o1','reseller','r1','active'),('o2','reseller','r2','active'),('ro','reseller','r1','active');
 ALTER TABLE operators ADD COLUMN email TEXT; ALTER TABLE operators ADD COLUMN created_at TEXT; UPDATE operators SET email='login-'||id;
 CREATE TABLE reference_operator_access(operator_id TEXT PRIMARY KEY);
 CREATE TABLE plans(id TEXT PRIMARY KEY,name TEXT);INSERT INTO plans VALUES('p1','One plan'),('p2','Two plan');
 CREATE TABLE subscribers(id TEXT PRIMARY KEY,username TEXT,name TEXT,reseller_id TEXT,plan_id TEXT,status TEXT,valid_until TEXT);INSERT INTO subscribers VALUES('s1','one-user','One User','r1','p1','active','2027-01-01T00:00:00.000Z'),('s2','foreign-user','Foreign User','r2','p2','active','2027-01-01T00:00:00.000Z');
 CREATE TABLE invoices(id TEXT PRIMARY KEY,seq INTEGER,subscriber_id TEXT,plan_id TEXT,plan_name TEXT,amount_cents INTEGER,currency TEXT,kind TEXT,status TEXT,created_at TEXT,paid_at TEXT);
 CREATE TABLE payments(id TEXT PRIMARY KEY,invoice_id TEXT,amount_cents INTEGER,reference TEXT,operator_id TEXT,created_at TEXT);
 CREATE TABLE reference_money_transfers(id TEXT PRIMARY KEY,kind TEXT,requested_at TEXT,from_reseller_id TEXT,to_reseller_id TEXT,amount_cents INTEGER,currency TEXT,method TEXT,payment_status TEXT,status TEXT,posted_at TEXT);
 CREATE TABLE reference_manual_daily_credits(id TEXT PRIMARY KEY,subscriber_id TEXT,plan_id TEXT,day TEXT,credit_bytes INTEGER,measured_bytes INTEGER,refill_bytes INTEGER,prior_manual_bytes INTEGER,reason TEXT,operator_id TEXT,created_at TEXT);
 CREATE TABLE reference_user_control_operations(operator_id TEXT,request_id TEXT,subscriber_id TEXT,action TEXT,result_json TEXT,created_at TEXT);
 CREATE TABLE reference_resources(id TEXT PRIMARY KEY,kind TEXT,reseller_id TEXT,payload_json TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT);
 CREATE TABLE reference_user_events(id TEXT PRIMARY KEY,subscriber_id TEXT,type TEXT,summary TEXT,details_json TEXT,created_at TEXT);
 CREATE TABLE daily_usage(subscriber_id TEXT,day TEXT,chargeable_bytes INTEGER,bypass_bytes INTEGER);
 CREATE TABLE service_counters(id TEXT PRIMARY KEY);INSERT INTO service_counters VALUES('c1');
 CREATE TABLE service_counter_usage(counter_id TEXT,subscriber_id TEXT,day TEXT,chargeable_bytes INTEGER,bypass_bytes INTEGER);
 CREATE TABLE sessions(id TEXT PRIMARY KEY,subscriber_id TEXT,ended_at TEXT,last_seen TEXT);
 CREATE TABLE accounting_admissions(session_id TEXT PRIMARY KEY,reply_id TEXT NOT NULL UNIQUE);
 CREATE TABLE reference_notification_deliveries(id TEXT PRIMARY KEY,notification_id TEXT,notification_revision INTEGER,reseller_id TEXT,payload_json TEXT,created_at TEXT);`);
 if(refunds)db.exec('CREATE TABLE reference_refunds(id TEXT,subscriber_id TEXT,invoice_id TEXT,payment_id TEXT,amount_cents INTEGER,currency TEXT,method TEXT,reference TEXT,reason TEXT,status TEXT,keep_service INTEGER,created_at TEXT);');
 const run=(sql,...args)=>db.prepare(sql).run(...args),get=(sql,...args)=>db.prepare(sql).get(...args),state={grant:false};
 const invoice=(id,seq,sub,kind,status,amount=1000)=>run('INSERT INTO invoices VALUES(?,?,?,?,?,?,?,?,?,?,?)',id,seq,sub,sub==='s1'?'p1':'p2',sub==='s1'?'One plan':'Two plan',amount,'USD',kind,status,WHEN,status==='paid'?WHEN:null);
 invoice('first',1,'s1','service','paid');invoice('renewal',2,'s1','service','pending');invoice('refill',3,'s1','refill','paid',100);invoice('rental',4,'s1','static_ip','paid',200);invoice('foreign-invoice',5,'s2','service','paid',9000);
 for(const[id,inv,amount]of[['pay1','first',1000],['pay2','refill',100],['pay3','rental',200],['foreign-pay','foreign-invoice',9000]])run('INSERT INTO payments VALUES(?,?,?,?,?,?)',id,inv,amount,'receipt-'+id,'a1',WHEN);
 for(const[id,kind,from,to]of[['t1','transfer',null,'r1'],['w1','withdrawal','r1',null],['foreign-transfer','transfer',null,'r2']])run('INSERT INTO reference_money_transfers VALUES(?,?,?,?,?,?,?,?,?,?,?)',id,kind,WHEN,from,to,100,'USD','cash','paid','approved',WHEN);
 for(const[sub,id]of[['s1','credit1'],['s2','foreign-credit']])run('INSERT INTO reference_manual_daily_credits VALUES(?,?,?,?,?,?,?,?,?,?,?)',id,sub,sub==='s1'?'p1':'p2','2026-12-10',400,1000,0,0,'Fixture reset','a1',WHEN);
 run('INSERT INTO reference_user_control_operations VALUES(?,?,?,?,?,?)','a1','days-op','s1','add-days',JSON.stringify({days:3,previous_valid_until:'2026-12-20T00:00:00.000Z',valid_until:'2026-12-23T00:00:00.000Z',secret:SECRET}),WHEN);
 const resource=(id,kind,payload,owner='r1')=>run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,NULL)',id,kind,owner,JSON.stringify({...payload,secret:SECRET}),WHEN,WHEN);
 resource('addon','addon',{name:'Extra'});resource('package','iptv_package',{name:'Channels'});resource('assign','addon_assignment',{subscriber_id:'s1',addon_id:'addon',expires_at:'2027-01-01T00:00:00Z',status:'active'});resource('itv','iptv_user',{subscriber_id:'s1',package_id:'package',expires_at:'2027-01-01T00:00:00Z',status:'active'});resource('foreign-assign','addon_assignment',{subscriber_id:'s2',addon_id:'addon',status:'active'},'r2');
 for(const[id,sub,type,details]of[['change','s1','updated',{changed_fields:['plan_id'],secret:SECRET}],['fup','s1','fup',{level:1,policy_kind:'daily',counter_id:'c1',secret:SECRET}],['foreign-fup','s2','counter_fup',{level:2,counter_id:'c1'}]])run('INSERT INTO reference_user_events VALUES(?,?,?,?,?,?)',id,sub,type,'Recorded native event',JSON.stringify(details),WHEN);
 for(const[sub,day,charge]of[['s1','2026-12-10',1000000000],['s1','2026-12-11',3000000000],['s2','2026-12-10',10000000000]])run('INSERT INTO daily_usage VALUES(?,?,?,?)',sub,day,charge,100000000);
 run('INSERT INTO service_counter_usage VALUES(?,?,?,?,?)','c1','s1','2026-12-10',1500000000,200000000);
 run('INSERT INTO sessions VALUES(?,?,NULL,?)','online-one','s1','2026-12-14T12:00:00.000Z');
 run('INSERT INTO accounting_admissions VALUES(?,?)','online-one','local-accept-one');
 run('INSERT INTO sessions VALUES(?,?,NULL,?)','unverified','s2','2026-12-14T12:00:00.000Z');
 for(const[id,owner]of[['notice1','r1'],['foreign-notice','r2']])run('INSERT INTO reference_notification_deliveries VALUES(?,?,?,?,?,?)',id,'notification',1,owner,JSON.stringify({name:'Fixture notice',message:SECRET}),WHEN);
 if(refunds)run('INSERT INTO reference_refunds VALUES(?,?,?,?,?,?,?,?,?,?,?,?)','refund1','s1','first','pay1',500,'USD','manual_cash','refund-reference','Recorded refund','recorded',1,WHEN);
 const ctx={db,get,now:()=>Date.parse('2026-12-14T12:00:00.000Z'),check(actor){if(!actor)throw Object.assign(Error('Sign in'),{status:401});},fail(status,message){throw Object.assign(Error(message),{status});}};
 const api=createReferenceReports(ctx),admin={id:'a1',role:'admin'},owner={id:'o1',role:'reseller',reseller_id:'r1'},other={id:'o2',role:'reseller',reseller_id:'r2'},reader={id:'ro',role:'reseller',reseller_id:'r1',read_only:true};
 const call=(type='account-summary',query={},actor=owner)=>api.handle({actor,method:'GET',path:'/report',query:{type,from:'2026-12-01',to:'2026-12-31',...query}}).data;
 return{db,get,run,state,ctx,api,admin,owner,other,reader,call,invoice};
}

test('exact22 source Type labels are exposed and unsupported types are explicit rather than fake empty successes',t=>{
 const f=fixture(t),types=f.api.handle({actor:f.admin,method:'GET',path:'/report/types'}).data.types;assert.equal(types.length,22);assert.equal(REFERENCE_REPORT_TYPES.length,22);assert.ok(types.some(x=>x.label==='Commissions'));for(const type of['overdue-days','comisson']){const result=f.call(type);assert.equal(result.available,false);assert.ok(result.reason);assert.deepEqual(result.items,[]);assert.match(result.basis,/unavailable/);}assert.equal(f.call('Transfer').type,'transfer');
});

test('reseller reports count only active sessions admitted here in each reseller scope',t=>{
 const f=fixture(t),report=actor=>f.call('reseller-per-services',{},actor).items;
 assert.equal(report(f.owner)[0].online_users,1);
 assert.equal(report(f.other)[0].online_users,0);
 assert.equal(report(f.admin).reduce((sum,row)=>sum+row.online_users,0),1);
});

test('all implemented datasets execute as actual scoped native facts and never expose raw JSON or other-owner rows',t=>{
 const f=fixture(t);for(const type of REFERENCE_REPORT_TYPES.map(x=>x.value).filter(v=>!['overdue-days','comisson'].includes(v))){const result=f.call(type);assert.equal(result.available,true,type);assert.ok(Array.isArray(result.columns),type);const encoded=JSON.stringify(result.items);assert.equal(encoded.includes(SECRET),false,type);assert.equal(encoded.includes('foreign-user'),false,type);assert.equal(encoded.includes('foreign-invoice'),false,type);assert.equal(encoded.includes('foreign-transfer'),false,type);assert.equal(encoded.includes('payload_json'),false,type);assert.equal(encoded.includes('result_json'),false,type);}
});

test('first retained service invoice, renewal, refill, rental and manual payment types remain distinct',t=>{
 const f=fixture(t);assert.deepEqual(f.call('new').items.map(x=>x.id),['first']);assert.deepEqual(f.call('renew').items.map(x=>x.id),['renewal']);assert.deepEqual(f.call('refills').items.map(x=>x.id),['refill']);assert.deepEqual(f.call('rent-ip').items.map(x=>x.id),['rental']);assert.equal(f.call('transaction-payments').items.length,3);assert.equal(f.call('new').items[0].status,'paid');assert.equal(f.call('renew').items[0].status,'pending');const summary=f.call().items[0];assert.equal(summary.issued_cents,2300);assert.equal(summary.currently_paid_cents,1300);assert.equal(summary.currently_unpaid_cents,1000);
});

test('transfers, withdrawals and communication logs are party/recipient scoped in SQL',t=>{
 const f=fixture(t);assert.deepEqual(f.call('transfer').items.map(x=>x.id),['t1']);assert.deepEqual(f.call('withdraw').items.map(x=>x.id),['w1']);assert.deepEqual(f.call('communication-logs').items.map(x=>x.id),['notice1']);assert.equal(f.call('transfer',{},f.admin).items.length,2);assert.equal(f.call('transfer',{reseller_id:'r2'},f.admin).items[0].id,'foreign-transfer');assert.throws(()=>f.call('transfer',{reseller_id:'r2'}),{status:404});assert.equal(f.call('communication-logs').channel,'in_app');assert.equal(f.call('communication-logs').external_execution,false);
});

test('manual reset and Add Days reports use receipts without fabricating fees or exposing operation secrets',t=>{
 const f=fixture(t),reset=f.call('reset-fup'),count=f.call('reset-fup-count'),days=f.call('add-days');assert.equal(reset.items[0].credit_bytes,400);assert.equal(reset.complimentary,true);assert.equal(count.items[0].reset_count,1);assert.equal(days.items[0].days,3);assert.equal(days.items[0].valid_until,'2026-12-23T00:00:00.000Z');assert.equal(days.items[0].secret,undefined);assert.equal(days.items[0].result_json,undefined);assert.match(f.call('change-service').basis,/not reconstructed/);assert.equal(f.call('fup-logs',{counter_id:'c1'}).items[0].level,1);
});

test('consumption range/averages use recorded policy days and optional actual counter measurements',t=>{
 const f=fixture(t),avg=f.call('average-consumption');assert.equal(avg.items[0].recorded_days,2);assert.equal(avg.items[0].chargeable_bytes,4000000000);assert.equal(avg.items[0].average_gb,2);assert.equal(avg.range_basis,'stored_policy_day_labels');assert.equal(f.call('average-consumption',{min_gb:'2.1'}).items.length,0);assert.equal(f.call('consumption-range',{min_gb:'3',max_gb:'5'}).items.length,1);assert.equal(f.call('consumption-range',{max_gb:'3'}).items.length,0);assert.equal(f.call('average-consumption',{counter_id:'c1'}).items[0].average_gb,1.5);assert.equal(f.call('average-consumption',{service_id:'p2'}).items.length,0);
});

test('dates are validated, default30UTCdays, capped366days, and unrecorded history remains empty',t=>{
 const f=fixture(t);const result=f.api.handle({actor:f.owner,method:'GET',path:'/report',query:{type:'new'}}).data;assert.equal(Date.parse(result.range.to)-Date.parse(result.range.from),30*86400000);assert.equal(result.range.timezone,'UTC');for(const query of[{from:'2026-02-30'},{from:'2026-12-31',to:'2026-12-01'},{from:'2025-01-01',to:'2026-12-31'},{from:'2026-12-01T12:00:00+02:00'},{to:3}])assert.throws(()=>f.call('new',query),{status:400});assert.equal(f.call('new',{from:'2026-12-10T11:59:00Z',to:'2026-12-10T12:00:01Z'}).items.length,1);assert.deepEqual(f.call('fup-logs',{from:'2025-01-01',to:'2025-01-31'}).items,[]);assert.equal(f.call('reseller-per-services').range_applied,false);
});

test('invalid types/filter shapes/ranges and inapplicable filters are rejected instead of ignored',t=>{
 const f=fixture(t);for(const[type,q]of[['__proto__',{}],['new',{unknown:'yes'}],['transfer',{service_id:'p1'}],['new',{counter_id:'c1'}],['new',{service_id:'p1 OR 1=1'}],['new',{reseller_id:['r1']}],['average-consumption',{min_gb:'1e3'}],['consumption-range',{min_gb:'5',max_gb:'3'}],['consumption-range',{min_gb:-1}]])assert.throws(()=>f.call(type,q),{status:400});assert.throws(()=>f.call('new',{service_id:'missing'}),{status:404});assert.equal(f.api.handle({path:'/users'}),undefined);assert.throws(()=>f.api.handle({actor:f.owner,path:'/report',method:'POST'}),{status:405});
});

test('stored identity and central readonly generate_reports authorization are enforced on each call',t=>{
 const f=fixture(t);assert.equal(f.call('new',{}, {...f.owner,role:'admin'}).items.length,1);f.run("INSERT INTO reference_operator_access VALUES('ro')");assert.throws(()=>f.call('new',{}, {...f.reader,read_only:false}),{status:403});const requests=[];const guarded=createReferenceReports({...f.ctx,authorizeRequest:(actor,method,path)=>{requests.push([method,path]);if(!f.state.grant)throw Object.assign(Error('View grant required'),{status:403});return actor;}});assert.throws(()=>guarded.handle({actor:f.reader,method:'GET',path:'/report',query:{type:'new'}}),{status:403});f.state.grant=true;assert.equal(guarded.handle({actor:f.reader,method:'GET',path:'/report',query:{type:'new'}}).data.items[0].subscriber_id,'s1');assert.equal(requests[0][1],'/api/reference/report');f.run("UPDATE operators SET status='suspended' WHERE id='o1'");assert.throws(()=>f.call('new'),{status:401});
});

test('missing optional refund data is gracefully unavailable and existing refund receipts remain separate',t=>{
 const missing=fixture(t,{refunds:false});assert.equal(missing.call('refund').available,false);assert.match(missing.call('refund').reason,/Refund data is unavailable/);const f=fixture(t),report=f.call('refund');assert.equal(report.items[0].amount_cents,500);assert.equal(report.items[0].keep_service,1);assert.equal(report.refunds_are_separate_receipts,true);assert.equal(report.items[0].wallet_account_id,undefined);
});

test('10001 real report rows fail with413 and never silently truncate',t=>{
 const f=fixture(t),statement=f.db.prepare('INSERT INTO reference_money_transfers VALUES(?,?,?,?,?,?,?,?,?,?,?)');f.db.exec('BEGIN');for(let i=0;i<10001;i++)statement.run('large-'+i,'transfer',WHEN,null,'r1',1,'USD','cash','not_paid','pending',null);f.db.exec('COMMIT');assert.throws(()=>f.call('transfer'),{status:413});assert.equal(f.call('transfer',{from:'2026-12-11',to:'2026-12-12'}).items.length,0);
});
