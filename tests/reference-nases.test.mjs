import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {expiredPoolCIDR} from '../src/expired-pool.mjs';

const key='ac'.repeat(32),adminPassword='ReferenceNasesSyntheticPassword!123';
const revisions=row=>({revision:row.revision,metadata_revision:row.metadata_revision});
function fixture(t,{clock='2030-06-15T12:00:00.000Z'}={}) {
  let time=Date.parse(clock);t.mock.method(Date,'now',()=>time);
  const s=createService({encryptionKey:key,timezone:'UTC',adminEmail:'reference-nases-admin',adminPassword,flowCollectorPort:29999});t.after(()=>s.close());
  const actor=s.login('reference-nases-admin',adminPassword).actor;
  const plan=s.createPlan(actor,{name:'Synthetic NAS plan',price_cents:1500,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const nas=s.createNas(actor,{name:'Existing access server',ip:'192.0.2.201',exporter_ip:'192.0.2.201',coa_port:3799,rate_profile:'filter-id',secret:'LegacySyntheticRadiusSecret!'});
  const request=(path,method='GET',body={},who=actor,query={})=>s.referenceRequest({actor:who,method,path,body,query});
  const get=(sql,...args)=>{const row=s.db.prepare(sql).get(...args);return row?{...row}:row;};
  const all=(sql,...args)=>s.db.prepare(sql).all(...args).map(row=>({...row}));
  const detail=id=>request('/nases/'+id).data;
  const update=(id,body)=>request('/nases/'+id,'PATCH',{...revisions(detail(id)),...body}).data;
  function paidUser(username='synthetic-nases-user') {
    const sub=s.createSubscriber(actor,{name:'Synthetic NAS subscriber',username,password:'SyntheticPPPPassword!123',plan_id:plan.id});
    const invoice=s.listInvoices(actor).find(row=>row.subscriber_id===sub.id);s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'SYNTHETIC-NASES-'+randomUUID()});return sub;
  }
  function session(sub,id='synthetic-nases-session',device=nas,address='100.64.201.2') {s.accounting({'NAS-IP-Address':device.ip,'User-Name':sub.username,'Acct-Session-Id':id,'Acct-Status-Type':'Start','Framed-IP-Address':address,'Event-Timestamp':new Date(time-20000).toISOString()});return address;}
  function flow(bytes,{device=nas,address='100.64.201.2',remote='203.0.113.12',batch='synthetic-nases-'+randomUUID()}={}) {return s.ingestFlow({exporter_ip:device.exporter_ip,batch_id:batch,records:[{src:remote,dst:address,bytes,started_at:new Date(time-1000).toISOString(),ended_at:new Date(time).toISOString()}]});}
  return{s,actor,plan,nas,request,get,all,detail,update,paidUser,session,flow,now:()=>time,advance:ms=>time+=ms};
}
const history=f=>Object.fromEntries(['invoices','payments','daily_usage','policy_monthly_usage','reference_hourly_usage'].map(name=>[name,f.all(`SELECT * FROM ${name} ORDER BY rowid`)]));

test('Reference NAS reads are seed-free, preserve the schema and expose unknown existing types without credentials',t=>{
  const f=fixture(t),before=f.all('SELECT * FROM nas'),audits=f.get('SELECT COUNT(*) n FROM audit').n;
  assert.equal(f.get('PRAGMA user_version').user_version,25);
  const list=f.request('/nases').data,row=list.items[0];
  assert.deepEqual(list.summary,{nases:1,online_sessions:0,mikrotik:0,linux:0,unknown:1,counters_on:1});
  assert.equal(row.type,null);assert.equal(row.metadata_revision,0);assert.equal(row.counters_enabled,true);assert.equal(row.has_secret,true);assert.equal(row.has_api_password,false);assert.equal(row.can_delete,true);
  assert.equal(row.expired_pool_cidr,'');
  assert.equal(list.collector.port,29999);assert.equal(list.collector.target,null);assert.deepEqual(list.collector.versions,[5,7,9,'IPFIX']);
  assert.equal(list.capabilities.remote_api,false);assert.equal(list.capabilities.ip_accounting,false);assert.equal(list.capabilities.device_telemetry,false);
  assert.deepEqual(f.detail(f.nas.id),row);assert.equal(f.get("SELECT COUNT(*) n FROM reference_settings WHERE section LIKE 'nas:%'").n,0);
  assert.equal(f.get("SELECT COUNT(*) n FROM reference_settings WHERE section LIKE 'nas-expired-pool:%'").n,0);
  assert.deepEqual(f.all('SELECT * FROM nas'),before);assert.equal(f.get('SELECT COUNT(*) n FROM audit').n,audits);
  for(const value of ['LegacySyntheticRadiusSecret!',before[0].secret])assert.equal(JSON.stringify(list).includes(value),false);
});

test('expired pool settings are per NAS, canonical, and guarded by the NAS metadata revision',t=>{
  const f=fixture(t),create={name:'Synthetic expired-pool NAS',ip:'192.0.2.208',exporter_ip:'192.0.2.208',secret:crypto.randomUUID(),type:'linux'};
  const created=f.request('/nases','POST',{...create,expired_pool_cidr:'100.100.1.17/22'}).data.nas;
  const setting='nas-expired-pool:'+created.id;
  assert.equal(created.expired_pool_cidr,'100.100.0.0/22');
  assert.equal(f.detail(f.nas.id).expired_pool_cidr,'');
  assert.equal(f.request('/nases').data.items.find(row=>row.id===created.id).expired_pool_cidr,created.expired_pool_cidr);
  assert.deepEqual(JSON.parse(f.get('SELECT payload_json FROM reference_settings WHERE section=?',setting).payload_json),{expired_pool_cidr:'100.100.0.0/22'});
  assert.equal(Object.hasOwn(JSON.parse(f.get('SELECT payload_json FROM reference_settings WHERE section=?','nas:'+created.id).payload_json),'expired_pool_cidr'),false);
  assert.equal(expiredPoolCIDR(f.get,created.id),'100.100.0.0/22');

  const modified=f.update(created.id,{expired_pool_cidr:'100.100.4.8/22'});
  assert.equal(modified.sync_required,false);
  assert.equal(modified.nas.revision,created.revision);
  assert.equal(modified.nas.metadata_revision,created.metadata_revision+1);
  assert.equal(modified.nas.expired_pool_cidr,'100.100.4.0/22');
  assert.throws(()=>f.request('/nases/'+created.id,'PATCH',{...revisions(created),expired_pool_cidr:''}),{status:409});
  const unrelated=f.update(created.id,{api_port:8729}).nas;
  assert.equal(unrelated.expired_pool_cidr,modified.nas.expired_pool_cidr);

  for(const invalid of [null,1,'100.100.0.5','100.100.0.5/0','100.100.0.5/33','100.100.0.5/022','100.100.256.1/24','2001:db8::/64']){
    assert.throws(()=>f.update(created.id,{expired_pool_cidr:invalid,name:'Invalid edit'}),{status:400});
  }
  assert.deepEqual(f.detail(created.id),unrelated);
  assert.equal(f.update(created.id,{expired_pool_cidr:''}).nas.expired_pool_cidr,'');
  assert.equal(expiredPoolCIDR(f.get,created.id),'');
  assert.equal(f.get('SELECT payload_json FROM reference_settings WHERE section=?',setting),undefined);
});

test('an invalid saved expired pool disables eligibility without altering ordinary NAS metadata',t=>{
  const f=fixture(t),original=f.detail(f.nas.id);
  const insert=f.s.db.prepare('INSERT INTO reference_settings VALUES(?,?,?,?,?)');
  insert.run('nas-expired-pool:'+f.nas.id,JSON.stringify({expired_pool_cidr:'100.100.0.0/0'}),'{}',1,new Date(f.now()).toISOString());
  assert.equal(expiredPoolCIDR(f.get,f.nas.id),'');
  assert.deepEqual(f.detail(f.nas.id),original);
});

test('combined native/metadata changes preserve exact blank credentials, shaper choice and identity',t=>{
  const f=fixture(t),raw=f.get('SELECT * FROM nas WHERE id=?',f.nas.id);
  const changed=f.update(f.nas.id,{type:'mikrotik',api_user:'api-operator',api_password:'  Synthetic API password spaces  ',api_port:18728,counters_enabled:false,name:'Renamed access server',secret:''});
  assert.equal(changed.sync_required,true);assert.equal(changed.nas.id,f.nas.id);assert.equal(changed.nas.created_at,f.nas.created_at);assert.equal(changed.nas.rate_profile,'filter-id');assert.equal(changed.nas.has_api_password,true);assert.equal(changed.nas.metadata_revision,1);
  const metadata=f.get('SELECT * FROM reference_settings WHERE section=?','nas:'+f.nas.id),secret=JSON.parse(metadata.secrets_json).api_password;
  assert.notEqual(secret,'  Synthetic API password spaces  ');assert.equal(f.get('SELECT secret FROM nas WHERE id=?',f.nas.id).secret,raw.secret);
  const blank=f.update(f.nas.id,{api_password:'',secret:'',type:'linux',api_user:'updated'});
  assert.equal(blank.sync_required,false);assert.equal(blank.nas.rate_profile,'filter-id');assert.equal(blank.nas.revision,changed.nas.revision);
  assert.equal(JSON.parse(f.get('SELECT secrets_json FROM reference_settings WHERE section=?','nas:'+f.nas.id).secrets_json).api_password,secret);
  assert.deepEqual(f.request(`/nases/${f.nas.id}/reveal`,'POST',{field:'api_password'}).data,{field:'api_password',value:'  Synthetic API password spaces  '});
  assert.deepEqual(f.request(`/nases/${f.nas.id}/reveal`,'POST',{field:'secret'}).data,{field:'secret',value:'LegacySyntheticRadiusSecret!'});
  const publicData=JSON.stringify({list:f.request('/nases').data,audit:f.all('SELECT * FROM audit')});
  for(const value of [secret,raw.secret,'LegacySyntheticRadiusSecret!','  Synthetic API password spaces  '])assert.equal(publicData.includes(value),false);
});

test('native and metadata CAS detect separate editors including legacy NAS edits and rollback attempted credential changes',t=>{
  const f=fixture(t),stale=f.detail(f.nas.id),initialNative=f.get('SELECT * FROM nas WHERE id=?',f.nas.id);
  assert.throws(()=>f.request(`/nases/${f.nas.id}`,'PATCH',{revision:stale.revision,name:'Missing metadata revision'}),{status:428});
  f.update(f.nas.id,{api_user:'first-editor'});const after=f.detail(f.nas.id),before=f.all('SELECT * FROM reference_settings');
  assert.equal(after.revision,stale.revision);assert.notEqual(after.metadata_revision,stale.metadata_revision);
  assert.throws(()=>f.request(`/nases/${f.nas.id}`,'PATCH',{...revisions(stale),name:'Stale name',api_password:'Stale API credential'}),{status:409});
  f.s.updateNas(f.actor,f.nas.id,{revision:after.revision,name:'Updated from Clearline'});
  assert.throws(()=>f.request(`/nases/${f.nas.id}`,'PATCH',{...revisions(after),api_user:'stale-after-legacy'}),{status:409});
  assert.deepEqual(f.all('SELECT * FROM reference_settings'),before);assert.equal(f.get('SELECT secret FROM nas WHERE id=?',f.nas.id).secret,initialNative.secret);
});

test('late metadata or audit write failures atomically roll back native rows, metadata, revisions and audit history',t=>{
  const f=fixture(t),before={nas:f.all('SELECT * FROM nas'),metadata:f.all('SELECT * FROM reference_settings'),audit:f.all('SELECT * FROM audit')};
  f.s.db.exec("CREATE TRIGGER synthetic_nas_metadata_failure BEFORE INSERT ON reference_settings WHEN NEW.section LIKE 'nas:%' BEGIN SELECT RAISE(ABORT,'Synthetic metadata failure'); END");
  assert.throws(()=>f.update(f.nas.id,{name:'Must roll back',secret:'NeverCommittedRadiusSecret!',api_password:'NeverCommittedAPI'}),/Synthetic metadata failure/);
  assert.throws(()=>f.request('/nases','POST',{name:'Must not exist',ip:'192.0.2.202',exporter_ip:'192.0.2.202',secret:'NeverCommittedCreateSecret!',type:'linux'}),/Synthetic metadata failure/);
  assert.deepEqual({nas:f.all('SELECT * FROM nas'),metadata:f.all('SELECT * FROM reference_settings'),audit:f.all('SELECT * FROM audit')},before);
  f.s.db.exec("DROP TRIGGER synthetic_nas_metadata_failure; CREATE TRIGGER synthetic_nas_audit_failure BEFORE INSERT ON audit WHEN NEW.action='Reference NAS settings updated' BEGIN SELECT RAISE(ABORT,'Synthetic audit failure'); END");
  assert.throws(()=>f.update(f.nas.id,{name:'Must also roll back',api_user:'uncommitted-api'}),/Synthetic audit failure/);
  assert.deepEqual({nas:f.all('SELECT * FROM nas'),metadata:f.all('SELECT * FROM reference_settings'),audit:f.all('SELECT * FROM audit')},before);
});

test('type/API/settings validation cannot silently change native shaping or enable unsupported accounting and probes',t=>{
  const f=fixture(t),before=f.all('SELECT * FROM nas');
  for(const data of [{api_port:0},{api_port:65536},{api_port:'8728'},{api_password:null},{counters_enabled:0},{type:'unknown'},{type:'Mikrotik'},{ping_via_api:'true'},{collector_target:'192.0.2.1'},{id:'caller-supplied'},{accounting_method:'snmp'}])assert.throws(()=>f.update(f.nas.id,data),{status:400});
  for(const data of [{accounting_method:'ip-accounting'},{ping_via_api:true}])assert.throws(()=>f.update(f.nas.id,data),{status:501});
  assert.throws(()=>f.request('/nases','POST',{name:'No type',ip:'192.0.2.203',exporter_ip:'192.0.2.203',secret:'SyntheticNoTypeSecret'}),{status:400});
  assert.deepEqual(f.all('SELECT * FROM nas'),before);assert.equal(f.get("SELECT COUNT(*) n FROM reference_settings WHERE section LIKE 'nas:%'").n,0);
  const result=f.request('/nases','POST',{name:'Explicit Linux type',ip:'192.0.2.203',exporter_ip:'192.0.2.203',secret:'SyntheticCreateSecret!',type:'linux',rate_profile:'filter-id'}).data;
  assert.equal(result.nas.type,'linux');assert.equal(result.nas.rate_profile,'filter-id');assert.equal(result.sync_required,true);
});

test('exact per-NAS session totals remain uncapped and distinguish sessions, subscribers, stale and ended accounting',t=>{
  const f=fixture(t),sub=f.paidUser(),second=f.s.createNas(f.actor,{name:'Second synthetic NAS',ip:'192.0.2.204',exporter_ip:'192.0.2.204',secret:'SyntheticSecondSecret!'});
  const observed=f.paidUser('unverified-user');
  const insert=f.s.db.prepare('INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,ended_at,last_seen,last_event) VALUES(?,?,?,?,?,?,?,?,?)'),start=new Date(f.now()-60000).toISOString(),fresh=new Date(f.now()).toISOString(),boundary=new Date(f.now()-180000).toISOString();
  f.s.db.exec('BEGIN');
  try{for(let index=0;index<1005;index++)insert.run(randomUUID(),second.id,'many-'+index,sub.id,'100.64.204.2',start,null,fresh,fresh);
    insert.run(randomUUID(),f.nas.id,'fresh-one',sub.id,'100.64.201.2',start,null,fresh,fresh);insert.run(randomUUID(),f.nas.id,'fresh-two',sub.id,'100.64.201.3',start,null,fresh,fresh);
    insert.run(randomUUID(),f.nas.id,'stale-boundary',sub.id,'100.64.201.4',start,null,boundary,boundary);insert.run(randomUUID(),f.nas.id,'ended-fresh',sub.id,'100.64.201.5',start,fresh,fresh,fresh);
    f.s.db.exec("INSERT INTO accounting_admissions(session_id,reply_id) SELECT id,'reply-'||id FROM sessions");
    insert.run(randomUUID(),f.nas.id,'unverified',observed.id,'100.64.201.6',start,null,fresh,fresh);
    f.s.db.exec('COMMIT');
  }catch(error){f.s.db.exec('ROLLBACK');throw error;}
  assert.equal(f.s.listSessions(f.actor).length,1000);
  const result=f.request('/nases').data;
  assert.equal(result.summary.online_sessions,1007);assert.equal(result.items.find(row=>row.id===second.id).online_sessions,1005);
  const first=result.items.find(row=>row.id===f.nas.id);assert.equal(first.online_sessions,2);assert.equal(first.online_users,1);assert.equal(first.last_accounting_at,fresh);assert.equal(first.has_accounting_history,true);assert.equal(first.can_delete,true);
  f.advance(180000);assert.equal(f.request('/nases').data.summary.online_sessions,0);
});

test('disabling NAS counters exempts only future attributed traffic while retaining measurements, telemetry and FUP history',t=>{
  const f=fixture(t),sub=f.paidUser();f.session(sub);
  const counter=f.s.createCounter(f.actor,{name:'Synthetic measured remote',subnets:['203.0.113.0/24'],action:'statistics'}),queue=f.s.createTrafficQueue(f.actor,{name:'Synthetic measured traffic',subnets:['203.0.113.0/24']});
  const speed=()=>f.s.authorize({'NAS-IP-Address':f.nas.ip,'User-Name':sub.username})['reply:Filter-Id'].value[0];
  assert.equal(f.flow(800).accepted,1);assert.equal(speed(),'30000/10000');const before=history(f);
  f.update(f.nas.id,{counters_enabled:false});assert.deepEqual(history(f),before);
  const batch='synthetic-nas-exempt-'+randomUUID();assert.equal(f.flow(3000,{batch}).accepted,1);assert.equal(f.flow(3000,{batch}).duplicate,true);
  assert.equal(f.get('SELECT chargeable_bytes FROM daily_usage').chargeable_bytes,800);assert.equal(f.get('SELECT bypass_bytes FROM daily_usage').bypass_bytes,3000);assert.equal(speed(),'30000/10000');
  assert.equal(f.get('SELECT chargeable_bytes FROM policy_monthly_usage').chargeable_bytes,800);
  const measured=f.s.listCounterUsage(f.actor,{subscriber_id:sub.id})[0],traffic=f.s.listTrafficQueueUsage(f.actor,{subscriber_id:sub.id})[0];
  assert.equal(measured.counter_id,counter.id);assert.equal(measured.download_bytes,800);assert.equal(measured.chargeable_bytes,800);assert.equal(measured.bypass_bytes,0);assert.equal(traffic.queue_id,queue.id);assert.equal(traffic.download_bytes,3800);
  assert.equal(f.get('SELECT SUM(chargeable_bytes) charged,SUM(bypass_bytes) bypass FROM reference_hourly_usage').charged,800);assert.equal(f.get('SELECT SUM(chargeable_bytes) charged,SUM(bypass_bytes) bypass FROM reference_hourly_usage').bypass,3000);
  f.update(f.nas.id,{counters_enabled:true});assert.equal(f.flow(300).accepted,1);assert.equal(speed(),'4000/2000');
  assert.equal(f.get('SELECT chargeable_bytes FROM daily_usage').chargeable_bytes,1100);assert.equal(f.get('SELECT bypass_bytes FROM daily_usage').bypass_bytes,3000);
  f.update(f.nas.id,{counters_enabled:false});assert.equal(f.flow(5000).accepted,1);assert.equal(speed(),'4000/2000');assert.equal(f.get('SELECT chargeable_bytes FROM daily_usage').chargeable_bytes,1100);assert.equal(f.get('SELECT bypass_bytes FROM daily_usage').bypass_bytes,8000);
  assert.deepEqual(f.all('SELECT * FROM invoices ORDER BY rowid'),before.invoices);assert.deepEqual(f.all('SELECT * FROM payments ORDER BY rowid'),before.payments);
});

test('Counters Off freezes raw daily service-counter thresholds while ordinary subnet-bypass measurements remain eligible when enabled',t=>{
  const f=fixture(t),sub=f.paidUser();f.session(sub);
  const counter=f.s.createCounter(f.actor,{name:'Synthetic daily address list',subnets:['203.0.113.0/24'],action:'statistics'});
  const extras=f.s.getPlanExtras(f.actor,f.plan.id);extras.settings.daily_counters=[{counter_id:counter.id,threshold_mb:0.001,override_address_list:true,address_list:'Synthetic counter reached'}];f.s.updatePlanExtras(f.actor,f.plan.id,extras);
  const reply=()=>f.s.authorize({'NAS-IP-Address':f.nas.ip,'User-Name':sub.username});
  assert.equal(f.flow(400).accepted,1);assert.equal(reply()['reply:Mikrotik-Address-List'],undefined);
  const oldCounter=f.all('SELECT * FROM service_counter_usage'),oldMonthly=f.all('SELECT * FROM policy_monthly_usage');f.update(f.nas.id,{counters_enabled:false});
  assert.equal(f.flow(10000).accepted,1);assert.deepEqual(f.all('SELECT * FROM service_counter_usage'),oldCounter);
  assert.deepEqual(f.all('SELECT * FROM policy_monthly_usage'),oldMonthly.map(row=>({...row,bypass_download_bytes:row.bypass_download_bytes+10000})));
  assert.equal(reply()['reply:Mikrotik-Address-List'],undefined);assert.equal(f.get('SELECT bypass_bytes FROM daily_usage').bypass_bytes,10000);
  f.s.createBypass(f.actor,{name:'Synthetic ordinary subnet bypass',cidr:'203.0.113.0/24'});f.update(f.nas.id,{counters_enabled:true});
  assert.equal(f.flow(599).accepted,1);assert.equal(reply()['reply:Mikrotik-Address-List'],undefined);
  assert.equal(f.flow(1).accepted,1);assert.deepEqual(reply()['reply:Mikrotik-Address-List'].value,['Synthetic counter reached']);
  assert.equal(f.get('SELECT download_bytes FROM service_counter_usage').download_bytes,1000);assert.equal(f.get('SELECT chargeable_bytes FROM daily_usage').chargeable_bytes,400);
  assert.equal(f.get('SELECT bypass_bytes FROM daily_usage').bypass_bytes,10600);assert.equal(f.get('SELECT chargeable_bytes FROM policy_monthly_usage').chargeable_bytes,400);
});

test('counter settings stay local to the registered NAS and never grant unmapped/exporter traffic a path around attribution',t=>{
  const f=fixture(t),sub=f.paidUser(),second=f.s.createNas(f.actor,{name:'Other counted NAS',ip:'192.0.2.205',exporter_ip:'192.0.2.205',secret:'SyntheticOtherCountedSecret'});
  f.session(sub);f.session(sub,'other-device-session',second,'100.64.205.2');f.update(f.nas.id,{counters_enabled:false});
  assert.equal(f.flow(400).accepted,1);assert.equal(f.flow(700,{device:second,address:'100.64.205.2'}).accepted,1);
  assert.equal(f.flow(10000,{address:'100.64.99.2'}).unmapped,1);
  assert.throws(()=>f.s.ingestFlow({exporter_ip:'192.0.2.250',batch_id:'synthetic-unregistered-flow',records:[]}),{status:403});
  assert.deepEqual(f.get('SELECT chargeable_bytes,bypass_bytes FROM daily_usage'),{chargeable_bytes:700,bypass_bytes:400});
});

test('guarded deletion retains NAS/private metadata and rolls the tombstone back on a late failure',t=>{
  const f=fixture(t),created=f.request('/nases','POST',{name:'Unused synthetic NAS',ip:'192.0.2.206',exporter_ip:'192.0.2.206',secret:'SyntheticUnusedSecret!',type:'linux',api_password:'SyntheticUnusedAPI'}).data.nas;
  f.s.db.prepare('INSERT INTO reference_settings VALUES(?,?,?,?,?)').run('nas:unrelated-private-section','{}','{}',1,new Date(f.now()).toISOString());
  const before={nas:f.all('SELECT * FROM nas'),settings:f.all('SELECT * FROM reference_settings ORDER BY section'),audit:f.all('SELECT * FROM audit')};
  f.s.db.exec("CREATE TRIGGER synthetic_nas_delete_failure BEFORE UPDATE OF deleted_at ON nas BEGIN SELECT RAISE(ABORT,'Synthetic NAS delete failure'); END");
  assert.throws(()=>f.request('/nases/'+created.id,'DELETE',{confirm_name:created.name,...revisions(created)}),/Synthetic NAS delete failure/);
  assert.deepEqual({nas:f.all('SELECT * FROM nas'),settings:f.all('SELECT * FROM reference_settings ORDER BY section'),audit:f.all('SELECT * FROM audit')},before);f.s.db.exec('DROP TRIGGER synthetic_nas_delete_failure');
  assert.deepEqual(f.request('/nases/'+created.id,'DELETE',{confirm_name:created.name,...revisions(created)}).data,{id:created.id,sync_required:true,history_retained:true});
  assert.ok(f.get('SELECT deleted_at FROM nas WHERE id=?',created.id).deleted_at);assert.deepEqual(f.all('SELECT * FROM reference_settings ORDER BY section'),before.settings);assert.ok(f.get("SELECT * FROM reference_settings WHERE section='nas:unrelated-private-section'"));assert.deepEqual(f.s.listNas(f.actor),[f.nas]);
});

test('stored operator identity blocks role forgery and disabled administrators before credential disclosure or mutation',t=>{
  const f=fixture(t),reseller=f.s.createReseller(f.actor,{name:'Synthetic NAS partner',email:'nases-unit-partner@example.test',password:'SyntheticPartnerPassword!123'}),scoped=f.s.login(reseller.email,'SyntheticPartnerPassword!123').actor;
  for(const who of [scoped,{...scoped,role:'admin',reseller_id:null}]){
    assert.throws(()=>f.request('/nases','GET',{},who),{status:403});
    assert.throws(()=>f.request(`/nases/${f.nas.id}/reveal`,'POST',{field:'secret'},who),{status:403});
  }
  f.s.db.prepare("UPDATE operators SET status='suspended' WHERE id=?").run(f.actor.id);
  assert.throws(()=>f.request(`/nases/${f.nas.id}/reveal`,'POST',{field:'secret'}),{status:401});
});
