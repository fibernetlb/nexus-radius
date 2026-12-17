import test from 'node:test';
import assert from 'node:assert/strict';
import {adminCellValue,createAdminDrafts,createAdminCells} from '../public/admin-cells.js';

const actor={role:'admin'};
const name={name:'name',label:'Name',required:true};
const first={id:'a',name:'First',revision:1},second={id:'b',name:'Second',revision:3};

test('editable cells are confined to full admins and never store authentication fields',()=>{
  for(const who of [null,{role:'reseller'},{role:'admin',read_only:true}])assert.equal(createAdminCells({actor:who}),null);
  const state=createAdminDrafts({actor});
  for(const field of [{name:'password'},{name:'api_secret'},{name:'replacement',type:'password'},{name:'name',disabled:true},{name:'name',readOnly:true}]){
    state.change(first,field,'ignored');
  }
  assert.equal(state.count,0);
});
test('invalid cells block the whole submission, reverting the last change removes the draft',async()=>{
  const state=createAdminDrafts({actor,save:()=>assert.fail('early write')});
  state.change(first,name,'New');
  state.change(second,name,'');
  await assert.rejects(state.commit(),/Required/);
  state.change(second,name,'Second');
  assert.equal(state.count,1);
  state.change(first,name,'First');
  assert.equal(state.count,0);
});
test('changing multiple cells keeps the revision originally loaded across redraws',async()=>{
  const calls=[];
  const state=createAdminDrafts({actor,save:(row,patch)=>calls.push([row.revision,patch])});
  state.change(first,name,'New');
  state.change({...first,revision:9},{name:'active',type:'checkbox'},true);
  state.change(second,name,'Done');
  await state.commit();
  assert.deepEqual(calls,[[1,{name:'New',active:true}],[3,{name:'Done'}]]);
  assert.equal(state.count,0);
});
test('a partial failure keeps only the failed row pending and retries it once',async()=>{
  const calls=[],after=[];
  const state=createAdminDrafts({actor,save:row=>{calls.push(row.id);if(calls.length===2)throw Error('stale');},
    afterSave:rows=>after.push(rows.map(r=>r.id))});
  state.change(first,name,'New');state.change(second,name,'Other');
  const result=await state.commit();
  assert.equal(result.saved,1);
  assert.match(result.failures[0],/Second.*stale/);
  assert.equal(state.count,1);
  assert.ok(state.locked(first));
  await state.commit();
  assert.deepEqual(calls,['a','b','b']);
  assert.deepEqual(after,[['a'],['b']]);
});
test('duplicate clicks and changes while saving are ignored, failed atomic edits stay together',async()=>{
  let sends=0,release;
  const state=createAdminDrafts({actor,saveAll:()=>{sends++;return new Promise((resolve,reject)=>{release=reject;});}});
  state.change(first,name,'New');state.change(second,name,'Other');
  const batch=state.commit();
  await state.commit();
  state.change(first,name,'Replaced');
  release(Error('Retry'));
  await assert.rejects(batch,/Retry/);
  assert.equal(sends,1);assert.equal(state.count,2);
  assert.equal(state.entry(first,'name').raw,'New');
  state.discard();
  assert.equal(state.count,0);
});
test('money is converted to exact cents and optional numbers can be cleared',()=>{
  const money={name:'price_cents',money:true,type:'number',min:0,max:1000};
  assert.equal(adminCellValue(money,'1.15',first),115);
  assert.equal(adminCellValue(money,'',first),null);
  for(const invalid of ['1.999','-1','1001','abc','1e2'])assert.throws(()=>adminCellValue(money,invalid,first));
});
