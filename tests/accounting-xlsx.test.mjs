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
  assert.deepEqual(sheets.map(s=>s.name),['Reseller Payments','Expenses','Net Profit']);
  const [payments,expenses,profit]=sheets.map(s=>s.rows);
  assert.equal(payments.find(r=>r[0]==='branch \u00b7 Zero').at(-1),0);
  assert.equal(payments.find(r=>r[0]==='Total'&&r[1]==='USD').at(-1),1.23);
  assert.equal(expenses[1][5],2);
  assert.deepEqual(profit.slice(1).map(r=>r.at(-1)),[1.23,2,-0.77,4,0,4]);
  assert.equal(profit[1].length,15);
  assert.ok((await writeXlsx(sheets)).length>1000);
});
