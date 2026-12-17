import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {copyAddress,sealEntry,openEntry,personalCopy} from '../public/personal-copy.js';

const admin={id:randomUUID(),role:'admin'},id=randomUUID();
const randomContext=()=>randomBytes(32).toString('hex');

test('one encrypted copy survives structured cloning with no persisted plaintext, unlock key or expiry',async()=>{
  const address=copyAddress(admin,'subscriber',id),entry=randomUUID()+'🧪',context=randomContext();
  const a=await sealEntry(address,entry,context),b=await sealEntry(address,entry,context);
  assert.notDeepEqual(a.iv,b.iv);
  assert.notDeepEqual(a.data,b.data);
  assert.deepEqual(Object.keys(a).sort(),['data','iv','key']);
  assert.equal(a.key.extractable,false);
  await assert.rejects(crypto.subtle.exportKey('raw',a.key));
  assert.equal(Buffer.from(a.data).includes(entry),false);
  const fresh=await import('../public/personal-copy.js?reopened');
  const saved=await fresh.openEntry(address,structuredClone(a),context);
  assert.equal(saved.value,entry);
  assert.ok(Number.isFinite(saved.saved));
  await assert.rejects(openEntry(address,a,randomContext()));
  const altered=structuredClone(a);
  new Uint8Array(altered.data)[0]^=1;
  await assert.rejects(openEntry(address,altered,context));
  await assert.rejects(openEntry(address,{...a,key:b.key},context));
  for(const other of [copyAddress(admin,'subscriber',randomUUID()),copyAddress(admin,'reseller',id),
    copyAddress({...admin,id:randomUUID()},'subscriber',id)]){
    await assert.rejects(openEntry(other,a,context));
  }
  await assert.rejects(sealEntry(address,'',context));
});

test('only full admins can opt in on one subscriber or reseller at a time',()=>{
  for(const actor of [null,{}, {...admin,role:'reseller'}, {...admin,read_only:true}]){
    assert.equal(personalCopy({},{actor,kind:'subscriber',id}),undefined);
    assert.throws(()=>copyAddress(actor,'subscriber',id));
  }
  assert.throws(()=>copyAddress(admin,'subscriber',null));
  assert.throws(()=>copyAddress(admin,'other',id));
});

test('browser binding is specific to one admin and profile and never reads account passwords',async t=>{
  const pass=randomUUID(),s=createService({encryptionKey:randomContext(),adminEmail:'demo-profile-admin',adminPassword:pass});
  t.after(()=>s.close());
  const actor=s.login('demo-profile-admin',pass).actor;
  const who=s.createReseller(actor,{name:'Example',email:'demo-profile@example.test',password:pass});
  const plan=s.createPlan(actor,{name:'Demo',price_cents:500,currency:'USD',cycle_days:30,
    daily_quota_bytes:2000000,down_kbps:40000,up_kbps:4000,fup_down_kbps:4000,fup_up_kbps:1500});
  const sub=s.createSubscriber(actor,{name:'Demo',username:'demo-profile',plan_id:plan.id});
  const request=(kind,id,as=actor,extra={},method='POST')=>s.referenceRequest({actor:as,path:'/personal-copy/context',method,query:{},body:{kind,id,...extra}}).data;
  const first=request('subscriber',sub.id),other=request('reseller',who.id);
  assert.deepEqual(Object.keys(first).sort(),['context','operator_id']);
  assert.equal(first.operator_id,actor.id);
  assert.match(first.context,/^[0-9a-f]{64}$/);
  assert.notEqual(first.context,other.context);
  const replacement=randomUUID();
  s.updateSubscriber(actor,sub.id,{password:replacement});
  assert.deepEqual(request('subscriber',sub.id),first);
  assert.throws(()=>request('subscriber',sub.id,actor,{password:replacement}),{status:400});
  assert.throws(()=>request('subscriber',sub.id,actor,{},'GET'),{status:405});
  assert.throws(()=>request('subscriber',randomUUID()),{status:404});
  assert.throws(()=>request('subscriber',[sub.id]),{status:400});
  assert.throws(()=>request('other',sub.id),{status:400});
  const partner=s.login('demo-profile@example.test',pass).actor;
  assert.throws(()=>request('reseller',who.id,partner),{status:403});
  const sealed=await sealEntry(copyAddress(actor,'subscriber',sub.id),replacement,first.context);
  assert.equal((await openEntry(copyAddress(actor,'subscriber',sub.id),sealed,request('subscriber',sub.id).context)).value,replacement);
});
