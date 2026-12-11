import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCatalogue, selectImportedStage, validateImportedRadiusAttributes } from '../src/imported-service.mjs';
import { buildRatePolicy, policyFields } from '../src/rate-profile.mjs';
import { buildCoAPacket } from '../src/coa.mjs';

const copy = value => JSON.parse(JSON.stringify(value));
const custom = (cdn = 10000, realFlow = 1800) => [
  {name:'Cisco-AVPair',value:`QOS;Unlimited=0k;Real=2000k;WhatsApp=${cdn}k;FBCache=${cdn}k;GGCache=${cdn}k;Akamai=${cdn}k;Media=${cdn}k;Cache=${cdn}k;Online=${cdn}k`},
  {name:'Cisco-AVPair',value:`QOS-FLOW;WhatsApp=1000k;FBCache=1000k;GGCache=1000k;Akamai=1000k;Media=2000k;Cache=2000k;Online=2000k;Real=${realFlow}k`},
  {name:'Cisco-AVPair',value:`QOS-CDN;total=${cdn}k`},
  {name:'Cisco-AVPair',value:'QOS-CDN-MEMBERS;WhatsApp=1;FBCache=1;GGCache=1;Akamai=1;Media=1;Cache=1;Online=1'},
  {name:'Cisco-AVPair',value:'QOS-INTERNATIONAL;total=2000k'},
  {name:'Cisco-AVPair',value:'QOS-INTERNATIONAL-MEMBERS;Real=1'},
];
function bundle() {
  const record = (kind,id,info,attrs=[],level) => ({target:{service:8001,kind,id},info,custom:attrs,...(level===undefined?{}:{level})});
  return {source_host:'192.0.2.20',source_radius:'192.0.2.10',revision:5,captured_at:'2000-01-01T00:00:00Z',excluded_pending_drafts:2,price_field:'default-price',currency:'USD',quota_bytes_per_mb:1000000,quota_timezone:'Asia/Beirut',settings:{timezone:'Etc/UTC',qos_groups:{revision:1}},services:[{id:8001,name:'Example tier A',records:[
    record('service',8001,{'service-name':'Example tier A','service-pool':'Example pool with spaces','service-upload':'0k','service-download':'2000k','expiry-unit':0,'expiry-value':1,'default-price':12.75,'service-price':72.5,'service-resetfup':0.45,'monthly-account':1,'monthly-start':9,'charge-entire-month':0,'dns-primary':'192.0.2.2','dns-secondary':'192.0.2.6','address-list':'Example normal'}),
    record('attributes',8001,{},custom()),record('time',8001,{dynamic:0,tquota:'00:00'}),
    record('daily',9001,{abovemb:3000,basic:'0k/2000k',poolname:'Example pool with spaces',primarydns:'192.0.2.2',secondarydns:'192.0.2.6',addresslist:'Example FUP'},custom(8000,1200),1),
    record('daily',9002,{abovemb:6000,basic:'0k/8000k',poolname:'Example pool with spaces',primarydns:'',secondarydns:'',addresslist:''},custom(6000,600),2),
  ]}]};
}
const normalized = () => normalizeCatalogue(bundle()).plans[0];

test('normalization preserves source prices, calendar metadata, unlimited upload and every ordered QoS attribute',()=>{
  const plan=normalized(),s=plan.service_settings;
  assert.equal(plan.price_cents,1275);assert.equal(plan.currency,'USD');assert.equal(plan.up_kbps,0);
  assert.equal(s.billing.unit,'month');assert.equal(s.billing.count,1);assert.equal(s.billing.anchor_day,9);assert.equal(s.billing.monthly_account,true);
  assert.equal(s.billing.activation_mode,'full_calendar_period');assert.equal(s.billing.prorate_first_period,false);assert.equal(s.billing.honor_source_anchor,false);
  assert.deepEqual(s.billing.source_prices,{service_price:72.5,default_price:12.75});assert.equal(s.billing.reset_fup_price,0.45);
  assert.equal(s.quota.timezone,'Asia/Beirut');assert.equal(s.base.framed_pool,'Example pool with spaces');
  assert.deepEqual(s.base.custom,custom());assert.equal(s.base.coa_attributes.length,7);
  assert.equal(s.daily_fup[1].download_kbps,8000,'Source FUP basic increase must be preserved rather than corrected');
  assert.equal(s.daily_fup[1].dns_primary,'192.0.2.2');assert.equal(s.daily_fup[1].dns_secondary,'192.0.2.6');
  assert.equal(s.daily_fup[1].address_list,'');assert.ok(!s.daily_fup[1].reply_attributes.some(a=>a.name==='Mikrotik-Address-List'));
  assert.equal(s.base.custom[0].value.startsWith('QOS;Unlimited=0k;'),true);
});

test('both daily FUP boundaries select exactly the matching complete policy and restore the base after reset',()=>{
  const plan=normalized(),s=plan.service_settings;
  assert.equal(selectImportedStage(s,2999999999).level,0);
  assert.equal(selectImportedStage(s,3000000000).level,1);
  assert.equal(selectImportedStage(s,5999999999).level,1);
  assert.equal(selectImportedStage(s,6000000000).level,2);
  const normal=buildRatePolicy(plan,0,'dashboard-split'),first=buildRatePolicy(plan,3000000000,'dashboard-split'),second=buildRatePolicy(plan,6000000000,'dashboard-split');
  assert.notEqual(normal,first);assert.notEqual(first,second);assert.equal(buildRatePolicy(plan,0,'dashboard-split'),normal);
  const fields=policyFields(second);assert.equal(fields.stage_level,2);assert.equal(fields.radius_attributes[0].value,'0k/8000k');
  assert.deepEqual(fields.radius_attributes.slice(1),custom(6000,600));
  assert.ok(fields.reply_attributes.some(a=>a.name==='Framed-Pool'));assert.ok(!fields.radius_attributes.some(a=>a.name==='Framed-Pool'));
  assert.throws(()=>buildRatePolicy(plan,0,'filter-id'),/dashboard-split NAS/);
});

test('stable import identity ignores fetch metadata but changes for meaningful policy or unit changes',()=>{
  const source=bundle(),first=normalizeCatalogue(source);
  source.captured_at='2026-12-09T12:00:00Z';source.revision=10;
  const next=normalizeCatalogue(source);assert.equal(first.source.hash,next.source.hash);assert.equal(first.plans[0].source_hash,next.plans[0].source_hash);
  source.services[0].records[3].custom[1].value=source.services[0].records[3].custom[1].value.replace('Real=1200k','Real=1100k');
  const edited=normalizeCatalogue(source);assert.notEqual(next.plans[0].source_hash,edited.plans[0].source_hash);
  assert.notEqual(buildRatePolicy(next.plans[0],3000000000,'dashboard-split'),buildRatePolicy(edited.plans[0],3000000000,'dashboard-split'));
  source.quota_bytes_per_mb=1048576;assert.equal(normalizeCatalogue(source).plans[0].daily_quota_bytes,3000*1048576);
});

test('unknown units, prices, duplicate identities, active unsupported quotas and unsafe attributes fail before import',()=>{
  for(const mutate of [b=>delete b.quota_bytes_per_mb,b=>b.quota_bytes_per_mb=1024,b=>b.price_field='service-price',b=>b.currency='LBP',b=>b.services.push(copy(b.services[0])),b=>b.services[0].records[4].info.abovemb=3000,b=>b.services[0].records[2].info.dynamic=1,b=>b.services[0].records[0].info['burst-download']='9000k',b=>b.services[0].records[1].custom[0].value='QOS;Unlimited=0k;Real=2000k',b=>b.services[0].records[1].custom.push({name:'Tunnel-Password',value:'invalid'}),b=>b.services[0].records[0].info['service-pool']='%{exec:bad}',b=>b.services[0].records[0].info['dns-primary']='not-an-ip']){
    const value=bundle();mutate(value);assert.throws(()=>normalizeCatalogue(value),{status:400});
  }
});

test('sanitized import snapshots exclude security and subscriber counters without leaking them into hashes or plans',()=>{
  const source=bundle();source.services[0].records[0].info.password='private-input';source.services[0].records[0].info.resellers=['unneeded'];
  source.settings.secret='private-key';source.settings.nested={token:'private-token',normal:'kept'};
  const result=normalizeCatalogue(source),serialized=JSON.stringify(result);
  assert.ok(!serialized.includes('private-'));assert.equal(result.settings.nested.normal,'kept');
});

function vendors(packet){const out=[];for(let pos=20;pos<packet.length;pos+=packet[pos+1])if(packet[pos]===26){const end=pos+packet[pos+1];out.push({vendor:packet.readUInt32BE(pos+2),type:packet[pos+6],value:packet.subarray(pos+8,end).toString()});}return out;}
test('CoA serializes all six repeated Cisco VSAs in source order without sending address-pool or DNS attributes',()=>{
  const plan=normalized(),fields=policyFields(buildRatePolicy(plan,6000000000,'dashboard-split'));
  const args={secret:'SyntheticRadiusSecret2026',username:'fixture',session_id:'session-fixture',nas_ip:'192.0.2.20',framed_ip:'100.64.0.2',...fields};
  const packet=buildCoAPacket(args),vsas=vendors(packet);
  assert.equal(packet[0],43);assert.equal(vsas.length,7);assert.equal(vsas[0].vendor,14988);assert.equal(vsas[0].type,8);assert.equal(vsas[0].value,'0k/8000k');
  assert.deepEqual(vsas.slice(1).map(a=>({name:'Cisco-AVPair',value:a.value})),custom(6000,600));
  const types=[];for(let p=20;p<packet.length;p+=packet[p+1])types.push(packet[p]);assert.ok(!types.includes(88));
  const disconnected=buildCoAPacket({...args,disconnect:true,radius_attributes:[{name:'unsafe',value:'bad'}]});assert.equal(disconnected[0],40);assert.equal(vendors(disconnected).length,0);
});

test('raw imported CoA data is bounded and cannot introduce unsupported or duplicate policy attributes',()=>{
  const attrs=normalized().service_settings.base.coa_attributes;
  assert.throws(()=>validateImportedRadiusAttributes([...attrs,{name:'Framed-Pool',value:'pool'}],{shapingOnly:true}),/Unsupported/);
  assert.throws(()=>validateImportedRadiusAttributes([...attrs,{name:'Cisco-AVPair',value:'QOS-CDN;total=10000k'}]),/Duplicate/);
  assert.throws(()=>validateImportedRadiusAttributes(attrs.map(a=>a.name==='Cisco-AVPair'?{...a,value:a.value+'\n'}:a)),/printable/);
  assert.throws(()=>validateImportedRadiusAttributes(attrs.map(a=>a.name==='Mikrotik-Rate-Limit'?{...a,value:'100k/2000k'}:a)),/unlimited upload/);
  assert.throws(()=>validateImportedRadiusAttributes([...attrs,{name:'Cisco-AVPair',value:'QOS-FLOW;constructor=1000k'}]),/Unknown/);
  assert.throws(()=>buildCoAPacket({secret:'SyntheticRadiusSecret2026',username:'fixture',session_id:'id',radius_attributes:[...attrs,{name:'Cisco-AVPair',value:'QOS-FLOW;Real=2500k'}]}),/Duplicate|exceeds/);
});
