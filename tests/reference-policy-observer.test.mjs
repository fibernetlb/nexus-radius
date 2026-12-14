import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createReferencePolicyObserver } from '../src/reference-policy-observer.mjs';
import { decodeServicePolicy } from '../src/service-policies.mjs';
import { buildRatePolicy } from '../src/rate-profile.mjs';
import { normalizeCatalogue,editImportedService } from '../src/imported-service.mjs';
import { createService } from '../src/service.mjs';
import { createReferenceSubscribers } from '../src/reference-subscribers.mjs';
import { transaction } from '../src/db.mjs';
import { randomId } from '../src/security.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const catalogue=JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url),'utf8'));
function fixture(){
  const native={id:'native-plan',daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000,service_settings:null};
  const grouped={id:'grouped-plan',...normalizeCatalogue(catalogue).plans[0]};
  const subscribers=new Map([['user-one',{id:'user-one',plan_id:native.id}],['user-two',{id:'user-two',plan_id:grouped.id}]]),plans=new Map([[native.id,native],[grouped.id,grouped]]),sessions=new Map([['session-one',{subscriber_id:'user-one'}],['session-two',{subscriber_id:'user-two'}]]),used=new Map([['user-one',1500],['user-two',0]]),credit=new Map(),monthly=new Set(),events=new Map(),calls=[];
  const state={time:Date.now(),recorderFailure:false};
  const get=(sql,id)=>{if(sql.includes('FROM subscribers'))return subscribers.has(id)?{...subscribers.get(id)}:null;if(sql.includes('FROM sessions'))return sessions.has(id)?{...sessions.get(id)}:null;throw new Error('Unexpected observer query');};
  const dependencies={get,all:()=>[],policyFields:decodeServicePolicy,plan:id=>plans.get(id),usage:(id,plan)=>{assert.equal(plan.id,subscribers.get(id).plan_id);return{chargeable_bytes:used.get(id)??0,day:new Date(state.time).toISOString().slice(0,10)};},refillCredits:(id,plan)=>{assert.equal(plan.id,subscribers.get(id).plan_id);return credit.get(id)??0;},monthlyFupActive:({sub,plan,now})=>{assert.equal(sub.plan_id,plan.id);assert.equal(now,state.time);return monthly.has(sub.id);},now:()=>state.time,hash,recordPolicyEvent:event=>{if(state.recorderFailure)throw new Error('Synthetic recorder unavailable');calls.push(event);const old=events.get(event.event_id);if(old){assert.deepEqual({...old,event_time:event.event_time},event);return{recorded:false};}events.set(event.event_id,event);return{recorded:true};}};
  const make=()=>createReferencePolicyObserver(dependencies),observer=make(),nativePolicy=()=>buildRatePolicy(native,used.get('user-one')??0,'filter-id');
  const acknowledge=(policy,snapshot,extra={})=>observer.acknowledge({action_id:'action-one',session_id:'session-one',policy,previous_policy:'rate:30000/10000',snapshot,...extra});
  return{observer,make,dependencies,subscribers,plans,sessions,used,credit,monthly,events,calls,state,native,grouped,nativePolicy,acknowledge};
}

test('capture does not record an event and only a changed positive ACK records a NAS policy fact',()=>{
  const f=fixture(),policy=f.nativePolicy(),snapshot=f.observer.capture('user-one',policy);assert.equal(snapshot.active,true);assert.equal(snapshot.policy_kind,'daily');assert.equal(snapshot.level,1);assert.equal(snapshot.plan_id,'native-plan');assert.ok(Object.isFrozen(snapshot));assert.equal(f.events.size,0);
  assert.equal(f.acknowledge(policy,snapshot,{ok:false}).reason,'not_acknowledged');assert.equal(f.events.size,0);
  const recorded=f.acknowledge(policy,snapshot);assert.equal(recorded.recorded,true);assert.equal(f.events.size,1);const event=[...f.events.values()][0];assert.equal(event.event_id,hash('nexus-reference-fup-ack-v1\0action-one'));assert.equal(event.subscriber_id,'user-one');assert.equal(event.type,'fup');assert.equal(event.level,1);assert.equal(event.policy_kind,'daily');assert.match(event.description,/^NAS acknowledged daily FUP policy/);assert.ok(!/threshold|crossed|historical|backfill/i.test(event.description));assert.ok(!event.description.includes(policy));
});

test('base/no-quota/disconnect and unchanged policies are ignored rather than backfilled',()=>{
  const f=fixture();assert.deepEqual(f.observer.capture('user-one','disconnect'),{active:false});
  f.used.set('user-one',999);const base=f.nativePolicy();assert.deepEqual(f.observer.capture('user-one',base),{active:false});
  f.used.set('user-one',1500);f.credit.set('user-one',501);assert.deepEqual(f.observer.capture('user-one','rate:4000/2000'),{active:false});f.native.daily_quota_bytes=0;f.credit.clear();assert.deepEqual(f.observer.capture('user-one','rate:30000/10000'),{active:false});
  f.native.daily_quota_bytes=1000;const policy=f.nativePolicy(),snapshot=f.observer.capture('user-one',policy);assert.equal(f.acknowledge(policy,snapshot,{previous_policy:policy}).reason,'unchanged_policy');assert.equal(f.acknowledge('disconnect',snapshot).reason,'inactive_policy');assert.equal(f.acknowledge(policy,{active:false}).reason,'inactive_snapshot');assert.equal(f.calls.length,0);
});

test('native daily FUP uses net measured usage after all credits, including the exact quota boundary',()=>{
  const f=fixture();f.credit.set('user-one',500);const threshold=f.observer.capture('user-one',f.nativePolicy());assert.equal(threshold.active,true);assert.equal(threshold.level,1);assert.equal(threshold.day,new Date(f.state.time).toISOString().slice(0,10));
  f.credit.set('user-one',501);assert.equal(f.observer.capture('user-one',f.nativePolicy()).active,false);f.used.set('user-one',0);f.credit.set('user-one',1000);assert.equal(f.observer.capture('user-one','rate:30000/10000').active,false);
});

test('imported and managed imported captures use the actual encoded daily level, including valid high source levels',()=>{
  const f=fixture(),second=f.grouped.service_settings.daily_fup[1],policy=buildRatePolicy(f.grouped,second.threshold_bytes,'dashboard-split');const snapshot=f.observer.capture('user-two',policy);assert.equal(snapshot.active,true);assert.equal(snapshot.level,second.level);assert.equal(snapshot.policy_kind,'daily');
  const managed='managed:'+JSON.stringify({base_policy:policy,address_list:'Synthetic observed list'}),managedSnapshot=f.observer.capture('user-two',managed);assert.equal(managedSnapshot.level,second.level);assert.equal(f.observer.acknowledge({action_id:'imported-action',session_id:'session-two',policy:managed,previous_policy:null,snapshot:managedSnapshot}).recorded,true);
  const edited={...f.grouped,...editImportedService(f.grouped,{service_settings:{daily_fup:[{...f.grouped.service_settings.daily_fup[0],level:1000}]}})};f.plans.set(edited.id,edited);const high=buildRatePolicy(edited,edited.service_settings.daily_fup[0].threshold_bytes,'dashboard-split'),highSnapshot=f.observer.capture('user-two',high);assert.equal(highSnapshot.level,1000);assert.equal(f.observer.acknowledge({action_id:'high-level-action',session_id:'session-two',policy:high,previous_policy:null,snapshot:highSnapshot}).recorded,true);
  f.monthly.add('user-two');assert.equal(f.observer.capture('user-two',policy).policy_kind,'daily','An encoded positive daily level is not relabeled by a later monthly flag');
});

test('monthly ACKs retain monthly kind and level0 without inventing a daily FUP stage',()=>{
  const f=fixture();f.monthly.add('user-one');f.used.set('user-one',0);const native='rate:700/300',snapshot=f.observer.capture('user-one',native);assert.equal(snapshot.active,true);assert.equal(snapshot.policy_kind,'monthly');assert.equal(snapshot.level,0);assert.equal(f.acknowledge(native,snapshot).recorded,true);assert.match([...f.events.values()][0].description,/^NAS acknowledged monthly FUP policy/);
  f.monthly.add('user-two');const imported=buildRatePolicy(f.grouped,0,'dashboard-split'),groupSnapshot=f.observer.capture('user-two',imported);assert.equal(groupSnapshot.policy_kind,'monthly');assert.equal(groupSnapshot.level,0);assert.equal(f.observer.acknowledge({action_id:'monthly-imported-action',session_id:'session-two',policy:imported,previous_policy:null,snapshot:groupSnapshot}).recorded,true);
});

test('same-action retries deduplicate through the existing recorder even when the observer instance is recreated',()=>{
  const f=fixture(),policy=f.nativePolicy(),snapshot=f.observer.capture('user-one',policy),first=f.acknowledge(policy,snapshot);assert.equal(first.recorded,true);f.state.time+=1000;
  assert.equal(f.acknowledge(policy,snapshot).reason,'duplicate_action');assert.equal(f.make().acknowledge({action_id:'action-one',session_id:'session-one',policy,previous_policy:null,snapshot}).reason,'duplicate_action');assert.equal(f.events.size,1);
  assert.equal(f.acknowledge(policy,snapshot,{action_id:'action-two'}).recorded,true);assert.equal(f.events.size,2);
});

test('snapshot identity, policy and session attribution are validated without reclassifying a valid in-flight old-plan ACK',()=>{
  const f=fixture(),policy=f.nativePolicy(),snapshot=f.observer.capture('user-one',policy);
  assert.equal(f.acknowledge(policy,snapshot,{session_id:'session-two'}).reason,'session_snapshot_mismatch');assert.equal(f.acknowledge(policy,snapshot,{session_id:'missing-session'}).reason,'session_snapshot_mismatch');
  assert.equal(f.acknowledge('rate:5000/2000',snapshot).reason,'policy_snapshot_mismatch');assert.equal(f.acknowledge(policy,{...snapshot,subscriber_id:'user-two'},{session_id:'session-two'}).reason,'policy_snapshot_mismatch');assert.equal(f.acknowledge(policy,{...snapshot,plan_id:'wrong-plan'}).reason,'policy_snapshot_mismatch');assert.equal(f.acknowledge(policy,{...snapshot,level:2}).reason,'policy_snapshot_mismatch');assert.equal(f.events.size,0);
  f.subscribers.set('user-one',{id:'user-one',plan_id:'different-current-plan'});f.used.set('user-one',0);f.monthly.add('user-one');const recorded=f.acknowledge(policy,snapshot);assert.equal(recorded.recorded,true);assert.match([...f.events.values()][0].description,/service native-plan/);assert.equal([...f.events.values()][0].policy_kind,'daily');
});

test('malformed metadata and policy objects cannot trigger arbitrary stringification or recorded facts',()=>{
  const f=fixture(),policy=f.nativePolicy(),snapshot=f.observer.capture('user-one',policy);let coerced=false;const hostile={toString(){coerced=true;throw new Error('must not stringify');},toJSON(){coerced=true;throw new Error('must not serialize');}};
  assert.throws(()=>f.observer.capture('user-one',hostile),/bounded policy string/);assert.throws(()=>f.observer.capture('user-one','x'.repeat(32769)),/bounded policy string/);assert.throws(()=>f.observer.capture('user-one','imported:{malformed'),{status:400});assert.equal(f.acknowledge(hostile,snapshot).ignored,true);assert.equal(f.acknowledge(policy,{...snapshot,toJSON:hostile.toJSON}).ignored,true);assert.equal(f.acknowledge(policy,snapshot,{previous_policy:hostile}).reason,'invalid_previous_policy');assert.equal(coerced,false);assert.equal(f.events.size,0);
  f.used.set('user-one',-1);assert.throws(()=>f.observer.capture('user-one',policy),/daily usage is invalid/);assert.throws(()=>createReferencePolicyObserver({...f.dependencies,hash:()=>({})}).capture('user-two',buildRatePolicy(f.grouped,f.grouped.service_settings.daily_fup[0].threshold_bytes,'dashboard-split')),/hash must be hexadecimal/);
});

test('recorder failures remain observable for the caller savepoint/catch and never mutate local observer state',()=>{
  const f=fixture(),policy=f.nativePolicy(),snapshot=f.observer.capture('user-one',policy);f.state.recorderFailure=true;assert.throws(()=>f.acknowledge(policy,snapshot),/Synthetic recorder unavailable/);assert.equal(f.events.size,0);f.state.recorderFailure=false;assert.equal(f.acknowledge(policy,snapshot).recorded,true);
});

test('the existing persistent policy-event hook deduplicates a synthetic ACK by action and reports only its subscriber resource',t=>{
  const s=createService({encryptionKey:'e6'.repeat(32),adminEmail:'observer-admin',adminPassword:'ObserverAdminPassword!123',timezone:'UTC'});t.after(()=>s.close());const actor=s.login('observer-admin','ObserverAdminPassword!123').actor;
  const selected=s.createPlan(actor,{name:'Observer fixture plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000}),user=s.createSubscriber(actor,{name:'Observer fixture user',username:'observer-policy-user',password:'SyntheticObserverPPP!123',plan_id:selected.id}),invoice=s.listInvoices(actor)[0];s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'OBSERVER-PAID-FIXTURE'});
  s.createNas(actor,{name:'Synthetic observer NAS',ip:'192.0.2.246',exporter_ip:'192.0.2.246',secret:'SyntheticObserverRadius!123'});s.accounting({'NAS-IP-Address':'192.0.2.246','User-Name':user.username,'Acct-Status-Type':'Start','Acct-Session-Id':'observer-fixture-session','Framed-IP-Address':'100.64.246.1'});
  const db=s.db,get=(sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;},all=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>db.prepare(sql).run(...args),events=createReferenceSubscribers({db,get,all,run,service:s,tx:fn=>transaction(db,fn),check:(who,admin)=>{if(!who||admin&&who.role!=='admin')throw new Error('Invalid fixture actor');},audit:()=>{},iso:()=>new Date().toISOString(),randomId,operationKey:'e6'.repeat(32)});
  const dependencies={get,all,recordPolicyEvent:events.recordPolicyEvent,policyFields:decodeServicePolicy,plan:id=>s.listPlans(actor).find(row=>row.id===id),usage:()=>({chargeable_bytes:1500}),refillCredits:()=>0,monthlyFupActive:()=>false,now:()=>Date.now(),hash},observer=createReferencePolicyObserver(dependencies),policy=buildRatePolicy(selected,1500,'filter-id'),snapshot=observer.capture(user.id,policy),session=get('SELECT id FROM sessions WHERE subscriber_id=?',user.id),actionId=randomId();
  const ack={action_id:actionId,session_id:session.id,policy,previous_policy:null,snapshot};assert.equal(observer.acknowledge(ack).recorded,true);assert.equal(createReferencePolicyObserver(dependencies).acknowledge(ack).reason,'duplicate_action');const report=events.report(actor,'fup-log');assert.equal(report.total,1);assert.equal(report.items[0].subscriber_id,user.id);assert.match(report.items[0].description,/^NAS acknowledged daily FUP policy/);assert.equal(report.historical_backfill,false);
});
