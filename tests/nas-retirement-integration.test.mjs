import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

const password='SyntheticNasRetirement!123';
function fixture(t){
 let now=Date.parse('2031-06-15T12:00:00.650Z');t.mock.method(Date,'now',()=>now);
 const s=createService({encryptionKey:'a4'.repeat(32),timezone:'UTC',adminEmail:'retirement-admin',adminPassword:password});t.after(()=>s.close());
 const actor=s.login('retirement-admin',password).actor,plan=s.createPlan(actor,{name:'Retirement integration plan',price_cents:1500,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const nas=s.createNas(actor,{name:'NAS with retained live history',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:'SyntheticRetainedRadius!',coa_port:3799}),other=s.createNas(actor,{name:'Other active NAS',ip:'127.0.0.3',exporter_ip:'127.0.0.3',secret:'SyntheticOtherRadius!',coa_port:3799});
 const all=(sql,...args)=>s.db.prepare(sql).all(...args).map(row=>({...row})),get=(sql,...args)=>{const row=s.db.prepare(sql).get(...args);return row?{...row}:row;};
 const ref=(path,method='GET',body={},who=actor,query={})=>s.referenceRequest({actor:who,method,path,body,query});
 function user(username,device,address){const sub=s.createSubscriber(actor,{name:username,username,password:'SyntheticPPP!123',plan_id:plan.id}),invoice=s.listInvoices(actor).find(row=>row.subscriber_id===sub.id);s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'SYNTHETIC-RETIREMENT-'+randomUUID()});
  const attributes={'NAS-IP-Address':device.ip,'User-Name':username,'Acct-Session-Id':'reusable-acct-id','Framed-IP-Address':address};
  now-=20000;
  s.recordRadiusPostAuth({nas_ip:device.ip,username_hex:Buffer.from(username).toString('hex'),reply_code:'Access-Accept'});
  now+=20000;
  s.accounting({...attributes,'Acct-Status-Type':'Start','Event-Timestamp':new Date(now-20000).toISOString()});
  s.accounting({...attributes,'Acct-Status-Type':'Interim-Update','Event-Timestamp':new Date(now-10000).toISOString(),'Acct-Session-Time':10,'Acct-Input-Octets':100,'Acct-Output-Octets':200});
  return{sub,attributes,address};
 }
 const oldUser=user('retirement-old-user',nas,'100.64.241.2'),activeUser=user('retirement-active-user',other,'100.64.241.3');
 ref('/nases/'+nas.id,'PATCH',{revision:nas.revision,metadata_revision:0,type:'linux',api_password:'SyntheticRetainedAPI!'});
 const retire=(device=nas)=>{const row=ref('/nases/'+device.id).data;return ref('/nases/'+device.id,'DELETE',{revision:row.revision,metadata_revision:row.metadata_revision,confirm_name:row.name}).data;};
 return{s,actor,plan,nas,other,oldUser,activeUser,all,get,ref,retire,now:()=>now,advance:ms=>now+=ms};
}
function history(f){return Object.fromEntries(f.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('nas','audit') ORDER BY name").map(({name})=>[name,f.all(`SELECT * FROM "${name}" ORDER BY rowid`)]));}

test('confirmed deletion with linked live history changes only its NAS tombstone and audit, retaining all original encrypted metadata and facts',t=>{
 const f=fixture(t),before=history(f),nasBefore=f.get('SELECT * FROM nas WHERE id=?',f.nas.id),otherBefore=f.get('SELECT * FROM nas WHERE id=?',f.other.id),revision=f.s.nasConfigurationRevision(),auditBefore=f.all('SELECT * FROM audit');
 assert.deepEqual(f.retire(),{id:f.nas.id,sync_required:true,history_retained:true});
 assert.deepEqual(history(f),before);const after=f.get('SELECT * FROM nas WHERE id=?',f.nas.id);assert.ok(after.deleted_at);const{deleted_at,...original}=after;assert.deepEqual(original,(({deleted_at,...row})=>row)(nasBefore));assert.deepEqual(f.get('SELECT * FROM nas WHERE id=?',f.other.id),otherBefore);
 assert.equal(f.all('SELECT * FROM audit').length,auditBefore.length+1);assert.notEqual(f.s.nasConfigurationRevision(),revision);
 assert.deepEqual(f.s.listNas(f.actor).map(row=>row.id),[f.other.id]);assert.deepEqual(f.ref('/nases').data.items.map(row=>row.id),[f.other.id]);assert.deepEqual(f.s.radiusClients().map(row=>row.ip),[f.other.ip]);assert.deepEqual(f.s.knownExporterIps(),[f.other.exporter_ip]);assert.equal(f.s.isExporterAllowed(f.nas.exporter_ip),false);
 assert.throws(()=>f.s.authorize({'NAS-IP-Address':f.nas.ip,'User-Name':f.oldUser.sub.username}),{status:403});
 assert.throws(()=>f.s.accounting({...f.oldUser.attributes,'Acct-Status-Type':'Interim-Update'}),{status:403});
 assert.throws(()=>f.s.ingestFlow({exporter_ip:f.nas.exporter_ip,batch_id:'retired-exporter-batch',records:[]}),{status:403});
 assert.throws(()=>f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:Buffer.from(f.oldUser.sub.username).toString('hex'),reply_code:'Access-Reject'}),{status:403});
 for(const [method,body,path]of[['GET',{},''],['PATCH',{revision:f.nas.revision,metadata_revision:1,name:'Cannot edit'},''],['POST',{field:'secret'},'/reveal']])assert.throws(()=>f.ref('/nases/'+f.nas.id+path,method,body),{status:404});
 assert.throws(()=>f.s.updateNas(f.actor,f.nas.id,{revision:f.nas.revision,name:'Cannot legacy edit'}),{status:404});
 const sessions=f.s.listSessions(f.actor).filter(row=>row.nas_id===f.nas.id);assert.equal(sessions.length,1);assert.equal(sessions[0].nas_name,nasBefore.name);assert.equal(sessions[0].nas_ip,nasBefore.ip);assert.equal(sessions[0].online,false);assert.equal(sessions[0].ended_at,null);
 const replies=f.ref(`/users/${f.oldUser.sub.id}/logs/authentication-replies`).data;assert.equal(replies.total,1);assert.equal(replies.items[0].nas_name,nasBefore.name);assert.equal(replies.items[0].nas_ip,nasBefore.ip);
});

test('fresh sessions on a deleted NAS no longer count online, yield diagnostics, consume unreported time quota or block offline controls',async t=>{
 const f=fixture(t),extras=f.s.getPlanExtras(f.actor,f.plan.id);extras.settings.time_quota={mode:'static',daily_minutes:1};f.s.updatePlanExtras(f.actor,f.plan.id,extras);
 assert.equal(f.s.overview(f.actor).metrics.online,2);f.retire();
 assert.equal(f.s.listSubscribers(f.actor).find(row=>row.id===f.oldUser.sub.id).online,false);assert.equal(f.s.overview(f.actor).metrics.online,1);
 const report=f.ref('/report','GET',{},f.actor,{type:'reseller-per-services'}).data;assert.equal(report.items.reduce((sum,row)=>sum+row.online_users,0),1);
 const graph=f.ref(`/users/${f.oldUser.sub.id}/live-graph`).data;assert.equal(graph.series.length,2);assert.equal(graph.fresh,false);assert.ok(graph.latest_observed_at);
 await assert.rejects(()=>f.ref(`/users/${f.oldUser.sub.id}/actions/ping`,'POST',{}),error=>error.status===409&&/no fresh active/.test(error.message));assert.equal(f.all("SELECT * FROM audit WHERE action='Subscriber ping requested'").length,0);
 f.advance(20000);const timeout=f.s.authorize({'NAS-IP-Address':f.other.ip,'User-Name':f.oldUser.sub.username})['reply:Session-Timeout'].value[0];assert.equal(timeout,50,'Only ten measured seconds count; deleted NAS contributes no unreported live time');
 const before=f.all('SELECT * FROM sessions WHERE nas_id=?',f.nas.id),detail=f.ref('/users/'+f.oldUser.sub.id).data;
 const disconnect=f.ref(`/users/${f.oldUser.sub.id}/disconnect`,'POST',{revision:detail.revision,request_id:randomUUID()}).data;assert.equal(disconnect.queued_sessions,0);
 const bound=f.ref(`/users/${f.oldUser.sub.id}/actions/bind-mac`,'POST',{mac_address:'02:00:00:00:00:01',request_id:randomUUID()}).data;assert.equal(bound.queued_sessions,0);
 const renamed=f.ref(`/users/${f.oldUser.sub.id}/actions/rename`,'POST',{username:'renamed-after-nas-delete',request_id:randomUUID()}).data;assert.equal(renamed.history_preserved,true);assert.deepEqual(f.all('SELECT * FROM sessions WHERE nas_id=?',f.nas.id),before);
 assert.throws(()=>f.ref(`/users/${f.activeUser.sub.id}/actions/rename`,'POST',{username:'cannot-rename-online',request_id:randomUUID()}),{status:409});
});

test('queued and in-flight CoA snapshots cannot act on a deleted NAS while other NAS actions remain valid',t=>{
 const f=fixture(t),actions=f.s.pendingActions(),old=actions.find(row=>row.host===f.nas.ip),other=actions.find(row=>row.host===f.other.ip);assert.ok(old);assert.ok(other);assert.equal(f.s.isActionActive(old.id),true);
 const sessions=f.all('SELECT * FROM sessions WHERE nas_id=?',f.nas.id);f.retire();assert.equal(f.s.isActionActive(old.id),false);assert.equal(f.s.isActionActive(other.id),true);
 assert.equal(f.s.pendingActions().some(row=>row.host===f.nas.ip),false);f.s.completeAction(old.id,true,'Synthetic late ACK after NAS deletion');
 assert.deepEqual(f.all('SELECT * FROM sessions WHERE nas_id=?',f.nas.id),sessions);assert.equal(f.s.pendingActions().some(row=>row.host===f.other.ip),true);
});

test('reusing IP/exporter creates a new NAS identity, preserves original session generation and rejects known pre-registration traffic',t=>{
 const f=fixture(t),oldSessions=f.all('SELECT * FROM sessions WHERE nas_id=?',f.nas.id),oldAuth=f.all('SELECT * FROM reference_auth_reply_events WHERE nas_id=?',f.nas.id);f.retire();f.advance(5000);
 const replacement=f.s.createNas(f.actor,{name:'New registration at reused address',ip:f.nas.ip,exporter_ip:f.nas.exporter_ip,secret:'SyntheticReplacementSecret!',rate_profile:'filter-id'});assert.notEqual(replacement.id,f.nas.id);
 assert.equal(f.ref('/nases').data.items.find(row=>row.id===replacement.id).online_sessions,0);assert.equal(f.s.listSubscribers(f.actor).find(row=>row.id===f.oldUser.sub.id).online,false);
 assert.throws(()=>f.s.accounting({...f.oldUser.attributes,'Acct-Status-Type':'Start','Event-Timestamp':new Date(f.now()-2000).toISOString()}),error=>error.status===400&&/predates/.test(error.message));
 f.s.recordRadiusPostAuth({nas_ip:replacement.ip,username_hex:Buffer.from(f.oldUser.sub.username).toString('hex'),reply_code:'Access-Accept'});
 const second=Math.floor(f.now()/1000)*1000;f.s.accounting({...f.oldUser.attributes,'Acct-Status-Type':'Start','Event-Timestamp':second/1000});
 const newSessions=f.all('SELECT * FROM sessions WHERE nas_id=?',replacement.id);assert.equal(newSessions.length,1);assert.equal(newSessions[0].acct_session_id,oldSessions[0].acct_session_id);assert.notEqual(newSessions[0].id,oldSessions[0].id);
 function flow(start,end){return f.s.ingestFlow({exporter_ip:replacement.exporter_ip,batch_id:'reuse-test-'+randomUUID(),records:[{src:'203.0.113.44',dst:f.oldUser.address,bytes:123,started_at:new Date(start).toISOString(),ended_at:new Date(end).toISOString()}]});}
 assert.equal(flow(second-2000,second-1000).rejected,1);assert.equal(flow(second-1,f.now()).rejected,1);assert.equal(flow(second,f.now()).accepted,1);
 assert.equal(f.get('SELECT chargeable_bytes FROM daily_usage WHERE subscriber_id=?',f.oldUser.sub.id).chargeable_bytes,123);
 assert.deepEqual(f.all('SELECT * FROM sessions WHERE nas_id=?',f.nas.id),oldSessions);assert.deepEqual(f.all('SELECT * FROM reference_auth_reply_events WHERE nas_id=?',f.nas.id),oldAuth);
 assert.equal(f.s.listSubscribers(f.actor).find(row=>row.id===f.oldUser.sub.id).online,true);assert.equal(f.s.listSessions(f.actor).find(row=>row.id===oldSessions[0].id).online,false);
});

test('deleted NAS profiles no longer constrain service edits or restricted-profile compatibility',t=>{
 const f=fixture(t),split=f.s.createNas(f.actor,{name:'Split NAS being removed',ip:'127.0.0.4',exporter_ip:'127.0.0.4',rate_profile:'dashboard-split',secret:'SyntheticSplitSecret!'}),data={name:'Low standard speed template',price_cents:100,currency:'USD',cycle_days:30,daily_quota_bytes:0,down_kbps:32,up_kbps:16,fup_down_kbps:16,fup_up_kbps:8};
 assert.throws(()=>f.s.createPlan(f.actor,data),{status:400});f.retire(split);const low=f.s.createPlan(f.actor,data);assert.equal(low.down_kbps,32);
 const result=f.ref(`/users/${f.oldUser.sub.id}/actions/punish`,'POST',{profile_plan_id:low.id,reason:'Synthetic low standard profile',request_id:randomUUID()}).data;assert.equal(result.active,true);
});

test('confirmation, CAS, administrator scope and late audit failures preserve the complete live NAS and history',t=>{
 const f=fixture(t),row=f.ref('/nases/'+f.nas.id).data,body={revision:row.revision,metadata_revision:row.metadata_revision,confirm_name:row.name},before=history(f),native=f.get('SELECT * FROM nas WHERE id=?',f.nas.id),audit=f.all('SELECT * FROM audit');
 assert.throws(()=>f.ref('/nases/'+f.nas.id,'DELETE',{...body,confirm_name:'Wrong name'}),{status:400});assert.throws(()=>f.ref('/nases/'+f.nas.id,'DELETE',{...body,revision:'0'.repeat(64)}),{status:409});assert.throws(()=>f.ref('/nases/'+f.nas.id,'DELETE',{revision:row.revision,confirm_name:row.name}),{status:428});
 f.s.db.exec("CREATE TRIGGER synthetic_retirement_audit_failure BEFORE INSERT ON audit WHEN NEW.action='NAS removed' BEGIN SELECT RAISE(ABORT,'Synthetic retirement audit failure'); END");
 assert.throws(()=>f.retire(),/Synthetic retirement audit failure/);assert.deepEqual(history(f),before);assert.deepEqual(f.get('SELECT * FROM nas WHERE id=?',f.nas.id),native);assert.deepEqual(f.all('SELECT * FROM audit'),audit);
 f.s.db.exec('DROP TRIGGER synthetic_retirement_audit_failure');f.retire();assert.throws(()=>f.ref('/nases/'+f.nas.id,'DELETE',body),{status:404});
});
