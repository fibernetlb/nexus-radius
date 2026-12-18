import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as form from '../public/admin-cells.js';

const {adminCellValue}=form;
const first={id:'a',name:'First',revision:1};

test('profile form validation rejects protected, disabled and required blank fields',()=>{
  for(const field of [{name:'password'},{name:'api_secret'},{name:'replacement',type:'password'},{name:'name',disabled:true},{name:'name',readOnly:true}])
    assert.throws(()=>adminCellValue(field,'invalid',first),/read-only/);
  assert.throws(()=>adminCellValue({name:'name',required:true},'  ',first),/Required/);
  assert.equal(adminCellValue({name:'name',required:true},'Second',first),'Second');
});

test('list pages no longer register editable cell handlers or row save bars',()=>{
  assert.deepEqual(Object.keys(form),['adminCellValue']);
  for(const page of ['reference-pages','services-workspace','admin-users','app','reference-nases','reseller-editor']){
    const source=readFileSync(new URL('../public/'+page+'.js',import.meta.url),'utf8');
    assert.doesNotMatch(source,/createAdminCells|createAdminDrafts|ae-cell|ae-bar|leaveAdminPage/,page);
  }
});

test('money is converted to exact cents and optional numbers can be cleared',()=>{
  const money={name:'price_cents',money:true,type:'number',min:0,max:1000};
  assert.equal(adminCellValue(money,'1.15',first),115);
  assert.equal(adminCellValue(money,'',first),null);
  for(const invalid of ['1.999','-1','1001','abc','1e2'])assert.throws(()=>adminCellValue(money,invalid,first));
});
