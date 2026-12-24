import { serviceInvoiceAmount } from './billing-term.mjs';

// Retail collections belong to the reseller. They do not buy a second term,
// move prepaid balances, or enter the ISP payment ledger.
export const RETAIL_SCHEMA = `
CREATE TABLE retail_invoices(
 id TEXT PRIMARY KEY,invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id),
 subscriber_id TEXT NOT NULL REFERENCES subscribers(id),reseller_id TEXT NOT NULL REFERENCES resellers(id),
 operator_id TEXT NOT NULL REFERENCES operators(id),service_name TEXT NOT NULL,
 currency TEXT NOT NULL CHECK(length(currency)=3),base_cents INTEGER NOT NULL CHECK(base_cents BETWEEN 0 AND 1000000000),
 own_price_cents INTEGER CHECK(own_price_cents BETWEEN 0 AND 1000000000),
 discount_bps INTEGER NOT NULL CHECK(discount_bps BETWEEN 0 AND 10000),
 discount_cents INTEGER NOT NULL CHECK(discount_cents=(base_cents*discount_bps+5000)/10000),
 total_cents INTEGER NOT NULL CHECK(total_cents=base_cents-discount_cents),
 due_days INTEGER NOT NULL CHECK(due_days BETWEEN 0 AND 3650),due_at TEXT NOT NULL,created_at TEXT NOT NULL
) STRICT;
CREATE INDEX retail_invoices_user ON retail_invoices(subscriber_id,reseller_id,created_at);
CREATE TABLE retail_payments(
 id TEXT PRIMARY KEY,retail_invoice_id TEXT NOT NULL REFERENCES retail_invoices(id),
 reseller_id TEXT NOT NULL REFERENCES resellers(id),operator_id TEXT NOT NULL REFERENCES operators(id),
 request_id TEXT NOT NULL,reference TEXT NOT NULL,amount_cents INTEGER NOT NULL CHECK(amount_cents BETWEEN 1 AND 1000000000),
 created_at TEXT NOT NULL,UNIQUE(operator_id,request_id),UNIQUE(reseller_id,reference)
) STRICT;
CREATE INDEX retail_payments_invoice ON retail_payments(retail_invoice_id,created_at);
CREATE TRIGGER retail_invoice_source BEFORE INSERT ON retail_invoices WHEN NOT EXISTS(
 SELECT 1 FROM invoices i JOIN subscribers s ON s.id=i.subscriber_id JOIN payments p ON p.invoice_id=i.id
 WHERE i.id=NEW.invoice_id AND i.subscriber_id=NEW.subscriber_id AND s.reseller_id=NEW.reseller_id
 AND i.kind='service' AND i.status='paid' AND i.currency=NEW.currency AND i.amount_cents=p.amount_cents
) BEGIN SELECT RAISE(ABORT,'A paid service invoice for the assigned reseller is required'); END;
CREATE TRIGGER retail_payment_limit BEFORE INSERT ON retail_payments WHEN NOT EXISTS(
 SELECT 1 FROM retail_invoices i WHERE i.id=NEW.retail_invoice_id AND i.reseller_id=NEW.reseller_id
 AND NEW.amount_cents<=i.total_cents-COALESCE((SELECT SUM(amount_cents) FROM retail_payments WHERE retail_invoice_id=i.id),0)
) BEGIN SELECT RAISE(ABORT,'Customer payment exceeds the remaining invoice balance'); END;
CREATE TRIGGER retail_invoices_no_update BEFORE UPDATE ON retail_invoices BEGIN SELECT RAISE(ABORT,'Customer invoices are immutable'); END;
CREATE TRIGGER retail_invoices_no_delete BEFORE DELETE ON retail_invoices BEGIN SELECT RAISE(ABORT,'Customer invoices are immutable'); END;
CREATE TRIGGER retail_payments_no_update BEFORE UPDATE ON retail_payments BEGIN SELECT RAISE(ABORT,'Customer payments are immutable'); END;
CREATE TRIGGER retail_payments_no_delete BEFORE DELETE ON retail_payments BEGIN SELECT RAISE(ABORT,'Customer payments are immutable'); END;
`;

export function retailEnabled(service,resellerId,settings) {
  if (!resellerId) return false;
  const cycle=settings??service.invoiceCycleSettings();
  return cycle.separate_customer_price===true && cycle.retail_invoices===true;
}

export function discountBps(value) {
  if (typeof value!=='number'||!Number.isFinite(value))
    throw Object.assign(new Error('Enter a percentage discount'),{status:400});
  const bps=Math.round(value*100);
  if (bps<0||bps>10000||value!==bps/100)
    throw Object.assign(new Error('Enter a discount from 0 to 100 with up to two decimal places'),{status:400});
  return bps;
}

export function customerQuote(terms,settings,defaultPrice,currency) {
  const custom=settings.own_price===true?settings.own_price_cents:null;
  const bps=discountBps(settings.discount_percent??0),days=settings.invoice_due_days??1;
  const base=serviceInvoiceAmount(custom??defaultPrice,terms);
  const discount=Math.floor((base*bps+5000)/10000);
  return {currency,own_price:custom!==null,own_price_cents:custom,base_cents:base,discount_percent:bps/100,
    discount_cents:discount,total_cents:base-discount,due_days:days,status:base===discount?'paid':'pending'};
}

export function retailTerms(service,sub,plan,terms,settings) {
  if (!retailEnabled(service,sub.reseller_id)) return terms;
  return {...terms, retail_reseller_id:sub.reseller_id, retail_default_cents:plan.price_cents,
    customer_invoice:customerQuote(terms,settings,plan.price_cents,plan.currency)};
}

// The initial service invoice is created before the subscriber profile is
// available. Apply the same profile to the preview and the committed invoice.
export function initialRetailTerms(invoice,settings) {
  const terms=invoice.billing_terms_json?JSON.parse(invoice.billing_terms_json):null;
  if (!terms?.customer_invoice) return;
  terms.customer_invoice=customerQuote(terms,settings,terms.retail_default_cents,invoice.currency);
  invoice.billing_terms_json=JSON.stringify(terms);
}

const queryColumns=`i.*,s.seq,u.username,u.name subscriber_name,r.name reseller_name,
 (SELECT COALESCE(SUM(p.amount_cents),0) FROM retail_payments p WHERE p.retail_invoice_id=i.id) paid_cents,
 (SELECT MAX(p.created_at) FROM retail_payments p WHERE p.retail_invoice_id=i.id) last_payment_at`;
const queryTables='retail_invoices i JOIN invoices s ON s.id=i.invoice_id JOIN subscribers u ON u.id=i.subscriber_id JOIN resellers r ON r.id=i.reseller_id';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createRetailInvoices({db,get,all,run,service,fail,audit,iso,randomId,scopedSub,operation,keys,text,integer}) {
  function issue(actor,sub,invoice) {
    if (invoice.kind!=='service'||!retailEnabled(service,sub.reseller_id)) return;
    const terms=invoice.billing_terms_json?JSON.parse(invoice.billing_terms_json):null;
    const price=terms?.customer_invoice;
    if (!price) return; // Never invent retail debt for earlier issued invoices.
    if (!db.isTransaction||terms.retail_reseller_id!==sub.reseller_id||price.currency!==invoice.currency)
      fail(409,'Customer invoice ownership or currency changed. Review the service invoice.');
    const id=randomId(),time=Date.now();
    run(`INSERT INTO retail_invoices(id,invoice_id,subscriber_id,reseller_id,operator_id,service_name,currency,
      base_cents,own_price_cents,discount_bps,discount_cents,total_cents,due_days,due_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,id,invoice.id,sub.id,sub.reseller_id,actor.id,invoice.plan_name,
      invoice.currency,price.base_cents,price.own_price_cents,discountBps(price.discount_percent),
      price.discount_cents,price.total_cents,price.due_days,iso(time+price.due_days*86400000),iso(time));
    audit(actor,'Customer invoice issued',`Invoice ${id} · ${price.total_cents} ${invoice.currency} cents`,sub.reseller_id);
  }
  function scope(actor,subscriberId) {
    const sub=subscriberId===null?null:scopedSub(actor,subscriberId);
    const op=get("SELECT role,reseller_id FROM operators WHERE id=? AND status='active'",actor.id);
    if (!op||op.role!==actor.role||op.reseller_id!==actor.reseller_id||actor.read_only||
        get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',actor.id))
      fail(403,'This operator cannot manage customer invoices');
    if (op.role==='reseller' && ((sub&&op.reseller_id!==sub.reseller_id) ||
        !get("SELECT id FROM resellers WHERE id=? AND status='active'",op.reseller_id))) fail(404,'User not found');
    const filters=[],args=[];
    if (sub){filters.push('i.subscriber_id=?');args.push(sub.id);}
    if (op.role!=='admin'){filters.push('i.reseller_id=? AND u.reseller_id=?');args.push(op.reseller_id,op.reseller_id);}
    return [filters.join(' AND ')||'1=1',args];
  }
  function view({seq,last_payment_at,discount_bps,...row}) {
    const remaining=row.total_cents-row.paid_cents;
    return {...row,number:'CUST-'+String(seq).padStart(6,'0'),own_price:row.own_price_cents!==null,
      discount_percent:discount_bps/100,remaining_cents:remaining,
      status:remaining===0?'paid':row.paid_cents?'partial':'pending',
      overdue:remaining>0&&Date.parse(row.due_at)<Date.now(),paid_at:remaining===0?last_payment_at??row.created_at:null};
  }
  function summaries(actor,subscriberId=null,directoryAll=false) {
    const result=new Map();
    if(actor.read_only) return result;
    const [where,args]=directoryAll&&subscriberId===null?['1=1',[]]:scope(actor,subscriberId);
    // Aggregate the receipts once per invoice first, then group remaining
    // balances by user and currency. A partial receipt never adds an invoice.
    const rows=all(`WITH balances AS (
      SELECT i.subscriber_id,i.currency,i.due_at,i.total_cents-COALESCE(SUM(p.amount_cents),0) remaining
      FROM retail_invoices i JOIN subscribers u ON u.id=i.subscriber_id
      LEFT JOIN retail_payments p ON p.retail_invoice_id=i.id WHERE ${where} GROUP BY i.id
    ) SELECT subscriber_id,currency,SUM(remaining) amount_cents,COUNT(*) unpaid,
      MIN(due_at) first_due FROM balances WHERE remaining>0 GROUP BY subscriber_id,currency ORDER BY currency`,...args);
    const now=Date.now();
    for(const row of rows){
      const item=result.get(row.subscriber_id)??{customer_outstanding_by_currency:[],unpaid_customer_invoices:0,customer_overdue_days:0};
      item.customer_outstanding_by_currency.push({currency:row.currency,amount_cents:row.amount_cents});
      item.unpaid_customer_invoices+=row.unpaid;
      item.customer_overdue_days=Math.max(item.customer_overdue_days,Math.ceil((now-Date.parse(row.first_due))/86400000));
      result.set(row.subscriber_id,item);
    }
    return result;
  }
  function list(actor,subscriberId,query) {
    keys(query,['page','page_size','search','reseller_id','status']);
    const page=integer(Number(query.page??1),'Page',1,1000000);
    const pageSize=integer(Number(query.page_size??100),'Page size',1,100);
    const [owner,args]=scope(actor,subscriberId),filters=[owner];
    if (query.reseller_id){
      filters.push('i.reseller_id=?');
      args.push(text(query.reseller_id,'Reseller',128));
    }
    if (query.search){
      const search=text(query.search,'Search',128,true);
      filters.push(`instr(lower(u.username||' '||u.name||' '||r.name||' '||i.service_name||' '||printf('CUST-%06d',s.seq)),lower(?))>0`);
      args.push(search);
    }
    const states={all:'1=1',pending:'paid_cents=0 AND total_cents>0',partial:'paid_cents>0 AND paid_cents<total_cents',
      paid:'paid_cents=total_cents',unpaid:'paid_cents<total_cents',overdue:'paid_cents<total_cents AND due_at<?'};
    const status=query.status||'all';
    if(typeof status!=='string'||!Object.hasOwn(states,status))fail(400,'Unsupported customer invoice status');
    if(status==='overdue')args.push(iso());
    const source=`FROM (SELECT ${queryColumns} FROM ${queryTables} WHERE ${filters.join(' AND ')}) WHERE ${states[status]}`;
    const totals=all(`SELECT currency,COUNT(*) invoice_count,SUM(total_cents) total_cents,SUM(paid_cents) paid_cents
      ${source} GROUP BY currency ORDER BY currency`,...args)
      .map(row=>({...row,remaining_cents:row.total_cents-row.paid_cents}));
    const items=all(`SELECT * ${source} ORDER BY created_at DESC,seq DESC LIMIT ? OFFSET ?`,...args,pageSize,(page-1)*pageSize)
      .map(row=>subscriberId===null?view(row):({...view(row),payments:all(`SELECT id,retail_invoice_id,amount_cents,reference,operator_id,created_at
        FROM retail_payments WHERE retail_invoice_id=? ORDER BY created_at DESC,id DESC LIMIT 100`,row.id)}));
    return {items,total:totals.reduce((count,row)=>count+row.invoice_count,0),totals_by_currency:totals,
      page,page_size:pageSize,payment_history_limit:100};
  }
  function pay(actor,subscriberId,id,body) {
    keys(body,['request_id','amount_cents','reference']);
    if (typeof body.request_id!=='string'||!uuid.test(body.request_id)) fail(400,'Use a lowercase UUID payment request ID');
    const amount=integer(body.amount_cents,'Amount in cents',1,1000000000);
    const reference=text(body.reference,'Receipt reference',160);
    const read=()=>{
      const [where,args]=scope(actor,subscriberId);
      const row=get(`SELECT ${queryColumns} FROM ${queryTables} WHERE ${where} AND i.id=?`,...args,id);
      if (!row) fail(404,'Customer invoice not found');
      return view(row);
    };
    // Check current ownership even on a replay, and again under the write lock.
    read();
    return operation(actor,body.request_id,'retail-payment',{subscriber_id:subscriberId,retail_invoice_id:id,...body},()=>{
      const before=read();
      if (amount>before.remaining_cents) fail(409,'Payment exceeds the remaining customer invoice balance');
      if (get('SELECT id FROM retail_payments WHERE reseller_id=? AND reference=?',before.reseller_id,reference))
        fail(409,'This receipt reference has already been recorded');
      const payment={id:randomId(),retail_invoice_id:id,amount_cents:amount,reference,operator_id:actor.id,created_at:iso()};
      run(`INSERT INTO retail_payments(id,retail_invoice_id,reseller_id,operator_id,request_id,reference,amount_cents,created_at)
        VALUES(?,?,?,?,?,?,?,?)`,payment.id,id,before.reseller_id,actor.id,body.request_id,reference,amount,payment.created_at);
      audit(actor,'Customer payment recorded',`${before.number} · ${amount} ${before.currency} cents`,before.reseller_id);
      const invoice=read();
      return {payment,invoice,id:payment.id,invoice_id:id,subscriber_id:subscriberId,amount_cents:amount,currency:invoice.currency,status:invoice.status};
    });
  }
  function handle({actor,method,path,body,query}) {
    if (path==='/retail-invoices'){
      if (method!=='GET')fail(405,'Use GET for the customer invoice list');
      return {data:list(actor,null,query)};
    }
    const match=path.match(/^\/users\/([A-Za-z0-9_-]+)\/retail-invoices(?:\/([A-Za-z0-9_-]+)\/payments)?$/);
    if (!match) return undefined;
    if (method==='GET'&&!match[2]) return {data:list(actor,match[1],query)};
    if (method==='POST'&&match[2]) {
      keys(query,[]);
      return {data:pay(actor,match[1],match[2],body),status:201};
    }
    fail(405,'Unsupported method for customer invoices');
  }
  return {issue,handle,summaries};
}
