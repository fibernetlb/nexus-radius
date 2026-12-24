import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {createReferenceTelemetry,uptimeSnapshot} from '../src/reference-telemetry.mjs';

function fixture(t,liveTrafficClient=null){
 let time=Date.parse('2034-06-16T12:00:00.000Z');t.mock.method(Date,'now',()=>time);
 const s=createService({presenceAddresses:async()=>new Set(['192.0.2.18']),encryptionKey:'a9'.repeat(32),timezone:'UTC',adminEmail:'traffic-fixture-admin',adminPassword:'SyntheticTrafficAdmin!123',liveTrafficClient});t.after(()=>s.close());
 const admin=s.login('traffic-fixture-admin','SyntheticTrafficAdmin!123').actor,db=s.db;
 const plan=s.createPlan(admin,{name:'Synthetic traffic service',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const nas=s.createNas(admin,{name:'Synthetic traffic NAS',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:'SyntheticTrafficRadius!123'});
 let number=0;const user=(extra={})=>s.createSubscriber(admin,{name:'Synthetic traffic user '+(++number),username:'traffic-user-'+number,password:'SyntheticTrafficPPP!123',plan_id:plan.id,...extra});
 const get=(sql,...args)=>db.prepare(sql).get(...args),run=(sql,...args)=>db.prepare(sql).run(...args);
 const account=(sub,session,patch={},at=time,edge=nas)=>{
  const packet={'User-Name':sub.username,'NAS-IP-Address':edge.ip,'Acct-Session-Id':session,'Acct-Status-Type':'Start','Acct-Session-Time':0,'Acct-Input-Octets':0,'Acct-Output-Octets':0,'Framed-IP-Address':'100.64.31.2','Event-Timestamp':new Date(at).toISOString(),...patch};
  if(packet['Acct-Status-Type']!=='Start')return s.accounting(packet);
  const restore=time;
  try{
   time=at;
   s.recordRadiusPostAuth({nas_ip:edge.ip,username_hex:Buffer.from(sub.username).toString('hex'),reply_code:'Access-Accept'});
   return s.accounting(packet);
  }finally{time=restore;}
 };
 const measured=(sub,session,{up=6000,down=60000,elapsed=60,at=time,edge=nas}={})=>{account(sub,session,{},at-elapsed*1000,edge);account(sub,session,{'Acct-Status-Type':'Interim-Update','Acct-Session-Time':elapsed,'Acct-Input-Octets':up,'Acct-Output-Octets':down},at,edge);};
 const ref=(path='/users/online-traffic',actor=admin,query={})=>s.referenceRequest({actor,method:'GET',path,query,body:{}}).data;
 const write=(path,body)=>s.referenceRequest({actor:admin,method:'POST',path,query:{},body}).data;
 const reseller=()=>{const row=s.createReseller(admin,{name:'Synthetic traffic partner '+(++number),email:'traffic-partner-'+number+'@example.test',password:'SyntheticTrafficPartner!123'});return s.login(row.email,'SyntheticTrafficPartner!123').actor;};
 const readonly=(owner,permissions)=>{const group=write('/permissions/groups',{name:'Traffic views '+(++number),permissions}),profile=write('/readonly-users',{name:'Synthetic traffic viewer '+number,username:'traffic-viewer-'+number,disabled:false,reseller_ids:[owner.reseller_id],permission_group_ids:[group.id]});const login=write(`/readonly-users/${profile.id}/activate`,{revision:profile.revision,password:'SyntheticTrafficReadonly!123',reseller_id:owner.reseller_id});return{actor:s.login(login.username,'SyntheticTrafficReadonly!123').actor,group};};
 return{s,db,admin,plan,nas,user,get,run,account,measured,ref,write,reseller,readonly,now:()=>time,advance:ms=>time+=ms};
}
function contents(db){const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');return Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>[name,digest(db.prepare('SELECT * FROM "'+name+'"').all().map(row=>JSON.stringify(row)).sort())]));}
function watchSql(db,work){const original=db.prepare,queries=[];db.prepare=function(sql){queries.push(sql);return original.call(db,sql);};try{return{result:work(),queries};}finally{db.prepare=original;}}

test('quota snapshots track classified NetFlow through free time, bypass, disconnect and policy midnight',t=>{
 const f=fixture(t),sub=f.user(),read=()=>f.ref('/users/quota-usage');
 const billing=f.s.getBillingSettings(f.admin);
 f.s.updateBillingSettings(f.admin,{currency:billing.currency,quota_bytes_per_mb:billing.quota_bytes_per_mb,
  daily_reset_timezone:'Asia/Beirut',revision:billing.revision});
 const extras=f.s.getPlanExtras(f.admin,f.plan.id);
 extras.settings.free_time={...extras.settings.free_time,enabled:true,start_time:'00:00',end_time:'12:00',
  timezone:'Asia/Beirut',download_percent:0,upload_percent:0};
 f.s.updatePlanExtras(f.admin,f.plan.id,extras);
 f.s.createBypass(f.admin,{name:'Free local traffic',cidr:'198.51.100.0/24'});
 f.advance(Date.parse('2034-06-17T09:00:00Z')-f.now()); // Local noon.
 f.measured(sub,'quota-session');
 const zero={id:sub.id,quota_bytes:f.plan.daily_quota_bytes,used_bytes:0,bypass_bytes:0,free_time_bytes:null,network_bypass_bytes:null};
 assert.deepEqual(read().items,[zero],'RADIUS session octets alone do not consume daily quota');
 const ip='100.64.31.2',remote='203.0.113.9',at=ms=>new Date(f.now()+ms).toISOString();
 const record=(src,dst,bytes,offset=0)=>({src,dst,bytes,started_at:at(offset),ended_at:at(offset)});
 const batch={exporter_ip:f.nas.exporter_ip,batch_id:'quota-synthetic',records:[
  record(remote,ip,100,-1000),record(ip,remote,200,-1000),record(remote,ip,400),record(ip,remote,800),
  record('198.51.100.5',ip,1600),record(remote,'100.64.31.3',50),record(ip,remote,-1)
 ]};
 assert.equal(f.s.ingestFlow(batch).accepted,5);
 assert.equal(f.s.ingestFlow(batch).duplicate,true);
 const result=read();
 assert.deepEqual(result,{day:'2034-06-17',observed_at:at(0),total:1,complete:true,truncated:false,
  items:[{id:sub.id,quota_bytes:f.plan.daily_quota_bytes,used_bytes:1200,bypass_bytes:1900,free_time_bytes:300,network_bypass_bytes:1600}],
  collector:{last_seen:at(0),accepted_batches:1,rejected_batches:0,rejected_records:1,unmapped_records:1,ambiguous_records:0}});
 const [directory]=f.ref('/users/directory').items;
 assert.equal(directory.used_bytes,result.items[0].used_bytes);
 assert.equal(directory.quota_bytes,result.items[0].quota_bytes);
 const path='/users/'+sub.id,profile=f.ref(path).tabs.quota,refreshed=f.ref(path+'/quota');
 assert.equal(profile.daily[0].quota_bytes,f.plan.daily_quota_bytes);
 assert.deepEqual(f.ref(path+'/overview').today,profile.daily[0]);
 assert.equal(profile.monthly[0].quota_bytes,undefined);
 const totals=row=>[row.chargeable_bytes,row.bypass_bytes,row.free_time_bytes,row.network_bypass_bytes];
 for(const period of ['daily','monthly']){
  assert.deepEqual(profile[period].map(totals),[[1200,1900,300,1600]]);
  assert.deepEqual(refreshed[period],profile[period]);
 }
 const hours=f.ref(path+'/quota/hourly').items;
 assert.deepEqual(hours.map(row=>[row.hour_utc,...totals(row)]),[
  ['2034-06-17T08:00:00.000Z',0,300,300,0],
  ['2034-06-17T09:00:00.000Z',1200,1600,0,1600]
 ]);
 f.account(sub,'quota-session',{'Acct-Status-Type':'Stop','Acct-Session-Time':60});
 assert.deepEqual(read().items,result.items,'Disconnect must not clear the daily ledger');
 f.advance(12*3600000);
 assert.equal(read().day,'2034-06-18');
 assert.deepEqual(read().items,[zero],'The new policy day begins before UTC midnight');
 f.run('UPDATE plans SET daily_quota_bytes=? WHERE id=?',0,f.plan.id);
 assert.deepEqual(read().items,[{...zero,quota_bytes:0}],'Changing a plan updates the quota on the next poll');
 assert.equal(f.get('SELECT chargeable_bytes FROM daily_usage WHERE subscriber_id=?',sub.id).chargeable_bytes,1200);
});

test('profile quota keeps legacy totals, partial coverage and absent splits distinct in each period',t=>{
 const f=fixture(t),owner=f.reseller(),sub=f.user({reseller_id:owner.reseller_id}),other=f.user();
 const path='/users/'+sub.id+'/quota',day='2034-06-16',month='2034-06',hour=day+'T12:00:00.000Z';
 for(const {id} of [sub,other]){
  f.run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',id,day,40,60);
  f.run('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)',id,month,40);
  f.run('INSERT INTO reference_hourly_usage(subscriber_id,hour_utc,chargeable_bytes,bypass_bytes,dimensions_json,updated_at) VALUES(?,?,?,?,?,?)',id,hour,40,60,'[]',hour);
 }
 const split=(id,free,bypass)=>{
  f.run('INSERT INTO daily_usage_split(subscriber_id,day,free_time_bytes,network_bypass_bytes) VALUES(?,?,?,?)',id,day,free,bypass);
  f.run('INSERT INTO monthly_usage_split(subscriber_id,month,free_time_bytes,network_bypass_bytes) VALUES(?,?,?,?)',id,month,free,bypass);
  f.run('INSERT INTO hourly_usage_split(subscriber_id,hour_utc,free_time_bytes,network_bypass_bytes) VALUES(?,?,?,?)',id,hour,free,bypass);
 };
 const usage=()=>{
  const {daily,monthly}=f.ref(path,owner),hourly=f.ref(path+'/hourly',owner).items;
  return [...daily,...monthly,...hourly].map(row=>[row.chargeable_bytes,row.bypass_bytes,row.free_time_bytes,row.network_bypass_bytes]);
 };
 split(other.id,55,5);
 assert.deepEqual(usage(),[[40,60,null,null],[40,null,null,null],[40,60,null,null]]);
 split(sub.id,10,0);
 assert.deepEqual(usage(),[[40,60,10,0],[40,null,10,0],[40,60,10,0]]);
});

test('quota snapshots project stored user-list permissions and withhold global diagnostics outside full admin',t=>{
 const f=fixture(t),owner=f.reseller(),other=f.reseller(),owned=f.user({reseller_id:owner.reseller_id});
 f.user({reseller_id:other.reseller_id});f.user();
 const reader=f.readonly(owner,['view_users']),denied=f.readonly(owner,['view_dashboard_active']);
 const path='/users/quota-usage',read=actor=>f.ref(path,actor);
 f.run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)',owned.id,'2034-06-16',30,70);
 const before=contents(f.db);
 for(const actor of [owner,reader.actor,{...owner,role:'admin',reseller_id:null},{...reader.actor,read_only:false,role:'admin'}]){
  const capture=watchSql(f.db,()=>read(actor)),snapshot=capture.result;
  assert.deepEqual(snapshot.items,[{id:owned.id,quota_bytes:f.plan.daily_quota_bytes,used_bytes:30,bypass_bytes:70,free_time_bytes:null,network_bypass_bytes:null}]);
  assert.equal(snapshot.total,1);
  assert.ok(!Object.hasOwn(snapshot,'collector'));
  assert.ok(capture.queries.every(sql=>!sql.includes('collector_stats')));
 }
 assert.equal(read(f.admin).total,3);
 assert.deepEqual(contents(f.db),before);
 f.run('INSERT INTO daily_usage_split(subscriber_id,day,free_time_bytes,network_bypass_bytes) VALUES(?,?,?,?)',owned.id,'2034-06-16',0,70);
 assert.deepEqual(read(owner).items,[{id:owned.id,quota_bytes:f.plan.daily_quota_bytes,used_bytes:30,bypass_bytes:70,free_time_bytes:0,network_bypass_bytes:70}]);
 assert.throws(()=>read({...denied.actor,permissions:['view_users']}),{status:403});
 assert.throws(()=>read(null),{status:401});
 assert.throws(()=>f.ref(path,f.admin,{reseller_id:owner.reseller_id}),{status:400});
 assert.throws(()=>f.write(path,{}),{status:405});
 const payload=JSON.parse(f.get('SELECT payload_json FROM reference_resources WHERE id=?',reader.group.id).payload_json);
 payload.permissions=[];
 f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify(payload),reader.group.id);
 assert.throws(()=>read(reader.actor),{status:403});
});

test('subscriber uptime advances from accounting without a watch, resets on reconnect and stops at expiry',t=>{
 const f=fixture(t),sub=f.user(),read=()=>f.ref('/users/online-traffic',f.admin,{watch:''});
 const check=(seconds,remaining)=>{
  const snapshot=read();
  assert.equal(snapshot.observed_at,new Date(f.now()).toISOString());
  assert.equal(snapshot.items.length,1);
  const [item]=snapshot.items;
  assert.equal(item.uptime_seconds,seconds);
  assert.equal(item.uptime_valid_for_ms,remaining);
  assert.equal(item.download_bps,null);
  assert.equal(item.upload_bps,null);
  assert.ok(!JSON.stringify(snapshot).includes('internal-session'));
 };
 f.account(sub,'internal-session');
 check(0,180000);
 const before=contents(f.db);
 f.advance(999);check(0,179001);
 f.advance(1);check(1,179000);
 f.advance(59000);check(60,120000);
 assert.deepEqual(contents(f.db),before);
 f.account(sub,'internal-session',{'Acct-Status-Type':'Interim-Update','Acct-Session-Time':58});
 check(58,180000);
 f.advance(2800);check(60,177200);
 f.account(sub,'internal-session',{'Acct-Status-Type':'Stop','Acct-Session-Time':61});
 assert.equal(read().total,0);
 f.account(sub,'internal-session-new');
 check(0,180000);
 f.advance(179999);check(179,1);
 f.advance(1);assert.equal(read().total,0);
});

test('missing elapsed time uses the valid start, with no projection from an invalid or future clock',t=>{
 const f=fixture(t),sub=f.user();
 f.account(sub,'no-elapsed',{'Acct-Session-Time':null});
 f.advance(30400);
 f.account(sub,'no-elapsed',{'Acct-Status-Type':'Interim-Update','Acct-Session-Time':null,'Acct-Input-Octets':5});
 f.advance(700);
 const [row]=f.ref().items;
 assert.equal(row.uptime_seconds,31);
 assert.equal(row.uptime_valid_for_ms,179300);
 const at=f.now(),stamp=ms=>new Date(at+ms).toISOString();
 for(const last_seen of [stamp(1),stamp(-180000),'invalid']){
  assert.deepEqual(uptimeSnapshot({last_seen,session_time:500},at),{uptime_seconds:0,uptime_valid_for_ms:0});
 }
 for(const started_at of [stamp(1),stamp(-100),'invalid',null]){
  assert.deepEqual(uptimeSnapshot({last_seen:stamp(-1234),started_at},at),{uptime_seconds:1,uptime_valid_for_ms:178766});
 }
});

test('actual accounting gives subscriber-perspective interval rates, first-sample unknown and measured idle zero',t=>{
 const f=fixture(t),sub=f.user();f.account(sub,'first');let row=f.s.listSubscribers(f.admin)[0];assert.equal(row.online,true);assert.equal(row.download_bps,null);assert.equal(row.traffic.status,'unavailable');
 f.advance(60000);f.account(sub,'first',{'Acct-Status-Type':'Interim-Update','Acct-Session-Time':60,'Acct-Input-Octets':6000,'Acct-Output-Octets':60000});
 row=f.s.listSubscribers(f.admin)[0];assert.equal(row.upload_bps,800);assert.equal(row.download_bps,8000);assert.equal(row.traffic.status,'measured');assert.equal(row.traffic.complete,true);assert.equal(row.traffic.observed_at,new Date(f.now()).toISOString());assert.equal(row.traffic.interval_seconds_min,60);assert.equal(row.traffic.interval_seconds_max,60);
 assert.deepEqual(f.ref().items[0].traffic,row.traffic);assert.equal(f.ref('/users/export').items[0].download_bps,8000);
 f.advance(60000);f.account(sub,'first',{'Acct-Status-Type':'Interim-Update','Acct-Session-Time':120,'Acct-Input-Octets':6000,'Acct-Output-Octets':60000});row=f.ref().items[0];assert.equal(row.download_bps,0);assert.equal(row.upload_bps,0);assert.equal(row.traffic.status,'measured');assert.equal(f.get('SELECT COUNT(*) n FROM daily_usage').n,0,'Accounting rate reads and measurements never charge flow quota');
});

test('simultaneous-session totals require every active latest interval and never show a partial sum',t=>{
 const f=fixture(t),sub=f.user();f.measured(sub,'one',{up:600,down:6000,elapsed:60,at:f.now()-20000});f.measured(sub,'two',{up:300,down:9000,elapsed:30,at:f.now()-10000});
 let row=f.ref().items[0];assert.equal(row.download_bps,3200);assert.equal(row.upload_bps,160);assert.equal(row.traffic.active_sessions,2);assert.equal(row.traffic.measured_sessions,2);assert.equal(row.traffic.observed_at,new Date(f.now()-20000).toISOString());assert.equal(row.traffic.interval_seconds_min,30);assert.equal(row.traffic.interval_seconds_max,60);
 f.account(sub,'waiting');row=f.ref().items[0];assert.equal(row.download_bps,null);assert.equal(row.upload_bps,null);assert.equal(row.traffic.status,'partial');assert.equal(row.traffic.complete,false);assert.equal(row.traffic.active_sessions,3);assert.equal(row.traffic.measured_sessions,2);
 f.advance(1000);f.account(sub,'waiting',{'Acct-Status-Type':'Stop','Acct-Session-Time':1});assert.equal(f.ref().items[0].download_bps,3200);
});

test('simultaneous accounting from a different login cannot replace a local IP or add to its rate',t=>{
 const f=fixture(t),sub=f.user();
 f.measured(sub,'local');
 f.advance(1000);
 const other={'User-Name':sub.username,'NAS-IP-Address':f.nas.ip,'Acct-Session-Id':'unverified','Framed-IP-Address':'100.64.31.3'};
 f.s.accounting({...other,'Acct-Status-Type':'Start'});
 f.advance(10000);
 f.s.accounting({...other,'Acct-Status-Type':'Interim-Update','Acct-Session-Time':10,'Acct-Input-Octets':50000,'Acct-Output-Octets':90000});
 assert.equal(f.get('SELECT count(*) n FROM sessions WHERE subscriber_id=?',sub.id).n,2);
 const row=f.s.displaySubscribers(f.admin)[0];
 assert.equal(row.framed_ip,'100.64.31.2');
 assert.equal(row.traffic.active_sessions,1);
 assert.equal(row.download_bps,8000);assert.equal(row.upload_bps,800);
 assert.deepEqual(f.ref().items[0].traffic,row.traffic);
 f.account(sub,'local',{'Acct-Status-Type':'Stop','Acct-Session-Time':71});
 assert.equal(f.ref().total,0);
 assert.equal(f.s.displaySubscribers(f.admin)[0].online,false);
});

test('stale, future, reset, missing and long latest samples stay unknown without older-good fallback',t=>{
 const f=fixture(t),cases=[];
 for(const[kind,elapsed,age]of[['stale',60,180000],['future',60,-1],['long',181,0],['boundary',180,0]]){const sub=f.user();f.measured(sub,kind,{elapsed,at:f.now()-age});cases.push([sub,kind]);}
 // Isolate the stale rate sample from session freshness. Old accounting by
 // itself now correctly leaves the session offline.
 assert.equal(f.ref().items.some(row=>row.id===cases[0][0].id),false);
 f.run('UPDATE sessions SET last_seen=? WHERE acct_session_id=?',new Date(f.now()).toISOString(),'stale');
 for(const kind of['reset','missing','zero-interval']){const sub=f.user();f.measured(sub,kind,{at:f.now()-60000});f.account(sub,kind,{'Acct-Status-Type':'Interim-Update','Acct-Session-Time':120,'Acct-Input-Octets':12000,'Acct-Output-Octets':120000});const session=f.get('SELECT id FROM sessions WHERE acct_session_id=?',kind);
  if(kind==='reset')f.run('UPDATE reference_accounting_samples SET counter_reset=1,upload_bps=NULL,download_bps=NULL WHERE id=(SELECT MAX(id) FROM reference_accounting_samples WHERE session_id=?)',session.id);
  if(kind==='missing')f.run('DELETE FROM reference_accounting_samples WHERE session_id=?',session.id);
  if(kind==='zero-interval')f.run('UPDATE reference_accounting_samples SET elapsed_seconds=0 WHERE id=(SELECT MAX(id) FROM reference_accounting_samples WHERE session_id=?)',session.id);cases.push([sub,kind]);
 }
 const result=f.ref();for(const[sub,kind]of cases){const row=result.items.find(row=>row.id===sub.id);assert.ok(row.online);assert.equal(row.traffic.status,kind==='boundary'?'measured':'unavailable',kind);assert.equal(row.traffic.complete,kind==='boundary',kind);if(kind!=='boundary'){assert.equal(row.download_bps,null,kind);assert.equal(row.upload_bps,null,kind);}}
});

test('ended sessions, retired NAS and exact stale/future session boundaries never contribute online membership or rates',t=>{
 const f=fixture(t),active=f.user(),ended=f.user(),stale=f.user(),future=f.user(),retired=f.user();
 const oldNas=f.s.createNas(f.admin,{name:'Synthetic retired traffic NAS',ip:'2001:db8::31',exporter_ip:'2001:db8::32',secret:'SyntheticOtherRadius!123'});
 for(const[sub,name]of[[active,'active'],[ended,'ended'],[stale,'stale'],[future,'future']])f.measured(sub,name);
 f.measured(retired,'retired',{edge:oldNas});const history={...f.get('SELECT * FROM sessions WHERE acct_session_id=?','retired')};
 f.run('UPDATE sessions SET ended_at=? WHERE acct_session_id=?',new Date(f.now()).toISOString(),'ended');f.run('UPDATE sessions SET last_seen=? WHERE acct_session_id=?',new Date(f.now()-180000).toISOString(),'stale');f.run('UPDATE sessions SET last_seen=? WHERE acct_session_id=?',new Date(f.now()+1).toISOString(),'future');f.run('UPDATE nas SET deleted_at=? WHERE id=?',new Date(f.now()).toISOString(),oldNas.id);
 assert.deepEqual(f.ref().items.map(row=>row.id),[active.id]);for(const sub of[ended,stale,future,retired]){const row=f.s.listSubscribers(f.admin,Date.now(),sub.id)[0];assert.equal(row.online,false);assert.equal(row.download_bps,null);assert.equal(row.traffic.status,'offline');}
 const replacement=f.s.createNas(f.admin,{name:'Synthetic replacement traffic NAS',ip:oldNas.ip,exporter_ip:oldNas.exporter_ip,secret:'SyntheticReplacementRadius!123'});assert.notEqual(replacement.id,oldNas.id);f.account(retired,'retired',{},f.now(),replacement);
 const fresh=f.ref().items.find(row=>row.id===retired.id);assert.equal(fresh.traffic.active_sessions,1);assert.equal(fresh.download_bps,null);assert.equal(fresh.traffic.status,'unavailable');assert.deepEqual({...f.get('SELECT * FROM sessions WHERE id=?',history.id)},history);
});

test('online membership preserves reseller scope, profile eligibility types and immutable business/history data',t=>{
 const f=fixture(t),first=f.reseller(),second=f.reseller(),owned=f.user({reseller_id:first.reseller_id}),foreign=f.user({reseller_id:second.reseller_id}),direct=f.user();for(const[sub,name]of[[owned,'owned'],[foreign,'foreign'],[direct,'direct']])f.measured(sub,name);
 f.run('INSERT INTO reference_subscriber_profiles(subscriber_id,settings_json,revision,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,?)',owned.id,JSON.stringify({line_type:'fiber',note:'Synthetic metadata must not be projected'}),1,new Date(f.now()).toISOString(),new Date(f.now()).toISOString(),new Date(f.now()).toISOString());
 const before=contents(f.db),schema=f.get('PRAGMA user_version').user_version;const own=f.ref('/users/online-traffic',first);assert.equal(own.total,1);assert.equal(own.items[0].id,owned.id);assert.equal(own.items[0].line_type,'fiber');assert.equal(own.items[0].archived,true);assert.equal(own.complete,true);assert.equal(own.truncated,false);assert.equal(own.membership,'fresh_active_sessions');assert.equal(own.poll_min_interval_seconds,10);
 assert.deepEqual(Object.keys(own.items[0]).sort(),['archived','download_bps','id','line_type','online','traffic','upload_bps','uptime_seconds','uptime_valid_for_ms']);assert.equal(JSON.stringify(own).includes('Synthetic metadata'),false);assert.equal(JSON.stringify(own).includes(foreign.id),false);
 assert.deepEqual(f.ref('/users/online-traffic',{...first,role:'admin',reseller_id:null}).items.map(row=>row.id),[owned.id]);assert.equal(f.ref().total,3);assert.ok(f.ref().items.filter(row=>row.id!==owned.id).every(row=>row.line_type==='none'&&row.archived===false));
 f.s.listSubscribers(first);f.ref('/users/export',first);assert.deepEqual(contents(f.db),before);assert.equal(schema,26);assert.equal(f.get('PRAGMA user_version').user_version,26);
});

test('watch keeps complete membership, skips sample lookups when empty and returns only selected authorized rates',t=>{
 const f=fixture(t),owner=f.reseller(),a=f.user({reseller_id:owner.reseller_id}),b=f.user({reseller_id:owner.reseller_id}),other=f.user();
 f.measured(a,'a1');f.measured(a,'a2');f.measured(b,'b');f.measured(other,'other');
 const readonly=f.readonly(owner,['view_users']).actor,read=(watch,actor=owner)=>f.ref('/users/online-traffic',actor,{watch});
 const before=contents(f.db),empty=watchSql(f.db,()=>read(''));
 assert.equal(empty.result.complete,true);assert.equal(empty.result.total,2);
 assert.ok(empty.queries.every(sql=>!sql.includes('reference_accounting_samples')));
 for(const row of empty.result.items){
  assert.equal(row.online,true);assert.equal(row.download_bps,null);assert.equal(row.upload_bps,null);
  assert.equal(row.traffic.status,'unavailable');assert.equal(row.traffic.complete,false);
  for(const key of ['measured_sessions','observed_at','interval_seconds_min','interval_seconds_max'])assert.equal(row.traffic[key],null);
 }
 const partial=read([other.id,a.id].join(','));
 assert.equal(partial.total,2);assert.equal(JSON.stringify(partial).includes(other.id),false);
 assert.equal(partial.items.find(row=>row.id===a.id).download_bps,16000);
 assert.equal(partial.items.find(row=>row.id===b.id).download_bps,null);
 assert.deepEqual(read([a.id,b.id].join(',')),f.ref('/users/online-traffic',owner));
 assert.deepEqual(read(other.id),empty.result);
 const restricted=watchSql(f.db,()=>read(a.id,readonly));
 assert.ok(restricted.queries.every(sql=>!sql.includes('reference_accounting_samples')));
 assert.ok(restricted.result.items.every(row=>row.download_bps===null&&row.traffic.status==='restricted'));
 assert.deepEqual(contents(f.db),before);
});

test('NAS frames can supply live rates only while local accounting is current, independent of watch selection',t=>{
 let demand=0,frame={configured:false,items:[]};
 const f=fixture(t,{snapshot:()=>frame,demand:()=>demand++,invalidate:()=>{}}),a=f.user(),b=f.user();
 f.account(a,'old');f.advance(21600000);f.account(b,'fresh');
 const observed_at=new Date(f.now()).toISOString();
 frame={configured:true,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',host:f.nas.ip,items:[[a,'old'],[b,'fresh']].map(([sub,sid])=>({username:sub.username,sid,observed_at,interval_seconds:1,download_bps:9000,upload_bps:600}))};
 const read=watch=>f.ref('/users/online-traffic',f.admin,{watch}),empty=read('');
 assert.equal(demand,1);assert.deepEqual(empty.items.map(row=>row.id),[b.id]);
 assert.ok(empty.items.every(row=>row.online&&row.presence_source===undefined&&row.download_bps===null&&row.traffic.observed_at===null));
 const selected=read(a.id);
 assert.deepEqual(selected.items.map(row=>row.id),[b.id]);
 assert.equal(selected.items[0].upload_bps,null);
 const fresh=read(b.id).items[0];
 assert.equal(fresh.download_bps,9000);assert.equal(fresh.upload_bps,600);
 f.advance(4000);
 const afterExpiry=read(b.id);
 assert.deepEqual(afterExpiry.items.map(row=>row.id),[b.id]);
 assert.equal(afterExpiry.items[0].online,true);
 assert.equal(afterExpiry.items[0].download_bps,null);
 f.advance(176000);
 frame.observed_at=new Date(f.now()).toISOString();
 for(const row of frame.items)row.observed_at=frame.observed_at;
 assert.equal(read(b.id).total,0,'A new NAS sample cannot extend stale accounting');
});

test('traffic watch lists enforce ID syntax, unique selections, count and total length bounds',t=>{
 const f=fixture(t),read=watch=>f.ref('/users/online-traffic',f.admin,{watch});
 const ids=Array.from({length:100},(_,i)=>String(i).padStart(59,'x'));
 ids[0]+='a';const atLimit=ids.join(',');assert.equal(atLimit.length,6000);
 assert.doesNotThrow(()=>read(atLimit));
 for(const invalid of[atLimit+'x',Array.from({length:101},(_,i)=>String(i)).join(','),'x'.repeat(129),',one','a,,b','two,','a,a','a,b!','a, b',null,[],true,undefined])assert.throws(()=>read(invalid),{status:400});
});

test('readonly graph visibility uses current stored grants and cannot be forged or retained after revocation',t=>{
 const f=fixture(t),owner=f.reseller(),sub=f.user({reseller_id:owner.reseller_id});f.measured(sub,'readonly');const reader=f.readonly(owner,['view_users']);
 let capture=watchSql(f.db,()=>f.ref('/users/online-traffic',{...reader.actor,permissions:['view_users','view_user_graph'],read_only:false}));let row=capture.result.items[0];assert.equal(row.online,true);assert.equal(row.traffic.status,'restricted');assert.equal(row.download_bps,null);assert.equal(row.upload_bps,null);assert.equal(row.traffic.observed_at,null);assert.equal(row.traffic.measured_sessions,null);assert.equal(row.traffic.interval_seconds_max,null);assert.ok(capture.queries.every(sql=>!sql.includes('reference_accounting_samples')));
 assert.equal(f.s.listSubscribers(reader.actor)[0].traffic.status,'restricted');assert.equal(f.ref('/users/export',reader.actor).items[0].traffic.status,'restricted');
 const payload=JSON.parse(f.get('SELECT payload_json FROM reference_resources WHERE id=?',reader.group.id).payload_json);payload.permissions.push('view_user_graph');f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify(payload),reader.group.id);assert.equal(f.ref('/users/online-traffic',reader.actor).items[0].download_bps,8000);
 payload.permissions=['view_users'];f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify(payload),reader.group.id);assert.equal(f.ref('/users/online-traffic',{...reader.actor,permissions:['view_users','view_user_graph']}).items[0].traffic.status,'restricted');
 const dashboard=f.readonly(owner,['view_dashboard_active']);assert.throws(()=>f.ref('/users/online-traffic',dashboard.actor),{status:403});assert.throws(()=>f.s.overview(dashboard.actor),{status:403},'Existing dashboard-only core view_users dependency remains unchanged');
 assert.throws(()=>f.ref('/users/online-traffic',null),{status:401});
});

test('lightweight polls read one indexed latest-sample batch without financial work, including 3,000 active users',t=>{
 const f=fixture(t),sub=f.user();f.measured(sub,'template');const original=f.get('SELECT * FROM subscribers WHERE id=?',sub.id),at=new Date(f.now()).toISOString();
 const addSub=f.db.prepare('INSERT INTO subscribers(id,name,username,secret,plan_id,status,created_at) VALUES(?,?,?,?,?,?,?)'),addSession=f.db.prepare('INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,started_at,last_seen,last_event) VALUES(?,?,?,?,?,?,?)'),addSample=f.db.prepare('INSERT INTO reference_accounting_samples(subscriber_id,session_id,observed_at,input_bytes,output_bytes,session_time,elapsed_seconds,upload_bps,download_bps,counter_reset) VALUES(?,?,?,?,?,?,?,?,?,?)');
 const admit=f.db.prepare('INSERT INTO accounting_admissions(session_id,reply_id) VALUES(?,?)');
 f.db.exec('BEGIN');try{for(let number=1;number<3000;number++){const id='bulk-user-'+number,session='bulk-session-'+number;addSub.run(id,'Synthetic bulk user',id,original.secret,f.plan.id,'active',at);addSession.run(session,f.nas.id,session,id,at,at,at);admit.run(session,'bulk-accept-'+number);addSample.run(id,session,at,6000,60000,60,60,800,8000,0);}f.db.exec('COMMIT');}catch(error){f.db.exec('ROLLBACK');throw error;}
 const usage=watchSql(f.db,()=>f.ref('/users/quota-usage'));
 assert.equal(usage.result.total,3000);assert.ok(usage.result.items.every(row=>row.quota_bytes===f.plan.daily_quota_bytes&&row.used_bytes===0&&row.bypass_bytes===0&&row.free_time_bytes===null&&row.network_bypass_bytes===null));
 assert.equal(usage.queries.filter(sql=>sql.includes('daily_usage')).length,1);
 assert.equal(usage.queries.filter(sql=>/(?:FROM|JOIN) plans\b/i.test(sql)).length,1);
 assert.match(usage.queries.find(sql=>sql.includes('daily_usage')),/JOIN plans p ON p\.id=s\.plan_id/);
 const usagePlan=f.db.prepare('EXPLAIN QUERY PLAN '+usage.queries.find(sql=>sql.includes('daily_usage'))).all(usage.result.day);
 assert.ok(usagePlan.some(row=>/SEARCH split USING .*(?:INDEX|PRIMARY KEY).*subscriber_id=\? AND day=\?/.test(row.detail)),'Usage breakdown uses a single indexed subscriber/day join');
 assert.ok(usage.queries.every(sql=>!/(?:FROM|JOIN) (?:sessions|nas|reference_accounting_samples|invoices|payments|reference_wallet_\w+)/i.test(sql)));
 const capture=watchSql(f.db,()=>f.ref());assert.equal(capture.result.total,3000);assert.ok(capture.result.items.every(row=>row.download_bps===8000&&row.upload_bps===800));
 assert.equal(capture.queries.filter(sql=>sql.includes('FROM sessions t')).length,1);assert.equal(capture.queries.filter(sql=>sql.includes('reference_accounting_samples')).length,1);assert.ok(capture.queries.every(sql=>!/(?:FROM|JOIN) (?:invoices|payments|plans|daily_usage|reference_wallet_\w+)/i.test(sql)));
 const query=capture.queries.find(sql=>sql.includes('FROM sessions t')),plan=f.db.prepare('EXPLAIN QUERY PLAN '+query).all(new Date(f.now()-180000).toISOString(),at);assert.ok(plan.some(row=>row.detail.includes('reference_accounting_samples_session')),'Latest sample uses the existing per-session index');
});

test('strict poll filters/methods and active-session bound fail closed instead of publishing incomplete membership',t=>{
 const f=fixture(t);for(const query of[{ids:'arbitrary'},{line_type:'fiber'},{page:'1'}])assert.throws(()=>f.ref('/users/online-traffic',f.admin,query),{status:400});assert.throws(()=>f.s.referenceRequest({actor:f.admin,method:'POST',path:'/users/online-traffic',query:{},body:{}}),{status:405});
 let sql;const telemetry=createReferenceTelemetry({db:f.db,service:f.s,trafficActor:()=>f.admin,all:query=>{sql=query;return Array(100001).fill({id:'synthetic-too-many'});}});assert.throws(()=>telemetry.currentTraffic(f.admin),{status:413});assert.match(sql,/LIMIT 100001$/);
 const trusted=createReferenceTelemetry({db:f.db,service:f.s,trafficActor:()=>null});assert.doesNotThrow(()=>trusted.currentTraffic({id:'synthetic-internal-job',role:'admin',reseller_id:null}));
});

test('live owner display matches exact sessions and never creates accounting or policy authority',async t=>{
 const frame={configured:true,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',host:'127.0.0.2',items:[]};
 const source={local:new Map(),radius:new Map()};
 let calls=0;
 const client={snapshot:()=>frame,currentSnapshot:async()=>frame,demand(){},async sources(){calls++;return [source];}};
 const f=fixture(t,client),partner=f.reseller(),sub=f.user({reseller_id:partner.reseller_id}),other=f.user();
 const live={username:sub.username,sid:'test01',ip:'100.64.31.2',instance:1,observed_at:new Date(f.now()).toISOString(),download_bps:150,upload_bps:10,interval_seconds:1};
 frame.observed_at=live.observed_at;frame.items=[live];
 const route={username:sub.username,ip:live.ip,owner:'192.0.2.18'};
 source.radius.set(live.sid,route);
 const online=actor=>f.ref('/users/directory',actor,{status:'online'}).items;
 const before=contents(f.db);
 await Promise.all([f.s.preparePresence(),f.s.preparePresence()]);
 assert.equal(calls,1);
 assert.equal(online()[0].id,sub.id);
 assert.equal(online(partner).length,1);
 assert.equal(f.ref('/overview').metrics.online,1);
 assert.equal(f.ref('/overview').metrics.verified_owner_online,1);
 assert.equal(f.ref('/users/directory',f.admin,{status:'offline'}).total,0);
 const ui=await import('../public/online-traffic.js');
 const poll=ui.validateOnlineTrafficSnapshot(f.ref());
 assert.equal(poll.items[0].presence_source,'verified_owner');
 assert.equal(ui.localOnlineRow(poll.items[0]).online,true);
 assert.equal(ui.expireNasPresence(poll.items,{now:f.now()+4001})[0].online,false);
 assert.equal(f.s.listSubscribers(f.admin).some(r=>r.online),false);
 assert.deepEqual(contents(f.db),before);
 for(const patch of [{owner:'192.0.2.10'},{username:other.username},{ip:'100.64.31.3'}]){
  source.radius.set(live.sid,{...route,...patch});assert.equal(online().length,0);
 }
 source.radius.set(live.sid,route);
 source.local.set(live.sid,live.username);assert.equal(online().length,0);source.local.clear();
 frame.items.push({...live});assert.equal(online().length,0);frame.items.pop();
 live.instance=2;assert.equal(online().length,0);live.instance=1;
 live.sid='wrong';assert.equal(online().length,0);live.sid='test01';
 f.advance(4000);assert.equal(online().length,0);
 f.account(sub,live.sid);
 assert.equal(online().length,1);
 f.advance(181000);assert.equal(online().length,0);
 frame.observed_at=live.observed_at=new Date(f.now()).toISOString();
 await f.s.preparePresence();
 assert.equal(online().length,1);
 assert.equal(f.ref().items[0].accounting_fresh,false);
 frame.status='stale';assert.equal(online().length,0);
});

test('a warm dashboard can read during a slow owner refresh but expired proof cannot be reused',async()=>{
 const {createPresenceReader}=await import('../src/verified-presence.mjs');
 let now=Date.now(),finish,calls=0;
 const snapshot=()=>({configured:true,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',host:'192.0.2.1',
  observed_at:new Date(now).toISOString(),items:[]});
 const reader=createPresenceReader({snapshot,currentSnapshot:snapshot,demand(){},
  sources(){return ++calls===1?[]:new Promise(resolve=>{finish=resolve;});}},
  {clock:()=>now,addresses:async()=>new Set()});
 await reader.prepare();
 now+=2100;
 await reader.prepare();
 assert.equal(calls,2);
 assert.ok(reader.read(snapshot(),now));
 now+=1900;
 assert.equal(reader.read(snapshot(),now),null);
 finish([]);
 await reader.prepare();
 assert.ok(reader.read(snapshot(),now));
});

test('complete live ownership supersedes an old open session only for display',async t=>{
 const source={local:new Map(),radius:new Map()};
 const frame={configured:true,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',host:'127.0.0.2',instances_ok:38,items:[]};
 const client={snapshot:()=>frame,currentSnapshot:async()=>frame,demand(){},sources:async()=>[source]};
 const f=fixture(t,client),user=f.user();
 f.measured(user,'previous');
 const observed_at=frame.observed_at=new Date(f.now()).toISOString();
 const live={instance:1,username:user.username,ip:'100.64.31.3',sid:'replacement',observed_at,download_bps:777,upload_bps:22,interval_seconds:1};
 frame.items.push(live);
 source.radius.set(live.sid,{ip:live.ip,username:user.username,owner:'192.0.2.18'});
 const before=contents(f.db);
 await f.s.preparePresence();
 const item=f.ref().items[0];
 assert.equal(item.download_bps,777);assert.equal(item.upload_bps,22);
 assert.equal(item.presence_source,'verified_owner');
 assert.equal(item.uptime_seconds,undefined,'never inherit the previous session clock');
 frame.instances_ok=37;
 assert.equal(f.ref().items[0].download_bps,null,'partial inventory cannot discard an open session');
 frame.instances_ok=38;live.ip='100.64.31.4';
 assert.equal(f.ref().items[0].download_bps,null);
 assert.deepEqual(contents(f.db),before);
});
