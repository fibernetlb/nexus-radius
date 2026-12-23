import test from 'node:test';
import assert from 'node:assert/strict';
import {shareChangeRatio,accountingSheets,statementSheets,allStatementSheets,summaryTransactionSheet} from '../public/accounting-xlsx.js';
import {writeXlsx} from '../public/subscriber-xlsx.js';

test('annual export preserves inactive resellers, separate currencies, losses and cents',async()=>{
  const annual=Array.from({length:12},(_,i)=>({month:'2026-'+String(i+1).padStart(2,'0'),results:[]}));
  annual[0].results=[{currency:'USD',income_cents:123,expenses_cents:200,profit_cents:-77},
    {currency:'EUR',income_cents:400,expenses_cents:0,profit_cents:400}];
  const sheets=accountingSheets({annual,period:'2026-07',currency:'USD',resellerRoster:[{id:3,name:'Zero',login:'branch'}],
    yearIncome:[{id:1,name:'=Alice',currency:'USD',months:{'2026-01':{cents:123}}},
      {id:2,name:'Bob',currency:'EUR',months:{'2026-01':{cents:400}}}],
    schedules:[{currency:'USD',months:{'2026-01':{payee:'Rent',cents:200}}}]});
  assert.deepEqual(sheets.map(s=>s.name),['Reseller Payments','Expenses','Net Profit','Bandwidth Share','Company Share','CEO Share']);
  const [payments,expenses,profit]=sheets.map(s=>s.rows);
  assert.equal(payments.find(r=>r[0]==='branch \u00b7 Zero').at(-1),0);
  assert.equal(payments.find(r=>r[0]==='Total'&&r[1]==='USD').at(-1),1.23);
  assert.equal(expenses[1][5],2);
  assert.deepEqual(profit.slice(1).map(r=>r.at(-1)),[1.23,2,-0.77,4,0,4]);
  assert.equal(profit[1].length,15);
  assert.ok((await writeXlsx(sheets)).length>1000);
});

test('share sheets preserve separate currencies, wallet balances and annual carryover',async()=>{
  const annual=Array.from({length:12},(_,i)=>({month:'2026-'+String(i+1).padStart(2,'0'),results:[]}));
  const year={opening:1000,income:123,expenses:1500,net:-1377,closing:-377,
    months:annual.map(({month},i)=>({month,income:i?0:123,expenses:i===11?1500:0,net:i===11?-1500:i?0:123,closing:i===11?-377:1123}))};
  const sheets=accountingSheets({annual,period:'2026-03',currency:'USD',resellerRoster:[],yearIncome:[],schedules:[],
    shares:{balances:[{wallet:'company',currency:'EUR',year},{wallet:'ceo',currency:'USD',year}]}});
  const [bandwidth,company,ceo]=sheets.slice(3).map(s=>s.rows);
  assert.equal(bandwidth[0].length,15);
  assert.equal(bandwidth[0][14],'Year total 2026');
  assert.ok(bandwidth.slice(1).every(r=>r.slice(2).every(n=>n===0)));
  assert.equal(company[4][14],0);
  assert.equal(company[8][1],'EUR');
  assert.deepEqual(company.slice(5).map(r=>r[14]),[1.23,15,-13.77,-3.77]);
  assert.deepEqual(ceo[4].slice(2),[...Array(11).fill(11.23),-3.77,-3.77]);
  assert.ok((await writeXlsx(sheets)).length>1000);
});

test('statement export keeps negative carry, numeric cents, all pages and closing balance',async()=>{
  const data={share:'CEO Share',currency:'USD',period:'2026-12',opening:-123,closing:-123,items:[]};
  assert.equal(statementSheets(data)[0].rows.at(-1)[7],-1.23);
  data.items=Array.from({length:10000},(_,i)=>({day:'2026-12-01',label:'=Text',detail:'bank_transfer',cents:i%2?-101:101,balance:i%2?-123:-22}));
  const sheets=statementSheets(data);
  assert.equal(sheets.length,2);
  assert.equal(sheets[0].rows.length,10001);
  assert.deepEqual(sheets[1].rows[2],['2026-12-01','Income','=Text','bank transfer','USD',1.01,null,-0.22]);
  assert.deepEqual(sheets[1].rows[3].slice(5),[null,1.01,-1.23]);
  assert.equal(sheets[0].rows.at(-1)[7],sheets[1].rows[1][7]);
  assert.ok((await writeXlsx(sheets)).length>1000);
  const blank={opening:-55,items:[],closing:-55};
  const combined=allStatementSheets({bandwidth:blank,company:blank,ceo:data},'2026','USD');
  assert.deepEqual(combined.map(s=>s.name),['Summary','Bandwidth Share','Company Share','CEO Share']);
  assert.deepEqual(combined.map(s=>s.rows.length),[5,3,3,10003]);
  assert.deepEqual(combined.slice(1).map(s=>s.rows.at(-1)[7]),[-0.55,-0.55,-1.23]);
  assert.deepEqual(combined[0].rows.at(-1),['All shares','2026','USD',-2.33,5050,5050,-2.33]);
  assert.ok((await writeXlsx(combined)).length>1000);
  assert.throws(()=>statementSheets({...data,closing:0}),/Closing balance/);
});

test('combined monthly summary adds cents across shares including inactive and negative balances',()=>{
  const [summary]=allStatementSheets({
    bandwidth:{opening:10,items:[{cents:20,balance:30,detail:'cash'}],closing:30},
    company:{opening:0,items:[{cents:-31,balance:-31,detail:'rent'}],closing:-31},
    ceo:{opening:2,items:[],closing:2}
  },'2026-07','EUR');
  assert.deepEqual(summary.rows.slice(1),[
    ['Bandwidth Share','2026-07','EUR',0.1,0.2,0,0.3],
    ['Company Share','2026-07','EUR',0,0,0.31,-0.31],
    ['CEO Share','2026-07','EUR',0.02,0,0,0.02],
    ['All shares','2026-07','EUR',0.12,0.2,0.31,0.01]
  ]);
});

test('dashboard separates currency and uses period opening and paid expenses',async()=>{
 const {shareSummaryRows}=await import('../public/company-expenses.js');
 const b=[{wallet:'company',currency:'EUR',opening:-40,income:20,paid:60,year:{opening:3,income:200,expenses:60}},
 {wallet:'ceo',currency:'EUR',opening:5,income:10,paid:0,year:{opening:0,income:15,expenses:0}},
 {wallet:'company',currency:'USD',opening:999}];
 assert.deepEqual(shareSummaryRows(b,'EUR',false),[[0,0,0,0],[-40,20,60,-80],[5,10,0,15],[-35,30,60,-65]]);
 assert.deepEqual(shareSummaryRows(b,'EUR',true)[3],[3,215,60,158]);
});

test('filtered export keeps ledger balances across hidden receipts and pagination',async()=>{
 const data={share:'All shares',period:'2026-04',currency:'USD',label:'Expenses',opening:-100,closing:501,
   items:Array.from({length:21},(_,i)=>({day:'2026-04-01',wallet:'ceo',cents:-25,label:'=Text',detail:'office_rent',balance:1000-i*25}))};
 const sheet=summaryTransactionSheet(data);
 assert.equal(sheet.rows.length,24);
 assert.deepEqual(sheet.rows[2],['2026-04-01','CEO Share','Expense','=Text','office rent','USD',null,0.25,10]);
 assert.equal(sheet.rows.at(-2).at(-1),5);
 assert.deepEqual(sheet.rows.at(-1).slice(-3),[0,5.25,5.01]);
 assert.equal(summaryTransactionSheet({...data,items:[]}).rows.length,3);
 assert.ok((await writeXlsx([sheet])).length>1000);
});

test('share comparison uses calendar periods, partial periods and equal inclusive custom ranges',async()=>{
 const {previousSharePeriod:prev}=await import('../public/company-expenses.js');
 assert.deepEqual(prev('2024-03',false),{start:'2024-02-01',end:'2024-02-29'});
 assert.deepEqual(prev('2024-03',true),{start:'2023-01-01',end:'2023-12-31'});
 for(const [preset,start,end,a,b] of [
 ['this-month','2024-03-01','2024-03-31','2024-02-01','2024-02-29'],
 ['this-month','2026-01-01','2026-01-08','2025-12-01','2025-12-08'],
 ['this-year','2024-01-01','2024-02-29','2023-01-01','2023-02-28'],
 ['this-week','2026-12-21','2026-12-23','2026-12-14','2026-12-16'],
 ['last-week','2026-12-14','2026-12-20','2026-12-07','2026-12-13'],
 ['last-month','2026-02-01','2026-02-28','2026-01-01','2026-01-31'],
 ['last-year','2025-01-01','2025-12-31','2024-01-01','2024-12-31'],
 ['today','2026-01-01','2026-01-01','2025-12-31','2025-12-31'],
 ['','2026-01-01','2026-01-03','2025-12-29','2025-12-31']]){
   assert.deepEqual(prev(null,false,{start,end},preset),{start:a,end:b});
 }
});

test('optional comparison exports signed cents and previous dates without changing detail sheets',async()=>{
 const empty={opening:0,closing:0,items:[]};
 const data={bandwidth:{opening:-100,closing:23,items:[{day:'2026-02-01',label:'Test',detail:'cash',cents:123,balance:23}]},company:empty,ceo:empty};
 const before={period:'2026-01-01 to 2026-01-31',statements:{bandwidth:{opening:0,closing:-48,items:[
   {day:'2026-01-01',label:'Payment',detail:'cash',cents:153,balance:153},
   {day:'2026-01-31',label:'ISP',detail:'service',cents:-201,balance:-48}]},company:empty,ceo:empty},rows:[[0,153,201,-48],[0,0,0,0],[0,0,0,0],[0,153,201,-48]]};
 const normal=allStatementSheets(data,'2026-02','USD');
 const compared=allStatementSheets(data,'2026-02','USD',before);
 assert.equal(normal[0].rows[0].length,7);
 assert.deepEqual(compared.slice(1,4),normal.slice(1));
 for(const [sheets,enabled] of [[normal,false],[compared,true]]){
   const archive=new TextDecoder().decode(await writeXlsx(sheets));
   for(const name of ['xl/drawings/drawing1.xml','xl/charts/chart1.xml','xl/charts/chart2.xml','xl/charts/chart3.xml']){
     assert.equal(archive.includes(name),enabled);
   }
 }
 const custom=allStatementSheets(data,'2026-02','USD',{...before,custom:true});
 assert.deepEqual(custom.slice(4).map(s=>s.name),['Comparison Bandwidth Share','Comparison Company Share','Comparison CEO Share']);
 assert.equal(custom[0].rows[0][7],'Comparison period');
 assert.deepEqual(custom[0].rows.slice(1),compared[0].rows.slice(1));
 assert.ok((await writeXlsx(custom)).length>1000);
 assert.deepEqual(compared.slice(4).map(s=>s.name),['Previous Bandwidth Share','Previous Company Share','Previous CEO Share']);
 assert.deepEqual(compared[4].rows.map(r=>r[7]).slice(1),[0,1.53,-0.48,-0.48]);
 assert.equal(compared[6].rows[1][0],before.period);
 assert.throws(()=>allStatementSheets(data,'2026-02','USD',{...before,statements:{}}),/unavailable/);
 assert.throws(()=>allStatementSheets(data,'2026-02','USD',{...before,statements:{...before.statements,bandwidth:empty}}),/changed/);
 for(const i of [1,4])assert.deepEqual(compared[0].rows[i].slice(7),[before.period,1.53,-0.30,-30/153,2.01,-2.01,-1,-0.48,0.71,71/48]);
 assert.ok((await writeXlsx(compared)).length>1000);
});

test('percentage changes use absolute baselines and combined amounts',()=>{
 assert.equal(shareChangeRatio(-30,-60),0.5);
 assert.equal(shareChangeRatio(-90,-60),-0.5);
 assert.equal(shareChangeRatio(20,0),null);
 assert.equal(shareChangeRatio(0,0),0);
 const record=cents=>({opening:0,items:[{cents,balance:cents,detail:'cash'}],closing:cents});
 const [sheet]=allStatementSheets({bandwidth:record(300),company:record(100),ceo:record(100)},'2026','USD',
   {period:'2025',statements:{bandwidth:record(100),company:record(300),ceo:{opening:0,items:[],closing:0}},rows:[[0,100,0,100],[0,300,0,300],[0,0,0,0],[0,400,0,400]]});
 assert.deepEqual(sheet.percentages,[10,13,16]);
 assert.equal(sheet.rows[3][10],'N/A');
 assert.equal(sheet.rows[4][10],0.25);
 assert.equal(sheet.rows[4][13],0);
 assert.equal(sheet.rows[4][16],0.25);
});

test('share comparison bars align both periods and draw deficits left of zero',async()=>{
 const {shareBarScale}=await import('../public/company-expenses.js');
 const scale=shareBarScale([-200,300,0]);
 assert.equal(scale.zero,40);
 assert.deepEqual(scale.bar(-200),{left:0,width:40});
 assert.deepEqual(scale.bar(300),{left:40,width:60});
 assert.deepEqual(shareBarScale([0,0]).bar(0),{left:0,width:0});
 assert.equal(shareBarScale([-500,-200]).zero,100);
});
