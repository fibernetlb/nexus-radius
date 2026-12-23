import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

const path='/load-balance/abuse';
const defaults={revision:0,enabled:true,threshold_percent:150,consecutive_days:5,fup_level:1,
  peak_start:'22:00',peak_end:'02:00',download_kbps:512};

function fixture(t,timezone='UTC'){
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2030-03-08T12:00:00Z')});
  const at=value=>t.mock.timers.setTime(Date.parse(value));
  const password=randomUUID(),adminEmail='lb-operator@example.test';
  const service=createService({dbPath:':memory:',timezone,encryptionKey:randomBytes(32).toString('hex'),adminEmail,adminPassword:password});
  t.after(()=>service.close());
  const admin=service.login(adminEmail,password).actor;
  const request=(url,body,actor=admin)=>service.referenceRequest({
    method:body===undefined?'GET':'POST',path:url,actor,query:{},body:body??{}
  }).data;
  const save=(changes={},actor)=>request(path+'/settings',{...defaults,...changes},actor);
  const report=()=>request(path);
  const plan=service.createPlan(admin,{name:'Daily allowance',price_cents:1100,currency:'USD',cycle_days:30,
    daily_quota_bytes:1000000,down_kbps:8000,up_kbps:2000,fup_down_kbps:1500,fup_up_kbps:800});
  function customer(username){
    const row=service.createSubscriber(admin,{name:username,username,plan_id:plan.id,password:randomUUID()});
    const [invoice]=service.listInvoices(admin,Date.now(),row.id);
    service.recordPayment(admin,invoice.id,{amount_cents:invoice.amount_cents,reference:randomUUID()});
    return service.listSubscribers(admin,Date.now(),row.id)[0];
  }
  const put=service.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)');
  const usage=(user,day,used=1500000,bypass=0)=>put.run(user.id,day,used,bypass);
  const tick=async stamp=>{
    if(stamp)at(stamp);
    await service.reconcilePeriodic();
  };
  const directory=user=>request('/users/directory').items.find(row=>row.id===user.id);
  return {service,admin,request,report,save,customer,at,usage,tick,directory};
}

test('LB uses consecutive local dates across DST, counting only chargeable bytes at the exact percentage',async t=>{
  const f=fixture(t,'America/New_York');
  const match=f.customer('match'),gap=f.customer('missing-day'),low=f.customer('below-threshold');
  const initial=f.report().settings;
  assert.equal(initial.enabled,false);
  assert.equal(initial.revision,0);
  assert.equal(initial.fup_level,1);
  assert.ok(initial.available_levels.includes(1));
  assert.equal(initial.timezone,'America/New_York');
  f.save();
  // Each observation is at 23:30 local. March 10 is a 23-hour civil day.
  const days=['2030-03-08','2030-03-09','2030-03-10','2030-03-11','2030-03-12'];
  const amounts=[1500000,1510000,1520000,1530000,1500000];
  for(const [i,day] of days.entries()){
    f.at(day+'T23:30:00'+(i<2?'-05:00':'-04:00'));
    f.usage(match,day,amounts[i],10000000);
    if(i!==2)f.usage(gap,day);
    f.usage(low,day,i===2?1499999:1500000,9000000);
    await f.tick();
    assert.equal(f.report().items.length,0);
  }
  await f.tick('2030-03-13T00:01:00-04:00');
  const cases=f.report().items;
  assert.equal(cases.length,1,'a repeated pass must not open another case');
  const [entry]=cases;
  assert.deepEqual([entry.subscriber_id,entry.username,entry.first_day,entry.last_day,entry.status,entry.peak_active],
    [match.id,match.username,days[0],days[4],'active',true]);
  f.service.db.prepare('INSERT INTO daily_usage_split(subscriber_id,day,free_time_bytes,network_bypass_bytes) VALUES(?,?,?,?)').run(match.id,days[0],7000000,3000000);
  const {items:details,recent,subscriber,peak_hours}=f.request(path+'/'+entry.id+'/days');
  assert.deepEqual(peak_hours,{start:'22:00',end:'02:00',timezone:'America/New_York',enabled:true});
  assert.deepEqual(subscriber,{username:'match',customer_name:'match',service_name:'Daily allowance',reseller_name:null});
  const daily=recent.find(r=>r.day===days[0]);
  assert.deepEqual([daily.chargeable_bytes,daily.bypass_bytes,daily.free_time_bytes,daily.network_bypass_bytes],[1500000,10000000,7000000,3000000]);
  assert.deepEqual(details.filter(d=>d.day<=days[4]).map(d=>[d.day,d.used_bytes,d.quota_bytes,d.percent]).sort(([a],[b])=>a.localeCompare(b)),
    days.map((day,i)=>[day,amounts[i],1000000,amounts[i]/10000]));
  assert.equal(f.directory(match).abuse,true);
  assert.notEqual(f.directory(gap).abuse,true);
  assert.notEqual(f.directory(low).abuse,true);
});

test('LB includes completed history, honors a manual reset for the entire day and requires a new full streak',async t=>{
  const f=fixture(t),line=f.customer('fresh-streak');
  for(const day of ['2030-03-08','2030-03-09']){
    f.at(day+'T17:00:00Z');
    f.usage(line,day);
    await f.tick();
  }
  f.at('2030-03-10T06:00:00Z');
  f.save({consecutive_days:2});
  const observe=async day=>{
    f.at(day+'T22:15:00Z');
    f.usage(line,day);
    await f.tick();
  };
  assert.equal(f.report().items.length,1);
  await observe('2030-03-10');
  await observe('2030-03-11');
  await f.tick('2030-03-12T00:01:00Z');
  const [entry]=f.report().items;
  assert.equal(entry.first_day,'2030-03-08');
  assert.equal(f.directory(line).abuse,true);
  f.request(path+'/'+entry.id+'/reset',{});
  assert.notEqual(f.directory(line).abuse,true);
  await f.tick('2030-03-12T12:55:00Z');
  assert.deepEqual(f.report().items.map(item=>item.status),['reset']);
  await observe('2030-03-12');
  assert.deepEqual(f.report().items.map(item=>item.status),['reset']);
  await observe('2030-03-13');
  await observe('2030-03-14');
  await f.tick('2030-03-15T00:01:00Z');
  const cases=f.report().items;
  assert.equal(cases.length,2);
  assert.equal(cases.find(item=>item.id===entry.id).status,'reset');
  const fresh=cases.find(item=>item.status==='active');
  assert.notEqual(fresh.id,entry.id);
  assert.deepEqual([fresh.first_day,fresh.last_day],['2030-03-13','2030-03-14']);
  assert.equal(f.directory(line).abuse,true);
});

test('LB enforces inclusive overnight peak minutes repeatedly, preserves normal FUP outside peak and ends at expiry',async t=>{
  const f=fixture(t),line=f.customer('night-rate');
  const nas=f.service.createNas(f.admin,{name:'Synthetic NAS',ip:'192.0.2.1',exporter_ip:'192.0.2.1',
    secret:randomUUID(),rate_profile:'filter-id'});
  const rate=()=>f.service.authorize({'NAS-IP-Address':nas.ip,'User-Name':line.username})['reply:Filter-Id'].value[0];
  f.save({consecutive_days:1});
  f.usage(line,'2030-03-08');
  f.usage(line,'2030-03-09');
  for(const [instant,peak,expected] of [
    ['2030-03-09T21:59:59Z',false,'1500/800'],
    ['2030-03-09T22:00:00Z',true,'512/800'],
    ['2030-03-10T02:00:59Z',true,'512/2000'],
    ['2030-03-10T02:01:00Z',false,'8000/2000'],
    ['2030-03-10T22:00:00Z',true,'512/2000']
  ]){
    await f.tick(instant);
    const [entry]=f.report().items;
    assert.equal(entry.status,'active');
    assert.equal(entry.peak_active,peak,instant);
    assert.equal(rate(),expected,instant);
  }
  const [entry]=f.report().items;
  const history=()=>f.request(path+'/'+entry.id+'/days').items;
  const day=()=>history().find(item=>item.day==='2030-03-10');
  assert.equal(day().used_bytes,0,'include a quiet day while the case remains active');
  f.usage(line,'2030-03-10',250000,7000000);
  await f.tick('2030-03-10T22:30:00Z');
  assert.equal(history().length,3);
  assert.deepEqual([day().used_bytes,day().percent],[250000,25]);
  await f.tick(line.valid_until);
  const [closed]=f.report().items;
  assert.equal(closed.status,'expired');
  assert.equal(closed.peak_active,false);
  assert.notEqual(f.directory(line).abuse,true);
  assert.throws(rate,{status:403});
  assert.equal(day().used_bytes,250000,'keep the last chargeable measurement when closing the case');
  assert.throws(()=>f.request(path+'/'+closed.id+'/reset',{}),{status:409});
});

test('LB includes bytes already present on activation day and keeps their quota unchanged',async t=>{
  const f=fixture(t),user=f.customer('activation'),day='2030-03-08';
  f.usage(user,day,9000000,450000);
  f.save({consecutive_days:1});
  const add=f.service.db.prepare('UPDATE daily_usage SET chargeable_bytes=chargeable_bytes+? WHERE subscriber_id=? AND day=?');
  add.run(1499999,user.id,day);await f.tick();
  assert.equal(f.report().items.length,0);
  add.run(1,user.id,day);await f.tick();
  assert.equal(f.report().items.length,0);
  await f.tick('2030-03-09T00:01:00Z');
  const [row]=f.report().items;
  const usage=()=>f.request(path+'/'+row.id+'/days').items.find(d=>d.day===day);
  assert.equal(usage().used_bytes,10500000);
  add.run(240000,user.id,day);
  f.request(path+'/'+row.id+'/reset',{});
  assert.equal(usage().used_bytes,10740000);
  assert.equal(f.service.db.prepare('SELECT chargeable_bytes FROM daily_usage WHERE subscriber_id=?').get(user.id).chargeable_bytes,10740000);
});

test('LB uses its own FUP level and excludes a plan without it, regardless of the Users gauge',async t=>{
  const f=fixture(t),staged=f.customer('staged');
  const plan=f.service.createPlan(f.admin,{name:'Basic',price_cents:1000,currency:'USD',cycle_days:30,
    daily_quota_bytes:1000000,down_kbps:8000,up_kbps:2000,fup_down_kbps:1500,fup_up_kbps:800});
  const native=f.customer('native');
  f.service.db.prepare('UPDATE subscribers SET plan_id=? WHERE id=?').run(plan.id,native.id);
  const levels=[{level:1,threshold_bytes:1000000},{level:2,threshold_bytes:2000000}];
  f.service.db.prepare('UPDATE plans SET service_settings_json=? WHERE id=?')
    .run(JSON.stringify({daily_fup:levels}),staged.plan_id);
  assert.deepEqual(f.report().settings.available_levels,[1,2]);
  f.save({consecutive_days:1,fup_level:2});
  f.usage(staged,'2030-03-08',2999999);f.usage(native,'2030-03-08',9999999);
  await f.tick();assert.equal(f.report().items.length,0);
  f.service.db.prepare('UPDATE daily_usage SET chargeable_bytes=3000000 WHERE subscriber_id=?').run(staged.id);
  await f.tick('2030-03-09T00:01:00Z');
  const rows=f.report().items;
  assert.equal(rows.length,1);assert.equal(rows[0].subscriber_id,staged.id);
  assert.equal(rows[0].fup_level,2);
  assert.equal(f.request(path+'/'+rows[0].id+'/days').items[0].quota_bytes,2000000);
});

test('LB rejects invalid rules, stale edits and reseller access to settings, statistics and reset',async t=>{
  const f=fixture(t),line=f.customer('protected-line'),password=randomUUID();
  const partner=f.service.createReseller(f.admin,{name:'Partner',email:'partner@example.test',password});
  const reseller=f.service.login(partner.email,password).actor;
  for(const invalid of [
    {enabled:'true'},{threshold_percent:0},{consecutive_days:0},{consecutive_days:1.5},{fup_level:-1},{fup_level:2},
    {peak_start:'24:01'},{peak_end:'03:60'},{download_kbps:0},{download_kbps:100.5}
  ])assert.throws(()=>f.save(invalid),{status:400});
  assert.equal(f.report().settings.revision,0);
  assert.throws(()=>f.request(path,undefined,reseller),{status:403});
  assert.throws(()=>f.save({},reseller),{status:403});
  f.save({consecutive_days:1});
  assert.throws(()=>f.save(),{status:409});
  f.usage(line,'2030-03-08');
  f.usage(line,'2030-03-09');
  await f.tick('2030-03-09T00:01:00Z');
  const [entry]=f.report().items;
  const url=path+'/'+entry.id;
  assert.throws(()=>f.request(url+'/days',undefined,reseller),{status:403});
  assert.throws(()=>f.request(url+'/reset',{},reseller),{status:403});
  assert.equal(f.report().items[0].status,'active');
});

test('manual collection previews counted consecutive days without enforcing',t=>{
  const f=fixture(t);
  const a=f.customer('matching'),b=f.customer('below'),c=f.customer('gap');
  for(const u of [a,b])f.usage(u,'2030-03-07');
  f.usage(a,'2030-03-08');f.usage(b,'2030-03-08',1499999,500000);f.usage(c,'2030-03-08');
  f.save({consecutive_days:2});
  f.at('2030-03-09T00:01:00Z');
  const matches=()=>f.request(path+'/matches');
  assert.deepEqual(matches().items.map(row=>row.username),['matching']);
  assert.equal(matches().items[0].minimum_percent,150);
  assert.equal(f.report().items.length,0);
});

test('manual add waits for completed days, rechecks selection and saves evidence once',t=>{
  const f=fixture(t),a=f.customer('selected'),b=f.customer('later');
  for(const u of [a,b])f.usage(u,'2030-03-07');
  f.save({consecutive_days:2});
  const url=path+'/matches';
  assert.equal(f.request(url).items.length,0);
  for(const u of [a,b])f.usage(u,'2030-03-08');
  assert.equal(f.request(url).items.length,0);
  f.at('2030-03-09T00:01:00Z');
  const {items,revision,day}=f.request(url);
  assert.equal(items.length,2);
  const payload={ids:[a.id,a.id,'gone'],revision,day};
  assert.throws(()=>f.request(url,{...payload,revision:0}));
  assert.deepEqual(f.request(url,payload),{added:1,skipped:1});
  assert.equal(f.request(url,payload).added,0);
  const [row]=f.report().items;
  assert.equal(row.username,'selected');
  assert.equal(f.request(path+'/'+row.id+'/days').items.length,2);
  assert.equal(f.request(url,{...payload,ids:items.map(r=>r.id)}).added,1);
  assert.equal(f.report().items.length,2);
});

test('collection keeps completed streaks before today qualifies and records only matching dates',t=>{
  const f=fixture(t),a=f.customer('yesterday'),b=f.customer('both'),gap=f.customer('missing');
  f.save({consecutive_days:2});
  for(const u of [a,b,gap])f.usage(u,'2030-03-06');
  for(const u of [a,b])f.usage(u,'2030-03-07');
  f.usage(b,'2030-03-08');f.usage(gap,'2030-03-08');
  const url=path+'/matches';
  const {items,revision,day}=f.request(url);
  assert.equal(items.length,2);
  assert.equal(items.find(r=>r.id===a.id).day,'2030-03-07');
  assert.equal(items.find(r=>r.id===b.id).day,'2030-03-07');
  assert.equal(f.request(url,{ids:[a.id],revision,day}).added,1);
  const [row]=f.report().items;
  assert.equal(row.last_day,'2030-03-07');
  assert.deepEqual(f.request(path+'/'+row.id+'/days').items.map(r=>r.day),['2030-03-07','2030-03-06']);
});

test('Beirut midnight on Dec 22 moves the window from 19–20 to 20–21',t=>{
  const f=fixture(t,'Asia/Beirut');
  f.at('2030-12-19T11:00:00Z');
  const old=f.customer('old'),fresh=f.customer('fresh'),early=f.customer('early');
  f.save({consecutive_days:2});
  for(const u of [old,fresh])f.usage(u,'2030-12-20');
  f.usage(old,'2030-12-19');
  for(const u of [fresh,early])f.usage(u,'2030-12-21');
  f.at('2030-12-21T21:59:59Z');
  const url=path+'/matches',before=f.request(url);
  assert.deepEqual(before.items.map(r=>r.username),['old']);
  f.at('2030-12-21T22:00:00Z');
  f.usage(early,'2030-12-22');
  const after=f.request(url);
  assert.deepEqual(after.items.map(r=>[r.username,r.first,r.day]),[['fresh','2030-12-20','2030-12-21']]);
  assert.throws(()=>f.request(url,{ids:[old.id],day:before.day,revision:before.revision}),{status:409});
});

test('active cases stay out of collection and reset excludes the entire local reset day',t=>{
  const f=fixture(t,'Asia/Beirut');
  const a=f.customer('reset-window'),url=path+'/matches';
  f.save({consecutive_days:2});
  for(const day of ['06','07','08','09','10','11'])f.usage(a,'2030-03-'+day);
  const {revision,day}=f.request(url);
  assert.equal(f.request(url,{revision,day,ids:[a.id]}).added,1);
  assert.equal(f.request(url).items.length,0);
  f.at('2030-03-09T10:00:00Z');
  assert.equal(f.request(url).items.length,0);
  f.request(path+'/'+f.report().items[0].id+'/reset',{});
  for(const date of ['09','10','11']){
    f.at('2030-03-'+date+'T13:00:00Z');
    assert.equal(f.request(url).items.length,0);
  }
  f.at('2030-03-12T00:01:00Z');
  assert.deepEqual(f.request(url).items.map(r=>[r.first,r.day]),[['2030-03-10','2030-03-11']]);
});

test('changing an enabled rule immediately applies the same complete history as preview',async t=>{
  const f=fixture(t),user=f.customer('historical'),gap=f.customer('missing-day');
  for(const day of ['2030-03-05','2030-03-06','2030-03-07']){
    f.usage(user,day);
    if(day!=='2030-03-06')f.usage(gap,day);
  }
  f.save({consecutive_days:4});
  assert.equal(f.report().items.length,0);
  f.save({revision:1,enabled:false,consecutive_days:3});
  const preview=f.request(path+'/matches').items;
  assert.deepEqual(preview.map(r=>r.id),[user.id]);
  f.save({revision:2,consecutive_days:4});
  f.save({revision:3,consecutive_days:3});
  assert.deepEqual(f.report().items.map(r=>[r.subscriber_id,r.first_day,r.last_day]),preview.map(r=>[r.id,r.first,r.day]));
  await f.tick();
  assert.equal(f.report().items.length,1);
  assert.equal(f.request(path+'/matches').items.length,0);
});

test('USD group costs follow current service price without changing manual limits',async t=>{
  const {priceRate}=await import('../public/lb-cost.js');
  const {createLbAbuse}=await import('../src/lb-abuse.mjs');
  const f=fixture(t),user=f.customer('priced');
  const plan={id:user.plan_id,currency:'USD',price_cents:1300};
  assert.equal(priceRate(plan,25000),5200);
  assert.equal(priceRate(plan,30000),4333);
  assert.equal(priceRate({...plan,currency:'EUR'},25000),null);
  assert.equal(priceRate({...plan,price_cents:0},25000),null);
  for(const group_costs of [{'QOS-INTERNATIONAL':0},{'QOS-INTERNATIONAL':-1},{'QOS-INTERNATIONAL':1.2},{unknown:42},[]])assert.throws(()=>f.save({group_costs}),{status:400});
  f.usage(user,'2030-03-07');
  f.service.db.prepare('UPDATE plans SET service_settings_json=? WHERE id=?').run(JSON.stringify({
    daily_fup:[{level:1,threshold_bytes:1000000}],base:{custom:[{name:'Cisco-AVPair',value:'QOS-INTERNATIONAL;total=9000k'},{name:'Cisco-AVPair',value:'QOS-CDN;total=12000k'}],editor_profile_settings:{groups:[{id:'extra',name:'Extra'}]}}
  }),plan.id);
  assert.deepEqual(f.report().settings.service_catalog[0].traffic_groups.map(g=>g.name),['CDN','International','Extra']);
  const group_limits={[plan.id]:{'QOS-INTERNATIONAL':1000,'QOS-CDN':3200}};
  const base={consecutive_days:1,download_kbps:null,group_limits};
  assert.throws(()=>f.save({...base,group_limits:{[plan.id]:{'QOS-INTERNATIONAL':12}}}),{status:400});
  assert.throws(()=>f.save({...base,group_limits:{[plan.id]:{'QOS-CDN':15000}}}),/CDN requested 15000.*12000.*3000/);
  assert.throws(()=>f.save({...base,group_costs:{'QOS-INTERNATIONAL':10000}}),/International requested 11000.*9000/);
  f.save({...base,group_costs:{'QOS-INTERNATIONAL':25000,'pending:extra':13000}});
  const engine=createLbAbuse({db:f.service.db,dailyResetTimezone:()=> 'UTC'});
  const resolve=engine.policyBatch(Date.parse('2030-03-08T23:00:00Z'));
  assert.deepEqual(resolve(user,plan),{category_limits:{'QOS-INTERNATIONAL':5200,'QOS-CDN':3200}});
  assert.equal(resolve(user,{...plan,price_cents:1500}).category_limits['QOS-INTERNATIONAL'],6000);
  f.save({...base,revision:1,group_costs:{}});
  assert.deepEqual(engine.policyBatch(Date.parse('2030-03-08T23:00:00Z'))(user,plan),{category_limits:group_limits[plan.id]});
  const services={[plan.id]:{fup_level:1,threshold_percent:150,consecutive_days:1,peak_start:'20:00',peak_end:'23:59'}};
  f.save({...base,revision:2,service_only:true,services});
  const enabled=engine.policyBatch(Date.parse('2030-03-08T23:00:00Z'));
  assert.deepEqual(enabled(user,plan),{category_limits:group_limits[plan.id]});
  assert.equal(enabled(user,{...plan,id:'unchecked'}),null);
  f.save({...base,revision:3,service_only:true,services:{}});
  assert.equal(f.report().settings.enabled,false);
  assert.equal(engine.policyBatch(Date.parse('2030-03-08T23:00:00Z')),null);
});

test('rebuild retains matches, adds newly qualified cases and releases nonmatches using saved settings',t=>{
 const f=fixture(t),a=f.customer('first'),b=f.customer('second'),c=f.customer('third');
 f.usage(a,'2030-03-07',2000000);f.usage(b,'2030-03-07');
 f.save({consecutive_days:1});f.save({revision:1,threshold_percent:180,consecutive_days:1});
 f.usage(c,'2030-03-07',2000000);
 const rebuild=revision=>f.request(path+'/rebuild',{revision});
 assert.throws(()=>rebuild(1),{status:409});
 assert.deepEqual(rebuild(2),{added:1,removed:1,active:2});
 assert.deepEqual(rebuild(2),{added:0,removed:0,active:2});
 assert.equal(f.report().items.find(r=>r.subscriber_id===b.id).status,'reset');
 assert.equal(f.report().items.find(r=>r.subscriber_id===a.id).threshold_percent,180);
});
