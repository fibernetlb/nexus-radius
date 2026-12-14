import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {normalizeCatalogue,editImportedService} from '../src/imported-service.mjs';
import {createDraft,buildPayload,parseQos,setQosEntry,getCustomText,setCustomText,removeQosFamilies,addFup,removeFup} from '../public/service-matrix.js';

const catalogue=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url),'utf8'));
const plans=normalizeCatalogue(catalogue).plans.map((plan,index)=>({...plan,id:`matrix-service-${index}`,edit_revision:0}));
const apply=(plan,payload)=>{const {edit_revision,...input}=payload;return editImportedService(plan,input);};

test('matrix opening and saving all seven services preserves every ordered policy and provenance snapshot',()=>{
  assert.equal(plans.length,7);
  for(const plan of plans){
    const original=structuredClone(plan),draft=createDraft(plan),payload=buildPayload(draft),edited=apply(plan,payload);
    assert.equal(payload.edit_revision,0);assert.equal(payload.name,plan.name);assert.equal(payload.price_cents,plan.price_cents);assert.equal(payload.currency,plan.currency);
    assert.deepEqual(edited.service_settings.base,plan.service_settings.base);
    assert.deepEqual(edited.service_settings.daily_fup,plan.service_settings.daily_fup);
    assert.deepEqual(edited.service_settings.source,plan.service_settings.source);
    assert.deepEqual(edited.service_settings.source_snapshot,plan.service_settings.source_snapshot);
    assert.deepEqual(edited.service_settings.time_quota,plan.service_settings.time_quota);
    assert.equal(edited.source_hash,plan.source_hash);assert.equal(edited.service_settings.billing.count,1);assert.equal(edited.service_settings.billing.unit,'month');
    assert.deepEqual(plan,original,'Creating or saving a draft must not mutate the loaded service');
  }
});

test('matrix billing, quota, network and structured QoS changes remain accepted as one complete backend policy',()=>{
  const plan=plans[0],draft=createDraft(plan),base=draft.stages[0];
  Object.assign(draft.fields,{name:'Matrix edited service',price:'16.99',currency:'eur',unit:'day',period:'45',mb:'1048576',timezone:'America/New_York'});
  Object.assign(base,{download_kbps:'4000',framed_pool:'Matrix pool',dns_primary:'198.51.100.53',dns_secondary:'198.51.100.54',address_list:'Matrix address list'});
  const originalFamilies=base.custom.map(a=>a.value.split(';')[0]);
  setQosEntry(base,'QOS','Real','4000k');setQosEntry(base,'QOS-FLOW','Real','3000k');setQosEntry(base,'QOS-QUEUE','Real','cake');
  setQosEntry(base,'QOS-CDN','total','16000k');setQosEntry(base,'QOS-CDN-MEMBERS','WhatsApp','');
  draft.stages[1].threshold_mb='4000';draft.stages[2].threshold_mb='9000';
  const payload=buildPayload(draft),edited=apply(plan,payload),q=parseQos(edited.service_settings.base);
  assert.equal(edited.price_cents,1699);assert.equal(edited.currency,'EUR');assert.equal(edited.cycle_days,45);
  assert.equal(edited.service_settings.quota.bytes_per_mb,1048576);assert.equal(edited.service_settings.daily_fup[0].threshold_bytes,4000*1048576);
  assert.equal(edited.service_settings.base.framed_pool,'Matrix pool');assert.equal(edited.service_settings.base.dns_primary,'198.51.100.53');
  assert.equal(q.groups.get('Real'),'4000k');assert.equal(q.flows.get('Real'),'3000k');assert.equal(q.queues.get('Real'),'cake');assert.equal(q.categories.get('CDN').total,'16000k');assert.ok(!q.categories.get('CDN').members.includes('WhatsApp'));
  assert.deepEqual(base.custom.slice(0,originalFamilies.length).map(a=>a.value.split(';')[0]),originalFamilies,'Structured edits keep the ordered attribute families in place');
  assert.deepEqual(edited.service_settings.source_snapshot,plan.service_settings.source_snapshot);
  assert.ok(!Object.hasOwn(payload.service_settings.base,'_customText'));assert.ok(!Object.hasOwn(payload.service_settings.base,'international_kbps'));
});

test('matrix updates numeric QoS aliases without creating a duplicate named group or dropping unknown draft text',()=>{
  const draft=createDraft(plans[0]),stage=draft.stages[0];
  const text=getCustomText(stage).replaceAll(';Real=',';1220=');setCustomText(stage,text);
  setQosEntry(stage,'QOS','Real','3000k');setQosEntry(stage,'QOS-FLOW','Real','2000k');
  const q=parseQos(stage);assert.equal(q.groups.get('1220'),'3000k');assert.equal(q.groups.has('Real'),false);assert.equal(q.flows.get('1220'),'2000k');
  assert.doesNotThrow(()=>apply(plans[0],buildPayload(draft)));
  const invalid=getCustomText(stage)+'\nUNSUPPORTED;keep=this\n\n';setCustomText(stage,invalid);
  assert.equal(getCustomText(stage),invalid);assert.ok(stage.custom.some(a=>a.value==='UNSUPPORTED;keep=this'));
  const before=structuredClone(draft);assert.throws(()=>buildPayload(draft),error=>error.field==='stages.0.custom');assert.deepEqual(draft,before);assert.equal(getCustomText(stage),invalid);
  const malformed=createDraft(plans[0]),originalText=getCustomText(malformed.stages[0]),malformedText=originalText.replace(/;Real=[^;\n]+/,';Reala');assert.notEqual(malformedText,originalText,'The fixture must contain the group being made malformed');setCustomText(malformed.stages[0],malformedText);
  setQosEntry(malformed.stages[0],'QOS','Real','3000k');assert.ok(getCustomText(malformed.stages[0]).includes(';Reala;'),'Structured editing cannot silently repair or erase malformed raw text');assert.throws(()=>buildPayload(malformed),error=>error.field==='stages.0.custom');
});

test('raw ordered attribute editing, optional category removal and invalid flow caps never discard a draft',()=>{
  const draft=createDraft(plans[0]),stage=draft.stages[0],original=getCustomText(stage).split('\n');
  const reordered=[original[2],...original.slice(0,2),...original.slice(3)].join('\n');setCustomText(stage,reordered);
  const edited=apply(plans[0],buildPayload(draft));assert.deepEqual(edited.service_settings.base.custom.map(a=>a.value),reordered.split('\n'));
  removeQosFamilies(stage,['QOS-CDN','QOS-CDN-MEMBERS']);const without=apply(plans[0],buildPayload(draft));assert.equal(parseQos(without.service_settings.base).categories.has('CDN'),false);
  setQosEntry(stage,'QOS-FLOW','Real','3000k');const before=structuredClone(draft);assert.throws(()=>buildPayload(draft),error=>error.field==='stages.0.custom'&&/flow limit/.test(error.message));assert.deepEqual(draft,before);
});

test('matrix adds and removes FUP profiles without forging identities and can save the newly allocated profile again',()=>{
  const plan=plans[0],draft=createDraft(plan),added=addFup(draft);
  assert.equal(added.source_id,undefined);assert.equal(added.level,'3');assert.equal(added.threshold_mb,'');
  assert.throws(()=>buildPayload(draft),error=>error.field==='stages.3.threshold_mb');added.threshold_mb='9000';added.download_kbps='3500';
  removeFup(draft,1);const edited=apply(plan,buildPayload(draft));assert.deepEqual(edited.service_settings.daily_fup.map(s=>s.level),[2,3]);assert.equal(edited.service_settings.daily_fup[1].local,true);
  assert.ok(edited.service_settings.daily_fup[1].source_id);assert.deepEqual(edited.service_settings.source_snapshot,plan.service_settings.source_snapshot);
  const saved={...plan,...edited,edit_revision:1},again=createDraft(saved);again.stages[2].threshold_mb='10000';const repeated=buildPayload(again);
  assert.equal(repeated.edit_revision,1);assert.equal(repeated.service_settings.daily_fup[1].source_id,edited.service_settings.daily_fup[1].source_id);assert.doesNotThrow(()=>apply(saved,repeated));
  assert.throws(()=>removeFup(again,0));
});

test('matrix rejects blank, invalid and incompatible raw inputs without mutation or numeric coercion',()=>{
  const edits=[
    d=>d.fields.price='',d=>d.fields.price='1.234',d=>d.fields.name='',d=>d.fields.currency='US',d=>d.fields.timezone='Unknown/Nowhere',d=>d.fields.mb='1024',d=>d.fields.period='',
    d=>d.stages[0].download_kbps='',d=>d.stages[0].upload_kbps='1000',d=>d.stages[0].dns_primary='01.2.3.4',d=>d.stages[1].threshold_mb='',d=>d.stages[1].threshold_mb='0',
    d=>d.stages[1].threshold_mb='0.0000001',d=>d.stages[2].level=d.stages[1].level,d=>d.stages[2].source_id=99999,
  ];
  for(const edit of edits){const draft=createDraft(plans[0]);edit(draft);const before=structuredClone(draft);assert.throws(()=>buildPayload(draft),error=>Boolean(error.field));assert.deepEqual(draft,before);}
});

test('manual service matrix adapter preserves every supported billing, quota and local/international rate field',()=>{
  const row={id:'manual',name:'Manual service',price_cents:950,currency:'USD',cycle_days:30,daily_quota_bytes:6*1073741824,down_kbps:10000,up_kbps:5000,fup_down_kbps:2000,fup_up_kbps:1000,international_kbps:8000,fup_international_kbps:1500,edit_revision:4};
  const draft=createDraft(row);assert.equal(draft.imported,false);assert.equal(draft.fields.mb,'1073741824');assert.equal(draft.stages[1].threshold_mb,'6');
  assert.deepEqual(buildPayload(draft),{name:'Manual service',price_cents:950,currency:'USD',edit_revision:4,cycle_days:30,daily_quota_bytes:6*1073741824,down_kbps:10000,up_kbps:5000,fup_down_kbps:2000,fup_up_kbps:1000,international_kbps:8000,fup_international_kbps:1500});
  draft.stages[0].international_kbps='';draft.stages[1].international_kbps='';const payload=buildPayload(draft);assert.equal(payload.international_kbps,null);assert.equal(payload.fup_international_kbps,null);
  assert.throws(()=>addFup(draft));assert.throws(()=>removeFup(draft,1));draft.stages[1].threshold_mb='';assert.throws(()=>buildPayload(draft),error=>error.field==='stages.1.threshold_mb');
});
