import {scheduledRows} from './auto-recharge.mjs';
import {localToInstant} from './billing-term.mjs';
import {creditShares} from './company-shares.mjs';
import { creditLimit } from './reseller-credit.mjs';
import {localAdmission} from './accounting-recovery.mjs';
import { uptimeSnapshot, TRAFFIC_FRESH_SECONDS } from './reference-telemetry.mjs';
import { createSubscriberDirectory, resellerUsernames } from './subscriber-directory.mjs';
import { createBulkProfiles } from './bulk-profiles.mjs';
import { createSelectionGroups } from './selection-groups.mjs';
import { createPppSetup } from './ppp-setup.mjs';
import { createRenameGuard, writeSingleRename } from './subscriber-rename.mjs';
import { subscriberCorrections } from './subscriber-corrections.mjs';
import { createTransferSettlements, TRANSFER_BALANCES_SQL, OPEN_TRANSFER_SQL } from './transfer-settlements.mjs';
import { createHash, createHmac } from 'node:crypto';
import { directionColumns, withDirections } from './flow-directions.mjs';
import { paymentSource } from './reference-reports.mjs';
import { initialServiceAmount, separateCustomerPrice } from './reference-purchases.mjs';
import { createRetailInvoices, discountBps, initialRetailTerms, retailEnabled, retailTerms } from './retail-invoices.mjs';
import { resellerPassword, hashPassword, normalizeOperatorLogin } from './security.mjs';
import { normalizeIp } from './ip.mjs';

// Owned by migration10. No source subscribers, credentials or balances are seeded.
export const REFERENCE_SUBSCRIBERS_SCHEMA = `
CREATE TABLE reference_customers(id TEXT PRIMARY KEY,reseller_id TEXT REFERENCES resellers(id),name TEXT NOT NULL,portal_login TEXT UNIQUE COLLATE NOCASE,password_hash TEXT,status TEXT NOT NULL CHECK(status IN ('active','disabled')),contact_json TEXT NOT NULL,note TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE TABLE reference_subscriber_profiles(subscriber_id TEXT PRIMARY KEY REFERENCES subscribers(id) ON DELETE CASCADE,customer_id TEXT REFERENCES reference_customers(id),settings_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,archived_at TEXT,archived_by TEXT REFERENCES operators(id),archive_previous_status TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX reference_subscriber_customer ON reference_subscriber_profiles(customer_id);
CREATE TABLE reference_user_documents(id TEXT PRIMARY KEY,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),kind TEXT NOT NULL,metadata_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE TABLE reference_line_requests(id TEXT PRIMARY KEY,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),reason TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','withdrawn')),revision INTEGER NOT NULL DEFAULT 0,requested_by TEXT NOT NULL REFERENCES operators(id),requested_at TEXT NOT NULL,decided_by TEXT REFERENCES operators(id),decided_at TEXT);
CREATE UNIQUE INDEX reference_one_pending_line_request ON reference_line_requests(subscriber_id) WHERE status='pending';
CREATE TABLE reference_reseller_profiles(reseller_id TEXT PRIMARY KEY REFERENCES resellers(id),parent_reseller_id TEXT REFERENCES resellers(id),settings_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT,CHECK(parent_reseller_id IS NULL OR parent_reseller_id<>reseller_id));
CREATE TABLE reference_user_events(id TEXT PRIMARY KEY,subscriber_id TEXT REFERENCES subscribers(id),reseller_id TEXT REFERENCES resellers(id),operator_id TEXT REFERENCES operators(id),type TEXT NOT NULL,summary TEXT NOT NULL,details_json TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX reference_user_events_subscriber ON reference_user_events(subscriber_id,created_at);
CREATE TABLE reference_wallet_accounts(id TEXT PRIMARY KEY,owner_kind TEXT NOT NULL CHECK(owner_kind IN ('reseller','subscriber','customer')),owner_id TEXT NOT NULL,currency TEXT NOT NULL CHECK(length(currency)=3),revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,UNIQUE(owner_kind,owner_id,currency));
CREATE TABLE reference_wallet_entries(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES reference_wallet_accounts(id),amount_cents INTEGER NOT NULL CHECK(amount_cents<>0),balance_after_cents INTEGER NOT NULL CHECK(balance_after_cents>=0),type TEXT NOT NULL,operation_id TEXT NOT NULL,transfer_id TEXT,invoice_id TEXT REFERENCES invoices(id),note TEXT NOT NULL,operator_id TEXT NOT NULL REFERENCES operators(id),created_at TEXT NOT NULL,UNIQUE(account_id,operation_id,type));
CREATE INDEX reference_wallet_entries_account ON reference_wallet_entries(account_id,created_at);
CREATE TRIGGER reference_wallet_entries_no_update BEFORE UPDATE ON reference_wallet_entries BEGIN SELECT RAISE(ABORT,'Wallet entries are immutable'); END;
CREATE TRIGGER reference_wallet_entries_no_delete BEFORE DELETE ON reference_wallet_entries BEGIN SELECT RAISE(ABORT,'Wallet entries are immutable'); END;
CREATE TABLE reference_money_transfers(id TEXT PRIMARY KEY,from_reseller_id TEXT REFERENCES resellers(id),to_reseller_id TEXT REFERENCES resellers(id),kind TEXT NOT NULL CHECK(kind IN ('transfer','withdrawal')),amount_cents INTEGER NOT NULL CHECK(amount_cents>0),currency TEXT NOT NULL,method TEXT NOT NULL,payment_status TEXT NOT NULL CHECK(payment_status IN ('paid','not_paid')),status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),comment TEXT NOT NULL,requested_by TEXT NOT NULL REFERENCES operators(id),requested_at TEXT NOT NULL,decided_by TEXT REFERENCES operators(id),decided_at TEXT,posted_at TEXT,revision INTEGER NOT NULL DEFAULT 0,CHECK(from_reseller_id IS NOT NULL OR to_reseller_id IS NOT NULL),CHECK(from_reseller_id IS NULL OR to_reseller_id IS NULL OR from_reseller_id<>to_reseller_id));
CREATE TRIGGER reference_transfer_posted_financials BEFORE UPDATE ON reference_money_transfers WHEN OLD.posted_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'Posted transfers are immutable'); END;
CREATE TRIGGER reference_transfer_no_delete BEFORE DELETE ON reference_money_transfers BEGIN SELECT RAISE(ABORT,'Transfers must be retained'); END;
CREATE TABLE reference_operations(operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL,action TEXT NOT NULL,payload_hash TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(operator_id,request_id));
`;

const USER_FIELDS = ['customer_id','mobile','nationality','address','region','building','cable_tag','landline','line_type','line_id','tenant_name','tenant_phone','note','switch_name','collector_name','device','mac_address','latitude','longitude','own_price','own_price_cents','discount_percent','invoice_due_days'];
const CORE_CREATE = ['name','username','password','plan_id','reseller_id','email','framed_ip','framed_pool'];
const CORE_UPDATE = ['name','password','plan_id','status','framed_ip','framed_pool'];
const TABS = ['overview','info','location','documents','quota','live_graph','invoices','wallet','counters','refills','logs'];
const TRANSFER_METHODS = ['cash','western_union','whish','cheque','discount','maintenance'];
const MAX_MONEY = 1000000000, MAX_BALANCE = 9000000000000;
const DEFAULT_USER = { mobile:'',nationality:'',address:'',region:'',building:'',cable_tag:'',landline:'',line_type:'none',line_id:'',tenant_name:'',tenant_phone:'',note:'',switch_name:'Root',collector_name:'',device:'',mac_address:'',latitude:null,longitude:null,own_price:false,own_price_cents:null,invoice_due_days:1,line_cancelled:false };
const DEFAULT_RESELLER = { dashboard_group_id:'',phone:'',contact_email:'',address:'',permission_group:'reseller',credit_limit_cents:0,discount_percent:0,monthly_account:false,payment_agents:false,skip_transfer_approval:false,no_paid_freetime:false,vlans:[],nas_ips:[] };
const clone = value => structuredClone(value);
function stable(value) { return Array.isArray(value) ? value.map(stable) : value && typeof value==='object' ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])) : value; }
const digest = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

export function createReferenceSubscribers(ctx) {
  const { db,service,check,audit,tx } = ctx;
  if(typeof ctx.operationKey!=='string'||!/^[a-f0-9]{64}$/i.test(ctx.operationKey))throw new Error('Reference operation key is missing or invalid');
  const operationKey=Buffer.from(ctx.operationKey,'hex');
  const operationDigest=value=>createHmac('sha256',operationKey).update('nexus-reference-operations-v1\0').update(JSON.stringify(stable(value))).digest('hex');
  const get = ctx.get ?? ((sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;});
  const all = ctx.all ?? ((sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})));
  const run = ctx.run ?? ((sql,...args)=>db.prepare(sql).run(...args));
  const iso = ctx.iso ?? ((time=Date.now())=>new Date(time).toISOString());
  const randomId = ctx.randomId;
  function fail(status,message){ if(ctx.fail)return ctx.fail(status,message);throw Object.assign(new Error(message),{status}); }
  function object(value,label='Request'){if(!value||typeof value!=='object'||Array.isArray(value))fail(400,`${label} must be an object`);return value;}
  function keys(value,allowed,label='field'){object(value);for(const key of Object.keys(value))if(!allowed.includes(key))fail(400,`Unsupported ${label}: ${key}`);}
  function text(value,label,max=160,empty=false){const invalid=/note|comment|reason|description/i.test(label)?/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/:/[\u0000-\u001f\u007f]/;if(typeof value!=='string'||value.length>max||invalid.test(value)||!empty&&!value.trim())fail(400,`${label} must be printable text, at most ${max} characters`);return value.trim();}
  function id(value,label='ID'){return text(value,label,128);}
  function integer(value,label,min=0,max=MAX_MONEY){if(!Number.isSafeInteger(value)||value<min||value>max)fail(400,`${label} must be an integer between ${min} and ${max}`);return value;}
  function boolean(value,label){if(typeof value!=='boolean')fail(400,`${label} must be true or false`);return value;}
  function choice(value,values,label){if(!values.includes(value))fail(400,`Choose a supported ${label}`);return value;}
  function password(value,label='Password'){if(typeof value!=='string'||value.length<12||value.length>256||/[\u0000-\u001f\u007f]/.test(value))fail(400,`${label} must contain12–256 printable characters`);return value;}
  function email(value){const v=text(value,'Email',254,true).toLowerCase();if(v&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))fail(400,'Enter a valid email address');return v;}
  const currency=()=>get('SELECT currency FROM billing_settings WHERE id=1').currency;
  function currencyValue(value){const current=currency();if(value!==undefined&&value!==current)fail(400,'New ledger entries use the global billing currency; currency conversion is not supported');return current;}
  function actorCheck(actor,admin=false){check(actor,admin);if(typeof actor.id!=='string'||!get('SELECT id FROM operators WHERE id=? AND status=\'active\'',actor.id))fail(401,'Sign in to continue');}
  function scopedSub(actor,subscriberId){actorCheck(actor);const row=get(`SELECT * FROM subscribers WHERE id=?${actor.role==='admin'?'':' AND reseller_id=?'}`,id(subscriberId),...(actor.role==='admin'?[]:[actor.reseller_id]));if(!row)fail(404,'User not found');return row;}
  function scopedCustomer(actor,customerId,{archived=false}={}){actorCheck(actor);const row=get(`SELECT * FROM reference_customers WHERE id=?${archived?'':' AND deleted_at IS NULL'}${actor.role==='admin'?'':' AND reseller_id=?'}`,id(customerId),...(actor.role==='admin'?[]:[actor.reseller_id]));if(!row)fail(404,'Customer not found');return row;}
  function scopedReseller(actor,resellerId){actorCheck(actor);const row=get('SELECT * FROM resellers WHERE id=?',id(resellerId));if(!row||actor.role!=='admin'&&row.id!==actor.reseller_id)fail(404,'Reseller not found');return row;}
  function revision(data,current){if(data.revision===undefined)fail(428,'Load this record before saving; a revision is required');if(integer(data.revision,'Revision',0,Number.MAX_SAFE_INTEGER)!==current)fail(409,'Reload this record; another edit changed it');}
  function profile(subscriberId,row=get('SELECT * FROM reference_subscriber_profiles WHERE subscriber_id=?',subscriberId)){return row?{...row,settings:{...clone(DEFAULT_USER),...JSON.parse(row.settings_json)}}:{subscriber_id:subscriberId,customer_id:null,settings:clone(DEFAULT_USER),revision:0,archived_at:null,archived_by:null,archive_previous_status:null,created_at:null,updated_at:null};}
  function event(actor,sub,type,summary,details={}){run('INSERT INTO reference_user_events VALUES(?,?,?,?,?,?,?,?)',randomId(),sub?.id??null,sub?.reseller_id??null,actor?.id??null,type,summary,JSON.stringify(details),iso());}
  function normalizedUser(actor,data,before=DEFAULT_USER){

    const result={...clone(before)};
    for(const field of USER_FIELDS.filter(field=>!['customer_id','latitude','longitude','own_price','own_price_cents','discount_percent','invoice_due_days'].includes(field)))if(Object.hasOwn(data,field))result[field]=text(data[field],field,field==='note'?2000:field==='address'?500:160,true);
    if(Object.hasOwn(data,'discount_percent'))result.discount_percent=discountBps(data.discount_percent)/100;
    if(Object.hasOwn(data,'line_type'))result.line_type=choice(data.line_type,['none','fiber','dsl'],'line type');
    if(result.line_type==='none'&&(Object.hasOwn(data,'line_type')||Object.hasOwn(data,'line_id')))result.line_id='';
    if(Object.hasOwn(data,'mac_address')&&result.mac_address){const compact=result.mac_address.replace(/[:-]/g,'').toUpperCase();if(!/^[0-9A-F]{12}$/.test(compact))fail(400,'Invalid MAC address. Use AA:BB:CC:DD:EE:FF or leave it blank.');result.mac_address=compact.match(/../g).join(':');}
    for(const [field,min,max] of [['latitude',-90,90],['longitude',-180,180]])if(Object.hasOwn(data,field)){const value=data[field];if(value!==null&&(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max))fail(400,`Invalid ${field}`);result[field]=value;}
    if((result.latitude===null)!==(result.longitude===null))fail(400,'Latitude and longitude must both be set or both cleared');
    if(Object.hasOwn(data,'own_price'))result.own_price=boolean(data.own_price,'Own price');
    if(Object.hasOwn(data,'own_price_cents'))result.own_price_cents=data.own_price_cents===null?null:integer(data.own_price_cents,'Own price in cents');
    if(result.own_price&&result.own_price_cents===null)fail(400,'An enabled own price requires an amount in cents');
    if(Object.hasOwn(data,'invoice_due_days')){
      result.invoice_due_days=integer(data.invoice_due_days,'Invoice due days',0,3650);
      if(result.invoice_due_days!==(before.invoice_due_days??1)&&actor.role!=='admin'&&!ctx.hasGrant?.(actor,'edit_invoice_due_days'))
        fail(403,'Invoice due days permission required');
    }
    return result;
  }
  function ownPricePermission(actor,data,sub,settings,before=DEFAULT_USER){
    const separate=retailEnabled(service,sub.reseller_id);
    if(Object.hasOwn(data,'discount_percent')&&settings.discount_percent!==(before.discount_percent??0)&&!separate)
      fail(400,'Customer discounts require a separate reseller customer invoice');
    if(['own_price','own_price_cents'].some(field=>Object.hasOwn(data,field)&&data[field]!==before[field])){
      if(actor.role!=='admin'&&(!separate||sub.reseller_id!==actor.reseller_id))fail(403,'Only an administrator may change a user invoice price');
      // A retail price must never turn into a wholesale override when the
      // feature is later disabled or the subscriber changes ownership.
      settings.retail_only_price=separateCustomerPrice(service,sub.reseller_id);
    }
  }
  function customerLink(actor,customerId,sub){if(customerId===null||customerId==='')return null;const row=scopedCustomer(actor,customerId);if(row.reseller_id!==sub.reseller_id)fail(400,'A customer may link only users belonging to the same reseller');return row.id;}
  function saveProfile(sub,p,settings,customerId=p.customer_id){const now=iso();run(`INSERT INTO reference_subscriber_profiles(subscriber_id,customer_id,settings_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(subscriber_id) DO UPDATE SET customer_id=excluded.customer_id,settings_json=excluded.settings_json,revision=excluded.revision,updated_at=excluded.updated_at`,sub.id,customerId,JSON.stringify(settings),p.revision+1,p.created_at??now,now);}
  function paginate(items,q){const page=q.page===undefined?1:queryInteger(q.page,'Page',1,1000000),size=q.page_size===undefined?30:queryInteger(q.page_size,'Page size',1,500);return{items:items.slice((page-1)*size,page*size),total:items.length,page,page_size:size};}
  function queryInteger(value,label,min,max){if(typeof value==='string'&&/^\d{1,10}$/.test(value))value=Number(value);return integer(value,label,min,max);}
  function queryObject(query={},extra=[]){if(query instanceof URLSearchParams)query=Object.fromEntries(query);keys(query,['page','page_size','search','search_by','status','reseller_id','service_id','customer_id','line_type','from','to','period','counter_id','include_subresellers','currency','owner_kind','owner_id',...extra],'query field');for(const[field,value]of Object.entries(query)){if(['page','page_size','include_subresellers'].includes(field))continue;text(value,'Query '+field,field==='search'?160:128,true);}if(query.page!==undefined)queryInteger(query.page,'Page',1,1000000);if(query.page_size!==undefined)queryInteger(query.page_size,'Page size',1,500);if(query.include_subresellers!==undefined&&![true,false,'true','false'].includes(query.include_subresellers))fail(400,'Include sub-resellers must be true or false');return query;}
  function inScopeFilter(actor,resellerId,query){if(!query.reseller_id)return true;id(query.reseller_id);if(actor.role!=='admin'&&query.reseller_id!==actor.reseller_id)fail(404,'Reseller not found');if(query.include_subresellers===true||query.include_subresellers==='true'){if(actor.role!=='admin')fail(403,'Including sub-resellers requires administrator access');return descendants(query.reseller_id).has(resellerId);}return resellerId===query.reseller_id;}
  function descendants(resellerId){if(!get('SELECT id FROM resellers WHERE id=?',resellerId))fail(404,'Reseller not found');const found=new Set([resellerId]),rows=all('SELECT reseller_id,parent_reseller_id FROM reference_reseller_profiles');for(let depth=0;depth<64;depth++){let added=false;for(const row of rows)if(found.has(row.parent_reseller_id)&&!found.has(row.reseller_id)){found.add(row.reseller_id);added=true;}if(!added)return found;}fail(400,'Reseller hierarchy exceeds its supported depth');}
  function dateRange(q){const end=new Date().toISOString().slice(0,10),start=new Date(Date.parse(end+'T00:00:00Z')-29*86400000).toISOString().slice(0,10);const from=q.from??start,to=q.to??end;for(const value of[from,to])if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)fail(400,'Use valid YYYY-MM-DD report dates');const span=Date.parse(to)-Date.parse(from);if(span<0||span>366*86400000)fail(400,'Report range must cover at most366 days');return{from,to,start:from+'T00:00:00.000Z',end:new Date(Date.parse(to+'T00:00:00Z')+86400000).toISOString(),timezone:'UTC'};}
  function operation(actor,requestId,action,payload,work){actorCheck(actor);if(typeof requestId!=='string'||!/^[A-Za-z0-9_-]{8,128}$/.test(requestId))fail(400,'A request_id of8–128 letters, digits, dash or underscore is required');const hash=operationDigest({operator_id:actor.id,action,body:payload});return tx(()=>{const old=get('SELECT * FROM reference_operations WHERE operator_id=? AND request_id=?',actor.id,requestId);if(old){if(old.action!==action||old.payload_hash!==hash)fail(409,'This request_id was already used for a different operation');return JSON.parse(old.result_json);}const result=work();const encoded=JSON.stringify(result);if(Buffer.byteLength(encoded)>2*1024*1024)fail(413,'Operation result exceeds its bound');run('INSERT INTO reference_operations VALUES(?,?,?,?,?,?)',actor.id,requestId,action,hash,encoded,iso());return result;});}
  function ownPrice(sub,effective,settings=profile(sub.id).settings){
    const override=settings.own_price&&!settings.retail_only_price&&!separateCustomerPrice(service,sub.reseller_id);
    const price=override?integer(settings.own_price_cents,'Own price in cents'):integer(effective.price_cents,'Price in cents');
    return {...effective,price_cents:price,currency:currency()};
  }
  function userRow(actor,core,balances=retail.summaries(actor,core.id),cycle=service.invoiceCycleSettings(),batch=null){
    const retailActive=retailEnabled(service,core.reseller_id,cycle);
    const customerBalance=balances.get(core.id)??{customer_outstanding_by_currency:[],unpaid_customer_invoices:0,customer_overdue_days:0};
    const p=batch?profile(core.id,batch.profile.get(core.id)??null):profile(core.id);
    const customer=p.customer_id?(batch?batch.customer.get(p.customer_id):get('SELECT id,name,portal_login FROM reference_customers WHERE id=?',p.customer_id)):null;
    const pending=batch?(batch.pending.get(core.id)??[]):all("SELECT kind,amount_cents,currency,created_at FROM invoices WHERE subscriber_id=? AND status='pending'",core.id);
    return{...core,...p.settings,customer_id:p.customer_id,customer_name:customer?.name??null,customer_login:customer?.portal_login??null,revision:p.revision,archived_at:p.archived_at,metadata_updated_at:p.updated_at,line_cancelled:!!p.settings.line_cancelled,mac_binding_active:false,own_price_editable:!actor.read_only&&(actor.role==='admin'||retailActive),discount_percent:p.settings.discount_percent??0,discount_supported:retailActive,...customerBalance,pending_refill:pending.some(row=>row.kind==='refill'),outstanding_by_currency:groupAmounts(pending),wallet:batch?(batch.wallets.get(core.id)??[]):walletSummary('subscriber',core.id),overdue_days:pending.reduce((max,row)=>Math.max(max,Math.max(0,Math.floor((Date.now()-Date.parse(row.created_at))/86400000)-p.settings.invoice_due_days)),customerBalance.customer_overdue_days)};
  }
  function groupAmounts(rows){const totals=new Map();for(const row of rows)totals.set(row.currency,(totals.get(row.currency)??0)+row.amount_cents);return[...totals].sort(([a],[b])=>a.localeCompare(b)).map(([currency,amount_cents])=>({currency,amount_cents}));}
  function walletSummary(kind,ownerId){return all(`SELECT a.currency,COALESCE(SUM(e.amount_cents),0) balance_cents FROM reference_wallet_accounts a LEFT JOIN reference_wallet_entries e ON e.account_id=a.id WHERE a.owner_kind=? AND a.owner_id=? GROUP BY a.id ORDER BY a.currency`,kind,ownerId);}
  const capabilities={password_read:false,document_content_upload:false,portal_authentication:false,arbitrary_radius_attributes:false,mac_binding:false,ping:false,manual_fup_reset:false,manual_monthly_reset:false,refund:false,custom_first_expiry:false,discount:false,monthly_anchor:false,external_money_delivery:false,hourly_usage_history:false,live_traffic_stream:false,authentication_reply_history:false,own_price:true};
  const api={referenceInvoicePrice:ownPrice,referenceAccessAllowed(sub,
    row=get('SELECT archived_at,settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',sub.id)){
    // A missing joined profile has null fields. Keep the profile parser's
    // truthiness and errors without cloning all defaults for every session.
    const settings=row?.settings_json==null?null:JSON.parse(row.settings_json);
    return !row?.archived_at&&!settings?.line_cancelled;
  }};
  const retail=createRetailInvoices({db,get,all,run,service,fail,audit,iso,randomId,scopedSub,operation,keys,text,integer});
  api.issueRetailInvoice=retail.issue;
  api.retailTerms=(sub,plan,terms)=>retailEnabled(service,sub.reseller_id)
    ?retailTerms(service,sub,plan,terms,profile(sub.id).settings):terms;
  api.listUsers=(actor,query={}, {exportAll=false,directory=false}={})=>{
    actorCheck(actor);const q=queryObject(query),search=(q.search??'').toLowerCase();
    const statuses=['all','online','offline','active','inactive','stopped','expired','expiring_soon','new_this_month','schedule_renew','archived','top_daily','top_monthly','pending_refill','no_pending_refill','has_freetime','has_static_ip','monthly_fup','overdue','owes_money','line_cancelled'];
    const searchFields=['username','name','address','mobile','reseller','service','fup_level','nas_port','ip','mac_address','last_activity','expiry','switch_name','created_at','device','price','balance','overdue_days','building','note','customer'];
    const status=choice(q.status??'all',statuses,'user status filter'),field=choice(q.search_by??'username',searchFields,'search field');
    if(q.reseller_id)scopedReseller(actor,q.reseller_id);if(q.line_type!==undefined)choice(q.line_type,['all','none','fiber','dsl'],'line filter');
    const global=directory&&ctx.allUsersDirectory?.(actor)===true;
    const balances=retail.summaries(actor,null,global),cycle=service.invoiceCycleSettings();
    const scope=service.displaySubscribers?service.displaySubscribers(actor,Date.now(),null,global):service.listSubscribers(actor);
    if(scope.length>50000)fail(413,'This user scope exceeds the supported list bound');
    // Use only the already-authorized subscriber IDs. The two partial invoice
    // indexes are specific to different invoice kinds, so scanning pending
    // invoices once avoids a whole-table scan for each subscriber.
    const ids=JSON.stringify(scope.map(row=>row.id));
    function grouped(sql){
      const map=new Map();
      for(const {subscriber_id,...record} of db.prepare(sql).iterate(ids)){
        if(!map.has(subscriber_id))map.set(subscriber_id,[]);
        map.get(subscriber_id).push(record);
      }
      return map;
    }
    const batch={
      pending:grouped(`SELECT subscriber_id,kind,amount_cents,currency,created_at FROM invoices
        WHERE status='pending' AND subscriber_id IN (SELECT value FROM json_each(?))`),
      wallets:grouped(`SELECT a.owner_id subscriber_id,a.currency,COALESCE(SUM(e.amount_cents),0) balance_cents
        FROM reference_wallet_accounts a LEFT JOIN reference_wallet_entries e ON e.account_id=a.id
        WHERE a.owner_kind='subscriber' AND a.owner_id IN (SELECT value FROM json_each(?))
        GROUP BY a.id ORDER BY a.currency`),
      profile:db.prepare('SELECT * FROM reference_subscriber_profiles WHERE subscriber_id=?'),
      customer:db.prepare('SELECT name,portal_login FROM reference_customers WHERE id=?')
    };
    const latest=db.prepare('SELECT last_seen FROM sessions WHERE subscriber_id=? ORDER BY last_seen DESC LIMIT 1');
    const uptime=db.prepare(`SELECT t.session_time,t.last_seen,t.started_at FROM sessions t JOIN accounting_admissions a ON a.session_id=t.id
      JOIN nas n ON n.id=t.nas_id AND n.deleted_at IS NULL WHERE t.subscriber_id=? AND t.ended_at IS NULL
      AND t.last_seen>? AND t.last_seen<=? ORDER BY t.last_seen DESC,t.id DESC LIMIT 1`);
    const measured=Date.now(),cutoff=iso(measured-180000),stamp=iso(measured);
    const usage=db.prepare('SELECT chargeable_bytes FROM policy_monthly_usage WHERE subscriber_id=? AND month=?');
    const price=db.prepare('SELECT price_cents FROM reseller_services WHERE reseller_id=? AND plan_id=?');
    const plans=new Map(),months=new Map(),instant=new Date();
    function listPlan(planId){
      if(plans.has(planId))return plans.get(planId);
      const plan=get('SELECT service_settings_json,price_cents FROM plans WHERE id=?',planId);
      const settings=plan.service_settings_json?JSON.parse(plan.service_settings_json):null;
      const zone=settings?.billing?.timezone||settings?.quota?.timezone||ctx.timezone||get('SELECT daily_reset_timezone FROM billing_settings WHERE id=1').daily_reset_timezone;
      if(!months.has(zone))months.set(zone,new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit'}).format(instant));
      const policy=status==='has_freetime'?get('SELECT settings_json FROM plan_policies WHERE plan_id=?',planId):null;
      const value={price_cents:plan.price_cents,month:months.get(zone),free:!!(policy&&JSON.parse(policy.settings_json).free_time?.enabled)};
      plans.set(planId,value);
      return value;
    }
    const usernames=resellerUsernames(db,actor,global);
    const scheduled=scheduledRows(db);
    let rows=scope.map(core=>{
      const row=userRow(actor,core,balances,cycle,batch),last=latest.get(core.id),plan=listPlan(core.plan_id);
      Object.assign(row,scheduled.get(core.id));
      row.reseller_username=usernames.get(core.reseller_id)??null;
      const monthly=usage.get(core.id,plan.month)?.chargeable_bytes??0;
      const resellerPrice=core.reseller_id?price.get(core.reseller_id,core.plan_id)?.price_cents:null;
      return{...row,price_cents:row.own_price?row.own_price_cents:row.discount_supported?plan.price_cents:resellerPrice??plan.price_cents,last_activity:last?.last_seen??null,uptime_seconds:core.online?uptimeSnapshot(uptime.get(core.id,cutoff,stamp),measured).uptime_seconds:0,nas_port:null,monthly_recorded_bytes:monthly};
    });
    rows=rows.filter(row=>{
      if(status==='archived'?!row.archived_at:!!row.archived_at)return false;
      if(!inScopeFilter(actor,row.reseller_id,q)||q.service_id&&row.plan_id!==q.service_id||q.customer_id&&row.customer_id!==q.customer_id||q.line_type&&q.line_type!=='all'&&row.line_type!==q.line_type)return false;
      const flags={online:row.online,offline:row.active&&!row.online,active:row.active,inactive:row.inactive,stopped:row.stopped,expired:row.expired,expiring_soon:row.expiring_soon,new_this_month:row.new_this_month,schedule_renew:!!row.scheduled_count,pending_refill:row.pending_refill,no_pending_refill:!row.pending_refill,has_static_ip:!!(row.configured_framed_ip||row.leased_framed_ip),monthly_fup:row.monthly_fup,overdue:row.overdue_days>0,owes_money:row.unpaid_customer_invoices>0||row.outstanding_by_currency.some(x=>x.amount_cents>0),line_cancelled:row.line_cancelled,has_freetime:false};
      if(status==='has_freetime')flags.has_freetime=listPlan(row.plan_id).free;
      if(Object.hasOwn(flags,status)&&!flags[status])return false;
      const values={reseller:[row.reseller_username,row.reseller_name].filter(Boolean).join(' '),service:row.plan_name,ip:row.framed_ip,expiry:row.valid_until,price:row.price_cents,balance:JSON.stringify(row.wallet),customer:row.customer_name};
      return!search||String(Object.hasOwn(values,field)?values[field]??'':row[field]??'').toLowerCase().includes(search);
    });
    if(status==='top_daily')rows.sort((a,b)=>b.used_bytes-a.used_bytes||a.username.localeCompare(b.username));
    if(status==='top_monthly')rows.sort((a,b)=>b.monthly_recorded_bytes-a.monthly_recorded_bytes||a.username.localeCompare(b.username));
    return{...(exportAll?{items:rows,total:rows.length,page:1,page_size:rows.length}:paginate(rows,q)),capabilities:{...capabilities,own_price:actor.role==='admin'},monthly_sort_basis:'Recorded current billing-calendar-month usage only.'};
  };
  const directory=createSubscriberDirectory(ctx,{actorCheck,keys,defaults:DEFAULT_USER,full:api.listUsers});
  api.createUser=(actor,data)=>{
    actorCheck(actor);if(ctx.purchaseServiceInvoice)ctx.purchaseServiceInvoice({actor,authorize_only:true});keys(data,[...CORE_CREATE,...USER_FIELDS,'request_id','quote_token']);const settings=normalizedUser(actor,data);
    const work=()=>{
      const core=service.createSubscriber(actor,Object.fromEntries(CORE_CREATE.filter(key=>Object.hasOwn(data,key)).map(key=>[key,data[key]])));
      const sub=scopedSub(actor,core.id),customerId=Object.hasOwn(data,'customer_id')?customerLink(actor,data.customer_id,sub):null;
      ownPricePermission(actor,data,sub,settings);
      saveProfile(sub,profile(sub.id),settings,customerId);
      const invoice=get('SELECT * FROM invoices WHERE subscriber_id=? AND kind=\'service\' AND status=\'pending\'',sub.id);
      if(invoice){
        const initial=initialServiceAmount(service,sub,invoice,settings);
        const previousTerms=invoice.billing_terms_json;
        initialRetailTerms(invoice,settings);
        if(initial!==invoice.amount_cents||invoice.billing_terms_json!==previousTerms){
          run('UPDATE invoices SET amount_cents=?,billing_terms_json=? WHERE id=? AND status=\'pending\'',initial,invoice.billing_terms_json,invoice.id);
          invoice.amount_cents=initial;
        }
      }
      const purchase=ctx.purchaseServiceInvoice?ctx.purchaseServiceInvoice({actor,sub,invoice,mode:'create',quote_token:data.quote_token,request_id:data.request_id}):null;
      event(actor,sub,'created',purchase?.payment_mode==='reseller_wallet'?'User created and prepaid service purchased from the assigned reseller wallet':'User created with an unpaid prepaid invoice');return {...api.getUser(actor,sub.id),...(purchase?{purchase}:{})};
    };
    return Object.hasOwn(data,'request_id')?operation(actor,data.request_id,'create-user',data,work):tx(work);
  };
  const corrections=subscriberCorrections(ctx,{get,run,fail,keys,text,ownPrice,operationDigest});
  // Paid assignments belong to the individual admin editor. A bulk row or
  // an ordinary subscriber update cannot opt into this billing exception.
  function profilePlan(actor,sub,data){
    if(!Object.hasOwn(data,'profile_plan'))return false;
    if(actor.read_only||!ctx.hasGrant?.(actor,'manage_subscriber_plans')&&!get(`SELECT 1 FROM operators o
      WHERE o.id=? AND o.role='admin' AND o.status='active'
      AND NOT EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)`,actor.id))
      fail(403,'Only full administrators may assign a service plan directly');
    const expected=data.profile_plan;
    keys(expected,['expected_reseller_id','expected_valid_until','expected_plan_id']);
    if(expected.expected_reseller_id!==sub.reseller_id||expected.expected_valid_until!==sub.valid_until||
      expected.expected_plan_id!==sub.plan_id)fail(409,'The service, reseller or expiry changed. Reload this subscriber.');
    return id(data.plan_id,'Service plan')!==sub.plan_id;
  }
  api.updateUser=(actor,subscriberId,data,{summaryOnly=false}={})=>{
    if(actor?.read_only)fail(403,'This account is read-only');
    actor=service.authorizeApi?.(actor,'PATCH','/api/reference/users/'+encodeURIComponent(id(subscriberId)))??actor;
    const guarded=Object.hasOwn(object(data),'expected_username');
    keys(data,guarded?['revision','expected_username','password']:[...CORE_UPDATE,...USER_FIELDS,'email','revision','username','original_username','admin_correction','profile_plan']);
    return tx(()=>{
      const sub=scopedSub(actor,subscriberId),p=profile(sub.id);revision(data,p.revision);
      if(guarded){
        text(data.expected_username,'Expected username',128);
        if(data.expected_username!==sub.username)fail(409,'The username changed. Reload the subscriber list');
        if(p.archived_at||p.settings.line_cancelled)fail(409,'Restore the archived or cancelled line before setting a PPP password');
        if(typeof data.password!=='string'||!data.password.trim())fail(400,'Enter a new PPP password');
        service.updateSubscriber(actor,sub.id,{password:data.password},{returnDetails:false});
        if(p.created_at)run('UPDATE reference_subscriber_profiles SET revision=revision+1,updated_at=? WHERE subscriber_id=?',iso(),sub.id);
        else saveProfile(sub,p,p.settings);
        event(actor,sub,'updated','PPP password changed');
        const user={id:sub.id,username:sub.username,revision:p.revision+1,provisioning_required:false};
        return{user,revision:user.revision};
      }
      if(p.archived_at)fail(409,'Restore this archived subscriber before editing');
      if(p.settings.line_cancelled&&(data.status==='active'||data.password||Object.hasOwn(data,'username')))
        fail(409,'Restore the cancelled line before changing access');
      if(Object.hasOwn(data,'original_username')&&data.original_username!==sub.username)
        fail(409,'Username changed. Reload the subscriber');
      let rename=null;
      if(Object.hasOwn(data,'username')){
        if(actor.read_only||actor.role!=='admin'&&(!ctx.hasGrant?.(actor,'rename_users')||actor.reseller_id!==sub.reseller_id))fail(403,'Rename Users permission is required');
        if(!Object.hasOwn(data,'original_username'))fail(400,'The original username is required');
        rename=createRenameGuard(ctx,get,fail)(actor,sub,data.username);
      }
      if(Object.hasOwn(data,'mac_address')&&get('SELECT 1 FROM reference_mac_bindings WHERE subscriber_id=? AND mac_address IS NOT NULL',sub.id))
        fail(409,'This MAC is bound to the subscriber. Use the individual MAC controls.');
      if(typeof data.line_id==='string'&&data.line_id.trim()&&(data.line_type??p.settings.line_type)==='none')fail(400,'Choose a line type before entering a line ID');
      const assigning=profilePlan(actor,sub,data);
      const correction=corrections.prepare(actor,sub,p,data),target=correction?.target??sub;
      const settings=normalizedUser(actor,data,p.settings),customerId=Object.hasOwn(data,'customer_id')?customerLink(actor,data.customer_id,target):p.customer_id;
      ownPricePermission(actor,data,target,settings,p.settings);
      if(correction){
        const preview=corrections.review(actor,sub,p,correction,settings,customerId);
        if(preview)return {correction_preview:preview};
      }
      saveProfile(sub,p,settings,customerId);
      if(rename)writeSingleRename(ctx,run,fail,actor,sub,rename);
      const patch=Object.fromEntries(CORE_UPDATE.filter(key=>Object.hasOwn(data,key)&&!(key==='password'&&data[key]==='')).map(key=>[key,data[key]]));
      if(Object.keys(patch).length)service.updateSubscriber(actor,sub.id,patch,{
        returnDetails:false,adminPlanAssignment:assigning||correction?.changingPlan===true
      });
      if(Object.hasOwn(data,'email'))run('UPDATE subscribers SET email=? WHERE id=?',email(data.email)||null,sub.id);
      const changed_fields=Object.keys(data).filter(key=>!['password','revision','username','original_username','profile_plan'].includes(key));
      if(changed_fields.length||data.password)event(actor,target,'updated','User details updated',{changed_fields});
      if(correction&&!correction.changingPlan)service.reconcile([sub.id]);
      if(summaryOnly)return {id:sub.id};
      return api.getUser(actor,sub.id);
    });
  };
  api.archiveUser=(actor,subscriberId,data={})=>{
    keys(data,['revision','reason']);return tx(()=>{
      const sub=scopedSub(actor,subscriberId),p=profile(sub.id);revision(data,p.revision);if(p.archived_at)fail(409,'User is already archived');
      saveProfile(sub,p,p.settings);run('UPDATE reference_subscriber_profiles SET archived_at=?,archived_by=?,archive_previous_status=? WHERE subscriber_id=?',iso(),actor.id,sub.status,sub.id);
      service.updateSubscriber(actor,sub.id,{status:'suspended'});event(actor,sub,'archived','User archived',{reason:text(data.reason??'','Reason',500,true)});return api.getUser(actor,sub.id);
    });
  };
  api.restoreUser=(actor,subscriberId,data={})=>{
    keys(data,['revision']);return tx(()=>{const sub=scopedSub(actor,subscriberId),p=profile(sub.id);revision(data,p.revision);if(!p.archived_at)fail(409,'User is not archived');
      run('UPDATE reference_subscriber_profiles SET archived_at=NULL,archived_by=NULL,archive_previous_status=NULL,revision=revision+1,updated_at=? WHERE subscriber_id=?',iso(),sub.id);
      if(!p.settings.line_cancelled)service.updateSubscriber(actor,sub.id,{status:p.archive_previous_status??'suspended'});
      event(actor,sub,'restored','User restored; prepaid expiry and invoice history retained');return api.getUser(actor,sub.id);});
  };
  api.userDocuments=(actor,subscriberId)=>{const sub=scopedSub(actor,subscriberId);return{items:all('SELECT * FROM reference_user_documents WHERE subscriber_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id',sub.id).map(row=>({id:row.id,kind:row.kind,...JSON.parse(row.metadata_json),revision:row.revision,created_at:row.created_at,updated_at:row.updated_at})),content_storage_supported:false};};
  function documentData(data,before={}){
    keys(data,['kind','filename','media_type','size_bytes','sha256','note','document_mode','document_type','revision']);const m={...before,...data};
    const kind=choice(m.kind,['id_front','id_back','residence','connection'],'document kind'),filename=text(m.filename,'Filename',160);if(/[\\/]|^\./.test(filename))fail(400,'Filename must be a simple metadata label, not a path');
    const metadata={filename,media_type:choice(m.media_type,['image/jpeg','image/png','application/pdf'],'document media type'),size_bytes:integer(m.size_bytes,'Document size',0,10*1024*1024),sha256:m.sha256?text(m.sha256,'Document SHA256',64):null,note:text(m.note??'','Document note',1000,true),document_mode:choice(m.document_mode??'individual',['individual','company'],'document mode'),document_type:text(m.document_type??'','Document type',80,true)};
    if(metadata.sha256&&!/^[a-f0-9]{64}$/.test(metadata.sha256))fail(400,'Document checksum must be64 lowercase hexadecimal characters');return{kind,metadata};
  }
  api.createUserDocument=(actor,subscriberId,data)=>tx(()=>{const sub=scopedSub(actor,subscriberId),d=documentData(data),documentId=randomId(),now=iso();if(get('SELECT COUNT(*) n FROM reference_user_documents WHERE subscriber_id=? AND deleted_at IS NULL',sub.id).n>=32)fail(409,'A user may have at most32 document metadata records');run('INSERT INTO reference_user_documents VALUES(?,?,?,?,?,?,?,NULL)',documentId,sub.id,d.kind,JSON.stringify(d.metadata),0,now,now);event(actor,sub,'document','Document metadata added; no file content stored');return api.userDocuments(actor,sub.id).items.find(row=>row.id===documentId);});
  api.updateUserDocument=(actor,subscriberId,documentId,data)=>tx(()=>{const sub=scopedSub(actor,subscriberId),before=get('SELECT * FROM reference_user_documents WHERE id=? AND subscriber_id=? AND deleted_at IS NULL',id(documentId),sub.id);if(!before)fail(404,'Document metadata not found');revision(data,before.revision);const d=documentData(data,{kind:before.kind,...JSON.parse(before.metadata_json)});run('UPDATE reference_user_documents SET kind=?,metadata_json=?,revision=revision+1,updated_at=? WHERE id=?',d.kind,JSON.stringify(d.metadata),iso(),before.id);event(actor,sub,'document','Document metadata updated');return api.userDocuments(actor,sub.id).items.find(row=>row.id===before.id);});
  api.deleteUserDocument=(actor,subscriberId,documentId,data)=>tx(()=>{keys(data,['revision']);const sub=scopedSub(actor,subscriberId),before=get('SELECT * FROM reference_user_documents WHERE id=? AND subscriber_id=? AND deleted_at IS NULL',id(documentId),sub.id);if(!before)fail(404,'Document metadata not found');revision(data,before.revision);run('UPDATE reference_user_documents SET deleted_at=?,updated_at=?,revision=revision+1 WHERE id=?',iso(),iso(),before.id);event(actor,sub,'document','Document metadata archived');return{archived:true};});
  api.createLineRequest=(actor,subscriberId,data)=>tx(()=>{keys(data,['reason']);const sub=scopedSub(actor,subscriberId),p=profile(sub.id);if(p.settings.line_cancelled)fail(409,'Line is already marked cancelled');if(get('SELECT id FROM reference_line_requests WHERE subscriber_id=? AND status=\'pending\'',sub.id))fail(409,'A pending cancellation request already exists');const requestId=randomId();run('INSERT INTO reference_line_requests VALUES(?,?,?,?,?,?,?,?,?)',requestId,sub.id,text(data.reason,'Reason',1000),'pending',0,actor.id,iso(),null,null);event(actor,sub,'line_request','Line cancellation requested');return get('SELECT * FROM reference_line_requests WHERE id=?',requestId);});
  api.decideLineRequest=(actor,requestId,decision,data)=>tx(()=>{keys(data,['revision']);const request=get('SELECT * FROM reference_line_requests WHERE id=?',id(requestId));if(!request)fail(404,'Line request not found');const sub=scopedSub(actor,request.subscriber_id);revision(data,request.revision);if(request.status!=='pending')fail(409,'This line request has already been decided');choice(decision,['approve','reject','withdraw'],'line request decision');if(decision!=='withdraw')actorCheck(actor,!ctx.hasGrant?.(actor,'manage_line_requests'));const status={approve:'approved',reject:'rejected',withdraw:'withdrawn'}[decision];run('UPDATE reference_line_requests SET status=?,revision=revision+1,decided_by=?,decided_at=? WHERE id=?',status,actor.id,iso(),request.id);if(decision==='approve'){const p=profile(sub.id);saveProfile(sub,p,{...p.settings,line_cancelled:true});service.updateSubscriber(actor,sub.id,{status:'suspended'});}event(actor,sub,'line_request',`Line request ${status}`);return get('SELECT * FROM reference_line_requests WHERE id=?',request.id);});
  api.listLineRequests=(actor,query={})=>{actorCheck(actor);const q=queryObject(query),status=choice(q.status??'all',['all','pending','approved','rejected','withdrawn'],'line request status');let rows=all(`SELECT r.*,s.username,s.name,s.reseller_id,p.name reseller_name FROM reference_line_requests r JOIN subscribers s ON s.id=r.subscriber_id LEFT JOIN resellers p ON p.id=s.reseller_id${actor.role==='admin'?'':' WHERE s.reseller_id=?'} ORDER BY requested_at DESC,r.id`,...(actor.role==='admin'?[]:[actor.reseller_id]));rows=rows.filter(row=>(status==='all'||row.status===status)&&inScopeFilter(actor,row.reseller_id,q)&&(!q.search||`${row.username} ${row.name}`.toLowerCase().includes(q.search.toLowerCase())));return paginate(rows,q);};
  const bulkProfiles=createBulkProfiles({ctx,get,run,operation,profile,saveProfile,revision,event,keys,text,email,normalizedUser,fail});
  function migrateNew(actor,data){
    actorCheck(actor,true);
    ctx.purchaseServiceInvoice?.({actor,authorize_only:true});
    if(actor.read_only||actor.admin_view||actor.role!=='admin'||!get("SELECT 1 FROM operators WHERE id=? AND role='admin' AND status='active'",actor.id))fail(403,'Full administrator access required');
    const work=()=>{
      const items=data.rows.map((row,index)=>{
        try{
          const {expiry_serial:v,status,password:secret,...fields}=row;
          if(secret!==undefined&&(data.dry_run||typeof secret!=='string'||!secret.trim()||secret.length>256||/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(secret)))fail(400,'Invalid PPP password cell');
          keys(fields,['username','name','plan_id','reseller_id','address','mobile','note','switch_name','region','building','nationality','collector_name','cable_tag','tenant_name','tenant_phone','mac_address']);
          if(!Number.isFinite(v)||v<61||v>=2958466)fail(400,'A valid Excel expiry is required for migration');
          choice(status,['active','suspended'],'account status');
          const d=new Date(Math.round((v-25569)*86400000));
          const valid_until=new Date(localToInstant({year:d.getUTCFullYear(),month:d.getUTCMonth()+1,day:d.getUTCDate(),hour:d.getUTCHours(),minute:d.getUTCMinutes(),second:d.getUTCSeconds(),millisecond:d.getUTCMilliseconds()},'Asia/Beirut')).toISOString();
          if(get('SELECT 1 FROM subscribers WHERE username=? COLLATE NOCASE',fields.username))fail(409,'Username already exists');
          const settings=normalizedUser(actor,fields);
          const core=service.createSubscriber(actor,{...fields,password:secret},{valid_until,status});
          const sub=scopedSub(actor,core.id);
          saveProfile(sub,profile(sub.id),settings,null);
          event(actor,sub,'created','Excel migration without billing · '+valid_until);
          return {username:sub.username,valid_until:sub.valid_until,status:sub.status,...(secret!==undefined?{id:sub.id,configured:true}:{})};
        }catch(error){if(error.status>=400&&error.status<500)error.message='Row '+(index+1)+' — '+error.message;throw error;}
      });
      return {items,total:items.length,mode:data.mode,dry_run:data.dry_run,atomic:true};
    };
    const hasSecrets=data.rows.some(row=>Object.hasOwn(row,'password'));
    if((data.dry_run&&hasSecrets)||((data.dry_run||!hasSecrets)&&(data.proof!==undefined||data.personal_copy!==undefined)))fail(400,'Password setup requires a confirmed migration');
    if(!data.dry_run){
      if(hasSecrets){
        if(!data.proof||!ctx.verifyPppAdmin)fail(403,'Confirm your dashboard password');
        ctx.verifyPppAdmin(actor,data.proof);
      }
      const {proof,...payload}=data;
      const result=operation(actor,data.request_id,'migrate-new',payload,work);
      if(data.personal_copy===true)result.copy_contexts=result.items.filter(item=>item.configured).map(({id})=>createHmac('sha256',operationKey)
        .update('nexus-personal-copy-v1\0').update(JSON.stringify([actor.id,'subscriber',id])).digest('hex'));
      return result;
    }
    const rollback=Symbol('preview');let result;
    try{tx(()=>{result=work();throw rollback})}catch(error){if(error!==rollback)throw error}
    if(get('SELECT enabled FROM reference_totp WHERE operator_id=?',actor.id)?.enabled)result.requires_code=true;
    return result;
  }
  function listUsersImport(actor,data){
    if(actor.role!=='admin'||actor.read_only)fail(403,'Full administrator access required');
    const fields=['name','address','mobile','note','switch_name','region','building','nationality','collector_name','cable_tag','tenant_name','tenant_phone','mac_address','plan_id','reseller_id','status','expiry_serial'];
    const label=(key,v)=>key==='plan_id'?get('SELECT name FROM plans WHERE id=?',v)?.name:
      key==='reseller_id'?(v?get('SELECT name FROM resellers WHERE id=?',v)?.name:'Direct'):v;
    function process(row){
      keys(row,['id','original_username','revision','expected','patch']);
      keys(row.expected,['plan_id','reseller_id','valid_until','status']);
      keys(row.patch,fields);
      const sub=scopedSub(actor,row.id),p=profile(row.id);
      if(row.original_username!==sub.username||['plan_id','reseller_id','valid_until','status'].some(k=>row.expected[k]!==sub[k]))
        fail(409,'Account changed since upload. Check the workbook again.');
      revision(row,p.revision);
      if(p.archived_at||p.settings.line_cancelled)fail(409,'Archived or cancelled account');
      const patch={revision:row.revision,original_username:sub.username},changes=[];
      const expected={expected_plan_id:sub.plan_id,expected_reseller_id:sub.reseller_id,expected_valid_until:sub.valid_until};
      for(const [field,input] of Object.entries(row.patch)){
        if(input==null||String(input).trim()==='')continue;
        let key=field,v=input;
        if(field==='expiry_serial'){
          if(!Number.isFinite(v)||v<61||v>=2958466)fail(400,'Invalid Excel expiry');
          const d=new Date(Math.round((v-25569)*86400000));
          key='valid_until';
          v=new Date(localToInstant({year:d.getUTCFullYear(),month:d.getUTCMonth()+1,day:d.getUTCDate(),hour:d.getUTCHours(),minute:d.getUTCMinutes(),second:d.getUTCSeconds(),millisecond:d.getUTCMilliseconds()},'Asia/Beirut')).toISOString();
        }
        const before=['name','plan_id','reseller_id','valid_until','status'].includes(key)?sub[key]:p.settings[key];
        if(before===v)continue;
        if(key==='reseller_id'||key==='valid_until'){
          patch.admin_correction??={...expected};patch.admin_correction[key]=v;
        }else{
          patch[key]=v;
          if(key==='plan_id')patch.profile_plan=expected;
        }
        changes.push({field:key,before:label(key,before),after:label(key,v)});
      }
      if(changes.length){
        const pending=()=>get("SELECT amount_cents,currency FROM invoices WHERE subscriber_id=? AND status='pending' AND kind='service'",sub.id);
        const oldInvoice=pending();
        const recharge=patch.plan_id&&get('SELECT 1 FROM auto_recharge WHERE subscriber_id=? AND enabled=1',sub.id);
        api.updateUser(actor,sub.id,patch,{summaryOnly:true});
        const newInvoice=pending();
        const amount=i=>i?i.currency+' '+(i.amount_cents/100).toFixed(2):'—';
        if(amount(oldInvoice)!==amount(newInvoice))changes.push({field:'Pending invoice',before:amount(oldInvoice),after:amount(newInvoice)});
        if(recharge)changes.push({field:'Scheduled renewal',before:'Enabled',after:'Cancelled'});
      }
      return data.dry_run?{id:sub.id,changes}:{id:sub.id};
    }
    function work(){
      const seen=new Set();
      const items=data.rows.map((row,index)=>{
        if(seen.has(row.id))fail(400,'Duplicate subscriber');
        seen.add(row.id);
        try{return tx(()=>process(row))}
        catch(error){
          if(data.dry_run&&[400,403,404,409].includes(error.status))return {id:row.id,conflict:error.message};
          error.row_index=index;throw error;
        }
      });
      return {items,total:items.length,atomic:true,dry_run:data.dry_run,mode:data.mode};
    }
    if(!data.dry_run)return operation(actor,data.request_id,'listusers-import',data,work);
    const rollback=Symbol('preview');let result;
    try{tx(()=>{result=work();throw rollback})}catch(error){if(error!==rollback)throw error}
    return result;
  }
  api.bulkUsers=(actor,data)=>{
    actorCheck(actor);keys(data,['mode','dry_run','request_id','rows',...(data.mode==='migrate-new'?['proof','personal_copy']:[]),...(ctx.purchaseBulkUsers?['batch_quote_token']:[])]);choice(data.mode,['create','update','profile','listusers','migrate-new'],'bulk mode');boolean(data.dry_run,'Dry run');if(!Array.isArray(data.rows)||data.rows.length<1||data.rows.length>100||Buffer.byteLength(JSON.stringify(data))>1024*1024)fail(400,'Supply1–100 bounded bulk rows');
    if(data.mode==='migrate-new')return migrateNew(actor,data);
    if(data.mode==='listusers')return listUsersImport(actor,data);
    if(data.mode==='profile')return bulkProfiles(actor,data);
    const seen=new Set();for(const row of data.rows){object(row,'Bulk row');const identity=data.mode==='create'?row.username:row.id;if(typeof identity!=='string'||seen.has(identity))fail(400,'Every bulk row must identify a distinct user');seen.add(identity);}
    const apply=()=>{const items=[];for(let index=0;index<data.rows.length;index++){try{const row=data.rows[index];if(data.mode==='create'){keys(row,[...CORE_CREATE,...USER_FIELDS]);items.push(api.createUser(actor,row).user);}else{keys(row,['id',...CORE_UPDATE.filter(key=>key!=='password'),...USER_FIELDS,'email','revision']);const {id:subscriberId,...patch}=row;items.push(api.updateUser(actor,subscriberId,patch).user);}}catch(error){error.row_index=index;if(data.mode==="create"&&error.status>=400&&error.status<500)error.message="Row "+(index+1)+" — "+error.message;throw error;}}return{items,total:items.length,mode:data.mode,dry_run:data.dry_run,atomic:true};};
    if(ctx.purchaseBulkUsers&&data.mode==='create')return ctx.purchaseBulkUsers({actor,data,apply,operation:work=>operation(actor,data.request_id,'bulk-users',data,work)});
    if(data.dry_run){const rollback=Symbol('dry-run');let result;try{tx(()=>{result=apply();throw rollback;});}catch(error){if(error!==rollback)throw error;}return result;}
    return operation(actor,data.request_id,'bulk-users',data,apply);
  };
  function customerRow(actor,row){const contact=JSON.parse(row.contact_json);return{id:row.id,reseller_id:row.reseller_id,name:row.name,portal_login:row.portal_login,status:row.status,...contact,note:row.note,revision:row.revision,created_at:row.created_at,updated_at:row.updated_at,deleted_at:row.deleted_at,users:all('SELECT s.id,s.username,s.name FROM subscribers s JOIN reference_subscriber_profiles p ON p.subscriber_id=s.id WHERE p.customer_id=? ORDER BY s.username',row.id),wallet:walletSummary('customer',row.id),portal_authentication_supported:false};}
  function customerData(actor,data,before=null){keys(data,['name','mobile','landline','portal_login','password','reseller_id','status','note','revision']);const old=before?JSON.parse(before.contact_json):{},resellerId=actor.role==='admin'?(Object.hasOwn(data,'reseller_id')?data.reseller_id:before?.reseller_id??null):actor.reseller_id;if(resellerId)scopedReseller(actor,resellerId);if(actor.role!=='admin'&&Object.hasOwn(data,'reseller_id')&&data.reseller_id!==resellerId)fail(403,'Choose your own reseller account');const login=data.portal_login===undefined?before?.portal_login??null:data.portal_login===null||data.portal_login===''?null:normalizeOperatorLogin(data.portal_login);let hashed=before?.password_hash??null;if(data.password!==undefined&&data.password!=='')hashed=hashPassword(password(data.password,'Customer portal password'));if(login&&!hashed)fail(400,'A portal login requires a password');return{name:text(data.name??before?.name,'Customer name'),resellerId,login,hashed,status:choice(data.status??before?.status??'active',['active','disabled'],'customer status'),contact:{mobile:text(data.mobile??old.mobile??'','Mobile',80,true),landline:text(data.landline??old.landline??'','Landline',80,true)},note:text(data.note??before?.note??'','Customer note',2000,true)};}
  api.listCustomers=(actor,query={})=>{actorCheck(actor);const q=queryObject(query),search=(q.search??'').toLowerCase();const rows=all(`SELECT * FROM reference_customers WHERE deleted_at IS NULL${actor.role==='admin'?'':' AND reseller_id=?'} ORDER BY name,id`,...(actor.role==='admin'?[]:[actor.reseller_id])).map(row=>customerRow(actor,row)).filter(row=>inScopeFilter(actor,row.reseller_id,q)&&(!search||`${row.name} ${row.portal_login??''} ${row.mobile} ${row.users.map(s=>s.username).join(' ')}`.toLowerCase().includes(search)));return paginate(rows,q);};
  api.createCustomer=(actor,data)=>{actorCheck(actor);if(Object.hasOwn(object(data),'revision'))fail(400,'A new customer has no revision');const d=customerData(actor,data),customerId=randomId();return tx(()=>{const now=iso();run('INSERT INTO reference_customers VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)',customerId,d.resellerId,d.name,d.login,d.hashed,d.status,JSON.stringify(d.contact),d.note,0,now,now);audit(actor,'Customer created',d.name,d.resellerId);return customerRow(actor,scopedCustomer(actor,customerId));});};
  api.getCustomer=(actor,customerId)=>customerRow(actor,scopedCustomer(actor,customerId));
  api.updateCustomer=(actor,customerId,data)=>tx(()=>{const before=scopedCustomer(actor,customerId);revision(data,before.revision);const d=customerData(actor,data,before);if(d.resellerId!==before.reseller_id&&(get('SELECT COUNT(*) n FROM reference_subscriber_profiles WHERE customer_id=?',before.id).n||walletSummary('customer',before.id).some(row=>row.balance_cents!==0)))fail(409,'A linked or funded customer cannot change reseller ownership');run('UPDATE reference_customers SET reseller_id=?,name=?,portal_login=?,password_hash=?,status=?,contact_json=?,note=?,revision=revision+1,updated_at=? WHERE id=?',d.resellerId,d.name,d.login,d.hashed,d.status,JSON.stringify(d.contact),d.note,iso(),before.id);audit(actor,'Customer updated',d.name,d.resellerId);return api.getCustomer(actor,before.id);});
  api.deleteCustomer=(actor,customerId,data)=>tx(()=>{keys(data,['revision']);const before=scopedCustomer(actor,customerId);revision(data,before.revision);if(get('SELECT COUNT(*) n FROM reference_subscriber_profiles WHERE customer_id=?',before.id).n||walletSummary('customer',before.id).some(row=>row.balance_cents!==0))fail(409,'Unlink users and settle the customer wallet before archiving');run('UPDATE reference_customers SET deleted_at=?,status=\'disabled\',revision=revision+1,updated_at=? WHERE id=?',iso(),iso(),before.id);audit(actor,'Customer archived',before.name,before.reseller_id);return{archived:true};});
  function resellerProfile(resellerId){const row=get('SELECT * FROM reference_reseller_profiles WHERE reseller_id=?',resellerId);return row?{...row,settings:{...clone(DEFAULT_RESELLER),...JSON.parse(row.settings_json)}}:{reseller_id:resellerId,parent_reseller_id:null,settings:clone(DEFAULT_RESELLER),revision:0,created_at:null,updated_at:null,deleted_at:null};}
  function primaryResellerOperator(resellerId){const linked=!!get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'");return get(`SELECT o.* FROM operators o WHERE o.reseller_id=? AND o.role='reseller'${linked?' AND NOT EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)':''} ORDER BY o.created_at,o.id LIMIT 1`,resellerId);}
  function parentValid(resellerId,parentId){if(parentId===null||parentId==='')return null;id(parentId,'Parent reseller');if(parentId===resellerId)fail(400,'A reseller cannot own itself');let current=parentId;const seen=new Set([resellerId]);for(let depth=0;current&&depth<64;depth++){if(seen.has(current))fail(400,'Reseller ownership cannot contain a cycle');seen.add(current);const core=get('SELECT * FROM resellers WHERE id=?',current);if(!core||core.status!=='active'||resellerProfile(current).deleted_at)fail(400,'Choose an active parent reseller');current=resellerProfile(current).parent_reseller_id;if(!current)return parentId;}if(current)fail(400,'Reseller ownership exceeds64 levels');return parentId;}
  function resellerData(data,before=DEFAULT_RESELLER){const settings={...clone(before)};
    if(Object.hasOwn(data,'dashboard_group_id')){
      const group=data.dashboard_group_id;
      if(group!==''&&(typeof group!=='string'||!get("SELECT id FROM reference_resources WHERE id=? AND kind='permission_group' AND deleted_at IS NULL",group)))fail(400,'Choose an available permission group');
      settings.dashboard_group_id=group;
    }
    for(const field of['phone','address'])if(Object.hasOwn(data,field))settings[field]=text(data[field],field,field==='address'?500:80,true);if(Object.hasOwn(data,'contact_email'))settings.contact_email=email(data.contact_email);if(Object.hasOwn(data,'permission_group'))settings.permission_group=choice(data.permission_group,['reseller','admin_reseller'],'permission group');if(Object.hasOwn(data,'credit_limit_cents')){settings.credit_limit_cents=integer(data.credit_limit_cents,'Credit limit in cents');settings.credit_limit_currency=currency();}if(Object.hasOwn(data,'discount_percent'))settings.discount_percent=discountBps(data.discount_percent)/100;
    for(const field of['monthly_account','payment_agents','skip_transfer_approval','no_paid_freetime'])if(Object.hasOwn(data,field))settings[field]=boolean(data[field],field);
    // This flag used to be a saved draft. A pre-upgrade value alone must not
    // waive review until the administrator explicitly saves the new setting.
    if(Object.hasOwn(data,'skip_transfer_approval'))settings.skip_transfer_approval_confirmed=settings.skip_transfer_approval;
    if(Object.hasOwn(data,'vlans')){if(!Array.isArray(data.vlans)||data.vlans.length>128)fail(400,'Supply at most128 VLAN IDs');settings.vlans=[...new Set(data.vlans.map(value=>integer(value,'VLAN',1,4094)))];}
    if(Object.hasOwn(data,'nas_ips')){if(!Array.isArray(data.nas_ips)||data.nas_ips.length>128)fail(400,'Supply at most128 NAS IPs');try{settings.nas_ips=[...new Set(data.nas_ips.map(normalizeIp))];}catch{fail(400,'NAS IP metadata must contain numeric IP addresses');}}
    return settings;
  }
  const resellerFields=['name','login','operator_name','login_status','password','new_password','status','parent_reseller_id',...Object.keys(DEFAULT_RESELLER),'services','service_mode','revision'];
  function configuredLogin(hash){return /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/.test(hash??'');}
  function loginStatus(value){return choice(value,['active','suspended'],'dashboard login status');}
  function currentLoginStatus(op){return op?.status==='active'&&configuredLogin(op.password_hash)?'active':'suspended';}
  function canLoginAs(core,p,op){return core?.status==='active'&&!p.deleted_at&&currentLoginStatus(op)==='active';}
  api.resellerViewTarget=resellerId=>{
    const core=get('SELECT status FROM resellers WHERE id=?',resellerId),p=resellerProfile(resellerId),op=primaryResellerOperator(resellerId);
    if(!canLoginAs(core,p,op))return null;
    return {id:op.id,login:op.email,revision:p.revision};
  };
  function outstandingPurchases(id){
    return all(`SELECT i.currency,SUM(i.amount_cents) amount_cents FROM invoices i JOIN subscribers s ON s.id=i.subscriber_id
      WHERE s.reseller_id=? AND i.status='pending' GROUP BY i.currency ORDER BY i.currency`,id);
  }
  function resellerRow(actor,core,subscribers=service.listSubscribers(actor)){
    const p=resellerProfile(core.id),operator=primaryResellerOperator(core.id),users=subscribers.filter(row=>row.reseller_id===core.id);
    p.settings.skip_transfer_approval=p.settings.skip_transfer_approval_confirmed===true&&p.settings.skip_transfer_approval===true;
    delete p.settings.skip_transfer_approval_confirmed;
    const outstanding=outstandingPurchases(core.id);
    return{...core,login:operator?.email??null,parent_reseller_id:p.parent_reseller_id,...p.settings,revision:p.revision,metadata_updated_at:p.updated_at,deleted_at:p.deleted_at,total_users:users.length,outstanding_by_currency:outstanding,active_users:users.filter(row=>row.active).length,online_users:users.filter(row=>row.online).length,wallet:walletSummary('reseller',core.id),service_access_default:'inherit_global',supported:{status:true,hierarchy:true,service_assignments:true,credit_limit_enforcement:service.invoiceCycleSettings?.()?.allow_reseller_credit===true,discount:false,monthly_account:false,payment_agents:false,skip_transfer_approval:!!settlements.policy('transfer'),no_paid_freetime:false,vlans:false,nas_ips:false,login_as:(actor.role==='admin'||!!ctx.hasGrant?.(actor,'login_as_reseller_accounts'))&&!actor.read_only&&canLoginAs(core,p,operator)},help:{account_flags:'Service credit applies in its configured currency. Skip approval applies only to administrator top-ups when funding on approval is enabled.',permission_group:'Directory classification only; operator authorization remains the existing reseller role.'}};}
  function applyResellerServices(actor,resellerId,data,parentId){let entries=data.services??[];const mode=data.service_mode??'empty';choice(mode,['empty','parent','defaults'],'initial service mode');if(!Array.isArray(entries)||entries.length>1000)fail(400,'Supply at most1000 service assignments');if(mode==='parent'){if(!parentId)fail(400,'Choose a parent before copying service assignments');if(entries.length)fail(400,'Choose explicit assignments or copy the parent, not both');entries=all('SELECT plan_id,price_cents,limit_mode,limit_value,enabled FROM reseller_services WHERE reseller_id=? AND deleted_at IS NULL',parentId).map(row=>({...row,enabled:!!row.enabled}));}
    const seen=new Set();for(const entry of entries){keys(entry,['plan_id','price_cents','limit_mode','limit_value','enabled']);if(seen.has(entry.plan_id))fail(400,'A service may appear only once');seen.add(entry.plan_id);const existing=get('SELECT id FROM reseller_services WHERE reseller_id=? AND plan_id=?',resellerId,entry.plan_id);if(existing)service.updateResellerService(actor,existing.id,entry);else service.createResellerService(actor,{...entry,reseller_id:resellerId});}
  }
  function canManageGroup(actor,group){
    if(actor.role==='admin'||!group)return true;
    const row=get("SELECT payload_json FROM reference_resources WHERE id=? AND kind='permission_group' AND deleted_at IS NULL",group);
    const keys=row&&JSON.parse(row.payload_json).permissions;
    return Array.isArray(keys)&&keys.every(key=>ctx.hasGrant?.(actor,key));
  }
  function resellerWrite(actor,target,data){
    actorCheck(actor,!ctx.hasGrant?.(actor,'manage_resellers'));
    if(actor.role==='admin')return;
    const before=target&&resellerProfile(target).settings.dashboard_group_id;
    if(target===actor.reseller_id||!canManageGroup(actor,before)||!canManageGroup(actor,data.dashboard_group_id)||
      (data.dashboard_group_id!==undefined&&data.dashboard_group_id!==(before||'')&&!ctx.hasGrant(actor,'manage_permission_groups'))||
      (data.services?.length||['defaults','parent'].includes(data.service_mode))&&!ctx.hasGrant(actor,'manage_reseller_services'))
      fail(403,'Cannot modify this reseller or delegate the requested permissions');
  }
  function managedReseller(actor,target){
    if(!ctx.hasGrant?.(actor,'manage_resellers'))return scopedReseller(actor,target);
    const row=get('SELECT * FROM resellers WHERE id=?',id(target));
    if(!row)fail(404,'Reseller not found');
    return row;
  }
  function subresellerUsers(actor){
    actorCheck(actor);
    if(actor.role!=='reseller'||!actor.reseller_id||!ctx.hasGrant?.(actor,'view_users')||!ctx.hasGrant?.(actor,'view_resellers'))
      fail(403,'Both View Users and View Resellers are required');
    const owners=new Map(),now=Date.now();
    const rows=all(`SELECT s.username,s.name customer,l.name service,s.valid_until,s.reseller_id,r.name owner,
      CASE WHEN s.status='suspended' THEN 'Stopped'
           WHEN julianday(s.valid_until)<=julianday(?) THEN 'Expired'
           WHEN r.status='active' AND s.status='active' AND julianday(s.valid_until)>julianday(?) THEN 'Active'
           ELSE 'Inactive' END status
      FROM reference_reseller_profiles p JOIN resellers r ON r.id=p.reseller_id
      JOIN subscribers s ON s.reseller_id=r.id JOIN plans l ON l.id=s.plan_id
      LEFT JOIN reference_subscriber_profiles u ON u.subscriber_id=s.id
      WHERE p.parent_reseller_id=? AND p.deleted_at IS NULL AND u.archived_at IS NULL AND r.id<>?
      ORDER BY s.username COLLATE NOCASE LIMIT 100001`,new Date(now).toISOString(),new Date(now).toISOString(),actor.reseller_id,actor.reseller_id);
    if(rows.length>100000)fail(413,'Subreseller directory exceeds the supported size');
    return {items:rows.map(({reseller_id,owner,...row})=>{
      if(!owners.has(reseller_id))owners.set(reseller_id,[primaryResellerOperator(reseller_id)?.email,owner].filter(Boolean).join(' · '));
      return {...row,reseller:owners.get(reseller_id)};
    })};
  }
  api.listReferenceResellers=(actor,query={})=>{
    actorCheck(actor);
    const q=queryObject(query,['permission_group']),search=(q.search??'').toLowerCase();
    if(q.permission_group!==undefined)choice(q.permission_group,['reseller','admin_reseller'],'permission group');
    const global=actor.role==='admin'||ctx.hasGrant?.(actor,'manage_resellers')||ctx.hasGrant?.(actor,'login_as_reseller_accounts');
    const subscribers=service.resellerCountsInput(actor);
    const rows=(global?all('SELECT * FROM resellers ORDER BY name,id'):all('SELECT * FROM resellers WHERE id=?',actor.reseller_id))
      .map(row=>resellerRow(actor,row,subscribers)).filter(row=>!row.deleted_at);
    if(actor.role==='reseller'&&actor.reseller_id&&rows.length&&(global||ctx.hasGrant?.(actor,'view_resellers'))){
      // Only return aggregate figures for direct children. Never expose their subscribers or ledger.
      const now=Date.now(),stamp=new Date(now).toISOString();
      const children=all(`WITH online AS (
        SELECT DISTINCT t.subscriber_id FROM sessions t JOIN nas n ON n.id=t.nas_id
        WHERE t.ended_at IS NULL AND n.deleted_at IS NULL AND ${localAdmission()}
          AND t.last_seen>? AND t.last_seen<=? AND strftime('%Y-%m-%dT%H:%M:%fZ',t.last_seen)=t.last_seen
      )
      SELECT r.id,r.name,r.status,p.parent_reseller_id,count(s.id) total_users,
        count(CASE WHEN r.status='active' AND s.status='active' AND julianday(s.valid_until)>julianday(?) THEN 1 END) active_users,
        count(o.subscriber_id) online_users
        FROM reference_reseller_profiles p JOIN resellers r ON r.id=p.reseller_id
        LEFT JOIN subscribers s ON s.reseller_id=r.id LEFT JOIN online o ON o.subscriber_id=s.id
        WHERE p.parent_reseller_id=? AND p.deleted_at IS NULL GROUP BY r.id`,
        new Date(now-TRAFFIC_FRESH_SECONDS*1000).toISOString(),stamp,stamp,actor.reseller_id);
      const existing=global?new Map(rows.map(row=>[row.id,row])):null;
      for(const child of children){
        if(global){
          const row=existing.get(child.id);
          if(row)Object.assign(row,child);
          continue;
        }
        const {permission_group,credit_limit_cents,credit_limit_currency}=resellerProfile(child.id).settings;
        rows.push({...child,login:primaryResellerOperator(child.id)?.email??null,permission_group,
          credit_limit_cents,credit_limit_currency,wallet:walletSummary('reseller',child.id),
          outstanding_by_currency:outstandingPurchases(child.id),directory_only:true});
      }
    }
    if(ctx.hasGrant?.(actor,'change_subreseller_passwords')&&ctx.hasGrant(actor,'view_resellers')){
      for(const child of rows){
        if(child.parent_reseller_id!==actor.reseller_id||child.id===actor.reseller_id||!child.login)continue;
        const profile=resellerProfile(child.id);
        if(canManageGroup(actor,profile.settings.dashboard_group_id))child.password_revision=profile.revision;
      }
    }
    const visible=rows.filter(row=>(!q.permission_group||row.permission_group===q.permission_group)&&
      (!search||[row.name,row.login,row.phone,row.contact_email].join(' ').toLowerCase().includes(search)));
    if(!global)visible.sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
    return paginate(visible,q);
  };
  api.getReferenceReseller=(actor,resellerId)=>{
    const row=resellerRow(actor,managedReseller(actor,resellerId));
    if((actor.role==='admin'||ctx.hasGrant?.(actor,'manage_resellers'))&&!actor.read_only){
      const op=primaryResellerOperator(row.id);
      row.dashboard_groups=all("SELECT id,json_extract(payload_json,'$.name') name FROM reference_resources WHERE kind='permission_group' AND deleted_at IS NULL ORDER BY name").filter(g=>canManageGroup(actor,g.id));
      row.operator_name=op?.name??null;
      row.login_status=currentLoginStatus(op);
      row.password_configured=configuredLogin(op?.password_hash);
    }
    return row;
  };
  api.createReferenceReseller=(actor,data)=>{
    resellerWrite(actor,null,data);keys(data,resellerFields);const login=normalizeOperatorLogin(data.login),secret=resellerPassword(data.password),name=text(data.name,'Reseller name'),settings=resellerData(data),resellerId=randomId(),parentId=parentValid(resellerId,data.parent_reseller_id??null),status=choice(data.status??'active',['active','suspended'],'reseller status');if(data.new_password!==undefined)fail(400,'Use password when creating a reseller');if(data.revision!==undefined)fail(400,'A new reseller has no revision');
    const operatorName=data.operator_name===undefined?name:text(data.operator_name,'Operator name');
    const access=data.login_status===undefined?'active':loginStatus(data.login_status);
    return tx(()=>{const now=iso();run('INSERT INTO resellers VALUES(?,?,?,?)',resellerId,name,status,now);run('INSERT INTO operators VALUES(?,?,?,?,?,?,?,?)',randomId(),'reseller',resellerId,login,operatorName,hashPassword(secret),access,now);run('INSERT INTO reference_reseller_profiles VALUES(?,?,?,?,?,?,NULL)',resellerId,parentId,JSON.stringify(settings),0,now,now);applyResellerServices(actor,resellerId,data,parentId);audit(actor,'Reseller created',name,resellerId);return api.getReferenceReseller(actor,resellerId);});
  };
  api.updateReferenceReseller=(actor,resellerId,data)=>{
    resellerWrite(actor,resellerId,data);keys(data,[...resellerFields,'balance_correction']);return tx(()=>{const core=managedReseller(actor,resellerId),p=resellerProfile(core.id);revision(data,p.revision);if(p.deleted_at)fail(409,'This reseller is archived');const parentId=Object.hasOwn(data,'parent_reseller_id')?parentValid(core.id,data.parent_reseller_id):p.parent_reseller_id,settings=resellerData(data,p.settings),name=data.name===undefined?core.name:text(data.name,'Reseller name'),status=choice(data.status??core.status,['active','suspended'],'reseller status');
      const op=primaryResellerOperator(core.id);if(!op)fail(409,'Reseller operator is missing');const login=data.login===undefined?op.email:normalizeOperatorLogin(data.login);if(data.password!==undefined)fail(400,'Use new_password when editing a reseller');const hash=data.new_password===undefined||data.new_password===''?op.password_hash:hashPassword(resellerPassword(data.new_password));
      // Web access is independent of subscriber service. Authentication also checks
      // the reseller status, so lifting a suspension cannot unlock a disabled login.
      const operatorStatus=data.login_status===undefined?currentLoginStatus(op):loginStatus(data.login_status);
      if(operatorStatus==='active'&&!configuredLogin(hash))fail(400,'Set a password before enabling dashboard login');
      const operatorName=data.operator_name===undefined?op.name:text(data.operator_name,'Operator name');
      run('UPDATE resellers SET name=?,status=? WHERE id=?',name,status,core.id);
      run('UPDATE operators SET email=?,name=?,password_hash=?,status=? WHERE id=?',login,operatorName,hash,operatorStatus,op.id);
      if(status!==core.status)run('DELETE FROM login_sessions WHERE operator_id IN (SELECT id FROM operators WHERE reseller_id=?)',core.id);
      else if(login!==op.email||hash!==op.password_hash||operatorStatus!==op.status)run('DELETE FROM login_sessions WHERE operator_id=?',op.id);
      const now=iso();
      run('INSERT INTO reference_reseller_profiles VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(reseller_id) DO UPDATE SET parent_reseller_id=excluded.parent_reseller_id,settings_json=excluded.settings_json,revision=excluded.revision,updated_at=excluded.updated_at',core.id,parentId,JSON.stringify(settings),p.revision+1,p.created_at??now,now);
      if(Object.hasOwn(data,'balance_correction')){
        const correction=data.balance_correction;
        keys(correction,['expected_cents','target_cents','currency']);
        if(actor.role!=='admin'||actor.read_only||actor.admin_view||!get("SELECT 1 FROM operators WHERE id=? AND role='admin' AND status='active' AND reseller_id IS NULL",actor.id)||
          get('SELECT 1 FROM reference_operator_access WHERE operator_id=?',actor.id))fail(403,'Full administrator access required for balance corrections');
        const owner={kind:'reseller',id:core.id},code=currency();
        const before=balance(accountFor(owner,code));
        if(correction.currency!==code||correction.expected_cents!==before)fail(409,'Wallet balance or currency changed. Reopen the reseller before saving.');
        const target=integer(correction.target_cents,'Corrected balance',-MAX_MONEY,MAX_BALANCE);
        const floor=Math.min(before,-creditLimit(get,core.id,code));
        if(target<floor)fail(409,'Minimum balance is '+code+' '+(floor/100).toFixed(2)+'. Check reseller credit and the account limit.');
        if(target!==before){
          const note='Balance correction · '+code+' cents '+before+' → '+target;
          append(actor,owner,code,target-before,{type:'balance_correction',operation_id:randomId(),note});
          audit(actor,'Reseller balance corrected',note,core.id);
        }
      }
      if(settings.credit_limit_cents<p.settings.credit_limit_cents&&walletSummary('reseller',core.id).some(row=>row.balance_cents < -settings.credit_limit_cents))fail(409,'Collect outstanding credit before lowering the limit below the current debt');
      applyResellerServices(actor,core.id,data,parentId);
      audit(actor,'Reseller updated',name,core.id);
      if(operatorStatus!==op.status)audit(actor,operatorStatus==='active'?'Reseller login enabled':'Reseller login disabled',name,core.id);
      if(status!==core.status)service.reconcile();
      return api.getReferenceReseller(actor,core.id);
    });
  };
  api.deleteReferenceReseller=(actor,resellerId,data)=>tx(()=>{resellerWrite(actor,resellerId,data);keys(data,['revision']);const core=managedReseller(actor,resellerId),p=resellerProfile(core.id);revision(data,p.revision);if(get('SELECT COUNT(*) n FROM subscribers WHERE reseller_id=?',core.id).n||get('SELECT COUNT(*) n FROM reference_reseller_profiles WHERE parent_reseller_id=? AND deleted_at IS NULL',core.id).n||walletSummary('reseller',core.id).some(row=>row.balance_cents!==0)||get(`SELECT 1 FROM (${TRANSFER_BALANCES_SQL}) WHERE (from_reseller_id=? OR to_reseller_id=?) AND ${OPEN_TRANSFER_SQL} LIMIT 1`,core.id,core.id))fail(409,'Move users and children, then settle all balances and open transfers before archiving');const now=iso();run('INSERT INTO reference_reseller_profiles VALUES(?,?,?,?,?,?,?) ON CONFLICT(reseller_id) DO UPDATE SET deleted_at=excluded.deleted_at,revision=excluded.revision,updated_at=excluded.updated_at',core.id,p.parent_reseller_id,JSON.stringify(p.settings),p.revision+1,p.created_at??now,now,now);run('UPDATE resellers SET status=\'suspended\' WHERE id=?',core.id);run('UPDATE operators SET status=\'suspended\' WHERE reseller_id=?',core.id);run('DELETE FROM login_sessions WHERE operator_id IN (SELECT id FROM operators WHERE reseller_id=?)',core.id);audit(actor,'Reseller archived',core.name,core.id);return{archived:true};});
  function walletOwner(actor,kind,ownerId){choice(kind,['reseller','subscriber','customer'],'wallet owner kind');const owner=kind==='reseller'?scopedReseller(actor,ownerId):kind==='subscriber'?scopedSub(actor,ownerId):scopedCustomer(actor,ownerId,{archived:true});return{kind,id:owner.id,owner};}
  function accountFor(owner,code,create=false){let row=get('SELECT * FROM reference_wallet_accounts WHERE owner_kind=? AND owner_id=? AND currency=?',owner.kind,owner.id,code);if(!row&&create){row={id:randomId(),owner_kind:owner.kind,owner_id:owner.id,currency:code,revision:0,created_at:iso()};run('INSERT INTO reference_wallet_accounts VALUES(?,?,?,?,?,?)',row.id,row.owner_kind,row.owner_id,row.currency,row.revision,row.created_at);}return row;}
  function balance(account){const total=account?get('SELECT COALESCE(SUM(amount_cents),0) n FROM reference_wallet_entries WHERE account_id=?',account.id).n:0;if(!Number.isSafeInteger(total)||total<(account?.owner_kind==='reseller'?-MAX_MONEY:0)||total>MAX_BALANCE)fail(409,'Wallet balance requires operator review');return total;}
  function requireOpenReseller(resellerId){
    if(resellerId&&get('SELECT 1 FROM reference_reseller_profiles WHERE reseller_id=? AND deleted_at IS NOT NULL',resellerId))
      fail(409,'Archived resellers cannot receive or send wallet funds');
  }
  function append(actor,owner,code,delta,{type,operation_id,note='',transfer_id=null,invoice_id=null}){if(owner.kind==='reseller')requireOpenReseller(owner.id);integer(Math.abs(delta),'Wallet amount',1,type==='balance_correction'?MAX_BALANCE+MAX_MONEY:MAX_MONEY);const account=accountFor(owner,code,true),next=balance(account)+delta;const limit=owner.kind==='reseller'&&['invoice_payment','balance_correction','withdrawal'].includes(type)?creditLimit(get,owner.id,code):0;if(delta<0&&next < -limit)fail(409,type==='withdrawal'&&limit
    ?'Withdrawal exceeds available funds. Maximum '+code+' '+(Math.max(0,next-delta+limit)/100).toFixed(2)
    :'Insufficient available wallet balance');if(!Number.isSafeInteger(next)||next>MAX_BALANCE)fail(400,'Wallet balance exceeds its supported bound');const entryId=randomId();run('INSERT INTO reference_wallet_entries VALUES(?,?,?,?,?,?,?,?,?,?,?)',entryId,account.id,delta,next,type,operation_id,transfer_id,invoice_id,note,actor.id,iso());run('UPDATE reference_wallet_accounts SET revision=revision+1 WHERE id=?',account.id);return get('SELECT * FROM reference_wallet_entries WHERE id=?',entryId);}
  api.getWallet=(actor,query)=>{actorCheck(actor);const q=queryObject(query),owner=walletOwner(actor,q.owner_kind??(actor.role==='reseller'?'reseller':'subscriber'),q.owner_id??actor.reseller_id),code=q.currency??currency();if(typeof code!=='string'||!/^[A-Z]{3}$/.test(code))fail(400,'Use a three-letter wallet currency');const account=accountFor(owner,code),rows=account?all('SELECT e.*,o.name operator_name FROM reference_wallet_entries e JOIN operators o ON o.id=e.operator_id WHERE e.account_id=? ORDER BY e.created_at DESC,e.id',account.id):[];const filter=choice(q.status??'all',['all','added','withdrawn','invoices'],'wallet filter');const selected=rows.filter(row=>filter==='all'||filter==='added'&&row.amount_cents>0||filter==='withdrawn'&&row.amount_cents<0&&row.type!=='invoice_payment'||filter==='invoices'&&row.type==='invoice_payment');return{owner_kind:owner.kind,owner_id:owner.id,currency:code,balance_cents:balance(account),balances:walletSummary(owner.kind,owner.id),...paginate(selected,q),local_only:true,external_delivery:false};};
  api.adjustWallet=(actor,data)=>{keys(data,['owner_kind','owner_id','direction','amount_cents','confirm_amount_cents','currency','note','request_id']);actorCheck(actor);const owner=walletOwner(actor,data.owner_kind,data.owner_id);if(owner.kind==='reseller')actorCheck(actor,!ctx.hasGrant?.(actor,'manage_wallets'));const direction=choice(data.direction,['add','withdraw'],'wallet direction'),amount=integer(data.amount_cents,'Amount in cents',1,MAX_MONEY);if(data.confirm_amount_cents!==amount)fail(400,'Confirmation amount must match exactly');const code=currencyValue(data.currency),note=text(data.note??'','Wallet note',1000,true);return operation(actor,data.request_id,'wallet-adjustment',data,()=>{append(actor,owner,code,direction==='add'?amount:-amount,{type:direction==='add'?'manual_credit':'manual_withdrawal',operation_id:actor.id+':'+data.request_id,note});audit(actor,'Local wallet entry recorded',`${owner.kind}; ${direction}; ${amount} ${code} cents`,owner.kind==='reseller'?owner.id:owner.owner.reseller_id);return api.getWallet(actor,{owner_kind:owner.kind,owner_id:owner.id,currency:code});});};
  const assignedResellerPurchase=Symbol('assigned-reseller-service-purchase');
  api.payInvoiceFromWallet=(actor,data,capability)=>{keys(data,['owner_kind','owner_id','invoice_id','request_id']);const owner=walletOwner(actor,data.owner_kind,data.owner_id);if(!['subscriber','customer'].includes(owner.kind)&&capability!==assignedResellerPurchase)fail(400,'Choose a user or customer wallet');return operation(actor,data.request_id,'wallet-invoice',data,()=>{const invoice=get('SELECT * FROM invoices WHERE id=?',id(data.invoice_id));if(!invoice)fail(404,'Invoice not found');const sub=scopedSub(actor,invoice.subscriber_id);if(owner.kind==='subscriber'?sub.id!==owner.id:owner.kind==='reseller'?sub.reseller_id!==owner.id||invoice.kind!=='service':profile(sub.id).customer_id!==owner.id)fail(404,'Invoice not found in this wallet scope');if(invoice.status!=='pending')fail(409,'Choose an unpaid invoice');if(invoice.amount_cents>0)append(actor,owner,invoice.currency,-invoice.amount_cents,{type:'invoice_payment',operation_id:actor.id+':'+data.request_id,invoice_id:invoice.id,note:capability===assignedResellerPurchase?'Automatic prepaid service purchase from the assigned reseller wallet':'Manual payment from the local wallet'});const paid=service.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'wallet:'+digest({operator_id:actor.id,request_id:data.request_id})});return{invoice:paid,wallet:api.getWallet(actor,{owner_kind:owner.kind,owner_id:owner.id,currency:invoice.currency}),local_only:true,external_delivery:false};});};
  api.payAssignedResellerInvoice=(actor,data)=>{keys(data,['subscriber_id','invoice_id']);if(!db.isTransaction)throw new Error('Assigned reseller purchases require an enclosing transaction');actorCheck(actor);const stored=get('SELECT role,reseller_id FROM operators WHERE id=?',actor.id);if(stored.role!==actor.role||stored.reseller_id!==actor.reseller_id||actor.read_only===true||get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',actor.id))fail(403,'This operator cannot purchase prepaid service');const sub=scopedSub(actor,data.subscriber_id);if(!sub.reseller_id)fail(409,'This user has no assigned reseller wallet');const invoice=get('SELECT id FROM invoices WHERE id=? AND subscriber_id=? AND kind=\'service\'',id(data.invoice_id),sub.id);if(!invoice)fail(404,'Service invoice not found');return api.payInvoiceFromWallet(actor,{owner_kind:'reseller',owner_id:sub.reseller_id,invoice_id:invoice.id,request_id:'auto-charge-'+invoice.id},assignedResellerPurchase);};
  const settlements=createTransferSettlements({db,get,all,run,iso,randomId,fail,keys,text,choice,integer,revision,
    hasGrant:ctx.hasGrant,methods:TRANSFER_METHODS,actorCheck,operation,requireOpenReseller,audit});
  function labelTransfers(rows){
    const logins=new Map();
    for(const row of rows)for(const side of ['from','to']){
      const key=side+'_reseller',rid=row[key+'_id'];
      if(!rid)continue;
      if(!logins.has(rid))logins.set(rid,primaryResellerOperator(rid)?.email??null);
      row[key+'_login']=logins.get(rid);
    }
  }
  api.transferPayments=(actor,transferId)=>{
    const data=settlements.history(actor,transferId);
    labelTransfers([data.transfer]);
    return data;
  };
  api.recordTransferPayment=settlements.pay;
  function postTransfer(actor,row){
    if(row.posted_at||row.status!=='approved'||(row.funding_mode!=='on_approval'&&row.payment_status!=='paid'))return row;
    const entry={operation_id:'transfer:'+row.id,transfer_id:row.id,note:row.comment};
    if(row.from_reseller_id)append(actor,walletOwner(actor,'reseller',row.from_reseller_id),row.currency,-row.amount_cents,
      {...entry,type:row.kind==='withdrawal'?'withdrawal':'transfer_out'});
    if(row.to_reseller_id)append(actor,walletOwner(actor,'reseller',row.to_reseller_id),row.currency,row.amount_cents,{...entry,type:'transfer_in'});
    run('UPDATE reference_money_transfers SET posted_at=? WHERE id=?',iso(),row.id);
    creditShares(db,row.id);
    return settlements.read(actor,row.id);
  }
  function moneyTargets(actor,kind){
    actorCheck(actor);
    choice(kind,['transfer','withdrawal'],'money request kind');
    if(!ctx.hasGrant?.(actor,kind==='transfer'?'add_money':'withdraw_money'))
      fail(403,'Missing money request permission');
    const directory=ctx.hasGrant(actor,'view_resellers'),global=directory&&ctx.hasGrant(actor,'manage_transfers');
    return all(`SELECT r.id,r.name FROM resellers r
      LEFT JOIN reference_reseller_profiles p ON p.reseller_id=r.id
      WHERE r.status='active' AND p.deleted_at IS NULL AND (r.id=? OR ? OR (? AND p.parent_reseller_id=?))`,
      actor.reseller_id,Number(global),Number(directory),actor.reseller_id).map(r=>({...r,login:primaryResellerOperator(r.id)?.email??null}));
  }
  api.createTransfer=(actor,data,kind='transfer')=>{actorCheck(actor);keys(data,['from_reseller_id','to_reseller_id','reseller_id','amount_cents','confirm_amount_cents','currency','method','payment_status','comment','request_id']);const amount=integer(data.amount_cents,'Amount in cents',1,MAX_MONEY);if(data.confirm_amount_cents!==amount)fail(400,'Confirmation amount must match exactly');const code=currencyValue(data.currency),method=choice(data.method??'cash',TRANSFER_METHODS,'transfer method'),payment=choice(data.payment_status??(actor.role==='admin'?'paid':'not_paid'),['paid','not_paid'],'payment status'),comment=text(data.comment??'','Comment',1000,true);let from=kind==='withdrawal'?(data.reseller_id??data.from_reseller_id??actor.reseller_id):data.from_reseller_id??null,to=kind==='withdrawal'?null:data.to_reseller_id??data.reseller_id??actor.reseller_id;
    choice(kind,['transfer','withdrawal'],'money request kind');if(kind==='withdrawal'&&data.to_reseller_id)fail(400,'A withdrawal has no credit recipient');if(data.reseller_id!==undefined&&(kind==='withdrawal'&&data.from_reseller_id!==undefined&&data.reseller_id!==data.from_reseller_id||kind==='transfer'&&data.to_reseller_id!==undefined&&data.reseller_id!==data.to_reseller_id))fail(400,'Money request party fields disagree');
    if(!from&&!to||from&&to&&from===to)fail(400,'Choose distinct valid transfer parties');
    const target=kind==='withdrawal'?from:to;
    const delegated=actor.role==='reseller'&&target&&target!==actor.reseller_id;
    if(delegated){
      if(payment!=='not_paid'||(kind==='transfer'&&from!==null))fail(403,'Only unpaid requests are allowed on behalf of another reseller');
    }else{
      if(from)scopedReseller(actor,from);
      if(to)scopedReseller(actor,to);
    }
    if(!delegated&&actor.role!=='admin'&&!ctx.hasGrant?.(actor,'manage_transfers')&&(payment!=='not_paid'||kind==='transfer'&&from!==null||kind==='withdrawal'&&from!==actor.reseller_id||kind==='transfer'&&to!==actor.reseller_id))fail(403,'A reseller may request only their own unpaid top-up or withdrawal');
    return operation(actor,data.request_id,kind,data,()=>{
      if(delegated&&!moneyTargets(actor,kind).some(r=>r.id===target))fail(404,'Reseller not found');
      requireOpenReseller(from);requireOpenReseller(to);
      if(kind==='withdrawal'){
        const available=balance(accountFor({kind:'reseller',id:from},code))+creditLimit(get,from,code);
        if(amount>available)fail(409,'Insufficient available wallet balance. Maximum withdrawal: '+code+' '+(Math.max(0,available)/100).toFixed(2));
      }
      const terms=settlements.policy(kind,actor,from,to);
      if(terms&&!to)fail(400,'Choose a recipient for a transfer');
      const transferId=randomId(),now=iso();
      const approved=!delegated&&(actor.role==='admin'||!!ctx.hasGrant?.(actor,'manage_transfers'))&&(terms?!terms.audit:payment==='paid');
      const status=approved?'approved':'pending';
      run('INSERT INTO reference_money_transfers VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',transferId,from,to,kind,amount,code,
        method,payment,status,comment,actor.id,now,approved?actor.id:null,approved?now:null,null,0);
      settlements.snapshot(actor,get('SELECT * FROM reference_money_transfers WHERE id=?',transferId),terms,data.request_id);
      const result=delegated
        ?{...get(`SELECT * FROM (${TRANSFER_BALANCES_SQL}) WHERE id=?`,transferId),request_only:true}
        :postTransfer(actor,settlements.read(actor,transferId));
      audit(actor,'Local money request recorded',`${kind}, ${amount} ${code} cents, ${status}`,to??from);
      return result;
    });
  };
  api.decideTransfer=(actor,transferId,action,data)=>{
    actorCheck(actor,!ctx.hasGrant?.(actor,action==='mark-paid'?'manage_transfer_settlements':'manage_transfers'));keys(data,['revision','request_id']);choice(action,['approve','reject','mark-paid'],'transfer action');
    return operation(actor,data.request_id,'transfer-'+action,{transfer_id:transferId,...data},()=>{
      const row=settlements.read(actor,transferId);
      revision(data,row.revision);
      if(row.funding_mode==='on_approval'&&action==='mark-paid')return settlements.collect(actor,row,data,{full:true});
      if(row.posted_at)fail(409,'This transfer has already been posted and cannot be changed');
      if(row.status==='rejected')fail(409,'A rejected transfer cannot be changed');
      if(action!=='reject'){requireOpenReseller(row.from_reseller_id);requireOpenReseller(row.to_reseller_id);}
      if(action==='reject'){
        run("UPDATE reference_money_transfers SET status='rejected',decided_by=?,decided_at=?,revision=revision+1 WHERE id=?",actor.id,iso(),row.id);
      }else if(action==='approve'){
        if(row.status!=='pending')fail(409,'This transfer is already approved');
        run("UPDATE reference_money_transfers SET status='approved',decided_by=?,decided_at=?,revision=revision+1 WHERE id=?",actor.id,iso(),row.id);
      }else{
        if(row.payment_status==='paid')fail(409,'Payment is already recorded');
        run("UPDATE reference_money_transfers SET payment_status='paid',revision=revision+1 WHERE id=?",row.id);
      }
      const result=postTransfer(actor,settlements.read(actor,transferId));
      audit(actor,'Local money request updated',action,result.to_reseller_id??result.from_reseller_id);
      return result;
    });
  };
  api.listTransfers=(actor,query={})=>{
    actorCheck(actor);
    const q=queryObject(query,['from_reseller_id','to_reseller_id','payment_status','kind']),range=dateRange(q);
    const payment=choice(q.payment_status??'all',['all','paid','partial','not_paid','unpaid'],'payment status');
    const status=choice(q.status??'all',['all','open','pending','approved','rejected'],'transfer status');
    for(const field of ['from_reseller_id','to_reseller_id','reseller_id'])if(q[field])scopedReseller(actor,q[field]);
    // Keep every unresolved request actionable. A dated report is always
    // restricted to the requested interval, including unpaid items.
    const includeOlder=q.from===undefined&&q.to===undefined;
    const open=OPEN_TRANSFER_SQL;
    const clauses=[`((requested_at>=? AND requested_at<?)${includeOlder?' OR ('+open+' AND requested_at<?)':''})`];
    const args=[range.start,range.end,...(includeOlder?[range.start]:[])];
    const party=actor.role==='admin'?q.reseller_id:id(actor.reseller_id);
    if(party){
      const scope=['from_reseller_id=?','to_reseller_id=?'];
      args.push(party,party);
      if(!q.reseller_id&&ctx.hasGrant?.(actor,'view_resellers')){
        scope.push(`(requested_by=? AND EXISTS (SELECT 1 FROM resellers r
          LEFT JOIN reference_reseller_profiles p ON p.reseller_id=r.id
          WHERE (? OR p.parent_reseller_id=?) AND p.deleted_at IS NULL AND
          ((? AND kind='transfer' AND from_reseller_id IS NULL AND r.id=to_reseller_id)
          OR (? AND kind='withdrawal' AND r.id=from_reseller_id))))`);
        args.push(actor.id,Number(ctx.hasGrant(actor,'manage_transfers')),party,Number(ctx.hasGrant(actor,'add_money')),Number(ctx.hasGrant(actor,'withdraw_money')));
      }
      clauses.push('('+scope.join(' OR ')+')');
    }
    for(const field of ['from_reseller_id','to_reseller_id'])if(q[field]){clauses.push(field+'=?');args.push(q[field]);}
    if(status==='open')clauses.push(open);
    else if(status!=='all'){clauses.push('status=?');args.push(status);}
    if(q.currency){clauses.push('currency=?');args.push(q.currency);}
    const search=q.search?.toLowerCase();
    if(payment!=='all'){clauses.push('payment_status=?');args.push(payment==='unpaid'?'not_paid':payment);}
    if(q.kind){clauses.push('kind=?');args.push(choice(q.kind,['transfer','withdrawal'],'transfer kind'));}
    const rows=all(`SELECT * FROM (${TRANSFER_BALANCES_SQL}) WHERE ${clauses.join(' AND ')} ORDER BY requested_at DESC,id`,...args)
      .filter(row=>!search||row.comment.toLowerCase().includes(search)).map(row=>
        actor.role==='reseller'&&row.from_reseller_id!==party&&row.to_reseller_id!==party
          ?{...row,request_only:true,can_record_payment:false}:settlements.decorate(actor,row));
    const page=paginate(rows,q);
    labelTransfers(page.items);
    return {...page,range,includes_older_open:includeOlder,local_only:true,external_delivery:false};
  };
  api.getUser=(actor,subscriberId)=>{
    const sub=scopedSub(actor,subscriberId),now=Date.now(),core=(service.displaySubscribers?service.displaySubscribers(actor,now,sub.id):service.listSubscribers(actor,now,sub.id))[0];if(!core)fail(404,'User not found');const user=userRow(actor,core);
    user.profile_mac_address=user.mac_address;
    user.configured_framed_ip=sub.static_ip;
    const invoices=service.listInvoices(actor,now,sub.id),sessions=all('SELECT s.id,s.acct_session_id session_id,s.framed_ip,s.started_at,s.ended_at,s.last_seen,s.session_time,s.input_bytes,s.output_bytes,n.name nas_name FROM sessions s JOIN nas n ON n.id=s.nas_id WHERE s.subscriber_id=? ORDER BY s.last_seen DESC LIMIT 500',sub.id);
    // Keep the original totals when a historical bucket has no split or only partial coverage.
    const daily=all(`SELECT day,chargeable_bytes,bypass_bytes,${directionColumns},free_time_bytes,network_bypass_bytes
      FROM daily_usage LEFT JOIN daily_usage_split USING(subscriber_id,day)
      WHERE subscriber_id=? ORDER BY day DESC LIMIT 366`,sub.id).map(withDirections);
    // Only today's bucket has a known base allowance. Don't apply a user's
    // current plan to periods that may have been measured under another plan.
    const currentDay=ctx.currentQuotaDay?.(now);
    const today=daily.find(row=>row.day===currentDay);
    if(today)today.quota_bytes=core.quota_bytes;
    const monthly=all(`SELECT month,chargeable_bytes,${directionColumns},free_time_bytes,network_bypass_bytes
      FROM policy_monthly_usage LEFT JOIN monthly_usage_split USING(subscriber_id,month)
      WHERE subscriber_id=? ORDER BY month DESC LIMIT 36`,sub.id).map(withDirections);
    const counters=all('SELECT u.*,c.name counter_name FROM service_counter_usage u JOIN service_counters c ON c.id=u.counter_id WHERE u.subscriber_id=? ORDER BY u.day DESC,c.name LIMIT 1000',sub.id);
    const events=all('SELECT e.id,e.type,e.summary,e.details_json,e.created_at,o.name operator_name FROM reference_user_events e LEFT JOIN operators o ON o.id=e.operator_id WHERE e.subscriber_id=? ORDER BY e.created_at DESC,e.id LIMIT 500',sub.id).map(({details_json,...row})=>({...row,details:JSON.parse(details_json)}));
    const refills=invoices.filter(row=>row.kind==='refill').map(row=>({...row,credit:get('SELECT day,quota_bytes,created_at FROM policy_refill_credits WHERE invoice_id=?',row.id),used_bytes:null,usage_allocation_supported:false}));
    const info={...user,password_configured:!user.provisioning_required,password_read:false,discount_supported:user.discount_supported,unsupported:{...(!user.discount_supported?{discount:'Discounts require separate customer invoicing.'}:{}),custom_first_expiry:'Use the billing controls to manage the service period.',mac_binding:'A stored MAC describes the device. Change access bindings separately.'}};
    const canCorrect=(actor.role==='admin'||!!ctx.hasGrant?.(actor,'manage_subscriber_corrections'))&&!actor.read_only&&!user.archived_at;
    if(canCorrect)delete info.unsupported.custom_first_expiry;
    return{user,revision:user.revision,tabs:{overview:{user,today:today??null,sessions:sessions.slice(0,10),invoices:{pending:invoices.filter(row=>row.status==='pending').length,paid:invoices.filter(row=>row.status==='paid').length},wallet:user.wallet},info,location:{latitude:user.latitude,longitude:user.longitude,revision:user.revision},documents:api.userDocuments(actor,sub.id),quota:{daily,monthly,hourly:[],hourly_supported:true,measured_history_only:true},live_graph:{sessions,series:[],live_stream_supported:false,help:'Accounting snapshots are retained; no per-second traffic stream has been recorded.'},invoices:{items:invoices.slice(0,500),total:invoices.length,limit:500},wallet:api.getWallet(actor,{owner_kind:'subscriber',owner_id:sub.id,page_size:100}),counters:{items:counters,limit:1000},refills:{items:refills,total:refills.length},logs:{items:events,authentication_replies:[],authentication_reply_history_supported:false,measured_events_only:true}},capabilities:{...capabilities,admin_correction:canCorrect,custom_first_expiry:canCorrect,own_price:user.own_price_editable,discount:user.discount_supported}};
  };
  api.disconnectUser=(actor,subscriberId,data)=>{keys(data,['revision','request_id']);const sub=scopedSub(actor,subscriberId);return operation(actor,data.request_id,'disconnect-user',{subscriber_id:subscriberId,...data},()=>{revision(data,profile(sub.id).revision);const changed=ctx.disconnectSessions(actor,sub.id);service.reconcile([sub.id]);event(actor,sub,'disconnect','Controlled disconnect requested',{sessions:changed});return{queued_sessions:changed,confirmed:false,help:'Delivery is confirmed only by the existing CoA acknowledgement/session state.'};});};
  api.renewUser=(actor,subscriberId,data)=>{keys(data,['request_id',...(ctx.purchaseServiceInvoice?['quote_token','expected_valid_until']:[])]);if(ctx.purchaseServiceInvoice)ctx.purchaseServiceInvoice({actor,authorize_only:true});const sub=scopedSub(actor,subscriberId);if(!api.referenceAccessAllowed(sub))fail(409,'Restore this user before creating a renewal');return operation(actor,data.request_id,'renew-user',{subscriber_id:sub.id,...data},()=>{const fresh=scopedSub(actor,sub.id),pending=get('SELECT id FROM invoices WHERE subscriber_id=? AND kind=\'service\' AND status=\'pending\'',sub.id),invoice=service.createInvoice(actor,{subscriber_id:sub.id});if(!ctx.purchaseServiceInvoice)return invoice;const purchase=ctx.purchaseServiceInvoice({actor,sub:fresh,invoice,mode:'renew',quote_token:data.quote_token,expected_valid_until:data.expected_valid_until,pending_invoice_id:pending?.id??null,request_id:data.request_id});return {...purchase.invoice,purchase};});};
  api.refillUser=(actor,subscriberId,data)=>{keys(data,['refill_id','request_id']);const sub=scopedSub(actor,subscriberId);return operation(actor,data.request_id,'refill-user',{subscriber_id:sub.id,...data},()=>service.createRefillInvoice(actor,{subscriber_id:sub.id,refill_id:id(data.refill_id,'Refill ID')}));};
  api.recordPolicyEvent=data=>{
    keys(data,['subscriber_id','type','level','policy_kind','counter_id','description','event_time','event_id']);const sub=get('SELECT id,reseller_id FROM subscribers WHERE id=?',id(data.subscriber_id));if(!sub)fail(404,'User not found');const type=choice(data.type,['fup','counter_fup'],'policy event type'),level=integer(data.level??0,'FUP level',0,1000),kind=choice(data.policy_kind??'daily',['daily','monthly'],'policy kind');if(data.counter_id&&!get('SELECT id FROM service_counters WHERE id=?',id(data.counter_id)))fail(400,'Counter not found');const when=data.event_time??iso();if(typeof when!=='string'||!Number.isFinite(Date.parse(when))||Date.parse(when)>Date.now()+300000)fail(400,'Invalid policy event time');const eventId=data.event_id===undefined?randomId():id(data.event_id,'Event ID'),details={level,policy_kind:kind,counter_id:data.counter_id??null,description:text(data.description??'','Description',500,true)};
    return tx(()=>{const previous=get('SELECT * FROM reference_user_events WHERE id=?',eventId);if(previous){if(previous.subscriber_id!==sub.id||previous.type!==type||previous.details_json!==JSON.stringify(details))fail(409,'Policy event ID already has different data');return{recorded:false};}run('INSERT INTO reference_user_events VALUES(?,?,?,?,?,?,?,?)',eventId,sub.id,sub.reseller_id,null,type,type==='fup'?'FUP transition observed':'Counter policy transition observed',JSON.stringify(details),new Date(when).toISOString());return{recorded:true};});
  };
  api.report=(actor,reportName,query={})=>{
    actorCheck(actor);const q=queryObject(query),range=dateRange(q);if(q.reseller_id)scopedReseller(actor,q.reseller_id);const search=(q.search??'').toLowerCase(),scope=actor.role==='admin'?'':' AND s.reseller_id=?',args=actor.role==='admin'?[]:[actor.reseller_id];let rows,meta={range,measured_history_only:true};
    if(['fup-log','counter-fup-log'].includes(reportName)){
      const type=reportName==='fup-log'?'fup':'counter_fup';rows=all(`SELECT e.id,e.subscriber_id,e.type,e.summary,e.details_json,e.created_at,s.username,s.name,s.reseller_id,p.name plan_name,r.name reseller_name FROM reference_user_events e JOIN subscribers s ON s.id=e.subscriber_id JOIN plans p ON p.id=s.plan_id LEFT JOIN resellers r ON r.id=s.reseller_id WHERE e.type=? AND e.created_at>=? AND e.created_at<?${scope} ORDER BY e.created_at DESC,e.id`,type,range.start,range.end,...args).map(({details_json,...row})=>({...row,...JSON.parse(details_json)}));if(q.period!==undefined&&q.period!=='all'){choice(q.period,['daily','monthly'],'FUP period');rows=rows.filter(row=>row.policy_kind===q.period);}meta={...meta,history_source:'Recorded policy transition events only; earlier unrecorded transitions are unavailable.',historical_backfill:false};
    }else if(reportName==='counter-statistics'){
      rows=all(`SELECT u.*,s.username,s.name,s.reseller_id,s.plan_id,p.name plan_name,c.name counter_name,r.name reseller_name FROM service_counter_usage u JOIN subscribers s ON s.id=u.subscriber_id JOIN plans p ON p.id=s.plan_id JOIN service_counters c ON c.id=u.counter_id LEFT JOIN resellers r ON r.id=s.reseller_id WHERE u.day>=? AND u.day<=?${scope} ORDER BY u.day DESC,s.username,c.name`,range.from,range.to,...args).map(row=>({...row,quota_bytes:row.chargeable_bytes,free_quota_bytes:row.bypass_bytes,peak_quota_bytes:row.peak_quota_bytes}));if(q.counter_id)rows=rows.filter(row=>row.counter_id===q.counter_id);if(q.period==='monthly'){const grouped=new Map();for(const row of rows){const key=[row.subscriber_id,row.counter_id,row.day.slice(0,7)].join(':');if(!grouped.has(key))grouped.set(key,{...row,day:row.day.slice(0,7),download_bytes:0,upload_bytes:0,chargeable_bytes:0,bypass_bytes:0,quota_bytes:0,free_quota_bytes:0,peak_quota_bytes:0});const group=grouped.get(key);group.peak_quota_bytes=group.peak_quota_bytes==null||row.peak_quota_bytes==null?null:group.peak_quota_bytes+row.peak_quota_bytes;for(const field of['download_bytes','upload_bytes','chargeable_bytes','bypass_bytes','quota_bytes','free_quota_bytes'])group[field]+=row[field];}rows=[...grouped.values()];}else if(q.period!==undefined)choice(q.period,['daily'],'counter period');meta={...meta,peak_quota_supported:true};
    }else if(reportName==='payments'){
      rows=all(`SELECT pay.id,pay.invoice_id,pay.amount_cents,pay.reference,pay.created_at,i.currency,i.kind,i.subscriber_id,i.plan_id,i.plan_name,s.username,s.name,s.reseller_id,r.name reseller_name,${paymentSource.method} payment_method
        FROM payments pay JOIN invoices i ON i.id=pay.invoice_id JOIN subscribers s ON s.id=i.subscriber_id LEFT JOIN resellers r ON r.id=s.reseller_id ${paymentSource.join}
        WHERE pay.created_at>=? AND pay.created_at<?${scope} GROUP BY pay.id ORDER BY pay.created_at DESC,pay.id`,range.start,range.end,...args);
    }else if(reportName==='wallet'){
      if((q.owner_kind||q.owner_id)&&!q.from&&!q.to&&!q.service_id&&!q.reseller_id)return api.getWallet(actor,q);
      const owner=q.owner_kind||q.owner_id?walletOwner(actor,q.owner_kind??(actor.role==='reseller'?'reseller':'subscriber'),q.owner_id??actor.reseller_id):null;
      const ownerReseller="CASE a.owner_kind WHEN 'reseller' THEN r.id WHEN 'subscriber' THEN s.reseller_id ELSE c.reseller_id END";
      rows=all(`SELECT e.id,e.amount_cents,e.balance_after_cents,e.type,e.invoice_id,e.note,e.created_at,o.name operator_name,
          a.owner_kind,a.owner_id,a.currency,${ownerReseller} reseller_id,COALESCE(billed.username,s.username) username,
          CASE WHEN billed.id IS NOT NULL THEN i.plan_id END plan_id,COALESCE(s.name,c.name,r.name) owner_name
        FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id JOIN operators o ON o.id=e.operator_id
        LEFT JOIN subscribers s ON a.owner_kind='subscriber' AND s.id=a.owner_id
        LEFT JOIN reference_customers c ON a.owner_kind='customer' AND c.id=a.owner_id
        LEFT JOIN resellers r ON a.owner_kind='reseller' AND r.id=a.owner_id
        LEFT JOIN invoices i ON i.id=e.invoice_id AND i.currency=a.currency
        LEFT JOIN subscribers billed ON billed.id=i.subscriber_id AND billed.reseller_id IS (${ownerReseller})
        WHERE e.created_at>=? AND e.created_at<?${actor.role==='admin'?'':' AND ('+ownerReseller+')=?'}${owner?' AND a.owner_kind=? AND a.owner_id=?':''}
        ORDER BY e.created_at DESC,e.id`,range.start,range.end,...(actor.role==='admin'?[]:[actor.reseller_id]),...(owner?[owner.kind,owner.id]:[]));
      meta={...meta,local_only:true,external_delivery:false};
    }
    else fail(404,'Report not found');
    rows=rows.filter(row=>inScopeFilter(actor,row.reseller_id,q)&&(!q.service_id||(row.plan_id??(row.subscriber_id?get('SELECT plan_id FROM subscribers WHERE id=?',row.subscriber_id)?.plan_id:null))===q.service_id)&&(!q.currency||row.currency===q.currency)&&(!search||`${row.username??''} ${row.name??row.owner_name??''}`.toLowerCase().includes(search)));
    if(rows.length>100000)fail(413,'Report exceeds its supported row bound');return{...paginate(rows,q),...meta};
  };
  const selectionGroup=createSelectionGroups({ctx,operation,actorCheck,update:api.updateUser,disconnect:api.disconnectUser,keys,fail});
  let pppSetup;
  api.handle=({actor,method,path,body={},query={},sessionBinding})=>{
    if(typeof path!=='string'||path.length>512)return undefined;
    if(path==='/users/selection'){
      if(method!=='POST')fail(405,'Use POST for shared actions');
      if(Object.keys(query).length)fail(400,'Shared actions do not accept query parameters');
      return {data:selectionGroup(actor,body)};
    }
    if(path==='/users/ppp-setup'){
      actorCheck(actor,!ctx.hasGrant?.(actor,'manage_ppp_setup'));
      pppSetup??=createPppSetup({ctx,operationKey,update:api.updateUser});
      return {data:pppSetup({actor,method,body,query,sessionBinding})};
    }
    const customerResult=retail.handle({actor,method,path,body,query});
    if(customerResult)return customerResult;
    const respond=(data,status=200)=>({data,...(status===200?{}:{status})});
    // A browser keeps its own non-exportable key for an opt-in personal copy.
    // Bind it to the authenticated admin and one profile. No password, hash,
    // local key or encrypted copy is read or accepted by this endpoint.
    if(path==='/personal-copy/context'){
      if(method!=='POST')fail(405,'Use POST for a profile context.');
      actorCheck(actor,!ctx.hasGrant?.(actor,'use_personal_copy'));
      if(actor.read_only||!ctx.hasGrant?.(actor,'use_personal_copy')&&!get("SELECT 1 FROM operators WHERE id=? AND role='admin' AND status='active'",actor.id))
        fail(403,'Full administrator access required.');
      keys(query,[]);keys(body,['kind','id']);
      const kind=choice(body.kind,['subscriber','reseller'],'account type'),recordId=id(body.id);
      const found=kind==='subscriber'
        ?get('SELECT id FROM subscribers WHERE id=?',recordId)
        :get('SELECT id FROM resellers WHERE id=?',recordId);
      if(!found)fail(404,'Account not found.');
      const context=createHmac('sha256',operationKey).update('nexus-personal-copy-v1\0')
        .update(JSON.stringify([actor.id,kind,found.id])).digest('hex');
      return respond({operator_id:actor.id,context});
    }
    const only=(allowed,callback)=>{if(!allowed.includes(method))fail(405,`Use ${allowed.join(' or ')} for this resource`);return callback();};
    if(path==='/users')return only(['GET','POST'],()=>respond(method==='GET'?api.listUsers(actor,query):api.createUser(actor,body),method==='POST'?201:200));
    if(path==='/users/subresellers')return only(['GET'],()=>respond(subresellerUsers(actor)));
    if(path==='/users/directory')return only(['GET'],()=>respond(directory(actor,query)));
    if(path==='/users/export')return only(['GET'],()=>respond(api.listUsers(actor,query,{exportAll:true})));
    if(path==='/users/archived')return only(['GET'],()=>respond(api.listUsers(actor,{...query,status:'archived'})));
    if(path==='/users/locations')return only(['GET'],()=>{const result=api.listUsers(actor,query);return respond({...result,items:result.items.map(({id,username,name,latitude,longitude,revision})=>({id,username,name,latitude,longitude,revision})),map_provider_configured:false});});
    if(path==='/users/bulk')return only(['POST'],()=>respond(api.bulkUsers(actor,body)));
    if(path==='/users/cancel-line')return only(['GET'],()=>respond(api.listLineRequests(actor,query)));
    if(['/users/fup-log','/users/counter-fup-log','/users/counter-statistics'].includes(path))return only(['GET'],()=>respond(api.report(actor,path.slice('/users/'.length),query)));
    let match=path.match(/^\/users\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/);
    if(match){const userId=decodeURIComponent(match[1]),action=match[2],child=match[3],final=match[4];if(!action)return only(['GET','PATCH','DELETE'],()=>respond(method==='GET'?api.getUser(actor,userId):method==='PATCH'?api.updateUser(actor,userId,body):api.archiveUser(actor,userId,body)));
      if(action==='documents'&&child&&!final)return only(['PATCH','DELETE'],()=>respond(method==='PATCH'?api.updateUserDocument(actor,userId,decodeURIComponent(child),body):api.deleteUserDocument(actor,userId,decodeURIComponent(child),body)));
      if(action==='documents'&&method==='POST')return respond(api.createUserDocument(actor,userId,body),201);
      if(action==='wallet'&&child==='pay-invoice'&&!final)return only(['POST'],()=>respond(api.payInvoiceFromWallet(actor,{...body,owner_kind:'subscriber',owner_id:userId})));
      if(action==='wallet'&&method==='POST'&&!child)return respond(api.adjustWallet(actor,{...body,owner_kind:'subscriber',owner_id:userId}));
      if(action==='location'&&method==='PATCH'&&!child){
        keys(body,['revision','latitude','longitude','address','region','building']);
        return respond(api.updateUser(actor,userId,body));
      }
      if(TABS.includes(action.replaceAll('-','_'))&&!child)return only(['GET'],()=>respond(api.getUser(actor,userId).tabs[action.replaceAll('-','_')]));
      if(['archive','restore','disconnect','renew','refills','line-requests'].includes(action)&&!child)return only(['POST'],()=>respond(({archive:api.archiveUser,restore:api.restoreUser,disconnect:api.disconnectUser,renew:api.renewUser,refills:api.refillUser,'line-requests':api.createLineRequest})[action](actor,userId,body)));
    }
    match=path.match(/^\/line-requests\/([^/]+)\/(approve|reject|withdraw)$/);if(match)return only(['POST'],()=>respond(api.decideLineRequest(actor,decodeURIComponent(match[1]),match[2],body)));
    if(path==='/customers')return only(['GET','POST'],()=>respond(method==='GET'?api.listCustomers(actor,query):api.createCustomer(actor,body),method==='POST'?201:200));
    match=path.match(/^\/customers\/([^/]+)$/);if(match)return only(['GET','PATCH','DELETE'],()=>respond(method==='GET'?api.getCustomer(actor,decodeURIComponent(match[1])):method==='PATCH'?api.updateCustomer(actor,decodeURIComponent(match[1]),body):api.deleteCustomer(actor,decodeURIComponent(match[1]),body)));
    if(path==='/resellers/subpassword')return only(['POST'],()=>respond(tx(()=>{
      actorCheck(actor);
      keys(body,['reseller_id','revision','login','new_password']);
      if(actor.role!=='reseller'||actor.read_only||!actor.reseller_id||
        !ctx.hasGrant(actor,'view_resellers')||!ctx.hasGrant(actor,'change_subreseller_passwords'))
        fail(403,'Subreseller password permission required');
      const target=id(body.reseller_id),profile=resellerProfile(target);
      if(target===actor.reseller_id||profile.deleted_at||profile.parent_reseller_id!==actor.reseller_id||
        !canManageGroup(actor,profile.settings.dashboard_group_id))
        fail(403,'Choose a direct subreseller within your permissions');
      revision(body,profile.revision);
      const op=primaryResellerOperator(target);
      if(!op||op.email!==body.login)fail(409,'Dashboard login changed. Reload the reseller list.');
      const hash=hashPassword(resellerPassword(body.new_password));
      run('UPDATE operators SET password_hash=? WHERE id=?',hash,op.id);
      run('DELETE FROM login_sessions WHERE operator_id=?',op.id);
      run('UPDATE reference_reseller_profiles SET revision=revision+1,updated_at=? WHERE reseller_id=?',iso(),target);
      audit(actor,'Subreseller dashboard password changed',op.email,target);
      return {changed:true};
    })));
    if(path==='/resellers/subservices')return only(['GET','POST'],()=>{
      actorCheck(actor);
      if(method==='POST'){
        const fields=['plan_id','price_cents','enabled','limit_mode','limit_value'];
        if(body?.changes!==undefined){
          keys(body,['reseller_id','changes','markup_bps']);
          if(!Array.isArray(body.changes)||(!body.changes.length&&body.markup_bps===undefined)||body.changes.length>1000)fail(400,'Choose 1 to 1000 services');
          for(const row of body.changes)keys(row,[...fields,'custom_bps'],'service field');
        }else keys(body,['reseller_id',...fields],'service field');
      }
      const result=ctx.subresellerServices(actor,method==='POST'?body:null,query.reseller_id);
      if(method==='GET')for(const p of result.partners)p.login=primaryResellerOperator(p.id)?.email??null;
      return respond(result);
    });
    if(path==='/resellers/admin-list')return only(['GET'],()=>respond(api.listReferenceResellers(actor,{...query,permission_group:'admin_reseller'})));
    if(path==='/resellers')return only(['GET','POST'],()=>respond(method==='GET'?api.listReferenceResellers(actor,query):api.createReferenceReseller(actor,body),method==='POST'?201:200));
    match=path.match(/^\/resellers\/([^/]+)$/);if(match)return only(['GET','PATCH','DELETE'],()=>respond(method==='GET'?api.getReferenceReseller(actor,decodeURIComponent(match[1])):method==='PATCH'?api.updateReferenceReseller(actor,decodeURIComponent(match[1]),body):api.deleteReferenceReseller(actor,decodeURIComponent(match[1]),body)));
    if(path==='/money/my-balance')return only(['GET'],()=>{
      actorCheck(actor);keys(query,[]);
      const current=ctx.projectActor?.(actor);
      if(current?.role!=='reseller'||current.read_only||!current.reseller_id||current.reseller_id!==actor.reseller_id)
        fail(403,'A reseller wallet is required');
      const code=currency();
      return respond({currency:code,balance_cents:balance(accountFor({kind:'reseller',id:current.reseller_id},code))});
    });
    if(path==='/money/wallet')return only(['GET','POST'],()=>respond(method==='GET'?api.getWallet(actor,query):api.adjustWallet(actor,body)));
    if(path==='/money/wallet/pay-invoice')return only(['POST'],()=>respond(api.payInvoiceFromWallet(actor,body)));
    if(path==='/money/preview')return only(['GET'],()=>{
      const q=queryObject(query,['kind']),rid=id(q.reseller_id),code=currency();
      choice(q.kind,['transfer','withdrawal'],'money request kind');
      if(actor.role==='admin')scopedReseller(actor,rid);
      else if(!moneyTargets(actor,q.kind).some(r=>r.id===rid))fail(404,'Reseller not found');
      requireOpenReseller(rid);
      const profile=resellerProfile(rid).settings;
      return respond({currency:code,balance_cents:balance(accountFor({kind:'reseller',id:rid},code)),
        credit_limit_cents:profile.credit_limit_cents??0,credit_limit_currency:profile.credit_limit_currency||code,
        credit_enabled:creditLimit(get,rid,code)>0});
    });
    if(path==='/money/targets')return only(['GET'],()=>respond({items:moneyTargets(actor,queryObject(query,['kind']).kind)}));
    if(['/money/transfers','/money/transfer'].includes(path))return only(['GET','POST'],()=>respond(method==='GET'?api.listTransfers(actor,query):api.createTransfer(actor,body),method==='POST'?201:200));
    if(['/money/withdrawals','/money/withdraw'].includes(path))return only(['POST'],()=>respond(api.createTransfer(actor,body,'withdrawal'),201));
    if(path==='/money/pending')return only(['GET'],()=>respond(api.listTransfers(actor,{status:'open',...query})));
    match=path.match(/^\/money\/transfers\/([^/]+)\/payments$/);
    if(match)return only(['GET','POST'],()=>respond(method==='GET'?api.transferPayments(actor,decodeURIComponent(match[1])):
      api.recordTransferPayment(actor,decodeURIComponent(match[1]),body),method==='POST'?201:200));
    match=path.match(/^\/money\/transfers\/([^/]+)(?:\/(approve|reject|mark-paid))?$/);if(match)return only(match[2]?['POST']:['GET'],()=>respond(match[2]?api.decideTransfer(actor,decodeURIComponent(match[1]),match[2],body):settlements.read(actor,decodeURIComponent(match[1]))));
    match=path.match(/^\/reports\/(fup-log|counter-fup-log|counter-statistics|payments|wallet)$/);if(match)return only(['GET'],()=>respond(api.report(actor,match[1],query)));
    return undefined;
  };
  return api;
}
