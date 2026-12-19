import { removeReferenceExtensions } from './fixtures/migration-tools.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep,basename} from 'node:path';
import {createService} from '../src/service.mjs';

const catalogue=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url),'utf8'));
const base={encryptionKey:'ab'.repeat(32),adminEmail:'daily-admin',adminPassword:'DailySettingsPassword!123',timezone:'UTC'};
function fixture(t,options={}) {
  const clock={now:Date.parse('2026-12-09T21:59:50Z')};t.mock.method(Date,'now',()=>clock.now);
  const service=createService({...base,...options});t.after(()=>{try{service.close();}catch{}});
  const actor=service.login(base.adminEmail,base.adminPassword).actor;let next=0;
  const update=zone=>{const before=service.getBillingSettings(actor);return service.updateBillingSettings(actor,{currency:before.currency,quota_bytes_per_mb:before.quota_bytes_per_mb,daily_reset_timezone:zone,revision:before.revision});};
  const sub=plan=>service.createSubscriber(actor,{name:`Daily user ${++next}`,username:`daily-${next}`,password:'DailySubscriberPassword',plan_id:plan.id});
  const pay=invoice=>service.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:`daily-pay-${invoice.id}`});
  const payService=row=>pay(service.listInvoices(actor).find(invoice=>invoice.subscriber_id===row.id&&invoice.kind==='service'&&invoice.status==='pending'));
  const manual=()=>service.createPlan(actor,{name:`Daily manual ${++next}`,price_cents:2500,cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  return {service,actor,clock,update,sub,pay,payService,manual};
}
const snapshot=(s,tables)=>Object.fromEntries(tables.map(table=>[table,s.db.prepare(`SELECT * FROM ${table} ORDER BY ${['daily_usage','policy_monthly_usage','policy_daily_time'].includes(table)?'subscriber_id':table==='plan_policies'?'plan_id':'id'}`).all().map(row=>({...row}))]));
function temporary(t) {
  const folder=mkdtempSync(join(tmpdir(),'nexus-daily-reset-')),handles=[];
  t.after(()=>{for(const service of handles)try{service.close();}catch{}const path=resolve(folder);if(path.startsWith(resolve(tmpdir())+sep)&&basename(path).startsWith('nexus-daily-reset-'))rmSync(path,{recursive:true,force:true,maxRetries:3});});
  return {folder,handles};
}

test('schema7 migration inherits one legacy quota timezone without rewriting records and preserves its billing/monthly calendar after a daily-zone change',t=>{
  const {folder,handles}=temporary(t),path=join(folder,'legacy.sqlite'),f=fixture(t,{dbPath:path}),s=f.service;handles.push(s);
  f.clock.now=Date.parse('2026-12-01T02:00:00Z');const plans=s.importCatalogue(f.actor,catalogue).plans,plan=plans[0],customer=f.sub(plan);f.payService(customer);
  const extras=s.getPlanExtras(f.actor,plan.id);extras.settings.monthly_fup={enabled:true,threshold_gb:1,profile:structuredClone(plan.service_settings.base)};s.updatePlanExtras(f.actor,plan.id,extras);
  for(const row of s.db.prepare('SELECT id,service_settings_json FROM plans').all()) {
    const settings=JSON.parse(row.service_settings_json);settings.quota.timezone='America/New_York';delete settings.billing.timezone;
    s.db.prepare('UPDATE plans SET service_settings_json=? WHERE id=?').run(JSON.stringify(settings),row.id);
  }
  s.db.prepare('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)').run(customer.id,'2026-11',1000000000);
  const before=snapshot(s,['plans','subscribers','invoices','payments','plan_policies','policy_monthly_usage']);
  removeReferenceExtensions(s.db);s.db.exec('DROP TABLE operator_preferences; ALTER TABLE billing_settings DROP COLUMN daily_reset_timezone; PRAGMA user_version=7;');s.close();
  const migrated=createService({...base,dbPath:path});handles.push(migrated);
  assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version,26);assert.equal(migrated.getBillingSettings(f.actor).daily_reset_timezone,'America/New_York');
  assert.deepEqual(snapshot(migrated,Object.keys(before)),before);
  assert.equal(migrated.listSubscribers(f.actor).find(row=>row.id===customer.id).monthly_fup,true);
  migrated.updateBillingSettings(f.actor,{currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:'Asia/Beirut',revision:0});
  const current=migrated.listPlans(f.actor).find(row=>row.id===plan.id);assert.equal(current.service_settings.quota.timezone,'Asia/Beirut');assert.equal(current.service_settings.billing.timezone,'America/New_York');
  assert.equal(migrated.listSubscribers(f.actor).find(row=>row.id===customer.id).monthly_fup,true,'Monthly FUP retains the legacy November window');
  assert.deepEqual(snapshot(migrated,['invoices','payments','policy_monthly_usage']),{invoices:before.invoices,payments:before.payments,policy_monthly_usage:before.policy_monthly_usage});
  const renewed=migrated.createInvoice(f.actor,{subscriber_id:customer.id});assert.equal(renewed.billing_terms.timezone,'America/New_York');
  const overview=migrated.overview(f.actor);assert.equal(overview.definitions.timezone,'UTC');assert.equal(overview.definitions.month_start,'2026-12-01');assert.equal(overview.definitions.daily_reset_timezone,'Asia/Beirut');
  assert.equal(migrated.getPlanExtras(f.actor,plan.id).settings.free_time.timezone,'UTC','Stored schedule timezone stays unchanged');
});

test('migration uses configured timezone for an empty or mixed legacy catalogue and persists later daily settings',t=>{
  const {folder,handles}=temporary(t);
  for(const mixed of [false,true]) {
    const path=join(folder,mixed?'mixed.sqlite':'empty.sqlite'),s=createService({...base,timezone:'Asia/Beirut',dbPath:path});handles.push(s);const actor=s.login(base.adminEmail,base.adminPassword).actor;
    if(mixed) {
      const plans=s.importCatalogue(actor,catalogue).plans;
      for(const [index,plan] of plans.entries()){const settings=structuredClone(plan.service_settings);settings.quota.timezone=index?'America/New_York':'UTC';s.db.prepare('UPDATE plans SET service_settings_json=? WHERE id=?').run(JSON.stringify(settings),plan.id);}
    }
    const before=snapshot(s,['plans']);removeReferenceExtensions(s.db);s.db.exec('DROP TABLE operator_preferences; ALTER TABLE billing_settings DROP COLUMN daily_reset_timezone; PRAGMA user_version=7;');s.close();
    const migrated=createService({...base,timezone:'Asia/Beirut',dbPath:path});handles.push(migrated);assert.equal(migrated.getBillingSettings(actor).daily_reset_timezone,'Asia/Beirut');assert.deepEqual(snapshot(migrated,['plans']),before);
    migrated.updateBillingSettings(actor,{currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:'Europe/Paris',revision:0});migrated.close();
    const again=createService({...base,timezone:'UTC',dbPath:path});handles.push(again);assert.equal(again.getBillingSettings(actor).daily_reset_timezone,'Europe/Paris');
  }
});

test('global midnight selects daily flow, manual/imported FUP, refill, counter and online-time windows without moving history',t=>{
  const {service:s,actor,clock,update,sub,pay,payService,manual}=fixture(t);let imported=s.importCatalogue(actor,catalogue).plans[0];update('Asia/Beirut');imported=s.listPlans(actor).find(row=>row.id===imported.id);
  const stages=structuredClone(imported.service_settings);stages.daily_fup[0].threshold_mb=1;stages.daily_fup[1].threshold_mb=2;imported=s.updatePlan(actor,imported.id,{edit_revision:imported.edit_revision,service_settings:stages});
  const ordinary=manual(),grouped=sub(imported),simple=sub(ordinary);payService(grouped);payService(simple);
  s.createNas(actor,{name:'Daily edge',ip:'192.0.2.70',exporter_ip:'192.0.2.70',secret:'DailyRadiusSecret',rate_profile:'dashboard-split'});
  const counter=s.createCounter(actor,{name:'Daily counter',subnets:['8.8.8.0/24'],action:'statistics'}),queue=s.createTrafficQueue(actor,{name:'Daily traffic',subnets:['8.8.8.0/24']});
  const extras=s.getPlanExtras(actor,imported.id);extras.settings.refills=[{id:'daily-refill',name:'One MB',quota_mb:1,price_cents:10,currency:'USD',enabled:true}];extras.settings.time_quota={mode:'static',daily_minutes:5};s.updatePlanExtras(actor,imported.id,extras);
  const account=(row,ip,overrides={})=>s.accounting({'User-Name':row.username,'NAS-IP-Address':'192.0.2.70','Acct-Session-Id':row.id,'Acct-Status-Type':'Start','Framed-IP-Address':ip,'Event-Timestamp':'2026-12-09T21:59:30Z','Acct-Session-Time':0,...overrides});
  account(grouped,'100.64.70.2');account(simple,'100.64.70.3');
  let batch=0;const flow=(ip,bytes)=>s.ingestFlow({exporter_ip:'192.0.2.70',batch_id:`daily-batch-${++batch}`,records:[{src:'8.8.8.8',dst:ip,bytes,started_at:new Date(clock.now).toISOString(),ended_at:new Date(clock.now).toISOString()}]});
  assert.equal(flow('100.64.70.2',1100000).accepted,1);assert.equal(flow('100.64.70.3',1001).accepted,1);
  let rows=s.listSubscribers(actor);assert.equal(rows.find(row=>row.id===grouped.id).fup,true);assert.equal(rows.find(row=>row.id===simple.id).fup,true);
  const refill=s.createRefillInvoice(actor,{subscriber_id:grouped.id,refill_id:'daily-refill'});pay(refill);assert.equal(s.listSubscribers(actor).find(row=>row.id===grouped.id).refill_credit_bytes,1000000);
  clock.now=Date.parse('2026-12-09T22:00:00Z');rows=s.listSubscribers(actor);
  for(const row of rows){assert.equal(row.used_bytes,0);assert.equal(row.fup,false);}assert.equal(rows.find(row=>row.id===grouped.id).refill_credit_bytes,0);
  assert.equal(s.overview(actor).traffic.at(-1).day,'2026-12-10');flow('100.64.70.2',100);
  assert.equal(s.listCounterUsage(actor,{counter_id:counter.id})[0].total_bytes,100);assert.equal(s.listTrafficQueueUsage(actor,{queue_id:queue.id})[0].total_bytes,100);
  clock.now=Date.parse('2026-12-09T22:00:30Z');account(grouped,'100.64.70.2',{'Acct-Status-Type':'Interim-Update','Event-Timestamp':new Date(clock.now).toISOString(),'Acct-Session-Time':60});
  assert.deepEqual(s.db.prepare('SELECT day,used_seconds FROM policy_daily_time WHERE subscriber_id=? ORDER BY day').all(grouped.id).map(row=>({...row})),[{day:'2026-12-09',used_seconds:30},{day:'2026-12-10',used_seconds:30}]);
  const history=snapshot(s,['daily_usage','policy_daily_time','invoices','payments']);update('UTC');assert.deepEqual(snapshot(s,Object.keys(history)),history);
  assert.equal(s.listSubscribers(actor).find(row=>row.id===simple.id).fup,true,'Manual services switch to the new current global day dynamically');
});

test('daily reset settings validate zones and revisions and future edits/imports cannot restore a service-specific timezone',t=>{
  const {service:s,actor,update,manual}=fixture(t),plan=s.importCatalogue(actor,catalogue).plans[0],ordinary=manual(),before=snapshot(s,['plans','billing_settings','audit']);
  for(const value of ['','Not/A_Zone','+02:00',' UTC ',null,123])assert.throws(()=>update(value),{status:400});assert.deepEqual(snapshot(s,Object.keys(before)),before);
  const reseller=s.createReseller(actor,{name:'Daily reseller',email:'daily-reseller@example.test',password:'DailyResellerPassword'}),scoped=s.login(reseller.email,'DailyResellerPassword').actor;
  assert.throws(()=>s.updateBillingSettings(scoped,{currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:'Asia/Beirut',revision:0}),{status:403});
  update('Asia/Beirut');assert.throws(()=>s.updatePlan(actor,plan.id,{edit_revision:plan.edit_revision,name:'Stale'}),{status:409});assert.throws(()=>s.updatePlan(actor,ordinary.id,{edit_revision:ordinary.edit_revision,name:'Stale manual'}),{status:409});
  const current=s.listPlans(actor).find(row=>row.id===plan.id),edited=s.updatePlan(actor,plan.id,{edit_revision:current.edit_revision,service_settings:{quota:{timezone:'America/New_York'}}});assert.equal(edited.service_settings.quota.timezone,'Asia/Beirut');
  const imported=s.importCatalogue(actor,{...catalogue,source_host:'192.0.2.76',quota_timezone:'America/New_York'}).plans[0];assert.equal(imported.service_settings.quota.timezone,'Asia/Beirut');assert.equal(imported.service_settings.billing.timezone,'UTC');
  const local=s.createManagedService(actor,{name:'Daily local',price_cents:2000});assert.equal(local.service_settings.quota.timezone,'Asia/Beirut');assert.equal(local.service_settings.billing.timezone,'UTC');
  const settings=s.getBillingSettings(actor);s.updateBillingSettings(actor,{currency:'EUR',quota_bytes_per_mb:1000000,revision:settings.revision});assert.equal(s.getBillingSettings(actor).daily_reset_timezone,'Asia/Beirut','Legacy API callers retain the current daily reset zone');
  assert.throws(()=>s.updateBillingSettings(actor,{currency:'USD',quota_bytes_per_mb:1000000,daily_reset_timezone:'UTC',revision:0}),{status:409});
});
