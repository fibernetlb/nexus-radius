import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { createReferenceOperations } from '../src/reference-operations.mjs';
import { transaction } from '../src/db.mjs';
import { randomId,secretBox } from '../src/security.mjs';

function fixture(t){
  const s=createService({encryptionKey:'e5'.repeat(32),adminEmail:'reference-currency-admin',adminPassword:'ReferenceCurrencyPassword!123',timezone:'UTC'});t.after(()=>s.close());
  const actor=s.login('reference-currency-admin','ReferenceCurrencyPassword!123').actor,reseller=s.createReseller(actor,{name:'Currency fixture reseller',email:'currency-reseller@example.test',password:'CurrencyResellerPassword!123'}),owner=s.login(reseller.email,'CurrencyResellerPassword!123').actor;
  const plan=s.createPlan(actor,{name:'Currency fixture plan',price_cents:1250,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const sub=s.createSubscriber(owner,{name:'Currency fixture user',username:'currency-fixture-user',password:'SyntheticCurrencyPPP!123',plan_id:plan.id}),paid=s.listInvoices(owner)[0];s.recordPayment(owner,paid.id,{amount_cents:paid.amount_cents,reference:'REFERENCE-CURRENCY-ORIGINAL'});const pending=s.createInvoice(owner,{subscriber_id:sub.id});
  s.referenceRequest({actor,method:'POST',path:'/money/transfers',body:{to_reseller_id:reseller.id,amount_cents:5000,confirm_amount_cents:5000,payment_status:'paid',request_id:randomUUID()}});
  const get=(sql,...args)=>{const row=s.db.prepare(sql).get(...args);return row?{...row}:null;},all=(sql,...args)=>s.db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>s.db.prepare(sql).run(...args);
  const request=(method,path,body={},who=actor)=>s.referenceRequest({actor:who,method,path,body}).data;
  const currency=()=>request('GET','/settings/preferences/currency');
  const patch=(values,extra={})=>{const row=currency();return request('PATCH','/settings/preferences/currency',{revision:row.revision,billing_revision:row.billing_revision,values,...extra});};
  return{s,actor,owner,reseller,plan,sub,paid,pending,get,all,run,request,currency,patch};
}
const snapshot=f=>Object.fromEntries(['billing_settings','plans','plan_policies','reseller_services','static_prices','subscribers','invoices','payments','reference_settings','reference_wallet_accounts','reference_wallet_entries','reference_money_transfers','reference_operations','audit'].map(name=>[name,f.all(`SELECT * FROM ${name} ORDER BY rowid`)]));

test('Currency GET projects actual global currency and billing settings instead of a stored mirror, without writing rows',t=>{
  const f=fixture(t),initial=f.currency();assert.equal(initial.application,'billing_currency_only');assert.deepEqual(initial.active_fields,['system_currency']);assert.equal(initial.billing_revision,0);assert.equal(initial.values.system_currency,'USD');assert.equal(f.get('SELECT COUNT(*) n FROM reference_settings').n,0);
  const saved=f.patch({end_user_currency:'USD',card_rate:1.25});assert.equal(saved.revision,1);assert.equal(saved.billing_revision,0);const stored=f.get('SELECT * FROM reference_settings WHERE section=\'currency\'');
  const core=f.s.getBillingSettings(f.actor);f.s.updateBillingSettings(f.actor,{...Object.fromEntries(['revision','quota_bytes_per_mb','daily_reset_timezone'].map(key=>[key,core[key]])),currency:'GBP'});
  const actual=f.currency();assert.equal(actual.values.system_currency,'GBP');assert.equal(actual.billing_revision,1);assert.equal(actual.revision,1);assert.equal(actual.values.end_user_currency,'USD');assert.deepEqual(f.get('SELECT * FROM reference_settings WHERE section=\'currency\''),stored);
  assert.equal(actual.billing_settings.currency,'GBP');assert.equal(actual.billing_settings.quota_bytes_per_mb,1000000);assert.equal(actual.billing_settings.daily_reset_timezone,'UTC');assert.equal(actual.currency_conversion,false);assert.equal(actual.historical_money_rewritten,false);
  const collection=f.request('GET','/settings/preferences');assert.equal(collection.application,'section_specific');assert.equal(collection.billing_settings.currency,'GBP');assert.equal(collection.sections.find(row=>row.section==='currency').values.system_currency,'GBP');
  const choices=collection.schema.currency.fields.system_currency.values,expected=Intl.supportedValuesOf('currency').filter(code=>new Intl.NumberFormat('en',{style:'currency',currency:code}).resolvedOptions().maximumFractionDigits<=2);assert.deepEqual(choices,expected);assert.ok(choices.includes('EUR'));assert.ok(choices.includes('GBP'));assert.ok(choices.includes('JPY'));assert.ok(!choices.includes('KWD'));assert.ok(!choices.includes('TND'));assert.deepEqual(collection.schema.currency.fields.alternative_card_currency.values,['None',...expected]);
});

test('Currency PATCH changes future core billing currency without converting amounts or rewriting issued prepaid history',t=>{
  const f=fixture(t),paid=f.get('SELECT * FROM invoices WHERE id=?',f.paid.id),pending=f.get('SELECT * FROM invoices WHERE id=?',f.pending.id),payments=f.all('SELECT * FROM payments'),wallet=f.all('SELECT * FROM reference_wallet_entries'),expiry=f.get('SELECT valid_until FROM subscribers WHERE id=?',f.sub.id).valid_until,core=f.s.getBillingSettings(f.actor);
  const saved=f.patch({system_currency:'EUR',end_user_currency:'GBP',alternative_card_currency:'JPY',card_rate:1.08,usd_rounding:0.05,lbp_rounding:500});assert.equal(saved.values.system_currency,'EUR');assert.equal(saved.billing_revision,core.revision+1);assert.equal(saved.revision,1);assert.equal(saved.application,'billing_currency_only');
  assert.deepEqual(saved.draft_fields,['end_user_currency','alternative_card_currency','card_rate','usd_rounding','lbp_rounding']);assert.equal(f.s.getBillingSettings(f.actor).currency,'EUR');assert.equal(f.s.listPlans(f.actor).find(row=>row.id===f.plan.id).currency,'EUR');assert.equal(f.s.listPlans(f.actor).find(row=>row.id===f.plan.id).price_cents,1250);
  assert.deepEqual(f.get('SELECT * FROM invoices WHERE id=?',f.paid.id),paid);assert.deepEqual(f.get('SELECT * FROM invoices WHERE id=?',f.pending.id),pending);assert.deepEqual(f.all('SELECT * FROM payments'),payments);assert.deepEqual(f.all('SELECT * FROM reference_wallet_entries'),wallet);assert.equal(f.get('SELECT valid_until FROM subscribers WHERE id=?',f.sub.id).valid_until,expiry);
  const newPlan=f.s.createPlan(f.actor,{name:'Future EUR plan',price_cents:1750,currency:'USD',cycle_days:30,daily_quota_bytes:1,down_kbps:10000,up_kbps:10000,fup_down_kbps:1000,fup_up_kbps:1000});assert.equal(newPlan.currency,'EUR');assert.equal(newPlan.price_cents,1750);
  const nextUser=f.s.createSubscriber(f.owner,{name:'Future currency user',username:'future-currency-user',password:'SyntheticFuturePPP!123',plan_id:newPlan.id});assert.equal(f.s.listInvoices(f.owner).find(row=>row.subscriber_id===nextUser.id).currency,'EUR');
  assert.equal(f.s.createInvoice(f.owner,{subscriber_id:f.sub.id}).currency,'USD','The existing unpaid invoice keeps its original currency');f.s.recordPayment(f.owner,f.pending.id,{amount_cents:1250,reference:'REFERENCE-CURRENCY-OLD-PENDING'});assert.equal(f.s.createInvoice(f.owner,{subscriber_id:f.sub.id}).currency,'EUR');
  assert.equal(f.s.getBillingSettings(f.actor).quota_bytes_per_mb,core.quota_bytes_per_mb);assert.equal(f.s.getBillingSettings(f.actor).daily_reset_timezone,core.daily_reset_timezone);
});

test('a stale core billing revision is rejected even with the current reference section revision and rolls back all draft changes',t=>{
  const f=fixture(t);f.patch({end_user_currency:'GBP',card_rate:1.5});const priorCore=f.s.getBillingSettings(f.actor);f.s.updateBillingSettings(f.actor,{currency:'EUR',revision:priorCore.revision,quota_bytes_per_mb:priorCore.quota_bytes_per_mb,daily_reset_timezone:priorCore.daily_reset_timezone});
  const row=f.currency(),before=snapshot(f);assert.equal(row.revision,1);assert.equal(row.billing_revision,1);
  assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:row.revision,billing_revision:priorCore.revision,values:{system_currency:'GBP',end_user_currency:'JPY',card_rate:9}}),{status:409});assert.deepEqual(snapshot(f),before);assert.equal(f.currency().values.system_currency,'EUR');assert.equal(f.currency().values.end_user_currency,'GBP');
  assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:0,billing_revision:row.billing_revision,values:{system_currency:'GBP'}}),{status:409});assert.deepEqual(snapshot(f),before);
});

test('a late reference audit failure rolls back core currency/catalogue mutations and the reference settings row together',t=>{
  const f=fixture(t),before=snapshot(f),original=f.s.updateBillingSettings.bind(f.s);let coreWritten=false;
  f.s.updateBillingSettings=(actor,body)=>{const saved=original(actor,body);coreWritten=true;assert.equal(f.s.getBillingSettings(actor).currency,'EUR');return saved;};
  f.s.db.exec("CREATE TEMP TRIGGER currency_reference_audit_failure BEFORE INSERT ON audit WHEN NEW.action='Reference settings stored' AND NEW.detail='currency' BEGIN SELECT RAISE(ABORT,'Synthetic late currency audit failure'); END;");
  assert.throws(()=>f.patch({system_currency:'EUR',card_rate:2}),/Synthetic late currency audit failure/);assert.equal(coreWritten,true,'The core nested transaction completed before the outer failure');assert.deepEqual(snapshot(f),before);assert.equal(f.currency().values.system_currency,'USD');assert.equal(f.currency().revision,0);assert.equal(f.currency().billing_revision,0);
  f.s.db.exec('DROP TRIGGER currency_reference_audit_failure');assert.equal(f.patch({system_currency:'EUR'}).values.system_currency,'EUR');
});

test('system currency requires a valid independent billing revision and typed supported currency without partial writes',t=>{
  const f=fixture(t),before=snapshot(f);
  assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:0,values:{system_currency:'EUR'}}),{status:428});
  for(const billing_revision of[-1,null,'0',0.5])assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:0,billing_revision,values:{system_currency:'EUR'}}),{status:400});
  for(const system_currency of['ZZZ','KWD','TND','EURO','eur',null])assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:0,billing_revision:0,values:{system_currency}}),{status:400});
  assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:0,billing_revision:0,values:{system_currency:'EUR',card_rate:0}}),{status:400});assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:0,billing_revision:0,values:{system_currency:'EUR',daily_reset_timezone:'America/New_York'}}),{status:400});assert.deepEqual(snapshot(f),before);
});

test('FX, portal and source expiry fields remain explicit drafts and cannot change the active quota unit or midnight window',t=>{
  const f=fixture(t),core=f.s.getBillingSettings(f.actor),row=f.currency(),saved=f.request('PATCH','/settings/preferences/currency',{revision:row.revision,values:{end_user_currency:'EUR',alternative_card_currency:'GBP',card_rate:2.5,usd_rounding:0.1,lbp_rounding:100}});
  assert.equal(saved.values.end_user_currency,'EUR');assert.equal(saved.values.system_currency,'USD');assert.equal(saved.billing_revision,core.revision);assert.deepEqual(f.s.getBillingSettings(f.actor),core);
  const expiry=f.request('GET','/settings/preferences/expiry');f.request('PATCH','/settings/preferences/expiry',{revision:expiry.revision,values:{reset_time:'06:00',expiry_time:'15:00'}});assert.deepEqual(f.s.getBillingSettings(f.actor),core);assert.equal(f.currency().billing_settings.daily_reset_timezone,'UTC');assert.equal(f.currency().billing_settings.quota_bytes_per_mb,1000000);
});

test('ordinary and actually activated readonly reseller logins cannot read or mutate administrator currency preferences',t=>{
  const f=fixture(t),group=f.request('POST','/permissions/groups',{name:'Currency viewer fixture',permissions:['view_users']});
  const profile=f.request('POST','/readonly-users',{name:'Currency readonly fixture',username:'currency-readonly-fixture',disabled:false,reseller_ids:[f.reseller.id],permission_group_ids:[group.id]});f.request('POST',`/readonly-users/${profile.id}/activate`,{revision:profile.revision,reseller_id:f.reseller.id,password:'CurrencyReadonlyPassword!123'});
  const readonly=f.s.login('currency-readonly-fixture','CurrencyReadonlyPassword!123').actor;assert.equal(readonly.read_only,true);const before=snapshot(f);
  for(const who of[f.owner,readonly]){assert.throws(()=>f.request('GET','/settings/preferences/currency',{},who),{status:403});assert.throws(()=>f.request('PATCH','/settings/preferences/currency',{revision:0,billing_revision:0,values:{system_currency:'EUR'}},who),{status:403});}assert.deepEqual(snapshot(f),before);
});

test('a standalone operations context stores currency configuration truthfully without claiming active core integration',t=>{
  const f=fixture(t),db=f.s.db,fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
  const operations=createReferenceOperations({db,get:f.get,all:f.all,run:f.run,tx:work=>transaction(db,work),check:(actor,admin)=>{if(!actor)fail(401,'Sign in');if(admin&&actor.role!=='admin')fail(403,'Admin required');},audit:(actor,action,detail)=>f.run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),actor.id,null,action,detail,new Date().toISOString()),box:secretBox('e5'.repeat(32)),iso:()=>new Date().toISOString(),randomId,fail});
  const saved=operations.handle({actor:f.actor,method:'PATCH',path:'/settings/preferences/currency',body:{revision:0,values:{system_currency:'GBP'}}}).data;assert.equal(saved.application,'stored_configuration_only');assert.equal(saved.values.system_currency,'GBP');assert.equal(saved.billing_revision,null);assert.equal(saved.billing_settings,null);assert.deepEqual(saved.active_fields,[]);assert.ok(saved.draft_fields.includes('system_currency'));assert.equal(f.s.getBillingSettings(f.actor).currency,'USD');assert.equal(f.currency().values.system_currency,'USD','The actual app ignores the standalone stored mirror for active system currency');
});
