import test from 'node:test';
import assert from 'node:assert/strict';
import {accountingSheets} from '../public/accounting-xlsx.js';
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
