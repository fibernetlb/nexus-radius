import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {indexLiveTraffic,summarizeNasTraffic} from '../src/live-traffic.mjs';
import {createLiveTrafficClient,normalizeLiveTrafficSnapshot,normalizeNasDiagnostic} from '../src/live-traffic-client.mjs';
import {createReferenceTelemetry} from '../src/reference-telemetry.mjs';

const AT=Date.parse('2034-06-16T12:00:00.000Z'),iso=ms=>new Date(ms).toISOString();
const measurement=(extra={})=>({instance:13,sid:'fixture-session',username:'fixture-user',ifname:'ppp123',ifindex:123,download_bps:8000000,upload_bps:80000,interval_seconds:1.007,observed_at:iso(AT),...extra});
const snapshot=(extra={})=>({configured:true,host:'127.0.0.2',port:8443,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',has_credentials:true,interval_seconds:1,observed_at:iso(AT),items:[measurement()],...extra});
const session=(extra={})=>({nas_ip:'127.0.0.2',acct_session_id:'fixture-session',username:'fixture-user',...extra});

test('old readings are refreshed once from the local collector while concurrent directory requests share delivery',async t=>{
 let at=AT,reads=0,delay;
 const client=createLiveTrafficClient({now:()=>at,setTimer:(_,ms)=>{delay=ms;return 1;},clearTimer:()=>{},request:async path=>{
  if(path!=='/snapshot')return snapshot();
  reads++;
  const observed=iso(at-1100);
  at+=40;
  return snapshot({observed_at:observed,items:[measurement({observed_at:observed})]});
 }});
 t.after(()=>client.close());
 client.start(()=>null);await client.refresh();
 await client.currentSnapshot();assert.equal(reads,0);
 client.demand();const first=await client.currentSnapshot();
 assert.equal(first.status,'live');assert.equal(reads,1);assert.equal(delay,960);
 at+=400;await client.currentSnapshot();assert.equal(reads,1);
 at+=300;
 const pair=await Promise.all([client.currentSnapshot(),client.currentSnapshot()]);
 assert.equal(reads,2);assert.equal(pair[0],pair[1]);assert.notEqual(pair[0].observed_at,first.observed_at);
 at=Date.parse(pair[0].observed_at)+4000;
 assert.equal(client.snapshot().status,'stale');
 at+=5000;await client.currentSnapshot();assert.equal(reads,2);
});

test('one-second rates require exact NAS/session/username identity and every simultaneous session',()=>{
 const result=summarizeNasTraffic([session()],snapshot(),AT);assert.equal(result.download_bps,8000000);assert.equal(result.upload_bps,80000);assert.equal(result.traffic.source,'nas_interface_counters');assert.equal(result.traffic.interval_seconds_min,1.007);
 for(const value of [session({nas_ip:'127.0.0.3'}),session({acct_session_id:'other'}),session({username:'other'})])assert.equal(summarizeNasTraffic([value],snapshot(),AT).download_bps,null);
 const incomplete=summarizeNasTraffic([session(),session({acct_session_id:'second'})],snapshot(),AT);assert.equal(incomplete.download_bps,null);assert.equal(incomplete.traffic.status,'partial');
 const both=snapshot({items:[measurement(),measurement({sid:'second',ifname:'ppp124',ifindex:124,download_bps:2000000,upload_bps:20000})]});assert.equal(summarizeNasTraffic([session(),session({acct_session_id:'second'})],both,AT).download_bps,10000000);
});
test('ambiguous daemon identities and duplicate accounting rows cannot multiply traffic',()=>{
 const duplicate=snapshot({items:[measurement(),measurement({instance:14,ifname:'ppp124',ifindex:124})]});assert.equal(indexLiveTraffic(duplicate,AT).get(JSON.stringify(['fixture-session','fixture-user'])),null);assert.equal(summarizeNasTraffic([session()],duplicate,AT).download_bps,null);
 assert.equal(summarizeNasTraffic([session(),session()],snapshot(),AT).download_bps,null);
});
test('first/reset, future/stale, disabled and restricted measurements are unknown; idle zero remains measured',()=>{
 for(const patch of[{download_bps:null,upload_bps:null,interval_seconds:null},{observed_at:iso(AT-4000)},{observed_at:iso(AT+1)},{interval_seconds:4.001}])assert.equal(summarizeNasTraffic([session()],snapshot({items:[measurement(patch)]}),AT).download_bps,null);
 assert.equal(summarizeNasTraffic([session()],snapshot({radius_enabled:false}),AT).traffic.status,'disabled');assert.equal(summarizeNasTraffic([session()],snapshot({nas_enabled:false}),AT).traffic.status,'disabled');
 const restricted=summarizeNasTraffic([session()],snapshot(),AT,{allowed:false});assert.equal(restricted.traffic.status,'restricted');assert.equal(restricted.traffic.measured_sessions,null);assert.equal(restricted.traffic.observed_at,null);
 const idle=summarizeNasTraffic([session()],snapshot({items:[measurement({download_bps:0,upload_bps:0})]}),AT);assert.equal(idle.download_bps,0);assert.equal(idle.traffic.status,'measured');
});
test('collector boundary rejects malformed or duplicate records and projects away unexpected fields',()=>{
 assert.equal(normalizeLiveTrafficSnapshot(snapshot()).items.length,1);
 for(const value of[snapshot({items:[measurement({ifname:'../etc/shadow'})]}),snapshot({items:[measurement({download_bps:NaN})]}),snapshot({items:[measurement(),measurement()]}),snapshot({nas_reachable:false,nas_enabled:true})])assert.throws(()=>normalizeLiveTrafficSnapshot(value));
 const clean=normalizeLiveTrafficSnapshot(snapshot({secret:'synthetic-hidden',items:[measurement({raw:'synthetic-hidden'})]}));assert.equal(JSON.stringify(clean).includes('synthetic-hidden'),false);
});
test('client caches one shared read, keeps current values during a pending poll and withholds stale values',async()=>{
 let at=AT,hold=false,release;const requests=[];
 const client=createLiveTrafficClient({now:()=>at,request:async(path,options)=>{requests.push({path,options});if(path==='/snapshot'&&hold)await new Promise(resolve=>release=resolve);return path==='/snapshot'?snapshot():snapshot();}});
 client.demand();await client.refresh();assert.equal(client.snapshot().items.length,1);hold=true;const next=client.refresh();await new Promise(resolve=>setImmediate(resolve));assert.equal(client.snapshot().items.length,1);const before=requests.length;void client.refresh();await new Promise(resolve=>setImmediate(resolve));assert.equal(requests.length,before,'Concurrent refreshes share the existing request');
 release();await next;at+=4001;assert.equal(client.snapshot().items.length,0);assert.equal(client.snapshot().status,'stale');client.close();assert.equal(client.snapshot().configured,false);
});
test('connection revisions push credentials only when changed and invalidate late readings',async()=>{
 let callback,connections=0;const writes=[];
 const client=createLiveTrafficClient({now:()=>AT,setTimer:fn=>{callback=fn;return 1;},clearTimer:()=>{},request:async(path,options)=>{if(options?.method==='POST')writes.push({path,body:options.body});return path==='/snapshot'?snapshot():snapshot();}});
 const credentials={username:'fixture-api-user',password:'SyntheticApiConnection!123',port:8443,revision:'fixture:1'};
 client.start(()=>{connections++;return credentials;});await client.refresh();assert.equal(writes.filter(v=>v.path==='/credentials').length,1);await client.refresh();assert.equal(writes.filter(v=>v.path==='/credentials').length,1);
 credentials.revision='fixture:2';client.invalidate();assert.equal(client.snapshot().items.length,0);await client.refresh();assert.equal(writes.filter(v=>v.path==='/credentials').length,2);assert.ok(connections>=2);assert.equal(typeof callback,'function');client.close();
});
test('idle dashboards do not request counter snapshots and visible demand changes only the shared cadence',async()=>{
 let at=AT;const calls=[],delays=[];const client=createLiveTrafficClient({now:()=>at,setTimer:(_,delay)=>{delays.push(delay);return 1;},clearTimer:()=>{},request:async(path)=>{calls.push(path);return snapshot();}});
 client.start(()=>null);await client.refresh();assert.equal(calls.includes('/snapshot'),false);assert.equal(delays.at(-1),10000);
 client.demand();await client.refresh();assert.equal(calls.filter(p=>p==='/snapshot').length,1);assert.equal(delays.at(-1),1000);
 at+=4001;await client.refresh();assert.equal(calls.filter(p=>p==='/snapshot').length,1);assert.equal(delays.at(-1),10000);assert.equal(client.snapshot().items.length,0);client.close();
});
test('diagnostic projection strips raw captures and rejects unsafe addresses or oversized samples',()=>{
 const ping=normalizeNasDiagnostic('ping',{at:iso(AT),reachable:true,rtt_ms:2.3,bytes:64,ttl:64,raw:'synthetic-hidden'});assert.equal(JSON.stringify(ping).includes('synthetic-hidden'),false);
 const flow={src:'100.64.1.2',dst:'203.0.113.2',protocol:'TCP',src_port:1234,dst_port:443,upload_bps:8000,download_bps:0,packets:1};const torch={at:iso(AT),flows:[flow],packets:1,sample_seconds:1.01,packet_limit:512,limited:false,pcap:'synthetic-hidden'};
 assert.equal(JSON.stringify(normalizeNasDiagnostic('torch',torch)).includes('synthetic-hidden'),false);assert.throws(()=>normalizeNasDiagnostic('torch',{...torch,packets:513}));assert.throws(()=>normalizeNasDiagnostic('torch',{...torch,flows:[{...flow,src:'$(arbitrary)'}]}));
});
test('mixed Torch protocols survive the collector to browser projection without accepting malformed tokens',async()=>{
 const {validateTorchResult}=await import('../public/user-diagnostics.js');
 const flow={src:'192.0.2.1',dst:'198.51.100.1',src_port:null,dst_port:null,upload_bps:8000,download_bps:0,packets:1};
 const sample=protocols=>normalizeNasDiagnostic('torch',{at:iso(AT),sample_seconds:1,packet_limit:512,limited:false,
   packets:protocols.length,flows:protocols.map(protocol=>({...flow,protocol}))});
 const mixed=sample(['tcp','UDP','icmp','IP 50','sctp','esp','gre','ip-47','47','ip-255','ip-256','a'.repeat(16)]);
 const result=validateTorchResult({...mixed,source:'nas_api',subscriber_id:'fixture',target:flow.src},'fixture');
 assert.deepEqual(result.flows.map(row=>row.protocol),['TCP','UDP','ICMP','IP 50','OTHER','OTHER','OTHER','IP 47','IP 47','IP 255','OTHER','OTHER']);
 assert.ok(result.flows.every(row=>row.upload_bps===8000&&row.packets===1));
 for(const token of [null,47,{},'','a'.repeat(17),'two words','gre\n','bad/label','<tcp>']){
   assert.throws(()=>sample(['tcp',token]),{status:503});
 }
});
test('actual service maps only registered fresh sessions and leaves business/accounting tables unchanged',async t=>{
 t.mock.method(Date,'now',()=>AT);let current=snapshot();const connector={snapshot:()=>current,invalidate:()=>{},status:async()=>snapshot()};
 const s=createService({encryptionKey:'b7'.repeat(32),adminEmail:'fixture-api-admin',adminPassword:'SyntheticApiAdmin!123',liveTrafficClient:connector});t.after(()=>s.close());
 const admin=s.login('fixture-api-admin','SyntheticApiAdmin!123').actor,db=s.db;
 const plan=s.createPlan(admin,{name:'API traffic fixture',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});const nas=s.createNas(admin,{name:'Fixture API NAS',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:'SyntheticApiRadius!123'});
 const sub=s.createSubscriber(admin,{name:'API fixture subscriber',username:'fixture-user',password:'SyntheticApiPPP!123',plan_id:plan.id});
 s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(sub.username).toString('hex'),reply_code:'Access-Accept'});
 s.accounting({'User-Name':sub.username,'NAS-IP-Address':nas.ip,'Acct-Session-Id':'fixture-session','Acct-Status-Type':'Start','Acct-Session-Time':0,'Acct-Input-Octets':0,'Acct-Output-Octets':0,'Framed-IP-Address':'100.64.1.2','Event-Timestamp':iso(AT)});
 const hashes=()=>Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>[name,createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM "'+name+'"').all())).digest('hex')]));const before=hashes();
 const read=()=>s.referenceRequest({actor:admin,method:'GET',path:'/users/online-traffic',query:{},body:{}}).data;
 assert.equal(read().poll_min_interval_seconds,1);assert.equal(read().reader_status,'live');assert.equal(read().items[0].download_bps,8000000);assert.equal(s.listSubscribers(admin)[0].download_bps,8000000);assert.equal(JSON.stringify(read()).includes('fixture-session'),false);
 current=snapshot({status:'unreachable',nas_enabled:null,nas_reachable:false,items:[]});assert.equal(read().reader_status,'unreachable');assert.equal(read().items[0].download_bps,null);assert.equal(read().items[0].traffic.source,'nas_interface_counters');assert.deepEqual(hashes(),before);
 for(const status of ['disabled','nas_disabled','credentials_required','connecting','stale','authentication_failed','protocol_error','configuration_error']){current=snapshot({status,items:[]});assert.equal(read().reader_status,status);}
 current={configured:false,items:[]};assert.equal(read().reader_status,'not_configured');assert.equal(read().poll_min_interval_seconds,10);current=snapshot();assert.deepEqual(hashes(),before);
 const reseller=s.createReseller(admin,{name:'Fixture scoped partner',email:'fixture-api-partner@example.test',password:'SyntheticApiPartner!123'}),actor=s.login(reseller.email,'SyntheticApiPartner!123').actor;assert.equal(s.referenceRequest({actor,method:'GET',path:'/users/online-traffic',body:{},query:{}}).data.total,0);assert.throws(()=>s.referenceRequest({actor,method:'GET',path:'/settings/live-traffic',query:{},body:{}}),{status:403});
});
test('existing NAS settings are the editable encrypted API credential source and blank passwords preserve it',async t=>{
 let invalidated=0;const connector={snapshot:()=>snapshot(),invalidate:()=>invalidated++};const s=createService({encryptionKey:'b8'.repeat(32),adminEmail:'fixture-credential-admin',adminPassword:'SyntheticCredentialAdmin!123',liveTrafficClient:connector});t.after(()=>s.close());
 const admin=s.login('fixture-credential-admin','SyntheticCredentialAdmin!123').actor;
 const request=(method,path,body={})=>s.referenceRequest({actor:admin,method,path,body,query:{}}).data;
 const created=request('POST','/nases',{type:'linux',name:'Fixture credential NAS',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:'SyntheticCredentialRadius!123',api_user:'fixture-api-account',api_password:'SyntheticEditableApi!123',api_port:8443,ping_via_api:true}).nas;
 const first=s.liveTrafficConnection('127.0.0.2');assert.equal(first.username,'fixture-api-account');assert.equal(first.password,'SyntheticEditableApi!123');assert.equal(first.port,8443);assert.equal(s.liveTrafficConnection('127.0.0.3'),null);assert.ok(invalidated>=1);
 const read=request('GET','/nases/'+created.id);assert.equal(read.has_api_password,true);assert.equal(read.ping_via_api,true);assert.equal(JSON.stringify(read).includes(first.password),false);
 const encrypted=s.db.prepare('SELECT secrets_json FROM reference_settings WHERE section=?').get('nas:'+created.id).secrets_json;assert.equal(encrypted.includes(first.password),false);
 request('PATCH','/nases/'+created.id,{revision:read.revision,metadata_revision:read.metadata_revision,api_user:'fixture-api-renamed',api_password:''});assert.equal(s.liveTrafficConnection('127.0.0.2').password,first.password);assert.equal(s.liveTrafficConnection('127.0.0.2').username,'fixture-api-renamed');
 const updated=request('GET','/nases/'+created.id);request('DELETE','/nases/'+created.id,{revision:updated.revision,metadata_revision:updated.metadata_revision,confirm_name:updated.name});assert.equal(s.liveTrafficConnection('127.0.0.2'),null);
});
test('fresh NAS presence cannot revive a stale session, but a real interim restores its locally accepted login',async t=>{
 let time=AT-21600000;t.mock.method(Date,'now',()=>time);let current=snapshot();const client={snapshot:()=>current,invalidate:()=>{},status:async()=>snapshot(),demand:()=>{}};
 const s=createService({encryptionKey:'b9'.repeat(32),adminEmail:'fixture-api-admin',adminPassword:'SyntheticApiAdmin!123',liveTrafficClient:client});t.after(()=>s.close());const admin=s.login('fixture-api-admin','SyntheticApiAdmin!123').actor,db=s.db;
 const plan=s.createPlan(admin,{name:'NAS presence fixture',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000}),nas=s.createNas(admin,{name:'Fixture physical NAS',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:'SyntheticApiRadius!123'}),sub=s.createSubscriber(admin,{name:'Fixture physical subscriber',username:'fixture-user',password:'SyntheticApiPPP!123',plan_id:plan.id});
 s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(sub.username).toString('hex'),reply_code:'Access-Accept'});
 s.accounting({'User-Name':sub.username,'NAS-IP-Address':nas.ip,'Acct-Session-Id':'fixture-session','Acct-Status-Type':'Start','Acct-Session-Time':0,'Acct-Input-Octets':0,'Acct-Output-Octets':0,'Framed-IP-Address':'100.64.1.2','Event-Timestamp':iso(time)});time=AT;
 const sessionRow=db.prepare('SELECT * FROM sessions WHERE subscriber_id=?').get(sub.id),hashes=()=>Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>[name,createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM "'+name+'"').all())).digest('hex')]));
 const read=()=>s.referenceRequest({actor:admin,method:'GET',path:'/users/online-traffic',body:{},query:{}}).data;
 const before=hashes(),exportOnline=()=>s.referenceRequest({actor:admin,method:'GET',path:'/users/export',body:{},query:{status:'online'}}).data.items;
 assert.equal(s.listSubscribers(admin)[0].online,false);
 const displayed=s.displaySubscribers(admin)[0];
 assert.equal(displayed.online,false);assert.equal(displayed.download_bps,null);assert.equal(displayed.presence_source,undefined);
 assert.equal(read().total,0);assert.equal(exportOnline().length,0);
 assert.deepEqual(hashes(),before);assert.deepEqual({...db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionRow.id)},{...sessionRow});
 current=snapshot({items:[measurement({download_bps:null,upload_bps:null,interval_seconds:null})]});assert.equal(read().total,0);
 for(const next of[snapshot({items:[measurement({observed_at:iso(AT-4000)})]}),snapshot({radius_enabled:false}),snapshot({nas_enabled:false}),snapshot({nas_enabled:null,nas_reachable:false,status:'unreachable',items:[]}),snapshot({items:[measurement({sid:'foreign-unrecorded'})]}),snapshot({items:[measurement({username:'foreign-user'})]}),snapshot({host:'127.0.0.3'}),snapshot({items:[measurement(),measurement({instance:14,ifname:'ppp124',ifindex:124})]})]){current=next;assert.equal(read().total,0);assert.equal(s.displaySubscribers(admin)[0].online,false);}
 current=snapshot();
 s.accounting({'User-Name':sub.username,'NAS-IP-Address':nas.ip,'Acct-Session-Id':'fixture-session','Acct-Status-Type':'Interim-Update','Acct-Session-Time':21600,'Framed-IP-Address':'100.64.1.2','Event-Timestamp':iso(AT)});
 assert.equal(read().items[0].download_bps,8000000);assert.equal(exportOnline().length,1);
 current=snapshot({items:[measurement({download_bps:null,upload_bps:null,interval_seconds:null})]});
 assert.equal(read().items[0].online,true);assert.equal(read().items[0].download_bps,null,'First identity confirmation does not invent a rate');
 current=snapshot();db.prepare('UPDATE sessions SET ended_at=? WHERE id=?').run(iso(AT-1000),sessionRow.id);assert.equal(read().total,0,'Ended history is never reopened by API presence');db.prepare('UPDATE sessions SET ended_at=NULL WHERE id=?').run(sessionRow.id);db.prepare('UPDATE nas SET deleted_at=? WHERE id=?').run(iso(AT),nas.id);assert.equal(read().total,0,'Retired NAS history never supplies presence');db.prepare('UPDATE nas SET deleted_at=NULL WHERE id=?').run(nas.id);
 const viewer=s.createReseller(admin,{name:'Fixture presence partner',email:'fixture-presence-partner@example.test',password:'SyntheticApiPartner!123'}),actor=s.login(viewer.email,'SyntheticApiPartner!123').actor;assert.equal(s.referenceRequest({actor,method:'GET',path:'/users/online-traffic',body:{},query:{}}).data.total,0,'Foreign reseller cannot see a current NAS identity');
 db.prepare('UPDATE subscribers SET reseller_id=? WHERE id=?').run(actor.reseller_id,sub.id);
 const write=(path,body)=>s.referenceRequest({actor:admin,method:'POST',path,body,query:{}}).data,group=write('/permissions/groups',{name:'Fixture presence views',permissions:['view_users']}),profile=write('/readonly-users',{name:'Fixture presence viewer',username:'fixture-presence-viewer',disabled:false,reseller_ids:[actor.reseller_id],permission_group_ids:[group.id]}),activation=write(`/readonly-users/${profile.id}/activate`,{revision:profile.revision,password:'SyntheticApiPartner!123',reseller_id:actor.reseller_id}),readonly=s.login(activation.username,'SyntheticApiPartner!123').actor;
 const redacted=s.referenceRequest({actor:readonly,method:'GET',path:'/users/online-traffic',body:{},query:{}}).data.items[0];assert.equal(redacted.online,true);assert.equal(redacted.presence_observed_at,undefined);assert.equal(redacted.traffic.status,'restricted');assert.equal(redacted.download_bps,null);assert.equal(redacted.traffic.observed_at,null,'Presence permission never discloses numeric graph observations');
 const staleRow={id:sub.id,session_id:sessionRow.id,nas_id:nas.id,nas_ip:nas.ip,acct_session_id:'fixture-session',username:'fixture-user',last_seen:iso(AT-21600000),line_type:'none',archived:0,framed_ip:'100.64.1.2'},telemetry=createReferenceTelemetry({db,trafficActor:()=>admin,liveTrafficClient:client,all:()=>[staleRow,{...staleRow,session_id:'synthetic-duplicate'}]});assert.equal(telemetry.currentTraffic(admin,AT).bySubscriber.size,0,'Ambiguous retained DB identities cannot prove presence');
});
