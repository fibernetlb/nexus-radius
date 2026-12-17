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
  assert.equal(f.read(sub).user.mac_address,original);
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
