import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {normalizeCatalogue,editImportedService} from '../src/imported-service.mjs';
import {createDraft,buildPayload} from '../public/service-matrix.js';

const appSource=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function sourceFunction(name,nextName) {
  const ordinary=`function ${name}(`,at=appSource.indexOf(ordinary);
  assert.ok(at>=0,`Missing application function ${name}`);
  const start=appSource.slice(Math.max(0,at-6),at)==='async '?at-6:at;
  const end=appSource.indexOf(`\nfunction ${nextName}(`,at);
  assert.ok(end>start,`Missing boundary after ${name}`);
  return appSource.slice(start,end);
}
// Execute the production save/synchronization functions, with only their DOM
// and transport dependencies replaced. These tests do not recreate save logic.
const saveSource=[
  sourceFunction('serviceMatrixBulkState','syncMatrixSaveBar'),
  sourceFunction('syncMatrixSaveBar','renderMatrixSaveBar'),
  sourceFunction('matrixColumnStatus','syncServiceMatrixColumn'),
  sourceFunction('syncServiceMatrixColumn','serviceMatrixControl'),
  sourceFunction('saveAllServiceMatrixChanges','revertAllServiceMatrixChanges'),
].join('\n');
const catalogue=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url),'utf8'));
const plans=normalizeCatalogue(catalogue).plans.map((row,index)=>({...row,id:`save-plan-${index}`,edit_revision:0}));
const node=()=>{
  const element={textContent:''};
  // Native DOM boolean properties coerce undefined/false assignments to false.
  for(const key of ['disabled','hidden']){let value=false;Object.defineProperty(element,key,{get:()=>value,set:next=>{value=Boolean(next);},enumerable:true});}
  return element;
};
const control=(connected=true)=>({isConnected:connected,disabled:false,type:'number',value:'',matches:()=>false});

function fixture({dirtyCount=1,cleanCount=0}={}) {
  const entries=plans.slice(0,dirtyCount+cleanCount).map((row,index)=>{
    const entry={draft:createDraft(row),dirty:index<dirtyCount,saving:false,error:'',conflict:false,bindings:[],statusNode:node(),errorNode:node(),reloadNode:node(),actionNodes:[node()]};
    if(entry.dirty)entry.draft.fields.price=(Number(entry.draft.fields.price)+1).toFixed(2);
    entry.bindings.push({control:control(),path:'fields.price',label:'prepaid price',read:()=>entry.draft.fields.price,spec:{}});
    return entry;
  });
  const bulk={actor:'save-actor',saving:false,error:'',message:'',ambiguous:false,summaryNode:node(),saveNode:node(),revertNode:node(),checkNode:node(),errorNode:node(),addGroupNode:node(),addFupNode:node()};
  const state={actor:{id:'save-actor',role:'admin'},page:'plans',matrixBulk:bulk,matrixDrafts:new Map(entries.map(entry=>[entry.draft.base.id,entry])),data:{plans:entries.map(entry=>entry.draft.base)}};
  const requests=[],revealed=[],toasts=[];let renderCount=0;
  const reply=options=>options.body.updates.map(({id,edit_revision,...input})=>{
    const before=state.data.plans.find(row=>row.id===id);
    return {...before,...editImportedService(before,input),edit_revision:edit_revision+1};
  });
  let transport=async(path,options)=>reply(options),render=()=>{},reveal=()=>{};
  const context={state,document:{activeElement:null},isAdmin:()=>state.actor?.role==='admin',plural:(amount,label)=>`${amount} ${label}${amount===1?'':'s'}`,importedPlan:row=>Boolean(row.service_settings),buildMatrixPayload:buildPayload,createMatrixDraft:createDraft,$:()=>({}),toast:message=>toasts.push(message),api:async(path,options)=>{requests.push({path,options});return await transport(path,options);},renderTable:()=>{renderCount++;render();},revealServiceMatrixEntry:(entry,field)=>{revealed.push({entry,field});reveal(entry,field);}};
  const functions=runInNewContext(`${appSource.match(/^function hasFeature.*$/m)[0]}\n${saveSource}\n({save:saveAllServiceMatrixChanges,sync:syncServiceMatrixColumn,syncBar:syncMatrixSaveBar});`,context);
  functions.syncBar();
  return {state,bulk,entries,requests,revealed,toasts,reply,save:functions.save,sync:functions.sync,get renderCount(){return renderCount;},setTransport:fn=>{transport=fn;},setRender:fn=>{render=fn;},setReveal:fn=>{reveal=fn;}};
}
function assertReleased(h) {
  assert.equal(h.bulk.saving,false);assert.equal(h.bulk.saveNode.textContent,'Save all changes');
  for(const entry of h.entries)assert.equal(entry.saving,false);
}
function assertRetained(h,fingerprints) {
  for(const [index,entry]of h.entries.entries())if(entry.dirty)assert.equal(JSON.stringify(buildPayload(entry.draft)),fingerprints[index]);
}

test('Save all ignores a detached clean-service FUP binding for a removed stage and submits the dirty service once',async()=>{
  const h=fixture({dirtyCount:1,cleanCount:1}),clean=h.entries[1];clean.draft.stages.pop();let reads=0;
  clean.bindings=[{control:control(false),path:'stages.2.download_kbps',label:'removed FUP download',spec:{},read:()=>{reads++;return clean.draft.stages[2].download_kbps;}}];
  await h.save();
  assert.equal(reads,0);assert.equal(h.requests.length,1);assert.equal(h.requests[0].path,'/plans/bulk');assert.equal(h.requests[0].options.body.updates.length,1);
  assertReleased(h);assert.equal(h.state.matrixDrafts.get(h.entries[0].draft.base.id).dirty,false);assert.equal(h.bulk.saveNode.disabled,true);
});

test('a connected setup reader failure sends no request, retains drafts and releases Save all',async()=>{
  const h=fixture(),before=h.entries.map(entry=>JSON.stringify(buildPayload(entry.draft)));
  h.entries[0].bindings[0].read=()=>{throw new TypeError('Broken connected editor binding');};
  await h.save();
  assert.equal(h.requests.length,0);assert.equal(h.bulk.ambiguous,false);assert.match(h.bulk.error,/No changes were sent/);assertRetained(h,before);assertReleased(h);assert.equal(h.bulk.saveNode.disabled,false);assert.equal(h.bulk.checkNode.hidden,true);
});

test('an unconfirmed post-request timeout retains dirty drafts and enables checking saved revisions',async()=>{
  const h=fixture({dirtyCount:2}),before=h.entries.map(entry=>JSON.stringify(buildPayload(entry.draft)));
  h.setTransport(async()=>{throw Object.assign(new Error('Request deadline reached'),{code:'REQUEST_TIMEOUT'});});
  await h.save();
  assert.equal(h.requests.length,1);assert.equal(h.bulk.ambiguous,true);assert.equal(h.bulk.checkNode.hidden,false);assert.equal(h.bulk.checkNode.disabled,false);assert.match(h.bulk.error,/could not be confirmed/);
  for(const entry of h.entries){assert.equal(entry.dirty,true);assert.equal(entry.conflict,true);}assertRetained(h,before);assertReleased(h);
});

test('a definite validation response retains every draft and reveals its exact hidden field without ambiguity',async()=>{
  const h=fixture({dirtyCount:2}),affected=h.entries[1],before=h.entries.map(entry=>JSON.stringify(buildPayload(entry.draft))),field='stages.1.threshold_mb';
  h.setTransport(async()=>{throw Object.assign(new Error('Threshold must increase'),{status:400,plan_id:affected.draft.base.id,field});});
  await h.save();
  assert.equal(h.requests.length,1);assert.equal(h.bulk.ambiguous,false);assert.equal(h.bulk.checkNode.hidden,true);assert.equal(h.revealed.length,1);assert.equal(h.revealed[0].entry,affected);assert.equal(h.revealed[0].field,field);
  assert.match(affected.error,/Threshold must increase/);assertRetained(h,before);assertReleased(h);assert.equal(h.bulk.saveNode.disabled,false);
});

test('cleanup reader, render and reveal failures cannot leave any service or the global action busy',async()=>{
  const h=fixture({dirtyCount:2}),before=h.entries.map(entry=>JSON.stringify(buildPayload(entry.draft)));let reads=0;
  h.entries[0].bindings[0].read=()=>{if(++reads>1)throw new Error('Cleanup read failed');return h.entries[0].draft.fields.price;};
  h.setTransport(async()=>{throw Object.assign(new Error('Fix this profile'),{status:400,plan_id:h.entries[0].draft.base.id,field:'stages.1.custom'});});
  h.setRender(()=>{throw new Error('Table refresh failed');});h.setReveal(()=>{throw new Error('Reveal failed');});
  await h.save();
  assert.equal(h.requests.length,1);assert.equal(h.renderCount,1);assert.equal(h.revealed.length,1);assert.equal(reads,2);assertRetained(h,before);assertReleased(h);assert.equal(h.bulk.saveNode.disabled,false);
});

test('a second Save all click while the first request is pending cannot send another batch',async()=>{
  const h=fixture();let complete;h.setTransport((path,options)=>new Promise(resolve=>{complete=()=>resolve(h.reply(options));}));
  const saving=h.save();assert.equal(h.requests.length,1);assert.equal(h.bulk.saving,true);assert.equal(h.bulk.saveNode.disabled,true);
  await h.save();assert.equal(h.requests.length,1);complete();await saving;assertReleased(h);
});

test('an actor/session change during a request releases old flags without changing the new workspace state',async()=>{
  const h=fixture({dirtyCount:2}),newBulk={actor:'new-actor',saving:true,error:'New workspace owns this state'};
  h.setTransport(async(path,options)=>{const saved=h.reply(options);h.state.actor={id:'new-actor',role:'admin'};h.state.matrixBulk=newBulk;h.state.matrixDrafts=new Map();return saved;});
  await h.save();
  assert.equal(h.requests.length,1);assert.equal(h.bulk.saving,false);for(const entry of h.entries)assert.equal(entry.saving,false);
  assert.equal(h.state.matrixBulk,newBulk);assert.equal(newBulk.saving,true);assert.equal(newBulk.error,'New workspace owns this state');assert.equal(h.state.matrixDrafts.size,0);
});

test('a malformed batch response cannot mark drafts saved and retains the ambiguous-revision recovery action',async()=>{
  const h=fixture({dirtyCount:2}),before=h.entries.map(entry=>JSON.stringify(buildPayload(entry.draft)));
  h.setTransport(async()=>[{id:h.entries[0].draft.base.id},{id:h.entries[0].draft.base.id}]);
  await h.save();
  assert.equal(h.requests.length,1);assert.equal(h.bulk.ambiguous,true);assert.equal(h.bulk.checkNode.hidden,false);
  for(const entry of h.entries)assert.equal(entry.dirty,true);assertRetained(h,before);assertReleased(h);assert.equal(h.bulk.saveNode.disabled,false);
});
