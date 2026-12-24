import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function fixture(t,liveTrafficClient=null){
  const pass=randomUUID();
  const s=createService({dbPath:':memory:',encryptionKey:randomBytes(32).toString('hex'),
    adminEmail:'edit-user-admin',adminPassword:pass,timezone:'UTC',liveTrafficClient});
  t.after(()=>s.close());
  const admin=s.login('edit-user-admin',pass).actor;
  const plan=s.createPlan(admin,{name:'Profile test',price_cents:500,currency:'USD',cycle_days:30,
    daily_quota_bytes:2_000_000,down_kbps:40000,up_kbps:4000,fup_down_kbps:4000,fup_up_kbps:1500});
  const add=(username,actor=admin,password=randomUUID())=>s.createSubscriber(actor,{username,name:username,plan_id:plan.id,password});
  const call=(path,method='GET',body={},actor=admin)=>s.referenceRequest({path,method,actor,body,query:{}}).data;
  const read=sub=>call('/users/'+sub.id);
  const edit=(sub,body,actor)=>call('/users/'+sub.id,'PATCH',body,actor);
  const act=(sub,name,data={})=>call('/users/'+sub.id+'/actions/'+name,'POST',{request_id:randomUUID(),...data});
  const rows=(sql,...args)=>s.db.prepare(sql).all(...args);
  const history=()=>['invoices','payments','reference_wallet_entries','sessions','coa_actions','daily_usage']
    .map(table=>rows('SELECT * FROM '+table+' ORDER BY rowid'));
  const edge=()=>s.createNas(admin,{name:'Fixture',ip:'192.0.2.34',exporter_ip:'192.0.2.34',secret:randomUUID()});
  const pay=kind=>{
    const bill=s.listInvoices(admin).find(i=>i.status==='pending'&&i.kind===kind);
    s.recordPayment(admin,bill.id,{amount_cents:bill.amount_cents,reference:randomUUID()});
  };
  return {s,admin,plan,add,call,read,edit,act,rows,history,edge,pay};
}

test('profile-only online edits preserve live sessions, ledger, access settings and login',t=>{
  const f=fixture(t),sub=f.add('profile-a'),nas=f.edge();
  f.pay('service');
  f.s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(sub.username).toString('hex'),reply_code:'Access-Accept'});
  f.s.accounting({'NAS-IP-Address':nas.ip,'User-Name':sub.username,'Acct-Status-Type':'Start',
    'Acct-Session-Id':'online','Framed-IP-Address':'100.64.0.11'});
  const {user,revision}=f.read(sub),before=f.history();
  assert.equal(user.framed_ip,'100.64.0.11');
  assert.equal(user.configured_framed_ip,null);
  const old=f.rows('SELECT secret,status,valid_until FROM subscribers');
  const changes={name:'Profile A',mobile:'555',email:'example@example.test',nationality:'LB',address:'Street',
    region:'North',building:'Block 9',cable_tag:'AB-9',line_type:'fiber',line_id:'F-1',landline:'123',
    tenant_name:'Tenant A',tenant_phone:'456',switch_name:'Switch A',collector_name:'Collector A',device:'ONT',
    mac_address:'00:11:22:33:44:55',latitude:33.8,longitude:35.1,note:'Two\nlines',invoice_due_days:10,
    own_price:true,own_price_cents:250};
  f.s.reconcile=()=>assert.fail('Contact changes must not run session reconciliation');
  const saved=f.edit(sub,{...changes,revision,original_username:user.username,password:'',status:user.status,
    plan_id:user.plan_id,framed_ip:null,framed_pool:null});
  assert.equal(saved.revision,revision+1);
  for(const [key,value] of Object.entries(changes))assert.equal(saved.user[key],value,key);
  assert.equal(saved.user.profile_mac_address,changes.mac_address);
  assert.deepEqual(f.history(),before);
  assert.deepEqual(f.rows('SELECT secret,status,valid_until FROM subscribers'),old);
  assert.ok(!JSON.stringify(saved).includes(old[0].secret));
  assert.throws(()=>f.edit(sub,{revision,mobile:'stale'}),{status:409});
  assert.throws(()=>f.edit(sub,{revision:saved.revision,username:'taken-online',original_username:user.username}),{status:409});
  assert.deepEqual(f.history(),before);
});

test('single and standalone rename preserve source proof across consecutive edits and invalidate stale forms',t=>{
  const f=fixture(t),sub=f.add('original',f.admin,''),nas=f.edge();
  f.s.db.exec('CREATE TABLE source_identity(kind TEXT,source_id TEXT,native_id TEXT,source TEXT,details_json TEXT)');
  f.s.db.prepare('INSERT INTO source_identity VALUES(?,?,?,?,?)').run('subscriber','1',sub.id,'fixture',JSON.stringify({username:sub.username}));
  const source=f.rows('SELECT * FROM source_identity'),before=f.history();
  assert.equal(f.read(sub).tabs.info.password_configured,false);
  const change={revision:0,username:'first-edit',original_username:sub.username,name:'New name'};
  assert.throws(()=>f.edit(sub,{...change,email:'invalid'}),{status:400});
  assert.equal(f.read(sub).revision,0);
  assert.equal(f.read(sub).user.username,sub.username);
  assert.equal(f.rows('SELECT * FROM reference_user_events WHERE subscriber_id=?',sub.id).length,0);
  const saved=f.edit(sub,change);
  assert.equal(saved.user.username,change.username);
  assert.equal(saved.user.provisioning_required,true);
  assert.equal(saved.revision,1);
  const action={request_id:randomUUID(),username:'second-edit'};
  assert.deepEqual(f.act(sub,'rename',action),f.act(sub,'rename',action));
  assert.equal(f.read(sub).revision,2);
  assert.throws(()=>f.edit(sub,{revision:1,note:'stale'}),{status:409});
  assert.throws(()=>f.edit(sub,{revision:2,original_username:change.username,note:'stale'}),{status:409});
  assert.deepEqual(f.rows('SELECT * FROM source_identity'),source);
  assert.deepEqual(f.history(),before);
  const accepted=f.s.accounting({'NAS-IP-Address':nas.ip,'User-Name':action.username,'Acct-Status-Type':'Interim-Update',
    'Acct-Session-Id':'existing','Acct-Session-Time':61,'Framed-IP-Address':'100.64.0.22'});
  assert.equal(accepted.ignored,false);
  assert.equal(f.rows('SELECT * FROM accounting_recovery WHERE session_id=?',accepted.session_id).length,1);
});

test('both rename routes refuse an observed live source or target login, conflicting identities and stale profile revisions',t=>{
  const sample={host:'192.0.2.10',configured:true,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',items:[]};
  const f=fixture(t,{snapshot:()=>sample,demand(){},invalidate(){},close(){}}),sub=f.add('source'),existing=f.add('other');
  const rename=username=>f.edit(sub,{username,original_username:sub.username,revision:0,note:'Must not persist'});
  assert.throws(()=>rename(existing.username),{status:409});
  assert.throws(()=>rename('bad name'),{status:400});
  assert.throws(()=>f.edit(sub,{username:'new',revision:0}),{status:400});
  for(const username of [sub.username,'new']){
    sample.items=[{sid:'test',username,observed_at:new Date().toISOString()}];
    assert.throws(()=>rename('new'),{status:409});
    assert.throws(()=>f.act(sub,'rename',{username:'new'}),{status:409});
  }
  sample.items=[];
  f.s.db.exec('CREATE TABLE source_identity(kind TEXT,native_id TEXT,details_json TEXT)');
  f.s.db.prepare('INSERT INTO source_identity VALUES(?,?,?)').run('subscriber',sub.id,JSON.stringify({username:'another-login'}));
  assert.throws(()=>rename('new'),{status:409});
  assert.equal(f.read(sub).revision,0);
  assert.equal(f.read(sub).user.note,'');
});

test('read-only and reseller scope and bound device controls apply to the full subscriber form',t=>{
  const f=fixture(t),pass=randomUUID(),readerPass=randomUUID();
  const seller=f.s.createReseller(f.admin,{name:'Edit owner',email:'owner@example.test',password:pass});
  const owner=f.s.login(seller.email,pass).actor,sub=f.add('owned',owner),other=f.add('another');
  const group=f.call('/permissions/groups','POST',{name:'Subscriber viewers',permissions:['view_users']});
  const profile=f.call('/readonly-users','POST',{name:'Reader',username:'read-user',reseller_ids:[seller.id],permission_group_ids:[group.id],disabled:false});
  f.call('/readonly-users/'+profile.id+'/activate','POST',{revision:profile.revision,reseller_id:seller.id,password:readerPass});
  const reader=f.s.login('read-user',readerPass).actor;
  assert.throws(()=>f.edit(sub,{revision:0,mobile:'111'},{...reader,read_only:false}),{status:403});
  assert.throws(()=>f.edit(sub,directCorrection(f,sub,{valid_until:'2031-05-05T09:00:00.000Z'}),reader),{status:403});
  assert.throws(()=>f.edit(other,{revision:0,name:'Not owned'},owner),{status:404});
  assert.throws(()=>f.edit(sub,{revision:0,username:'rename',original_username:sub.username},owner),{status:403});
  const original='AA:BB:CC:DD:EE:FF',bound='00:11:22:33:44:55';
  f.edit(sub,{revision:0,mac_address:original},owner);
  f.act(sub,'bind-mac',{mac_address:bound});
  const detail=f.read(sub);
  assert.equal(detail.user.profile_mac_address,original);
  assert.equal(detail.user.mac_address,bound);
  assert.throws(()=>f.edit(sub,{revision:1,mac_address:'',mobile:'111'},owner),{status:409});
  assert.equal(f.read(sub).user.mobile,'');
  f.edit(sub,{revision:1,mobile:'222'},owner);
  assert.equal(f.read(sub).user.mac_address,bound);
  f.act(sub,'reset-mac');
  const cleared=f.read(sub).user;
  assert.equal(cleared.mac_address,'');
  assert.equal(cleared.profile_mac_address,'');
  assert.equal(cleared.mac_binding_active,false);
  assert.equal(cleared.mobile,'222');
  assert.equal(cleared.revision,3);
  assert.throws(()=>f.edit(sub,{revision:2,mac_address:original},owner),{status:409});
  f.edit(sub,{revision:3,mac_address:original},owner);
  f.act(sub,'reset-mac');
  assert.equal(f.read(sub).user.mac_address,'');
  assert.equal(f.read(sub).user.revision,5);
  f.act(sub,'reset-mac');
  assert.equal(f.read(sub).user.revision,5);
});

test('the configured IP stays separate from the current lease and omitted imported fields are preserved',t=>{
  const f=fixture(t),sub=f.add('with-lease');
  f.pay('service');
  const price=f.s.createStaticPrice(f.admin,{months:1,price_cents:100,currency:'USD'});
  const ip=f.s.createStaticIp(f.admin,{ip:'198.51.100.45'});
  f.s.assignStaticIp(f.admin,ip.id,{subscriber_id:sub.id,price_id:price.id,auto_renew:false});
  f.pay('static_ip');
  const at=new Date().toISOString();
  f.s.db.prepare('INSERT INTO reference_subscriber_profiles(subscriber_id,settings_json,revision,created_at,updated_at) VALUES(?,?,?,?,?)')
    .run(sub.id,JSON.stringify({mac_address:'legacy label',line_type:'none',line_id:'legacy line'}),0,at,at);
  const result=f.edit(sub,{revision:0,name:'Updated profile'});
  assert.equal(result.user.configured_framed_ip,null);
  assert.equal(result.user.leased_framed_ip,ip.ip);
  assert.equal(result.user.framed_ip,ip.ip);
  assert.equal(result.user.mac_address,'legacy label');
  assert.equal(result.user.line_id,'legacy line');
  assert.throws(()=>f.edit(sub,{revision:1,line_id:'bad'}),{status:400});
  assert.throws(()=>f.edit(sub,{revision:1,mac_address:'bad'}),{status:400});
});

function directCorrection(f,sub,changes,extra={}){
  const {user,revision}=f.read(sub);
  const admin_correction={expected_reseller_id:user.reseller_id,expected_plan_id:user.plan_id,
    expected_valid_until:user.valid_until,...changes};
  return {revision,...extra,admin_correction};
}

test('direct expiry save is atomic with contact edits, records the change and preserves paid history',t=>{
  const f=fixture(t),sub=f.add('direct-expiry');
  f.pay('service');
  const {user,revision}=f.read(sub),history=f.history();
  const valid_until='2032-05-05T09:00:12.975Z';
  const request=directCorrection(f,sub,{valid_until},{mobile:'765'});
  const corrections=()=>f.rows("SELECT detail FROM audit WHERE action='Subscriber service corrected'");
  for(const key of ['expected_reseller_id','expected_plan_id','expected_valid_until']){
    const incomplete=structuredClone(request);
    delete incomplete.admin_correction[key];
    assert.throws(()=>f.edit(sub,incomplete),{status:409});
  }
  assert.throws(()=>f.edit(sub,{...request,email:'bad'}),{status:400});
  assert.deepEqual(f.read(sub).user,user);
  assert.deepEqual(corrections(),[]);
  const saved=f.edit(sub,request);
  assert.equal(saved.revision,revision+1);
  assert.equal(saved.user.mobile,'765');
  assert.equal(saved.user.valid_until,valid_until);
  assert.equal(corrections().length,1);
  const detail=JSON.parse(corrections()[0].detail);
  assert.equal(detail.subscriber_id,sub.id);
  assert.equal(detail.save_mode,'direct');
  assert.equal(Object.hasOwn(detail,'reason'),false);
  assert.equal(detail.previous_valid_until,user.valid_until);
  assert.equal(detail.valid_until,valid_until);
  assert.throws(()=>f.edit(sub,request),{status:409});
  assert.throws(()=>f.edit(sub,{...request,revision:saved.revision}),{status:409});
  assert.equal(f.edit(sub,directCorrection(f,sub,{valid_until:null})).user.valid_until,null);
  assert.deepEqual(f.history(),history);
});

test('direct corrections stay admin-only and malformed legacy reviews cannot trigger direct saves',t=>{
  const f=fixture(t),password=randomUUID();
  const seller=f.s.createReseller(f.admin,{name:'Branch',email:'direct@example.test',password});
  const owner=f.s.login(seller.email,password).actor,sub=f.add('restricted-save',owner);
  const request=directCorrection(f,sub,{valid_until:'2031-05-05T09:00:00.000Z'});
  const before=f.read(sub).user,history=f.history();
  assert.throws(()=>f.edit(sub,request,owner),{status:403});
  assert.throws(()=>f.call('/users/bulk','POST',{mode:'update',dry_run:true,rows:[{id:sub.id,...request}]}),{status:400});
  const reason='Legacy review';
  for(const fields of [{review_token:'stale'},{review_token:null},{preview:null},{reason},
    {preview:true,reason,review_token:''},{preview:false,reason},{preview:false,reason,review_token:'stale'}]){
    assert.throws(()=>f.edit(sub,{...request,admin_correction:{...request.admin_correction,...fields}}),
      error=>[400,409].includes(error.status));
  }
  assert.deepEqual(f.read(sub).user,before);
  assert.deepEqual(f.history(),history);
});

function alternatePlan(f){
  return f.s.createPlan(f.admin,{name:'Alternate plan',price_cents:900,currency:'USD',cycle_days:60,
    daily_quota_bytes:2_000_000,down_kbps:40000,up_kbps:4000,fup_down_kbps:4000,fup_up_kbps:1500});
}

function combinedPlan(f,sub,plan,changes,extra={}){
  const request=directCorrection(f,sub,changes,{...extra,plan_id:plan.id});
  const {expected_reseller_id,expected_plan_id,expected_valid_until}=request.admin_correction;
  return {...request,profile_plan:{expected_reseller_id,expected_plan_id,expected_valid_until}};
}

test('one save applies an unpaid plan, reseller and expiry using the destination plan limits and price',t=>{
  const f=fixture(t),sub=f.add('combined-save'),plan=alternatePlan(f);
  const seller=f.s.createReseller(f.admin,{name:'Branch',email:'combined@example.test',password:randomUUID()});
  const rule=f.s.createResellerService(f.admin,{reseller_id:seller.id,plan_id:plan.id,price_cents:650,limit_mode:'fixed',limit_value:0});
  const valid_until='2032-05-05T09:00:12.975Z';
  const request=combinedPlan(f,sub,plan,{valid_until,reseller_id:seller.id},{mobile:'123'});
  const before=f.read(sub).user,history=f.history();
  assert.throws(()=>f.edit(sub,request),/limit/);
  f.s.updateResellerService(f.admin,rule.id,{limit_value:1});
  assert.throws(()=>f.edit(sub,{...request,email:'bad'}),{status:400});
  assert.deepEqual(f.read(sub).user,before);
  assert.deepEqual(f.history(),history);
  const saved=f.edit(sub,request);
  assert.equal(saved.user.reseller_id,seller.id);
  assert.equal(saved.user.plan_id,plan.id);
  assert.equal(saved.user.valid_until,valid_until);
  assert.equal(saved.user.mobile,'123');
  const [invoices,...unchanged]=f.history();
  assert.deepEqual(unchanged,history.slice(1));
  assert.equal(invoices.length,1);
  assert.equal(invoices[0].id,history[0][0].id);
  assert.equal(invoices[0].status,'pending');
  assert.equal(invoices[0].plan_id,plan.id);
  assert.equal(invoices[0].plan_name,plan.name);
  assert.equal(invoices[0].cycle_days,plan.cycle_days);
  assert.equal(invoices[0].amount_cents,650);
  const audit=JSON.parse(f.rows("SELECT detail FROM audit WHERE action='Subscriber service corrected'")[0].detail);
  assert.equal(audit.previous_plan_id,f.plan.id);
  assert.equal(audit.plan_id,plan.id);
  assert.equal(audit.invoice.previous_cents,500);
  assert.equal(audit.invoice.amount_cents,650);
  assert.equal(f.rows("SELECT * FROM audit WHERE action='Pending invoice repriced'").length,1);
});

test('a paid plan and expiry edit cancels the old schedule once, leaves the wallet alone and prices the next renewal',t=>{
  const f=fixture(t),password=randomUUID(),plan=alternatePlan(f);
  const seller=f.s.createReseller(f.admin,{name:'Owner',email:'owner@example.test',password});
  const owner=f.s.login(seller.email,password).actor,sub=f.add('combined-paid',owner);
  f.pay('service');
  const policies='/settings/preferences/user-policies',schedule='/users/'+sub.id+'/auto-recharge';
  f.call(policies,'PATCH',{revision:f.call(policies).revision,values:{autorecharge_on_renew:true}});
  const state=f.call(schedule);
  const scheduled=f.call(schedule,'PUT',{enabled:true,revision:state.revision,confirm_amount_cents:state.amount_cents,
    currency:state.currency,plan_id:state.plan_id,reseller_id:state.reseller_id,expected_valid_until:state.valid_until,terms_hash:state.terms_hash});
  assert.equal(scheduled.enabled,true);
  const before=f.read(sub).user,history=f.history(),valid_until='2031-05-05T09:00:00.000Z';
  const request=combinedPlan(f,sub,plan,{valid_until},{name:'Combined paid'});
  const unguarded=directCorrection(f,sub,{valid_until:null},{plan_id:plan.id});
  assert.throws(()=>f.edit(sub,unguarded),{status:409});
  const stale={...request.profile_plan,expected_plan_id:plan.id};
  assert.throws(()=>f.edit(sub,{...request,profile_plan:stale}),{status:409});
  assert.throws(()=>f.edit(sub,{...request,email:'bad'}),{status:400});
  assert.deepEqual(f.read(sub).user,before);
  assert.deepEqual(f.history(),history);
  assert.equal(f.call(schedule).enabled,true);
  const saved=f.edit(sub,request);
  assert.equal(saved.user.plan_id,plan.id);
  assert.equal(saved.user.valid_until,valid_until);
  assert.equal(saved.user.name,'Combined paid');
  assert.deepEqual(f.history(),history);
  const cancelled=f.call(schedule);
  assert.equal(cancelled.enabled,false);
  assert.equal(cancelled.revision,scheduled.revision+1);
  const next=f.s.createInvoice(f.admin,{subscriber_id:sub.id});
  assert.equal(next.plan_id,plan.id);
  assert.equal(next.amount_cents,plan.price_cents);
});

function correction(f,sub,changes,extra={}){
  const request=directCorrection(f,sub,{reason:'Account correction',preview:true,...changes},extra);
  const {admin_correction}=request;
  const preview=()=>f.edit(sub,request).correction_preview;
  const save=(quote,fields={})=>f.edit(sub,{...request,...fields,admin_correction:{
    ...admin_correction,preview:false,review_token:quote.review_token}});
  return {preview,save,request};
}

test('legacy expiry correction previews without writing, preserves paid history and requires a fresh review',t=>{
  const f=fixture(t),sub=f.add('expiry-correction');
  f.pay('service');
  const {user,capabilities}=f.read(sub),history=f.history();
  assert.equal(capabilities.admin_correction,true);
  const valid_until='2032-05-05T09:00:12.975Z';
  const edit=correction(f,sub,{valid_until},{mobile:'123'});
  const quote=edit.preview();
  assert.equal(quote.valid_until,valid_until);
  assert.equal(quote.invoice,null);
  assert.ok(quote.review_token);
  assert.deepEqual(f.read(sub).user,user);
  assert.equal(f.rows("SELECT * FROM audit WHERE action='Subscriber service corrected'").length,0);
  assert.throws(()=>edit.save({review_token:'wrong'}),{status:409});
  assert.throws(()=>edit.save(quote,{email:'not-an-email'}),{status:400});
  assert.deepEqual(f.read(sub).user,user);
  const saved=edit.save(quote);
  assert.equal(saved.user.valid_until,valid_until);
  assert.equal(saved.user.mobile,'123');
  assert.equal(saved.revision,user.revision+1);
  assert.deepEqual(f.history(),history);
  const audit=JSON.parse(f.rows("SELECT detail FROM audit WHERE action='Subscriber service corrected'")[0].detail);
  assert.equal(audit.reason,'Account correction');
  assert.equal(audit.previous_valid_until,user.valid_until);
  assert.equal(audit.valid_until,valid_until);
  assert.throws(()=>edit.save(quote),{status:409});
  const clear=correction(f,sub,{valid_until:null});
  const next=clear.preview();
  f.act(sub,'add-days',{days:1,confirm_complimentary:true,reason:'One free day'});
  assert.throws(()=>clear.save(next),{status:409});
  const fresh=correction(f,sub,{valid_until:null});
  assert.equal(fresh.save(fresh.preview()).user.valid_until,null);
  assert.deepEqual(f.history(),history);
});

test('only a full admin may review corrections and invoice terms must still match at commit',t=>{
  const f=fixture(t),sub=f.add('owner-change'),password=randomUUID();
  const seller=f.s.createReseller(f.admin,{name:'New branch',email:'new-owner@example.test',password});
  const owner=f.s.login(seller.email,password).actor;
  const rule=f.s.createResellerService(f.admin,{reseller_id:seller.id,plan_id:f.plan.id,price_cents:325});
  const customer=f.call('/customers','POST',{name:'Direct customer'});
  const linked=f.call('/customers','POST',{name:'Branch customer',reseller_id:seller.id});
  f.edit(sub,{revision:0,customer_id:customer.id});
  const move={reseller_id:seller.id};
  assert.throws(()=>correction(f,sub,move).preview(),{status:409});
  assert.throws(()=>correction(f,sub,move,{customer_id:customer.id}).preview(),{status:400});
  const edit=correction(f,sub,move,{customer_id:linked.id});
  const before=f.history(),quote=edit.preview();
  assert.deepEqual(f.history(),before);
  assert.equal(quote.invoice.previous_cents,500);
  assert.equal(quote.invoice.amount_cents,325);
  f.s.updateResellerService(f.admin,rule.id,{price_cents:350});
  assert.throws(()=>edit.save(quote),{status:409});
  assert.deepEqual(f.history(),before);
  const saved=edit.save(edit.preview());
  assert.equal(saved.user.reseller_id,seller.id);
  assert.equal(saved.user.customer_id,linked.id);
  const current=f.call('/users/'+sub.id,'GET',{},owner);
  assert.equal(current.capabilities.admin_correction,false);
  assert.equal(current.tabs.invoices.items[0].amount_cents,350);
  assert.equal(current.tabs.invoices.items[0].status,'pending');
  assert.equal(f.rows('SELECT * FROM reference_wallet_entries').length,0);
  const back=correction(f,sub,{reseller_id:null},{customer_id:null});
  assert.throws(()=>f.edit(sub,back.request,owner),{status:403});
  assert.throws(()=>f.edit(sub,back.request,{...owner,role:'admin'}));
  assert.throws(()=>f.call('/users/bulk','POST',{mode:'update',dry_run:true,rows:[{id:sub.id,...back.request}]}),{status:400});
  const reverted=back.save(back.preview());
  assert.equal(reverted.user.reseller_id,null);
  assert.equal(reverted.user.customer_id,null);
  assert.throws(()=>f.call('/users/'+sub.id,'GET',{},owner),{status:404});
  f.pay('service');
  assert.throws(()=>correction(f,sub,move).preview(),/invoice or wallet history/);
  assert.throws(()=>f.edit(sub,directCorrection(f,sub,move)),/invoice or wallet history/);
});

test('corrections check dates, customer and reseller limits, wallet activity and scheduled recharge',t=>{
  const f=fixture(t),sub=f.add('review-limits');
  const valid_until='2031-05-05T09:00:00.000Z';
  for(const value of ['2031-02-30T00:00:00.000Z','2031-05-05','',123,{},'invalid'])
    assert.throws(()=>correction(f,sub,{valid_until:value}).preview(),{status:400});
  for(const reason of ['','no',123])assert.throws(()=>correction(f,sub,{valid_until,reason}).preview(),{status:400});
  assert.throws(()=>correction(f,sub,{reseller_id:'missing'}).preview(),{status:400});
  const seller=f.s.createReseller(f.admin,{name:'New branch',email:'other-seller@example.test',password:randomUUID()});
  const rule=f.s.createResellerService(f.admin,{reseller_id:seller.id,plan_id:f.plan.id,limit_mode:'fixed',limit_value:0});
  const move=correction(f,sub,{reseller_id:seller.id});
  assert.throws(move.preview,{status:409});
  f.s.updateResellerService(f.admin,rule.id,{limit_value:1});
  const reviewed=move.preview();
  f.call('/users/'+sub.id+'/wallet','POST',{direction:'add',amount_cents:120,confirm_amount_cents:120,request_id:randomUUID()});
  assert.throws(()=>move.save(reviewed),/invoice or wallet history/);
  f.s.db.prepare(`INSERT INTO auto_recharge(subscriber_id,reseller_id,plan_id,authorized_by,enabled,mode,
    amount_cents,currency,terms_hash,expected_valid_until,next_at,revision,last_status,updated_at)
    VALUES (?,?,?,?,1,'once',500,'USD',hex(zeroblob(32)),?,?,1,'scheduled',?)`)
    .run(sub.id,seller.id,f.plan.id,f.admin.id,valid_until,valid_until,new Date().toISOString());
  assert.throws(()=>correction(f,sub,{valid_until}).preview(),/scheduled renewal/);
  assert.throws(()=>f.edit(sub,directCorrection(f,sub,{valid_until})),/scheduled renewal/);
});

test('restoring a cancelled line keeps it stopped until separately activated',t=>{
  const f=fixture(t),sub=f.add('cancelled-line');
  const request=f.call('/users/'+sub.id+'/line-requests','POST',{reason:'Cancel this line'});
  f.call('/line-requests/'+request.id+'/approve','POST',{revision:request.revision});
  assert.equal(f.read(sub).user.line_cancelled,true);
  const edit=correction(f,sub,{restore_line:true}),quote=edit.preview();
  assert.equal(quote.restore_line,true);
  assert.throws(()=>edit.save(quote,{status:'active'}),{status:409});
  const direct=directCorrection(f,sub,{restore_line:true});
  assert.throws(()=>f.edit(sub,{...direct,status:'active'}),{status:409});
  const restored=f.edit(sub,direct);
  assert.equal(restored.user.status,'suspended');
  assert.equal(restored.user.line_cancelled,false);
  assert.equal(f.edit(sub,{revision:restored.revision,status:'active'}).user.status,'active');
});
