import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function fixture(t){
  const now=Date.parse('2030-03-12T15:00:00.000Z');
  t.mock.method(Date,'now',()=>now);
  const password=randomUUID();
  const s=createService({dbPath:':memory:',adminEmail:'profile-plan',adminPassword:password,
    encryptionKey:randomBytes(32).toString('hex'),timezone:'UTC'});
  t.after(()=>s.close());
  const db=s.db,admin=s.login('profile-plan',password).actor;
  const request=(path,method='GET',body={},actor=admin)=>s.referenceRequest({path,method,body,actor,query:{}}).data;
  const branch=s.createReseller(admin,{name:'West',email:'west@example.test',password});
  const owner=s.login(branch.email,password).actor;
  request('/money/wallet','POST',{owner_kind:'reseller',owner_id:branch.id,direction:'add',
    amount_cents:5000,confirm_amount_cents:5000,request_id:randomUUID()});
  // Identical shaping on the two plans must not suppress the plan-switch disconnect.
  const plan=(name,price_cents,cycle_days)=>s.createPlan(admin,{name,price_cents,currency:'USD',cycle_days,
    daily_quota_bytes:2_000_000,down_kbps:40000,up_kbps:4000,fup_down_kbps:4000,fup_up_kbps:1500});
  const current=plan('Current',500,30),target=plan('New',900,60);
  const nas=s.createNas(admin,{name:'Fixture',ip:'192.0.2.7',exporter_ip:'192.0.2.7',secret:randomUUID()});
  function connect(username,ip){
    const sub=s.createSubscriber(owner,{username,name:username,plan_id:current.id,password:randomUUID()});
    const bill=s.listInvoices(admin).find(row=>row.subscriber_id===sub.id);
    s.recordPayment(admin,bill.id,{amount_cents:bill.amount_cents,reference:randomUUID()});
    s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(username).toString('hex'),reply_code:'Access-Accept'});
    const session=s.accounting({'User-Name':username,'NAS-IP-Address':nas.ip,'Acct-Status-Type':'Start',
      'Acct-Session-Id':username,'Framed-IP-Address':ip});
    assert.equal(session.ignored,false);
    return sub.id;
  }
  const id=connect('profile-line','100.64.0.11'),other=connect('other-line','100.64.0.12');
  for(const action of s.pendingActions()){
    assert.equal(action.disconnect,false);
    s.completeAction(action.id,true);
  }
  s.createResellerService(admin,{reseller_id:branch.id,plan_id:target.id,price_cents:675});
  const path='/users/'+id,read=()=>request(path),edit=(patch,actor)=>request(path,'PATCH',patch,actor);
  const {user,revision}=read();
  assert.ok(Date.parse(user.valid_until)>now);
  const profile_plan={expected_plan_id:user.plan_id,expected_reseller_id:user.reseller_id,expected_valid_until:user.valid_until};
  const change={revision,plan_id:target.id,profile_plan};
  db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)')
    .run(id,'2030-03-12',123456,123);
  db.prepare('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)')
    .run(id,'2030-03',543210);
  const schedule=()=>db.prepare(`INSERT INTO auto_recharge(subscriber_id,reseller_id,plan_id,authorized_by,enabled,mode,
    amount_cents,currency,terms_hash,expected_valid_until,next_at,revision,last_status,updated_at)
    VALUES(?,?,?,?,1,'once',500,'USD',hex(zeroblob(32)),?,?,1,'scheduled',?)`)
    .run(id,branch.id,current.id,owner.id,user.valid_until,user.valid_until,new Date(now).toISOString());
  const renewal=()=>s.createInvoice(owner,{subscriber_id:id});
  const rows=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row}));
  const ledger=()=>({
    paid:rows("SELECT * FROM invoices WHERE status='paid' ORDER BY seq"),
    ...snapshot(['payments','retail_invoices','retail_payments','reference_wallet_entries','reference_wallet_accounts',
      'plan_changes','daily_usage','policy_monthly_usage'])
  });
  function snapshot(tables){
    return Object.fromEntries(tables.map(table=>[table,rows('SELECT * FROM '+table+' ORDER BY rowid')]));
  }
  const serviceState=()=>({...ledger(),...snapshot(['invoices','auto_recharge','sessions','coa_actions'])});
  const all=()=>({...serviceState(),...snapshot(['subscribers','reference_subscriber_profiles','reference_user_events','audit'])});
  assert.deepEqual(rows('SELECT * FROM coa_actions'),[]);
  const deliveries=()=>s.pendingActions({reconcile:false}).map(({username,session_id,disconnect})=>({username,session_id,disconnect}));
  return {db,admin,owner,request,id,other,current,target,read,edit,user,change,rows,ledger,serviceState,all,schedule,renewal,deliveries};
}

test('paid plan edit reprices only the pending renewal and queues only this subscriber for disconnect',t=>{
  const f=fixture(t),open=f.renewal(),before=f.ledger();
  assert.equal(open.amount_cents,500);
  assert.ok(before.reference_wallet_entries.length);
  const saved=f.edit({...f.change,mobile:'555'});
  assert.equal(saved.revision,f.change.revision+1);
  assert.equal(saved.user.plan_id,f.target.id);
  assert.equal(saved.user.valid_until,f.user.valid_until);
  assert.equal(saved.user.mobile,'555');
  assert.deepEqual(f.ledger(),before);
  assert.deepEqual(f.rows("SELECT id,plan_id,plan_name,cycle_days,amount_cents,currency FROM invoices WHERE status='pending'"),
    [{id:open.id,plan_id:f.target.id,plan_name:f.target.name,cycle_days:60,amount_cents:675,currency:'USD'}]);
  assert.deepEqual(f.rows('SELECT s.subscriber_id,c.policy FROM coa_actions c JOIN sessions s ON s.id=c.session_id'),
    [{subscriber_id:f.id,policy:'disconnect'}]);
  assert.deepEqual(f.rows('SELECT force_disconnect,ended_at FROM sessions WHERE subscriber_id=?',f.other),
    [{force_disconnect:0,ended_at:null}]);
  assert.deepEqual(f.deliveries(),[{username:'profile-line',session_id:'profile-line',disconnect:true}]);
  const after=f.all();
  assert.throws(()=>f.edit(f.change),{status:409});
  assert.deepEqual(f.all(),after);
});

test('a plan edit cannot turn an observed accounting session into a managed disconnect',t=>{
  const f=fixture(t);
  f.db.prepare('DELETE FROM accounting_admissions WHERE session_id IN (SELECT id FROM sessions WHERE subscriber_id=?)').run(f.id);
  f.db.prepare('INSERT INTO accounting_recovery(session_id) SELECT id FROM sessions WHERE subscriber_id=?').run(f.id);
  const before=f.rows('SELECT * FROM sessions ORDER BY id');
  assert.equal(f.edit(f.change).user.plan_id,f.target.id);
  assert.deepEqual(f.rows('SELECT * FROM sessions ORDER BY id'),before);
  assert.deepEqual(f.deliveries(),[]);
});

test('a plan edit keeps a pre-upgrade login with no local admission free of rate and disconnect requests',t=>{
  const f=fixture(t);
  f.db.prepare('DELETE FROM accounting_admissions WHERE session_id IN (SELECT id FROM sessions WHERE subscriber_id=?)').run(f.id);
  f.db.prepare('UPDATE sessions SET applied_policy=NULL WHERE subscriber_id=?').run(f.id);
  assert.equal(f.edit(f.change).user.online,false);
  assert.deepEqual(f.deliveries(),[]);
  assert.equal(f.rows('SELECT * FROM accounting_recovery').length,1);
});

test('changing a paid plan cancels the old scheduled renewal without creating another invoice or charge',t=>{
  const f=fixture(t);
  f.schedule();
  const before=f.ledger();
  const saved=f.edit(f.change);
  assert.equal(saved.user.plan_id,f.target.id);
  assert.equal(saved.user.valid_until,f.user.valid_until);
  assert.deepEqual(f.rows('SELECT enabled,next_at,revision FROM auto_recharge WHERE subscriber_id=?',f.id),
    [{enabled:0,next_at:null,revision:2}]);
  assert.deepEqual(f.rows("SELECT id FROM invoices WHERE status='pending'"),[]);
  assert.deepEqual(f.ledger(),before);
});

test('saving the current plan and editing contact details preserve the renewal and both live sessions',t=>{
  const f=fixture(t);
  f.schedule();
  const before=f.serviceState();
  const same=f.edit({revision:f.change.revision,plan_id:f.current.id});
  assert.equal(same.user.plan_id,f.current.id);
  const updated=f.edit({revision:same.revision,mobile:'999'});
  assert.equal(updated.user.mobile,'999');
  assert.deepEqual(f.serviceState(),before);
});

test('only a full admin with current service details can override a paid plan from the single user editor',t=>{
  const f=fixture(t),before=f.all();
  assert.throws(()=>f.edit(f.change,f.owner),{status:403});
  assert.throws(()=>f.edit(f.change,{...f.admin,read_only:true}),err=>[401,403].includes(err.status));
  assert.throws(()=>f.edit({revision:f.change.revision,plan_id:f.target.id}),{status:409});
  assert.throws(()=>f.request('/users/bulk','POST',{mode:'update',dry_run:true,rows:[{id:f.id,...f.change}]}),{status:400});
  for(const key of Object.keys(f.change.profile_plan)){
    const patch=structuredClone(f.change);
    patch.profile_plan[key]=null;
    assert.throws(()=>f.edit(patch),{status:409});
    delete patch.profile_plan[key];
    assert.throws(()=>f.edit(patch),{status:409});
  }
  assert.deepEqual(f.all(),before);
});

test('late profile failure rolls back the plan, contact edits, pending invoice and disconnect together',t=>{
  const f=fixture(t);
  f.renewal();
  const before=f.all();
  f.db.exec("CREATE TRIGGER reject_profile BEFORE INSERT ON reference_user_events BEGIN SELECT RAISE(ABORT,'late profile error'); END");
  assert.throws(()=>f.edit({...f.change,mobile:'123'}),/late profile error/);
  assert.deepEqual(f.all(),before);
});
