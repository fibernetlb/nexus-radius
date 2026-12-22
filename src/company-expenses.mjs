import {nextQuotaMidnight} from './billing-term.mjs';

// Detailed transfers have individual receipts. Legacy transfers post once on payment.
function monthlyResults(db,period,last,zone,rows,currency){
  const previous=new Date(Date.parse(period+'-01T00:00:00Z')-86400000).toISOString().slice(0,10);
  const from=nextQuotaMidnight(previous,zone),until=nextQuotaMidnight(period+'-'+last,zone);
  const income=db.prepare(`
    WITH receipts AS (
      SELECT t.currency,p.amount_cents
      FROM reference_transfer_settlements p JOIN reference_money_transfers t ON t.id=p.transfer_id
      WHERE t.kind='transfer' AND t.from_reseller_id IS NULL AND t.to_reseller_id IS NOT NULL
        AND t.status='approved' AND t.posted_at IS NOT NULL AND p.created_at>=? AND p.created_at<?
      UNION ALL
      SELECT t.currency,t.amount_cents FROM reference_money_transfers t
      WHERE t.kind='transfer' AND t.from_reseller_id IS NULL AND t.to_reseller_id IS NOT NULL
        AND t.status='approved' AND t.payment_status='paid' AND t.posted_at>=? AND t.posted_at<?
        AND NOT EXISTS(SELECT 1 FROM reference_transfer_funding f WHERE f.transfer_id=t.id)
    ) SELECT currency,sum(amount_cents) AS cents,count(*) AS payments FROM receipts GROUP BY currency
  `).all(from,until,from,until);
  return [...new Set([currency,...income.map(i=>i.currency),...rows.map(r=>r.currency)])].map(code=>{
    const received=income.find(i=>i.currency===code);
    const income_cents=received?.cents??0;
    const expenses_cents=rows.reduce((n,r)=>r.currency===code?n+r.cents:n,0);
    return {currency:code,payments:received?.payments??0,income_cents,expenses_cents,profit_cents:income_cents-expenses_cents};
  });
}

const categories=['Bandwidth','Company bills','Rent','Salaries','Other expenses'];
function validDay(s){
  return typeof s==='string'&&/^20\d\d-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().startsWith(s);
}
export function companyExpenses({actor,method,query={},body:b},{db,tx,fail,audit,billingCurrency,dailyResetTimezone}){
  if(actor.role!=='admin'||actor.read_only||actor.admin_view||actor.reseller_id)fail(403,'Administrator access required');
  const zone=dailyResetTimezone(),currency=billingCurrency();
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(new Date());
  const period=query.month??today.slice(0,7);
  if(typeof period!=='string'||!validDay(period+'-01'))fail(400,'Invalid month');
  if(method==='GET'){
    const last=new Date(Date.UTC(+period.slice(0,4),+period.slice(5),0)).getUTCDate();
    const rows=db.prepare('SELECT b.id,b.category,b.payee,b.description,b.cents,b.currency,b.due,b.monthly,r.paid_on FROM company_bills b LEFT JOIN company_receipts r ON r.bill=b.id AND r.period=? WHERE substr(b.due,1,7)<=? AND (b.monthly=1 OR substr(b.due,1,7)=?) AND (b.stop_month IS NULL OR b.stop_month>?) ORDER BY b.payee').all(period,period,period,period);
    for(const row of rows)row.due=period+'-'+String(Math.min(last,+row.due.slice(-2))).padStart(2,'0');
    return {data:{results:monthlyResults(db,period,last,zone,rows,currency),rows:rows.sort((a,b)=>a.due.localeCompare(b.due)),today,period,zone,currency,categories}};
  }
  if(method!=='POST'||!b||typeof b.id!=='string'||!/^[a-f0-9-]{36}$/.test(b.id))fail(400,'Invalid expense request');
  return tx(()=>{
    if(b.action==='add'){
      const clean=(s,n)=>typeof s==='string'&&s.length<=n&&s.trim();
      if(!categories.includes(b.category)||!clean(b.payee,120)||typeof b.description!=='string'||b.description.length>250||
        !Number.isSafeInteger(b.cents)||b.cents<1||b.cents>1e11||b.currency!==currency||typeof b.monthly!=='boolean'||!validDay(b.due)||!b.due.startsWith(period))fail(400,'Check payee, amount, currency and due date');
      db.prepare('INSERT INTO company_bills(id,category,payee,description,cents,currency,due,monthly,created_by) VALUES(?,?,?,?,?,?,?,?,?)').run(b.id,b.category,b.payee.trim(),b.description.trim(),b.cents,currency,b.due,+b.monthly,actor.id);
    }else{
      const row=db.prepare('SELECT * FROM company_bills WHERE id=?').get(b.id);
      if(!row||period<row.due.slice(0,7)||(!row.monthly&&period!==row.due.slice(0,7))||(row.stop_month&&period>=row.stop_month))fail(409,'Expense unavailable for this month');
      if(b.action==='pay'){
        if(!validDay(b.paid_on)||b.paid_on>today)fail(400,'Choose a payment date through today');
        if(!db.prepare('INSERT OR IGNORE INTO company_receipts VALUES(?,?,?,?)').run(b.id,period,b.paid_on,actor.id).changes)fail(409,'Already paid');
      }else if(b.action==='stop'){
        if(db.prepare('SELECT 1 FROM company_receipts WHERE bill=? AND period>=?').get(b.id,period))fail(409,'Choose a month after the last paid bill');
        db.prepare('UPDATE company_bills SET stop_month=? WHERE id=?').run(period,b.id);
      }else fail(400,'Invalid action');
    }
    audit(actor,'company.expense.'+b.action,b.id+' · '+period);
    return {data:{ok:true}};
  });
}
