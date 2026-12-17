import test from 'node:test';
import assert from 'node:assert/strict';
import {resellerListRows} from '../public/reference-pages.js';

test('Parent uses the immediate parent username, including parents outside the admin filter',()=>{
  const rows=[
    {id:'r3',login:'branch',parent_reseller_id:'r2',permission_group:'admin_reseller'},
    {id:'r1',name:'Network',login:'root-office',parent_reseller_id:null},
    {id:'r2',login:'east',name:'East Office',parent_reseller_id:'r1'}
  ];
  const original=structuredClone(rows);
  const displayed=resellerListRows(rows);
  assert.deepEqual(displayed.map(r=>r.Parent),['east','—','root-office']);
  assert.deepEqual(resellerListRows(rows,true),[displayed[0]]);
  assert.equal(displayed.some(r=>'parent_reseller_id' in r),false);
  assert.deepEqual(rows,original);
});

test('Parent falls back to name without exposing missing or out-of-scope parent IDs',()=>{
  const rows=[
    {id:'a',name:'Area One',login:null},
    {id:'b',parent_reseller_id:'a'},
    {id:'c',parent_reseller_id:'hidden'},
    {id:'d',username:'south',login:''},
    {id:'e',parent_reseller_id:'d'}
  ];
  assert.deepEqual(resellerListRows(rows).map(r=>r.Parent),['—','Area One','Unavailable','—','south']);
});
