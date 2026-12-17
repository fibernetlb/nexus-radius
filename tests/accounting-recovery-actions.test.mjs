import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {buildCoAPacket} from '../src/coa.mjs';

// Only exercise the in-memory API and the queue boundary. No packet is sent.
function fixture(t) {
  const start=Date.parse('2034-06-16T12:00:00Z');
  t.mock.timers.enable({apis:['Date'],now:start});
  const password=randomUUID();
  const s=createService({dbPath:':memory:',timezone:'UTC',encryptionKey:'ae'.repeat(32),adminEmail:'recovery-test',adminPassword:password});
  t.after(()=>s.close());
  const db=s.db,admin=s.login('recovery-test',password).actor;
  const reseller=label=>{
    const value=s.createReseller(admin,{name:label,email:label+'@example.test',password});
    return s.login(value.email,password).actor;
  };
  const owner=reseller('owned');
  const plan=s.createPlan(admin,{name:'Recovery plan',currency:'USD',price_cents:1200,cycle_days:30,daily_quota_bytes:100000,
    down_kbps:10000,up_kbps:5000,fup_down_kbps:500,fup_up_kbps:200});
  const nas=s.createNas(admin,{name:'Recovery NAS',ip:'192.0.2.31',exporter_ip:'192.0.2.31',secret:randomUUID()});
  db.exec(`CREATE TABLE IF NOT EXISTS source_identity(kind TEXT,source_id TEXT,native_id TEXT UNIQUE,source TEXT,details_json TEXT,
    PRIMARY KEY(kind,source_id))`);
  let sourceNumber=9000;
  function imported(username) {
    const sub=s.createSubscriber(admin,{name:username,username,plan_id:plan.id,reseller_id:owner.reseller_id,password:randomUUID()});
    db.prepare("UPDATE subscribers SET secret='unprovisioned:fixture',valid_until=? WHERE id=?")
      .run(new Date(start+86400000).toISOString(),sub.id);
    db.prepare("INSERT INTO source_identity(kind,source_id,native_id,source,details_json) VALUES('subscriber',?,?,'192.0.2.10',?)")
      .run(String(++sourceNumber),sub.id,JSON.stringify({username}));
    return sub;
  }
  const user=imported('example-subscriber');
  const packet={'NAS-IP-Address':nas.ip,'User-Name':user.username,'Acct-Session-Id':'RECOVERY-01',
    'Acct-Status-Type':'Interim-Update','Framed-IP-Address':'198.51.100.73','Acct-Input-Octets':2300,'Acct-Output-Octets':8900};
  const send=(patch={})=>s.accounting({...packet,'Event-Timestamp':new Date().toISOString(),
    'Acct-Session-Time':3600+Math.floor((Date.now()-start)/1000),...patch});
  const ref=(actor,path,body={},method='POST')=>s.referenceRequest({actor,method,path,body,query:{}}).data;
  const disconnect=(actor=owner,request_id=randomUUID(),extra={})=>ref(actor,'/users/'+user.id+'/disconnect',{revision:0,request_id,...extra});
  const actions=()=>s.pendingActions({reconcile:false}).map(({id,username,session_id,nas_ip,framed_ip,rate,international_kbps,disconnect,reply_attributes,radius_attributes})=>
    ({id,username,session_id,nas_ip,framed_ip,rate,international_kbps,disconnect,reply_attributes,radius_attributes}));
  const harmless=()=>{
    assert.deepEqual(actions(),[]);
    s.reconcile();
    assert.deepEqual(actions(),[]);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM coa_actions').get().n,0);
  };
  return {s,db,admin,owner,plan,nas,imported,user,reseller,ref,packet,send,disconnect,actions,harmless,advance:ms=>t.mock.timers.tick(ms)};
}

test('an Interim-only imported session stays observational through service speed, address and suspension edits',async t=>{
  const {s,admin,db,user,packet,plan,send,advance,harmless}=fixture(t);
  assert.throws(()=>s.authorize(packet),{status:403});
  const recovery=send();
  assert.equal(recovery.ignored,false);
  const row=db.prepare('SELECT * FROM sessions WHERE id=?').get(recovery.session_id);
  assert.equal(row.subscriber_id,user.id);
  assert.equal(row.acct_session_id,packet['Acct-Session-Id']);
  assert.equal(row.framed_ip,packet['Framed-IP-Address']);
  assert.equal(row.session_time,3600);
  assert.equal(row.input_bytes,2300);
  assert.equal(row.output_bytes,8900);
  assert.equal(s.listSubscribers(admin)[0].online,false);
  assert.equal(s.listSessions(admin).find(session=>session.id===row.id).online,false);
  harmless();
  assert.equal(s.updatePlan(admin,plan.id,{down_kbps:25000}).down_kbps,25000);
  harmless();
  s.updateSubscriber(admin,user.id,{framed_ip:'198.51.100.81',status:'suspended'});
  // A legacy profile edit may independently set this bit. It is not an
  // operator's permission to disconnect a session observed via accounting.
  db.prepare('UPDATE sessions SET force_disconnect=1 WHERE id=?').run(row.id);
  advance(60000);
  send({'Acct-Input-Octets':4500,'Acct-Output-Octets':13000});
  await s.reconcilePeriodic();
  harmless();
  assert.throws(()=>s.authorize(packet),{status:403});
  assert.equal(db.prepare('SELECT output_bytes FROM sessions WHERE id=?').get(row.id).output_bytes,13000);
});

test('only a scoped writer can queue a recovered Disconnect and replays never grant speed changes',t=>{
  const {s,admin,db,owner,reseller,ref,user,packet,send,disconnect,actions,harmless}=fixture(t);
  db.prepare("UPDATE subscribers SET status='suspended',valid_until=NULL WHERE id=?").run(user.id);
  send();
  const other=reseller('outside');
  assert.throws(()=>disconnect(other),error=>[403,404].includes(error.status));
  const group=ref(admin,'/permissions/groups',{name:'Viewer permissions',permissions:['view_users']});
  const profile=ref(admin,'/readonly-users',{name:'Viewer',username:'viewer-test',disabled:false,
    reseller_ids:[owner.reseller_id],permission_group_ids:[group.id]});
  const password=randomUUID();
  const login=ref(admin,'/readonly-users/'+profile.id+'/activate',{revision:profile.revision,password,reseller_id:owner.reseller_id});
  const reader=s.login(login.username,password).actor;
  assert.throws(()=>disconnect(reader),{status:403});
  assert.throws(()=>disconnect(owner,randomUUID(),{rate:'500/250'}),{status:400});
  assert.throws(()=>disconnect(owner,randomUUID(),{revision:20}),{status:409});
  harmless();
  const request=randomUUID(),result=disconnect(owner,request);
  assert.equal(result.queued_sessions,1);
  assert.equal(result.confirmed,false);
  assert.deepEqual(disconnect(owner,request),result);
  const pending=actions();
  assert.equal(pending.length,1);
  const [{id}]=pending;
  assert.deepEqual(pending[0],{id,username:user.username,session_id:packet['Acct-Session-Id'],nas_ip:packet['NAS-IP-Address'],
    framed_ip:packet['Framed-IP-Address'],rate:null,international_kbps:null,disconnect:true,reply_attributes:undefined,radius_attributes:undefined});
  const encoded=buildCoAPacket({...pending[0],secret:randomUUID()});
  assert.equal(encoded[0],40,'Disconnect-Request');
  const types=[];
  for(let pos=20;pos<encoded.length;pos+=encoded[pos+1]){
    assert.ok(encoded[pos+1]>=2);
    types.push(encoded[pos]);
  }
  // User-Name, Acct-Session-Id, NAS and framed IPs, timestamp and authenticator.
  assert.deepEqual(types,[1,44,4,8,55,80]);
  assert.equal(s.isActionActive(id),true);
  s.completeAction(id,true);
  assert.equal(s.isActionActive(id),false);
  assert.deepEqual(disconnect(owner,request),result);
  harmless();
});

test('a manual Disconnect cannot authorize a substituted queued rate before dispatch',t=>{
  const {s,db,admin,send,disconnect,actions}=fixture(t);
  send();
  disconnect(admin);
  const action=db.prepare('SELECT id,policy FROM coa_actions').get();
  assert.equal(action.policy,'disconnect');
  // Simulate an obsolete rate left in the dispatch queue. Both dispatch gates
  // must check the policy, even if no reconciliation ran before the read.
  db.prepare("UPDATE coa_actions SET policy='rate:25000/12000' WHERE id=?").run(action.id);
  assert.equal(s.isActionActive(action.id),false);
  assert.deepEqual(actions(),[]);
  s.reconcile();
  assert.ok(actions().every(a=>a.disconnect&&a.rate===null));
});

test('Stop revokes an outstanding manual request, including a late acknowledgement and a new session',t=>{
  const {s,owner,send,disconnect,advance,actions,harmless}=fixture(t);
  send();
  const request=randomUUID();
  disconnect(owner,request);
  const [{id}]=actions();
  advance(5000);
  send({'Acct-Status-Type':'Stop'});
  assert.equal(s.isActionActive(id),false);
  s.completeAction(id,true);
  assert.equal(send().ignored,true);
  advance(1000);
  send({'Acct-Session-Id':'RECOVERY-02','Acct-Session-Time':1});
  disconnect(owner,request);
  harmless();
});

test('a request grants only the target subscriber’s currently fresh sessions, with no standing authority',t=>{
  const {s,imported,send,disconnect,advance,actions,harmless}=fixture(t);
  const sibling=imported('sibling-subscriber');
  send({'Acct-Session-Id':'STALE','Framed-IP-Address':'198.51.100.11'});
  advance(181000);
  send({'Acct-Session-Id':'SIBLING','User-Name':sibling.username,'Framed-IP-Address':'198.51.100.12'});
  send();
  send({'Acct-Session-Id':'RECOVERY-02','Framed-IP-Address':'198.51.100.74'});
  harmless();
  assert.equal(disconnect().queued_sessions,2);
  const queued=actions();
  assert.deepEqual(queued.map(a=>a.session_id).sort(),['RECOVERY-01','RECOVERY-02']);
  assert.ok(queued.every(a=>a.disconnect&&a.rate===null));
  for(const action of queued)s.completeAction(action.id,true);
  advance(1000);
  send({'Acct-Session-Id':'STALE','Framed-IP-Address':'198.51.100.11','Acct-Input-Octets':9200});
  send({'Acct-Session-Id':'LATER','Framed-IP-Address':'198.51.100.13'});
  harmless();
});

test('stale sessions and expired manual requests cannot gain authority from a later Interim',t=>{
  const {s,db,send,advance,disconnect,actions,harmless}=fixture(t);
  send();
  advance(180000);
  let result;
  try{result=disconnect();}catch(error){assert.equal(error.status,409);}
  if(result)assert.equal(result.queued_sessions,0);
  harmless();
  advance(1000);
  send({'Acct-Output-Octets':12000});
  harmless();
  assert.equal(disconnect().queued_sessions,1);
  const [{id}]=actions();
  s.completeAction(id,false,'Synthetic test timeout');
  assert.deepEqual(actions(),[]);
  advance(2000);
  const [retry]=actions();
  assert.equal(retry.id,id);
  assert.equal(retry.disconnect,true);
  assert.equal(retry.rate,null);
  advance(178000);
  assert.equal(s.isActionActive(id),false);
  assert.deepEqual(actions(),[]);
  send({'Acct-Output-Octets':16000});
  assert.equal(s.isActionActive(id),false);
  s.completeAction(id,true);
  assert.equal(db.prepare('SELECT applied_policy FROM sessions').get().applied_policy,null);
  harmless();
});

test('bad NAS, missing session ID, reused session ownership and IP changes cannot redirect a Disconnect',t=>{
  const {s,nas,admin,ref,imported,user,send,packet,actions,disconnect,harmless}=fixture(t);
  const second=imported('other-subscriber');
  assert.throws(()=>send({'NAS-IP-Address':'192.0.2.78'}),{status:403});
  assert.throws(()=>send({'Acct-Session-Id':''}),{status:400});
  assert.throws(()=>send({'User-Name':'not-imported'}),{status:404});
  harmless();
  send();
  assert.throws(()=>send({'User-Name':second.username}),{status:409});
  assert.throws(()=>send({'Framed-IP-Address':'198.51.100.89'}),{status:409});
  harmless();
  disconnect(admin);
  const [action]=actions();
  assert.equal(action.username,user.username);
  assert.equal(action.framed_ip,packet['Framed-IP-Address']);
  const device=ref(admin,'/nases/'+nas.id,{},'GET');
  ref(admin,'/nases/'+nas.id,{revision:device.revision,metadata_revision:device.metadata_revision,confirm_name:device.name},'DELETE');
  assert.equal(s.isActionActive(action.id),false);
  assert.deepEqual(actions(),[]);
});
