import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from '../src/service.mjs';
import {extendServiceTerm,snapshotBillingTerms} from '../src/billing-term.mjs';

const key='c5'.repeat(32),password='ImportedAdmin!2026';
const localGroups=['WhatsApp','FBCache','GGCache','Akamai','Media','Cache','Online'];
function qos(real,local,flow){
  return [
    {name:'Cisco-AVPair',value:`QOS;Unlimited=0k;Real=${real}k;${localGroups.map(name=>`${name}=${local}k`).join(';')}`},
    {name:'Cisco-AVPair',value:`QOS-FLOW;${localGroups.map(name=>`${name}=${flow}k`).join(';')};Real=${Math.min(flow,real)}k`},
    {name:'Cisco-AVPair',value:`QOS-CDN;total=${local}k`},
    {name:'Cisco-AVPair',value:`QOS-CDN-MEMBERS;${localGroups.map(name=>`${name}=1`).join(';')}`},
    {name:'Cisco-AVPair',value:`QOS-INTERNATIONAL;total=${real}k`},
    {name:'Cisco-AVPair',value:'QOS-INTERNATIONAL-MEMBERS;Real=1'}
  ];
}
function sourceService(id,name,price){
  return {id,name,records:[
    {target:{service:id,kind:'service',id},info:{'service-name':name,'service-download':'3000k','service-upload':'0k','service-pool':name,'dns-primary':'192.0.2.53','dns-secondary':'192.0.2.54','address-list':name,'expiry-unit':0,'expiry-value':1,'monthly-account':1,'monthly-start':5,'charge-entire-month':0,'default-price':price,'service-price':1000000},custom:[]},
    {target:{service:id,kind:'attributes',id},info:{},custom:qos(3000,15000,2000)},
    {target:{service:id,kind:'time',id},info:{dynamic:0,tquota:'00:00'},custom:[]},
    {target:{service:id,kind:'daily',id:id+100},level:1,info:{abovemb:4000,basic:'0k/3000k',poolname:name,primarydns:'192.0.2.53',secondarydns:'192.0.2.54',addresslist:name+' FUP'},custom:qos(3000,12000,1500)},
    {target:{service:id,kind:'daily',id:id+200},level:2,info:{abovemb:8000,basic:'0k/8000k',poolname:name,primarydns:'',secondarydns:'',addresslist:''},custom:qos(3000,9000,900)}
  ]};
}
const bundle=()=>({source_host:'192.0.2.20',source_radius:'192.0.2.10',revision:7,captured_at:'2026-12-08T20:00:00Z',excluded_pending_drafts:2,price_field:'default-price',currency:'USD',billing_mode:'full-calendar-month',quota_bytes_per_mb:1000000,quota_timezone:'UTC',settings:{timezone:'UTC',qos_registry:{groups:[{id:1220,name:'Real'}]},applied_rules:[{subnet:'198.51.100.0/24',group:'Cache'}],pools:[{name:'Source 8 GB',ranges:['100.64.0.1-100.64.0.254']}]},services:[sourceService(570,'Source 8 GB',16),sourceService(571,'Source 10 GB',20)]});
function fixture(t){
  const service=createService({encryptionKey:key,adminEmail:'admin',adminPassword:password,timezone:'UTC'});
  t.after(()=>service.close());
  const actor=service.login('admin',password).actor;
  const legacy=service.createPlan(actor,{name:'Unrelated plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:0,down_kbps:20000,up_kbps:10000,fup_down_kbps:2000,fup_up_kbps:1000});
  service.createNas(actor,{name:'Installed split NAS',ip:'192.0.2.10',exporter_ip:'192.0.2.10',coa_port:1700,secret:'ExistingRadiusSecret',rate_profile:'dashboard-split'});
  return {service,actor,legacy};
}

test('catalogue import preserves exact two-stage policies and is atomic and idempotent by source identity',t=>{
  const {service:s,actor,legacy}=fixture(t),input=bundle();
  const first=s.importCatalogue(actor,input);assert.equal(first.created,2);assert.equal(first.updated,0);assert.equal(s.listPlans(actor).length,3);
  const original=first.plans[0];assert.equal(original.up_kbps,0);assert.equal(original.price_cents,1600);assert.equal(original.service_settings.daily_fup.length,2);assert.equal(original.service_settings.base.custom[0].value.includes('Unlimited=0k'),true);
  const repeated=s.importCatalogue(actor,{...input,revision:99,captured_at:'2026-12-09T10:00:00Z'});assert.equal(repeated.unchanged,2);assert.equal(repeated.plans[0].id,original.id);
  assert.equal(s.listPlans(actor).find(p=>p.id===legacy.id).name,'Unrelated plan');
  const invalid=structuredClone(input);invalid.services[0].name='Changed valid first name';invalid.services[0].records[0].info['service-name']=invalid.services[0].name;invalid.services[1].records[4].info.primarydns='invalid';
  assert.throws(()=>s.importCatalogue(actor,invalid),{status:400});assert.equal(s.listPlans(actor).find(p=>p.id===original.id).name,original.name);assert.equal(s.listPlans(actor).length,3);
  const updated=structuredClone(input);updated.services[0].records[0].info['default-price']=17;
  const change=s.importCatalogue(actor,updated);assert.equal(change.updated,1);assert.equal(change.unchanged,1);assert.equal(change.plans[0].id,original.id);assert.equal(change.plans[0].price_cents,1700);
  assert.deepEqual(s.getImportedSettings(actor)[0].settings,input.settings);assert.equal(s.listBypasses(actor).length,0,'QoS source rules must not silently become quota bypasses');
  const reseller=s.createReseller(actor,{name:'Restricted',email:'restricted@example.test',password:'RestrictedPassword123'});const scoped=s.login(reseller.email,'RestrictedPassword123').actor;
  assert.throws(()=>s.importCatalogue(scoped,input),{status:403});assert.throws(()=>s.getImportedSettings(scoped),{status:403});
});

test('imported authorization preserves repeated VSAs, unlimited upload, both FUP stages, DNS and pool overrides',t=>{
  const {service:s,actor}=fixture(t),input=bundle(),plan=s.importCatalogue(actor,input).plans[0];
  const sub=s.createSubscriber(actor,{name:'Imported subscriber',username:'imported-user',password:'SubscriberPassword',plan_id:plan.id});
  const invoice=s.listInvoices(actor).find(i=>i.subscriber_id===sub.id);s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'IMPORTED-PAYMENT'});
  const request={'User-Name':'imported-user','NAS-IP-Address':'192.0.2.10'};
  const reply=s.authorize(request);assert.deepEqual(reply['reply:Cisco-AVPair'].value,input.services[0].records[1].custom.map(a=>a.value));assert.equal(reply['reply:Cisco-AVPair'].op,'+=');assert.deepEqual(reply['reply:Mikrotik-Rate-Limit'].value,['0k/3000k']);assert.deepEqual(reply['reply:Framed-Pool'].value,['Source 8 GB']);assert.deepEqual(reply['reply:MS-Primary-DNS-Server'].value,['192.0.2.53']);assert.equal(reply['reply:Filter-Id'],undefined);
  const day=new Date().toISOString().slice(0,10);
  const setUsed=bytes=>s.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,0) ON CONFLICT(subscriber_id,day) DO UPDATE SET chargeable_bytes=excluded.chargeable_bytes').run(sub.id,day,bytes);
  setUsed(4000000000);assert.deepEqual(s.authorize(request)['reply:Cisco-AVPair'].value,input.services[0].records[3].custom.map(a=>a.value));assert.equal(s.listSubscribers(actor).find(p=>p.id===sub.id).fup_level,1);
  setUsed(8000000000);const highest=s.authorize(request);assert.deepEqual(highest['reply:Mikrotik-Rate-Limit'].value,['0k/8000k']);assert.deepEqual(highest['reply:Cisco-AVPair'].value,input.services[0].records[4].custom.map(a=>a.value));assert.equal(highest['reply:Mikrotik-Address-List'],undefined);assert.deepEqual(highest['reply:MS-Secondary-DNS-Server'].value,['192.0.2.54']);assert.equal(s.listSubscribers(actor).find(p=>p.id===sub.id).fup_level,2);
  s.accounting({'User-Name':'imported-user','NAS-IP-Address':'192.0.2.10','Acct-Session-Id':'source-session','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.0.2'});
  const action=s.pendingActions()[0];assert.equal(action.radius_attributes.filter(a=>a.name==='Cisco-AVPair').length,6);assert.equal(action.radius_attributes.some(a=>a.name.includes('DNS')),false);assert.ok(action.radius_attributes.some(a=>a.value==='0k/8000k'));
  setUsed(0);s.reconcile();s.completeAction(action.id,true,'Old FUP ACK');const corrective=s.pendingActions().find(a=>a.disconnect);assert.ok(corrective,'An obsolete imported ACK with changed address-list must request reauthentication, since shaping-only CoA cannot apply network defaults');s.completeAction(corrective.id,true,'Disconnect ACK');assert.equal(s.pendingActions().length,0,'Wait for Stop after a Disconnect ACK instead of repeatedly changing the closed session');assert.deepEqual(s.authorize(request)['reply:Mikrotik-Rate-Limit'].value,['0k/3000k']);
  s.updateSubscriber(actor,sub.id,{framed_pool:'Specific Subscriber Pool'});assert.deepEqual(s.authorize(request)['reply:Framed-Pool'].value,['Specific Subscriber Pool']);
  s.updateSubscriber(actor,sub.id,{framed_pool:null,framed_ip:'100.64.20.10'});const fixed=s.authorize(request);assert.equal(fixed['reply:Framed-Pool'],undefined);assert.deepEqual(fixed['reply:Framed-IP-Address'].value,['100.64.20.10']);
});

test('imported billing edits preserve source records and invoice calendar terms are snapshotted',t=>{
  const {service:s,actor}=fixture(t),input=bundle(),plan=s.importCatalogue(actor,input).plans[0];
  const editable=structuredClone(plan.service_settings);editable.base.download_kbps=9999;
  assert.equal(s.updatePlan(actor,plan.id,{service_settings:editable,edit_revision:plan.edit_revision}).down_kbps,9999);
  const changed=s.updatePlan(actor,plan.id,{name:'Customer facing service',price_cents:1800});assert.equal(changed.service_settings.billing.source_prices.default_price,16);assert.equal(changed.service_settings.billing.invoice_price_cents,1800);
  assert.equal(s.importCatalogue(actor,input).unchanged,2);assert.equal(s.listPlans(actor).find(p=>p.id===plan.id).price_cents,1800);
  const sub=s.createSubscriber(actor,{name:'Calendar subscriber',username:'calendar-user',password:'CalendarPassword',plan_id:plan.id});const invoice=s.listInvoices(actor).find(i=>i.subscriber_id===sub.id);assert.equal(invoice.billing_terms.unit,'month');assert.equal(invoice.billing_terms.count,1);assert.equal(invoice.billing_terms.anchor_day,5);assert.equal(invoice.billing_terms.activation_mode,'full_calendar_period');assert.equal(invoice.billing_terms.prorate_first_period,false);assert.equal(invoice.billing_terms.honor_source_anchor,false);assert.equal(invoice.amount_cents,1800);
  const current=s.listPlans(actor).find(p=>p.id===plan.id),nextTerms=structuredClone(current.service_settings);nextTerms.billing.count=2;s.updatePlan(actor,plan.id,{service_settings:nextTerms,edit_revision:current.edit_revision});assert.equal(s.listInvoices(actor).find(i=>i.id===invoice.id).billing_terms.count,1);
  const base=Date.parse('2030-01-31T12:15:30Z');s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run(new Date(base).toISOString(),sub.id);
  s.recordPayment(actor,invoice.id,{amount_cents:1800,reference:'CALENDAR-SNAPSHOT'});assert.equal(s.listSubscribers(actor).find(p=>p.id===sub.id).valid_until,'2030-02-28T12:15:30.000Z');
});

test('calendar service expiry clamps month ends and preserves local wall time through DST',()=>{
  assert.equal(extendServiceTerm('2028-01-31T10:20:30.123Z',{unit:'month',count:1,timezone:'UTC'}),'2028-02-29T10:20:30.123Z');
  assert.equal(extendServiceTerm('2026-02-15T17:00:00Z',{unit:'month',count:1,timezone:'America/New_York'}),'2026-03-15T16:00:00.000Z');
  assert.equal(extendServiceTerm('2026-10-15T16:00:00Z',{unit:'month',count:1,timezone:'America/New_York'}),'2026-11-15T17:00:00.000Z');
  assert.equal(extendServiceTerm('2026-02-08T07:30:00Z',{unit:'month',count:1,timezone:'America/New_York'}),'2026-03-08T07:30:00.000Z');
  const terms=snapshotBillingTerms({cycle_days:30,service_settings:{billing:{unit:'month',count:1,anchor_day:5,monthly_account:true,charge_entire_month:false}}},'UTC');assert.equal(terms.anchor_day,5);assert.equal(extendServiceTerm('2026-12-20T12:00:00Z',terms),'2027-01-20T12:00:00.000Z','Unverified anchor semantics must remain metadata rather than invented fifth-of-month expiry');
});

test('reimporting changed DNS or pool settings disconnects instead of claiming a shaping-only CoA applied them',t=>{
  const {service:s,actor}=fixture(t),input=bundle(),plan=s.importCatalogue(actor,input).plans[0];
  const sub=s.createSubscriber(actor,{name:'Network update subscriber',username:'network-update',password:'NetworkUpdatePassword',plan_id:plan.id});
  const invoice=s.listInvoices(actor).find(i=>i.subscriber_id===sub.id);s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'NETWORK-PAYMENT'});
  s.accounting({'User-Name':'network-update','NAS-IP-Address':'192.0.2.10','Acct-Session-Id':'network-session','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.50.2'});
  for(const action of s.pendingActions())s.completeAction(action.id,true,'Initial policy applied');
  const updated=structuredClone(input);updated.services[0].records[0].info['dns-primary']='192.0.2.55';
  s.importCatalogue(actor,updated);
  const actions=s.pendingActions();assert.equal(actions.length,1);assert.equal(actions[0].disconnect,true);assert.equal(actions[0].radius_attributes,undefined);
});
