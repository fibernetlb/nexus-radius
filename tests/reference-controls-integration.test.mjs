import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

const complimentary={reason:'Synthetic integration complimentary correction',confirm_complimentary:true};
function fixture(t,{time='2030-06-15T12:00:00.000Z',dailyQuota=1000,monthlyQuota=1000000000,dailyZone='UTC'}={}) {
  let clock=Date.parse(time);t.mock.method(Date,'now',()=>clock);
  const s=createService({encryptionKey:'e8'.repeat(32),adminEmail:'integrated-controls-admin',adminPassword:'IntegratedControlsPassword!123',timezone:'UTC'});t.after(()=>s.close());
  const actor=s.login('integrated-controls-admin','IntegratedControlsPassword!123').actor;
  const reseller=s.createReseller(actor,{name:'Integrated fixture reseller',email:'integrated-reseller@example.test',password:'IntegratedResellerPassword!123'}),owner=s.login(reseller.email,'IntegratedResellerPassword!123').actor;
  if(dailyZone!=='UTC'){const settings=s.getBillingSettings(actor);s.updateBillingSettings(actor,{currency:settings.currency,quota_bytes_per_mb:settings.quota_bytes_per_mb,daily_reset_timezone:dailyZone,revision:settings.revision});}
  const plan=s.createPlan(actor,{name:'Integrated controlled plan',price_cents:1500,currency:'USD',cycle_days:120,daily_quota_bytes:dailyQuota,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const extras=s.getPlanExtras(actor,plan.id);extras.settings.monthly_fup={enabled:true,threshold_gb:monthlyQuota/1000000000,profile:{download_kbps:700,upload_kbps:300,international_kbps:null}};extras.settings.refills=[{id:'integration-refill',name:'Two hundred measured bytes',enabled:true,quota_mb:0.0002,price_cents:100}];s.updatePlanExtras(actor,plan.id,extras);
  const nas=s.createNas(actor,{name:'Synthetic integrated NAS',ip:'192.0.2.247',exporter_ip:'192.0.2.247',rate_profile:'filter-id',coa_port:3799,secret:'SyntheticRadiusNoNetwork!123'});
  const user=s.createSubscriber(owner,{name:'Integrated fixture user',username:'integrated-controls-user',password:'SyntheticPPPPassword!123',plan_id:plan.id}),invoice=s.listInvoices(owner)[0];s.recordPayment(owner,invoice.id,{amount_cents:invoice.amount_cents,reference:'INTEGRATED-INITIAL-PAYMENT'});
  const sessionStart=clock-20000,ip='100.64.247.2';
  s.accounting({'NAS-IP-Address':nas.ip,'User-Name':user.username,'Acct-Status-Type':'Start','Acct-Session-Id':'integrated-controls-session','Framed-IP-Address':ip,'Event-Timestamp':new Date(sessionStart).toISOString()});
  const all=(sql,...args)=>s.db.prepare(sql).all(...args).map(row=>({...row})),get=(sql,...args)=>({...s.db.prepare(sql).get(...args)});
  const request=(path,method='GET',body={},who=actor,query={})=>s.referenceRequest({actor:who,method,path,body,query});
  const action=(name,body={},who=actor)=>request(`/users/${user.id}/actions/${name}`,'POST',{request_id:randomUUID(),...body},who).data;
  const detail=()=>request(`/users/${user.id}`,'GET',{},actor).data;
  const authorize=(extra={})=>s.authorize({'NAS-IP-Address':nas.ip,'User-Name':user.username,...extra});
  const speed=()=>authorize()['reply:Filter-Id'].value[0];
  function at(value){clock=typeof value==='string'?Date.parse(value):value;s.accounting({'NAS-IP-Address':nas.ip,'User-Name':user.username,'Acct-Status-Type':'Interim-Update','Acct-Session-Id':'integrated-controls-session','Framed-IP-Address':ip,'Acct-Session-Time':Math.floor((clock-sessionStart)/1000),'Event-Timestamp':new Date(clock).toISOString()});}
  function flow(bytes){const result=s.ingestFlow({exporter_ip:nas.exporter_ip,batch_id:'integrated-flow-'+randomUUID(),records:[{src:'198.18.247.10',dst:ip,bytes,started_at:new Date(clock-1000).toISOString(),ended_at:new Date(clock).toISOString()}]});assert.equal(result.accepted,1);assert.equal(result.rejected,0);assert.equal(result.unmapped,0);}
  return{s,actor,owner,reseller,plan,user,nas,invoice,get,all,request,action,detail,authorize,speed,at,flow,clock:()=>clock};
}
const history=f=>({daily:f.all('SELECT * FROM daily_usage ORDER BY subscriber_id,day'),monthly:f.all('SELECT * FROM policy_monthly_usage ORDER BY subscriber_id,month'),invoices:f.all('SELECT * FROM invoices ORDER BY seq'),payments:f.all('SELECT * FROM payments ORDER BY id')});

test('integrated daily reset changes actual authorization speed once, honors paid refill credit and never deletes measured traffic',t=>{
  const f=fixture(t);assert.equal(f.speed(),'30000/10000');f.flow(1500);assert.equal(f.speed(),'4000/2000');
  const refill=f.s.createRefillInvoice(f.owner,{subscriber_id:f.user.id,refill_id:'integration-refill'});f.s.recordPayment(f.owner,refill.id,{amount_cents:refill.amount_cents,reference:'INTEGRATED-REFILL-PAYMENT'});assert.equal(f.speed(),'4000/2000');
  const before=history(f),body={request_id:randomUUID(),...complimentary},path=`/users/${f.user.id}/actions/reset-fup`,reset=f.request(path,'POST',body).data;
  assert.equal(reset.credit_bytes,1300);assert.equal(f.speed(),'30000/10000');assert.deepEqual(history(f),before);assert.equal(f.detail().controls.daily.paid_refill_credit_bytes,200);assert.equal(f.detail().controls.daily.manual_credit_bytes,1300);assert.equal(f.detail().controls.daily.effective_bytes,0);
  f.at(f.clock()+10000);f.flow(1000);assert.equal(f.speed(),'4000/2000');assert.equal(f.detail().controls.daily.effective_bytes,1000);
  assert.deepEqual(f.request(path,'POST',body).data,reset);assert.equal(f.speed(),'4000/2000','A retry after new traffic cannot grant another reset');assert.equal(f.get('SELECT COUNT(*) n FROM reference_manual_daily_credits').n,1);
  const daily=f.all('SELECT * FROM daily_usage');assert.equal(daily[0].chargeable_bytes,2500);assert.equal(daily[0].bypass_bytes,0);assert.equal(f.get('SELECT chargeable_bytes FROM policy_monthly_usage').chargeable_bytes,2500);
});

test('integrated monthly reset restores the actual monthly policy while new charged traffic crosses its threshold again',t=>{
  const f=fixture(t,{dailyQuota:100000,monthlyQuota:2000});f.flow(2500);assert.equal(f.speed(),'700/300');assert.equal(f.s.listSubscribers(f.owner)[0].monthly_fup,true);
  const before=history(f),body={request_id:randomUUID(),...complimentary},path=`/users/${f.user.id}/actions/reset-monthly-quota`,reset=f.request(path,'POST',body).data;
  assert.equal(reset.baseline_bytes,2500);assert.equal(f.speed(),'30000/10000');assert.equal(f.s.listSubscribers(f.owner)[0].monthly_fup,false);assert.deepEqual(history(f),before);
  f.at(f.clock()+10000);f.flow(1999);assert.equal(f.speed(),'30000/10000');f.at(f.clock()+10000);f.flow(1);assert.equal(f.speed(),'700/300');assert.equal(f.s.listSubscribers(f.owner)[0].monthly_fup,true);
  assert.deepEqual(f.request(path,'POST',body).data,reset);assert.equal(f.speed(),'700/300');assert.equal(f.get('SELECT COUNT(*) n FROM reference_manual_monthly_baselines').n,1);
  assert.equal(f.get('SELECT chargeable_bytes FROM policy_monthly_usage').chargeable_bytes,4500);assert.equal(f.get('SELECT chargeable_bytes FROM daily_usage').chargeable_bytes,4500);
});

test('actual RADIUS authorization requires normalized Calling-Station-Id once an account is bound and clears it after reset',t=>{
  const f=fixture(t),before=history(f);assert.equal(f.speed(),'30000/10000');
  const bound=f.action('bind-mac',{mac_address:'aabb.ccdd.eeff'},f.owner);assert.equal(bound.mac_binding_active,true);assert.equal(f.detail().user.mac_binding_active,true);
  assert.throws(()=>f.authorize(),{status:403});assert.throws(()=>f.authorize({'Calling-Station-Id':'00:11:22:33:44:55'}),{status:403});assert.throws(()=>f.authorize({'Calling-Station-Id':{value:['AA:BB:CC:DD:EE:FF','00:11:22:33:44:55']}}),{status:403});
  assert.equal(f.authorize({'Calling-Station-Id':{value:['aa-bb-cc-dd-ee-ff']}})['reply:Filter-Id'].value[0],'30000/10000');assert.equal(f.authorize({'Calling-Station-Id':'AABBCCDDEEFF'})['reply:Filter-Id'].value[0],'30000/10000');
  f.action('reset-mac',{},f.owner);assert.equal(f.speed(),'30000/10000');assert.equal(f.detail().user.mac_binding_active,false);assert.deepEqual(history(f),before);
});

test('integrated dispatch denies complimentary grants to ordinary and actually activated readonly reseller logins',t=>{
  const f=fixture(t),group=f.request('/permissions/groups','POST',{name:'Integrated control viewer',permissions:['view_users']}).data;
  const profile=f.request('/readonly-users','POST',{name:'Integrated readonly viewer',username:'integrated-readonly-controls',disabled:false,reseller_ids:[f.reseller.id],permission_group_ids:[group.id]}).data;
  f.request(`/readonly-users/${profile.id}/activate`,'POST',{revision:profile.revision,reseller_id:f.reseller.id,password:'IntegratedReadonlyPassword!123'});
  const readonly=f.s.login('integrated-readonly-controls','IntegratedReadonlyPassword!123').actor;assert.equal(readonly.read_only,true);
  const before=history(f),count=f.get('SELECT COUNT(*) n FROM reference_user_control_operations').n;
  for(const who of[f.owner,readonly])for(const name of['reset-fup','reset-monthly-quota','add-days'])assert.throws(()=>f.action(name,{...complimentary,...(name==='add-days'?{days:1}:{})},who),{status:403});
  assert.throws(()=>f.action('bind-mac',{mac_address:'AA:BB:CC:DD:EE:FF'},readonly),{status:403});assert.deepEqual(history(f),before);assert.equal(f.get('SELECT COUNT(*) n FROM reference_user_control_operations').n,count);
  const viewed=f.request(`/users/${f.user.id}`,'GET',{},readonly).data;assert.equal(viewed.user.id,f.user.id);assert.deepEqual(viewed.controls.actions,[]);
});

test('integrated reset windows use global daily timezone and the distinct billing calendar, and new-day traffic gets no old credit',t=>{
  const f=fixture(t,{time:'2030-03-01T04:59:30.000Z',dailyZone:'America/New_York',monthlyQuota:2000});
  let state=f.detail().controls;assert.equal(state.day,'2030-02-28');assert.equal(state.month,'2030-03');f.flow(2500);assert.equal(f.speed(),'700/300');
  const monthly=f.action('reset-monthly-quota',complimentary);assert.equal(monthly.month,'2030-03');assert.equal(f.speed(),'4000/2000','Resetting monthly quota preserves the independently reached daily FUP');
  f.action('reset-fup',complimentary);assert.equal(f.speed(),'30000/10000');
  f.at('2030-03-01T05:00:30.000Z');state=f.detail().controls;assert.equal(state.day,'2030-03-01');assert.equal(state.month,'2030-03');assert.equal(state.daily.manual_credit_bytes,0);assert.equal(state.monthly.manual_baseline_bytes,2500);
  f.flow(1000);assert.equal(f.speed(),'4000/2000');f.at(f.clock()+10000);f.flow(1000);assert.equal(f.speed(),'700/300');
  assert.deepEqual(f.all('SELECT day,chargeable_bytes FROM daily_usage ORDER BY day'),[{day:'2030-02-28',chargeable_bytes:2500},{day:'2030-03-01',chargeable_bytes:2000}]);assert.equal(f.get('SELECT chargeable_bytes FROM policy_monthly_usage WHERE month=?','2030-03').chargeable_bytes,4500);
});

test('a prior monthly baseline expires from effective policy at the next billing month without changing the old ledger',t=>{
  const f=fixture(t,{time:'2030-06-30T23:59:30.000Z',dailyQuota:100000,monthlyQuota:2000});f.flow(2500);assert.equal(f.speed(),'700/300');f.action('reset-monthly-quota',complimentary);assert.equal(f.speed(),'30000/10000');
  f.at('2030-07-01T00:01:00.000Z');const state=f.detail().controls;assert.equal(state.month,'2030-07');assert.equal(state.monthly.manual_baseline_bytes,0);assert.equal(f.speed(),'30000/10000');f.flow(2000);assert.equal(f.speed(),'700/300');
  assert.deepEqual(f.all('SELECT month,chargeable_bytes FROM policy_monthly_usage ORDER BY month'),[{month:'2030-06',chargeable_bytes:2500},{month:'2030-07',chargeable_bytes:2000}]);assert.equal(f.get('SELECT measured_bytes FROM reference_manual_monthly_baselines WHERE month=?','2030-06').measured_bytes,2500);
});
