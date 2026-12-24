import { nextQuotaMidnight } from './billing-term.mjs';
import { creditLimit } from './reseller-credit.mjs';
import { createHmac } from 'node:crypto';
import { managedSession } from './accounting-recovery.mjs';
import { createRenameGuard, writeSingleRename } from './subscriber-rename.mjs';

export const REFERENCE_USER_CONTROLS_SCHEMA = `
CREATE TABLE reference_mac_bindings(subscriber_id TEXT PRIMARY KEY REFERENCES subscribers(id),mac_address TEXT CHECK(mac_address IS NULL OR length(mac_address)=17),revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),updated_by TEXT NOT NULL REFERENCES operators(id),updated_at TEXT NOT NULL);
CREATE TABLE reference_manual_daily_credits(id TEXT PRIMARY KEY,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),plan_id TEXT NOT NULL REFERENCES plans(id),day TEXT NOT NULL,credit_bytes INTEGER NOT NULL CHECK(credit_bytes>=0),measured_bytes INTEGER NOT NULL CHECK(measured_bytes>=0),refill_bytes INTEGER NOT NULL CHECK(refill_bytes>=0),prior_manual_bytes INTEGER NOT NULL CHECK(prior_manual_bytes>=0),reason TEXT NOT NULL,operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX reference_daily_credits_policy ON reference_manual_daily_credits(subscriber_id,day,plan_id);
CREATE TABLE reference_manual_monthly_baselines(id TEXT PRIMARY KEY,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),plan_id TEXT NOT NULL REFERENCES plans(id),month TEXT NOT NULL,measured_bytes INTEGER NOT NULL CHECK(measured_bytes>=0),prior_baseline_bytes INTEGER NOT NULL CHECK(prior_baseline_bytes>=0),reason TEXT NOT NULL,operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX reference_monthly_baselines_policy ON reference_manual_monthly_baselines(subscriber_id,month,plan_id);
CREATE TABLE reference_user_control_operations(operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),action TEXT NOT NULL CHECK(action IN ('bind-mac','reset-mac','rename','reset-fup','reset-monthly-quota','add-days')),payload_hmac TEXT NOT NULL CHECK(length(payload_hmac)=64),result_json TEXT NOT NULL CHECK(json_valid(result_json)),created_at TEXT NOT NULL,PRIMARY KEY(operator_id,request_id));
CREATE TRIGGER reference_daily_credits_immutable_update BEFORE UPDATE ON reference_manual_daily_credits BEGIN SELECT RAISE(ABORT,'Manual quota history is immutable'); END;
CREATE TRIGGER reference_daily_credits_immutable_delete BEFORE DELETE ON reference_manual_daily_credits BEGIN SELECT RAISE(ABORT,'Manual quota history is immutable'); END;
CREATE TRIGGER reference_monthly_baselines_immutable_update BEFORE UPDATE ON reference_manual_monthly_baselines BEGIN SELECT RAISE(ABORT,'Manual quota history is immutable'); END;
CREATE TRIGGER reference_monthly_baselines_immutable_delete BEFORE DELETE ON reference_manual_monthly_baselines BEGIN SELECT RAISE(ABORT,'Manual quota history is immutable'); END;
CREATE TRIGGER reference_control_operations_immutable_update BEFORE UPDATE ON reference_user_control_operations BEGIN SELECT RAISE(ABORT,'User control history is immutable'); END;
CREATE TRIGGER reference_control_operations_immutable_delete BEFORE DELETE ON reference_user_control_operations BEGIN SELECT RAISE(ABORT,'User control history is immutable'); END;
`;

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ACTIONS = ['bind-mac','reset-mac','rename','reset-fup','reset-monthly-quota','add-days'];
const CONTROL_GRANTS = new Map([['rename','rename_users'],['reset-fup','resetfup_users'],['reset-monthly-quota','reset_monthly_quota_users'],['add-days','add_days_users']]);
const fail = (status,message) => { throw Object.assign(new Error(message),{status}); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value==='object'
  ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value;

export function normalizeMac(value) {
  if (typeof value!=='string' || value.length>32 || /[\u0000-\u001f\u007f]/.test(value)) fail(400,'Enter a valid six-octet MAC address');
  const source=value.trim();
  if (!/^(?:[a-f0-9]{12}|[a-f0-9]{4}(?:\.[a-f0-9]{4}){2}|[a-f0-9]{2}(?::[a-f0-9]{2}){5}|[a-f0-9]{2}(?:-[a-f0-9]{2}){5})$/i.test(source)) fail(400,'Enter a valid six-octet MAC address');
  return source.replace(/[.:-]/g,'').toUpperCase().match(/../g).join(':');
}

export function createReferenceUserControls(ctx) {
  const {db,service,check,audit,tx,randomId}=ctx;
  if (typeof ctx.operationKey!=='string' || !/^[a-f0-9]{64}$/i.test(ctx.operationKey)) throw new Error('User control operation key is missing or invalid');
  const key=Buffer.from(ctx.operationKey,'hex');
  const get=ctx.get??((sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;});
  const run=ctx.run??((sql,...args)=>db.prepare(sql).run(...args));
  const now=ctx.now??(()=>Date.now());
  const iso=value=>new Date(value??now()).toISOString();
  const error=(status,message)=>ctx.fail?ctx.fail(status,message):fail(status,message);
  function object(body) {
    if (!body || typeof body!=='object' || Array.isArray(body) || ![Object.prototype,null].includes(Object.getPrototypeOf(body))) error(400,'A control request must be an object');
    return body;
  }
  function allowed(body,fields) {
    object(body);
    for (const field of Object.keys(body)) if (!fields.includes(field)) error(400,`Unsupported control field: ${field}`);
  }
  function integer(value,label,min=0,max=Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(value) || value<min || value>max) error(400,`${label} must be an integer between${min} and${max}`);
    return value;
  }
  function identifier(value) {
    if (typeof value!=='string' || !value || value.length>128 || /[\u0000-\u001f\u007f]/.test(value)) error(400,'A valid user ID is required');
    return value;
  }
  function isReadonly(actor) {
    const accessTable=get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'");
    return !!(actor.read_only || accessTable&&get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',actor.id));
  }
  const mayControl=(actor,name)=>actor?.role==='admin'||!CONTROL_GRANTS.has(name)||ctx.projectActor?.(actor)?.navigation_permissions?.includes(CONTROL_GRANTS.get(name))===true;
  function currentActor(actor,admin=false,mutation=true) {
    check(actor,admin);
    const op=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);
    if (!op || op.status!=='active' || op.role!==actor.role || op.role==='reseller'&&op.reseller_id!==actor.reseller_id) error(401,'Sign in to continue');
    if (mutation&&isReadonly(actor)) error(403,'Readonly accounts cannot change user controls');
    if (admin&&op.role!=='admin') error(403,'Administrator access is required');
  }
  function subscriber(actor,subscriberId,admin=false,mutation=true) {
    currentActor(actor,admin,mutation);
    const row=get(`SELECT * FROM subscribers WHERE id=?${actor.role==='admin'?'':' AND reseller_id=?'}`,identifier(subscriberId),...(actor.role==='admin'?[]:[actor.reseller_id]));
    if (!row) error(404,'User not found');
    return row;
  }
  function period(value,length) {
    if (typeof value!=='string' || value.length!==length || !(length===10?/^\d{4}-\d{2}-\d{2}$/:/^\d{4}-\d{2}$/).test(value)) error(400,'Invalid policy period');
    const full=length===10?value:value+'-01';
    if (!Number.isFinite(Date.parse(full+'T00:00:00Z')) || new Date(full+'T00:00:00Z').toISOString().slice(0,10)!==full) error(400,'Invalid policy period');
    return value;
  }
  function dateParts(zone) {
    let parts;
    try { parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(now())).filter(part=>part.type!=='literal').map(part=>[part.type,part.value])); }
    catch { error(500,'Configured policy timezone is invalid'); }
    return {day:`${parts.year}-${parts.month}-${parts.day}`,month:`${parts.year}-${parts.month}`};
  }
  function policyPeriods(sub) {
    const settings=get('SELECT daily_reset_timezone FROM billing_settings WHERE id=1'),plan=get('SELECT service_settings_json FROM plans WHERE id=?',sub.plan_id);
    if (!settings||!plan) error(409,'The user policy is unavailable');
    const planSettings=plan.service_settings_json?JSON.parse(plan.service_settings_json):null;
    const monthlyZone=planSettings?.billing?.timezone||planSettings?.quota?.timezone||ctx.timezone||settings.daily_reset_timezone;
    return {day:dateParts(settings.daily_reset_timezone).day,month:dateParts(monthlyZone).month,daily_timezone:settings.daily_reset_timezone,monthly_timezone:monthlyZone};
  }
  function amount(value,label='Recorded usage') { return integer(value,label); }
  function extraDailyCredit(subscriberId,day,planId) {
    identifier(subscriberId);identifier(planId);period(day,10);
    return amount(get('SELECT COALESCE(SUM(credit_bytes),0) n FROM reference_manual_daily_credits WHERE subscriber_id=? AND day=? AND plan_id=?',subscriberId,day,planId).n,'Manual daily credit');
  }
  function monthlyBaseline(subscriberId,month,planId) {
    identifier(subscriberId);identifier(planId);period(month,7);
    return amount(get('SELECT COALESCE(MAX(measured_bytes),0) n FROM reference_manual_monthly_baselines WHERE subscriber_id=? AND month=? AND plan_id=?',subscriberId,month,planId).n,'Manual monthly baseline');
  }
  function monthlyChargeable(subscriberId,month,planId,measuredBytes) {
    return Math.max(0,amount(measuredBytes)-monthlyBaseline(subscriberId,month,planId));
  }
  function getMacBinding(subscriberId) {
    const value=get('SELECT mac_address FROM reference_mac_bindings WHERE subscriber_id=?',identifier(subscriberId))?.mac_address??null;
    if (!value) return null;
    try { return normalizeMac(value); } catch { error(403,'The account device binding requires administrator review'); }
  }
  function stationId(attributes) {
    let value=attributes?.['Calling-Station-Id'];
    if (value&&typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,'value')) value=value.value;
    if (Array.isArray(value)) { if(value.length!==1)return null;[value]=value; }
    try { return normalizeMac(value); } catch { return null; }
  }
  function authorizeMac(attributes,sub) {
    const bound=getMacBinding(sub?.id);
    if (bound && stationId(attributes)!==bound) error(403,'The device MAC does not match this account binding');
    return true;
  }
  function dailyResetCharge(actor,sub,day,credit,manual,refill) {
    if (!sub.reseller_id || service.invoiceCycleSettings?.()?.charge_daily_reset !== true) return null;
    const plan=get('SELECT service_settings_json FROM plans WHERE id=?',sub.plan_id);
    const price=plan?.service_settings_json ? JSON.parse(plan.service_settings_json).billing?.reset_fup_price : null;
    if (price == null || price === 0) return null;
    // Imported reset fees are decimal USD. Reject fractional cents and never
    // convert the source fee silently after a global currency change.
    const cents=Math.round(price*100);
    const valid=Number.isSafeInteger(cents) && cents>0 && cents<=1_000_000_000 && cents/100===price;
    const reseller=get(`SELECT r.name,r.status,p.deleted_at FROM resellers r
      LEFT JOIN reference_reseller_profiles p ON p.reseller_id=r.id WHERE r.id=?`,sub.reseller_id);
    const wallet=get(`SELECT a.id,COALESCE(SUM(e.amount_cents),0) balance FROM reference_wallet_accounts a
      LEFT JOIN reference_wallet_entries e ON e.account_id=a.id
      WHERE a.owner_kind='reseller' AND a.owner_id=? AND a.currency='USD' GROUP BY a.id`,sub.reseller_id)??{id:null,balance:0};
    const limit=creditLimit(get,sub.reseller_id,'USD');
    const profile=get('SELECT archived_at,settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',sub.id);
    let reason=null;
    if (!valid || get('SELECT currency FROM billing_settings WHERE id=1').currency!=='USD') reason='Daily reset charges require a valid USD fee and USD billing.';
    else if (reseller?.status!=='active'||reseller.deleted_at) reason='An active assigned reseller is required.';
    else if (sub.status!=='active' || !(Date.parse(sub.valid_until)>now()) || profile?.archived_at ||
             (profile && JSON.parse(profile.settings_json).line_cancelled)) reason='The subscriber must have active paid service.';
    else if (!credit) reason='No daily usage remains to reset.';
    else if (!Number.isSafeInteger(wallet?.balance) || wallet.balance-cents < -limit || wallet.balance>9_000_000_000_000) reason='Insufficient available reseller wallet balance and credit.';
    const quote={reseller_id:sub.reseller_id,reseller_name:reseller?.name??null,plan_id:sub.plan_id,day,
      amount_cents:valid?cents:null,currency:'USD',can_reset:!reason,unavailable_reason:reason};
    // More traffic may arrive while the confirmation is open. A different
    // reset or refill, however, invalidates that review even in another tab.
    Object.assign(quote,{balance_cents:wallet.balance,credit_limit_cents:limit,after_cents:valid?wallet.balance-cents:null,valid_until:sub.valid_until});
    quote.quote_token=reason?null:createHmac('sha256',key).update('daily-fup-reset-v1\0')
      .update(JSON.stringify([actor.id,sub.id,wallet.id,quote,manual,refill])).digest('hex');
    return {quote,wallet};
  }
  function debitDailyReset(actor,sub,charge,requestId,body,entryId) {
    if (!charge) {
      if (body.confirm_charge) error(409,'Daily reset terms changed. Reload the subscriber.');
      return {};
    }
    const {quote,wallet}=charge;
    if (!quote.can_reset) error(409,quote.unavailable_reason);
    if (body.confirm_charge!==true || body.confirm_amount_cents!==quote.amount_cents ||
        body.reseller_id!==quote.reseller_id || body.plan_id!==quote.plan_id || body.currency!==quote.currency ||
        body.day!==quote.day || body.quote_token!==quote.quote_token) error(409,'Review and confirm the current daily reset charge.');
    if(!wallet.id){
      wallet.id=randomId();
      run('INSERT INTO reference_wallet_accounts(id,owner_kind,owner_id,currency,revision,created_at) VALUES(?,?,?,?,?,?)',wallet.id,'reseller',sub.reseller_id,'USD',0,iso());
    }
    run(`INSERT INTO reference_wallet_entries
      (id,account_id,amount_cents,balance_after_cents,type,operation_id,note,operator_id,created_at)
      VALUES(?,?,?,?,'daily_fup_reset',?,?,?,?)`,entryId,wallet.id,-quote.amount_cents,wallet.balance-quote.amount_cents,
      actor.id+':'+requestId,'Daily FUP reset for '+sub.username+' on '+quote.day,actor.id,iso());
    run('UPDATE reference_wallet_accounts SET revision=revision+1 WHERE id=?',wallet.id);
    return {charged_amount_cents:quote.amount_cents,currency:quote.currency,reseller_id:sub.reseller_id,wallet_entry_id:entryId};
  }
  function getUserControlState(actor,subscriberId) {
    const sub=subscriber(actor,subscriberId,false,false),p=policyPeriods(sub),binding=get('SELECT mac_address,revision,updated_at FROM reference_mac_bindings WHERE subscriber_id=?',sub.id),measuredDaily=amount(get('SELECT COALESCE(chargeable_bytes,0) n FROM daily_usage WHERE subscriber_id=? AND day=?',sub.id,p.day)?.n??0),refill=amount(get('SELECT COALESCE(SUM(quota_bytes),0) n FROM policy_refill_credits WHERE subscriber_id=? AND day=? AND plan_id=?',sub.id,p.day,sub.plan_id).n),manual=extraDailyCredit(sub.id,p.day,sub.plan_id),measuredMonthly=amount(get('SELECT COALESCE(chargeable_bytes,0) n FROM policy_monthly_usage WHERE subscriber_id=? AND month=?',sub.id,p.month)?.n??0),baseline=monthlyBaseline(sub.id,p.month,sub.plan_id);
    const readonly=isReadonly(actor),effective=Math.max(0,measuredDaily-refill-manual);
    const charge=!readonly&&mayControl(actor,'reset-fup')?dailyResetCharge(actor,sub,p.day,effective,manual,refill):null;
    return {subscriber_id:sub.id,mac_address:getMacBinding(sub.id),mac_binding_active:!!binding?.mac_address,binding_revision:binding?.revision??0,binding_updated_at:binding?.updated_at??null,...p,next_daily_reset:nextQuotaMidnight(p.day,p.daily_timezone),daily:{measured_bytes:measuredDaily,paid_refill_credit_bytes:refill,manual_credit_bytes:manual,effective_bytes:effective},monthly:{measured_bytes:measuredMonthly,manual_baseline_bytes:baseline,effective_bytes:Math.max(0,measuredMonthly-baseline)},daily_reset_charge:charge?.quote??null,actions:readonly?[]:ACTIONS.filter(action=>mayControl(actor,action)),complimentary_grants_require_admin:true,measured_history_preserved:true};
  }
  function grantReason(body,paid) {
    if (!paid && body.confirm_complimentary!==true) error(400,'Confirm that this is an intentional complimentary grant');
    if (typeof body.reason!=='string' || body.reason.trim().length<3 || body.reason.length>1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.reason)) error(400,'A reason of3–1000 characters is required');
    return body.reason.trim();
  }
  function queueReconnect(subscriberId) {
    const count=run(`UPDATE sessions SET force_disconnect=1 WHERE subscriber_id=? AND ended_at IS NULL AND ${ctx.activeNasSession?.('sessions')??'1=1'} AND ${managedSession} AND last_seen>=?`,subscriberId,iso(now()-180000)).changes;
    service.reconcile([subscriberId]);
    return Number(count);
  }
  function operation(actor,sub,action,body,work) {
    if (typeof body.request_id!=='string'||!UUID.test(body.request_id)) error(400,'A valid request UUID is required');
    const requestId=body.request_id.toLowerCase(),normalized={...body,request_id:requestId};
    const fingerprint=createHmac('sha256',key).update('nexus-reference-user-controls-v1\0').update(JSON.stringify(canonical({operator_id:actor.id,subscriber_id:sub.id,action,body:normalized}))).digest('hex');
    return tx(()=>{
      const previous=get('SELECT * FROM reference_user_control_operations WHERE operator_id=? AND request_id=?',actor.id,requestId);
      if(previous){if(previous.action!==action||previous.subscriber_id!==sub.id||previous.payload_hmac!==fingerprint)error(409,'This request UUID was already used for a different action');return JSON.parse(previous.result_json);}
      const result=work(requestId);
      run('INSERT INTO reference_user_control_operations VALUES(?,?,?,?,?,?,?)',actor.id,requestId,sub.id,action,fingerprint,JSON.stringify(result),iso());
      return result;
    });
  }
  function action(actor,subscriberId,name,body) {
    if(!ACTIONS.includes(name))error(404,'User action not found');
    const sub=subscriber(actor,subscriberId,!mayControl(actor,name));
    const paid=name==='reset-fup' && body?.confirm_charge===true;
    const fields={
      'bind-mac':['request_id','mac_address'], 'reset-mac':['request_id'],
      rename:['request_id','username'], 'reset-fup':paid?['request_id','reason','confirm_charge','confirm_amount_cents','reseller_id','plan_id','currency','day','quote_token']:['request_id','reason','confirm_complimentary'],
      'reset-monthly-quota':['request_id','reason','confirm_complimentary'],
      'add-days':['request_id','days','reason','confirm_complimentary']
    };
    allowed(body,fields[name]);
    const mac=name==='bind-mac'?normalizeMac(body.mac_address):null;
    let reason=null,days=null;
    if(['reset-fup','reset-monthly-quota','add-days'].includes(name))reason=grantReason(body,paid);
    if(name==='add-days')days=integer(body.days,'Complimentary days',1,366);
    return operation(actor,sub,name,body,requestId=>{
      const current=subscriber(actor,sub.id,!mayControl(actor,name));
      if(name==='bind-mac'||name==='reset-mac'){
        const previous=getMacBinding(current.id),binding=name==='bind-mac'?mac:null;
        run('INSERT INTO reference_mac_bindings VALUES(?,?,?,?,?) ON CONFLICT(subscriber_id) DO UPDATE SET mac_address=excluded.mac_address,revision=reference_mac_bindings.revision+1,updated_by=excluded.updated_by,updated_at=excluded.updated_at',current.id,binding,1,actor.id,iso());
        // Clear inventory in the same transaction so a stale editor cannot restore it.
        if(name==='reset-mac'){
          run(`UPDATE reference_subscriber_profiles
            SET settings_json=json_set(settings_json,'$.mac_address',''),revision=revision+1,updated_at=?
            WHERE subscriber_id=? AND COALESCE(json_extract(settings_json,'$.mac_address'),'')<>''`,iso(),current.id);
        }
        const queued=previous!==binding?queueReconnect(current.id):0;
        audit(actor,name==='bind-mac'?'Device MAC bound':'Device MAC and binding cleared',current.username,current.reseller_id);
        return {subscriber_id:current.id,mac_address:binding,mac_binding_active:binding!==null,queued_sessions:queued,policy_delivery_confirmed:false};
      }
      if(name==='rename'){
        const profile=get('SELECT archived_at,settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',current.id);
        if(profile?.archived_at||profile&&JSON.parse(profile.settings_json).line_cancelled)
          error(409,'Restore the archived or cancelled line before renaming');
        const rename=createRenameGuard(ctx,get,error)(actor,current,body.username);
        if(rename){
          writeSingleRename(ctx,run,error,actor,current,rename);
          const at=iso();
          run(`INSERT INTO reference_subscriber_profiles(subscriber_id,settings_json,revision,created_at,updated_at)
            VALUES(?,'{}',1,?,?) ON CONFLICT(subscriber_id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at`,current.id,at,at);
          service.reconcile([current.id]);
        }
        return {subscriber_id:current.id,previous_username:current.username,username:rename?.username??current.username,history_preserved:true};
      }
      const p=policyPeriods(current);
      if(name==='reset-fup'){
        const measured=amount(get('SELECT chargeable_bytes n FROM daily_usage WHERE subscriber_id=? AND day=?',current.id,p.day)?.n??0),refill=amount(get('SELECT COALESCE(SUM(quota_bytes),0) n FROM policy_refill_credits WHERE subscriber_id=? AND day=? AND plan_id=?',current.id,p.day,current.plan_id).n),prior=extraDailyCredit(current.id,p.day,current.plan_id),credit=Math.max(0,measured-refill-prior);
        const charge=dailyResetCharge(actor,current,p.day,credit,prior,refill);
        const resetId=randomId();
        run('INSERT INTO reference_manual_daily_credits VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',resetId,current.id,current.plan_id,p.day,credit,measured,refill,prior,reason,actor.id,requestId,iso());
        const receipt=debitDailyReset(actor,current,charge,requestId,body,resetId);
        service.reconcile([current.id]);
        const cost=charge?` ${receipt.charged_amount_cents} USD cents, entry ${receipt.wallet_entry_id}.`:'';
        audit(actor,charge?'Paid daily FUP reset':'Complimentary daily FUP reset',`${current.username}, ${credit} bytes.${cost} ${reason}`,current.reseller_id);
        return {subscriber_id:current.id,plan_id:current.plan_id,day:p.day,credit_bytes:credit,measured_bytes:measured,manual_credit_bytes:prior+credit,effective_bytes:0,monthly_quota_unchanged:true,complimentary:!charge,...receipt,policy_delivery_confirmed:false};
      }
      if(name==='reset-monthly-quota'){
        const measured=amount(get('SELECT chargeable_bytes n FROM policy_monthly_usage WHERE subscriber_id=? AND month=?',current.id,p.month)?.n??0),prior=monthlyBaseline(current.id,p.month,current.plan_id);
        run('INSERT INTO reference_manual_monthly_baselines VALUES(?,?,?,?,?,?,?,?,?,?)',randomId(),current.id,current.plan_id,p.month,measured,prior,reason,actor.id,requestId,iso());
        service.reconcile([current.id]);audit(actor,'Complimentary monthly quota reset',`${current.username}; baseline ${measured} bytes; ${reason}`,current.reseller_id);
        return {subscriber_id:current.id,plan_id:current.plan_id,month:p.month,measured_bytes:measured,baseline_bytes:Math.max(prior,measured),effective_bytes:0,daily_quota_unchanged:true,complimentary:true,policy_delivery_confirmed:false};
      }
      const prior=Date.parse(current.valid_until),base=Math.max(now(),Number.isFinite(prior)?prior:0),expiry=base+days*86400000;
      if(!Number.isFinite(expiry)||expiry>8640000000000000)error(400,'The requested expiry exceeds its supported range');
      const validUntil=iso(expiry);run('UPDATE subscribers SET valid_until=? WHERE id=?',validUntil,current.id);
      service.reconcile([current.id]);audit(actor,'Complimentary service days granted',`${current.username}; ${days} days; ${reason}; expiry ${validUntil}`,current.reseller_id);
      return {subscriber_id:current.id,previous_valid_until:current.valid_until,valid_until:validUntil,days,complimentary:true,invoices_and_payments_unchanged:true};
    });
  }
  function handle({actor,method,path,body={}}) {
    const match=typeof path==='string'&&path.length<=512&&path.match(/^\/users\/([^/]+)\/actions\/(bind-mac|reset-mac|rename|reset-fup|reset-monthly-quota|add-days)$/);
    if(!match)return undefined;
    if(method!=='POST')error(405,'Use POST for this user action');
    let subscriberId;
    try {subscriberId=decodeURIComponent(match[1]);}catch{error(400,'Invalid user ID encoding');}
    return {data:action(actor,subscriberId,match[2],body)};
  }
  return {normalizeMac,getMacBinding,authorizeMac,extraDailyCredit,monthlyChargeable,getUserControlState,action,handle};
}
