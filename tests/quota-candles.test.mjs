import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaAmounts,quotaDetails,quotaGaugeDetails,quotaSeries,quotaSize} from '../public/quota-candles.js';
import {applyQuotaUsage,validateQuotaSnapshot} from '../public/online-traffic.js';

const sample={chargeable_bytes:580,bypass_bytes:350,free_time_bytes:300,network_bypass_bytes:50};

test('horizontal daily gauge counts only billed traffic, preserves excess and handles unlimited plans',()=>{
  const data={used:580,limit:1000,free:350,time:300,bypass:50};
  const gauge=quotaDetails(data);
  assert.equal(gauge.label,'58%');
  assert.deepEqual(gauge.entries.map(([k,n])=>[k,n]),[['Total',930],['Free',300],['Counted',580],['Bypass',50]]);
  assert.equal(quotaDetails({...data,used:1001}).label,'100%');
  assert.equal(quotaDetails({...data,used:1150}).label,'115%');
  assert.equal(quotaDetails({...data,used:1}).label,'<1%');
  assert.equal(quotaDetails({...data,used:0}).label,'0%');
  assert.equal(quotaDetails({...data,limit:0}).label,'∞');
  assert.equal(quotaDetails({...data,limit:null}).pct,null);
  assert.equal(quotaSize(6e9),'6 GB');
});

test('fixed FUP targets only change the directory gauge denominator and label',()=>{
  const data={used:580,limit:1000,free:350,time:300,bypass:50};
  const base=quotaGaugeDetails(data);
  assert.equal(base.target,'');
  assert.equal(base.heading,'Daily quota');
  assert.equal(base.summary,'58% of 1 KB base quota');
  const row={...data,display_fup_level:2,display_quota_bytes:2000};
  const gauge=quotaGaugeDetails(row);
  assert.equal(gauge.limit,2000);
  assert.equal(gauge.label,'29%');
  assert.equal(gauge.target,'FUP 2');
  assert.equal(gauge.heading,'FUP 2 target');
  assert.match(gauge.summary,/FUP 2 target · 29% of 2 KB/);
  assert.deepEqual(gauge.entries,base.entries);
  assert.equal(row.limit,1000);
  assert.equal(quotaDetails(row).label,'58%');
  assert.equal(quotaGaugeDetails({...row,used:2400}).label,'120%');
  const fallback=quotaGaugeDetails({...row,display_quota_bytes:null});
  assert.equal(fallback.target,'FUP 2 → Base');
  assert.match(fallback.heading,/FUP 2 unavailable.*Base quota/);
  assert.match(fallback.summary,/FUP 2 unavailable.*58%/);
  assert.equal(fallback.limit,1000);
  assert.equal(quotaGaugeDetails({...row,display_quota_bytes:null,limit:0}).label,'∞');
});

test('live snapshots refresh level-only changes, missing thresholds and a return to base',()=>{
  const row={id:'sub',used_bytes:580,bypass_bytes:350,quota_bytes:1000,free_time_bytes:300,network_bypass_bytes:50};
  const frame={day:'2026-12-18',observed_at:'2026-12-18T00:00:00Z',total:1,complete:true,truncated:false};
  const rows=[{...row}];
  const apply=fields=>{
    const {items}=validateQuotaSnapshot({...frame,items:[{...row,...fields}]});
    return applyQuotaUsage(rows,new Map([[row.id,items[0]]]));
  };
  const first={display_fup_level:1,display_quota_bytes:1000};
  assert.equal(apply(first),true);
  assert.equal(apply(first),false);
  assert.equal(apply({...first,display_fup_level:1000}),true);
  assert.equal(rows[0].display_fup_level,1000);
  assert.equal(apply({display_fup_level:1000,display_quota_bytes:2000}),true);
  assert.equal(rows[0].quota_bytes,1000);
  assert.equal(apply({display_fup_level:1000,display_quota_bytes:null}),true);
  assert.equal(rows[0].display_quota_bytes,null);
  assert.equal(apply({}),true);
  assert.deepEqual(rows,[row]);
  assert.equal(apply({}),false);
  for(const fields of [
    {display_fup_level:2},{display_quota_bytes:1000},
    ...[null,'2',0,1.5,1001].map(display_fup_level=>({...first,display_fup_level})),
    ...[-1,0,0.1,'2000',Number.MAX_SAFE_INTEGER+1].map(display_quota_bytes=>({...first,display_quota_bytes}))
  ])assert.throws(()=>apply(fields),/Invalid quota item/);
  assert.deepEqual(rows,[row]);
});

test('legacy exclusions, unknown monthly totals and partially split buckets are never double counted',()=>{
  assert.deepEqual(quotaAmounts(sample),{total:930,free:300,charged:580,bypass:50,legacy:0});
  assert.deepEqual(quotaAmounts({...sample,bypass_bytes:450}),{total:1030,free:300,charged:580,bypass:50,legacy:100});
  assert.deepEqual(quotaAmounts({...sample,bypass_bytes:5}),{total:585,free:null,charged:580,bypass:null,legacy:5});
  assert.deepEqual(quotaAmounts({chargeable_bytes:42,bypass_bytes:40}),{total:82,free:null,charged:42,bypass:null,legacy:40});
  assert.deepEqual(quotaAmounts({chargeable_bytes:42,bypass_bytes:0}),{total:42,free:0,charged:42,bypass:0,legacy:0});
  assert.equal(quotaAmounts({chargeable_bytes:42,bypass_bytes:null}).total,null);
  assert.equal(quotaAmounts({chargeable_bytes:Number.MAX_SAFE_INTEGER,bypass_bytes:3}).total,null);
});

test('hours in UTC, policy dates and calendar months keep unrecorded gaps distinct from zero',()=>{
  for(const [key,field,from,to] of [
    ['hourly','hour_utc','2026-01-31T23:00:00.000Z','2026-02-01T01:00:00.000Z'],
    ['daily','day','2024-02-28','2024-03-01'],
    ['monthly','month','2025-12','2026-02']
  ]){
    const records=[{[field]:to,...sample},{[field]:from,chargeable_bytes:0,bypass_bytes:0}];
    const {points,top,prior}=quotaSeries(records,key).window();
    assert.equal(points.length,3);assert.equal(points[0].total,0);assert.equal(points[1].missing,true);
    assert.equal(points[2].total,930);assert.equal(points[2].bypass,50);assert.equal(prior,-1);
    assert.ok(top>=930);
  }
  assert.equal(quotaSeries([null,{}, {...sample,day:'2023-02-29'}],'daily').window(),null);
  assert.equal(quotaSeries([{...sample,hour_utc:'2026-02-01T01:20:00.000Z'}],'hourly').window(),null);
});

test('quota history pages backwards with bounded calendar windows and no repeated periods',()=>{
  const rows=Array.from({length:19},(_,i)=>({day:'2026-02-'+String(i+1).padStart(2,'0'),...sample}));
  const series=quotaSeries([{...sample,day:'2001-01-01'},...rows],'daily');
  const newest=series.window(),earlier=series.window(newest.prior),first=series.window(earlier.prior);
  assert.equal(newest.points.length,14);
  assert.equal(earlier.points.filter(p=>!p.missing).length,5);
  assert.equal(first.points.length,1);
  assert.equal(first.prior,-1);
});

test('an in-place refresh recognizes a changed split or allowance, including midnight',()=>{
  const row={id:'sub',used_bytes:40,bypass_bytes:60,quota_bytes:100,free_time_bytes:10,network_bypass_bytes:50};
  const frame={items:[row],day:'2026-12-18',observed_at:'2026-12-18T00:00:00Z',total:1,complete:true,truncated:false};
  const rows=[{...row}];
  const apply=()=>applyQuotaUsage(rows,new Map([[row.id,row]]));
  assert.equal(apply(),false);
  Object.assign(row,{free_time_bytes:20,network_bypass_bytes:40});
  assert.equal(apply(),true);assert.equal(rows[0].network_bypass_bytes,40);
  row.quota_bytes=0;assert.equal(apply(),true);assert.equal(rows[0].quota_bytes,0);
  Object.assign(row,{used_bytes:0,bypass_bytes:0,free_time_bytes:null,network_bypass_bytes:null});
  assert.equal(apply(),true);assert.deepEqual(rows,[row]);
  assert.equal(validateQuotaSnapshot(frame),frame);
  for(const k of ['quota_bytes','free_time_bytes','network_bypass_bytes']){
    assert.throws(()=>validateQuotaSnapshot({...frame,items:[{...row,[k]:-1}]}),/Invalid quota item/);
  }
});
