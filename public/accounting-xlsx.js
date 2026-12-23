import {resellerCaption} from './reseller-caption.js';
import {writeXlsx} from './subscriber-xlsx.js';

export function accountingLabels(d){
  const labels=new Map(d.resellerRoster.map(r=>[r.id,r.displayName??resellerCaption(r.login,r.name)]));
  const label=r=>({...r,name:labels.get(r.id)??r.name});
  return {...d,resellerRoster:d.resellerRoster.map(r=>({...label(r),displayName:labels.get(r.id)})),yearIncome:d.yearIncome.map(label),resellers:(d.resellers??[]).map(label)};
}

export function annualRecords(d,income){
  function resellerRows(){
    const received=new Set(d.yearIncome.map(r=>r.id));
    const empty=d.resellerRoster.filter(r=>!received.has(r.id)).map(r=>({...r,currency:d.currency,cents:0,months:{}}));
    return [...d.yearIncome,...empty].map(r=>({...r,payee:r.name,total:r.cents}))
      .sort((a,b)=>a.name.localeCompare(b.name)||a.currency.localeCompare(b.currency));
  }
  return income?resellerRows():d.schedules.map(s=>{
    const bills=Object.values(s.months);
    const collect=k=>[...new Set(bills.map(b=>b[k]).filter(Boolean))].join(' / ');
    return {...s,payee:collect('payee'),category:collect('category'),description:collect('description'),frequency:bills[0].monthly?'Monthly':'Once'};
  }).sort((a,b)=>a.category.localeCompare(b.category)||a.payee.localeCompare(b.payee));
}

export function accountingSheets(d){
  d=accountingLabels(d);
  const year=d.period.slice(0,4);
  const months=d.annual.map(m=>m.month);
  const labels='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
  function sheet(name,fields,widths){
    return {name,amounts:true,widths:[...widths,...labels.map(()=>16),19],
      rows:[[...fields,'Currency',...labels,'Year total '+year]]};
  }
  const payments=sheet('Reseller Payments',['Reseller'],[32,13]);
  const expenses=sheet('Expenses',['Payee','Category','Description','Frequency'],[30,22,42,15,13]);
  const profit=sheet('Net Profit',['Measure'],[25,13]);
  const currencies=new Set(d.annual.flatMap(m=>m.results.map(r=>r.currency)));
  function append(target,fields,cents){
    target.rows.push([...fields,...cents.map(n=>n/100),cents.reduce((a,b)=>a+b,0)/100]);
  }
  for(const target of [payments,expenses]){
    const income=target===payments;
    const totals=new Map();
    for(const r of annualRecords(d,income)){
      const fields=income?[r.payee]:[r.payee,r.category,r.description,r.frequency];
      const values=months.map(m=>r.months[m]?.cents??0);
      append(target,[...fields,r.currency],values);
      if(!totals.has(r.currency))totals.set(r.currency,months.map(()=>0));
      values.forEach((v,i)=>{totals.get(r.currency)[i]+=v});
      currencies.add(r.currency);
    }
    for(const [code,values] of totals){
      append(target,['Total',...(income?[]:['','','']),code],values);
    }
  }
  for(const code of currencies){
    const results=d.annual.map(m=>m.results.find(r=>r.currency===code));
    for(const [label,key] of [['Income','income_cents'],['Expenses','expenses_cents'],['Net profit','profit_cents']]){
      append(profit,[label,code],results.map(r=>r?.[key]??0));
    }
  }
  function shareSheet(wallet,name){
    const target=sheet(name,['Measure'],[25,13]);
    const balances=(d.shares?.balances??[]).filter(b=>b.wallet===wallet);
    for(const code of new Set([d.currency,...balances.map(b=>b.currency)])){
      const statement=balances.find(b=>b.currency===code)?.year;
      const byMonth=new Map(statement?.months.map(m=>[m.month,m])??[]);
      for(const [label,key] of [['Income','income'],['Expenses','expenses'],['Net change','net'],['Remaining balance','closing']]){
        // Use the statement's year-end balance, never the sum of twelve balances.
        target.rows.push([label,code,...months.map(m=>(byMonth.get(m)?.[key]??0)/100),(statement?.[key]??0)/100]);
      }
    }
    return target;
  }
  return [payments,expenses,profit,shareSheet('bandwidth','Bandwidth Share'),
    shareSheet('company','Company Share'),shareSheet('ceo','CEO Share')];
}

export async function downloadAccounting(d){
  return downloadWorkbook(accountingSheets(d),'Accounting-'+d.period.slice(0,4)+'.xlsx');
}

export function statementSheets({share,period,currency,items,opening,closing},combined=false){
  const sheets=[];
  let balance=opening;
  // Reserve three rows for headings and both balances on every worksheet.
  const limit=combined?80000:9998;
  if(items.length>(combined?limit:8*limit))throw Error('Statement exceeds Excel export capacity. Export by month instead.');
  for(let offset=0;offset<items.length||offset===0;offset+=limit){
    const rows=[['Date','Type','Reseller / payee','Details','Currency','Income','Expense','Running balance'],
      [period,offset?'Carried forward':'Opening balance',share,'',currency,null,null,balance/100]];
    let income=0,expenses=0;
    for(const row of items.slice(offset,offset+limit)){
      balance+=row.cents;
      if(balance!==row.balance)throw Error('Running balance mismatch. Reopen the statement.');
      if(row.cents>0)income+=row.cents;
      else expenses-=row.cents;
      rows.push([row.day,row.cents>0?'Income':'Expense',row.label,row.detail.replaceAll('_',' '),currency,
        row.cents>0?row.cents/100:null,row.cents<0?-row.cents/100:null,balance/100]);
    }
    rows.push([period,offset+limit<items.length?'Carry forward':'Closing balance',share,'Sheet totals',currency,income/100,expenses/100,balance/100]);
    sheets.push({name:share+(items.length>limit?' '+(sheets.length+1):''),amounts:true,widths:[period.length>10?30:16,22,42,38,14,18,18,23],rows});
  }
  if(balance!==closing)throw Error('Closing balance mismatch. Reopen the statement.');
  return sheets;
}

export function shareChangeRatio(current,previous){
  if(previous===0)return current===0?0:null;
  return (current-previous)/Math.abs(previous);
}

export function allStatementSheets(statements,period,currency,comparison=null){
  const rows=[['Share','Period','Currency','Opening balance','Income','Expenses','Closing balance']];
  const widths=[25,period.length>10?30:14,14,22,19,19,22];
  if(comparison){
    const prefix=comparison.custom?'Comparison ':'Previous ';
    rows[0].push(prefix+'period',prefix+'income','Income change','Income change %',prefix+'expenses','Expense change','Expense change %',prefix+'closing balance','Closing balance change','Closing balance change %');
    widths.push(30,25,20,22,26,21,23,34,28,31);
  }
  function append(share,amounts){
    const row=[share,period,currency,...amounts.map(n=>n/100)];
    if(comparison){
      const before=comparison.rows[rows.length-1];
      row.push(comparison.period);
      for(const i of [1,2,3])row.push(before[i]/100,(amounts[i]-before[i])/100,shareChangeRatio(amounts[i],before[i])??'N/A');
    }
    rows.push(row);
  }
  const totals=[0,0,0,0];
  const details=[],previousSheets=[];
  for(const [key,share] of [['bandwidth','Bandwidth Share'],['company','Company Share'],['ceo','CEO Share']]){
    const statement=statements[key];
    if(comparison){
      const prior=comparison.statements?.[key];
      if(!prior)throw Error('Comparison statement unavailable. Refresh Accounting and retry.');
      const sheet=statementSheets({...prior,share,period:comparison.period,currency},true)[0];
      sheet.name=(comparison.custom?'Comparison ':'Previous ')+share;
      const [,income,expenses,closing]=comparison.rows[previousSheets.length];
      const totals=sheet.rows.at(-1);
      if(totals[5]!==income/100||totals[6]!==expenses/100||prior.closing!==closing)
        throw Error('Comparison balances changed. Refresh Accounting and retry.');
      previousSheets.push(sheet);
    }
    details.push(statementSheets({...statement,share,period,currency},true)[0]);
    let income=0,expenses=0;
    for(const {cents} of statement.items){
      if(cents>0)income+=cents;
      else expenses-=cents;
    }
    const amounts=[statement.opening,income,expenses,statement.closing];
    amounts.forEach((n,i)=>{totals[i]+=n});
    append(share,amounts);
  }
  append('All shares',totals);
  return [{name:'Summary',shareCharts:Boolean(comparison),amounts:true,percentages:comparison?[10,13,16]:[],widths,rows},...details,...previousSheets];
}

export async function downloadAllStatements(statements,period,currency,comparison=null){
  const sheets=allStatementSheets(statements,period,currency,comparison);
  try{await downloadWorkbook(sheets,'All-Shares-'+period+'-'+currency+'.xlsx')}
  catch(e){
    if(e.message.includes('Workbook too large'))throw Error('Combined workbook too large. Export shorter periods or individual shares.');
    throw e;
  }
}

export function summaryTransactionSheet({share,period,currency,label,items,opening,closing}){
  const names={bandwidth:'Bandwidth Share',company:'Company Share',ceo:'CEO Share'};
  const rows=[['Date','Share','Type','Reseller / payee','Details','Currency','Income','Expense','Running balance'],
    [period,share,'Opening balance','',label,currency,null,null,opening/100]];
  let income=0,expenses=0;
  for(const row of items){
    const receipt=row.cents>0;
    if(receipt)income+=row.cents;
    else expenses-=row.cents;
    // Filtered statements keep the full ledger balance at each transaction.
    rows.push([row.day,names[row.wallet]??share,receipt?'Income':'Expense',row.label,row.detail.replaceAll('_',' '),
      currency,receipt?row.cents/100:null,receipt?null:-row.cents/100,row.balance/100]);
  }
  rows.push([period,share,'Closing balance','Period balance',label==='Closing balance'?'All transactions':'Balances include both income and expenses',
    currency,income/100,expenses/100,closing/100]);
  return {name:label,amounts:true,widths:[period.length>10?30:16,24,22,38,48,14,18,18,23],rows};
}

export async function downloadSummaryTransactions(data){
  const filename=[data.share,data.label,data.period,data.currency].join('-').replaceAll(' ','-')+'.xlsx';
  try{await downloadWorkbook([summaryTransactionSheet(data)],filename)}
  catch(e){
    if(e.message.includes('Workbook too large'))throw Error('Transaction export too large. Select a shorter period or an individual share.');
    throw e;
  }
}

export function downloadStatement(data){
  return downloadWorkbook(statementSheets(data),[data.share.replaceAll(' ','-'),data.period,data.currency].join('-')+'.xlsx');
}

export async function downloadWorkbook(sheets,filename){
  const bytes=await writeXlsx(sheets);
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  link.download=filename;
  document.body.append(link);
  try{link.click()}finally{
    link.remove();
    setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  }
}
