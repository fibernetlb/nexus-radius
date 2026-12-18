import test from 'node:test';
import assert from 'node:assert/strict';
import {userGrid,additionalUserFields} from '../public/admin-users.js';

const actor={role:'admin'};
test('only full administrators can request extended display fields',()=>{
  for(const who of [null,{role:'admin',read_only:true},{role:'reseller'},{role:'viewer'}])
    assert.equal(userGrid({actor:who}),null);
  for(const key of ['id','reseller_id','password','secret','original_username','revision','wallet','constructor','__proto__'])
    assert.ok(!additionalUserFields.some(field=>field.name===key),key);
});

test('optional user columns are display only and share a single lazy read', async()=>{
  const row={id:'a',revision:3},calls=[];
  const grid=userGrid({actor,params:new URLSearchParams({status:'all'}),request:async(...args)=>{
    calls.push(args);
    return {items:[{...row,email:'name@example.test',own_price:true,own_price_cents:115,customer_name:'Name',plan_name:'Plan A'}]};
  }});
  assert.deepEqual(Object.keys(grid).sort(),['load','moreColumns']);
  const value=(key,user=row)=>grid.moreColumns().find(item=>item.key===key).value(user);
  assert.equal(value('email'),'—');
  assert.equal(calls.length,0);
  await Promise.all([grid.load('customer_id'),grid.load('plan_id')]);
  await grid.load('email');
  assert.deepEqual(calls,[['/users/export?status=all']]);
  assert.equal(value('email'),'name@example.test');
  assert.equal(value('email',{...row,revision:4}),'—');
  assert.equal(value('own_price'),'Yes');
  assert.equal(value('own_price_cents'),'1.15');
  assert.equal(value('customer_id'),'Name');
  assert.equal(value('plan_id'),'Plan A');
  assert.equal(value('latitude'),'—');
});

test('a failed optional column request can be retried without stale values',async()=>{
  let count=0;
  const grid=userGrid({actor,params:'',request:async()=>{
    if(!count++)throw Error('Unavailable');
    return {items:[]};
  }});
  await assert.rejects(grid.load(),/Unavailable/);
  await grid.load();
  assert.equal(count,2);
});
