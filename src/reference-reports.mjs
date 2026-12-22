import {resellerUsernames} from './subscriber-directory.mjs';
import {sqlChoice} from './sql-policy.mjs';
import {localAdmission} from './accounting-recovery.mjs';
import { TRANSFER_BALANCES_SQL } from './transfer-settlements.mjs';
const DAY = 86400000, LIMIT = 10000;
const failDefault = (status, message) => { throw Object.assign(new Error(message), { status }); };
const DEFINITIONS = [
  ['transfer','Transfer',['reference_money_transfers'],[]], ['withdraw','Withdraw',['reference_money_transfers'],[]],
  ['account-summary','Account Summary',['invoices'],['service_id']], ['new','New',['invoices'],['service_id']],
  ['renew','Renew',['invoices'],['service_id']], ['refills','Refills',['invoices'],['service_id']],
  ['reset-fup','Reset FUP',['reference_manual_daily_credits'],['service_id']],
  ['refund','Refund',['reference_refunds','invoices','payments'],['service_id']],
  ['rent-ip','Rent IP',['invoices'],['service_id']],
  ['add-days','Add Days',['reference_user_control_operations'],['service_id']],
  ['overdue-days','Overdue Days',[],[], 'Overdue-day grants and their renewal accounting are not modeled; complimentary Add Days is a separate recorded action.'],
  ['addons','Addons',['reference_resources'],['service_id']], ['change-service','Change Service',['reference_user_events'],['service_id']],
  ['itv','ITV',['reference_resources'],['service_id']],
  ['comisson','Commissions',['reseller_commissions'],['service_id']],
  ['fup-logs','FUP Logs',['reference_user_events'],['service_id','counter_id']],
  ['average-consumption','Average Consumption',['daily_usage'],['service_id','counter_id','min_gb','max_gb']],
  ['consumption-range','Consumption Range',['daily_usage'],['service_id','counter_id','min_gb','max_gb']],
  ['reset-fup-count','# of Reset FUP',['reference_manual_daily_credits'],['service_id']],
  ['reseller-per-services','Reseller Per Services',[],['service_id']],
  ['communication-logs','Communication Logs',['reference_notification_deliveries'],[]],
  ['transaction-payments','Transaction Payments',['payments','invoices'],['service_id']]
].map(([value,label,tables,filters,reason])=>({value,label,tables,filters,reason}));
export const REFERENCE_REPORT_TYPES = Object.freeze(DEFINITIONS.map(({value,label})=>Object.freeze({value,label})));

// One row per receipt, even when an imported ledger has multiple entries for
// an invoice. Refund credits, top-ups and withdrawals are separate movements.
// These fragments expect the aliases pay (payment), i (invoice), s (subscriber).
export const paymentSource = {
  join: `LEFT JOIN reference_wallet_entries debit ON debit.invoice_id=pay.invoice_id AND debit.type='invoice_payment'
         LEFT JOIN reference_wallet_accounts payer ON payer.id=debit.account_id`,
  method: `CASE
    WHEN pay.amount_cents<>i.amount_cents OR pay.amount_cents<0 THEN 'unverified'
    WHEN COUNT(debit.id)=0 AND pay.amount_cents=0 THEN 'no_charge'
    WHEN COUNT(debit.id)=0 THEN
      CASE WHEN length(pay.reference)=71 AND substr(pay.reference,1,7)='wallet:' AND substr(pay.reference,8) NOT GLOB '*[^0-9a-f]*'
           THEN 'unverified' ELSE 'manual' END
    WHEN COUNT(debit.id)=1 AND debit.amount_cents=-pay.amount_cents AND pay.amount_cents>0
         AND debit.operator_id=pay.operator_id AND payer.currency=i.currency
         AND ((payer.owner_kind='reseller' AND payer.owner_id=s.reseller_id)
           OR (payer.owner_kind='subscriber' AND payer.owner_id=s.id)
           OR payer.owner_kind='customer') THEN payer.owner_kind||'_wallet'
    ELSE 'unverified' END`
};

export function createReferenceReports(ctx) {
  const {db,check,fail=failDefault}=ctx;
  const get=ctx.get||((sql,...args)=>db.prepare(sql).get(...args));
  const all=ctx.all||((sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})));
  const now=ctx.now||(()=>Date.now());
  function exists(name){return !!get("SELECT name FROM sqlite_master WHERE type='table' AND name=?",name);}
  function descriptor(def){const missing=def.tables.filter(name=>!exists(name));return{value:def.value,label:def.label,available:!def.reason&&!missing.length,...(def.reason||missing.length?{reason:def.reason||`${def.label} data is unavailable in this installation.`}:{}),filters:['reseller_id',...def.filters],time_basis:def.value==='reseller-per-services'?'current_snapshot':['average-consumption','consumption-range'].includes(def.value)?'stored_policy_day_labels':'utc_event_time'};}
  const types=()=>DEFINITIONS.map(descriptor);
  function object(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).some(key=>!allowed.includes(key)))fail(400,'Unsupported report query field');}
  function identifier(value,label){if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value))fail(400,`Choose a valid ${label}`);return value;}
  function actorNow(actor){
    check?.(actor);const stored=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);
    if(!stored||stored.status!=='active'||!['admin','reseller'].includes(stored.role))fail(401,'Sign in to continue');
    if(stored.role==='reseller'&&(!stored.reseller_id||get('SELECT status FROM resellers WHERE id=?',stored.reseller_id)?.status!=='active'))fail(401,'This reseller account is disabled');
    const authorize=ctx.authorizeRequest||ctx.service?.authorizeApi;
    if(typeof authorize==='function')return authorize({...actor,...stored},'GET','/api/reference/report');
    if(actor.read_only||exists('reference_operator_access')&&get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',stored.id))fail(403,'Restricted report access requires the central generate_reports authorizer');
    return{...actor,...stored};
  }
  function dateValue(value,end){
    if(typeof value!=='string'||value.length>30)fail(400,'Use valid UTC report dates or timestamps');
    if(/^\d{4}-\d{2}-\d{2}$/.test(value)){const parsed=Date.parse(value+'T00:00:00.000Z');if(!Number.isFinite(parsed)||new Date(parsed).toISOString().slice(0,10)!==value)fail(400,'Use valid YYYY-MM-DD report dates');return parsed+(end?DAY:0);}
    if(!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(value))fail(400,'Report timestamps must be ISO UTC with a Z suffix');
    const parsed=Date.parse(value);if(!Number.isFinite(parsed)||new Date(parsed).toISOString().slice(0,10)!==value.slice(0,10))fail(400,'Use a valid UTC report timestamp');return parsed;
  }
  function range(query){const at=now();if(!Number.isSafeInteger(at)||at<0||at>8640000000000000)fail(500,'The report clock is invalid');const until=dateValue(query.to??new Date(at).toISOString().slice(0,10),true),from=query.from===undefined?until-30*DAY:dateValue(query.from,false);if(from>=until||until-from>366*DAY)fail(400,'Report period must be positive and cover at most 366 days');return{from:new Date(from).toISOString(),to:new Date(until).toISOString(),from_day:new Date(from).toISOString().slice(0,10),to_day:new Date(until-1).toISOString().slice(0,10),timezone:'UTC',end_exclusive:true};}
  function gb(value,label){if(typeof value==='string'){if(!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,9})?$/.test(value))fail(400,`${label} must be a nonnegative decimal GB amount`);value=Number(value);}if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>1000000||!Number.isSafeInteger(value*1e9))fail(400,`${label} is outside the supported exact byte range`);return value*1e9;}
  function queryFor(actor,query,def){
    object(query,['type','from','to','reseller_id','service_id','counter_id','min_gb','max_gb']);const q={...query};
    for(const key of['reseller_id','service_id','counter_id'])if(q[key]!==undefined)identifier(q[key],key.replace('_id',''));
    if(q.reseller_id){if(actor.role!=='admin'&&q.reseller_id!==actor.reseller_id)fail(404,'Reseller not found');if(!get('SELECT id FROM resellers WHERE id=?',q.reseller_id))fail(404,'Reseller not found');}
    if(q.service_id&&!get('SELECT id FROM plans WHERE id=?',q.service_id))fail(404,'Service not found');
    if(q.counter_id&&(!exists('service_counters')||!get('SELECT id FROM service_counters WHERE id=?',q.counter_id)))fail(404,'Counter not found');
    for(const key of['service_id','counter_id','min_gb','max_gb'])if(q[key]!==undefined&&!def.filters.includes(key))fail(400,`${def.label} does not support the ${key} filter`);
    if(q.min_gb!==undefined)q.min_bytes=gb(q.min_gb,'Minimum consumption');if(q.max_gb!==undefined)q.max_bytes=gb(q.max_gb,'Maximum consumption');if(q.min_bytes!==undefined&&q.max_bytes!==undefined&&q.min_bytes>q.max_bytes)fail(400,'Minimum consumption cannot exceed maximum consumption');
    return q;
  }
  function scope(actor,q,reseller='s.reseller_id',service='s.plan_id'){
    sqlChoice(reseller,['s.reseller_id','x.parent_id','x.reseller_id']);
    sqlChoice(service,['s.plan_id','x.plan_id','i.plan_id','']);
    if(!service&&q.service_id)fail(400,'This report has no service filter');
    const clauses=[],args=[];if(actor.role!=='admin'){clauses.push(`${reseller}=?`);args.push(actor.reseller_id);}if(q.reseller_id){clauses.push(`${reseller}=?`);args.push(q.reseller_id);}if(q.service_id){clauses.push(`${service}=?`);args.push(q.service_id);}return{sql:clauses.length?' AND '+clauses.join(' AND '):'',args};
  }
  function rows(sql,args){const result=all(sql,...args);if(result.length>LIMIT)fail(413,'Report exceeds 10,000 rows; narrow its period or filters');for(const row of result)for(const[key,value]of Object.entries(row))if(/(?:_bytes|_cents|_count|_users)$/.test(key)&&value!==null&&typeof value==='number'&&!Number.isSafeInteger(value))fail(413,'Report totals exceed the exact supported range; narrow its period or filters');return result;}
  const userJoin=' JOIN subscribers s ON s.id=x.subscriber_id LEFT JOIN resellers r ON r.id=s.reseller_id LEFT JOIN plans p ON p.id=s.plan_id ';
  function generate(actor,q,def,period){
    const selected=descriptor(def),catalogue=types();
    const result=(items,columns,basis,extra={})=>({data:{items,total:items.length,type:def.value,label:def.label,available:true,types:catalogue,columns,basis,range:period,range_applied:true,limit:LIMIT,local_only:true,...extra}});
    if(!selected.available)return{data:{items:[],total:0,type:def.value,label:def.label,available:false,reason:selected.reason,types:catalogue,columns:[],basis:'This report dataset is unavailable; an empty list is not a claim of no activity.',range:period,range_applied:false,limit:LIMIT,local_only:true}};
    if(def.value==='comisson'){
      const f=scope(actor,q,'x.parent_id','x.plan_id');
      return result(rows(`SELECT x.id,x.created_at,x.kind,p.name service,x.parent_id caption_owner,r.name reseller,c.name selling_reseller,
        x.gross_cents,x.base_cents,x.commission_cents,x.currency,x.wallet_entry_id
        FROM reseller_commissions x JOIN resellers r ON r.id=x.parent_id JOIN resellers c ON c.id=x.reseller_id JOIN plans p ON p.id=x.plan_id
        WHERE x.created_at>=? AND x.created_at<? AND x.commission_cents<>0${f.sql} ORDER BY x.created_at DESC,x.seq DESC LIMIT 10001`,
        [period.from,period.to,...f.args]),['created_at','kind','reseller','selling_reseller','service','gross_cents','base_cents','commission_cents','currency','wallet_entry_id'],
        'Signed commission paid to the parent reseller. Negative amounts reverse commission on a downgrade or refund. Dates use UTC.');
    }
    if(['transfer','withdraw'].includes(def.value)){
      const clauses=['x.kind=?','x.requested_at>=?','x.requested_at<?'],args=[def.value==='transfer'?'transfer':'withdrawal',period.from,period.to];
      if(actor.role!=='admin'){clauses.push('(x.from_reseller_id=? OR x.to_reseller_id=?)');args.push(actor.reseller_id,actor.reseller_id);}if(q.reseller_id){clauses.push('(x.from_reseller_id=? OR x.to_reseller_id=?)');args.push(q.reseller_id,q.reseller_id);}
      const detailed=exists('reference_transfer_funding')&&exists('reference_transfer_settlements');
      const source=detailed?`(${TRANSFER_BALANCES_SQL})`:'reference_money_transfers';
      const amounts=detailed?'x.paid_cents,x.remaining_cents,x.funding_mode,':'';
      return result(rows(`SELECT x.id,x.requested_at,x.from_reseller_id,fr.name from_reseller,x.to_reseller_id,tr.name to_reseller,
        x.amount_cents,${amounts}x.currency,x.method,x.payment_status,x.status,x.posted_at
        FROM ${source} x LEFT JOIN resellers fr ON fr.id=x.from_reseller_id LEFT JOIN resellers tr ON tr.id=x.to_reseller_id
        WHERE ${clauses.join(' AND ')} ORDER BY x.requested_at DESC,x.id LIMIT 10001`,args),
        ['requested_at','from_reseller','to_reseller','amount_cents',...(detailed?['paid_cents','remaining_cents']:[]),'currency','method','payment_status','status','posted_at'],
        'Requests by UTC request time with current payment, approval and posting status. Wallet funding and payment collection can happen at different times.',
        {external_execution:false});
    }
    if(def.value==='account-summary'){
      const filter=scope(actor,q,'s.reseller_id','x.plan_id');
      return result(rows(`SELECT s.reseller_id,r.name reseller,x.currency,COUNT(*) invoice_count,SUM(CAST(x.amount_cents AS REAL)) issued_cents,SUM(CASE WHEN x.status='paid' THEN 1 ELSE 0 END) currently_paid_count,SUM(CASE WHEN x.status='paid' THEN CAST(x.amount_cents AS REAL) ELSE 0 END) currently_paid_cents,SUM(CASE WHEN x.status='pending' THEN CAST(x.amount_cents AS REAL) ELSE 0 END) currently_unpaid_cents FROM invoices x ${userJoin} WHERE x.created_at>=? AND x.created_at<?${filter.sql} GROUP BY s.reseller_id,x.currency ORDER BY r.name,x.currency LIMIT 10001`,[period.from,period.to,...filter.args]),['reseller','currency','invoice_count','issued_cents','currently_paid_count','currently_paid_cents','currently_unpaid_cents'],'Native invoices issued in the UTC window, grouped by reseller and currency. Paid/unpaid status is current, not a reconstructed period-end balance or net settlement. Refunds and wallet movements are separate reports.',{summary_basis:'invoice_issue_cohort_current_status',currencies_combined:false,refunds_netted:false,wallet_movements_included:false});
    }
    if(['new','renew','refills','rent-ip'].includes(def.value)){
      const kind=['new','renew'].includes(def.value)?'service':def.value==='refills'?'refill':'static_ip',filter=scope(actor,q,'s.reseller_id','x.plan_id');
      const prior=def.value==='new'?" AND NOT EXISTS(SELECT 1 FROM invoices prior WHERE prior.subscriber_id=x.subscriber_id AND prior.kind='service' AND prior.seq<x.seq)":def.value==='renew'?" AND EXISTS(SELECT 1 FROM invoices prior WHERE prior.subscriber_id=x.subscriber_id AND prior.kind='service' AND prior.seq<x.seq)":'';
      return result(rows(`SELECT x.id,x.seq,x.created_at,x.paid_at,x.subscriber_id,s.username,s.name,s.reseller_id,r.name reseller,x.plan_id,x.plan_name service,x.amount_cents,x.currency,x.status,x.kind FROM invoices x ${userJoin} WHERE x.kind=? AND x.created_at>=? AND x.created_at<?${prior}${filter.sql} ORDER BY x.created_at DESC,x.seq DESC LIMIT 10001`,[kind,period.from,period.to,...filter.args]),['created_at','username','reseller','service','amount_cents','currency','status','paid_at'],`${def.value==='new'?'First retained service invoice per subscriber':def.value==='renew'?'Subsequent retained service invoices':def.value==='refills'?'Native refill invoices':'Native static-IP rental invoices'} by UTC issue time, including pending/paid/cancelled states. Invoices are facts, not proof of provider execution.`);
    }
    if(['reset-fup','reset-fup-count'].includes(def.value)){
      const filter=scope(actor,q,'s.reseller_id','x.plan_id');
      if(def.value==='reset-fup-count')return result(rows(`SELECT x.subscriber_id,s.username,s.reseller_id,r.name reseller,x.plan_id,pp.name service,COUNT(*) reset_count,SUM(CAST(x.credit_bytes AS REAL)) credit_bytes FROM reference_manual_daily_credits x ${userJoin} LEFT JOIN plans pp ON pp.id=x.plan_id WHERE x.created_at>=? AND x.created_at<?${filter.sql} GROUP BY x.subscriber_id,x.plan_id ORDER BY reset_count DESC,s.username LIMIT 10001`,[period.from,period.to,...filter.args]),['username','reseller','service','reset_count','credit_bytes'],'Count of recorded native complimentary daily FUP reset receipts in the UTC window, including zero-credit resets; no historical or paid reset fees are invented.');
      return result(rows(`SELECT x.id,x.created_at,x.subscriber_id,s.username,s.reseller_id,r.name reseller,x.plan_id,pp.name service,x.day policy_day,x.credit_bytes,x.measured_bytes,x.refill_bytes,x.prior_manual_bytes,x.reason,x.operator_id FROM reference_manual_daily_credits x ${userJoin} LEFT JOIN plans pp ON pp.id=x.plan_id WHERE x.created_at>=? AND x.created_at<?${filter.sql} ORDER BY x.created_at DESC,x.id LIMIT 10001`,[period.from,period.to,...filter.args]),['created_at','username','reseller','service','policy_day','credit_bytes','measured_bytes','reason'],'Recorded complimentary daily reset credits by UTC action time; the original policy-day label and measured usage are retained, with no implied reset fee.',{complimentary:true});
    }
    if(def.value==='refund'){
      const filter=scope(actor,q,'s.reseller_id','i.plan_id');
      const timed=!!get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='refund_expiry_changes'");
      return result(rows(`SELECT x.id,x.created_at,x.subscriber_id,s.username,s.reseller_id,r.name reseller,x.invoice_id,x.payment_id,i.plan_id,i.plan_name service,x.amount_cents,x.currency,x.method,x.reference,x.reason,x.status,${timed?'CASE WHEN ec.receipt_id IS NULL THEN 1 ELSE 0 END keep_service,ec.days_removed,ec.before_expiry,ec.after_expiry':'x.keep_service'} FROM reference_refunds x ${timed?'LEFT JOIN refund_expiry_changes ec ON ec.receipt_id=x.id':''} ${userJoin} JOIN invoices i ON i.id=x.invoice_id WHERE x.created_at>=? AND x.created_at<?${filter.sql} ORDER BY x.created_at DESC,x.id LIMIT 10001`,[period.from,period.to,...filter.args]),['created_at','username','reseller','service','invoice_id','amount_cents','currency','method','reference','reason','keep_service',...(timed?['days_removed','before_expiry','after_expiry']:[])],'Recorded native refund receipts by UTC receipt time. Original invoice/payment history remains; the refund record declares its service-retention behavior.',{refunds_are_separate_receipts:true});
    }
    if(def.value==='add-days'){
      const filter=scope(actor,q);
      return result(rows(`SELECT x.created_at,x.subscriber_id,s.username,s.reseller_id,r.name reseller,s.plan_id current_service_id,p.name current_service,x.operator_id,CASE WHEN json_type(x.result_json,'$.days')='integer' THEN json_extract(x.result_json,'$.days') END days,CASE WHEN json_type(x.result_json,'$.previous_valid_until')='text' THEN substr(json_extract(x.result_json,'$.previous_valid_until'),1,30) END previous_valid_until,CASE WHEN json_type(x.result_json,'$.valid_until')='text' THEN substr(json_extract(x.result_json,'$.valid_until'),1,30) END valid_until FROM reference_user_control_operations x ${userJoin} WHERE x.action='add-days' AND x.created_at>=? AND x.created_at<?${filter.sql} ORDER BY x.created_at DESC,x.request_id LIMIT 10001`,[period.from,period.to,...filter.args]),['created_at','username','reseller','current_service','days','previous_valid_until','valid_until'],'Stored native complimentary Add Days receipts by UTC action time; only whitelisted result fields are projected. The displayed service is the current assignment, not an invented historical plan.',{complimentary:true});
    }
    if(['addons','itv'].includes(def.value)){
      const kind=def.value==='addons'?'addon_assignment':'iptv_user',itemKey=def.value==='addons'?'addon_id':'package_id',catalogueKind=def.value==='addons'?'addon':'iptv_package',filter=scope(actor,q);
      return result(rows(`SELECT x.id,x.created_at,x.updated_at,x.deleted_at,s.id subscriber_id,s.username,s.reseller_id,r.name reseller,s.plan_id current_service_id,p.name current_service,substr(json_extract(x.payload_json,?),1,128) item_id,substr(json_extract(c.payload_json,'$.name'),1,160) item_name,substr(json_extract(x.payload_json,'$.expires_at'),1,30) expires_at,substr(json_extract(x.payload_json,'$.status'),1,20) status FROM reference_resources x JOIN subscribers s ON s.id=json_extract(x.payload_json,'$.subscriber_id') LEFT JOIN resellers r ON r.id=s.reseller_id LEFT JOIN plans p ON p.id=s.plan_id LEFT JOIN reference_resources c ON c.id=json_extract(x.payload_json,?) AND c.kind=? WHERE x.kind=? AND x.created_at>=? AND x.created_at<?${filter.sql} ORDER BY x.created_at DESC,x.id LIMIT 10001`,['$.'+itemKey,'$.'+itemKey,catalogueKind,kind,period.from,period.to,...filter.args]),['created_at','username','reseller','current_service','item_name','expires_at','status','deleted_at'],'Local assignment records created in the UTC window, including archived assignments. Current saved state is shown; provider activation and addon RADIUS application are not inferred.',{provider_execution:false,radius_application:kind==='addon_assignment'?'not_integrated':'not_applicable'});
    }
    if(['change-service','fup-logs'].includes(def.value)){
      const filter=scope(actor,q),args=[period.from,period.to,...filter.args];let condition=def.value==='change-service'?"x.type='updated' AND EXISTS(SELECT 1 FROM json_each(x.details_json,'$.changed_fields') f WHERE f.value='plan_id')":"x.type IN ('fup','counter_fup')";
      if(q.counter_id){condition+=" AND json_extract(x.details_json,'$.counter_id')=?";args.push(q.counter_id);}
      return result(rows(`SELECT x.id,x.created_at,x.subscriber_id,s.username,s.reseller_id,r.name reseller,s.plan_id current_service_id,p.name current_service,x.type,x.summary,CASE WHEN json_type(x.details_json,'$.level')='integer' THEN json_extract(x.details_json,'$.level') END level,substr(json_extract(x.details_json,'$.policy_kind'),1,20) policy_kind,substr(json_extract(x.details_json,'$.counter_id'),1,128) counter_id FROM reference_user_events x ${userJoin} WHERE x.created_at>=? AND x.created_at<?${filter.sql} AND ${condition} ORDER BY x.created_at DESC,x.id LIMIT 10001`,args),['created_at','username','reseller','current_service','type','summary','level','policy_kind','counter_id'],def.value==='change-service'?'Recorded reference-editor events that included a plan change. Prior/new plan values and changes outside this event stream are not reconstructed; displayed service is current.':'Recorded acknowledged native FUP/counter-policy events by UTC event time; no guessed threshold crossing or pre-recording history is added.',{historical_backfill:false});
    }
    if(['average-consumption','consumption-range'].includes(def.value)){
      if((Date.parse(period.to_day)-Date.parse(period.from_day))/DAY+1>366)fail(400,'A consumption report may select at most 366 stored policy-day labels');
      if(q.counter_id&&!exists('service_counter_usage'))return{data:{items:[],total:0,available:false,reason:'Counter usage measurements are unavailable.',type:def.value,types:catalogue,columns:[],basis:'No counter measurements were fabricated.',range:period}};
      const filter=scope(actor,q),counter=q.counter_id?' AND x.counter_id=?':'',args=[period.from_day,period.to_day,...filter.args,...(q.counter_id?[q.counter_id]:[])],quantity=def.value==='average-consumption'?'AVG(CAST(x.chargeable_bytes AS REAL))':'SUM(CAST(x.chargeable_bytes AS REAL))',having=[];
      if(q.min_bytes!==undefined){having.push(`${quantity}>=?`);args.push(q.min_bytes);}if(q.max_bytes!==undefined){having.push(`${quantity}<=?`);args.push(q.max_bytes);}
      return result(rows(`SELECT x.subscriber_id,s.username,s.reseller_id,r.name reseller,s.plan_id current_service_id,p.name current_service,COUNT(*) recorded_days,MIN(x.day) first_policy_day,MAX(x.day) last_policy_day,SUM(CAST(x.chargeable_bytes AS REAL)) chargeable_bytes,SUM(CAST(x.bypass_bytes AS REAL)) bypass_bytes,AVG(CAST(x.chargeable_bytes AS REAL))/1000000000.0 average_gb FROM ${q.counter_id?'service_counter_usage':'daily_usage'} x ${userJoin} WHERE x.day>=? AND x.day<=?${filter.sql}${counter} GROUP BY x.subscriber_id${having.length?' HAVING '+having.join(' AND '):''} ORDER BY chargeable_bytes DESC,s.username LIMIT 10001`,args),['username','reseller','current_service','recorded_days','first_policy_day','last_policy_day','chargeable_bytes','bypass_bytes','average_gb'],'Accepted-flow aggregates over stored policy-day labels selected by the date range. Average excludes unrecorded days; current service assignment is shown. Partial-day and pre-recording measurements are unavailable.',{range_basis:'stored_policy_day_labels',filter_quantity:def.value==='average-consumption'?'average_chargeable_gb_per_recorded_day':'total_chargeable_gb',counter_id:q.counter_id??null,historical_backfill:false});
    }
    if(def.value==='reseller-per-services'){
      const filter=scope(actor,q),snapshot=now(),at=new Date(snapshot).toISOString(),fresh=new Date(snapshot-180000).toISOString();
      return result(rows(`SELECT s.reseller_id,r.name reseller,s.plan_id service_id,p.name service,COUNT(*) total_users,
        SUM(CASE WHEN s.status='active' AND s.valid_until>? AND (s.reseller_id IS NULL OR r.status='active') THEN 1 ELSE 0 END) active_users,
        SUM(CASE WHEN EXISTS(SELECT 1 FROM sessions online WHERE online.subscriber_id=s.id AND online.ended_at IS NULL
          AND ${ctx.activeNasSession?.('online')??'1=1'} AND online.last_seen>? AND online.last_seen<=?
          AND ${localAdmission('online')}) THEN 1 ELSE 0 END) online_users
        FROM subscribers s LEFT JOIN resellers r ON r.id=s.reseller_id LEFT JOIN plans p ON p.id=s.plan_id
        WHERE 1=1${filter.sql} GROUP BY s.reseller_id,s.plan_id ORDER BY r.name,p.name LIMIT 10001`,[at,fresh,at,...filter.args]),
        ['reseller','service','total_users','active_users','online_users'],'Current reseller and service distribution. Online requires a local login acceptance and accounting in the last 180 seconds. The requested date window does not reconstruct a historical distribution.',{range_applied:false,snapshot_at:at});
    }
    if(def.value==='communication-logs'){
      const filter=scope(actor,q,'x.reseller_id','');
      return result(rows(`SELECT x.id,x.created_at delivered_at,x.notification_id,x.notification_revision,x.reseller_id,r.name reseller,substr(json_extract(x.payload_json,'$.name'),1,240) name FROM reference_notification_deliveries x LEFT JOIN resellers r ON r.id=x.reseller_id WHERE x.created_at>=? AND x.created_at<?${filter.sql} ORDER BY x.created_at DESC,x.id LIMIT 10001`,[period.from,period.to,...filter.args]),['delivered_at','reseller','name','notification_id','notification_revision'],'Recorded local in-app notification deliveries by UTC delivery time. This is not an email, SMS, phone, WhatsApp or provider communication log.',{channel:'in_app',external_execution:false});
    }
    if(def.value==='transaction-payments'){
      const filter=scope(actor,q,'s.reseller_id','i.plan_id');
      const source=exists('reference_wallet_entries')&&exists('reference_wallet_accounts')?paymentSource:{join:'',method:"'unverified'"};
      return result(rows(`SELECT pay.id,pay.created_at,pay.invoice_id,i.plan_id,i.plan_name service,i.kind,s.id subscriber_id,s.username,s.reseller_id,r.name reseller,pay.amount_cents,i.currency,pay.reference,pay.operator_id,${source.method} payment_method
        FROM payments pay JOIN invoices i ON i.id=pay.invoice_id JOIN subscribers s ON s.id=i.subscriber_id LEFT JOIN resellers r ON r.id=s.reseller_id ${source.join}
        WHERE pay.created_at>=? AND pay.created_at<?${filter.sql}
        GROUP BY pay.id ORDER BY pay.created_at DESC,pay.id LIMIT 10001`,[period.from,period.to,...filter.args]),
        ['created_at','username','reseller','service','kind','invoice_id','payment_method','amount_cents','currency','reference'],
        'Gross invoice payments by UTC receipt time. Wallet payments require a matching debit. Refunds appear separately in the Refund report.');
    }
    fail(500,'Native report type is not implemented');
  }
  function handle({actor,method,path,query={},body={}}){
    if(!['/report','/report/types'].includes(path))return undefined;
    if(method!=='GET')fail(405,'Use GET for native generated reports');object(body,[]);const current=actorNow(actor);
    if(path==='/report/types'){object(query,[]);return{data:{types:types(),items:[],columns:[],available:true,basis:'Catalogue of native report datasets and explicit unavailable source types.',limit:LIMIT}};}
    object(query,['type','from','to','reseller_id','service_id','counter_id','min_gb','max_gb']);
    const raw=['commission','commissions','Comisson','Comission'].includes(query.type)?'comisson':query.type??'account-summary',def=DEFINITIONS.find(item=>item.value===raw||item.label===raw);if(!def)fail(400,'Choose a supported report type');const q=queryFor(current,query,def),period=range(q);
    const response=generate(current,q,def,period);
    const items=response.data.items;
    const logins=items.some(r=>r.reseller)&&exists('reference_operator_access')?resellerUsernames(db,current):new Map();
    for(const row of items){
      const login=logins.get(row.caption_owner??row.reseller_id);
      delete row.caption_owner;
      if(login&&row.reseller&&row.reseller!==login)row.reseller=login+' \u00b7 '+row.reseller;
    }
    return response;
  }
  return{handle,types};
}
