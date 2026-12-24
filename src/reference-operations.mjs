import { isIP } from 'node:net';
import { availableFupLevels } from './quota-display.mjs';
import { DEFAULT_DASHBOARD_NAME, validDashboardName, encodeDashboardLogo } from './dashboard-name.mjs';

// These tables contain local operational records, never credentials for a new
// login role or an assertion that an external provider executed an operation.
export const REFERENCE_OPERATIONS_SCHEMA = `
CREATE TABLE reference_resources(
 id TEXT PRIMARY KEY,kind TEXT NOT NULL,reseller_id TEXT REFERENCES resellers(id),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),revision INTEGER NOT NULL CHECK(revision>0),
 created_by TEXT NOT NULL REFERENCES operators(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT
);
CREATE INDEX reference_resources_kind ON reference_resources(kind,deleted_at,reseller_id);
CREATE UNIQUE INDEX reference_iptv_price ON reference_resources(json_extract(payload_json,'$.package_id'),json_extract(payload_json,'$.duration_id')) WHERE kind='iptv_price' AND deleted_at IS NULL;
CREATE UNIQUE INDEX reference_addon_assignment ON reference_resources(json_extract(payload_json,'$.subscriber_id'),json_extract(payload_json,'$.addon_id')) WHERE kind='addon_assignment' AND deleted_at IS NULL;
CREATE TABLE reference_settings(section TEXT PRIMARY KEY,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),secrets_json TEXT NOT NULL CHECK(json_valid(secrets_json)),revision INTEGER NOT NULL CHECK(revision>=0),updated_at TEXT NOT NULL);
CREATE TABLE reference_ticket_messages(id TEXT PRIMARY KEY,ticket_id TEXT NOT NULL REFERENCES reference_resources(id),operator_id TEXT NOT NULL REFERENCES operators(id),message TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX reference_ticket_messages_ticket ON reference_ticket_messages(ticket_id,created_at);
CREATE TABLE reference_notification_deliveries(id TEXT PRIMARY KEY,notification_id TEXT NOT NULL REFERENCES reference_resources(id),notification_revision INTEGER NOT NULL,reseller_id TEXT NOT NULL REFERENCES resellers(id),payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),created_at TEXT NOT NULL,UNIQUE(notification_id,notification_revision,reseller_id));
`;

const bool = { type:'boolean' };
const str = (max=160) => ({type:'string',max});
const num = (min=0,max=1000000) => ({type:'integer',min,max});
const choice = (...values) => ({type:'enum',values});
const secret = {type:'secret',max:2048};
const time = {type:'time'};
const ip = {type:'ip',nullable:true};
const url = {type:'https_url',nullable:true};
const billingCurrencyChoices = Intl.supportedValuesOf('currency').filter(code=>new Intl.NumberFormat('en',{style:'currency',currency:code}).resolvedOptions().maximumFractionDigits<=2);
const currency = choice(...billingCurrencyChoices);
const section = (title,fields,defaults={}) => ({title,fields,defaults});

export const REFERENCE_SETTINGS_SCHEMA = Object.freeze({
 'dashboard-name':section('Dashboard name & logo',{name:str(64),logo:{type:'dashboard_logo',nullable:true}},{name:DEFAULT_DASHBOARD_NAME}),
 'daily-quota-fup':section('Daily quota FUP calculation',{level:num(0,1000)},{level:0}),
 'billing-cycle':section('Billing cycle',{
   enabled:bool,day:num(1,28),expiry_time:time,prorate:bool,
   separate_customer_price:bool,retail_invoices:bool,allow_reseller_credit:bool,charge_daily_reset:bool
 },{enabled:false,day:5,expiry_time:'12:00',prorate:true,separate_customer_price:false,retail_invoices:false,allow_reseller_credit:false,charge_daily_reset:false}),
 'expiry':section('Expiry Settings',{dynamic_expiry:bool,expiry_time:time,reset_time:time,overdue_days_max:num(0,3650),stale_session_hours:num(0,8760),add_days_limit:num(0,3650),peak_from:{...time,nullable:true},peak_till:{...time,nullable:true},partial_cycle_min_days:num(1,28),partial_cycle_max_days:num(1,28)}, {dynamic_expiry:false,expiry_time:'12:00',reset_time:'00:00',overdue_days_max:0,stale_session_hours:4,add_days_limit:0,peak_from:null,peak_till:null,partial_cycle_min_days:5,partial_cycle_max_days:20}),
 'fees':section('Fees',{upgrade_fee_cents:num(),downgrade_fee_cents:num(),rename_fee_cents:num(),reset_itv_fee_cents:num()}),
 'currency':section('Currency',{system_currency:currency,end_user_currency:currency,alternative_card_currency:choice('None',...billingCurrencyChoices),card_rate:{type:'number',min:0.000001,max:1e12},usd_rounding:{type:'number',min:0.01,max:1e6},lbp_rounding:{type:'number',min:0.01,max:1e12}}, {system_currency:'USD',end_user_currency:'USD',alternative_card_currency:'None',usd_rounding:0.01,lbp_rounding:1000}),
 'payment-api':section('Payment & API',{api_version:str(60),merchant_id:secret,payment_url:url,payment_password:secret,company_name:str()}),
 'user-policies':section('User Policies',Object.fromEntries([
  ...['new_users_list_design','pay_parent_commissions','fund_transfers_on_approval','audit_transfers','allow_downgrade','allow_downgrade_no_refund','allow_overdue_service_change','overdue_resets_monthly_quota','add_days_expired','paid_freetime','renew_from_current_day','reset_daily_quota_on_renew','charge_previous_bitstream_months','include_current_bitstream','allow_pending_refills','allow_multiple_pending_refills','disallow_service_change_over_quota','disallow_monthly_to_nonmonthly','disallow_monthly_to_monthly','disallow_nonmonthly_to_monthly','disable_monthly_delete_refund','require_strong_reseller_password','change_password_first_login','disallow_user_login','portal_cancel_line_requests','automatic_static_ip','allow_different_service_refill_code','autorecharge_on_renew'].map(key=>[key,bool]),
  ['initial_reseller_credit_cents',num()],['restrict_renew_before_days',num(0,3650)],['cancel_refill_max_hours',num(0,8760)],['cancel_refill_max_gb',num(0,1e6)],['static_ip_grace_days',num(0,3650)]
 ]),{pay_parent_commissions:false,fund_transfers_on_approval:false,audit_transfers:true}),
 'punished-users':section('Punished Users',{upload_rate:str(40),download_rate:str(40),attribute_name:str(64),attribute_value:str(253)}),
 'online-users-log':section('Online Users Log',{enabled:bool,snapshot_time:time,retention_days:num(0,36500)},{enabled:false,snapshot_time:'21:00',retention_days:0}),
 'notifications':section('Push Notifications',{pending_transfer:bool,money_transfer:bool,money_withdrawal:bool,cancel_line_request:bool,whatsapp_calling_code:{type:'calling_code'}}),
 'ai-assistant':section('AI Assistant',{enabled:bool,anthropic_api_key:secret,model:choice('haiku-4.5','sonnet-4.6','opus-4.7'),daily_question_limit:num(0,100000),history_retention_days:num(0,36500)},{enabled:false,model:'haiku-4.5',daily_question_limit:0,history_retention_days:0}),
 'helpdesk':section('Helpdesk',{max_file_size_mb:num(1,100),max_files_per_message:num(0,20),max_open_tickets_per_reseller:num(1,10000)},{max_file_size_mb:2,max_files_per_message:3,max_open_tickets_per_reseller:10}),
 'integrations-branding':section('Integrations & Branding',{sama_itv_username:secret,sama_itv_password:secret,separate_iptv_wallet:bool,cable_vision:bool,tawk_chat:bool,logo_url:url}),
 'tr069':section('TR-069 / CPE Management',{enabled:bool},{enabled:false}),
 'login-security':section('Login Security',{enabled:bool,ip_failure_threshold:num(1,10000),sliding_window_minutes:num(1,1440),lockout_minutes:num(1,10080),username_delay_start:num(1,10000),delay_cap_seconds:num(0,120),retention_days:num(1,3650),ip_whitelist:{type:'ip_list'}},{enabled:false,ip_failure_threshold:10,sliding_window_minutes:15,lockout_minutes:15,username_delay_start:5,delay_cap_seconds:30,retention_days:30,ip_whitelist:[]})
});

const PERMISSION_KEYS = new Set(('use_personal_copy manage_permission_groups view_nas_credentials manage_readonly_accounts manage_cpe_devices manage_cpe_firmware manage_addons manage_notifications manage_tickets manage_helpdesk manage_counters manage_traffic_queues manage_bandwidth_rules manage_static_ips manage_static_prices manage_reseller_services manage_subreseller_services change_subreseller_passwords manage_bypasses manage_security_alerts manage_host_security manage_subscriber_plans manage_line_requests manage_transfer_settlements manage_billing_history manage_resellers manage_catalogue_import manage_ppp_setup manage_backup_import manage_subscriber_corrections manage_wallets manage_transfers login_as_reseller_accounts manage_system_information manage_lb_detection manage_nas manage_services manage_backups manage_updates view_radius_logs view_network_settings manage_system_services manage_domains manage_live_traffic view_pppoe_clients manage_preferences access_communication_module add_admin_money add_all_money add_counters add_days_all_users add_days_overdue_all_users add_days_overdue_users add_days_users add_money add_nases add_readonly add_reseller_collector add_reseller_support add_resellers add_service add_traffic_queues add_user_custom_expiry add_user_for_other_reseller add_users addon_all_users addon_user adjust_bandwidth admin_add_bulk agent_purchases edit_invoice_due_days allow_refund approve_transfer autorecharge_user billing_add_reseller bulk_action_user cancel_pending_refill_all_users cancel_pending_refill_users cancel_refill_all_users cancel_refill_users change_all_reseller_owner change_all_user_owner change_bulk_users change_language change_reseller_owner change_service_money change_service_money_all change_user_expiry change_user_owner delete_all_expired_users delete_all_users delete_counters delete_expired_users delete_generatecards delete_nases delete_readonly delete_service delete_traffic_queues delete_users disable_generatecards disallow_delete_invoice disallow_delete_ticket disconnect_all_users disconnect_users downloadlist_all_users downloadlist_users edit_addons edit_all_resellers edit_all_user_documents edit_all_users edit_counters edit_items edit_nases edit_readonly edit_resellers edit_service edit_static_ip edit_traffic_queues edit_user_documents edit_user_service edit_users firmware_all_cpe firmware_cpe generate_reports generatecard_all_user generatecard_user hide_generate_code inactivate_all_users inactivate_users issue_tickets line_cancel_requests line_cancel_requests_all list_all_cpe list_counters list_cpe list_generatecards list_nases list_readonly list_services list_traffic_queues load_balance_detection login_as_all_reseller login_as_reseller manage_all_cpe manage_cpe manage_customers move_pending_refill move_pending_refill_all online_payment_api ping_all_users ping_users price_adjustment punish_all_users punish_users queue_quota record_all_transaction_payment refill_quota_all_users refill_quota_users refund_all_users refund_all_users_no_money refund_users refund_users_no_money rename_all_users rename_users renew_all_users renew_users rentitv_user rentstatic_all_users rentstatic_users reseller_notification reseller_recharge_code reseller_recharge_code_all reset_2fa reset_monthly_quota_all_users reset_monthly_quota_users resetfup_all_users resetfup_users resetmac_all_users resetmac_users respond_to_reseller_chat transfer_user_wallet transfer_user_wallet_all_users trigger_timequota two_factor_auth unbind_macaddress upload_counters use_ai_assistant use_reseller_chat user_recharge_online user_recharge_online_different view_admin_dashboard view_admin_resellers view_admin_transfers view_all_counter_statistics view_all_counters view_all_fup_log view_all_logs view_all_resellers view_all_service_distribution view_all_tickets view_all_transactions view_all_user_graph view_all_users view_audit view_counter_statistics view_counters view_dashboard_active view_fup view_fup_log view_ip_audit view_logs view_nasportid view_punished_users view_resellers view_service_distribution view_sessions_all_users view_sessions_users view_transactions view_user_graph view_users withdraw_all_money withdraw_money').split(' '));
const ticketStatuses = ['open','in_progress','resolved','closed'];
const helpdeskStatuses = ['open','in_progress','pending','closed'];
const priorities = ['low','medium','high','critical'];
const idField = {type:'id'};
const nullableId = {...idField,nullable:true};
const date = {type:'datetime'};
const nullableDate = {...date,nullable:true};
const SCHEMAS = {
 ticket:{title:str(240),description:{type:'text',max:10000},subscriber_id:nullableId,assignee_id:nullableId,priority:choice(...priorities),status:choice(...ticketStatuses)},
 helpdesk:{title:str(240),description:{type:'text',max:10000},assignee_id:nullableId,priority:choice(...priorities),status:choice(...helpdeskStatuses)},
 notification:{name:str(240),message:{type:'text',max:20000},status:choice('draft','enabled','disabled'),reseller_ids:{type:'id_list'},include_subresellers:bool,expires_at:nullableDate},
 iptv_duration:{name:str(),provider_duration_id:str(100),mode:choice('period','fixed'),period_days:num(1,36500),end_date:date},
 iptv_package:{name:str(),provider_package_id:str(100),description:{type:'text',max:4000},is_addon:bool,special:bool,one_time:bool,disabled:bool,day_price_cents:num(0,1e12),currency},
 iptv_price:{package_id:idField,duration_id:idField,price_cents:num(0,1e12),currency},
 iptv_user:{subscriber_id:idField,package_id:idField,duration_id:idField,expires_at:date,status:choice('active','disabled'),notes:{type:'text',max:2000}},
 addon:{name:str(),period_days:num(1,36500),price_cents:num(0,1e12),currency,pool_name:str(64),address_list:str(64),primary_dns:ip,secondary_dns:ip},
 addon_assignment:{subscriber_id:idField,addon_id:idField,expires_at:date,status:choice('active','disabled')},
 firmware:{name:str(),manufacturer:str(),model:str(),version:str(80),url:{type:'https_url'},sha256:{type:'sha256'},notes:{type:'text',max:2000}},
 cpe_device:{name:str(),serial_number:str(128),manufacturer:str(),model:str(),software_version:str(80),subscriber_id:nullableId,observed_at:date,notes:{type:'text',max:2000}},
 permission_group:{name:str(),permissions:{type:'permission_list'}},
 readonly_user:{name:str(),phone:str(40),username:{type:'username'},reseller_ids:{type:'id_list'},permission_group_ids:{type:'id_list'},disabled:bool,renew_users:bool,inactivate_users:bool,edit_users:bool,disconnect_users:bool,reset_mac:bool,ping_users:bool,view_sessions:bool,view_sub_users:bool,download_users:bool},
 domain:{domain:{type:'domain'},reseller_id:idField,logo_url:url}
};
export const REFERENCE_RESOURCE_SCHEMAS = SCHEMAS;

export function createReferenceOperations(ctx) {
 const {db,get,all,run,tx,check,audit,box,iso,randomId,fail}=ctx;
 const now=()=>iso();
 function object(value,label='Request') { if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype) fail(400,`${label} must be an object`);return value; }
 function keys(value,allowed) { object(value);if(Object.keys(value).some(k=>!allowed.includes(k)))fail(400,'Unsupported field'); }
 function text(value,max=160,multiline=false) { if(typeof value!=='string'||value.length>max||(!multiline&&/[\u0000-\u001f\u007f]/.test(value))||(multiline&&/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)))fail(400,'Invalid text field');return value.trim(); }
 function id(value) {if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value))fail(400,'Invalid record identifier');return value;}
 function safeUrl(value) {let parsed;try{parsed=new URL(value);}catch{fail(400,'Use an absolute HTTPS URL');}const host=parsed.hostname.toLowerCase();if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.hash||parsed.port&&parsed.port!=='443'||isIP(host.replace(/^\[|\]$/g,''))||!host.includes('.')||host.endsWith('.localhost')||host==='localhost'||/\.(local|internal|invalid|test)$/.test(host)||!/^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)||parsed.href.length>2048)fail(400,'Use a public hostname HTTPS URL without credentials, fragments or custom ports');return parsed.href;}
 function validate(value,spec) {
  if(value===null&&spec.nullable)return null;
  if(spec.type==='dashboard_logo')return encodeDashboardLogo(value)??fail(400,'Choose a valid logo with a maximum size of 192 × 192 pixels.');
  if(spec.type==='secret'){text(value,spec.max);return value;}
  if(spec.type==='string'||spec.type==='text')return text(value,spec.max,spec.type==='text');
  if(spec.type==='id')return id(value);
  if(spec.type==='boolean'){if(typeof value!=='boolean')fail(400,'Boolean field required');return value;}
  if(spec.type==='integer'||spec.type==='number'){if(typeof value!=='number'||!Number.isFinite(value)||spec.type==='integer'&&!Number.isSafeInteger(value)||value<spec.min||value>spec.max)fail(400,'Numeric field outside permitted range');return value;}
  if(spec.type==='enum'){if(!spec.values.includes(value))fail(400,'Unsupported option');return value;}
  if(spec.type==='datetime'){if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value.slice(0,10)+'T00:00:00Z').toISOString().slice(0,10)!==value.slice(0,10))fail(400,'Use a valid ISO date and time with timezone');return new Date(value).toISOString();}
  if(spec.type==='time'){if(typeof value!=='string'||!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value))fail(400,'Use HH:mm or HH:mm:ss');return value;}
  if(spec.type==='ip'){if(typeof value!=='string'||!isIP(value))fail(400,'A numeric IPv4 or IPv6 address is required');return value;}
  if(spec.type==='https_url')return safeUrl(value);
  if(spec.type==='calling_code'){if(typeof value!=='string'||!/^\d{1,4}$/.test(value))fail(400,'Calling code must contain 1–4 digits');return value;}
  if(spec.type==='domain'){const result=text(value,253).toLowerCase();if(!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(result))fail(400,'Use a domain name without scheme or path');return result;}
  if(spec.type==='username'){const result=text(value,64).toLowerCase();if(!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(result))fail(400,'Invalid username');return result;}
  if(spec.type==='sha256'){if(typeof value!=='string'||!/^([a-f0-9]{64})?$/i.test(value))fail(400,'SHA-256 must contain 64 hexadecimal digits');return value.toLowerCase();}
  if(['id_list','permission_list','ip_list'].includes(spec.type)){if(!Array.isArray(value)||value.length>500||new Set(value).size!==value.length)fail(400,'Supply a unique bounded list');return value.map(v=>spec.type==='id_list'?id(v):spec.type==='ip_list'?validate(v,ip):(PERMISSION_KEYS.has(v)?v:fail(400,'Unknown permission key')));}
  fail(400,'Unsupported field type');
 }
 function fields(body,schema,extra=[]) {keys(body,[...Object.keys(schema),...extra]);const result={};for(const [key,value] of Object.entries(body))if(schema[key])result[key]=validate(value,schema[key]);return result;}
 function authorized(actor,admin=false){check(actor,admin);if(!actor?.id||!['admin','reseller'].includes(actor.role)||actor.role==='reseller'&&!actor.reseller_id)fail(403,'Valid operator scope is required');return actor;}
 function reseller(value){const row=get('SELECT id,status FROM resellers WHERE id=?',id(value));if(!row)fail(404,'Reseller not found');return row;}
 function scopeOwner(actor,value){if(actor.role==='reseller'){if(value&&value!==actor.reseller_id)fail(403,'Record is outside your reseller scope');return actor.reseller_id;}if(value)reseller(value);return value||null;}
 function subscriber(actor,value){const row=get('SELECT id,reseller_id FROM subscribers WHERE id=?',id(value));if(!row||actor.role!=='admin'&&row.reseller_id!==actor.reseller_id)fail(404,'Subscriber not found');return row;}
 function resource(kind,value,actor,global=false){const row=get('SELECT * FROM reference_resources WHERE id=? AND kind=? AND deleted_at IS NULL',id(value),kind);if(!row||!global&&actor.role!=='admin'&&row.reseller_id!==actor.reseller_id)fail(404,'Record not found');return decode(row);}
 function decode(row){return {...JSON.parse(row.payload_json),id:row.id,reseller_id:row.reseller_id,revision:row.revision,created_by:row.created_by,created_at:row.created_at,updated_at:row.updated_at};}
 function payload(row){const result={...row};for(const k of ['id','reseller_id','revision','created_by','created_at','updated_at'])delete result[k];return result;}
 function list(kind,actor,global=false){return all('SELECT * FROM reference_resources WHERE kind=? AND deleted_at IS NULL ORDER BY created_at,id',kind).filter(row=>global||actor.role==='admin'||row.reseller_id===actor.reseller_id).map(decode);}
 function expected(body,row){if(!Number.isSafeInteger(body.revision)||body.revision!==row.revision)fail(409,'Record changed; reload and use its current revision');}
 function insert(kind,actor,value,owner=null){const time=now(),key=randomId();run('INSERT INTO reference_resources(id,kind,reseller_id,payload_json,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)',key,kind,owner,JSON.stringify(value),actor.id,time,time);audit(actor,'Reference record created',kind,owner);return resource(kind,key,actor,true);}
 function update(kind,actor,row,value,owner=row.reseller_id){const result=run('UPDATE reference_resources SET payload_json=?,reseller_id=?,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND deleted_at IS NULL',JSON.stringify(value),owner,now(),row.id,row.revision);if(Number(result.changes)!==1)fail(409,'Record changed; reload');audit(actor,'Reference record updated',kind,owner);return resource(kind,row.id,actor,true);}
 function remove(kind,actor,row){run('UPDATE reference_resources SET deleted_at=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=? AND deleted_at IS NULL',now(),now(),row.id,row.revision);audit(actor,'Reference record archived',kind,row.reseller_id);return {id:row.id,deleted:true,revision:row.revision+1};}
 function requireText(value,label){if(typeof value!=='string'||!value.trim())fail(400,`${label} is required`);}
 function liveOperator(value,owner,helpdesk){if(!value)return null;const row=get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',value);if(!row||row.status!=='active'||helpdesk&&row.role!=='admin'&&!ctx.hasGrant?.(row,'manage_helpdesk')||!helpdesk&&row.role!=='admin'&&row.reseller_id!==owner)fail(400,'Assignee is not an eligible active operator');return value;}
 function validateTicket(kind,actor,value,before,owner){requireText(value.title,'Title');value.description??='';value.priority??='medium';value.status??='open';value.assignee_id??=null;if(value.subscriber_id){const sub=ctx.hasGrant?.(actor,kind==='helpdesk'?'manage_helpdesk':'manage_tickets')?get('SELECT reseller_id FROM subscribers WHERE id=?',id(value.subscriber_id)):subscriber(actor,value.subscriber_id);if(!sub)fail(404,'Subscriber not found');if(owner&&sub.reseller_id!==owner)fail(400,'Subscriber belongs to a different reseller');owner=sub.reseller_id;}
  value.assignee_id=liveOperator(value.assignee_id,owner,kind==='helpdesk');
  if(kind==='helpdesk'&&actor.role!=='admin'&&!ctx.hasGrant?.(actor,'manage_helpdesk')&&value.assignee_id!==(before?.assignee_id??null))fail(403,'Only staff can assign helpdesk tickets');
  if(before&&before.status==='closed'&&!['closed','open'].includes(value.status))fail(409,'Reopen a closed ticket before progressing it');
  if(kind==='helpdesk'&&actor.role!=='admin'&&!ctx.hasGrant?.(actor,'manage_helpdesk')&&before?.status!==value.status&&!['open','closed'].includes(value.status))fail(403,'Only staff can set work status');return owner;
 }
 const activeBilling=typeof ctx.service?.getBillingSettings==='function'&&typeof ctx.service?.updateBillingSettings==='function';
 function billingSettings(actor){return activeBilling?ctx.service.getBillingSettings(actor):null;}
 function settingsRow(name,actor){
  const def=REFERENCE_SETTINGS_SCHEMA[name];if(!def)fail(404,'Settings section not found');
  const row=get('SELECT * FROM reference_settings WHERE section=?',name),values={...def.defaults,...(row?JSON.parse(row.payload_json):{})},secrets=row?JSON.parse(row.secrets_json):{};
  if(name==='daily-quota-fup'||name==='dashboard-name')return {
   section:name,title:def.title,revision:row?.revision??0,values,secrets_configured:{},updated_at:row?.updated_at??null,
   application:name==='daily-quota-fup'?'quota_display_only':'dashboard_branding',external_execution:false,
   active_fields:Object.keys(def.fields),draft_fields:[],...(name==='daily-quota-fup'?{available_levels:availableFupLevels(db)}:{})
  };
  const billing=name==='currency'?billingSettings(actor):null;
  const activeFields=name==='user-policies'
    ? ['pay_parent_commissions','fund_transfers_on_approval','audit_transfers','allow_downgrade','allow_downgrade_no_refund','autorecharge_on_renew']
    : name==='fees'?['upgrade_fee_cents','downgrade_fee_cents']:null;
  if(billing)values.system_currency=billing.currency;
  return {section:name,title:def.title,revision:row?.revision??0,values,secrets_configured:Object.fromEntries(Object.entries(def.fields).filter(([,v])=>v.type==='secret').map(([k])=>[k,Boolean(secrets[k])])),updated_at:row?.updated_at??null,application:name==='user-policies'?'local_user_policies':name==='fees'?'service_change_fees':name==='billing-cycle'?'invoice_cycle':name==='expiry'?'local_peak_quota':name==='online-users-log'&&ctx.telemetryEnabled===true?'local_daily_snapshots':name==='helpdesk'?'local_ticket_cap_only':billing?'billing_currency_only':'stored_configuration_only',external_execution:false,...(activeFields?{active_fields:activeFields,draft_fields:Object.keys(def.fields).filter(key=>!activeFields.includes(key))}:{}),...(name==='expiry'?{active_fields:['peak_from','peak_till'],draft_fields:Object.keys(def.fields).filter(key=>!['peak_from','peak_till'].includes(key))}:{}),...(name==='currency'?{billing_revision:billing?.revision??null,billing_settings:billing,active_fields:billing?['system_currency']:[],draft_fields:Object.keys(def.fields).filter(key=>!billing||key!=='system_currency'),currency_conversion:false,historical_money_rewritten:false,help:billing?'System currency is active global billing currency. Other currency, exchange-rate and rounding fields remain saved reference configuration; no automatic conversion is performed.':'Active billing integration is unavailable. These values are stored reference configuration only.'}:{})};
 }
 function saveSettings(actor,name,body){
  const def=REFERENCE_SETTINGS_SCHEMA[name];if(!def)fail(404,'Settings section not found');
  keys(body,['revision','values',...(name==='currency'?['billing_revision']:[])]);
  const patch=fields(body.values,def.fields);
  if(Object.hasOwn(body,'billing_revision')&&(!Number.isSafeInteger(body.billing_revision)||body.billing_revision<0))fail(400,'Billing revision must be a nonnegative integer');
  return tx(()=>{
   const before=settingsRow(name,actor);expected(body,before);
   if(name==='daily-quota-fup'&&patch.level!==0&&!before.available_levels.includes(patch.level))fail(400,'Select a FUP level configured on a service or use the base quota.');
   if(name==='dashboard-name'&&!validDashboardName(patch.name))fail(400,'Enter a dashboard name with up to 64 visible characters.');
   const row=get('SELECT secrets_json FROM reference_settings WHERE section=?',name),secrets=row?JSON.parse(row.secrets_json):{},values={...before.values};
   for(const [key,value]of Object.entries(patch)){if(def.fields[key].type==='secret'){if(value)secrets[key]=box.encrypt(value);else delete secrets[key];}else values[key]=value;}
   if(name==='dashboard-name'&&values.logo===null)delete values.logo;
   if(name==='expiry'&&values.partial_cycle_min_days>values.partial_cycle_max_days)fail(400,'Minimum partial-cycle days exceeds maximum');
   if(name==='billing-cycle'){
    if(values.retail_invoices&&!values.separate_customer_price)fail(400,'Separate customer pricing is required to create customer invoices');
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(values.expiry_time))fail(400,'Enter the local expiry time as HH:MM');
   }
   if(name==='expiry'&&Boolean(values.peak_from)!==Boolean(values.peak_till))fail(400,'Supply both peak times or neither');
   if(name==='currency'&&activeBilling&&Object.hasOwn(patch,'system_currency')){
    if(body.billing_revision===undefined)fail(428,'Load the active billing settings before saving system currency; billing_revision is required');
    const billing=billingSettings(actor);
    const saved=ctx.service.updateBillingSettings(actor,{revision:body.billing_revision,currency:patch.system_currency,quota_bytes_per_mb:billing.quota_bytes_per_mb,daily_reset_timezone:billing.daily_reset_timezone});
    values.system_currency=saved.currency;
   }
   run('INSERT INTO reference_settings VALUES(?,?,?,?,?) ON CONFLICT(section) DO UPDATE SET payload_json=excluded.payload_json,secrets_json=excluded.secrets_json,revision=excluded.revision,updated_at=excluded.updated_at',name,JSON.stringify(values),JSON.stringify(secrets),before.revision+1,now());
   audit(actor,'Reference settings stored',name);return settingsRow(name,actor);
  });
 }
 const localEntitlement={mode:'local_entitlement_only',provider_activation:false,billing:false};
 function catalogValidation(kind,actor,value,before){
  if(['iptv_duration','iptv_package','addon','firmware','cpe_device','permission_group','readonly_user'].includes(kind))requireText(value.name,'Name');
  if(kind==='iptv_duration'){requireText(value.provider_duration_id,'Provider duration ID');value.mode??='period';if(value.mode==='period'){if(!value.period_days)fail(400,'Period days is required');delete value.end_date;}else{if(!value.end_date)fail(400,'End date is required');delete value.period_days;}}
  if(kind==='iptv_package'){requireText(value.provider_package_id,'Provider package ID');for(const key of ['is_addon','special','one_time','disabled'])value[key]??=false;value.currency??='USD';value.day_price_cents??=0;}
  if(kind==='iptv_price'){resource('iptv_package',value.package_id,actor,true);resource('iptv_duration',value.duration_id,actor,true);if(value.price_cents===undefined)fail(400,'Price is required');value.currency??='USD';}
  if(kind==='iptv_user'){const sub=subscriber(actor,value.subscriber_id),pack=resource('iptv_package',value.package_id,actor,true),duration=resource('iptv_duration',value.duration_id,actor,true);if(pack.disabled)fail(409,'Package is disabled');if(!value.expires_at)value.expires_at=duration.mode==='fixed'?duration.end_date:new Date(Date.now()+duration.period_days*86400000).toISOString();value.status??='active';return sub.reseller_id;}
  if(kind==='addon'){if(!value.period_days||value.price_cents===undefined)fail(400,'Period and price are required');value.currency??='USD';for(const key of ['pool_name','address_list'])if(value[key]&&!/^[A-Za-z0-9_.:-]{1,64}$/.test(value[key]))fail(400,'Use a safe RADIUS pool/address-list identifier');}
  if(kind==='addon_assignment'){const sub=subscriber(actor,value.subscriber_id),addon=resource('addon',value.addon_id,actor,true);value.expires_at??=new Date(Date.now()+addon.period_days*86400000).toISOString();value.status??='active';return sub.reseller_id;}
  if(kind==='firmware'){for(const key of ['manufacturer','model','version','url'])requireText(value[key],key);value.sha256??='';}
  if(kind==='cpe_device'){requireText(value.serial_number,'Serial number');if(value.subscriber_id)subscriber(actor,value.subscriber_id);if(!value.observed_at)fail(400,'Observation time is required');if(Date.parse(value.observed_at)>Date.now()+300000)fail(400,'Observation time cannot be in the future');}
  if(kind==='permission_group'){if(value.name?.trim().toLowerCase()==='administrator')fail(409,'Administrator is a reserved system group');value.permissions??=[];}
  if(kind==='readonly_user'){requireText(value.username,'Username');value.reseller_ids??=[];value.permission_group_ids??=[];for(const key of value.reseller_ids)reseller(key);for(const key of value.permission_group_ids)resource('permission_group',key,actor,true);value.disabled??=true;const duplicate=list(kind,actor,true).find(row=>row.username===value.username&&row.id!==before?.id);if(duplicate)fail(409,'Readonly metadata username already exists');}
  if(kind==='domain'){reseller(value.reseller_id);if(list(kind,actor,true).some(row=>row.domain===value.domain&&row.id!==before?.id))fail(409,'Domain already exists');return value.reseller_id;}
  return null;
 }
 const collectionRoutes={'/iptv/durations':'iptv_duration','/iptv/packages':'iptv_package','/iptv/prices':'iptv_price','/iptv/users':'iptv_user','/addons':'addon','/addons/users':'addon_assignment','/cpe/firmware':'firmware','/cpe/devices':'cpe_device','/cpe/list':'cpe_device','/permissions/groups':'permission_group','/readonly-users':'readonly_user','/readonly-users/list':'readonly_user','/settings/domains':'domain'};
 function decorated(kind,row){if(['iptv_user','addon_assignment'].includes(kind))return {...row,expired:Date.parse(row.expires_at)<=Date.now(),capability:localEntitlement,...(kind==='addon_assignment'?{radius_application:'not_integrated'}:{})};if(kind==='readonly_user'||kind==='permission_group')return {...row,enforcement:'metadata_only',login_enabled:false};if(kind==='firmware')return {...row,downloaded:false,remote_execution:false};if(kind==='cpe_device')return {...row,source:'manual_observation',remote_execution:false};if(kind==='domain')return {...row,application:'stored_configuration_only'};return row;}
 function catalog(actor,method,path,body,query){const route=Object.keys(collectionRoutes).sort((a,b)=>b.length-a.length).find(base=>path===base||path.startsWith(base+'/'));if(!route)return undefined;const kind=collectionRoutes[route],tail=path.slice(route.length).split('/').filter(Boolean),global=!['iptv_user','addon_assignment'].includes(kind);const permission={domain:'manage_domains',permission_group:'manage_permission_groups',readonly_user:'manage_readonly_accounts',firmware:'manage_cpe_firmware',cpe_device:'manage_cpe_devices',addon:'manage_addons'}[kind];
  const delegated=permission&&ctx.hasGrant?.(actor,permission);
  const manager=kind==='permission_group'&&actor.role==='reseller'&&delegated;
  const grants=manager?ctx.projectActor(actor).navigation_permissions:[...PERMISSION_KEYS];
  const supports=values=>Array.isArray(values)&&values.every(key=>grants.includes(key));
  const locked=row=>manager&&(!supports(row.permissions)||!!get("SELECT 1 FROM reference_reseller_profiles WHERE reseller_id=? AND json_extract(settings_json,'$.dashboard_group_id')=?",actor.reseller_id,row.id));
  const verifyGroup=(previous,next)=>{
   if(!manager)return;
   if(!ctx.hasGrant(actor,permission)||previous&&locked(previous)||next&&!supports(next.permissions??[]))fail(403,'You cannot manage your own group or delegate permissions you do not hold');
  };
  const lookup=kind==='permission_group'&&method==='GET'&&ctx.hasGrant?.(actor,'manage_readonly_accounts');
  authorized(actor,!lookup&&!delegated&&['readonly_user','permission_group','firmware','cpe_device','domain'].includes(kind));if(method!=='GET'&&global&&!delegated)authorized(actor,true);
  if(kind==='permission_group'&&tail[0]==='system-administrator')fail(403,'The Administrator system group is locked');
  if(tail.length>1)return undefined;
  if(method==='GET'){if(tail[0])return {data:decorated(kind,resource(kind,tail[0],actor,global))};let items=list(kind,actor,global);if(query.subscriber_id)items=items.filter(r=>r.subscriber_id===query.subscriber_id);if(query.package_id)items=items.filter(r=>r.package_id===query.package_id);if(query.search){const search=text(query.search,160).toLowerCase();items=items.filter(r=>[r.name,r.title,r.username,r.serial_number].some(v=>v?.toLowerCase().includes(search)));}return {data:{items:items.map(row=>locked(row)?{...decorated(kind,row),locked:true}:decorated(kind,row)),schema:SCHEMAS[kind],...(kind==='permission_group'?{permission_keys:[...PERMISSION_KEYS].filter(key=>grants.includes(key)),system_group:{id:'system-administrator',name:'Administrator',locked:true,permissions:[...PERMISSION_KEYS]},enforcement:'group_permissions'}:{}),...(['iptv_user','addon_assignment'].includes(kind)?{capability:localEntitlement}:{})}};}
  if(method==='POST'&&!tail.length){const value=fields(body,SCHEMAS[kind]);return {data:tx(()=>{verifyGroup(null,value);const owner=catalogValidation(kind,actor,value);return decorated(kind,insert(kind,actor,value,owner));}),status:201};}
  if(['PATCH','DELETE'].includes(method)&&tail.length===1){return {data:tx(()=>{const before=resource(kind,tail[0],actor,global);verifyGroup(before,body);expected(body,before);if(method==='DELETE'){keys(body,['revision']);if(['iptv_package','iptv_duration','addon'].includes(kind)){const refKey=kind==='iptv_package'?'package_id':kind==='iptv_duration'?'duration_id':'addon_id';if(all('SELECT kind,payload_json FROM reference_resources WHERE deleted_at IS NULL AND id<>?',before.id).some(r=>JSON.parse(r.payload_json)[refKey]===before.id))fail(409,'Resource is referenced by an active local record; archive its assignments first');}return remove(kind,actor,before);}const patch=fields(body,SCHEMAS[kind],['revision']),value={...payload(before),...(kind==='domain'?{reseller_id:before.reseller_id}:{}),...patch},owner=catalogValidation(kind,actor,value,before);return decorated(kind,update(kind,actor,before,value,owner));})};}
  return undefined;
 }
 function ticketRoutes(actor,method,path,body,query){const helpdesk=path.startsWith('/helpdesk/'),kind=helpdesk?'helpdesk':'ticket',base=helpdesk?'/helpdesk/tickets':'/tickets';if(!helpdesk&&!path.startsWith('/tickets'))return undefined;authorized(actor);const staff=actor.role==='admin'||ctx.hasGrant?.(actor,helpdesk?'manage_helpdesk':'manage_tickets');
  if(method==='GET'&&[base,base+'/board',base+'/dashboard','/helpdesk/queue','/helpdesk/my-tickets','/helpdesk/all','/helpdesk/dashboard'].includes(path)){let items=list(kind,actor,staff);if(helpdesk&&path==='/helpdesk/queue'){authorized(actor,!staff);items=items.filter(r=>!r.assignee_id&&r.status!=='closed');}if(path==='/helpdesk/my-tickets')items=items.filter(r=>r.assignee_id===actor.id);if(query.status)items=items.filter(r=>r.status===query.status);if(query.assignee_id)items=items.filter(r=>query.assignee_id==='unassigned'?!r.assignee_id:r.assignee_id===query.assignee_id);if(query.reseller_id)items=items.filter(r=>r.reseller_id===query.reseller_id);for(const [key,comparison]of [['from',(a,b)=>a>=b],['to',(a,b)=>a<=b]])if(query[key]){const boundary=validate(query[key],date);items=items.filter(r=>comparison(r.created_at,boundary));}if(query.search){const search=text(query.search,160).toLowerCase();items=items.filter(r=>r.title.toLowerCase().includes(search));}const statuses=helpdesk?helpdeskStatuses:ticketStatuses,counts=Object.fromEntries(statuses.map(status=>[status,items.filter(r=>r.status===status).length]));return {data:{items,statuses,priorities,counts,total:items.length,board:Object.fromEntries(statuses.map(status=>[status,items.filter(r=>r.status===status)])),by_assignee:Object.fromEntries([...new Set(items.map(r=>r.assignee_id??'unassigned'))].map(assignee=>[assignee,items.filter(r=>(r.assignee_id??'unassigned')===assignee).length])),by_day:Object.fromEntries([...new Set(items.map(r=>r.created_at.slice(0,10)))].sort().map(day=>[day,items.filter(r=>r.created_at.startsWith(day)).length])),by_priority:Object.fromEntries(priorities.map(priority=>[priority,items.filter(r=>r.priority===priority).length]))}};}
  if(!path.startsWith(base))return undefined;const tail=path.slice(base.length).split('/').filter(Boolean);if(tail.length>2)return undefined;
  if(method==='POST'&&!tail.length){const value=fields(body,SCHEMAS[kind],['reseller_id']);return {data:tx(()=>{let owner=scopeOwner(actor,body.reseller_id);owner=validateTicket(kind,actor,value,null,owner);if(kind==='helpdesk'){if(!owner)fail(400,'A reseller is required for helpdesk tickets');const cap=settingsRow('helpdesk').values.max_open_tickets_per_reseller;if(list(kind,actor,true).filter(r=>r.reseller_id===owner&&r.status!=='closed').length>=cap)fail(409,'Reseller open ticket cap reached');}return insert(kind,actor,value,owner);}),status:201};}
  if(!tail[0])return undefined;const row=resource(kind,tail[0],actor,staff);
  if(tail.length===1&&method==='GET')return {data:{...row,messages:all('SELECT id,ticket_id,operator_id,message,created_at FROM reference_ticket_messages WHERE ticket_id=? ORDER BY created_at,id',row.id)}};
  if(method==='PATCH'&&tail.length===1)return {data:tx(()=>{const before=resource(kind,row.id,actor,staff);expected(body,before);if(helpdesk&&staff&&before.assignee_id&&before.assignee_id!==actor.id)fail(409,'Ticket is assigned to another staff operator');const value={...payload(before),...fields(body,SCHEMAS[kind],['revision'])};validateTicket(kind,actor,value,before,before.reseller_id);if(helpdesk&&before.status==='closed'&&value.status!=='closed'&&list(kind,actor,true).filter(r=>r.reseller_id===before.reseller_id&&r.status!=='closed').length>=settingsRow('helpdesk').values.max_open_tickets_per_reseller)fail(409,'Reseller open ticket cap reached');return update(kind,actor,before,value);})};
  if(method==='DELETE'&&tail.length===1){authorized(actor,!staff);keys(body,['revision']);return {data:tx(()=>{const before=resource(kind,row.id,actor,staff);expected(body,before);return remove(kind,actor,before);})};}
  if(method==='POST'&&tail[1]==='claim'&&helpdesk){authorized(actor,!staff);keys(body,['revision']);return {data:tx(()=>{const before=resource(kind,row.id,actor,staff);expected(body,before);if(before.status==='closed')fail(409,'Reopen ticket before claiming');if(before.assignee_id&&before.assignee_id!==actor.id)fail(409,'Ticket already claimed');return update(kind,actor,before,{...payload(before),assignee_id:actor.id,status:'in_progress'});})};}
  if(method==='POST'&&tail[1]==='messages'){keys(body,['revision','message']);const message=text(body.message,10000,true);requireText(message,'Message');return {data:tx(()=>{const before=resource(kind,row.id,actor,staff);expected(body,before);if(before.status==='closed')fail(409,'Reopen ticket before replying');if(helpdesk&&staff&&before.assignee_id!==actor.id)fail(409,'Claim ticket before responding');const messageId=randomId(),created=now();run('INSERT INTO reference_ticket_messages VALUES(?,?,?,?,?)',messageId,before.id,actor.id,message,created);const after=update(kind,actor,before,payload(before));return {id:messageId,ticket_id:before.id,operator_id:actor.id,message,created_at:created,ticket_revision:after.revision};}),status:201};}
  return undefined;
 }
 function notificationRoutes(actor,method,path,body){if(!path.startsWith('/notifications'))return undefined;authorized(actor);if(path==='/notifications/inbox'&&method==='GET'){const seen=new Set();const items=all('SELECT d.*,r.payload_json current_json,r.deleted_at FROM reference_notification_deliveries d JOIN reference_resources r ON r.id=d.notification_id ORDER BY d.created_at DESC,d.notification_revision DESC').filter(row=>actor.role==='admin'||row.reseller_id===actor.reseller_id).filter(row=>{const current=JSON.parse(row.current_json);if(row.deleted_at||!current.reseller_ids.includes(row.reseller_id)||current.status!=='enabled'||current.expires_at&&Date.parse(current.expires_at)<=Date.now())return false;const key=row.notification_id+':'+row.reseller_id;if(seen.has(key))return false;seen.add(key);return true;}).map(row=>({id:row.id,notification_id:row.notification_id,revision:row.notification_revision,reseller_id:row.reseller_id,...JSON.parse(row.payload_json),delivered_at:row.created_at,channel:'in_app'}));return {data:{items,channel:'in_app',external_delivery:false}};}authorized(actor,!ctx.hasGrant?.(actor,'manage_notifications'));const tail=path.slice('/notifications'.length).split('/').filter(Boolean);if(tail.length>2)return undefined;
  function normalized(value){requireText(value.name,'Name');value.status??='draft';value.message??='';value.reseller_ids??=[];value.include_subresellers??=false;value.expires_at??=null;if(value.include_subresellers)fail(409,'Sub-reseller hierarchy is not configured');for(const key of value.reseller_ids)reseller(key);return value;}
  if(!tail.length&&method==='GET')return {data:{items:list('notification',actor,true),schema:SCHEMAS.notification,channels:{in_app:true,email:false,sms:false,whatsapp:false,push:false}}};
  if(!tail.length&&method==='POST')return {data:tx(()=>insert('notification',actor,normalized(fields(body,SCHEMAS.notification)))),status:201};
  if(!tail[0])return undefined;const row=resource('notification',tail[0],actor,true);
  if(tail.length===1&&method==='GET')return {data:row};
  if(tail.length===1&&method==='PATCH')return {data:tx(()=>{const before=resource('notification',row.id,actor,true);expected(body,before);return update('notification',actor,before,normalized({...payload(before),...fields(body,SCHEMAS.notification,['revision'])}));})};
  if(tail.length===1&&method==='DELETE'){keys(body,['revision']);return {data:tx(()=>{const before=resource('notification',row.id,actor,true);expected(body,before);return remove('notification',actor,before);})};}
  if(tail[1]==='preview'&&method==='GET')return {data:{name:row.name,message:row.message,status:row.status,expires_at:row.expires_at,recipient_count:row.reseller_ids.length,reseller_ids:row.reseller_ids,channel:'in_app',delivered:false}};
  if(tail[1]==='deliver'&&method==='POST'){keys(body,['revision','channel']);return {data:tx(()=>{const before=resource('notification',row.id,actor,true);expected(body,before);if((body.channel??'in_app')!=='in_app')fail(503,'External delivery provider is not configured; no message sent');if(before.status!=='enabled'||before.expires_at&&Date.parse(before.expires_at)<=Date.now())fail(409,'Notification must be enabled and unexpired');requireText(before.message,'Message');if(!before.reseller_ids.length)fail(400,'Select at least one reseller');let delivered=0;for(const owner of before.reseller_ids){if(reseller(owner).status!=='active')continue;const result=run('INSERT OR IGNORE INTO reference_notification_deliveries VALUES(?,?,?,?,?,?)',randomId(),before.id,before.revision,owner,JSON.stringify({name:before.name,message:before.message,expires_at:before.expires_at}),now());delivered+=Number(result.changes);}audit(actor,'Local notification delivered',`in_app recipients: ${delivered}`);return {notification_id:before.id,revision:before.revision,channel:'in_app',delivered,external_delivery:false};})};}
  return undefined;
 }
 const systemCapabilities={network:{available:false,reason:'No privileged network configuration broker is installed',fields:['mode','ip_address','subnet_cidr','gateway','dns_servers'],actions:['test']},ssl:{available:false,reason:'No certificate issuance or Nginx broker is installed',fields:['domain','email','certificate_domain'],actions:['request','renew','apply','remove']},services:{available:false,reason:'No privileged system service broker is installed',actions:['check-updates','restart-radius','reboot','shutdown']},license:{available:false,reason:'No PROradius license provider is configured'},backups:{available:false,reason:'Backup generation, import and off-host storage require an integrated backup service; this module does not accept filesystem paths',tabs:['backups','import','google-drive','usb-device','ftp-server','settings']},'two-factor-auth':{available:false,reason:'Two-factor enrollment requires central authentication enforcement; no secret generated'},'change-bulk':{available:false,reason:'Use the validated subscriber bulk preview/apply API; arbitrary database updates are not supported'}};
 return {
  handle({actor,method,path,body={},query={}}){
   // These reports validate their own owner, service and UTC interval filters.
   if((path==='/reports/ip-audit'||path==='/transactions')&&method==='GET')return undefined;
   if(typeof path!=='string'||!path.startsWith('/'))return undefined;method=String(method).toUpperCase();keys(query,['subscriber_id','package_id','search','status','assignee_id','reseller_id','from','to']);for(const value of Object.values(query))if(typeof value!=='string')fail(400,'Query values must be strings');
   if(path==='/readonly-users/add'&&method==='POST')path='/readonly-users';
   const nestedPrices=path.match(/^\/iptv\/packages\/([A-Za-z0-9_-]+)\/prices$/);if(nestedPrices){id(nestedPrices[1]);if(method==='GET')query={...query,package_id:nestedPrices[1]};else if(method==='POST'){object(body);if(body.package_id&&body.package_id!==nestedPrices[1])fail(400,'Package ID does not match route');body={...body,package_id:nestedPrices[1]};}path='/iptv/prices';}
   if(path==='/lookups'&&method==='GET'){authorized(actor);return {data:{resellers:all('SELECT id,name FROM resellers WHERE status=?','active').filter(row=>actor.role==='admin'||row.id===actor.reseller_id),subscribers:all('SELECT id,name,username,reseller_id FROM subscribers').filter(row=>actor.role==='admin'||row.reseller_id===actor.reseller_id),operators:all('SELECT id,name,role,reseller_id FROM operators WHERE status=?','active').filter(row=>actor.role==='admin'||row.role==='admin'||row.reseller_id===actor.reseller_id)}};}
   if(path==='/capabilities'){authorized(actor);if(method==='GET')return {data:{local_tickets:true,local_helpdesk:true,local_notifications:true,local_iptv_entitlements:true,local_addons:true,cpe_inventory:true,firmware_metadata:true,remote_execution:false,external_provider_execution:false,permission_enforcement:'existing_admin_reseller_roles',system:systemCapabilities}};return undefined;}
   if(path==='/settings/preferences'||path.startsWith('/settings/preferences/')){authorized(actor,!ctx.hasGrant?.(actor,'manage_preferences'));const name=path.slice('/settings/preferences/'.length);if(method==='GET'&&path==='/settings/preferences')return {data:{sections:Object.keys(REFERENCE_SETTINGS_SCHEMA).map(section=>settingsRow(section,actor)),schema:REFERENCE_SETTINGS_SCHEMA,application:activeBilling?'section_specific':'stored_configuration_only',...(activeBilling?{billing_settings:billingSettings(actor)}:{})}};if(method==='GET'&&path!=='/settings/preferences')return {data:settingsRow(name,actor)};if(method==='PATCH'&&path!=='/settings/preferences')return {data:saveSettings(actor,name,body)};return undefined;}
   if(path.startsWith('/load-balance/')){authorized(actor,true);if(method==='GET')return {data:{items:[],available:false,reason:'Current collector retains aggregate byte totals, not destination-flow evidence; detection needs an exporter evidence adapter',required_evidence:['subscriber session attribution','NAS identity','timestamped per-destination flows','threshold window'],jobs_created:0}};if(method==='POST'){keys(body,['nas_ids','threshold','unit','window_seconds']);validate(body.nas_ids??[],{type:'id_list'});validate(body.threshold,{type:'number',min:0.001,max:1e12});validate(body.unit,choice('MB','Mbps'));validate(body.window_seconds??60,num(1,86400));fail(409,'Load-balance detection unavailable until destination-flow exporter support is configured; no job was created');}return undefined;}
   if(path.startsWith('/cpe/')&&/(?:\/commands|\/reboot|\/upgrade|\/push|\/refresh)$/.test(path)){authorized(actor,true);fail(501,'Remote CPE operation unavailable: no authenticated ACS command adapter is configured');}
   if(path.startsWith('/iptv/')&&/(?:\/activate|\/renew|\/reset-devices)$/.test(path)){authorized(actor);fail(503,'IPTV provider operation unavailable: no provider activation adapter is configured');}
   const system=path.match(/^\/settings\/([^/]+)(?:\/([^/]+))?$/);if(system&&systemCapabilities[system[1]]){authorized(actor,!ctx.hasGrant?.(actor,'manage_system_information'));if(method==='GET')return {data:{section:system[1],...systemCapabilities[system[1]],applied:false}};fail(501,systemCapabilities[system[1]].reason+'; no system changes were applied');}
   if(path==='/readonly-users/add'&&method==='GET'){authorized(actor,!ctx.hasGrant?.(actor,'manage_readonly_accounts'));return {data:{schema:SCHEMAS.readonly_user,login_enabled:false,enforcement:'metadata_only',reason:'Readonly login is unavailable until central authorization supports a restricted role'}};}
   return notificationRoutes(actor,method,path,body)??ticketRoutes(actor,method,path,body,query)??catalog(actor,method,path,body,query);
  }
 };
}


