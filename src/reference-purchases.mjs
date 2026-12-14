import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TTL=5*60*1000,MAX_MONEY=1000000000,MAX_BALANCE=9000000000000;
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
const defaultFail=(status,message)=>{throw Object.assign(new Error(message),{status});};

// This adapter is used only by the new reference API. The shared core still
// creates unpaid invoices until an explicit core payment is recorded.
export function createReferencePurchases(ctx){
 const {db,service,tx,check,audit,fail=defaultFail}=ctx;
 if(typeof ctx.operationKey!=='string'||!/^[a-f0-9]{64}$/i.test(ctx.operationKey))throw new Error('Purchase operation key is missing or invalid');
 const key=Buffer.from(ctx.operationKey,'hex'),get=ctx.get??((sql,...args)=>db.prepare(sql).get(...args)),run=ctx.run??((sql,...args)=>db.prepare(sql).run(...args));
 const now=ctx.now??Date.now;let bulk=null;
 const mac=(domain,value)=>createHmac('sha256',key).update('nexus-reference-purchases-v1\0'+domain+'\0').update(JSON.stringify(stable(value))).digest('hex');
 const equal=(left,right)=>typeof left==='string'&&typeof right==='string'&&/^[a-f0-9]{64}$/.test(left)&&/^[a-f0-9]{64}$/.test(right)&&timingSafeEqual(Buffer.from(left,'hex'),Buffer.from(right,'hex'));
 function object(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.keys(value).some(name=>!allowed.includes(name)))fail(400,'Unsupported purchase field');return value;}
 function id(value){if(typeof value!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value))fail(400,'Use a valid purchase record identifier');return value;}
 function actorNow(actor){
  check(actor);const op=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);
  if(!op||op.status!=='active')fail(401,'Sign in to continue');
  if(!['admin','reseller'].includes(op.role)||op.role!==actor.role||op.reseller_id!==actor.reseller_id||actor.read_only===true||get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',op.id))fail(403,'This operator cannot purchase prepaid service');
  if(op.role==='reseller'&&(!op.reseller_id||get('SELECT status FROM resellers WHERE id=?',op.reseller_id)?.status!=='active'))fail(403,'An active assigned reseller is required');
  return op;
 }
 function subFor(actor,subscriberId){const sub=get(`SELECT * FROM subscribers WHERE id=?${actor.role==='admin'?'':' AND reseller_id=?'}`,id(subscriberId),...(actor.role==='admin'?[]:[actor.reseller_id]));if(!sub)fail(404,'User not found');const profile=get('SELECT archived_at,settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',sub.id);if(profile&&(profile.archived_at||JSON.parse(profile.settings_json).line_cancelled))fail(409,'Restore this user before purchasing service');return sub;}
 function balance(owner,currency){const row=get('SELECT a.id,COALESCE(SUM(e.amount_cents),0) amount FROM reference_wallet_accounts a LEFT JOIN reference_wallet_entries e ON e.account_id=a.id WHERE a.owner_kind=\'reseller\' AND a.owner_id=? AND a.currency=? GROUP BY a.id',owner,currency);const value=row?.amount??0;if(!Number.isSafeInteger(value)||value<0||value>MAX_BALANCE)fail(409,'Wallet balance requires operator review');return value;}
 function snapshot(actor,sub,invoice,mode,pendingId){
  if(!invoice||invoice.subscriber_id!==sub.id||invoice.kind!=='service'||invoice.status!=='pending'||!Number.isSafeInteger(invoice.amount_cents)||invoice.amount_cents<0||invoice.amount_cents>MAX_MONEY||!/^[A-Z]{3}$/.test(invoice.currency))fail(409,'A valid unpaid service invoice is required');
  const plan=get('SELECT id,price_cents,currency,cycle_days,service_settings_json FROM plans WHERE id=?',sub.plan_id);if(!plan)fail(404,'Service not found');
  if(sub.reseller_id&&get('SELECT status FROM resellers WHERE id=?',sub.reseller_id)?.status!=='active')fail(409,'The assigned reseller is inactive');
  const rule=sub.reseller_id?(get('SELECT price_cents,currency,limit_mode,limit_value,enabled,deleted_at FROM reseller_services WHERE reseller_id=? AND plan_id=?',sub.reseller_id,sub.plan_id)??null):null;
  const profile=get('SELECT settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',sub.id),settings=profile?JSON.parse(profile.settings_json):{};
  return {mode,operator_id:actor.id,operator_role:actor.role,operator_reseller_id:actor.reseller_id,subscriber_id:mode==='renew'?sub.id:null,reseller_id:sub.reseller_id,plan_id:sub.plan_id,invoice_plan_id:invoice.plan_id,pending_invoice_id:mode==='renew'?pendingId:null,amount_cents:invoice.amount_cents,currency:invoice.currency,billing_terms:invoice.billing_terms_json?JSON.parse(invoice.billing_terms_json):{unit:'day',count:invoice.cycle_days,timezone:ctx.timezone??'UTC'},expected_valid_until:mode==='renew'?sub.valid_until:null,own_price:!!settings.own_price,own_price_cents:settings.own_price?settings.own_price_cents:null,pricing_state:{plan,rule,global_currency:get('SELECT currency FROM billing_settings WHERE id=1').currency}};
 }
 function issue(kind,value){const content=Buffer.from(JSON.stringify({v:1,kind,issued_at:now(),digest:mac('state',value)})).toString('base64url');return content+'.'+mac('token',content);}
 function decode(token,kind){
  if(typeof token!=='string'||token.length>1024||!/^[-_A-Za-z0-9]+\.[a-f0-9]{64}$/.test(token))fail(428,'Review a current purchase quote before confirming');
  const [content,signature]=token.split('.');if(!equal(signature,mac('token',content)))fail(409,'The purchase quote is invalid; review a fresh quote');
  let data;try{data=JSON.parse(Buffer.from(content,'base64url').toString('utf8'));}catch{fail(409,'The purchase quote is invalid');}
  if(!data||Object.keys(data).sort().join(',')!=='digest,issued_at,kind,v'||data.v!==1||data.kind!==kind||!Number.isSafeInteger(data.issued_at)||data.issued_at>now()+1000||now()-data.issued_at>TTL||typeof data.digest!=='string')fail(409,'The purchase quote expired; review a fresh quote');return data;
 }
 function verify(token,kind,value){if(!equal(decode(token,kind).digest,mac('state',value)))fail(409,'Price, ownership or service state changed; review a fresh purchase quote');}
 function rollback(work){const marker=Symbol('purchase-preview');let result;try{tx(()=>{result=work();throw marker;});}catch(error){if(error!==marker)throw error;}return result;}
 function quote(s){const before=s.reseller_id?balance(s.reseller_id,s.currency):null,after=before===null?null:before-s.amount_cents;return {mode:s.mode,payment_mode:s.reseller_id?'reseller_wallet':'unpaid_invoice',reseller_id:s.reseller_id,reseller_name:s.reseller_id?get('SELECT name FROM resellers WHERE id=?',s.reseller_id)?.name??null:null,plan_id:s.plan_id,amount_cents:s.amount_cents,currency:s.currency,billing_terms:s.billing_terms,pending_invoice_id:s.pending_invoice_id,expected_valid_until:s.expected_valid_until,wallet_before_cents:before,wallet_after_cents:after,can_purchase:s.reseller_id?after>=0:true,quote_token:issue(s.mode,s),expires_at:new Date(now()+TTL).toISOString(),activation_mode:'full_calendar_period',automatic_currency_conversion:false};}
 function quoteCreate(actor,body){
  object(body,['plan_id','reseller_id','own_price','own_price_cents']);const op=actorNow(actor),planId=id(body.plan_id),owner=op.role==='reseller'?op.reseller_id:body.reseller_id??null;
  if(op.role==='reseller'&&Object.hasOwn(body,'reseller_id')&&body.reseller_id!==owner)fail(403,'Choose your own assigned reseller');if(owner!==null)id(owner);
  if(body.own_price!==undefined&&typeof body.own_price!=='boolean'||body.own_price_cents!==undefined&&body.own_price_cents!==null&&(!Number.isSafeInteger(body.own_price_cents)||body.own_price_cents<0||body.own_price_cents>MAX_MONEY))fail(400,'Choose a valid own price in cents');
  if(op.role!=='admin'&&(body.own_price===true||body.own_price_cents!=null))fail(403,'Only an administrator may set an invoice price');if(body.own_price&&body.own_price_cents==null)fail(400,'An own price requires an amount in cents');
  const s=rollback(()=>{const created=service.createSubscriber(actor,{name:'Uncommitted purchase quote',username:'quote-'+randomBytes(16).toString('hex'),password:randomBytes(24).toString('base64url'),plan_id:planId,reseller_id:owner});const sub=get('SELECT * FROM subscribers WHERE id=?',created.id),invoice=get('SELECT * FROM invoices WHERE subscriber_id=? AND kind=\'service\' AND status=\'pending\'',created.id);if(body.own_price){run('UPDATE invoices SET amount_cents=? WHERE id=?',body.own_price_cents,invoice.id);invoice.amount_cents=body.own_price_cents;}
   const state=snapshot(op,sub,invoice,'create',null);state.own_price=!!body.own_price;state.own_price_cents=body.own_price?body.own_price_cents:null;return state;});return quote(s);
 }
 function quoteRenewal(actor,subscriberId){const op=actorNow(actor);const s=rollback(()=>{const sub=subFor(op,subscriberId),pending=get('SELECT id FROM invoices WHERE subscriber_id=? AND kind=\'service\' AND status=\'pending\'',sub.id);const created=service.createInvoice(actor,{subscriber_id:sub.id});return snapshot(op,sub,get('SELECT * FROM invoices WHERE id=?',created.id),'renew',pending?.id??null);});return quote(s);}
 function purchaseServiceInvoice({actor,sub,invoice,mode,quote_token,expected_valid_until,pending_invoice_id=null,request_id,authorize_only=false}){
  const op=actorNow(actor);if(authorize_only)return op;if(!['create','renew'].includes(mode))fail(400,'Unsupported service purchase');
  if(!db.isTransaction)throw new Error('Service purchases require an enclosing transaction');
  const fresh=subFor(op,sub.id),issued=get('SELECT * FROM invoices WHERE id=?',invoice.id),s=snapshot(op,fresh,issued,mode,pending_invoice_id);
  if(bulk){if(bulk.actor!==op.id)fail(403,'Bulk purchase scope changed');bulk.snapshots.push(s);}
  else if(fresh.reseller_id){if(typeof request_id!=='string'||!UUID.test(request_id))fail(400,'Use a canonical lowercase UUID purchase request_id');if(expected_valid_until!==undefined&&expected_valid_until!==fresh.valid_until)fail(409,'Service expiry changed; review a fresh quote');verify(quote_token,mode,s);}
  if(!fresh.reseller_id)return {payment_mode:'unpaid_invoice',invoice:service.listInvoices(actor,Date.now(),fresh.id).find(row=>row.id===issued.id),wallet:null,external_delivery:false};
  if(balance(fresh.reseller_id,issued.currency)<issued.amount_cents)fail(409,'Insufficient assigned reseller wallet balance in the invoice currency');
  const paid=ctx.payAssignedResellerInvoice(actor,{subscriber_id:fresh.id,invoice_id:issued.id});
  audit(actor,'Assigned reseller wallet purchase',`${mode}; invoice ${issued.id}; ${issued.amount_cents} ${issued.currency} cents`,fresh.reseller_id);
  return {payment_mode:'reseller_wallet',invoice:paid.invoice,wallet:paid.wallet,external_delivery:false};
 }
 function bulkUsers({actor,data,apply,operation}){
  const op=actorNow(actor);if(bulk)throw new Error('Nested bulk purchase is unsupported');
  if(!data.dry_run&&(typeof data.request_id!=='string'||!UUID.test(data.request_id)))fail(400,'Use a canonical lowercase UUID purchase request_id');
  const payload={mode:'create',rows_hmac:mac('bulk-rows',data.rows)},execute=()=>{bulk={actor:op.id,snapshots:[]};try{const result=apply();return {result,state:{...payload,operator_id:op.id,operator_role:op.role,operator_reseller_id:op.reseller_id,snapshots:bulk.snapshots}};}finally{bulk=null;}};
  if(data.dry_run){const preview=rollback(execute);return {...preview.result,batch_quote_token:issue('bulk-create',preview.state),expires_at:new Date(now()+TTL).toISOString(),purchases:preview.state.snapshots.map(s=>({reseller_id:s.reseller_id,amount_cents:s.amount_cents,currency:s.currency,payment_mode:s.reseller_id?'reseller_wallet':'unpaid_invoice'}))};}
  return operation(()=>{actorNow(actor);decode(data.batch_quote_token,'bulk-create');const committed=execute();verify(data.batch_quote_token,'bulk-create',committed.state);return committed.result;});
 }
 function handle({actor,method,path,body={},query={}}){if(path==='/user-purchase-quote'){if(method!=='POST')fail(405,'Use POST for a user purchase quote');return {data:quoteCreate(actor,body)};}const match=typeof path==='string'&&path.match(/^\/users\/([^/]+)\/renewal-quote$/);if(match){if(method!=='GET')fail(405,'Use GET for a renewal quote');if(query instanceof URLSearchParams?query.size:Object.keys(query).length)fail(400,'Unsupported renewal quote query');return {data:quoteRenewal(actor,decodeURIComponent(match[1]))};}return undefined;}
 return {handle,quoteCreate,quoteRenewal,purchaseServiceInvoice,bulkUsers};
}
