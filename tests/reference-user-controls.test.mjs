import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID,createHmac } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { transaction } from '../src/db.mjs';
import { randomId,hashPassword } from '../src/security.mjs';
import { createReferenceUserControls,REFERENCE_USER_CONTROLS_SCHEMA,normalizeMac } from '../src/reference-user-controls.mjs';

const operationKey='f9'.repeat(32);
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
function fixture(t,options={}) {
  const s=createService({encryptionKey:operationKey,adminEmail:'control-admin',adminPassword:'ControlsAdminPassword!123',timezone:'UTC'});t.after(()=>s.close());
  if(!s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_mac_bindings'").get())s.db.exec(REFERENCE_USER_CONTROLS_SCHEMA);
  const actor=s.login('control-admin','ControlsAdminPassword!123').actor,partners=[];
  for(let n=1;n<=2;n++){const row=s.createReseller(actor,{name:`Control partner ${n}`,email:`control-partner-${n}@example.test`,password:`ControlPartnerPassword${n}!`});partners.push(s.login(row.email,`ControlPartnerPassword${n}!`).actor);}
  const plan=s.createPlan(actor,{name:'Control service',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const users=partners.map((who,n)=>s.createSubscriber(who,{name:`Control user ${n}`,username:`control-user-${n}`,password:'SyntheticPPPPassword!123',plan_id:plan.id}));
  const db=s.db,get=(sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;},all=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>db.prepare(sql).run(...args);
  const check=(who,admin=false)=>{if(!who||!['admin','reseller'].includes(who.role))throw Object.assign(new Error('Sign in'),{status:401});if(admin&&who.role!=='admin')throw Object.assign(new Error('Admin required'),{status:403});};
  const clock=options.now??Date.now(),delivery={reconcile:()=>s.reconcile()};
  const api=createReferenceUserControls({db,get,run,service:delivery,check,tx:work=>transaction(db,work),randomId,operationKey,timezone:'UTC',now:()=>clock,audit:(who,action,detail,resellerId)=>run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),who.id,resellerId??null,action,detail,new Date(clock).toISOString())});
  const act=(name,body={},who=actor,user=users[0])=>api.action(who,user.id,name,{request_id:randomUUID(),...body});
  return{s,api,actor,partners,plan,users,get,all,run,clock,delivery,act};
}
const complimentary={reason:'Synthetic complimentary correction',confirm_complimentary:true};
function snapshots(f,names=['subscribers','invoices','payments','daily_usage','policy_monthly_usage','reference_mac_bindings','reference_manual_daily_credits','reference_manual_monthly_baselines','reference_user_control_operations','audit','coa_actions']){return Object.fromEntries(names.map(name=>[name,f.all(`SELECT * FROM ${name} ORDER BY rowid`)]));}

test('MAC normalization and RADIUS binding reject missing/mismatched/ambiguous caller identity and reset clears enforcement',t=>{
  const f=fixture(t),user=f.users[0],who=f.partners[0];
  for(const input of['aa:bb:cc:dd:ee:ff','AA-BB-CC-DD-EE-FF','aabb.ccdd.eeff','aabbccddeeff'])assert.equal(normalizeMac(input),'AA:BB:CC:DD:EE:FF');
  for(const invalid of['','AA:BB:CC','AA:BB-CC:DD:EE:FF','AA:BB:CC:DD:EE:FG','AA:BB:CC:DD:EE:FF:ssid','\naabbccddeeff',null,42])assert.throws(()=>normalizeMac(invalid),{status:400});
  assert.equal(f.api.authorizeMac({},user),true);const bound=f.act('bind-mac',{mac_address:'aabb.ccdd.eeff'},who);assert.equal(bound.mac_binding_active,true);assert.equal(f.api.getMacBinding(user.id),'AA:BB:CC:DD:EE:FF');
  for(const value of['aa:bb:cc:dd:ee:ff',['AA-BB-CC-DD-EE-FF'],{value:['aabbccddeeff'],op:':='}])assert.equal(f.api.authorizeMac({'Calling-Station-Id':value},user),true);
  for(const attrs of[{}, {'Calling-Station-Id':'00:11:22:33:44:55'},{'Calling-Station-Id':['AA:BB:CC:DD:EE:FF','00:11:22:33:44:55']},{'Calling-Station-Id':{value:['not-a-MAC']}},{'Calling-Station-Id':'%{User-Name}'}])assert.throws(()=>f.api.authorizeMac(attrs,user),{status:403});
  const clear=f.act('reset-mac',{},who);assert.equal(clear.mac_address,null);assert.equal(clear.mac_binding_active,false);assert.equal(f.api.authorizeMac({},user),true);
});

test('binding changes use only the controlled reconnect queue and ordinary resellers cannot cross scope',t=>{
  const f=fixture(t),user=f.users[0],who=f.partners[0],invoice=f.s.listInvoices(who)[0];f.s.recordPayment(who,invoice.id,{amount_cents:invoice.amount_cents,reference:'CONTROL-BIND-PAID'});
  f.s.createNas(f.actor,{name:'Synthetic controls NAS',ip:'192.0.2.249',exporter_ip:'192.0.2.249',secret:'SyntheticNASOnlyPassword'});
  f.s.accounting({'NAS-IP-Address':'192.0.2.249','User-Name':user.username,'Acct-Status-Type':'Start','Acct-Session-Id':'controls-session','Framed-IP-Address':'100.64.249.1'});
  const bound=f.act('bind-mac',{mac_address:'AA:BB:CC:DD:EE:FF'},who);assert.equal(bound.queued_sessions,1);assert.equal(bound.policy_delivery_confirmed,false);assert.equal(f.get('SELECT force_disconnect FROM sessions WHERE subscriber_id=?',user.id).force_disconnect,1);
  const before=snapshots(f);assert.throws(()=>f.act('bind-mac',{mac_address:'00:11:22:33:44:55'},f.partners[1]),{status:404});assert.throws(()=>f.api.getUserControlState(f.partners[1],user.id),{status:404});assert.deepEqual(snapshots(f),before);
});

test('readonly linked operators cannot mutate controls even with a forged missing read_only flag',t=>{
  const f=fixture(t),resellerId=f.partners[0].reseller_id,operatorId=randomId(),resourceId=randomId(),time=new Date(f.clock).toISOString();
  f.run('INSERT INTO operators VALUES(?,?,?,?,?,?,?,?)',operatorId,'reseller',resellerId,'readonly-controls-fixture','Readonly fixture',hashPassword('ReadonlyFixturePassword!123'),'active',time);
  f.run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,?,?,NULL)',resourceId,'readonly_user',resellerId,JSON.stringify({name:'Readonly fixture',username:'readonly-controls-fixture',reseller_ids:[resellerId],permission_group_ids:[],disabled:false}),1,f.actor.id,time,time);
  f.run('INSERT INTO reference_operator_access VALUES(?,?,?,?,?,?)',operatorId,resourceId,resellerId,f.actor.id,time,time);
  const forged={id:operatorId,role:'reseller',reseller_id:resellerId},before=snapshots(f);
  assert.throws(()=>f.act('bind-mac',{mac_address:'AA:BB:CC:DD:EE:FF'},forged),{status:403});assert.equal(f.api.getUserControlState(forged,f.users[0].id).actions.length,0);assert.deepEqual(snapshots(f),before);
});

test('offline rename enforces the180-second freshness boundary and preserves all invoice/session history',t=>{
  const f=fixture(t),user=f.users[0],who=f.partners[0],invoice=f.s.listInvoices(who)[0];f.s.recordPayment(who,invoice.id,{amount_cents:invoice.amount_cents,reference:'CONTROL-RENAME-PAID'});
  f.s.createNas(f.actor,{name:'Synthetic rename NAS',ip:'192.0.2.248',exporter_ip:'192.0.2.248',secret:'SyntheticNASOnlyPassword'});
  f.s.accounting({'NAS-IP-Address':'192.0.2.248','User-Name':user.username,'Acct-Status-Type':'Start','Acct-Session-Id':'rename-session','Framed-IP-Address':'100.64.248.1'});
  f.run('UPDATE sessions SET last_seen=? WHERE subscriber_id=?',new Date(f.clock-180000).toISOString(),user.id);
  assert.throws(()=>f.act('rename',{username:'new-offline-name'}),{status:409});
  f.run('UPDATE sessions SET last_seen=? WHERE subscriber_id=?',new Date(f.clock-180001).toISOString(),user.id);
  const before=snapshots(f,['invoices','payments','sessions']),body={request_id:randomUUID(),username:'new-offline-name'},renamed=f.api.action(f.actor,user.id,'rename',body);
  assert.equal(renamed.username,'new-offline-name');assert.equal(renamed.previous_username,user.username);assert.deepEqual(snapshots(f,['invoices','payments','sessions']),before);assert.equal(f.get('SELECT id FROM subscribers WHERE username=?','new-offline-name').id,user.id);
  assert.deepEqual(f.api.action(f.actor,user.id,'rename',body),renamed);assert.throws(()=>f.act('rename',{username:f.users[1].username}),{status:409});assert.throws(()=>f.act('rename',{username:'ordinary-reseller-change'},who),{status:403});
  for(const username of['','bad username','x'.repeat(65),'bad/name','name\nline'])assert.throws(()=>f.act('rename',{username}),{status:400});
});

test('daily FUP reset grants only effective consumed bytes after paid refill/manual credits and preserves measured history',t=>{
  const f=fixture(t),user=f.users[0],p=f.api.getUserControlState(f.actor,user.id),day=p.day;
  f.run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',user.id,day,1000,250);
  const extras=f.s.getPlanExtras(f.actor,f.plan.id);extras.settings.refills=[{id:'control-refill',name:'Control refill',enabled:true,quota_mb:0.0002,price_cents:1}];f.s.updatePlanExtras(f.actor,f.plan.id,extras);
  const invoice=f.s.listInvoices(f.partners[0])[0];f.s.recordPayment(f.partners[0],invoice.id,{amount_cents:invoice.amount_cents,reference:'CONTROL-REFILL-SERVICE'});const refill=f.s.createRefillInvoice(f.partners[0],{subscriber_id:user.id,refill_id:'control-refill'});f.s.recordPayment(f.partners[0],refill.id,{amount_cents:refill.amount_cents,reference:'CONTROL-REFILL-PAID'});
  const before=snapshots(f,['daily_usage','policy_monthly_usage','invoices','payments']),body={request_id:randomUUID(),...complimentary},reset=f.api.action(f.actor,user.id,'reset-fup',body);
  assert.equal(reset.credit_bytes,800);assert.equal(f.api.extraDailyCredit(user.id,day,f.plan.id),800);assert.equal(f.api.getUserControlState(f.actor,user.id).daily.effective_bytes,0);assert.deepEqual(snapshots(f,['daily_usage','policy_monthly_usage','invoices','payments']),before);
  assert.deepEqual(f.api.action(f.actor,user.id,'reset-fup',body),reset);assert.equal(f.get('SELECT COUNT(*) n FROM reference_manual_daily_credits').n,1);
  f.run('UPDATE daily_usage SET chargeable_bytes=1300 WHERE subscriber_id=? AND day=?',user.id,day);assert.equal(f.api.getUserControlState(f.actor,user.id).daily.effective_bytes,300);
  const second=f.act('reset-fup',complimentary);assert.equal(second.credit_bytes,300);assert.equal(f.api.extraDailyCredit(user.id,day,f.plan.id),1100);
  assert.equal(f.api.extraDailyCredit(user.id,day,f.plan.id+'other'),0);assert.equal(f.api.extraDailyCredit(user.id,'2000-01-01',f.plan.id),0);
  assert.throws(()=>f.run('UPDATE reference_manual_daily_credits SET credit_bytes=0'),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_manual_daily_credits'),/immutable/);
});

test('monthly reset retains weighted measured usage and subtracts only the latest plan/month baseline',t=>{
  const f=fixture(t),user=f.users[0],month=f.api.getUserControlState(f.actor,user.id).month;
  f.run('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)',user.id,month,5000);const before=snapshots(f,['daily_usage','policy_monthly_usage','invoices','payments']);
  const first=f.act('reset-monthly-quota',complimentary);assert.equal(first.baseline_bytes,5000);assert.equal(f.api.monthlyChargeable(user.id,month,f.plan.id,5000),0);assert.deepEqual(snapshots(f,['daily_usage','policy_monthly_usage','invoices','payments']),before);
  f.run('UPDATE policy_monthly_usage SET chargeable_bytes=6200 WHERE subscriber_id=? AND month=?',user.id,month);assert.equal(f.api.monthlyChargeable(user.id,month,f.plan.id,6200),1200);
  const second=f.act('reset-monthly-quota',complimentary);assert.equal(second.baseline_bytes,6200);assert.equal(f.api.monthlyChargeable(user.id,month,f.plan.id,6500),300);assert.equal(f.api.monthlyChargeable(user.id,'2000-01',f.plan.id,6500),6500);assert.equal(f.api.monthlyChargeable(user.id,month,f.plan.id+'other',6500),6500);
  assert.throws(()=>f.run('UPDATE reference_manual_monthly_baselines SET measured_bytes=0'),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_manual_monthly_baselines'),/immutable/);
});

test('policy-day and monthly windows follow their actual configured timezones without rewriting billing periods',t=>{
  const f=fixture(t,{now:Date.parse('2030-03-01T01:00:00.000Z')}),settings=f.s.getBillingSettings(f.actor);f.s.updateBillingSettings(f.actor,{currency:settings.currency,quota_bytes_per_mb:settings.quota_bytes_per_mb,daily_reset_timezone:'America/New_York',revision:settings.revision});
  const state=f.api.getUserControlState(f.actor,f.users[0].id);assert.equal(state.day,'2030-02-28');assert.equal(state.month,'2030-03');assert.equal(state.daily_timezone,'America/New_York');assert.equal(state.monthly_timezone,'UTC');
  f.run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',f.users[0].id,state.day,900,0);const reset=f.act('reset-fup',complimentary);assert.equal(reset.day,state.day);assert.equal(reset.credit_bytes,900);assert.equal(f.api.extraDailyCredit(f.users[0].id,'2030-03-01',f.plan.id),0);
});

test('complimentary day grants are admin-confirmed, exact-once and preserve all invoice/payment terms',t=>{
  const f=fixture(t),user=f.users[0],future=new Date(f.clock+2*86400000).toISOString();f.run('UPDATE subscribers SET valid_until=? WHERE id=?',future,user.id);const before=snapshots(f,['invoices','payments']);
  const body={request_id:randomUUID(),days:3,...complimentary},granted=f.api.action(f.actor,user.id,'add-days',body);assert.equal(granted.valid_until,new Date(Date.parse(future)+3*86400000).toISOString());assert.equal(granted.complimentary,true);assert.deepEqual(snapshots(f,['invoices','payments']),before);
  assert.deepEqual(f.api.action(f.actor,user.id,'add-days',body),granted);assert.equal(f.get('SELECT valid_until FROM subscribers WHERE id=?',user.id).valid_until,granted.valid_until);
  f.run('UPDATE subscribers SET valid_until=NULL,status=\'suspended\' WHERE id=?',f.users[1].id);const inactive=f.act('add-days',{days:1,...complimentary},f.actor,f.users[1]);assert.equal(inactive.valid_until,new Date(f.clock+86400000).toISOString());assert.equal(f.get('SELECT status FROM subscribers WHERE id=?',f.users[1].id).status,'suspended');
});

test('quota/day grant authority, confirmation, UUIDs, strict fields and period bounds reject atomically',t=>{
  const f=fixture(t),before=snapshots(f);
  for(const name of['rename','reset-fup','reset-monthly-quota','add-days'])assert.throws(()=>f.act(name,{username:'nope',days:1,...complimentary},f.partners[0]),{status:403});
  for(const days of[0,367,1.2,'1',null])assert.throws(()=>f.act('add-days',{days,...complimentary}),{status:400});
  for(const patch of[{confirm_complimentary:false},{confirm_complimentary:'true'},{reason:''},{reason:'x'},{reason:'a'.repeat(1001)}])assert.throws(()=>f.act('reset-fup',{...complimentary,...patch}),{status:400});
  for(const request_id of['missing-uuid','00000000000000000000000000000000',null,42])assert.throws(()=>f.api.action(f.actor,f.users[0].id,'reset-mac',{request_id}),{status:400});
  assert.throws(()=>f.act('bind-mac',{mac_address:'AA:BB:CC:DD:EE:FF',path:'/etc/secret'}),{status:400});assert.throws(()=>f.act('reset-fup',{...complimentary,bytes:999999}),{status:400});assert.throws(()=>f.api.extraDailyCredit(f.users[0].id,'2026-02-30',f.plan.id),{status:400});assert.throws(()=>f.api.monthlyChargeable(f.users[0].id,'2026-13',f.plan.id,1),{status:400});assert.throws(()=>f.api.monthlyChargeable(f.users[0].id,'2026-01',f.plan.id,-1),{status:400});
  assert.deepEqual(snapshots(f),before);
});

test('HMAC UUID replay is scoped per operator and rejects conflicting actions without persisting key material',t=>{
  const f=fixture(t),who=f.partners[0],user=f.users[0],requestId=randomUUID(),body={request_id:requestId,mac_address:'aa:bb:cc:dd:ee:ff'};
  const result=f.api.action(who,user.id,'bind-mac',body),row=f.get('SELECT * FROM reference_user_control_operations WHERE operator_id=? AND request_id=?',who.id,requestId);
  const expected=createHmac('sha256',Buffer.from(operationKey,'hex')).update('nexus-reference-user-controls-v1\0').update(JSON.stringify(canonical({operator_id:who.id,subscriber_id:user.id,action:'bind-mac',body}))).digest('hex');assert.equal(row.payload_hmac,expected);assert.ok(!JSON.stringify(row).includes(operationKey));
  assert.deepEqual(f.api.action(who,user.id,'bind-mac',{...body,request_id:requestId.toUpperCase()}),result);assert.throws(()=>f.api.action(who,user.id,'bind-mac',{...body,mac_address:'00:11:22:33:44:55'}),{status:409});assert.throws(()=>f.api.action(who,user.id,'reset-mac',{request_id:requestId}),{status:409});
  f.api.action(f.partners[1],f.users[1].id,'reset-mac',{request_id:requestId});assert.equal(f.get('SELECT COUNT(*) n FROM reference_user_control_operations WHERE request_id=?',requestId).n,2);
  assert.throws(()=>f.run('UPDATE reference_user_control_operations SET result_json=\'{}\''),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_user_control_operations'),/immutable/);assert.throws(()=>createReferenceUserControls({db:f.s.db}),/operation key is missing or invalid/);
});

test('a late reconciliation failure rolls back binding, rename, credits, complimentary expiry, audit and idempotency together',t=>{
  const f=fixture(t),state=f.api.getUserControlState(f.actor,f.users[0].id);f.run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',f.users[0].id,state.day,700,0);f.run('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)',f.users[0].id,state.month,7000);const before=snapshots(f);f.delivery.reconcile=()=>{throw Object.assign(new Error('Synthetic late failure'),{status:409});};
  for(const[name,body]of[['bind-mac',{mac_address:'AA:BB:CC:DD:EE:FF'}],['rename',{username:'rollback-rename'}],['reset-fup',complimentary],['reset-monthly-quota',complimentary],['add-days',{days:2,...complimentary}]]){assert.throws(()=>f.act(name,body),{status:409});assert.deepEqual(snapshots(f),before);}
});

test('control handler accepts only supported POST actions and preserves the existing scoped dispatcher contract',t=>{
  const f=fixture(t),path=`/users/${f.users[0].id}/actions/bind-mac`,body={request_id:randomUUID(),mac_address:'AA:BB:CC:DD:EE:FF'};
  assert.equal(f.api.handle({actor:f.actor,method:'GET',path:'/other-resource'}),undefined);assert.equal(f.api.handle({actor:f.actor,method:'POST',path:`/users/${f.users[0].id}/actions/refund`,body}),undefined);assert.throws(()=>f.api.handle({actor:f.actor,method:'GET',path,body}),{status:405});
  const result=f.api.handle({actor:f.partners[0],method:'POST',path,body});assert.equal(result.data.mac_binding_active,true);assert.equal(result.data.policy_delivery_confirmed,false);assert.throws(()=>f.api.handle({actor:null,method:'POST',path,body}),{status:401});assert.throws(()=>f.api.handle({actor:f.actor,method:'POST',path:'/users/%ZZ/actions/reset-mac',body:{request_id:randomUUID()}}),{status:400});
});
