import {saveSplit,debitShare,shareReport} from './company-shares.mjs';
import {resellerUsernames} from './subscriber-directory.mjs';
import {nextQuotaMidnight} from './billing-term.mjs';

// Detailed transfers have individual receipts. Legacy transfers post once on payment.
const receiptsSql=`WITH receipts AS (
      SELECT t.currency,p.amount_cents,p.created_at received,t.to_reseller_id reseller,p.method,p.id
      FROM reference_transfer_settlements p JOIN reference_money_transfers t ON t.id=p.transfer_id
      WHERE t.kind='transfer' AND t.from_reseller_id IS NULL AND t.to_reseller_id IS NOT NULL
        AND t.status='approved' AND t.posted_at IS NOT NULL AND p.created_at>=? AND p.created_at<?
      UNION ALL
      SELECT t.currency,t.amount_cents,t.posted_at,t.to_reseller_id,t.method,t.id FROM reference_money_transfers t
      WHERE t.kind='transfer' AND t.from_reseller_id IS NULL AND t.to_reseller_id IS NOT NULL
        AND t.status='approved' AND t.payment_status='paid' AND t.posted_at>=? AND t.posted_at<?
        AND NOT EXISTS(SELECT 1 FROM reference_transfer_funding f WHERE f.transfer_id=t.id)
    )`;
// Report cash by the payment date, even when it differs from the bill period.
function paidExpenses(db,from,until){
  return db.prepare(`SELECT r.bill,r.period,r.paid_on,coalesce(e.payee,b.payee) payee,
    coalesce(e.description,b.description) description,coalesce(e.cents,b.cents) cents,b.currency,
    c.name category,c.category_key
    FROM company_receipts r JOIN company_bills b ON b.id=r.bill
    LEFT JOIN company_bill_edits e ON e.rowid=(SELECT x.rowid FROM company_bill_edits x
      WHERE x.bill=r.bill AND x.period<=r.period AND (x.period=r.period OR x.recurring=1)
      ORDER BY x.period DESC,x.revision DESC LIMIT 1)
    JOIN company_categories c ON c.category_key=coalesce(e.category,b.category)
    WHERE r.paid_on>=? AND r.paid_on<? ORDER BY r.paid_on DESC,r.bill`).all(from,until);
}
function monthStart(year,index,zone){
  return nextQuotaMidnight(new Date(Date.UTC(year,index,0)).toISOString().slice(0,10),zone);
}
function annualResults(db,period,zone,currency,actor){
  const year=Number(period.slice(0,4));
  const months=Array.from({length:12},(_,i)=>year+'-'+String(i+1).padStart(2,'0'));
  const bounds=Array.from({length:13},(_,i)=>monthStart(year,i,zone));
  const from=bounds[0],until=bounds[12];
  const bucket='CASE '+months.map(()=>'WHEN received<? THEN ?').join(' ')+' END';
  const income=db.prepare(`
    ${receiptsSql}, dated AS (SELECT *,${bucket} AS month FROM receipts)
    SELECT month,dated.currency,reseller AS id,r.name AS name,sum(amount_cents) AS cents,count(*) AS payments
    FROM dated JOIN resellers r ON r.id=dated.reseller GROUP BY month,currency,reseller ORDER BY cents DESC
  `).all(from,until,from,until,...months.flatMap((m,i)=>[bounds[i+1],m]));
  const byReseller=new Map(),byCategory=new Map();
  function add(group,currency,id,name,cents,count){
    const key=currency+'|'+id;
    const line=group.get(key)??{currency,id,name,cents:0,count:0};
    line.cents+=cents;
    line.count+=count;
    group.set(key,line);
    return line;
  }
  const schedules=new Map();
  const annual=months.map(month=>{
    const totals=new Map();
    function entry(code){
      if(!totals.has(code))totals.set(code,{currency:code,payments:0,income_cents:0,expenses_cents:0,profit_cents:0});
      return totals.get(code);
    }
    entry(currency);
    for(const row of income)if(row.month===month){
      const item=entry(row.currency);
      const reseller=add(byReseller,row.currency,row.id,row.name,row.cents,row.payments);
      reseller.months??={};
      reseller.months[month]={payments:row.payments,cents:row.cents};
      item.payments+=row.payments;
      item.income_cents+=row.cents;
    }
    for(const b of monthlyBills(db,month)){
      const schedule=schedules.get(b.id)??{id:b.id,currency:b.currency,months:{},total:0};
      schedule.months[month]=b;
      schedule.total+=b.cents;
      schedules.set(b.id,schedule);
      const category=add(byCategory,b.currency,b.category,b.category,b.cents,1);
      category.months??={};
      const subtotal=category.months[month]??={bills:0,cents:0};
      subtotal.bills++;
      subtotal.cents+=b.cents;
      entry(b.currency).expenses_cents+=b.cents;
    }
    for(const item of totals.values())item.profit_cents=item.income_cents-item.expenses_cents;
    return {month,results:[...totals.values()]};
  });
  const logins=resellerUsernames(db,actor);
  const resellerRoster=db.prepare('SELECT id,name FROM resellers ORDER BY name').all().map(r=>({...r,login:logins.get(r.id)??null}));
  return {annual,resellerRoster,schedules:[...schedules.values()],yearIncome:[...byReseller.values()],yearExpenses:[...byCategory.values()],results:annual[Number(period.slice(5))-1].results,resellers:income.filter(r=>r.month===period)};
}

const reserved=['debts','reseller income & internet','bandwidth share','company share','ceo share','all','overview','categories','suppliers','bandwidth types','bandwidth prices','fixed monthly payments'];
function updateCategory(db,b,actor,fail,audit){
  const row=db.prepare('SELECT * FROM company_categories WHERE id=?').get(b.id);
  const op=b.operation;
  if(!['add','edit','remove','restore'].includes(op))fail(400,'Invalid category operation');
  if(op==='add'?row||b.revision!==0:!row||row.revision!==b.revision)
    fail(409,'Category changed. Reload Accounting.');
  const name=['remove','restore'].includes(op)?row.name:typeof b.name==='string'?b.name.trim().normalize('NFC'):'';
  if(!name||name.length>60||/[\x00-\x1f\x7f]/.test(name)||reserved.includes(name.toLowerCase()))
    fail(400,'Choose a category name of 1 to 60 characters that is not an Accounting tab.');
  if(db.prepare('SELECT id,name FROM company_categories').all().some(r=>r.id!==b.id&&r.name.toLowerCase()===name.toLowerCase()))
    fail(409,'This category already exists. Check removed categories too.');
  if(op==='add')db.prepare('INSERT INTO company_categories(id,category_key,name) VALUES(?,?,?)').run(b.id,b.id,name);
  else db.prepare('UPDATE company_categories SET name=?,archived=?,revision=revision+1 WHERE id=?')
    .run(name,op==='remove'?1:op==='restore'?0:row.archived,b.id);
  audit(actor,'company.category.'+op,JSON.stringify({id:b.id,previous:row?.name,name}));
  return {data:{ok:true}};
}
function bandwidthCents(price,quantity){
  return Number((BigInt(price)*BigInt(quantity)+50000n)/100000n);
}
function bandwidthDescription(type,quantity,currency,price){
  return type+' · '+quantity/1000+' Mbps × '+currency+' '+price/10000+'/Mbps';
}
// v1.1.110 saved the contracted rate in each bill description. Only accept
// canonical, fully reconciled lines, never infer a past rate from today's catalog.
function pricingFor(row){

  const split=row.description.lastIndexOf(' · ');
  if(split<1)return;
  const type=row.description.slice(0,split);
  const parts=row.description.slice(split+3).split(' Mbps × '+row.currency+' ');
  if(parts.length!==2)return;
  const quantity=Math.round(Number(parts[0])*1000);
  const price=Math.round(Number(parts[1].replace('/Mbps',''))*10000);
  if(!(quantity>=1&&quantity<=1e12&&price>=1&&price<=1e13)||
     bandwidthDescription(type,quantity,row.currency,price)!==row.description||
     bandwidthCents(price,quantity)!==row.cents)return;
  return {type,quantity,price};
}

function monthlyBills(db,period,category=null,code=null){
    const last=new Date(Date.UTC(+period.slice(0,4),+period.slice(5),0)).getUTCDate();
    const rows=db.prepare(`SELECT b.id,c.name category,c.category_key,coalesce(e.payee,b.payee) payee,
      coalesce(e.description,b.description) description,coalesce(e.cents,b.cents) cents,b.currency,
      coalesce(e.due,b.due) due,b.monthly,r.paid_on,
      (SELECT w.wallet FROM company_bill_wallets w WHERE w.bill=b.id AND w.period<=?
        AND (w.onward=1 OR w.period=?) ORDER BY w.period DESC,w.onward LIMIT 1) saved_wallet,coalesce(e.revision,0) revision
      FROM company_bills b LEFT JOIN company_receipts r ON r.bill=b.id AND r.period=?
      LEFT JOIN company_bill_edits e ON e.rowid=(
        SELECT v.rowid FROM company_bill_edits v WHERE v.bill=b.id AND v.period<=?
          AND (v.period=? OR v.recurring=1) ORDER BY v.period DESC,v.revision DESC LIMIT 1)
      JOIN company_categories c ON c.category_key=coalesce(e.category,b.category)
      WHERE substr(b.due,1,7)<=? AND (b.monthly=1 OR substr(b.due,1,7)=?) AND (b.stop_month IS NULL OR b.stop_month>?)
      AND (? IS NULL OR (c.name=? AND b.currency=?)) ORDER BY payee`)
      .all(period,period,period,period,period,period,period,period,category,category,code);
    for(const row of rows)row.due=period+'-'+String(Math.min(last,+row.due.slice(-2))).padStart(2,'0');
    for(const row of rows){if(row.category_key==='Bandwidth')row.pricing=pricingFor(row);delete row.category_key;}
    return rows.sort((a,b)=>a.due.localeCompare(b.due));
}
export function shareQuickDates(today,preset){
  const [y,m,d]=today.split('-').map(Number);
  // UTC arithmetic is on the accounting calendar date, independent of DST.
  const date=(year,month,day)=>new Date(Date.UTC(year,month-1,day)).toISOString().slice(0,10);
  const offset=n=>date(y,m,d+n);
  const monday=-((new Date(today).getUTCDay()+6)%7);
  switch(preset){
    case 'today':return [today,today];
    case 'yesterday':return [offset(-1),offset(-1)];
    case 'this-week':return [offset(monday),today];
    case 'last-week':return [offset(monday-7),offset(monday-1)];
    case 'this-month':return [date(y,m,1),today];
    case 'last-month':return [date(y,m-1,1),date(y,m,0)];
    case 'this-year':return [date(y,1,1),today];
    case 'last-year':return [date(y-1,1,1),date(y,1,0)];
    default:return [];
  }
}

function validDay(s){
  return typeof s==='string'&&/^20\d\d-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().startsWith(s);
}
function rates(db,currency,archived=0){
  return db.prepare(`SELECT r.*,s.name supplier_name,t.name type_name FROM company_bandwidth_rates r
    JOIN company_directory s ON s.id=r.supplier AND s.kind='supplier'
    JOIN company_directory t ON t.id=r.bandwidth AND t.kind='bandwidth'
    WHERE r.currency=? AND s.archived=0 AND t.archived=0 AND r.archived=? ORDER BY s.name,t.name`).all(currency,archived);
}

// Principal movements belong in the wallet ledger, outside operating receipts and bills.
function loanRows(db){
  const entries=db.prepare("SELECT source,wallet,currency,cents,day,label,detail,m.category,m.description,m.due,m.method,coalesce(m.revision,0) revision FROM company_share_entries LEFT JOIN company_debt_details m USING(source) WHERE source GLOB 'loan:*' OR source GLOB 'repay:*' ORDER BY day DESC,recorded DESC").all();
  const loans=new Map();
  for(const e of entries)if(e.source.startsWith('loan:')){
    const id=e.source.slice(5);
    loans.set(id,{...e,id,principal:Math.abs(e.cents),remaining:Math.abs(e.cents),payments:[]});
  }
  for(const e of entries)if(e.source.startsWith('repay:')){
    const loan=loans.get(e.source.split(':')[1]);
    loan.payments.push(e);
    loan.remaining-=Math.abs(e.cents);
  }
  return [...loans.values()];
}
function postLoan(db,b,actor,fail,audit,today,currency){
  function saveDetails(source,day,revision){
    const {category='',description='',method='',due=null}=b;
    if(typeof category!=='string'||category.length>60||typeof description!=='string'||description.length>250||
       typeof method!=='string'||method.length>60||(due!==null&&(!validDay(due)||due<day)))fail(400,'Check debt details and due date.');
    db.prepare('INSERT OR REPLACE INTO company_debt_details VALUES(?,?,?,?,?,?)').run(source,category.trim(),description.trim(),due,method.trim(),revision+1);
  }
  if(b.action==='debt-details'){
    const loan=loanRows(db).find(l=>l.id===b.id);
    if(!loan||loan.revision!==b.revision)fail(409,'Reload Debts before editing.');
    saveDetails(loan.source,loan.day,loan.revision);
    audit(actor,'company.debt.details',loan.source);
    return {data:{ok:true}};
  }
  const revision=db.prepare('SELECT max(revision) n FROM company_share_rules').get().n;
  if(!revision||revision!==b.split_revision)fail(409,'Check share settings and reload Accounting.');
  if(!['bandwidth','company','ceo'].includes(b.wallet)||!Number.isSafeInteger(b.cents)||b.cents<=0||b.cents>1e11||
    !validDay(b.day)||b.day>today)fail(400,'Check the share, amount and date.');
  const repayment=b.action==='repay';
  if(db.prepare("SELECT 1 FROM company_share_entries WHERE source=? OR source GLOB ?").get('loan:'+b.id,'repay:*:'+b.id))fail(409,'Already recorded.');
  let source='loan:'+b.id,label,detail,cents;
  if(repayment){
    const loan=loanRows(db).find(l=>l.id===b.loan);
    if(!loan||b.day<loan.day||b.cents>loan.remaining||b.remaining!==loan.remaining)fail(409,'Check the loan date and outstanding amount. Refresh Debts.');
    source='repay:'+loan.id+':'+b.id;
    label=loan.label;
    currency=loan.currency;
    cents=b.cents;
    detail='Debt repayment received · '+loan.day;
  }else{
    if(typeof b.label!=='string'||!b.label.trim()||b.label.length>120||b.direction!=='Lent'||b.currency!==currency)fail(400,'Check name, currency and loan direction.');
    cents=-b.cents;
    label=b.label.trim();
    detail='Debt · Money lent';
  }
  db.prepare('INSERT INTO company_share_entries VALUES(?,?,?,?,?,?,?,?,?)').run(source,b.wallet,currency,cents,b.day,new Date().toISOString(),label,detail,revision);
  saveDetails(source,b.day,0);
  audit(actor,'company.'+b.action,source+' · '+b.wallet+' · '+cents+' '+currency);
  return {data:{ok:true}};
}

export function companyExpenses({actor,method,query={},body:b},{db,tx,fail,audit,billingCurrency,dailyResetTimezone}){
  if(actor.role!=='admin'||actor.read_only||actor.admin_view||actor.reseller_id)fail(403,'Administrator access required');
  const zone=dailyResetTimezone(),currency=billingCurrency();
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(new Date());
  const period=query.month??today.slice(0,7);
  if(typeof period!=='string'||!validDay(period+'-01'))fail(400,'Invalid month');
  const catalog=()=>db.prepare('SELECT * FROM company_categories ORDER BY rowid').all();
  if(method==='GET'){
    if(query.wallet!==undefined||query.direction!==undefined){
      const {wallet,currency,direction,scope='month'}=query;
      if(!['year','month','range'].includes(scope))fail(400,'Invalid share period');
      const range=query.preset===undefined?[query.start,query.end]:shareQuickDates(today,query.preset);
      if(scope==='range'&&(!validDay(range[0])||!validDay(range[1])||range[0]>range[1]))
        fail(400,'Choose valid dates with the start on or before the end.');
      const [start,end]=scope==='range'?range:scope==='year'?[period.slice(0,4)+'-01-01',period.slice(0,4)+'-12-31']:[period+'-01',period+'-31'];
      if(scope==='range'&&wallet==='all'&&direction==='summary'){
        const balances=db.prepare(`SELECT wallet,currency,
          sum(CASE WHEN day<? THEN cents ELSE 0 END) opening,
          sum(CASE WHEN day>=? AND cents>0 THEN cents ELSE 0 END) income,
          sum(CASE WHEN day>=? AND cents<0 THEN -cents ELSE 0 END) paid
          FROM company_share_entries WHERE day<=? GROUP BY wallet,currency`).all(start,start,start,end);
        return {data:{balances,start,end}};
      }
      const wallets=['bandwidth','company','ceo'];
      const consolidated=wallet==='combined'&&direction==='closing';
      const combined=(wallet==='all'||consolidated)&&direction==='closing';
      if((!combined&&!wallets.includes(wallet))||!['income','expenses','closing'].includes(direction)||
        typeof currency!=='string'||!/^[A-Z]{3}$/.test(currency))fail(400,'Invalid share statement filter');
      if(direction==='closing'){
        // Read the carry-forward and period entries in a single SQLite snapshot.
        const statements=Object.fromEntries(wallets.map(key=>[key,{opening:0,closing:0,items:[]}]));
        const rows=db.prepare(`SELECT wallet,NULL day,NULL recorded,NULL source,NULL label,NULL detail,sum(cents) cents
          FROM company_share_entries WHERE (? OR wallet=?) AND currency=? AND day<? GROUP BY wallet
          UNION ALL
          SELECT wallet,day,recorded,source,label,detail,cents FROM company_share_entries
          WHERE (? OR wallet=?) AND currency=? AND day BETWEEN ? AND ?
          ORDER BY day,recorded,source,wallet`).iterate(Number(combined),wallet,currency,start,Number(combined),wallet,currency,start,end);
        const total={opening:0,closing:0,items:[]};
        for(const {wallet:key,day,label,detail,cents} of rows){
          const statement=consolidated?total:statements[key];
          statement.closing+=cents;
          if(day===null)statement.opening+=cents;
          else statement.items.push({day,label,detail,cents,balance:statement.closing,...(consolidated?{wallet:key}:{})});
        }
        return {data:consolidated?total:combined?{statements}:statements[wallet]};
      }
      const items=db.prepare(`SELECT e.day,e.label,e.detail,e.cents,e.source,r.bandwidth,r.company,r.ceo
        FROM company_share_entries e LEFT JOIN company_share_rules r ON e.revision=r.revision
        WHERE e.wallet=? AND e.currency=? AND e.day BETWEEN ? AND ? AND (e.cents>0)=? AND e.cents<>0
        ORDER BY e.day DESC,e.recorded DESC,e.source`).all(wallet,currency,start,end,Number(direction==='income'));
      return {data:{items}};
    }
    const categoryList=catalog(),categories=categoryList.filter(r=>!r.archived).map(r=>r.name);
    if(query.reseller!==undefined){
      if(typeof query.reseller!=='string'||!query.reseller||query.reseller.length>128||
          typeof query.currency!=='string'||!/^[A-Z]{3}$/.test(query.currency)||query.category!==undefined)
        fail(400,'Invalid reseller or currency');
      const year=Number(period.slice(0,4)),index=Number(period.slice(5))-1;
      const start=monthStart(year,index,zone),end=monthStart(year,index+1,zone);
      const items=db.prepare(`${receiptsSql}
        SELECT id,received,amount_cents AS cents,method FROM receipts
        WHERE reseller=? AND currency=? ORDER BY received DESC,id
      `).all(start,end,start,end,query.reseller,query.currency);
      return {data:{items,zone}};
    }
    if(query.category!==undefined){
      if(!categoryList.some(r=>r.name===query.category)||typeof query.currency!=='string'||!/^[A-Z]{3}$/.test(query.currency))fail(400,'Invalid expense category or currency');
      if(query.scope==='month')return {data:{items:monthlyBills(db,period,query.category,query.currency),today}};
      if(query.scope!==undefined&&query.scope!=='year')fail(400,'Invalid expense period');
      const items=Array.from({length:12},(_,i)=>monthlyBills(db,period.slice(0,5)+String(i+1).padStart(2,'0'),query.category,query.currency)).flat();
      return {data:{items,today}};
    }
    const rows=monthlyBills(db,period);
    // Match the bill period even when payment was recorded in a different month.
    const debit=db.prepare('SELECT wallet FROM company_share_entries WHERE source=? AND cents<0');
    for(const row of rows)if(row.paid_on)
      row.wallet=debit.get('bill:'+row.id+':'+period)?.wallet??null;
    const internet=paidExpenses(db,period+'-01',period+'-32').filter(r=>r.category_key==='Bandwidth');
    return {data:{loans:loanRows(db),shares:shareReport(db,period),internet,...annualResults(db,period,zone,currency,actor),rows,today,period,zone,currency,categories,categoryList,
      rates:rates(db,currency),removedRates:rates(db,currency,1),directory:db.prepare("SELECT id,kind,name,notes,revision,archived FROM company_directory ORDER BY name").all()}};
  }
  if(method!=='POST'||!b||typeof b.id!=='string'||!/^[a-f0-9-]{36}$/.test(b.id))fail(400,'Invalid expense request');
  return tx(()=>{
    if(['loan','repay','debt-details'].includes(b.action))return postLoan(db,b,actor,fail,audit,today,currency);
    if(b.action==='shares')return saveSplit(db,b,actor,fail,audit);
    if(b.action==='category')return updateCategory(db,b,actor,fail,audit);
    const keys=new Map(catalog().map(r=>[r.name,r]));
    const chosen=keys.get(b.category);
    function saveWallet(onward){
      if(b.saved_wallet===undefined)return;
      if(b.saved_wallet!==null&&!['bandwidth','company','ceo'].includes(b.saved_wallet))fail(400,'Invalid payment share');
      if(onward)db.prepare('DELETE FROM company_bill_wallets WHERE bill=? AND period=? AND onward=0').run(b.id,period);
      db.prepare('INSERT INTO company_bill_wallets VALUES(?,?,?,?) ON CONFLICT(bill,period,onward) DO UPDATE SET wallet=excluded.wallet')
        .run(b.id,period,+onward,b.saved_wallet);
    }
    if(b.action==='rate-status'){
      if(b.currency!==currency||typeof b.archived!=='boolean'||!Number.isSafeInteger(b.revision)||b.revision<1)
        fail(400,'Invalid bandwidth price change');
      const changed=db.prepare(`UPDATE company_bandwidth_rates SET archived=?,revision=revision+1
        WHERE id=? AND currency=? AND revision=? AND archived<>?
          AND supplier IN (SELECT id FROM company_directory WHERE kind='supplier' AND archived=0)
          AND bandwidth IN (SELECT id FROM company_directory WHERE kind='bandwidth' AND archived=0)`)
        .run(+b.archived,b.id,currency,b.revision,+b.archived);
      if(!changed.changes)fail(409,'Price or supplier details changed. Refresh Accounting.');
      audit(actor,b.archived?'company.rate.remove':'company.rate.restore',b.id);
      return {data:{ok:true}};
    }
    if(b.action==='rate'){
      if(b.currency!==currency||!Number.isSafeInteger(b.price_units)||b.price_units<1||b.price_units>1e13||
        !Number.isSafeInteger(b.revision)||b.revision<0||typeof b.supplier!=='string'||typeof b.bandwidth!=='string'||
        !db.prepare("SELECT 1 FROM company_directory WHERE id=? AND archived=0 AND kind='supplier'").get(b.supplier)||
        !db.prepare("SELECT 1 FROM company_directory WHERE id=? AND archived=0 AND kind='bandwidth'").get(b.bandwidth))
        fail(400,'Check supplier, bandwidth type and price');
      const changed=b.revision
        ?db.prepare('UPDATE company_bandwidth_rates SET price_units=?,revision=revision+1 WHERE archived=0 AND id=? AND revision=? AND supplier=? AND bandwidth=? AND currency=?')
          .run(b.price_units,b.id,b.revision,b.supplier,b.bandwidth,currency)
        :db.prepare('INSERT OR IGNORE INTO company_bandwidth_rates(id,supplier,bandwidth,currency,price_units) VALUES(?,?,?,?,?)')
          .run(b.id,b.supplier,b.bandwidth,currency,b.price_units);
      if(!changed.changes)fail(409,'Price already exists or changed. Refresh and edit or restore the saved price.');
      audit(actor,'company.rate.'+(b.revision?'edit':'add'),b.id);
      return {data:{ok:true}};
    }
    if(b.action==='directory-status'){
      if(!['supplier','bandwidth'].includes(b.kind)||typeof b.archived!=='boolean'||!Number.isSafeInteger(b.revision)||b.revision<1)
        fail(400,'Invalid directory change');
      const result=db.prepare('UPDATE company_directory SET archived=?,revision=revision+1 WHERE id=? AND kind=? AND revision=? AND archived<>?')
        .run(+b.archived,b.id,b.kind,b.revision,+b.archived);
      if(!result.changes)fail(409,'The list changed. Refresh Accounting and try again.');
      audit(actor,'company.'+b.kind+(b.archived?'.remove':'.restore'),b.id);
      return {data:{ok:true}};
    }
    if(b.action==='directory'){
      if(!['supplier','bandwidth'].includes(b.kind)||typeof b.name!=='string'||!b.name.trim()||b.name.length>120||
        typeof b.notes!=='string'||b.notes.length>250||!Number.isSafeInteger(b.revision)||b.revision<0)fail(400,'Check name and notes');
      const name=b.name.trim(),notes=b.notes.trim();
      if(db.prepare('SELECT 1 FROM company_directory WHERE kind=? AND name=? AND id<>?').get(b.kind,name,b.id))
        fail(409,'This name is already listed. Check removed entries too.');
      const result=b.revision
        ?db.prepare('UPDATE company_directory SET name=?,notes=?,revision=revision+1 WHERE id=? AND archived=0 AND kind=? AND revision=?')
          .run(name,notes,b.id,b.kind,b.revision)
        :db.prepare('INSERT OR IGNORE INTO company_directory(id,kind,name,notes) VALUES(?,?,?,?)').run(b.id,b.kind,name,notes);
      if(!result.changes)fail(409,'The list changed. Refresh Accounting and try again.');
      audit(actor,'company.'+b.kind+(b.revision?'.edit':'.add'),b.id);
      return {data:{ok:true}};
    }
    if(b.action==='add'){
      let description=b.description;
      if(b.rate_id!==undefined){
        const rate=rates(db,currency).find(r=>r.id===b.rate_id);
        if(!rate||rate.revision!==b.rate_revision||rate.supplier_name!==b.payee||rate.type_name!==description)
          fail(409,'Pricing changed. Refresh Accounting before saving.');
        if(chosen?.category_key!=='Bandwidth'||!Number.isSafeInteger(b.quantity_milli)||b.quantity_milli<1||b.quantity_milli>1e12)
          fail(400,'Check bandwidth quantity');
        // Price in ten-thousandths times thousandths of Mbps, rounded once to cents.
        const cents=bandwidthCents(rate.price_units,b.quantity_milli);
        if(cents!==b.cents)fail(400,'Bandwidth total does not match the saved price');
        description=bandwidthDescription(description,b.quantity_milli,currency,rate.price_units);
      }
      const clean=(s,n)=>typeof s==='string'&&s.length<=n&&s.trim();
      if(!chosen||chosen.archived||!clean(b.payee,120)||typeof b.description!=='string'||b.description.length>250||
        !Number.isSafeInteger(b.cents)||b.cents<1||b.cents>1e11||b.currency!==currency||typeof b.monthly!=='boolean'||!validDay(b.due)||!b.due.startsWith(period))fail(400,'Check payee, amount, currency and due date');
      db.prepare('INSERT INTO company_bills(id,category,payee,description,cents,currency,due,monthly,created_by) VALUES(?,?,?,?,?,?,?,?,?)').run(b.id,chosen.category_key,b.payee.trim(),description.trim(),b.cents,currency,b.due,+b.monthly,actor.id);
      saveWallet(b.monthly);
    }else{
      const row=db.prepare('SELECT * FROM company_bills WHERE id=?').get(b.id);
      if(!row||period<row.due.slice(0,7)||(!row.monthly&&period!==row.due.slice(0,7))||(row.stop_month&&period>=row.stop_month))fail(409,'Expense unavailable for this month');
      const current=monthlyBills(db,period).find(item=>item.id===b.id);
      if(!current||((b.action==='edit'||b.revision!==undefined||current.revision>0)&&b.revision!==current.revision))
        fail(409,'This expense changed. Reopen Accounting and try again.');
      if(b.action==='quantity'){
        const q=b.quantity_milli,rate=current.pricing;
        if(!rate||current.paid_on||b.revision!==current.revision)fail(409,'Reopen an unpaid bandwidth bill');
        if(!Number.isSafeInteger(q)||q<1||q>1e12)fail(400,'Check bandwidth quantity');
        const price=b.price_units===undefined?rate.price:b.price_units;
        if(!Number.isSafeInteger(price)||price<1||price>1e13)fail(400,'Check monthly price per Mbps');
        const cents=bandwidthCents(price,q);
        if(cents<1||cents>1e11||cents!==b.cents)fail(400,'Check the monthly payment');
        const description=bandwidthDescription(rate.type,q,current.currency,price);
        db.prepare('INSERT INTO company_bill_edits VALUES(?,?,?,?,?,?,?,?,?,?,0)').run(b.id,period,current.revision+1,
          keys.get(current.category).category_key,current.payee,description,cents,current.due,actor.id,new Date().toISOString());
      }else if(b.action==='edit'){
        if(!chosen||(chosen.archived&&current.category!==b.category)||typeof b.payee!=='string'||!b.payee.trim()||b.payee.length>120||
          typeof b.description!=='string'||b.description.length>250||!Number.isSafeInteger(b.cents)||b.cents<1||b.cents>1e11||
          !validDay(b.due)||!b.due.startsWith(period))fail(400,'Check expense fields and keep the due date in this month');
        if(current.paid_on!==b.previous_paid_on)fail(409,'Payment status changed. Reload Accounting.');
        if(current.paid_on&&b.cents!==current.cents)fail(409,'Paid amounts cannot be changed');
        if(b.onward!==undefined&&typeof b.onward!=='boolean')fail(400,'Invalid payment scope');
        if(b.onward){
          if(!row.monthly)fail(400,'Only fixed monthly payments can repeat.');
          if(db.prepare('SELECT 1 FROM company_receipts WHERE bill=? AND period>=?').get(b.id,period))
            fail(409,'Choose a month after the last paid bill to change future payments.');
        }
        if(b.saved_wallet!==undefined){
          if(current.paid_on)fail(409,'A paid bill cannot change shares');
          saveWallet(!!b.onward);
        }
        const next=b.onward?db.prepare('SELECT coalesce(max(revision),0)+1 n FROM company_bill_edits WHERE bill=?').get(b.id).n:current.revision+1;
        db.prepare('INSERT INTO company_bill_edits VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(b.id,period,next,
          chosen.category_key,b.payee.trim(),b.description.trim(),b.cents,b.due,actor.id,new Date().toISOString(),b.onward?1:0);
      }else if(b.action==='pay'){
        if(!validDay(b.paid_on)||b.paid_on>today)fail(400,'Choose a payment date through today');
        if(!db.prepare('INSERT OR IGNORE INTO company_receipts VALUES(?,?,?,?)').run(b.id,period,b.paid_on,actor.id).changes)fail(409,'Already paid');
        if(current.saved_wallet){
          if(b.wallet!==undefined&&b.wallet!==current.saved_wallet&&b.override_wallet!==true)fail(409,'Payment share changed. Reopen Accounting.');
          if(!db.prepare('SELECT 1 FROM company_share_rules LIMIT 1').get())fail(409,'Set share percentages before paying from a saved share.');
        }
        debitShare(db,current.saved_wallet&&b.wallet===undefined?{...b,wallet:current.saved_wallet}:b,current,period,fail);
      }else if(b.action==='stop-next'){
        if(!row.monthly||!current.paid_on||b.revision!==current.revision)fail(409,'Reload this paid monthly payment.');
        if(db.prepare('SELECT 1 FROM company_receipts WHERE bill=? AND period>?').get(b.id,period))
          fail(409,'Select the last paid month before removing this payment.');
        const next=db.prepare("SELECT strftime('%Y-%m',?,'+1 month') m").get(period+'-01').m;
        if(row.stop_month===next)fail(409,'This payment already stops next month.');
        db.prepare('UPDATE company_bills SET stop_month=? WHERE id=?').run(next,b.id);
      }else if(b.action==='stop'){
        if(db.prepare('SELECT 1 FROM company_receipts WHERE bill=? AND period>=?').get(b.id,period))fail(409,'Choose a month after the last paid bill');
        db.prepare('UPDATE company_bills SET stop_month=? WHERE id=?').run(period,b.id);
      }else fail(400,'Invalid action');
    }
    audit(actor,'company.expense.'+b.action+(b.action==='edit'&&b.onward?'.onward':''),b.id+' · '+period);
    return {data:{ok:true}};
  });
}
