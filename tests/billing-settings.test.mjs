import { removeReferenceExtensions } from './fixtures/migration-tools.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep,basename} from 'node:path';
import {createService} from '../src/service.mjs';
import {buildRatePolicy,policyFields} from '../src/rate-profile.mjs';

const catalogue=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url),'utf8'));
const options={encryptionKey:'c4'.repeat(32),adminEmail:'global-admin',adminPassword:'GlobalSettingsPassword!123',timezone:'UTC'};
function fixture(t,dbPath=':memory:') {
  const service=createService({...options,dbPath}); t.after(()=>{try{service.close();}catch{}});
  const actor=service.login(options.adminEmail,options.adminPassword).actor;
  let index=0;
  const manual=()=>service.createPlan(actor,{name:`Manual ${++index}`,price_cents:2500,currency:'USD',cycle_days:30,daily_quota_bytes:6000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const sub=plan=>service.createSubscriber(actor,{name:`Global subscriber ${++index}`,username:`global-${index}`,password:'GlobalSubscriberPassword',plan_id:plan.id});
  const pay=invoice=>service.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:`global-pay-${invoice.id}`});
  const settings=(currency,quota_bytes_per_mb=1000000)=>service.updateBillingSettings(actor,{currency,quota_bytes_per_mb,revision:service.getBillingSettings(actor).revision});
  return {service,actor,manual,sub,pay,settings};
}
const snapshot=(service,tables)=>Object.fromEntries(tables.map(name=>[name,service.db.prepare(`SELECT * FROM ${name} ORDER BY ${name==='plan_policies'?'plan_id':name==='daily_usage'?'subscriber_id,day':'id'}`).all().map(row=>({...row}))]));

test('global settings migrate schema6 without rewriting records and survive reopening',t=>{
  const folder=mkdtempSync(join(tmpdir(),'nexus-global-settings-'));
  let finalService;
  t.after(()=>{finalService?.close();const path=resolve(folder);if(path.startsWith(resolve(tmpdir())+sep)&&basename(path).startsWith('nexus-global-settings-'))rmSync(path,{recursive:true,force:true,maxRetries:3});});
  const path=join(folder,'test.sqlite'),f=fixture(t,path),plan=f.manual(),subscriber=f.sub(plan),before=snapshot(f.service,['plans','invoices','subscribers']);
  removeReferenceExtensions(f.service.db);f.service.db.exec('DROP TABLE operator_preferences; DROP TABLE billing_settings; PRAGMA user_version=6;');f.service.close();
  const reopened=createService({...options,dbPath:path});
  assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version,25);
  assert.deepEqual(snapshot(reopened,['plans','invoices','subscribers']),before);
  const defaults=reopened.getBillingSettings(f.actor);assert.equal(defaults.currency,'USD');assert.equal(defaults.quota_bytes_per_mb,1000000);assert.equal(defaults.revision,0);
  reopened.updateBillingSettings(f.actor,{currency:'EUR',quota_bytes_per_mb:1048576,revision:0});reopened.close();
  const again=createService({...options,dbPath:path});finalService=again;
  assert.equal(again.getBillingSettings(f.actor).currency,'EUR');assert.equal(again.getBillingSettings(f.actor).quota_bytes_per_mb,1048576);assert.equal(again.getBillingSettings(f.actor).revision,1);
  assert.equal(again.listSubscribers(f.actor).find(row=>row.id===subscriber.id).quota_bytes,plan.daily_quota_bytes,'Manual quotas stay in their existing bytes');
});

test('global currency updates every monetary catalog while preserving issued service, rental and refill history',t=>{
  const {service:s,actor,sub,pay,settings,manual}=fixture(t),imported=s.importCatalogue(actor,catalogue).plans[0],m=manual();
  const reseller=s.createReseller(actor,{name:'Global reseller',email:'global-reseller@example.test',password:'GlobalResellerPassword'});
  const rule=s.createResellerService(actor,{reseller_id:reseller.id,plan_id:imported.id,price_cents:1800,currency:'USD'});
  const price=s.createStaticPrice(actor,{months:1,price_cents:500,currency:'USD'});
  const extras=s.getPlanExtras(actor,imported.id);extras.settings.refills=[{id:'global-refill',name:'Extra MB',enabled:true,quota_mb:1000,price_cents:350,currency:'USD'}];s.updatePlanExtras(actor,imported.id,extras);
  const customer=sub(imported),serviceInvoice=s.listInvoices(actor)[0];pay(serviceInvoice);
  const pending=s.createInvoice(actor,{subscriber_id:customer.id}),refill=s.createRefillInvoice(actor,{subscriber_id:customer.id,refill_id:'global-refill'});
  const address=s.createStaticIp(actor,{ip:'198.51.100.77'});s.assignStaticIp(actor,address.id,{subscriber_id:customer.id,price_id:price.id});
  const before=snapshot(s,['invoices','payments','sessions']),original=structuredClone(imported.service_settings);
  assert.equal(settings('eur').currency,'EUR');
  assert.deepEqual(snapshot(s,['invoices','payments','sessions']),before);
  for(const plan of s.listPlans(actor))assert.equal(plan.currency,'EUR');
  assert.equal(s.listPlans(actor).find(row=>row.id===m.id).price_cents,m.price_cents);
  const edited=s.listPlans(actor).find(row=>row.id===imported.id);assert.equal(edited.price_cents,imported.price_cents);assert.equal(edited.service_settings.billing.invoice_currency,'EUR');
  assert.deepEqual(edited.service_settings.source_snapshot,original.source_snapshot);assert.deepEqual(edited.service_settings.source,original.source);
  assert.equal(buildRatePolicy(edited,0,'dashboard-split'),buildRatePolicy(imported,0,'dashboard-split'));
  assert.equal(s.listResellerServices(actor).find(row=>row.id===rule.id).currency,'EUR');assert.equal(s.listStaticPrices(actor).find(row=>row.id===price.id).currency,'EUR');
  assert.equal(s.getPlanExtras(actor,imported.id).settings.refills[0].currency,'EUR');
  assert.equal(s.createInvoice(actor,{subscriber_id:customer.id}).currency,'USD','An already issued pending invoice retains its terms');
  assert.equal(s.createRefillInvoice(actor,{subscriber_id:customer.id,refill_id:'global-refill'}).currency,'USD');
  pay(pending);assert.equal(s.createInvoice(actor,{subscriber_id:customer.id}).currency,'EUR');
  pay(refill);assert.equal(s.createRefillInvoice(actor,{subscriber_id:customer.id,refill_id:'global-refill'}).currency,'EUR');
  assert.throws(()=>s.updatePlan(actor,imported.id,{name:'Stale draft',edit_revision:imported.edit_revision}),{status:409});
  assert.throws(()=>s.updatePlanExtras(actor,imported.id,extras),{status:409});
  const stale=s.updatePlan(actor,imported.id,{currency:'USD',edit_revision:edited.edit_revision,service_settings:{quota:{bytes_per_mb:1048576}}});assert.equal(stale.currency,'EUR');assert.equal(stale.service_settings.quota.bytes_per_mb,1000000);
  assert.equal(s.createManagedService(actor,{name:'New global service',price_cents:1500,currency:'USD'}).currency,'EUR');
  assert.equal(s.createStaticPrice(actor,{months:1,price_cents:200,currency:'USD'}).currency,'EUR');
});

test('global quota convention recomputes imported thresholds and reconciles FUP without rewriting usage or issued refill bytes',t=>{
  const {service:s,actor,sub,pay,settings}=fixture(t),plan=s.importCatalogue(actor,catalogue).plans[0];
  s.createNas(actor,{name:'Global edge',ip:'192.0.2.99',exporter_ip:'192.0.2.99',secret:'GlobalRadiusSecret',rate_profile:'dashboard-split'});
  const customer=sub(plan);pay(s.listInvoices(actor)[0]);
  const extras=s.getPlanExtras(actor,plan.id);extras.settings.refills=[{id:'global-unit',name:'One MB',enabled:true,quota_mb:1,price_cents:10,currency:'USD'}];s.updatePlanExtras(actor,plan.id,extras);
  const refill=s.createRefillInvoice(actor,{subscriber_id:customer.id,refill_id:'global-unit'});
  const threshold=plan.service_settings.daily_fup[0].threshold_mb;
  const used=Math.floor(threshold*1020000),day=new Date().toISOString().slice(0,10);
  s.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)').run(customer.id,day,used,123);
  s.accounting({'User-Name':customer.username,'NAS-IP-Address':'192.0.2.99','Acct-Session-Id':'global-unit-session','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.99.1'});
  for(const action of s.pendingActions())s.completeAction(action.id,true,'Initial ACK');
  const before=snapshot(s,['daily_usage','invoices','payments']);settings('USD',1048576);
  assert.deepEqual(snapshot(s,['daily_usage','invoices','payments']),before);
  const updated=s.listPlans(actor).find(row=>row.id===plan.id);assert.equal(updated.daily_quota_bytes,threshold*1048576);assert.equal(updated.service_settings.daily_fup[0].threshold_mb,threshold);
  assert.equal(policyFields(buildRatePolicy(updated,used,'dashboard-split')).stage_level,0);
  const action=s.pendingActions()[0];assert.ok(action);assert.equal(action.disconnect,true,'Moving between source profiles with different network attributes uses the existing reconnect safety rule');
  pay(refill);const next=s.createRefillInvoice(actor,{subscriber_id:customer.id,refill_id:'global-unit'});assert.equal(refill.resource_snapshot.quota_bytes,1000000);assert.equal(next.resource_snapshot.quota_bytes,1048576);
  const fresh=s.importCatalogue(actor,{...catalogue,source_host:'192.0.2.98'}).plans[0];assert.equal(fresh.service_settings.quota.bytes_per_mb,1048576);
});

test('invalid and stale global changes are atomic and cannot be performed by a reseller',t=>{
  const {service:s,actor,settings}=fixture(t),plan=s.importCatalogue(actor,catalogue).plans[0];
  const reseller=s.createReseller(actor,{name:'Settings reseller',email:'settings-reseller@example.test',password:'SettingsResellerPassword'}),scoped=s.login(reseller.email,'SettingsResellerPassword').actor;
  assert.equal(s.getBillingSettings(scoped).currency,'USD');assert.throws(()=>s.getBillingSettings(null),{status:401});
  assert.throws(()=>s.updateBillingSettings(scoped,{currency:'EUR',quota_bytes_per_mb:1000000,revision:0}),{status:403});
  const tables=['plans','plan_policies','billing_settings','audit'],before=snapshot(s,tables);
  for(const currency of ['','ZZZ','EURO','KWD','TND',null])assert.throws(()=>s.updateBillingSettings(actor,{currency,quota_bytes_per_mb:1000000,revision:0}),{status:400});
  for(const quota of [1024,'1000000',null])assert.throws(()=>s.updateBillingSettings(actor,{currency:'EUR',quota_bytes_per_mb:quota,revision:0}),{status:400});
  assert.throws(()=>s.updateBillingSettings(actor,{currency:'EUR',quota_bytes_per_mb:1000000}),{status:428});assert.deepEqual(snapshot(s,tables),before);
  const extras=s.getPlanExtras(actor,plan.id);extras.settings.refills=[{id:'fraction',name:'One byte',enabled:true,quota_mb:0.000001,price_cents:1,currency:'USD'}];s.updatePlanExtras(actor,plan.id,extras);
  const exact=snapshot(s,tables);assert.throws(()=>settings('EUR',1048576),{status:400});assert.deepEqual(snapshot(s,tables),exact,'A late refill validation failure rolls back earlier plan/catalog changes');
  settings('EUR');assert.throws(()=>s.updateBillingSettings(actor,{currency:'GBP',quota_bytes_per_mb:1000000,revision:0}),{status:409});assert.equal(s.getBillingSettings(actor).currency,'EUR');
});

test('LBP global billing preserves exact fractional catalog and invoice amounts in the fixed cents model',t=>{
  const {service:s,actor,manual,sub,settings}=fixture(t),plan=manual(),old=sub(plan),issued=s.listInvoices(actor).find(row=>row.subscriber_id===old.id);
  settings('LBP');const current=s.listPlans(actor).find(row=>row.id===plan.id);
  const priced=s.updatePlan(actor,plan.id,{price_cents:123457,edit_revision:current.edit_revision});
  const next=sub(priced),invoice=s.listInvoices(actor).find(row=>row.subscriber_id===next.id);
  assert.equal(priced.currency,'LBP');assert.equal(priced.price_cents,123457);assert.equal(invoice.currency,'LBP');assert.equal(invoice.amount_cents,123457);
  const previous=s.listInvoices(actor).find(row=>row.id===issued.id);assert.equal(previous.currency,'USD');assert.equal(previous.amount_cents,issued.amount_cents);
});
