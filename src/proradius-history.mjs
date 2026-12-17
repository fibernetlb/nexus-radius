// Historical billing is a read-only archive. It never issues an invoice,
// credits a wallet, changes the daily allowance or records a live payment.
import {BILLING_HISTORY_SCHEMA, normalizeBillingHistoryDetails} from './billing-history.mjs';
import {sourceTime} from './proradius-profiles.mjs';

const other='UNKNOWN';
const validId=value=>typeof value==='string'&&/^[0-9]{1,24}$/.test(value);
const decimal=value=>typeof value==='string'&&value.length<=128&&/^[+-]?\d+(?:\.\d+)?$/.test(value);
const zero=value=>decimal(value)&&/^[+-]?0+(?:\.0+)?$/.test(value);
const moneyKey=value=>decimal(value)?value.replace(/^\+/,'').replace(/^(-?)0+(?=\d)/,'$1')
  .replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'').replace(/^-0$/,'0'):null;
const clean=value=>typeof value==='string'&&value.length<=512&&!/[\x00-\x1f\x7f]/.test(value)?value||null:null;
const ownerOf=t=>t.payer_id==='1'?t.payee_id:t.payer_id;
const columns=`source,history,source_id,occurred_at,category,status,currency,amount,paid,debt,
 source_reseller_id,source_subscriber_id,source_service_id,reseller_id,subscriber_id,service_id,
 reseller_name,username,subscriber_name,product,invoice_ref,transaction_ref,receipt_ref,details_json`;
const fields=columns.split(',').map(s=>s.trim());
const fingerprint=db=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='billing_history'").get()
 ? JSON.stringify(db.prepare('SELECT count(*) n,max(id) last FROM billing_history').get()):'absent';
const totals=count=>({total:count,add:0,existing:0,conflicts:0,ignored:0});

export function stageHistory(db,tables,profiles,{sections,apply,hash}){
  const summary=profiles.summary;
  for(const [key,rows] of [['invoices',tables.invoices],['transactions',tables.translog],['receipts',tables.translog_payment]]){
    summary[key]=totals(rows.length);
    if(!sections[key])summary[key].ignored=rows.length;
  }
  if(!sections.transactions&&!sections.invoices&&!sections.receipts)return ()=>{};
  const initial=fingerprint(db);
  const origins=initial==='absent'?[]:db.prepare('SELECT DISTINCT source FROM billing_history LIMIT 33').all();
  if(origins.length>32)throw new Error('Unrecognized archive layout');
  const lookup=origins.length?db.prepare('SELECT amount,paid,debt,category,status,currency,occurred_at,source_reseller_id,username FROM billing_history WHERE source=? AND history=? AND source_id=?'):null;
  let insert;
  if(apply){
    db.exec('CREATE TEMP TABLE pro_history_stage('+fields.map(k=>k+' TEXT').join(',')+')');
    insert=db.prepare('INSERT INTO temp.pro_history_stage VALUES('+fields.map(()=>'?').join(',')+')');
  }
  const customers=new Map(tables.khclient.map(s=>[s.username,s]));
  const sellers=new Map(tables.khreseller.map(r=>[r.id,r]));
  const services=new Map(tables.servicequota.map(p=>[p.servicename,p.id]));
  const invoices=new Map(),links=new Map();
  for(const i of tables.invoices)if(validId(i.trans_id)){
    invoices.set(i.trans_id,invoices.has(i.trans_id)?null:i.id);
    links.set(i.trans_id,null);
  }
  for(const r of tables.translog_payment)links.set(r.translog_id,null);
  const seen=new Set();
  function conflict(section,row,reason){
    summary[section].conflicts++;
    if(summary.issues.length<200)summary.issues.push({section,ref:validId(row.id)?row.id:'—',reason});
  }
  function append(section,row,tx){
    const hist=summary[section],receipt=section==='receipts',invoice=section==='invoices';
    if(!validId(row.id)||seen.has(row.id))return conflict(section,row,'Invalid or repeated source ID');
    seen.add(row.id);
    if(receipt&&!tx)return conflict(section,row,'Original transaction is missing or ambiguous');
    const owner=invoice?row.reseller_id:ownerOf(tx);
    const login=clean(invoice?row.username:tx.username);
    if(invoice&&tx&&(ownerOf(tx)!==owner||login!==clean(tx.username)))return conflict(section,row,'Invoice and transaction ownership differ');
    const occurred=sourceTime(receipt?row.paid_on||row.created_at:invoice?row.issuedate||row.invoice_date:row.transdate);
    const amount=invoice?row.price:row.amount;
    const ccy=(receipt?tx.currency:row.currency)||other;
    if(!occurred||!decimal(amount)||!/^([A-Z]{3}|UNKNOWN)$/.test(ccy)||
       (!receipt&&!['0','1'].includes(row.paid))||(row.remaining!=null&&!decimal(row.remaining)))
      return conflict(section,row,'Review the date, payment status, currency or amount');
    const isPaid=receipt||row.paid==='1',status=isPaid?'paid':'unpaid';
    const paid=isPaid?amount:(invoice&&moneyKey(row.remaining)===moneyKey(amount)?'0':null);
    const debt=isPaid?'0':zero(row.remaining)?null:row.remaining??null;
    const category=receipt?'Transfer receipt':clean(row.type);
    for(const {source} of origins){
      const old=lookup.get(source,section,row.id);
      if(!old)continue;
      if(moneyKey(old.amount)!==moneyKey(amount)||old.currency!==ccy||old.status!==status||
         old.occurred_at!==occurred||old.category!==category||moneyKey(old.debt)!==moneyKey(debt)||
         (old.source_reseller_id||null)!==(owner||null)||(old.username||null)!==login)
        return conflict(section,row,'A different billing record already uses this source ID');
      hist.existing++;
      return;
    }
    const client=customers.get(login),seller=sellers.get(owner),product=clean(tx?.servicename);
    const created=client&&sourceTime(client.date_created);
    const matched=client&&client.reseller_id===owner&&created&&created<=occurred;
    const rid=profiles.resellers.get(owner)??null;
    const uid=matched&&rid?profiles.subscribers.get(login)??null:null;
    const planSource=services.get(product)??null;
    const plan=planSource&&profiles.plans.get(product)===profiles.plans.get(planSource)
      ?profiles.plans.get(planSource)??null:null;
    const txId=invoice?row.trans_id:receipt?row.translog_id:row.id;
    hist.add++;
    hash.update(JSON.stringify([section,row.id,rid,uid,plan]));
    if(!apply)return;
    const details=normalizeBillingHistoryDetails({...row,source_timezone:'Asia/Beirut'});
    if(!receipt&&!invoice){
      details.payer=clean(sellers.get(row.payer_id)?.name)||'Administrator';
      details.payee=clean(sellers.get(row.payee_id)?.name)||'Administrator';
    }
    const args=['proradius',section,row.id,occurred,category,status,ccy,amount,paid,debt,
      clean(owner),matched?clean(client.user_id):null,planSource,rid,uid,plan,clean(seller?.name),login,
      matched?clean(client.shortname):null,product,invoice?row.id:invoices.get(txId)??null,
      validId(txId)?txId:null,receipt?row.id:null,JSON.stringify(details)];
    insert.run(...args);
  }
  for(const row of tables.translog){
    if(links.has(row.id))links.set(row.id,links.get(row.id)===null?row:false);
    if(sections.transactions)append('transactions',row,row);
  }
  seen.clear();
  if(sections.invoices)for(const row of tables.invoices)append('invoices',row,links.get(row.trans_id));
  seen.clear();
  if(sections.receipts)for(const row of tables.translog_payment)append('receipts',row,links.get(row.translog_id));
  return ()=>{
    if(fingerprint(db)!==initial)throw Object.assign(new Error('Billing history changed'),{status:409});
    db.exec(BILLING_HISTORY_SCHEMA);
    const count=db.prepare('INSERT INTO main.billing_history('+columns+') SELECT '+columns+' FROM temp.pro_history_stage').run().changes;
    if(count!==summary.invoices.add+summary.receipts.add+summary.transactions.add)throw new Error('Unexpected history count');
  };
}
