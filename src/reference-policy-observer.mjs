// The caller invokes acknowledge only after an authenticated NAS CoA ACK.
// This module records that policy fact, never a guessed quota threshold crossing.
const POLICY_LIMIT = 32768;
const inactive = () => Object.freeze({ active:false });
const identifier = value => typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const policyString = value => typeof value==='string' && value.length>0 && Buffer.byteLength(value,'utf8')<=POLICY_LIMIT;
const plain = value => !!value && typeof value==='object' && !Array.isArray(value) && [Object.prototype,null].includes(Object.getPrototypeOf(value));
const integer = value => Number.isSafeInteger(value) && value>=0;
const ignored = reason => ({ recorded:false,ignored:true,reason });

export function createReferencePolicyObserver({get,recordPolicyEvent,policyFields,plan,usage,refillCredits,monthlyFupActive,now=()=>Date.now(),hash}) {
  for (const [name,value] of Object.entries({get,recordPolicyEvent,policyFields,plan,usage,refillCredits,monthlyFupActive,now,hash})) {
    if (typeof value!=='function') throw new TypeError(`Policy observer requires ${name}`);
  }
  function fingerprint(domain,value) {
    const result=hash(domain+'\0'+value);
    if (typeof result!=='string' || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/i.test(result)) throw new TypeError('Policy observer hash must be hexadecimal');
    return result.toLowerCase();
  }
  function timestamp() {
    const value=now();
    if (!Number.isSafeInteger(value) || value<0 || value>8640000000000000) throw new TypeError('Policy observer time is invalid');
    return { time:value,iso:new Date(value).toISOString() };
  }
  function decode(policy) {
    if (!policyString(policy)) throw new TypeError('Policy observer requires a bounded policy string');
    const fields=policyFields(policy);
    if (!plain(fields)) throw new TypeError('Policy observer decoded fields are invalid');
    if (fields.stage_level!==undefined && (!integer(fields.stage_level)||fields.stage_level>1000)) throw new TypeError('Policy observer stage is invalid');
    return fields;
  }
  function day(value) {
    if (typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value+'T00:00:00Z')) || new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value) throw new TypeError('Policy observer day is invalid');
    return value;
  }
  function policyFingerprint(policy,snapshot) {
    // Only bounded, validated scalar fields reach JSON; no raw policy object,
    // subscriber record, attributes, callbacks or secret fields are serialized.
    return fingerprint('nexus-reference-fup-policy-v1',JSON.stringify({policy,subscriber_id:snapshot.subscriber_id,plan_id:snapshot.plan_id,policy_kind:snapshot.policy_kind,level:snapshot.level,captured_at:snapshot.captured_at,day:snapshot.day??null}));
  }
  function capture(subscriberId,policy) {
    if (policy==='disconnect') return inactive();
    if (!identifier(subscriberId)) throw new TypeError('Policy observer subscriber ID is invalid');
    const fields=decode(policy),sub=get('SELECT id,plan_id FROM subscribers WHERE id=?',subscriberId);
    if (!sub) return inactive();
    if (sub.id!==subscriberId || !identifier(sub.plan_id)) throw new TypeError('Policy observer subscriber resource is invalid');
    const selected=plan(sub.plan_id);
    if (!plain(selected) || selected.id!==sub.plan_id) throw new TypeError('Policy observer plan resource is invalid');
    const clock=timestamp(),monthly=monthlyFupActive({sub,plan:selected,now:clock.time});
    if (typeof monthly!=='boolean') throw new TypeError('Policy observer monthly state is invalid');
    let kind='daily',level=0,observed;
    if (fields.stage_level!==undefined && fields.stage_level>0) {
      // A positive encoded imported level is stronger evidence than a later
      // quota flag. Never relabel an encoded daily profile as monthly.
      level=fields.stage_level;
    } else if (monthly) {
      kind='monthly'; // Monthly profiles have no daily level; retain level0.
    } else if (fields.stage_level===undefined) {
      const quota=selected.daily_quota_bytes;
      if (!integer(quota)) throw new TypeError('Policy observer daily quota is invalid');
      if (quota>0) {
        observed=usage(subscriberId,selected);
        const measured=typeof observed==='number'?observed:plain(observed)?observed.chargeable_bytes:undefined;
        const credit=refillCredits(subscriberId,selected);
        if (!integer(measured)||!integer(credit)) throw new TypeError('Policy observer daily usage is invalid');
        level=Math.max(0,measured-credit)>=quota?1:0;
      }
    }
    if (kind==='daily'&&level===0) return inactive();
    const snapshot={active:true,subscriber_id:subscriberId,plan_id:selected.id,policy_kind:kind,level,captured_at:clock.iso,...(plain(observed)&&observed.day!==undefined?{day:day(observed.day)}:{})};
    return Object.freeze({...snapshot,policy_hash:policyFingerprint(policy,snapshot)});
  }
  function snapshotValid(snapshot) {
    if (!plain(snapshot)||snapshot.active!==true) return false;
    if (Object.keys(snapshot).some(name=>!['active','subscriber_id','plan_id','policy_kind','level','captured_at','policy_hash','day'].includes(name))) return false;
    if (!identifier(snapshot.subscriber_id)||!identifier(snapshot.plan_id)||!['daily','monthly'].includes(snapshot.policy_kind)) return false;
    if (!integer(snapshot.level)||snapshot.level>1000||snapshot.policy_kind==='daily'&&snapshot.level===0||snapshot.policy_kind==='monthly'&&snapshot.level!==0) return false;
    if (typeof snapshot.policy_hash!=='string'||!/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(snapshot.policy_hash)) return false;
    if (typeof snapshot.captured_at!=='string'||snapshot.captured_at.length>40||!Number.isFinite(Date.parse(snapshot.captured_at))) return false;
    if (snapshot.day!==undefined) {try{day(snapshot.day);}catch{return false;}}
    return true;
  }
  function acknowledge(input) {
    if (!plain(input)) return ignored('invalid_acknowledgement');
    const {action_id:actionId,session_id:sessionId,policy,previous_policy:previous,snapshot}=input;
    if (Object.hasOwn(input,'ok')&&input.ok!==true) return ignored('not_acknowledged');
    if (!identifier(actionId)||!identifier(sessionId)) return ignored('invalid_resource');
    if (!policyString(policy)||policy==='disconnect') return ignored('inactive_policy');
    if (previous!==null&&previous!==undefined&&!policyString(previous)) return ignored('invalid_previous_policy');
    if (policy===previous) return ignored('unchanged_policy');
    if (!snapshotValid(snapshot)) return ignored('inactive_snapshot');
    if (policyFingerprint(policy,snapshot)!==snapshot.policy_hash) return ignored('policy_snapshot_mismatch');
    const session=get('SELECT subscriber_id FROM sessions WHERE id=?',sessionId);
    if (!session||session.subscriber_id!==snapshot.subscriber_id) return ignored('session_snapshot_mismatch');
    const fields=decode(policy);
    if (fields.stage_level!==undefined&&(snapshot.policy_kind==='daily'?fields.stage_level!==snapshot.level:fields.stage_level!==0)) return ignored('stage_snapshot_mismatch');
    const eventId=fingerprint('nexus-reference-fup-ack-v1',actionId),clock=timestamp();
    const description=snapshot.policy_kind==='monthly'
      ? `NAS acknowledged monthly FUP policy (service ${snapshot.plan_id}).`
      : `NAS acknowledged daily FUP policy, level ${snapshot.level} (service ${snapshot.plan_id}).`;
    const result=recordPolicyEvent({subscriber_id:snapshot.subscriber_id,type:'fup',level:snapshot.level,policy_kind:snapshot.policy_kind,description,event_time:clock.iso,event_id:eventId});
    if (!plain(result)||typeof result.recorded!=='boolean') throw new TypeError('Policy event recorder returned an invalid result');
    return result.recorded?{recorded:true,event_id:eventId}:{recorded:false,ignored:true,reason:'duplicate_action',event_id:eventId};
  }
  return {capture,acknowledge};
}
