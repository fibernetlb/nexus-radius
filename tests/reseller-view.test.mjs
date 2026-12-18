import test from 'node:test';
import assert from 'node:assert/strict';
import {createResellerViews} from '../src/reseller-view.mjs';

const admin={id:'admin-id',email:'admin@example.test',role:'admin',reseller_id:null};
const account={id:'operator-id',login:'example-branch',revision:2};
const reseller={id:account.id,role:'reseller',email:account.login,reseller_id:'branch-id'};
const entry='/api/auth/reseller-view';
function fixture(){
  const log=[];
  let at=Date.parse('2035-02-01T10:00:00Z'),valid=true;
  const api=createResellerViews({now:()=>at,audit:(...row)=>log.push(row),lookup:()=>account,project:()=>reseller,
    fail:(status,message)=>{throw Object.assign(Error(message),{status});},authenticated:()=>valid});
  const request=(path,header,dispatch=actor=>actor,changes={})=>api.handle({principal:admin,binding:'admin-login',header,
    method:'POST',path,query:'',read:async()=>path===entry?{login:account.login,reseller_id:reseller.reseller_id,revision:2}:{},
    answer:data=>data,...changes},dispatch);
  return {log,request,api,revoke:()=>{valid=false;},tick:ms=>{at+=ms;}};
}
test('expiry closes the scope with an audit and stale requests cannot run with administrator rights',async()=>{
  const {request,log,tick}=fixture();
  const {admin_view:view}=await request(entry);
  tick(30*60*1000);
  await assert.rejects(request('/api/invoices',view.id,()=>assert.fail('unexpected write')),{status:409,code:'RESELLER_VIEW_CHANGED'});
  assert.deepEqual(log.map(r=>r[1]),['Reseller view started','Reseller view ended']);
  assert.equal(log[1][0].id,admin.id);
  assert.equal((await request('/api/auth/me',undefined,undefined,{method:'GET'})).role,'admin');
});
test('an administrator who leaves while the request body is being read cannot complete the delegated write',async()=>{
  const {request,api}=fixture();
  const {admin_view:view}=await request(entry);
  let finish;
  const wait=new Promise(resolve=>{finish=resolve;});
  const inflight=request('/api/invoices',view.id,async actor=>{
    assert.equal(actor.id,reseller.id);
    await wait;api.recheck();
    assert.fail('stale request was allowed');
  });
  assert.equal(api.delegation(),undefined);
  assert.equal((await request(entry+'/exit',view.id)).id,admin.id);
  finish();
  await assert.rejects(inflight,{code:'RESELLER_VIEW_CHANGED'});
});
test('administrator sign-out during entry cannot create a delegated view',async()=>{
  const {request,revoke,log}=fixture();
  await assert.rejects(request(entry,undefined,undefined,{read:async()=>{
    revoke();return {login:account.login,reseller_id:reseller.reseller_id,revision:2};
  }}),{code:'RESELLER_VIEW_CHANGED'});
  assert.equal(log.length,0);
});
