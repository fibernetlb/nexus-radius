import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHmac} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {transaction} from '../src/db.mjs';
import {randomId,hashPassword} from '../src/security.mjs';
import {buildRatePolicy,rateAttributes,policyFields} from '../src/rate-profile.mjs';
import {decodeServicePolicy,networkServicePolicyChanged} from '../src/service-policies.mjs';
import {REFERENCE_PUNISHMENT_SCHEMA,createReferencePunishment} from '../src/reference-punishment.mjs';

const operationKey='fb'.repeat(32),canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const names=['WhatsApp','FBCache','GGCache','Akamai','Media','Cache','Online'];
function custom(real,local,flow){return[
  {name:'Cisco-AVPair',value:`QOS;Unlimited=0k;Real=${real}k;${names.map(name=>`${name}=${local}k`).join(';')}`},
  {name:'Cisco-AVPair',value:`QOS-FLOW;Real=${Math.min(real,flow)}k;${names.map(name=>`${name}=${flow}k`).join(';')}`},
  {name:'Cisco-AVPair',value:`QOS-CDN;total=${local}k`},
  {name:'Cisco-AVPair',value:`QOS-CDN-MEMBERS;${names.map(name=>`${name}=1`).join(';')}`},
  {name:'Cisco-AVPair',value:`QOS-INTERNATIONAL;total=${real}k`},
  {name:'Cisco-AVPair',value:'QOS-INTERNATIONAL-MEMBERS;Real=1'}
];}
function source(id,name,down,local,flow){return{id,name,records:[
  {target:{service:id,kind:'service',id},info:{'service-name':name,'service-upload':'0k','service-download':`${down}k`,'service-pool':`${name} pool`,'dns-primary':'192.0.2.53','dns-secondary':'192.0.2.54','address-list':`${name} base`,'expiry-unit':0,'expiry-value':1,'default-price':20},custom:[]},
  {target:{service:id,kind:'attributes',id},info:{},custom:custom(down,local,flow)},
  {target:{service:id,kind:'time',id},info:{dynamic:0,tquota:'00:00'},custom:[]},
  {target:{service:id,kind:'daily',id:id+100},level:2,info:{abovemb:1,basic:`0k/${Math.max(64,down/2)}k`,poolname:`${name} daily pool`,primarydns:'192.0.2.55',secondarydns:'192.0.2.56',addresslist:`${name} daily`},custom:custom(Math.max(64,down/2),Math.max(64,local/2),Math.max(64,flow/2))}
]};}
function fixture(t,{grouped=false,profile}={}){
  const s=createService({encryptionKey:operationKey,adminEmail:'punishment-admin',adminPassword:'PunishmentAdminPassword!123',timezone:'UTC'});t.after(()=>s.close());
  const db=s.db,get=(sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;},all=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>db.prepare(sql).run(...args);
  if(!get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_punishment_state'"))db.exec(REFERENCE_PUNISHMENT_SCHEMA);
  const actor=s.login('punishment-admin','PunishmentAdminPassword!123').actor,owners=[];
  for(let n=1;n<=2;n++){const row=s.createReseller(actor,{name:`Punishment partner ${n}`,email:`punishment-partner-${n}@example.test`,password:`PunishmentPartnerPassword${n}!`});owners.push(s.login(row.email,`PunishmentPartnerPassword${n}!`).actor);}
  const native=(name,down)=>s.createPlan(actor,{name,price_cents:1200,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:down,up_kbps:1000,fup_down_kbps:500,fup_up_kbps:200});
  let plan,template;
  if(grouped){[plan,template]=s.importCatalogue(actor,{source_host:'192.0.2.20',currency:'USD',price_field:'default-price',billing_mode:'full-calendar-month',quota_bytes_per_mb:1000000,quota_timezone:'UTC',services:[source(570,'Synthetic regular',8000,16000,2000),source(571,'Synthetic restricted',1000,3000,500)]}).plans;}
  else{plan=native('Synthetic regular',30000);template=native('Synthetic restricted',2000);}
  const users=owners.map((who,n)=>s.createSubscriber(who,{name:`Punishment fixture ${n}`,username:`punishment-fixture-${n}`,password:'SyntheticPunishmentPPPPassword',plan_id:plan.id}));
  let nas;if(profile)nas=s.createNas(actor,{name:'Synthetic punishment NAS',ip:'192.0.2.250',exporter_ip:'192.0.2.250',coa_port:1700,secret:'SyntheticPunishmentNASSecret',rate_profile:profile});
  const flags={auditFailure:false,reconcileFailure:false,reconciles:0};
  const ctx={db,get,all,run,service:{reconcile:()=>{flags.reconciles++;if(flags.reconcileFailure)throw new Error('Synthetic reconciliation failure');return s.reconcile();}},tx:work=>transaction(db,work),check:(who,admin=false)=>{if(!who||!['admin','reseller'].includes(who.role))throw Object.assign(new Error('Sign in'),{status:401});if(admin&&who.role!=='admin')throw Object.assign(new Error('Admin required'),{status:403});},audit:(who,action,detail,resellerId)=>{if(flags.auditFailure)throw new Error('Synthetic punishment audit failure');run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),who.id,resellerId??null,action,detail,new Date().toISOString());},iso:()=>new Date().toISOString(),operationKey};
  const api=createReferencePunishment(ctx),punish=(body={},who=actor,sub=users[0])=>api.punish(who,sub.id,{profile_plan_id:template.id,reason:'Synthetic restricted rate test',request_id:randomUUID(),...body}),unpunish=(body={},who=actor,sub=users[0])=>api.unpunish(who,sub.id,{reason:'Synthetic rate restoration',request_id:randomUUID(),...body});
  const apply=(policy,rate_profile=profile??(grouped?'dashboard-split':'filter-id'),sub=users[0])=>api.apply({sub,policy,rate_profile});
  return{s,db,get,all,run,actor,owners,plan,template,users,nas,flags,ctx,api,punish,unpunish,apply};
}
const tables=['subscribers','invoices','payments','daily_usage','policy_monthly_usage','policy_refill_credits','reference_wallet_accounts','reference_wallet_entries'];
const snapshot=(f,list=tables)=>Object.fromEntries(list.map(name=>[name,f.all(`SELECT * FROM ${name} ORDER BY rowid`)]));

test('native restriction is reversible, selects template base rates and preserves all financial and measured records',t=>{
  const f=fixture(t,{profile:'filter-id'}),original=buildRatePolicy(f.plan,1000,'filter-id'),before=snapshot(f);
  assert.equal(f.apply(original),original);const state=f.punish();assert.equal(state.active,true);assert.equal(state.template_name,f.template.name);assert.equal(state.revision,1);assert.equal(state.policy_delivery_confirmed,false);assert.equal(f.apply(original),'rate:2000/1000');
  assert.equal(f.apply('disconnect'),'disconnect');assert.deepEqual(snapshot(f),before);assert.equal(f.flags.reconciles,1);
  const clear=f.unpunish();assert.equal(clear.active,false);assert.equal(clear.profile_plan_id,null);assert.equal(clear.revision,2);assert.equal(f.apply(original),original);assert.deepEqual(snapshot(f),before);assert.equal(f.flags.reconciles,2);
  assert.throws(()=>f.run('UPDATE reference_punishment_operations SET result_json=\'{}\''),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_punishment_operations'),/immutable/);
});

test('native split and managed families remain exact and intentional empty address lists survive',t=>{
  const f=fixture(t,{profile:'dashboard-split'});f.punish();const restricted=buildRatePolicy(f.template,0,'dashboard-split');
  assert.equal(f.apply('split:30000/1000/30000'),restricted);
  for(const address_list of['Subscriber address list','']){const original='managed:'+JSON.stringify({base_policy:'split:500/200/500',address_list}),result=f.apply(original),parsed=JSON.parse(result.slice(8));assert.equal(parsed.base_policy,restricted);assert.equal(parsed.address_list,address_list);assert.equal(networkServicePolicyChanged(original,result),false);}
  const invalid=['network:rate:1/1','managed:'+JSON.stringify({base_policy:'managed:{}',address_list:''}),'managed:'+JSON.stringify({base_policy:'split:1000/1000/1000',address_list:'',extra:true}),'imported:not-json'];
  for(const policy of invalid)assert.throws(()=>f.apply(policy));
  assert.throws(()=>f.apply('rate:1000/1000'),{status:400});
});

test('imported restriction preserves target FUP stage, thresholds, network defaults and ordered repeated Cisco attributes',t=>{
  const f=fixture(t,{grouped:true,profile:'dashboard-split'}),untouched=snapshot(f);f.punish();const original=buildRatePolicy(f.plan,1000000,'dashboard-split'),template=decodeServicePolicy(buildRatePolicy(f.template,0,'dashboard-split'));
  for(const wrapped of[false,true]){const before=wrapped?'managed:'+JSON.stringify({base_policy:original,address_list:''}):original,result=f.apply(before),fields=decodeServicePolicy(result),old=decodeServicePolicy(before);assert.equal(result.startsWith(wrapped?'managed:':'imported:'),true);assert.equal(fields.stage_level,old.stage_level);assert.equal(fields.threshold_bytes,old.threshold_bytes);assert.deepEqual(fields.radius_attributes,template.radius_attributes);assert.deepEqual(fields.reply_attributes.filter(a=>['Mikrotik-Rate-Limit','Cisco-AVPair'].includes(a.name)),template.radius_attributes);assert.deepEqual(fields.reply_attributes.filter(a=>!['Mikrotik-Rate-Limit','Cisco-AVPair'].includes(a.name)),old.reply_attributes.filter(a=>!['Mikrotik-Rate-Limit','Cisco-AVPair'].includes(a.name)));assert.equal(networkServicePolicyChanged(before,result),false);}
  assert.deepEqual(snapshot(f),untouched);assert.equal(f.api.validateActive(),true);
});

test('imported originals can use native split templates without copying their network settings',t=>{
  const f=fixture(t,{grouped:true,profile:'dashboard-split'}),native=f.s.createPlan(f.actor,{name:'Native restriction',price_cents:999,currency:'USD',cycle_days:1,daily_quota_bytes:0,down_kbps:640,up_kbps:300,fup_down_kbps:640,fup_up_kbps:300});f.punish({profile_plan_id:native.id});
  const original=buildRatePolicy(f.plan,1000000,'dashboard-split'),result=f.apply(original),fields=decodeServicePolicy(result);assert.equal(result.startsWith('imported:'),true);assert.equal(fields.stage_level,2);assert.equal(fields.threshold_bytes,1000000);assert.deepEqual(fields.radius_attributes,Object.entries(rateAttributes(policyFields(buildRatePolicy(native,0,'dashboard-split')))).map(([name,value])=>({name,value})));assert.equal(networkServicePolicyChanged(original,result),false);
});

test('scoped state reads and actual stored roles deny reseller, readonly, inactive and forged-admin mutations',t=>{
  const f=fixture(t);assert.equal(f.api.getState(f.owners[0],f.users[0].id).active,false);assert.deepEqual(f.api.getState(f.owners[0],f.users[0].id).actions,[]);assert.throws(()=>f.api.getState(f.owners[1],f.users[0].id),{status:404});
  const before=snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']);assert.throws(()=>f.punish({},f.owners[0]),{status:403});assert.throws(()=>f.punish({},{...f.owners[0],role:'admin'}),{status:401});assert.throws(()=>f.punish({},{...f.actor,read_only:true}),{status:403});assert.throws(()=>f.punish({},null),{status:401});
  const id=randomId(),resource=randomId(),time=new Date().toISOString();f.run('INSERT INTO operators VALUES(?,?,?,?,?,?,?,?)',id,'reseller',f.owners[0].reseller_id,'punishment-readonly','Readonly punishment',hashPassword('ReadonlyPunishmentPassword!123'),'active',time);f.run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,?,?,NULL)',resource,'readonly_user',f.owners[0].reseller_id,JSON.stringify({name:'Readonly punishment',username:'punishment-readonly',reseller_ids:[f.owners[0].reseller_id],permission_group_ids:[],disabled:false}),1,f.actor.id,time,time);f.run('INSERT INTO reference_operator_access VALUES(?,?,?,?,?,?)',id,resource,f.owners[0].reseller_id,f.actor.id,time,time);
  assert.throws(()=>f.punish({},{id,role:'reseller',reseller_id:f.owners[0].reseller_id}),{status:403});assert.deepEqual(snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']),before);f.run('UPDATE operators SET status=\'suspended\' WHERE id=?',f.actor.id);assert.throws(()=>f.punish(),{status:401});
});

test('UUID receipts replay exactly, conflict on target/action/payload and use secret-keyed domain-separated fingerprints',t=>{
  const f=fixture(t),request_id=randomUUID(),body={profile_plan_id:f.template.id,reason:'Synthetic restricted rate test',request_id},result=f.api.punish(f.actor,f.users[0].id,body),before=snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']);
  assert.deepEqual(f.api.punish(f.actor,f.users[0].id,{...body,request_id:request_id.toUpperCase()}),result);assert.deepEqual(snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']),before);assert.equal(f.flags.reconciles,1);
  for(const call of[()=>f.punish({...body,reason:'Changed reason'}),()=>f.punish(body,f.actor,f.users[1]),()=>f.unpunish({request_id})])assert.throws(call,{status:409});
  const payload={operator_id:f.actor.id,subscriber_id:f.users[0].id,action:'punish',body},expected=createHmac('sha256',Buffer.from(operationKey,'hex')).update('nexus-reference-punishment-v1\0').update(JSON.stringify(canonical(payload))).digest('hex'),row=f.get('SELECT * FROM reference_punishment_operations');assert.equal(row.payload_hmac,expected);assert.equal(JSON.stringify(row).includes(operationKey),false);assert.equal(JSON.stringify(row).includes('SyntheticPunishmentPPPPassword'),false);
});

test('strict actions reject unknown or unsafe fields and only match bounded POST routes',t=>{
  const f=fixture(t),before=snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']);
  for(const body of[null,[],{}])assert.throws(()=>f.api.punish(f.actor,f.users[0].id,body),{status:400});
  for(const body of[{request_id:'bad'}, {reason:'x'}, {reason:'x'.repeat(1001)}, {reason:'bad\u0000reason'}, {profile_plan_id:'../plan'}, {unexpected:true}])assert.throws(()=>f.punish(body),{status:400});
  assert.throws(()=>f.unpunish({profile_plan_id:f.template.id}),{status:400});assert.throws(()=>f.punish({profile_plan_id:'unknown-template'}),{status:404});assert.throws(()=>f.punish({},f.actor,{id:'missing-user'}),{status:404});assert.equal(f.api.handle({actor:f.actor,method:'GET',path:'/unrelated'}),undefined);assert.throws(()=>f.api.handle({actor:f.actor,method:'GET',path:`/users/${f.users[0].id}/actions/punish`}),{status:405});assert.throws(()=>f.api.handle({actor:f.actor,method:'POST',path:'/users/%ZZ/actions/unpunish',body:{}}),{status:400});assert.equal(f.api.handle({actor:f.actor,method:'POST',path:`/users/${f.users[0].id}/actions/punish`,body:{profile_plan_id:f.template.id,reason:'Valid route test',request_id:randomUUID()}}).data.active,true);
  assert.equal(before.reference_punishment_state.length,0);
});

test('invalid native/grouped family assignments and every registered NAS are checked before saving',t=>{
  const f=fixture(t,{grouped:true,profile:'dashboard-split'}),native=f.s.createPlan(f.actor,{name:'Native original',price_cents:100,currency:'USD',cycle_days:1,daily_quota_bytes:1,down_kbps:1000,up_kbps:500,fup_down_kbps:100,fup_up_kbps:100});f.run('UPDATE subscribers SET plan_id=? WHERE id=?',native.id,f.users[0].id);const before=snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']);
  assert.throws(()=>f.punish(),{status:400});assert.deepEqual(snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']),before);
  f.run('UPDATE subscribers SET plan_id=? WHERE id=?',f.plan.id,f.users[0].id);f.run('UPDATE nas SET rate_profile=\'filter-id\' WHERE id=?',f.nas.id);assert.throws(()=>f.punish(),{status:400});assert.deepEqual(snapshot(f,['reference_punishment_state','reference_punishment_operations','audit']),before);
});

test('template edits apply dynamically and validateActive guards tentative edits including dormant daily/monthly families',t=>{
  const f=fixture(t,{profile:'dashboard-split'});f.punish();const original='split:30000/1000/30000';assert.equal(f.apply(original),'split:2000/1000/2000');f.run('UPDATE plans SET down_kbps=3000 WHERE id=?',f.template.id);assert.equal(f.apply(original),'split:3000/1000/3000');assert.equal(f.api.validateActive(),true);
  const before=snapshot(f,['plans','reference_punishment_state','reference_punishment_operations']);assert.throws(()=>transaction(f.db,()=>{f.run('UPDATE plans SET down_kbps=1 WHERE id=?',f.template.id);f.api.validateActive();}),{status:400});assert.deepEqual(snapshot(f,['plans','reference_punishment_state','reference_punishment_operations']),before);
  f.run('UPDATE plans SET fup_down_kbps=1 WHERE id=?',f.plan.id);assert.throws(()=>f.api.validateActive(),{status:400});f.run('UPDATE plans SET fup_down_kbps=500 WHERE id=?',f.plan.id);const extras=f.s.getPlanExtras(f.actor,f.plan.id);extras.settings.monthly_fup={enabled:true,threshold_gb:1,profile:{download_kbps:1,upload_kbps:1,international_kbps:null}};f.run('INSERT INTO plan_policies VALUES(?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET settings_json=excluded.settings_json',f.plan.id,1,JSON.stringify(extras.settings),new Date().toISOString());assert.throws(()=>f.api.validateActive(),{status:400});assert.equal(f.unpunish().active,false);assert.equal(f.api.validateActive(),true);
});

test('late audit or reconciliation failures roll back state, immutable receipts, audit and queued work atomically',t=>{
  const f=fixture(t,{profile:'filter-id'}),invoice=f.s.listInvoices(f.actor).find(row=>row.subscriber_id===f.users[0].id);f.s.recordPayment(f.actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'PUNISHMENT-PAID-SYNTHETIC'});f.s.accounting({'NAS-IP-Address':f.nas.ip,'User-Name':f.users[0].username,'Acct-Status-Type':'Start','Acct-Session-Id':'punishment-synthetic-session','Framed-IP-Address':'100.64.250.1'});
  const list=[...tables,'sessions','coa_actions','reference_punishment_state','reference_punishment_operations','audit'],before=snapshot(f,list);f.flags.auditFailure=true;assert.throws(()=>f.punish(),/Synthetic punishment audit failure/);assert.deepEqual(snapshot(f,list),before);f.flags.auditFailure=false;f.flags.reconcileFailure=true;assert.throws(()=>f.punish(),/Synthetic reconciliation failure/);assert.deepEqual(snapshot(f,list),before);f.flags.reconcileFailure=false;
  f.db.exec("CREATE TRIGGER synthetic_punishment_journal_failure BEFORE INSERT ON reference_punishment_operations BEGIN SELECT RAISE(ABORT,'Synthetic late journal failure'); END;");assert.throws(()=>f.punish(),/Synthetic late journal failure/);assert.deepEqual(snapshot(f,list),before);f.db.exec('DROP TRIGGER synthetic_punishment_journal_failure');assert.equal(f.punish().active,true);
});

test('integrated authorization uses the selected restriction and restores exact original FUP replies without changing measured or paid history',t=>{
 const f=fixture(t,{profile:'filter-id'}),user=f.users[0],invoice=f.s.listInvoices(f.actor).find(row=>row.subscriber_id===user.id);f.s.recordPayment(f.actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'INTEGRATED-PUNISHMENT-SERVICE'});const day=new Date().toISOString().slice(0,10);f.run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',user.id,day,1000,123);const request={'User-Name':user.username,'NAS-IP-Address':f.nas.ip},before=snapshot(f),original=f.s.authorize(request);assert.deepEqual(original['reply:Filter-Id'].value,['500/200']);f.punish();assert.deepEqual(f.s.authorize(request)['reply:Filter-Id'].value,['2000/1000']);assert.deepEqual(snapshot(f),before);f.unpunish();assert.deepEqual(f.s.authorize(request)['reply:Filter-Id'].value,original['reply:Filter-Id'].value);assert.deepEqual(snapshot(f),before);
});

test('integrated subscriber family changes validate inside the original commit and roll back invoice repricing and audit together',t=>{
 const f=fixture(t,{grouped:true,profile:'dashboard-split'});f.punish();const native=f.s.createPlan(f.actor,{name:'Alternative native original',price_cents:300,currency:'USD',cycle_days:1,daily_quota_bytes:1000,down_kbps:1000,up_kbps:500,fup_down_kbps:100,fup_up_kbps:100}),before=snapshot(f,[...tables,'audit','sessions','coa_actions','reference_punishment_state','reference_punishment_operations']);
 assert.throws(()=>f.s.updateSubscriber(f.actor,f.users[0].id,{plan_id:native.id}),{status:400});assert.deepEqual(snapshot(f,[...tables,'audit','sessions','coa_actions','reference_punishment_state','reference_punishment_operations']),before);assert.equal(f.s.db.isTransaction,false);f.unpunish();assert.equal(f.s.updateSubscriber(f.actor,f.users[0].id,{plan_id:native.id}).plan_id,native.id);assert.equal(f.s.listInvoices(f.actor).find(row=>row.subscriber_id===f.users[0].id).amount_cents,300);
});
