import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { buildRatePolicy } from '../src/rate-profile.mjs';
import { protectConnection } from '../src/sql-policy.mjs';

const settings = '/settings/preferences/daily-quota-fup';
const directory = '/users/directory', quota = '/users/quota-usage';

function imported(id, stages) {
  const name = 'Synthetic tier ' + id;
  const custom = [{name:'Cisco-AVPair',value:'QOS;Unlimited=0k;Real=500k;WhatsApp=500k;FBCache=500k;GGCache=500k;Akamai=500k;Media=500k;Cache=500k;Online=500k'}];
  const record = (kind,info,attrs=[],level=0) => ({
    target:{service:id,kind,id:id+level},info,custom:attrs,...(level?{level}:{})
  });
  return {id,name,records:[
    record('service',{'service-name':name,'service-upload':'0k','service-download':'6000k',
      'expiry-unit':0,'expiry-value':1,'default-price':12}),
    record('attributes',{},custom),record('time',{dynamic:0,tquota:'00:00'}),
    ...stages.map(([level,abovemb,down])=>record('daily',{basic:'0k/'+down+'k',abovemb},custom,level))
  ]};
}

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2032-04-13T15:00:00Z')});
  const password = randomUUID();
  const s = createService({dbPath:':memory:',timezone:'UTC',encryptionKey:randomBytes(32).toString('hex'),
    adminEmail:'quota-admin',adminPassword:password});
  t.after(()=>s.close());
  protectConnection(s.db);
  const admin = s.login('quota-admin',password).actor;
  const request = (path,{actor=admin,method='GET',query={},body={}}={}) =>
    s.referenceRequest({path,actor,method,query,body}).data;
  const save = (level,revision,actor=admin) => request(settings,{actor,method:'PATCH',body:{revision,values:{level}}});
  const [first,spaced] = s.importCatalogue(admin,{
    source_host:'192.0.2.39',price_field:'default-price',currency:'USD',quota_bytes_per_mb:1000000,quota_timezone:'UTC',
    services:[imported(10,[[1,1,3000],[2,2.5,2000],[1000,9,1000]]),imported(20,[[1,3,3000],[3,7,1000]])]
  }).plans;
  const manual = n => s.createPlan(admin,{name:'Manual '+n,price_cents:1200,cycle_days:30,daily_quota_bytes:n,
    down_kbps:5000,up_kbps:1000,fup_down_kbps:500,fup_up_kbps:200});
  const add = (username,plan,owner=null) => s.createSubscriber(admin,{
    username,name:username,plan_id:plan.id,password:randomUUID(),reseller_id:owner
  });
  return {s,admin,request,save,first,spaced,manual,add};
}

test('level selection projects exact thresholds onto both directory paths and live quota rows',t=>{
  const {request,save,add,first,spaced,manual}=fixture(t);
  const users=[add('multi',first),add('gap',spaced),add('limited',manual(700000)),add('unlimited',manual(0))];
  const read=()=>[
    ...['all','top_daily','no_pending_refill'].map(status=>request(directory,{query:{status,line_type:'all'}})),
    request(quota)
  ];
  function check(level,limits) {
    for(const {items} of read()) {
      assert.equal(items.length,users.length);
      for(const [i,user] of users.entries()){
        const row=items.find(item=>item.id===user.id);
        assert.equal(row.quota_bytes,[1000000,3000000,700000,0][i]);
        if(level===0) {
          assert.equal(Object.hasOwn(row,'display_fup_level'),false);
          assert.equal(Object.hasOwn(row,'display_quota_bytes'),false);
        } else {
          assert.equal(row.display_fup_level,level);
          assert.equal(row.display_quota_bytes,limits[i]);
        }
      }
    }
  }
  const initial=request(settings);
  assert.equal(initial.revision,0);
  assert.equal(initial.values.level,0);
  assert.deepEqual(initial.available_levels,[1,2,3,1000]);
  check(0);
  assert.equal(save(2,0).revision,1);
  check(2,[2500000,null,null,null]);
  assert.throws(()=>save(1,0),{status:409});
  for(const value of [-1,42,1001,1.5,'2',false,null])assert.throws(()=>save(value,1),{status:400});
  assert.equal(request(settings).values.level,2);
  save(1,1);
  check(1,[1000000,3000000,700000,null]);
  save(1000,2);
  check(1000,[9000000,null,null,null]);
  save(0,3);
  check(0);
});

test('a saved level follows an edited threshold and cannot fall through to a different stage after removal',t=>{
  const {s,admin,request,save,add,first}=fixture(t);
  add('edited',first);
  save(2,0);
  const edit=(plan,stages)=>s.updatePlan(admin,plan.id,{edit_revision:plan.edit_revision,service_settings:{daily_fup:stages}});
  const changed=edit(first,first.service_settings.daily_fup.map(stage=>
    stage.level===2?{...stage,threshold_mb:4.25}:stage));
  const limits=()=>[directory,quota].map(path=>request(path).items[0].display_quota_bytes);
  assert.deepEqual(limits(),[4250000,4250000]);
  edit(changed,changed.service_settings.daily_fup.filter(stage=>stage.level!==2));
  assert.deepEqual(request(settings).available_levels,[1,3,1000]);
  assert.deepEqual(limits(),[null,null]);
});

test('only admins control the preference and readers retain their assigned subscriber scope',t=>{
  const {s,admin,request,save,add,first}=fixture(t);
  const password=randomUUID();
  const reseller=s.createReseller(admin,{name:'Quota partner',email:'partner@example.test',password});
  const owner=s.login(reseller.email,password).actor;
  const post=(path,body)=>request(path,{method:'POST',body});
  const group=post('/permissions/groups',{name:'Quota readers',permissions:['view_users']});
  const profile=post('/readonly-users',{name:'Quota reader',username:'quota-reader',disabled:false,
    reseller_ids:[reseller.id],permission_group_ids:[group.id]});
  post('/readonly-users/'+profile.id+'/activate',{revision:profile.revision,reseller_id:reseller.id,password});
  const reader=s.login('quota-reader',password).actor;
  const owned=add('assigned',first,reseller.id);
  add('outside',first);
  save(2,0);
  for(const actor of [owner,reader,{...owner,role:'admin',reseller_id:null}]) {
    assert.throws(()=>request(settings,{actor}),{status:403});
    assert.throws(()=>save(0,1,actor),{status:403});
    for(const path of [directory,quota]){
      const {items}=request(path,{actor});
      assert.deepEqual(items.map(row=>[row.id,row.display_fup_level,row.display_quota_bytes]),[[owned.id,2,2500000]]);
    }
  }
  assert.equal(request(settings).revision,1);
});

test('display changes never alter counted or bypass bytes, active policies or the real FUP threshold',t=>{
  const {s,admin,request,save,add,first}=fixture(t);
  const user=add('metered',first);
  const [invoice]=s.listInvoices(admin,Date.now(),user.id);
  s.recordPayment(admin,invoice.id,{amount_cents:invoice.amount_cents,reference:randomUUID()});
  const nas=s.createNas(admin,{name:'Synthetic NAS',ip:'192.0.2.10',exporter_ip:'192.0.2.10',
    rate_profile:'dashboard-split',secret:randomUUID()});
  s.createBypass(admin,{name:'Local traffic',cidr:'198.51.100.0/24'});
  const attributes={'User-Name':user.username,'NAS-IP-Address':nas.ip};
  const rate=()=>s.authorize(attributes)['reply:Mikrotik-Rate-Limit'].value[0];
  const ip='100.64.0.5',stamp=new Date().toISOString();
  s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(user.username).toString('hex'),reply_code:'Access-Accept'});
  s.accounting({...attributes,'Acct-Session-Id':'quota-session','Acct-Status-Type':'Start',
    'Framed-IP-Address':ip,'Event-Timestamp':stamp});
  const ack=()=>{for(const action of s.pendingActions())s.completeAction(action.id,true,'ACK');};
  const actions=()=>s.db.prepare('SELECT policy FROM coa_actions').all().map(a=>a.policy);
  const flow=(src,bytes)=>({src,dst:ip,bytes,started_at:stamp,ended_at:stamp});
  const batch=(...records)=>s.ingestFlow({exporter_ip:nas.exporter_ip,batch_id:randomUUID(),records});
  ack();
  assert.equal(rate(),'0k/6000k');
  assert.equal(batch(flow('203.0.113.7',999999),flow('198.51.100.8',500)).accepted,2);
  const before=request(quota).items[0];
  assert.deepEqual([before.used_bytes,before.network_bypass_bytes],[999999,500]);
  save(2,0);
  assert.deepEqual(request(quota).items[0],{...before,display_fup_level:2,display_quota_bytes:2500000});
  assert.equal(rate(),'0k/6000k');
  assert.deepEqual(actions(),[]);
  assert.equal(batch(flow('203.0.113.7',1)).accepted,1);
  assert.equal(rate(),'0k/3000k');
  assert.deepEqual(actions(),[buildRatePolicy(first,1000000,'dashboard-split')]);
  ack();
  save(0,1);
  s.reconcile([user.id]);
  assert.equal(rate(),'0k/3000k');
  assert.deepEqual(actions(),[]);
  assert.deepEqual(request(quota).items[0],{...before,used_bytes:1000000});
});
