import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCatalogue, editImportedService } from '../src/imported-service.mjs';
import { buildRatePolicy, policyFields } from '../src/rate-profile.mjs';

const copy = value => structuredClone(value);
const names = ['WhatsApp','FBCache','GGCache','Akamai','Media','Cache','Online'];
function attributes(real=2000,local=10000,flow=1000){return[
  {name:'Cisco-AVPair',value:`QOS;Unlimited=0k;Real=${real}k;${names.map(n=>`${n}=${local}k`).join(';')}`},
  {name:'Cisco-AVPair',value:`QOS-FLOW;${names.map(n=>`${n}=${flow}k`).join(';')};Real=${Math.min(flow,real)}k`},
  {name:'Cisco-AVPair',value:`QOS-CDN;total=${local}k`},
  {name:'Cisco-AVPair',value:`QOS-CDN-MEMBERS;${names.map(n=>`${n}=1`).join(';')}`},
  {name:'Cisco-AVPair',value:`QOS-INTERNATIONAL;total=${real}k`},
  {name:'Cisco-AVPair',value:'QOS-INTERNATIONAL-MEMBERS;Real=1'},
];}
function plan(){
 const rec=(kind,id,info,custom=[],level)=>({target:{service:570,kind,id},info,custom,...(level?{level}:{})});
 return normalizeCatalogue({source_host:'192.0.2.20',price_field:'default-price',currency:'USD',billing_mode:'full-calendar-month',quota_bytes_per_mb:1000000,quota_timezone:'UTC',settings:{timezone:'UTC'},services:[{id:570,name:'Source service',records:[
  rec('service',570,{'service-name':'Source service','service-pool':'Source Pool','service-upload':'0k','service-download':'2000k','expiry-unit':0,'expiry-value':1,'default-price':13,'service-price':1000000,'service-resetfup':0.3,'monthly-account':1,'monthly-start':5,'charge-entire-month':0,'dns-primary':'192.0.2.53','dns-secondary':'192.0.2.54','address-list':'Source list'}),
  rec('attributes',570,{},attributes()),rec('time',570,{dynamic:0,tquota:'00:00'}),
  rec('daily',577,{abovemb:3000,basic:'0k/2000k',poolname:'Source Pool',primarydns:'192.0.2.53',secondarydns:'192.0.2.54',addresslist:'Source FUP'},attributes(2000,8000,900),1),
  rec('daily',589,{abovemb:6000,basic:'0k/8000k',poolname:'Source Pool',primarydns:'',secondarydns:'',addresslist:''},attributes(2000,6000,600),2),
 ]}]}).plans[0];
}

test('complete service edits rebuild every derivative while preserving immutable import provenance',()=>{
 const existing=plan(),settings=copy(existing.service_settings),before=JSON.stringify(existing);
 settings.billing.unit='day';settings.billing.count=45;
 settings.quota.bytes_per_mb=1048576;settings.quota.timezone='America/New_York';
 Object.assign(settings.base,{download_kbps:4000,framed_pool:'Local custom pool',dns_primary:'198.51.100.53',dns_secondary:'198.51.100.54',address_list:'Local address list',custom:attributes(3500,18000,3000),base_rate:'forged',threshold_bytes:-1,coa_attributes:[{name:'unsafe',value:'ignored'}],reply_attributes:[]});
 settings.base.custom.push({name:'Cisco-AVPair',value:'QOS-QUEUE;Real=cake;WhatsApp=fq_codel'});
 Object.assign(settings.daily_fup[0],{threshold_mb:4000,download_kbps:4500,framed_pool:'',dns_primary:'',dns_secondary:'',address_list:'',custom:attributes(3000,12000,2000),threshold_bytes:-1});
 settings.daily_fup[1].threshold_mb=9000;
 const input={name:'Local plan',price_cents:1599,currency:'eur',service_settings:settings},inputBefore=JSON.stringify(input);
 const edited=editImportedService(existing,input),s=edited.service_settings;
 assert.equal(JSON.stringify(existing),before);assert.equal(JSON.stringify(input),inputBefore);
 assert.equal(edited.name,'Local plan');assert.equal(edited.price_cents,1599);assert.equal(edited.currency,'EUR');assert.equal(edited.cycle_days,45);assert.equal(edited.up_kbps,0);
 assert.equal(edited.daily_quota_bytes,4000*1048576);assert.equal(edited.down_kbps,4000);assert.equal(edited.fup_down_kbps,4500);assert.equal(edited.international_kbps,3500);
 assert.equal(s.base.base_rate,'0k/4000k');assert.equal(s.base.threshold_bytes,0);assert.equal(s.daily_fup[0].threshold_bytes,4000*1048576);
 assert.equal(s.base.coa_attributes[0].value,'0k/4000k');assert.ok(s.base.coa_attributes.some(a=>a.value==='QOS-QUEUE;Real=cake;WhatsApp=fq_codel'));
 assert.ok(s.base.reply_attributes.some(a=>a.name==='Framed-Pool'&&a.value==='Local custom pool'));assert.ok(s.base.reply_attributes.some(a=>a.name==='MS-Primary-DNS-Server'&&a.value==='198.51.100.53'));
 assert.ok(!s.daily_fup[0].reply_attributes.some(a=>['Framed-Pool','MS-Primary-DNS-Server','MS-Secondary-DNS-Server','Mikrotik-Address-List'].includes(a.name)),'Explicit blank network values must omit the attributes');
 assert.deepEqual(s.source,existing.service_settings.source);assert.deepEqual(s.source_snapshot,existing.service_settings.source_snapshot);assert.equal(edited.source_hash,existing.source_hash);
 assert.equal(s.billing.invoice_price_cents,1599);assert.equal(s.billing.invoice_currency,'EUR');assert.equal(s.billing.anchor_day,5);assert.equal(s.billing.honor_source_anchor,false);
 assert.deepEqual(s.billing.source_prices,existing.service_settings.billing.source_prices);assert.equal(edited.local_edited,true);
});

test('daily stages can be added, removed and reordered without forging source identities',()=>{
 const existing=plan(),first=copy(existing.service_settings.daily_fup[0]);
 const added={kind:'daily',level:3,threshold_mb:9000,download_kbps:3500,upload_kbps:0,custom:attributes(1800,5000,1000)};
 const edited=editImportedService(existing,{service_settings:{daily_fup:[added,first]}}),stages=edited.service_settings.daily_fup;
 assert.deepEqual(stages.map(s=>s.level),[1,3]);assert.equal(stages[0].source_id,577);assert.equal(stages[0].local,undefined);
 assert.ok(stages[1].source_id>589);assert.equal(stages[1].local,true);assert.equal(stages[1].framed_pool,'Source Pool');assert.equal(stages[1].dns_primary,'192.0.2.53');
 const again=editImportedService({...existing,...edited},{service_settings:copy(edited.service_settings)});assert.equal(again.service_settings.daily_fup[1].source_id,stages[1].source_id);assert.equal(again.service_settings.daily_fup[1].local,true);
 const unlimited=editImportedService(existing,{service_settings:{daily_fup:[]}});assert.equal(unlimited.daily_quota_bytes,0);assert.equal(unlimited.service_settings.daily_fup.length,0);assert.equal(unlimited.fup_down_kbps,unlimited.down_kbps);
 assert.equal(unlimited.service_settings.source_snapshot.records.filter(r=>r.target.kind==='daily').length,2);
});

test('invalid editable policies fail without mutating the original plan or provenance',()=>{
 const edits=[
  s=>s.base.upload_kbps=1000,s=>s.base.download_kbps=63,s=>s.base.dns_primary='bad',s=>s.base.framed_pool='pool\nother',
  s=>s.quota.timezone='Unknown/Nowhere',s=>s.quota.bytes_per_mb=1024,s=>s.quota.unit='GB',s=>s.quota.reset='weekly',
  s=>s.billing.unit='week',s=>s.billing.count=0,s=>s.billing.anchor_day=6,s=>s.billing.prorate_first_period=true,
  s=>s.source.hash='forged',s=>s.source_snapshot.name='forged',s=>s.time_quota.dynamic=1,s=>s.base.source_id=999,
  s=>s.base.custom.push({name:'Filter-Id',value:'2000/2000'}),s=>s.base.custom[1].value='QOS-FLOW;Real=3000k',
  s=>s.base.custom=s.base.custom.filter(a=>!a.value.startsWith('QOS-CDN;')),
  s=>s.base.custom.push({name:'Cisco-AVPair',value:'QOS-QUEUE;Real=unsupported'}),
  s=>s.base.custom.push({name:'Cisco-AVPair',value:'QOS;2020=2000k'}),
  s=>s.base.custom.push({name:'Cisco-AVPair',value:'QOS-FLOW;2020=1000k'}),
  s=>s.base.custom.push({name:'Cisco-AVPair',value:'QOS-QUEUE;2020=cake'}),
  s=>s.base.custom.push({name:'Cisco-AVPair',value:'QOS-QUEUE;Real=cake;Real=fq_codel'}),
  s=>s.daily_fup[0].source_id=999,s=>s.daily_fup[1].source_id=s.daily_fup[0].source_id,
  s=>s.daily_fup[1].level=s.daily_fup[0].level,s=>s.daily_fup[1].threshold_mb=s.daily_fup[0].threshold_mb,
  s=>s.daily_fup[0].threshold_mb=10000,s=>s.daily_fup=Array(33).fill(copy(s.daily_fup[0])),
 ];
 for(const mutate of edits){const existing=plan(),before=JSON.stringify(existing),settings=copy(existing.service_settings);mutate(settings);assert.throws(()=>editImportedService(existing,{service_settings:settings}),{status:400});assert.equal(JSON.stringify(existing),before);}
 const existing=plan();
 for(const input of [{service_settings:null},{service_settings:{base:null}},{service_settings:{daily_fup:null}},{service_settings:{billing:null}},{service_settings:{quota:null}},{price_cents:12.5},{currency:'EURO'},{source_hash:'forged'}])assert.throws(()=>editImportedService(existing,input),{status:400});
});

test('policy identity changes for custom per-flow and queue changes even when basic speeds do not change',()=>{
 const existing=plan(),settings=copy(existing.service_settings);
 settings.daily_fup[1].custom[1].value=settings.daily_fup[1].custom[1].value.replace('Real=600k','Real=500k');
 settings.daily_fup[1].custom.push({name:'Cisco-AVPair',value:'QOS-QUEUE;Real=cake'});
 const edited=editImportedService(existing,{service_settings:settings}),before=buildRatePolicy(existing,6000000000,'dashboard-split'),after=buildRatePolicy(edited,6000000000,'dashboard-split');
 assert.notEqual(before,after);assert.deepEqual(policyFields(after).radius_attributes.slice(1),settings.daily_fup[1].custom);assert.equal(edited.down_kbps,existing.down_kbps);
});

test('a complete edit rejects policies too large for an authenticated CoA packet',()=>{
 const existing=plan(),settings=copy(existing.service_settings),keys=['Unlimited','Real',...names];
 const padded=(value,length=220)=>'0'.repeat(length)+value+'k';
 settings.base.custom=[...keys.map(key=>({name:'Cisco-AVPair',value:`QOS;${key}=${padded(key==='Unlimited'?0:2000)}`})),...keys.filter(k=>k!=='Unlimited').map(key=>({name:'Cisco-AVPair',value:`QOS-FLOW;${key}=${padded(1000)}`}))];
 assert.ok(settings.base.custom.every(a=>Buffer.byteLength(a.value)<=247));
 assert.throws(()=>editImportedService(existing,{service_settings:settings}),/4096-byte CoA packet/);
});

test('FUP group totals respect the base cap without rewriting item or flow speeds',()=>{
 const existing=plan(),settings=copy(existing.service_settings);
 const stage=settings.daily_fup[0],total=stage.custom.find(a=>a.value.startsWith('QOS-CDN;'));
 total.value='QOS-CDN;total=15000k';
 assert.throws(()=>editImportedService(existing,{service_settings:settings}),/FUP 1.*CDN requested 15000.*10000.*5000/);
 total.value='QOS-CDN;total=9000k';
 const saved=editImportedService(existing,{service_settings:settings});
 assert.deepEqual(saved.service_settings.daily_fup[0].custom,stage.custom);
});
