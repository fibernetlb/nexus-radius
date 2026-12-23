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
  const bytes=await writeXlsx(accountingSheets(d));
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  link.download='Accounting-'+d.period.slice(0,4)+'.xlsx';
  document.body.append(link);
  try{link.click()}finally{
    link.remove();
    setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  }
}
