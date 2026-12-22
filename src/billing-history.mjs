// This is an archive, not a source for prepaid payments, wallet movements or
// service validity. Monetary values retain the source's original precision.
const decimalColumn=name=>`${name} TEXT CHECK(${name} IS NULL OR (
  length(${name}) BETWEEN 1 AND 128 AND instr(${name},char(0))=0
  AND ${name} NOT GLOB '*[^0-9.+-]*' AND substr(${name},2) NOT GLOB '*[+-]*'
  AND (${name} GLOB '[0-9]*' OR ${name} GLOB '[+-][0-9]*')
  AND ${name} NOT GLOB '*.*.*' AND ${name} GLOB '*[0-9]'))`;

export const BILLING_HISTORY_SCHEMA=`
CREATE TABLE IF NOT EXISTS billing_history(
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK(length(trim(source)) BETWEEN 1 AND 255),
  history TEXT NOT NULL CHECK(history IN ('invoices','transactions','receipts')),
  source_id TEXT NOT NULL CHECK(length(trim(source_id)) BETWEEN 1 AND 256),
  occurred_at TEXT CHECK(occurred_at IS NULL OR (substr(occurred_at,12,2)<'24' AND strftime('%Y-%m-%dT%H:%M:%fZ',occurred_at) IS occurred_at)),
  category TEXT, status TEXT,
  currency TEXT NOT NULL CHECK(currency='UNKNOWN' OR currency GLOB '[A-Z][A-Z][A-Z]'),
  ${decimalColumn('amount')}, ${decimalColumn('paid')}, ${decimalColumn('debt')},
  source_reseller_id TEXT, source_subscriber_id TEXT, source_service_id TEXT,
  reseller_id TEXT REFERENCES resellers(id), subscriber_id TEXT REFERENCES subscribers(id), service_id TEXT REFERENCES plans(id),
  reseller_name TEXT, username TEXT, subscriber_name TEXT, product TEXT,
  invoice_ref TEXT, transaction_ref TEXT, receipt_ref TEXT,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK(length(details_json)<=32768 AND json_valid(details_json) AND json_type(details_json)='object'),
  UNIQUE(source,history,source_id)
) STRICT;
CREATE INDEX IF NOT EXISTS billing_history_dates ON billing_history(history,occurred_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS billing_history_resellers ON billing_history(history,reseller_id,occurred_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS billing_history_users ON billing_history(history,subscriber_id,occurred_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS billing_history_services ON billing_history(history,service_id,occurred_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS billing_history_amounts ON billing_history(history,currency,amount,paid,debt);
CREATE TRIGGER IF NOT EXISTS billing_history_immutable BEFORE UPDATE ON billing_history
  BEGIN SELECT RAISE(ABORT,'Imported billing history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS billing_history_retained BEFORE DELETE ON billing_history
  BEGIN SELECT RAISE(ABORT,'Imported billing history must be retained'); END;
CREATE TABLE IF NOT EXISTS imported_archives(
  source TEXT NOT NULL CHECK(length(trim(source)) BETWEEN 1 AND 255),
  source_id TEXT NOT NULL CHECK(length(trim(source_id)) BETWEEN 1 AND 256),
  username TEXT, shortname TEXT, mobile TEXT, reseller TEXT, service TEXT, address TEXT,
  service_expiry TEXT, date_created TEXT, deleted_date TEXT, price TEXT,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details_json) AND json_type(details_json)='object'),
  PRIMARY KEY(source,source_id)
) STRICT;
CREATE INDEX IF NOT EXISTS imported_archives_deleted ON imported_archives(deleted_date DESC,source,source_id);
CREATE TRIGGER IF NOT EXISTS imported_archives_immutable BEFORE UPDATE ON imported_archives
  BEGIN SELECT RAISE(ABORT,'Imported subscriber snapshots are immutable'); END;
CREATE TRIGGER IF NOT EXISTS imported_archives_retained BEFORE DELETE ON imported_archives
  BEGIN SELECT RAISE(ABORT,'Imported subscriber snapshots must be retained'); END;
`;

// Keep this allowlist on both sides of the import boundary. Even older imports
// must never turn an arbitrary source object into a response payload.
const allowedDetails=new Set(`
  invoice_number invoice_type invoice_status invoice_date invoice_id invoice_ref
  transaction_number transaction_id transaction_type transaction_status transaction_date transaction_ref
  payment_id payment_number payment_status payment_type payment_method payment_date payment_ref
  receipt_number receipt_id receipt_date receipt_ref receipt_type reference method type category status
  reseller_id reseller_name reseller_login parent_reseller parent_reseller_id parent_reseller_name
  from_reseller to_reseller from_reseller_id to_reseller_id from_username to_username from_user_id to_user_id
  user_id username subscriber_id subscriber_name customer_id customer_name customer_number account_type
  service_id service_name plan_id plan_name product product_id product_name package_name
  old_service new_service previous_service next_service service_type duration duration_unit
  quantity unit unit_price base_price price cost subtotal discount discount_percent discount_amount
  tax tax_percent tax_amount vat vat_percent vat_amount fee fees commission commission_amount
  gross net total total_amount amount paid debt unpaid amount_paid amount_due paid_amount due_amount
  amount_before amount_after balance balance_before balance_after amount_left remaining remaining_amount
  currency currency_code exchange_rate original_currency original_amount debit credit is_paid is_refunded
  is_cancelled is_approved approved rejected reversed refund_id refund_amount reversal_id
  created_at updated_at issued_at due_at paid_at approved_at posted_at cancelled_at refunded_at
  expires_at valid_from valid_until period_start period_end start_date end_date date time timezone
  local_date source_date source_time source_timezone operator_name cashier_name agent_name
  issuedate duedate paid_on paid collector_id item_id trans_id created_by description transdate
  comment paidon oldbalance newbalance expiry_date servicename done_by reference_number basic_amount
  payee_id payer_id payee payer translog_id
`.trim().split(/\s+/));

const administrativeDetails=new Set(`
  collector_id created_by done_by payee_id payer_id payee payer reseller_id reseller_login parent_reseller_id
  from_reseller_id to_reseller_id from_user_id to_user_id user_id subscriber_id customer_id customer_number
  operator_name cashier_name agent_name description comment
`.trim().split(/\s+/));

export function normalizeBillingHistoryDetails(value,admin=true) {
  const out={};
  if(!value||typeof value!=='object'||Array.isArray(value))return out;
  for(const [key,item] of Object.entries(value)){
    if(!allowedDetails.has(key)||(!admin&&administrativeDetails.has(key)))continue;
    if(typeof item==='boolean'||Number.isSafeInteger(item))out[key]=item;
    else if(typeof item==='string'&&item.length<=(['description','comment'].includes(key)?8192:512)
      &&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item)&&item.trim()
      &&(['description','comment'].includes(key)||!/[\n\r\t]/.test(item)))out[key]=item;
  }
  return out;
}

// SQLite numeric affinity and SUM() lose precision on long fractional values.
// Retain the greatest decimal scale encountered in each currency and field.
function addDecimal(total,value,frequency) {
  if(value==null)return total;
  const [whole,fraction='']=value.split('.');
  const scale=Math.max(total?.scale??0,fraction.length);
  const digits=BigInt(whole+fraction)*BigInt(frequency)*10n**BigInt(scale-fraction.length);
  return {scale,digits:digits+(total?total.digits*10n**BigInt(scale-total.scale):0n)};
}

function decimalString(total) {
  if(!total)return null;
  const {digits,scale}=total;
  if(!scale)return String(digits);
  const value=String(digits<0n?-digits:digits).padStart(scale+1,'0');
  return (digits<0n?'-':'')+value.slice(0,-scale)+'.'+value.slice(-scale);
}

const supportedKeys=new Set(['history','subscriber_id','reseller_id','service_id','from','to','status','category','search','page','page_size']);
const searchable=['source_id','invoice_ref','transaction_ref','receipt_ref','reseller_name','subscriber_name','username','product','status','category','currency','amount'];
const archiveColumns=['source_id','username','shortname','mobile','reseller','service','address','service_expiry','date_created','deleted_date','price'];
const registered=new WeakSet();

export function createBillingHistory({hasGrant,db,get,all,check,fail}) {
  // Cache only grouped amounts, never whole rows. The immutable archive grows
  // by insertion. Current subscriber assignments can change independently.
  const summaries=new Map();
  let archiveStamp;

  function totals(actor,where,args,cache) {
    const stamp=get(`SELECT (SELECT COUNT(*) FROM billing_history) n,(SELECT MAX(id) FROM billing_history) last_id`);
    const nextStamp=stamp.n+':'+stamp.last_id;
    if(nextStamp!==archiveStamp){summaries.clear();archiveStamp=nextStamp;}
    const ownership=actor.role==='admin'?null:get(`SELECT json_group_array(id ORDER BY id) users
      FROM subscribers WHERE reseller_id=?`,actor.reseller_id).users;
    const cacheKey=JSON.stringify([where,args,ownership]);
    if(cache&&summaries.has(cacheKey))return summaries.get(cacheKey).map(row=>({...row}));
    // Recurring services often have many identical prices. SQLite counts
    // each distinct tuple first, so exact decimal arithmetic runs once per
    // price rather than once per invoice.
    const rows=all(`SELECT currency,SUM(n) count,
      SUM(CASE WHEN amount IS NULL THEN 0 ELSE n END) amount_count,billing_history_sum(amount,n) amount,
      SUM(CASE WHEN paid IS NULL THEN 0 ELSE n END) paid_count,billing_history_sum(paid,n) paid,
      SUM(CASE WHEN debt IS NULL THEN 0 ELSE n END) debt_count,billing_history_sum(debt,n) debt
      FROM (SELECT h.currency,h.amount,h.paid,h.debt,COUNT(*) n ${where}
        GROUP BY h.currency,h.amount,h.paid,h.debt)
      GROUP BY currency ORDER BY currency`,...args);
    if(cache){
      if(summaries.size>=16)summaries.delete(summaries.keys().next().value);
      summaries.set(cacheKey,rows.map(row=>({...row})));
    }
    return rows;
  }
  function pageNumber(value,label,defaultValue,max) {
    if(value===undefined)return defaultValue;
    if(typeof value!=='string'||!/^\d{1,10}$/.test(value)||Number(value)<1||Number(value)>max)
      fail(400,`Choose a ${label} between 1 and ${max}`);
    return Number(value);
  }

  // Historical subscriber details can outlive a local account. They do not
  // confer ownership or a right to restore the original login.
  function archives(actor,q) {
    if((actor.role!=='admin'&&!hasGrant?.(actor,'manage_billing_history'))||actor.read_only)fail(403,'Only administrators can view imported subscriber archives');
    for(const key of Object.keys(q))if(!['history','page','page_size','search'].includes(key))
      fail(400,'Unsupported subscriber archive filter');
    if(q.search!==undefined&&(typeof q.search!=='string'||q.search.length>160||/[\u0000-\u001f\u007f]/.test(q.search)))
      fail(400,'Invalid subscriber archive search');
    const page=pageNumber(q.page,'page number',1,1000000000),page_size=pageNumber(q.page_size,'page size',30,500);
    if(!get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='imported_archives'"))
      return {data:{items:[],total:0,page,page_size}};
    const search=q.search?.trim(),offset=(page-1)*page_size;
    const where=search?' WHERE '+archiveColumns.map(column=>column+" LIKE ? ESCAPE '!'").join(' OR '):'';
    const args=search?archiveColumns.map(()=>'%'+search.replace(/[!_%]/g,'!$&')+'%'):[];
    const total=get('SELECT COUNT(*) n FROM imported_archives'+where,...args).n;
    const items=offset>=total?[]:all(`SELECT ${archiveColumns.join(',')} FROM imported_archives${where}
      ORDER BY deleted_date DESC,source,source_id LIMIT ? OFFSET ?`,...args,page_size,offset);
    return {data:{items,total,page,page_size}};
  }

  function read(actor,q,cache) {
    check(actor);
    if(q.history==='archives')return archives(actor,q);
    if(actor.read_only&&(!Array.isArray(actor.permissions)||!['view_users','view_transactions'].every(p=>actor.permissions.includes(p))))
      fail(403,'Viewing billing history requires user and transaction access');
    if(!['invoices','transactions','receipts'].includes(q.history))fail(400,'Choose a billing history type');
    for(const [key,value] of Object.entries(q)){
      if(!supportedKeys.has(key))fail(400,'Unsupported billing history filter');
      if(typeof value!=='string'||value.length>(key==='search'?160:128)||/[\u0000-\u001f\u007f]/.test(value))
        fail(400,'Invalid billing history filter');
      if(key.endsWith('_id')&&!/^[A-Za-z0-9_-]+$/.test(value))fail(400,'Invalid billing history identifier');
      if(key==='from'||key==='to'){
        const time=Date.parse(value+'T00:00:00Z');
        if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==value)
          fail(400,'Choose valid UTC calendar dates');
      }
    }
    if(q.from&&q.to&&q.from>q.to)fail(400,'The end date must be on or after the start date');
    const page=pageNumber(q.page,'page number',1,1000000000),page_size=pageNumber(q.page_size,'page size',30,500);
    const filters=['h.history=?'],args=[q.history];
    function filter(sql,...values){filters.push(sql);args.push(...values);}
    if(actor.role!=='admin'){
      if(actor.role!=='reseller'||!actor.reseller_id)fail(403,'A reseller account is required');
      if(q.reseller_id&&q.reseller_id!==actor.reseller_id)fail(404,'Reseller not found');
      filter('h.reseller_id=?',actor.reseller_id);
      // Require both historical ownership and a matching present-day user
      // assignment. Unresolved users or services remain admin-only.
      filter(`((h.subscriber_id IS NULL AND h.source_subscriber_id IS NULL AND h.username IS NULL AND h.subscriber_name IS NULL)
        OR EXISTS(SELECT 1 FROM subscribers s WHERE s.id=h.subscriber_id AND s.reseller_id=h.reseller_id))`);
      filter('(h.source_service_id IS NULL OR h.service_id IS NOT NULL)');
    }else if(q.reseller_id)filter('h.reseller_id=?',q.reseller_id);
    if(q.subscriber_id)filter('h.subscriber_id=?',q.subscriber_id);
    if(q.service_id)filter('h.service_id=?',q.service_id);
    if(q.from)filter('h.occurred_at>=?',q.from+'T00:00:00.000Z');
    if(q.to)filter('h.occurred_at<=?',q.to+'T23:59:59.999Z');
    if(q.status)filter('h.status=? COLLATE NOCASE',q.status);
    if(q.category)filter('h.category=? COLLATE NOCASE',q.category);
    if(q.search?.trim())filter('('+searchable.map(col=>"h."+col+" LIKE ? ESCAPE '!'").join(' OR ')+')',
      ...searchable.map(()=>'%'+q.search.trim().replace(/[!_%]/g,'!$&')+'%'));

    const meta={history:q.history,page,page_size,read_only:true,timezone:'UTC'};
    if(!get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='billing_history'"))
      return {data:{...meta,available:false,items:[],total:0,totals_by_currency:[],basis:'No historical billing import is available yet.'}};
    if(!registered.has(db)){
      db.aggregate('billing_history_sum',{start:null,step:addDecimal,result:decimalString});
      registered.add(db);
    }
    const where=' FROM billing_history h WHERE '+filters.join(' AND ');
    const totals_by_currency=totals(actor,where,args,cache);
    const total=totals_by_currency.reduce((sum,row)=>sum+row.count,0);
    const rows=(page-1)*page_size>=total?[]:all(`SELECT h.id,h.history,h.source_id,h.occurred_at,h.category,h.status,h.currency,h.amount,h.paid,h.debt,
      h.reseller_id,h.subscriber_id,h.service_id,h.reseller_name,h.username,h.subscriber_name,h.product,
      h.invoice_ref,h.transaction_ref,h.receipt_ref,h.details_json,
      h.source_reseller_id,h.source_subscriber_id,h.source_service_id
      ${where} ORDER BY h.occurred_at DESC,h.id DESC LIMIT ? OFFSET ?`,...args,page_size,(page-1)*page_size);
    const items=rows.map(({details_json,source_reseller_id,source_subscriber_id,source_service_id,...row})=>{
      const details=normalizeBillingHistoryDetails(JSON.parse(details_json),actor.role==='admin');
      if(actor.role==='admin'){
        if(source_reseller_id)details.source_reseller_id=source_reseller_id;
        if(source_subscriber_id)details.source_subscriber_id=source_subscriber_id;
        if(source_service_id)details.source_service_id=source_service_id;
      }
      return {...row,details};
    });
    return {data:{...meta,available:true,items,total,totals_by_currency,
      basis:'Imported billing history. Totals include only recorded amounts in each currency and do not change current accounts.'}};
  }

  function handle({actor,method,path,query={}}) {
    if(method!=='GET'||path!=='/transactions'||!query||!Object.hasOwn(query,'history'))return undefined;
    // A concurrent import must not change the result between totals and rows.
    if(db.isTransaction)return read(actor,query,false);
    db.exec('BEGIN DEFERRED');
    try{const response=read(actor,query,true);db.exec('COMMIT');return response;}
    catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  return {handle};
}
