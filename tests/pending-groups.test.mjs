import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {normalizeCatalogue,editImportedService} from '../src/imported-service.mjs';
import {buildRatePolicy,policyFields} from '../src/rate-profile.mjs';
import {createService} from '../src/service.mjs';
import {createDraft,buildPayload,pendingGroups,addPendingGroup,removePendingGroup,setPendingGroup,addFup} from '../public/service-matrix.js';

const catalogue=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url),'utf8'));
const source={...normalizeCatalogue(catalogue).plans[0],id:'pending-plan',edit_revision:0};
const apply=(plan,payload)=>{const {edit_revision,...input}=payload;return {...plan,...editImportedService(plan,input),edit_revision:plan.edit_revision+1};};
const group=()=>({id:'local_video',name:'Video',speed_kbps:8000,flow_kbps:null,queue:''});
const stateWith=(value)=>{const settings=structuredClone(source.service_settings);settings.base.editor_profile_settings=value;return settings;};

test('pending group save and reload preserves configuration while every effective wire policy remains identical',()=>{
  const draft=createDraft(source),before=structuredClone(source);
  const added=addPendingGroup(draft,{id:'local_video',name:' Video ',speed_kbps:8000});
  assert.equal(added.name,'Video');assert.equal(pendingGroups(draft.stages[0])[0].flow_kbps,'');
  assert.equal(draft.stages.every(stage=>pendingGroups(stage).length===1),true);
  setPendingGroup(draft.stages[0],'local_video','speed_kbps','9000');
  setPendingGroup(draft.stages[0],'local_video','flow_kbps','3000');
  setPendingGroup(draft.stages[0],'local_video','queue','cake');
  const saved=apply(source,buildPayload(draft)),reloaded=createDraft(saved);
  assert.deepEqual(pendingGroups(reloaded.stages[0]),[{id:'local_video',name:'Video',speed_kbps:9000,flow_kbps:3000,queue:'cake'}]);
  assert.equal(pendingGroups(reloaded.stages[1])[0].flow_kbps,null);
  for(const used of [0,3000000000,6000000000,100000000000]){
    assert.equal(buildRatePolicy(saved,used,'dashboard-split'),buildRatePolicy(source,used,'dashboard-split'));
    assert.deepEqual(policyFields(buildRatePolicy(saved,used,'dashboard-split')),policyFields(buildRatePolicy(source,used,'dashboard-split')));
  }
  for(const [index,stage] of [saved.service_settings.base,...saved.service_settings.daily_fup].entries()){
    const original=[source.service_settings.base,...source.service_settings.daily_fup][index];
    assert.deepEqual(stage.custom,original.custom);assert.deepEqual(stage.coa_attributes,original.coa_attributes);assert.deepEqual(stage.reply_attributes,original.reply_attributes);assert.equal(stage.upload_kbps,0);
  }
  assert.deepEqual(saved.service_settings.source,source.service_settings.source);assert.deepEqual(saved.service_settings.source_snapshot,source.service_settings.source_snapshot);assert.deepEqual(source,before);
  assert.deepEqual(apply(saved,buildPayload(reloaded)).service_settings.base,saved.service_settings.base);
});

test('pending groups follow FUP cloning and can be removed from every stage without leaving empty metadata',()=>{
  const draft=createDraft(source);addPendingGroup(draft,{id:'local_video',name:'Video',speed_kbps:0});
  const fup=addFup(draft);fup.threshold_mb='9000';
  assert.deepEqual(pendingGroups(fup),pendingGroups(draft.stages[0]));assert.notEqual(pendingGroups(fup),pendingGroups(draft.stages[0]));
  setPendingGroup(fup,'local_video','flow_kbps','64000');
  const saved=apply(source,buildPayload(draft));assert.ok(saved.service_settings.daily_fup.at(-1).source_id);assert.equal(pendingGroups(saved.service_settings.daily_fup.at(-1))[0].flow_kbps,64000);
  const reloaded=createDraft(saved);removePendingGroup(reloaded,'local_video');
  const removal=buildPayload(reloaded);assert.ok([removal.service_settings.base,...removal.service_settings.daily_fup].every(stage=>stage.editor_profile_settings?.groups.length===0));
  const removed=apply(saved,removal);assert.ok([removed.service_settings.base,...removed.service_settings.daily_fup].every(stage=>!Object.hasOwn(stage,'editor_profile_settings')));
  const partial=editImportedService(saved,{service_settings:{base:{download_kbps:saved.down_kbps}}});assert.deepEqual(pendingGroups(partial.service_settings.base),pendingGroups(saved.service_settings.base));
  removePendingGroup(draft,'local_video');assert.ok(draft.stages.every(stage=>!Object.hasOwn(stage,'editor_profile_settings')));
  assert.ok([buildPayload(draft).service_settings.base,...buildPayload(draft).service_settings.daily_fup].every(stage=>!Object.hasOwn(stage,'editor_profile_settings')));
});

test('no-op or explicitly empty pending settings keep original stages unchanged',()=>{
  const draft=createDraft(source),payload=buildPayload(draft),edited=apply(source,payload);
  assert.deepEqual(edited.service_settings.base,source.service_settings.base);assert.deepEqual(edited.service_settings.daily_fup,source.service_settings.daily_fup);
  draft.stages[0].editor_profile_settings={groups:[]};assert.ok(!Object.hasOwn(buildPayload(draft).service_settings.base,'editor_profile_settings'));
  assert.deepEqual(editImportedService(source,{service_settings:stateWith({groups:[]})}).service_settings.base,source.service_settings.base);
});

test('invalid pending metadata is rejected by browser and server without changing drafts or loaded plans',()=>{
  const invalid=[
    null,[],{}, {groups:null}, {groups:[group()],upload_kbps:1000},
    {groups:[{...group(),id:'Unsafe'}]}, {groups:[{...group(),id:'a'.repeat(65)}]},
    {groups:[{...group(),name:'Real'}]}, {groups:[{...group(),name:' international '}]},
    {groups:[{...group(),name:'Grouped profiles'}]}, {groups:[{...group(),name:'FUP profile 10'}]},
    {groups:[{...group(),name:'\nVideo'}]}, {groups:[{...group(),name:'x'.repeat(121)}]},
    {groups:[{...group(),name:'${secret}'}]}, {groups:[{...group(),speed_kbps:''}]},
    {groups:[{...group(),speed_kbps:63}]}, {groups:[{...group(),speed_kbps:-1}]},
    {groups:[{...group(),speed_kbps:1.5}]}, {groups:[{...group(),speed_kbps:1000001}]},
    {groups:[{...group(),speed_kbps:true}]}, {groups:[{...group(),flow_kbps:8001}]},
    {groups:[{...group(),flow_kbps:0}]}, {groups:[{...group(),queue:'unsafe'}]},
    {groups:[{...group(),custom:[]}]}, {groups:[group(),group()]},
    {groups:[group(),{...group(),id:'another',name:' video '}]},
    {groups:Array.from({length:33},(_,index)=>({...group(),id:`g${index}`,name:`Group ${index}`}))},
  ];
  for(const metadata of invalid){
    const draft=createDraft(source);draft.stages[0].editor_profile_settings=structuredClone(metadata);const before=structuredClone(draft);
    assert.throws(()=>buildPayload(draft),error=>String(error.field).startsWith('stages.0.pending'));
    assert.deepEqual(draft,before);
    const original=structuredClone(source),settings=stateWith(metadata),inputBefore=structuredClone(settings);
    assert.throws(()=>editImportedService(source,{service_settings:settings}),{status:400});assert.deepEqual(source,original);assert.deepEqual(settings,inputBefore);
  }
  const draft=createDraft(source);addPendingGroup(draft,{id:'local_video',name:'Video',speed_kbps:8000});setPendingGroup(draft.stages[1],'local_video','speed_kbps','');
  assert.throws(()=>buildPayload(draft),error=>error.field==='stages.1.pending.local_video.speed_kbps');
});

test('pending group helper mutations are atomic across stages and cannot alter registered policies',()=>{
  const draft=createDraft(source);addPendingGroup(draft,{id:'video',name:'Video',speed_kbps:8000});
  const before=structuredClone(draft);
  for(const proposed of [{id:'video',name:'Other',speed_kbps:1000},{id:'other',name:' VIDEO ',speed_kbps:1000},{id:'third',name:'CDN',speed_kbps:1000}]){
    assert.throws(()=>addPendingGroup(draft,proposed));assert.deepEqual(draft,before);
  }
  draft.stages[1].editor_profile_settings={groups:Array.from({length:32},(_,index)=>({id:`g${index}`,name:`Group ${index}`,speed_kbps:'1000',flow_kbps:'',queue:''}))};
  const full=structuredClone(draft);assert.throws(()=>addPendingGroup(draft,{id:'other',name:'Other',speed_kbps:1000}));assert.deepEqual(draft,full);
  assert.throws(()=>setPendingGroup(draft.stages[0],'video','custom',[]));assert.throws(()=>setPendingGroup(draft.stages[0],'missing','name','Other'));
  const manual=createDraft({id:'manual',name:'Manual',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:0,down_kbps:1000,up_kbps:1000,fup_down_kbps:500,fup_up_kbps:500});
  assert.throws(()=>addPendingGroup(manual,{id:'other',name:'Other',speed_kbps:1000}));assert.throws(()=>removePendingGroup(manual,'other'));
});

test('atomic bulk persistence records pending groups without new CoA, reconnection or invoice changes',t=>{
  const service=createService({encryptionKey:'cf'.repeat(32),adminEmail:'pending-admin',adminPassword:'PendingGroupPassword!123',timezone:'UTC'});t.after(()=>service.close());
  const actor=service.login('pending-admin','PendingGroupPassword!123').actor,plans=service.importCatalogue(actor,catalogue).plans.slice(0,2);
  service.createNas(actor,{name:'Pending test NAS',ip:'192.0.2.88',exporter_ip:'192.0.2.88',secret:'PendingRadiusSecret',rate_profile:'dashboard-split'});
  const subscriber=service.createSubscriber(actor,{name:'Pending test subscriber',username:'pending-test',password:'PendingSubscriberPassword',plan_id:plans[0].id});
  const invoice=service.listInvoices(actor)[0];service.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'PENDING-TEST-PAID'});
  service.accounting({'User-Name':subscriber.username,'NAS-IP-Address':'192.0.2.88','Acct-Session-Id':'pending-session','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.88.2'});
  for(const action of service.pendingActions())service.completeAction(action.id,true,'Initial ACK');
  const snapshot=()=>Object.fromEntries(['plans','audit','sessions','coa_actions','invoices'].map(table=>[table,service.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map(row=>({...row}))]));
  const before=snapshot(),reply=service.authorize({'User-Name':subscriber.username,'NAS-IP-Address':'192.0.2.88'});
  const updates=plans.map(plan=>{const draft=createDraft(plan);addPendingGroup(draft,{id:'local_video',name:'Video',speed_kbps:8000});return {id:plan.id,...buildPayload(draft)};});
  const invalid=structuredClone(updates);invalid[1].service_settings.daily_fup[1].editor_profile_settings.groups[0].speed_kbps=63;
  assert.throws(()=>service.bulkUpdatePlans(actor,{updates:invalid}),error=>error.status===400&&error.plan_id===plans[1].id);assert.deepEqual(snapshot(),before);
  const saved=service.bulkUpdatePlans(actor,{updates});assert.equal(saved.length,2);
  for(const plan of saved){const loaded=service.listPlans(actor).find(item=>item.id===plan.id);assert.equal(pendingGroups(loaded.service_settings.base)[0].name,'Video');assert.equal(loaded.edit_revision,1);}
  const after=snapshot();assert.deepEqual(after.sessions,before.sessions);assert.deepEqual(after.invoices,before.invoices);assert.deepEqual(service.pendingActions(),[]);
  const next=service.authorize({'User-Name':subscriber.username,'NAS-IP-Address':'192.0.2.88'});
  for(const key of Object.keys(reply).filter(key=>!['reply:Session-Timeout'].includes(key)))assert.deepEqual(next[key],reply[key]);
  assert.ok(service.overview(actor).events.some(event=>event.action==='Service settings updated'&&event.detail.includes('base.editor_profile_settings')));
});
