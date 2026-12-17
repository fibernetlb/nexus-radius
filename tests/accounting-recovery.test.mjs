import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

// A historical subscriber already has a session on the NAS. All packet and
// final-reply events below are synthetic calls to the in-memory service.
function fixture(t,{paid=true,imported=true,provisioned=false,sourceUsername}={}) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2034-06-16T12:00:00.000Z')});
  const password=randomUUID();
  const s=createService({dbPath:':memory:',encryptionKey:'3d'.repeat(32),adminEmail:'recovery-test',adminPassword:password,timezone:'UTC'});
  t.after(()=>s.close());
  const admin=s.login('recovery-test',password).actor;
  const plan=s.createPlan(admin,{name:'Recovery service',price_cents:1100,currency:'USD',cycle_days:30,
    daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const nas=s.createNas(admin,{name:'Synthetic edge',ip:'192.0.2.11',exporter_ip:'192.0.2.11',secret:randomUUID(),rate_profile:'filter-id'});
  const create=username=>s.createSubscriber(admin,{name:'Test '+username,username,password:randomUUID(),plan_id:plan.id});
  const user=create('imported-user');
  if(paid){
    const [invoice]=s.listInvoices(admin);
    s.recordPayment(admin,invoice.id,{amount_cents:invoice.amount_cents,reference:randomUUID()});
  }
  // Only the importer's identity map and setup marker need fixture SQL.
  s.db.exec(`CREATE TABLE IF NOT EXISTS source_identity(kind TEXT NOT NULL,source_id TEXT NOT NULL,native_id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL,details_json TEXT NOT NULL CHECK(json_valid(details_json)),PRIMARY KEY(kind,source_id)) STRICT`);
  if(imported)s.db.prepare(`INSERT INTO source_identity(kind,source_id,native_id,source,details_json)
    VALUES('subscriber','123',?,'192.0.2.10',?)`).run(user.id,JSON.stringify({username:sourceUsername??user.username}));
  if(!provisioned)s.db.prepare('UPDATE subscribers SET secret=? WHERE id=?').run('unprovisioned:'+randomUUID(),user.id);
  const tick=seconds=>t.mock.timers.tick(seconds*1000);
  const at=(seconds=0)=>new Date(Date.now()+seconds*1000).toISOString();
  const identity={'NAS-IP-Address':nas.ip,'User-Name':user.username};
  const ip='100.64.0.17';
  const packet=(overrides={})=>s.accounting({...identity,'Acct-Session-Id':'in-progress','Framed-IP-Address':ip,
    'Acct-Status-Type':'Interim-Update','Acct-Session-Time':600,'Acct-Input-Octets':107,'Acct-Output-Octets':211,
    'Event-Timestamp':at(),...overrides});
  const start=(id,address)=>packet({'Acct-Status-Type':'Start','Acct-Session-Id':id,'Framed-IP-Address':address,
    'Acct-Session-Time':0,'Acct-Input-Octets':0,'Acct-Output-Octets':0});
  const authorize=()=>s.authorize(identity);
  const reply=(reply_code,host=nas.ip)=>s.recordRadiusPostAuth({nas_ip:host,username_hex:Buffer.from(user.username).toString('hex'),
    reply_code,event_id:randomUUID()});
  const subscriber=()=>s.listSubscribers(admin).find(row=>row.id===user.id);
  const session=(sid='in-progress')=>s.listSessions(admin).find(row=>row.session_id===sid);
  function quiet(){
    assert.equal(s.pendingActions({reconcile:false}).length,0,'No immediate CoA');
    s.reconcile([user.id]);
    assert.equal(s.pendingActions().length,0,'No policy adoption after targeted and full reconciliation');
    for(const row of s.listSessions(admin)){
      assert.equal(row.coa_attempts,null);
      assert.equal(row.applied_policy,null);
    }
  }
  async function sweep(){
    quiet();await s.reconcilePeriodic();quiet();
  }
  return {s,admin,nas,user,ip,at,tick,create,packet,start,authorize,reply,subscriber,session,quiet,sweep};
}

test('a recovered interim retains identity and 64-bit accounting totals without claiming a local login',async t=>{
  const f=fixture(t);
  const invoices=f.s.listInvoices(f.admin),plans=f.s.listPlans(f.admin);
  assert.throws(f.authorize,{status:403});
  assert.equal(f.subscriber().online,false);
  const first={'Acct-Status-Type':3,'Acct-Input-Gigawords':1,'Acct-Output-Gigawords':2,'Event-Timestamp':f.at(-2)};
  const result=f.packet(first),row=f.session();
  assert.equal(result.ignored,false);assert.equal(result.session_id,row.id);
  assert.equal(row.online,false);assert.equal(row.username,f.user.username);assert.equal(row.nas_id,f.nas.id);
  assert.equal(row.framed_ip,f.ip);assert.equal(row.last_seen,f.at(-2));assert.equal(row.started_at,f.at(-602));
  assert.equal(row.session_time,600);assert.equal(row.input_bytes,2**32+107);assert.equal(row.output_bytes,2*2**32+211);
  const user=f.subscriber();
  assert.equal(user.online,false);assert.equal(user.framed_ip,null);
  assert.equal(user.used_bytes,0,'RADIUS octets do not backfill NetFlow quota');
  assert.equal(user.provisioning_required,true);assert.throws(f.authorize,{status:403});
  assert.equal(f.s.overview(f.admin).metrics.online,0);
  assert.equal(f.s.overview(f.admin).metrics.offline,1);
  assert.equal(f.packet(first).ignored,true);
  assert.equal(f.s.listSessions(f.admin).length,1);
  f.tick(58);
  f.packet({'Acct-Session-Time':660,'Acct-Input-Gigawords':1,'Acct-Input-Octets':200,'Acct-Output-Gigawords':2,'Acct-Output-Octets':500});
  assert.equal(f.session().input_bytes,2**32+200);assert.equal(f.session().output_bytes,2*2**32+500);
  assert.equal(f.session().session_time,660);
  assert.equal(f.packet({...first,'Acct-Input-Octets':99999}).ignored,true);
  assert.equal(f.session().input_bytes,2**32+200);
  await f.sweep();
  assert.deepEqual(f.s.listInvoices(f.admin),invoices);
  assert.deepEqual(f.s.listPlans(f.admin),plans);
});

test('stale, delayed and replayed accounting cannot revive a recovered session or undo a final Stop',t=>{
  const f=fixture(t);
  const first={'Event-Timestamp':f.at(-240)};
  f.packet(first);
  assert.equal(f.session().last_seen,f.at(-240));assert.equal(f.subscriber().online,false);
  assert.equal(f.packet().ignored,true,'A retry with no counter or uptime progress stays stale');
  f.packet({'Acct-Session-Time':840,'Acct-Input-Octets':200});
  assert.equal(f.session().last_seen,f.at());assert.equal(f.subscriber().online,false);
  f.tick(181);assert.equal(f.subscriber().online,false);
  assert.equal(f.packet({'Acct-Session-Time':840,'Acct-Input-Octets':200}).ignored,true);
  assert.equal(f.subscriber().online,false);
  f.packet({'Acct-Session-Time':1021,'Acct-Input-Octets':500});
  assert.equal(f.session().last_seen,f.at());assert.equal(f.subscriber().online,false);
  assert.equal(f.packet({...first,'Acct-Status-Type':'Stop'}).ignored,true);
  assert.equal(f.session().ended_at,null);assert.equal(f.subscriber().online,false);
  f.tick(2);
  const stop={'Acct-Status-Type':'Stop','Acct-Session-Time':1023,'Acct-Input-Octets':600,'Acct-Output-Octets':987,'Event-Timestamp':f.at()};
  assert.equal(f.packet(stop).ignored,false);
  const closed=f.session();
  assert.equal(closed.ended_at,f.at());assert.equal(closed.online,false);assert.equal(f.subscriber().online,false);
  assert.equal(closed.input_bytes,600);assert.equal(closed.output_bytes,987);
  f.tick(1);
  assert.equal(f.packet(stop).ignored,true);
  assert.equal(f.packet({'Acct-Session-Time':1024,'Acct-Output-Octets':1000}).ignored,true);
  assert.equal(f.packet({'Acct-Status-Type':'Start','Acct-Session-Time':0}).ignored,true);
  assert.deepEqual(f.session(),closed);f.quiet();
});

test('recovery keeps NAS, event, counter, session-owner and framed address validation',t=>{
  const f=fixture(t),other=f.create('different-user');
  for(const [patch,status] of [
    [{'NAS-IP-Address':'192.0.2.111'},403],[{'User-Name':'unknown-account'},404],
    [{'Event-Timestamp':f.at(301)},400],[{'Event-Timestamp':f.at(-48*3600-1)},400],
    [{'Acct-Session-Time':-1},400],[{'Acct-Input-Octets':2**32},400],[{'Acct-Session-Id':''},400]
  ])assert.throws(()=>f.packet(patch),{status});
  assert.equal(f.s.listSessions(f.admin).length,0);
  f.packet();const initial=f.session();
  f.tick(5);
  assert.throws(()=>f.packet({'Acct-Session-Time':605,'User-Name':other.username}),{status:409});
  assert.throws(()=>f.packet({'Acct-Session-Time':605,'Framed-IP-Address':'100.64.0.99'}),{status:409});
  assert.deepEqual(f.session(),initial);
  assert.throws(f.authorize,{status:403});
  f.quiet();
});

test('unprovisioned accounts outside the importer identity map remain ineligible for recovery',t=>{
  const f=fixture(t,{imported:false});
  assert.throws(f.authorize,{status:403});
  assert.throws(()=>f.packet(),{status:404});
  assert.equal(f.s.listSessions(f.admin).length,0);
});

test('an unprovisioned account cannot be recovered from a source username mismatch',t=>{
  const f=fixture(t,{sourceUsername:'different-import'});
  assert.throws(()=>f.packet(),{status:404});
  assert.throws(f.authorize,{status:403});
  assert.equal(f.s.listSessions(f.admin).length,0);
});

test('unpaid, expired and suspended imports report established sessions but stay denied for new service without automatic disconnect',async t=>{
  for(const state of ['unpaid','expired','suspended'])await t.test(state,async part=>{
    const f=fixture(part,{paid:state!=='unpaid'});
    if(state==='expired')f.tick(31*86400);
    if(state==='suspended')f.s.updateSubscriber(f.admin,f.user.id,{status:'suspended'});
    const before=f.subscriber();
    assert.equal(before.active,false);
    f.packet();assert.equal(f.session().session_time,600);assert.equal(f.subscriber().online,false);
    await f.sweep();
    f.s.updateSubscriber(f.admin,f.user.id,{password:randomUUID()});
    assert.throws(f.authorize,{status:403});
    assert.equal(f.subscriber().status,before.status);assert.equal(f.subscriber().valid_until,before.valid_until);
    f.tick(60);f.packet({'Acct-Session-Time':660});
    await f.sweep();assert.equal(f.session().session_time,660);assert.equal(f.subscriber().online,false);
  });
});

test('provisioning, authorization lookup, a rejected login and crossing FUP do not adopt a recovered session',async t=>{
  const f=fixture(t);
  f.packet();f.quiet();
  f.s.updateSubscriber(f.admin,f.user.id,{password:randomUUID()});
  assert.equal(f.subscriber().provisioning_required,undefined);
  f.authorize(); // Policy lookup is not a successful authentication.
  f.tick(5);f.packet({'Acct-Session-Time':605});
  await f.sweep();
  f.reply('Access-Reject');
  const flow=f.s.ingestFlow({exporter_ip:f.nas.ip,batch_id:randomUUID(),
    records:[{src:'198.51.100.3',dst:f.ip,bytes:1000001,started_at:f.at(-1),ended_at:f.at()}]});
  assert.equal(flow.accepted,1);assert.equal(f.subscriber().fup,true);
  assert.equal(f.subscriber().used_bytes,1000001);
  await f.sweep();
});

test('an imported Start is not proof of local admission after a lookup, rejection, or an acceptance on another NAS',async t=>{
  const f=fixture(t);
  f.start('before-provisioning','100.64.0.40');
  f.quiet();
  f.s.updateSubscriber(f.admin,f.user.id,{password:randomUUID()});
  f.authorize();
  f.start('lookup-only','100.64.0.41');f.quiet();
  f.reply('Access-Reject');
  f.start('rejected','100.64.0.42');f.quiet();
  const other=f.s.createNas(f.admin,{name:'Other edge',ip:'192.0.2.12',exporter_ip:'192.0.2.12',secret:randomUUID()});
  f.reply('Access-Accept',other.ip);
  f.start('wrong-nas','100.64.0.43');
  await f.sweep();
  assert.equal(f.subscriber().online,false);
  assert.equal(f.s.listSessions(f.admin).length,4);
  assert.ok(f.s.listSessions(f.admin).every(row=>!row.online));
});

test('expired or superseded authentication and a delayed Start do not confer policy management',async t=>{
  const f=fixture(t,{provisioned:true});
  f.reply('Access-Accept');f.tick(31);
  f.start('expired-proof','100.64.0.31');f.quiet();
  f.reply('Access-Accept');
  f.packet({'Acct-Session-Id':'late-start','Acct-Status-Type':'Start','Acct-Session-Time':0,
    'Framed-IP-Address':'100.64.0.32','Event-Timestamp':f.at(-120)});
  assert.equal(f.session('late-start').online,false);
  assert.equal(f.session('late-start').last_seen,f.at(-120));
  f.quiet();
  f.reply('Access-Reject');f.start('later-reject','100.64.0.33');
  await f.sweep();
  assert.equal(f.subscriber().online,false);
});

test('a provisioned import also recovers on first interim, then a later approved Start manages only the new session',async t=>{
  const f=fixture(t,{provisioned:true});
  f.packet();
  await f.sweep();
  f.authorize();f.reply('Access-Accept');
  f.tick(1);
  f.packet({'Acct-Session-Time':601});
  f.quiet();
  assert.equal(f.subscriber().online,false);
  f.start('admitted-new','100.64.0.21');
  f.s.reconcile();await f.s.reconcilePeriodic();
  const actions=f.s.pendingActions();
  assert.equal(actions.length,1);
  assert.equal(actions[0].session_id,'admitted-new');
  assert.equal(actions[0].disconnect,false);assert.equal(actions[0].rate,'30000/10000');
  assert.equal(f.session().applied_policy,null);assert.equal(f.session().coa_attempts,null);
  assert.equal(f.session('admitted-new').online,true);
  assert.equal(f.session().online,false);
  assert.equal(f.subscriber().online,true);
  assert.equal(f.subscriber().framed_ip,'100.64.0.21');
  f.s.completeAction(actions[0].id,true,'Synthetic ACK');
  assert.equal(f.s.pendingActions().length,0);
  assert.equal(f.session().applied_policy,null);
  f.tick(1);
  f.start('another-session','100.64.0.22');
  assert.equal(f.s.pendingActions().length,0,'A single final acceptance cannot manage two sessions');
  assert.equal(f.session('another-session').coa_attempts,null);
  assert.equal(f.session('another-session').online,false);
  assert.equal(f.subscriber().framed_ip,'100.64.0.21');
  assert.equal(f.subscriber().traffic.active_sessions,1);
  f.packet({'Acct-Session-Id':'admitted-new','Acct-Status-Type':'Stop','Framed-IP-Address':'100.64.0.21','Acct-Session-Time':1});
  assert.equal(f.subscriber().online,false);
  assert.equal(f.s.overview(f.admin).metrics.online,0);
  assert.equal(f.session().ended_at,null);
});
