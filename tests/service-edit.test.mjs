import { removeReferenceExtensions } from './fixtures/migration-tools.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep,basename} from 'node:path';
import {createService} from '../src/service.mjs';

const key='d8'.repeat(32),adminPassword='ServiceEditorPassword';
const clone=value=>structuredClone(value);
const cisco=(local=10000)=>[
  {name:'Cisco-AVPair',value:`QOS;Unlimited=0k;Real=2000k;WhatsApp=${local}k;FBCache=${local}k;GGCache=${local}k;Akamai=${local}k;Media=${local}k;Cache=${local}k;Online=${local}k`},
  {name:'Cisco-AVPair',value:'QOS-FLOW;WhatsApp=1000k;FBCache=1000k;GGCache=1000k;Akamai=1000k;Media=2000k;Cache=2000k;Online=2000k;Real=1800k'},
  {name:'Cisco-AVPair',value:`QOS-CDN;total=${local}k`},
  {name:'Cisco-AVPair',value:'QOS-CDN-MEMBERS;WhatsApp=1;FBCache=1;GGCache=1;Akamai=1;Media=1;Cache=1;Online=1'},
  {name:'Cisco-AVPair',value:'QOS-INTERNATIONAL;total=2000k'},
  {name:'Cisco-AVPair',value:'QOS-INTERNATIONAL-MEMBERS;Real=1'}
];
function sourceService(id,name,price){
  const record=(kind,recordId,info,custom=[],level)=>({target:{service:id,kind,id:recordId},info,custom,...(level===undefined?{}:{level})});
  return {id,name,records:[
    record('service',id,{'service-name':name,'service-pool':'Original Pool','service-upload':'0k','service-download':'2000k','expiry-unit':0,'expiry-value':1,'default-price':price,'service-price':1000000,'monthly-account':1,'monthly-start':5,'charge-entire-month':0,'dns-primary':'192.0.2.53','dns-secondary':'192.0.2.54','address-list':'Original access'}),
    record('attributes',id,{},cisco()),record('time',id,{dynamic:0,tquota:'00:00'}),
    record('daily',id+100,{abovemb:3000,basic:'0k/2000k',poolname:'Original Pool',primarydns:'192.0.2.53',secondarydns:'192.0.2.54',addresslist:'FUP access'},cisco(8000),1),
    record('daily',id+200,{abovemb:6000,basic:'0k/8000k',poolname:'Original Pool',primarydns:'',secondarydns:'',addresslist:'Original access'},cisco(6000),2)
  ]};
}
const bundle=()=>({source_host:'192.0.2.20',source_radius:'192.0.2.10',revision:1,captured_at:'2026-12-09T01:00:00Z',price_field:'default-price',currency:'USD',billing_mode:'full-calendar-month',quota_bytes_per_mb:1000000,quota_timezone:'UTC',settings:{timezone:'UTC'},services:[sourceService(570,'Editable six GB',13),sourceService(571,'Other eight GB',20)]});
function fixture(t,dbPath){
  const service=createService({dbPath,encryptionKey:key,adminEmail:'admin',adminPassword,timezone:'UTC'});t.after(()=>{try{service.close();}catch{}});
  const actor=service.login('admin',adminPassword).actor,input=bundle(),plan=service.importCatalogue(actor,input).plans[0];
  service.createNas(actor,{name:'Existing NAS',ip:'192.0.2.10',exporter_ip:'192.0.2.10',coa_port:1700,secret:'ExistingRadiusSecret',rate_profile:'dashboard-split'});
  const subscriber=service.createSubscriber(actor,{name:'Editor test subscriber',username:'editor-test',password:'SubscriberPassword',plan_id:plan.id});
  const paid=service.listInvoices(actor).find(i=>i.subscriber_id===subscriber.id);service.recordPayment(actor,paid.id,{amount_cents:paid.amount_cents,reference:'EDIT-INITIAL-PAID'});
  const pending=service.createInvoice(actor,{subscriber_id:subscriber.id});
  const account=()=>service.accounting({'User-Name':subscriber.username,'NAS-IP-Address':'192.0.2.10','Acct-Session-Id':'editor-session','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.20.2'});
  const current=()=>service.listPlans(actor).find(p=>p.id===plan.id);
  return {service,actor,input,plan,subscriber,paid,pending,account,current};
}

test('full service edits rebuild every effective field while preserving source provenance and issued invoices',t=>{
  const {service:s,actor,plan,subscriber,paid,pending,account,current}=fixture(t);account();
  for(const action of s.pendingActions())s.completeAction(action.id,true,'Initial policy applied');
  s.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)').run(subscriber.id,'2026-01-01',321,123);
  const settings=clone(plan.service_settings);settings.billing.unit='day';settings.billing.count=45;settings.quota.bytes_per_mb=1048576;settings.quota.timezone='America/New_York';
  Object.assign(settings.base,{download_kbps:9000,framed_pool:'Edited Base Pool',dns_primary:'192.0.2.55',address_list:'Edited access'});
  settings.base.custom[0].value=settings.base.custom[0].value.replace('Real=2000k','Real=2500k');settings.base.custom[4].value='QOS-INTERNATIONAL;total=2500k';
  Object.assign(settings.daily_fup[0],{threshold_mb:3500,download_kbps:6000});Object.assign(settings.daily_fup[1],{threshold_mb:7000,download_kbps:8000});
  settings.daily_fup.push({kind:'daily',level:3,threshold_mb:9000,upload_kbps:0,download_kbps:10000,custom:clone(settings.daily_fup[1].custom)});
  const saved=s.updatePlan(actor,plan.id,{name:'Fully edited service',price_cents:2100,currency:'USD',service_settings:settings,edit_revision:plan.edit_revision});
  assert.equal(saved.name,'Fully edited service');assert.equal(saved.edit_revision,1);assert.equal(saved.local_override,true);assert.equal(saved.down_kbps,9000);assert.equal(saved.international_kbps,2500);assert.equal(saved.daily_quota_bytes,3500*1000000);assert.equal(saved.service_settings.quota.bytes_per_mb,1000000,'Removed per-service quota setting cannot override global convention');assert.equal(saved.service_settings.daily_fup.length,3);assert.equal(saved.service_settings.daily_fup[2].local,true);assert.equal(saved.service_settings.billing.unit,'day');assert.equal(saved.service_settings.billing.count,45);
  assert.deepEqual(saved.service_settings.source_snapshot,plan.service_settings.source_snapshot);assert.deepEqual(saved.service_settings.source,plan.service_settings.source);assert.equal(saved.source_hash,plan.source_hash);assert.equal(saved.service_settings.local_edits.revision,1);
  const reply=s.authorize({'User-Name':subscriber.username,'NAS-IP-Address':'192.0.2.10'});assert.deepEqual(reply['reply:Mikrotik-Rate-Limit'].value,['0k/9000k']);assert.equal(reply['reply:Cisco-AVPair'].value.length,6);assert.deepEqual(reply['reply:Framed-Pool'].value,['Edited Base Pool']);assert.deepEqual(reply['reply:MS-Primary-DNS-Server'].value,['192.0.2.55']);
  assert.ok(s.pendingActions().some(action=>action.disconnect),'Changed network defaults require reconnection');
  const invoices=s.listInvoices(actor);for(const before of [paid,pending]){const after=invoices.find(i=>i.id===before.id);assert.equal(after.amount_cents,before.amount_cents);assert.deepEqual(after.billing_terms,before.billing_terms);}
  assert.deepEqual({...s.db.prepare('SELECT chargeable_bytes,bypass_bytes FROM daily_usage WHERE subscriber_id=? AND day=?').get(subscriber.id,'2026-01-01')},{chargeable_bytes:321,bypass_bytes:123},'Changing quota timezone must not rewrite usage history');
  const event=s.overview(actor).events.find(e=>e.action==='Service settings updated');assert.ok(event.detail.includes('daily_fup'));assert.ok(event.detail.length<=550);assert.equal(current().edit_revision,1);
});

test('service edit validation and optimistic revisions reject unsafe or stale changes without partial writes',t=>{
  const {service:s,actor,plan,current}=fixture(t);const original=current();
  assert.throws(()=>s.updatePlan(actor,plan.id,{service_settings:clone(plan.service_settings)}),{status:428});
  const bad=clone(plan.service_settings);bad.daily_fup[0].custom[0].value='QOS;%{exec:bad}=1k';assert.throws(()=>s.updatePlan(actor,plan.id,{service_settings:bad,edit_revision:0}),{status:400});assert.deepEqual(current(),original);
  const forged=clone(plan.service_settings);forged.source_snapshot.name='Forged source';assert.throws(()=>s.updatePlan(actor,plan.id,{service_settings:forged,edit_revision:0}),{status:400});assert.deepEqual(current(),original);
  const changed=s.updatePlan(actor,plan.id,{name:'First editor saved',edit_revision:0});assert.equal(changed.edit_revision,1);
  const stale=clone(plan.service_settings);stale.base.download_kbps=8000;assert.throws(()=>s.updatePlan(actor,plan.id,{name:'Stale editor',service_settings:stale,edit_revision:0}),{status:409});assert.equal(current().name,'First editor saved');
  assert.throws(()=>s.updatePlan(actor,plan.id,{name:'Mismatch',edit_revision:1,expected_revision:0}),{status:400});
  const reseller=s.createReseller(actor,{name:'Reseller',email:'editor-reseller@example.test',password:'ResellerPassword123'});const scoped=s.login(reseller.email,'ResellerPassword123').actor;assert.throws(()=>s.updatePlan(scoped,plan.id,{name:'Denied',edit_revision:1}),{status:403});
});

test('same-source reimport preserves local edits and changed-source conflicts roll back the entire catalogue',t=>{
  const {service:s,actor,input,plan,current}=fixture(t);s.updatePlan(actor,plan.id,{price_cents:1750,edit_revision:0});
  assert.equal(s.importCatalogue(actor,{...input,revision:200,captured_at:'2026-12-10T01:00:00Z'}).unchanged,2);assert.equal(current().price_cents,1750);assert.equal(current().local_override,true);
  const changed=clone(input);changed.services[0].records[0].info['default-price']=15;changed.services[1].records[0].info['default-price']=30;
  const beforeSettings=clone(s.getImportedSettings(actor));assert.throws(()=>s.importCatalogue(actor,changed),{status:409});assert.equal(current().price_cents,1750);assert.equal(s.listPlans(actor).find(p=>p.source_id===571).price_cents,2000);assert.deepEqual(s.getImportedSettings(actor),beforeSettings);
});

test('rate and FUP-only edits send updated CoA and allow adding or removing levels without unnecessary reconnection',t=>{
  const {service:s,actor,plan,subscriber,account,current}=fixture(t);account();for(const action of s.pendingActions())s.completeAction(action.id,true,'Initial policy applied');
  const settings=clone(plan.service_settings);settings.base.download_kbps=6000;
  let edited=s.updatePlan(actor,plan.id,{service_settings:settings,edit_revision:0});let actions=s.pendingActions();assert.equal(actions.length,1);assert.equal(actions[0].disconnect,false);assert.ok(actions[0].radius_attributes.some(a=>a.value==='0k/6000k'));s.completeAction(actions[0].id,true,'Rate CoA acknowledged');
  const today=new Date().toISOString().slice(0,10);s.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,0)').run(subscriber.id,today,10000000000);
  const levels=clone(edited.service_settings);levels.daily_fup=[levels.daily_fup[0],{kind:'daily',level:3,threshold_mb:9000,upload_kbps:0,download_kbps:10000,custom:clone(levels.base.custom)}];
  edited=s.updatePlan(actor,plan.id,{service_settings:levels,expected_revision:edited.edit_revision});assert.equal(edited.service_settings.daily_fup.length,2);assert.equal(edited.service_settings.daily_fup[1].level,3);assert.equal(edited.service_settings.daily_fup[1].local,true);
  actions=s.pendingActions();assert.equal(actions.length,1);assert.equal(actions[0].disconnect,false);assert.ok(actions[0].radius_attributes.some(a=>a.value==='0k/10000k'));assert.equal(current().edit_revision,2);
});

test('schema v4 migration adds edit metadata without changing imported services or invoice history',t=>{
  const folder=mkdtempSync(join(tmpdir(),'nexus-service-migration-'));t.after(()=>{const checked=resolve(folder);if(checked.startsWith(resolve(tmpdir())+sep)&&basename(checked).startsWith('nexus-service-migration-'))rmSync(checked,{recursive:true,force:true,maxRetries:3});});
  const path=join(folder,'test.sqlite');const {service:s,actor,plan,paid}=fixture(t,path);
  removeReferenceExtensions(s.db);s.db.exec('DROP TABLE operator_preferences; DROP TABLE billing_settings; ALTER TABLE plans DROP COLUMN edit_revision; ALTER TABLE plans DROP COLUMN local_override; PRAGMA user_version=4;');s.close();
  const reopened=createService({dbPath:path,encryptionKey:key,adminEmail:'admin',adminPassword,timezone:'UTC'});
  try{const migrated=reopened.listPlans(actor).find(p=>p.id===plan.id);assert.equal(migrated.edit_revision,0);assert.equal(migrated.local_override,false);assert.equal(migrated.source_hash,plan.source_hash);assert.deepEqual(migrated.service_settings,plan.service_settings);assert.equal(reopened.listInvoices(actor).find(i=>i.id===paid.id).status,'paid');assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version,25);}finally{reopened.close();}
});

test('schema v4 migration recognizes previous local billing or name overrides without marking untouched imports',t=>{
  const folder=mkdtempSync(join(tmpdir(),'nexus-service-migration-'));t.after(()=>{const checked=resolve(folder);if(checked.startsWith(resolve(tmpdir())+sep)&&basename(checked).startsWith('nexus-service-migration-'))rmSync(checked,{recursive:true,force:true,maxRetries:3});});
  const path=join(folder,'test.sqlite');const {service:s,actor,input,plan}=fixture(t,path);
  const oldSettings=clone(plan.service_settings);oldSettings.billing.invoice_price_cents=1750;oldSettings.billing.invoice_currency='USD';
  s.db.prepare('UPDATE plans SET name=?,price_cents=?,service_settings_json=? WHERE id=?').run('Existing local name',1750,JSON.stringify(oldSettings),plan.id);
  removeReferenceExtensions(s.db);s.db.exec('DROP TABLE operator_preferences; DROP TABLE billing_settings; ALTER TABLE plans DROP COLUMN edit_revision; ALTER TABLE plans DROP COLUMN local_override; PRAGMA user_version=4;');s.close();
  const reopened=createService({dbPath:path,encryptionKey:key,adminEmail:'admin',adminPassword,timezone:'UTC'});
  try{
    const rows=reopened.listPlans(actor),edited=rows.find(p=>p.id===plan.id),untouched=rows.find(p=>p.source_id===571);
    assert.equal(edited.name,'Existing local name');assert.equal(edited.price_cents,1750);assert.equal(edited.local_override,true);assert.equal(edited.edit_revision,1);
    assert.equal(untouched.local_override,false);assert.equal(untouched.edit_revision,0);
    const changed=clone(input);changed.services[0].records[0].info['default-price']=14;assert.throws(()=>reopened.importCatalogue(actor,changed),{status:409});
  }finally{reopened.close();}
});
