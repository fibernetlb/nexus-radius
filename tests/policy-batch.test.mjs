import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createServicePolicies, SERVICE_POLICY_SCHEMA, decodeServicePolicy} from '../src/service-policies.mjs';
import {normalizeCatalogue} from '../src/imported-service.mjs';
import {directionSchema} from '../src/flow-directions.mjs';
import {buildRatePolicy} from '../src/rate-profile.mjs';

const admin={role:'admin'};
const clock=Date.parse('2030-05-01T01:10:00Z');

function plans(){
  const attributes=[{name:'Cisco-AVPair',value:'QOS;Unlimited=0k;Real=2000k;WhatsApp=10000k;FBCache=10000k;GGCache=10000k;Akamai=10000k;Media=10000k;Cache=10000k;Online=10000k'}];
  const record=(kind,info,custom=[])=>({target:{service:7,id:kind==='daily'?8:7,kind},info,custom,...(kind==='daily'?{level:1}:{})});
  const {plans:[grouped]}=normalizeCatalogue({
    source_host:'192.0.2.1',price_field:'default-price',currency:'USD',billing_mode:'full-calendar-month',
    quota_bytes_per_mb:1000000,quota_timezone:'America/New_York',
    services:[{id:7,name:'Grouped',records:[
      record('service',{'service-name':'Grouped','service-upload':'0k','service-download':'2000k','expiry-unit':0,'expiry-value':1,'default-price':10}),
      record('attributes',{},attributes),record('time',{dynamic:0,tquota:'00:00'}),
      record('daily',{basic:'0k/1000k',abovemb:1},attributes)
    ]}]
  });
  return {
    grouped:{id:'grouped',...grouped},
    native:{id:'native',daily_quota_bytes:1000000,down_kbps:4000,up_kbps:1000,fup_down_kbps:800,fup_up_kbps:200}
  };
}

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE subscribers(id TEXT PRIMARY KEY,plan_id TEXT);
    CREATE TABLE sessions(subscriber_id TEXT,ended_at TEXT,last_event TEXT,last_seen TEXT,force_disconnect INTEGER DEFAULT 0);
    CREATE TABLE plans(id TEXT PRIMARY KEY);
    CREATE TABLE resellers(id TEXT PRIMARY KEY);
    CREATE TABLE invoices(id TEXT PRIMARY KEY);
    CREATE TABLE daily_usage(subscriber_id TEXT,day TEXT,chargeable_bytes INTEGER);
    INSERT INTO subscribers VALUES('a','grouped'),('b','grouped'),('c','native');
    INSERT INTO plans VALUES('native'),('grouped');
    INSERT INTO resellers VALUES('one'),('two');`);
  db.exec(SERVICE_POLICY_SCHEMA);
  db.exec(directionSchema('policy_monthly_usage'));
  db.exec('ALTER TABLE service_counter_usage ADD COLUMN peak_quota_bytes INTEGER');
  const catalogue=plans(),counts={};
  const context={
    db,check(){},plan(id){counts.plans++;return catalogue[id];},
    reset:'UTC',dailyResetTimezone(){counts.zones++;return context.reset;},
    all(sql,...params){
      if(sql.includes('FROM bandwidth_rules'))counts.rules++;
      return db.prepare(sql).all(...params);
    }
  };
  const prepare=db.prepare.bind(db);
  db.prepare=sql=>{
    const statement=prepare(sql);
    if(!sql.includes('FROM plan_policies'))return statement;
    return {get(...params){counts.extras++;return statement.get(...params);}};
  };
  const policies=createServicePolicies(context);
  function batch(test,time=clock){
    db.exec('BEGIN IMMEDIATE');
    try{test(policies.reconciliationBatch(time));}
    finally{db.exec('ROLLBACK');}
  }
  const update=settings=>{
    const before=policies.getPlanExtras(admin,'grouped');
    policies.updatePlanExtras(admin,'grouped',{revision:before.revision,settings:{...before.settings,...settings}});
  };
  const resetCounts=()=>Object.assign(counts,{zones:0,rules:0,plans:0,extras:0});
  resetCounts();
  return {db,...catalogue,policies,batch,counts,resetCounts,context,update};
}

function request(plan,id,used_bytes,reseller_id='one',rate_profile='dashboard-split'){
  return {sub:{id,plan_id:plan.id,reseller_id},plan,used_bytes,rate_profile};
}

test('reconciliation shares plan and rule reads while separating NAS, FUP level, reseller and rule order',t=>{
  const {policies,native,grouped,batch,counts,resetCounts}=fixture(t);
  policies.createBandwidthRule(admin,{name:'First',mode:'fixed',download_kbps:3000,excluded_reseller_ids:['two'],
    overrides:[{plan_id:grouped.id,level:1,download_kbps:4000}]});
  policies.createBandwidthRule(admin,{name:'Then half',mode:'percent',percent:50,start_time:'01:00',end_time:'01:11'});
  const before=JSON.stringify(grouped);
  const inputs=[
    request(grouped,'a',999999),request(grouped,'a',1000000),request(grouped,'b',1000000,'two'),
    request(native,'c',0,'two','filter-id'),request(native,'c',1000000,'two','filter-id'),
    request(native,'c',1000000,'two'),request(native,'c',1000000,null,'filter-id')
  ];
  const expected=inputs.map(input=>policies.effectivePolicy({...input,now:clock,policy:buildRatePolicy(input.plan,input.used_bytes,input.rate_profile)}));
  assert.deepEqual(expected.slice(0,3).map(s=>decodeServicePolicy(s).radius_attributes[0].value),['0k/1500k','0k/2000k','0k/500k']);
  assert.deepEqual(expected.slice(3),['rate:2000/1000','rate:400/200','split:400/200/400','rate:1500/200']);
  resetCounts();
  batch(view=>{
    for(let i=0;i<64;i++){
      const k=i%inputs.length;
      assert.equal(view.day(inputs[k].plan),'2030-05-01');
      assert.equal(view.effectivePolicy(inputs[k]),expected[k]);
    }
    assert.throws(()=>view.effectivePolicy({...inputs[0],rate_profile:'filter-id'}),/requires a dashboard-split NAS/);
    assert.deepEqual(counts,{plans:0,rules:1,extras:2,zones:1});
  });
  batch(view=>assert.equal(decodeServicePolicy(view.effectivePolicy(inputs[1])).radius_attributes[0].value,'0k/4000k'),clock+60000);
  assert.equal(JSON.stringify(grouped),before);
});

test('checks credits, time limits, counters and monthly resets independently of cached shaping',t=>{
  const {db,context,grouped,batch,policies,update}=fixture(t);
  const counter=policies.createCounter(admin,{name:'Traffic',subnets:['192.0.2.0/24'],action:'statistics'});
  update({
    monthly_fup:{enabled:true,threshold_gb:0.001,profile:{...grouped.service_settings.base,download_kbps:700}},
    daily_counters:[{counter_id:counter.id,threshold_mb:0.001,address_list:'Reached',override_address_list:true}],
    time_quota:{mode:'static',daily_minutes:1}
  });
  db.exec(`INSERT INTO invoices VALUES('extra');
    INSERT INTO policy_refill_credits VALUES('extra','b','grouped','2030-05-01',1000000,'2030-05-01');
    INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES('a','2030-04',1000000);`);
  db.prepare('INSERT INTO service_counter_usage(counter_id,subscriber_id,day,download_bytes,upload_bytes) VALUES(?,?,?,?,?)')
    .run(counter.id,'a','2030-05-01',500,500);
  const a=request(grouped,'a',1000000),b=request(grouped,'b',2000000);
  const rate=value=>decodeServicePolicy(value).radius_attributes[0].value;
  batch(view=>{
    const monthly=view.effectivePolicy(a);
    assert.equal(rate(monthly),'0k/700k');
    assert.ok(decodeServicePolicy(monthly).reply_attributes.some(row=>row.value==='Reached'));
    const daily=view.effectivePolicy(b);
    assert.equal(rate(daily),'0k/1000k');
    assert.ok(!daily.startsWith('managed:'));
    context.monthlyChargeable=()=>0;
    assert.equal(rate(view.effectivePolicy(a)),'0k/1000k');
    assert.ok(view.effectivePolicy(a).startsWith('managed:'));
    context.manualDailyCredit=id=>id==='b'?1:0;
    assert.equal(rate(view.effectivePolicy(b)),'0k/2000k');
    db.exec("INSERT INTO policy_daily_time VALUES('b','2030-05-01',60)");
    assert.equal(view.effectivePolicy(b),'disconnect');
    assert.equal(rate(view.effectivePolicy(a)),'0k/1000k');
  });
  delete context.monthlyChargeable;
  batch(view=>assert.equal(rate(view.effectivePolicy(a)),'0k/1000k'),Date.parse('2030-05-01T04:00:00Z'));
});

test('a new transaction picks up edits to rules, extras and reset timezone',t=>{
  const {context,grouped,policies,batch,db,update}=fixture(t);
  const input=request(grouped,'a',0);
  const rule=policies.createBandwidthRule(admin,{name:'First',percent:50});
  batch(view=>assert.equal(decodeServicePolicy(view.effectivePolicy(input)).radius_attributes[0].value,'0k/1000k'));
  policies.updateBandwidthRule(admin,rule.id,{revision:rule.revision,percent:75});
  batch(view=>assert.equal(decodeServicePolicy(view.effectivePolicy(input)).radius_attributes[0].value,'0k/1500k'));
  update({time_quota:{mode:'static',daily_minutes:1}});
  context.reset='America/New_York';
  db.exec("INSERT INTO policy_daily_time VALUES('a','2030-04-30',59); INSERT INTO sessions VALUES('a',NULL,'2030-05-01T01:09:59Z','2030-05-01T01:09:59Z',0)");
  batch(view=>{
    assert.equal(view.day(grouped),'2030-04-30');
    assert.equal(view.effectivePolicy(input),'disconnect');
  });
});

test('global reset accounting skips plan parsing and exact replay writes while retaining midnight splits',t=>{
  const {policies,db,context,counts}=fixture(t);
  context.reset='America/New_York';
  const input={subscriber_id:'a',session_id:'s',event_at:'2030-05-01T04:00:30Z',session_time:60};
  const writes=()=>db.prepare('SELECT total_changes() AS n').get().n;
  policies.onAccounting(input);
  const committed=writes();
  policies.onAccounting(input);
  policies.onAccounting({...input,session_time:59});
  assert.equal(writes(),committed);
  policies.onAccounting({...input,event_at:'2030-05-01T04:00:31Z',session_time:61});
  assert.equal(counts.plans,0);
  assert.deepEqual(db.prepare('SELECT day,used_seconds FROM policy_daily_time ORDER BY day').all().map(r=>[r.day,r.used_seconds]),
    [['2030-04-30',30],['2030-05-01',31]]);
  assert.throws(()=>policies.onAccounting({...input,subscriber_id:'missing'}),{status:404});
});
