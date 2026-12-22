import { createHmac } from 'node:crypto';
import { buildRatePolicy, policyFields, rateAttributes, validateRateProfile } from './rate-profile.mjs';
import { decodeServicePolicy } from './service-policies.mjs';
import { validateImportedRadiusAttributes } from './imported-service.mjs';
import { buildCoAPacket } from './coa.mjs';

export const REFERENCE_PUNISHMENT_SCHEMA = `
CREATE TABLE reference_punishment_state(subscriber_id TEXT PRIMARY KEY REFERENCES subscribers(id),active INTEGER NOT NULL CHECK(active IN (0,1)),profile_plan_id TEXT REFERENCES plans(id),reason TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=1),changed_by TEXT NOT NULL REFERENCES operators(id),changed_at TEXT NOT NULL,CHECK((active=1 AND profile_plan_id IS NOT NULL) OR (active=0 AND profile_plan_id IS NULL)));
CREATE INDEX reference_punishment_profile ON reference_punishment_state(profile_plan_id) WHERE active=1;
CREATE TABLE reference_punishment_operations(operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL CHECK(length(request_id)=36),subscriber_id TEXT NOT NULL REFERENCES subscribers(id),action TEXT NOT NULL CHECK(action IN ('punish','unpunish')),payload_hmac TEXT NOT NULL CHECK(length(payload_hmac)=64),result_json TEXT NOT NULL CHECK(json_valid(result_json)),created_at TEXT NOT NULL,PRIMARY KEY(operator_id,request_id));
CREATE TRIGGER reference_punishment_history_update BEFORE UPDATE ON reference_punishment_operations BEGIN SELECT RAISE(ABORT,'Punishment history is immutable'); END;
CREATE TRIGGER reference_punishment_history_delete BEFORE DELETE ON reference_punishment_operations BEGIN SELECT RAISE(ABORT,'Punishment history is immutable'); END;
`;

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ID=/^[A-Za-z0-9_-]{1,128}$/;
const RATE_NAMES=new Set(['Filter-Id','Mikrotik-Rate-Limit','Cisco-AVPair']);
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value));
const canonical=value=>Array.isArray(value)?value.map(canonical):plain(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;

export function createReferencePunishment(ctx) {
  const {db,tx,check,audit,service}=ctx;
  if(typeof ctx.operationKey!=='string'||!/^[a-f0-9]{64}$/i.test(ctx.operationKey))throw new Error('Punishment operation key is missing or invalid');
  const key=Buffer.from(ctx.operationKey,'hex');
  const get=ctx.get??((sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;});
  const all=ctx.all??((sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})));
  const run=ctx.run??((sql,...args)=>db.prepare(sql).run(...args));
  const iso=ctx.iso??(()=>new Date().toISOString());
  const fail=(status,message)=>{if(ctx.fail)return ctx.fail(status,message);throw Object.assign(new Error(message),{status});};
  function identifier(value,label='user') {if(typeof value!=='string'||!ID.test(value))fail(400,`A valid ${label} ID is required`);return value;}
  function readonly(actor) {return !!(actor.read_only||get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'")&&get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',actor.id));}
  const mayPunish=actor=>actor.role==='admin'||ctx.projectActor?.(actor)?.navigation_permissions?.includes('punish_users');
  function actorNow(actor,mutation=false) {
    check(actor);
    const op=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);
    if(!op||op.status!=='active'||!['admin','reseller'].includes(op.role)||op.role!==actor.role||op.role==='reseller'&&op.reseller_id!==actor.reseller_id)fail(401,'Sign in to continue');
    if(op.role==='reseller'&&get('SELECT status FROM resellers WHERE id=?',op.reseller_id)?.status!=='active')fail(401,'Sign in to continue');
    if(mutation&&(!mayPunish(op)||readonly(actor)))fail(403,'Only administrators can change restricted rate profiles');
    return op;
  }
  function ownedUser(actor,id,mutation=false) {
    actorNow(actor,mutation);identifier(id);
    const sub=get(`SELECT * FROM subscribers WHERE id=?${actor.role==='admin'?'':' AND reseller_id=?'}`,id,...(actor.role==='admin'?[]:[actor.reseller_id]));
    if(!sub)fail(404,'User not found');return sub;
  }
  function plan(id) {
    const row=get('SELECT * FROM plans WHERE id=?',id);if(!row)fail(404,'Restricted rate template not found');
    let settings=null;try{settings=row.service_settings_json?JSON.parse(row.service_settings_json):null;}catch{fail(409,'Stored service settings are invalid');}
    return {...row,service_settings:settings};
  }
  function state(id) {
    const row=get('SELECT p.*,t.name template_name FROM reference_punishment_state p LEFT JOIN plans t ON t.id=p.profile_plan_id WHERE p.subscriber_id=?',id);
    return row?{subscriber_id:id,active:!!row.active,profile_plan_id:row.profile_plan_id,template_name:row.template_name??null,reason:row.reason,revision:row.revision,changed_by:row.changed_by,changed_at:row.changed_at}:{subscriber_id:id,active:false,profile_plan_id:null,template_name:null,reason:null,revision:0,changed_by:null,changed_at:null};
  }
  function getState(actor,id) {
    ownedUser(actor,id);return {...state(id),actions:mayPunish(actor)&&!readonly(actor)?['punish','unpunish']:[],application:'restricted_rate_template',billing_unchanged:true,measured_usage_unchanged:true};
  }
  function parsePolicy(policy,prefix,keys) {
    let data;try{data=JSON.parse(policy.slice(prefix.length));}catch{fail(409,'Stored policy JSON is invalid');}
    if(!plain(data)||Object.keys(data).some(name=>!keys.includes(name))||keys.some(name=>!Object.hasOwn(data,name)))fail(409,'Stored policy fields are unsupported');
    return data;
  }
  function validateWire(policy,rateProfile) {
    const fields=decodeServicePolicy(policy);
    if(fields.rate_profile!==rateProfile)fail(400,'The restricted rate template is incompatible with this NAS profile');
    // This only builds an in-memory synthetic packet. It sends no network data.
    try{buildCoAPacket({secret:'SyntheticPolicyValidation',username:'u'.repeat(64),session_id:'s'.repeat(128),nas_ip:'192.0.2.1',framed_ip:'100.64.0.1',identifier:0,timestamp:0,...fields});}
    catch(error){if(Number.isInteger(error.status)&&error.status<500)throw error;fail(400,'The restricted rate template exceeds supported RADIUS wire bounds');}
    return fields;
  }
  function replaceRates(policy,templatePolicy,rateProfile) {
    if(typeof policy!=='string'||policy.length>32768)fail(409,'Stored policy is invalid');
    if(policy==='disconnect')return policy;
    if(!['rate:','split:','imported:','managed:'].some(prefix=>policy.startsWith(prefix)))fail(409,'Stored policy family is unsupported');
    if(policy.startsWith('managed:')) {
      const data=parsePolicy(policy,'managed:',['base_policy','address_list']);
      if(typeof data.base_policy!=='string'||data.base_policy.startsWith('managed:')||typeof data.address_list!=='string')fail(409,'Stored managed policy is invalid');
      decodeServicePolicy(policy);
      const base=replaceRates(data.base_policy,templatePolicy,rateProfile);
      return base===data.base_policy?policy:'managed:'+JSON.stringify({...data,base_policy:base});
    }
    const fields=validateWire(policy,rateProfile),replacement=validateWire(templatePolicy,rateProfile);
    if(policy.startsWith('rate:')) {
      if(!templatePolicy.startsWith('rate:'))fail(400,'A native Filter-Id policy requires a native Filter-Id rate template');
      return templatePolicy;
    }
    if(policy.startsWith('split:')) {
      if(!templatePolicy.startsWith('split:'))fail(400,'A native split policy cannot represent a grouped rate template; select a native service');
      return templatePolicy;
    }
    if(!policy.startsWith('imported:'))fail(409,'Stored policy family is unsupported');
    const original=parsePolicy(policy,'imported:',['stage_level','threshold_bytes','radius_attributes','reply_attributes']);
    const rateAttrs=replacement.radius_attributes??Object.entries(rateAttributes(replacement)).map(([name,value])=>({name,value}));
    const shaped=validateImportedRadiusAttributes(rateAttrs,{shapingOnly:true});
    const replies=[...shaped,...fields.reply_attributes.filter(attribute=>!RATE_NAMES.has(attribute.name))];
    validateImportedRadiusAttributes(replies);
    if(JSON.stringify(original.radius_attributes)===JSON.stringify(shaped)&&JSON.stringify(original.reply_attributes)===JSON.stringify(replies))return policy;
    const result='imported:'+JSON.stringify({...original,radius_attributes:shaped,reply_attributes:replies});validateWire(result,rateProfile);return result;
  }
  function profiles(p) {
    const rows=all(`SELECT DISTINCT rate_profile FROM nas ${ctx.activeNasSession?'WHERE deleted_at IS NULL':''} ORDER BY rate_profile`);
    return rows.length?rows.map(row=>validateRateProfile(row.rate_profile)):[p.service_settings?'dashboard-split':'filter-id'];
  }
  function representativePolicies(p,rateProfile) {
    const values=[buildRatePolicy(p,0,rateProfile)];
    if(p.service_settings){for(const stage of p.service_settings.daily_fup)values.push(buildRatePolicy(p,stage.threshold_bytes,rateProfile));}
    else if(p.daily_quota_bytes>0)values.push(buildRatePolicy(p,p.daily_quota_bytes,rateProfile));
    const stored=get('SELECT settings_json FROM plan_policies WHERE plan_id=?',p.id);
    let monthly;try{monthly=stored&&JSON.parse(stored.settings_json).monthly_fup;}catch{fail(409,'Stored monthly policy settings are invalid');}
    if(monthly?.enabled&&monthly.profile){
      const m=monthly.profile;
      values.push(buildRatePolicy(p.service_settings?{...p,service_settings:{...p.service_settings,base:m,daily_fup:[]}}:{...p,daily_quota_bytes:0,down_kbps:m.download_kbps,up_kbps:m.upload_kbps,international_kbps:m.international_kbps},0,rateProfile));
    }
    return [...new Set(values)];
  }
  function validateBinding(sub,template) {
    const original=plan(sub.plan_id);
    for(const rateProfile of profiles(original)) {
      const replacement=buildRatePolicy(template,0,rateProfile);validateWire(replacement,rateProfile);
      for(const policy of representativePolicies(original,rateProfile))replaceRates(policy,replacement,rateProfile);
    }
  }
  function validateActive() {
    for(const binding of all('SELECT s.*,p.profile_plan_id restricted_plan_id FROM reference_punishment_state p JOIN subscribers s ON s.id=p.subscriber_id WHERE p.active=1 ORDER BY s.id')) {
      try{validateBinding(binding,plan(binding.restricted_plan_id));}
      catch(error){if(Number.isInteger(error.status)&&error.status<500)throw Object.assign(new Error('An active restricted rate profile is incompatible with the selected service or NAS; change or remove that restriction first'),{status:400,subscriber_id:binding.id,profile_plan_id:binding.restricted_plan_id});throw error;}
    }
    return true;
  }
  function apply({sub,policy,rate_profile}) {
    if(!sub||typeof sub.id!=='string')fail(400,'A valid subscriber is required');
    const current=get('SELECT profile_plan_id FROM reference_punishment_state WHERE subscriber_id=? AND active=1',sub.id);
    if(!current||policy==='disconnect')return policy;
    const rateProfile=validateRateProfile(rate_profile),replacement=buildRatePolicy(plan(current.profile_plan_id),0,rateProfile);
    return replaceRates(policy,replacement,rateProfile);
  }
  function action(actor,id,name,body) {
    actorNow(actor,true);identifier(id);
    if(!['punish','unpunish'].includes(name))fail(404,'Unknown restricted rate action');
    const keys=name==='punish'?['profile_plan_id','reason','request_id']:['reason','request_id'];
    if(!plain(body)||Object.keys(body).some(key=>!keys.includes(key)))fail(400,'Unsupported restricted rate action field');
    if(typeof body.request_id!=='string'||!UUID.test(body.request_id))fail(400,'A valid request UUID is required');
    if(typeof body.reason!=='string'||body.reason.trim().length<3||Buffer.byteLength(body.reason)>1000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.reason))fail(400,'A reason between 3 and 1,000 bytes is required');
    if(name==='punish')identifier(body.profile_plan_id,'rate template');
    const requestId=body.request_id.toLowerCase(),reason=body.reason.trim(),payload={operator_id:actor.id,subscriber_id:id,action:name,body:{...body,request_id:requestId,reason}};
    const hmac=createHmac('sha256',key).update('nexus-reference-punishment-v1\0').update(JSON.stringify(canonical(payload))).digest('hex');
    return tx(()=>{
      const sub=ownedUser(actor,id,true),previous=get('SELECT * FROM reference_punishment_operations WHERE operator_id=? AND request_id=?',actor.id,requestId);
      if(previous){if(previous.subscriber_id!==id||previous.action!==name||previous.payload_hmac!==hmac)fail(409,'This request UUID was already used for a different restricted rate action');let result;try{result=JSON.parse(previous.result_json);}catch{throw new Error('Stored restricted rate receipt is invalid');}return result;}
      const before=state(id),active=name==='punish',templateId=active?body.profile_plan_id:null,time=iso();
      if(active)validateBinding(sub,plan(templateId));
      const changed=before.active!==active||before.profile_plan_id!==templateId;
      run('INSERT INTO reference_punishment_state VALUES(?,?,?,?,?,?,?) ON CONFLICT(subscriber_id) DO UPDATE SET active=excluded.active,profile_plan_id=excluded.profile_plan_id,reason=excluded.reason,revision=excluded.revision,changed_by=excluded.changed_by,changed_at=excluded.changed_at',id,active?1:0,templateId,reason,before.revision+1,actor.id,time);
      let queued=0;
      if(changed&&service?.reconcile){service.reconcile();queued=get(`SELECT COUNT(*) n FROM coa_actions a JOIN sessions s ON s.id=a.session_id WHERE s.subscriber_id=? AND s.ended_at IS NULL AND ${ctx.activeNasSession?.('s')??'1=1'}`,id).n;}
      audit(actor,active?'Restricted rate profile applied':'Restricted rate profile removed',`${id}: ${active?templateId:'original service rates'}; ${reason}`,sub.reseller_id);
      const result={...state(id),changed,queued_sessions:queued,policy_delivery_confirmed:false,application:'restricted_rate_template',billing_unchanged:true,measured_usage_unchanged:true};
      run('INSERT INTO reference_punishment_operations VALUES(?,?,?,?,?,?,?)',actor.id,requestId,id,name,hmac,JSON.stringify(result),time);return result;
    });
  }
  function handle({actor,method,path,body={}}) {
    const match=typeof path==='string'&&path.length<=512&&path.match(/^\/users\/([^/]+)\/actions\/(punish|unpunish)$/);
    if(!match)return undefined;if(method!=='POST')fail(405,'Use POST to change a restricted rate profile');
    let id;try{id=decodeURIComponent(match[1]);}catch{fail(400,'Invalid user ID encoding');}
    return {data:action(actor,id,match[2],body)};
  }
  return {getState,apply,validateActive,action,punish:(actor,id,body)=>action(actor,id,'punish',body),unpunish:(actor,id,body)=>action(actor,id,'unpunish',body),handle};
}
