import test from 'node:test';
import assert from 'node:assert/strict';
import {createChangeController,createPlanChange,adjustmentText,commissionText} from '../public/plan-change.js';

const user={id:'user',plan_id:'original'};
const quote=(plan_id,changes={})=>({subscriber_id:user.id,plan_id,from_plan_id:user.plan_id,currency:'USD',
  credit_cents:406,debit_cents:0,quote_token:'quote-'+plan_id,can_apply:true,...changes});
const receipt=plan_id=>({status:'applied',subscriber_id:user.id,plan_id});
const money=(amount,currency)=>currency+' '+(amount/100).toFixed(2);

test('only the latest selected service can be confirmed after out-of-order quote responses',async()=>{
  let resolveFirst;
  const sent=[];
  const request=async(path,{body,method})=>{
    sent.push({path,body,method});
    if(path.endsWith('-quote'))return body.plan_id==='first'?new Promise(r=>{resolveFirst=r;}):quote(body.plan_id);
    return receipt(body.plan_id);
  };
  const control=createChangeController({user,request,uuid:()=>'fixed'});
  const first=control.select('first');
  const next=await control.select('second');
  resolveFirst(quote('first'));
  assert.equal(await first,null);
  assert.equal(control.current,next);
  await assert.rejects(control.confirm('  '),/reason/);
  assert.deepEqual(await control.confirm(),receipt('second'));
  assert.deepEqual(sent.at(-1),{path:'/users/user/plan-change',method:'POST',body:{plan_id:'second',request_id:'fixed',
    reason:'Service change confirmed in dashboard',quote_token:'quote-second',confirm_credit_cents:406,confirm_debit_cents:0}});
  await assert.rejects(control.confirm('Another'),/Review/);
  assert.equal(sent.length,3);
});

test('an uncertain outcome retries the original unchanged request and prevents another choice',async()=>{
  const sent=[];
  const request=async(path,{body})=>{
    if(path.endsWith('-quote'))return quote('new',{credit_cents:0,debit_cents:258});
    sent.push(body);
    if(sent.length===1)throw Error('Connection interrupted');
    return receipt('new');
  };
  const control=createChangeController({user,request,uuid:()=>'one'});
  await control.select('new');
  await assert.rejects(control.confirm('Original reason'),/interrupted/);
  assert.equal(control.retry,true);
  await assert.rejects(control.select('another'),/Finish/);
  await control.confirm('Different reason');
  assert.deepEqual(sent[0],sent[1]);
  assert.equal(sent[1].confirm_debit_cents,258);
  assert.equal(sent[1].reason,'Original reason');
});

test('a stale or unavailable quote prevents an accidental debit',async()=>{
  const control=createChangeController({user,request:async(path,{body})=>{
    if(path.endsWith('-quote'))return quote(body.plan_id,{can_apply:body.plan_id!=='unfunded'});
    throw Object.assign(Error('Price changed'),{status:409});
  }});
  await control.select('unfunded');
  await assert.rejects(control.confirm('Needs funding'),/Review/);
  await control.select('new');
  await assert.rejects(control.confirm('Try another'),/Price changed/);
  assert.equal(control.current,null);
  assert.equal(control.retry,false);
  await assert.rejects(control.confirm('Try again'),/Review/);
});

test('the wallet adjustment and separate parent commission are labeled in the correct direction',()=>{
  const q=quote('new',{parent_commission:{parent_name:'Parent',debit_cents:45,credit_cents:0,currency:'USD'}});
  assert.equal(adjustmentText(q,money),'Credit reseller wallet USD 4.06');
  assert.equal(commissionText(q,money),'Reverse USD 0.45 of commission for Parent');
  assert.equal(commissionText(quote('new'),money),'');
  assert.match(adjustmentText({...q,credit_cents:0,debit_cents:258},money),/Debit reseller wallet USD 2.58/);
});

test('unpaid users retain their standard Info editor and read-only accounts cannot open a change',async()=>{
  const navigations=[];
  const options={actor:{role:'admin'},navigate:path=>navigations.push(path),api:()=>assert.fail('No quote needed')};
  await createPlanChange(options)(user);
  await createPlanChange({...options,actor:{read_only:true}})(user);
  assert.deepEqual(navigations,['/users/edit/user?tab=info']);
});
