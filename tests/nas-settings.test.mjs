import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import net from 'node:net';
import dgram from 'node:dgram';
import http from 'node:http';
import { createService } from '../src/service.mjs';

const encryptionKey = 'c1'.repeat(32), adminPassword = 'NASSettingsPassword!123', legacySecret = 'Legacy$Secret!';
const planData = name => ({ name, price_cents:2500,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000 });
function fixture(t) {
  const s = createService({ encryptionKey,adminEmail:'nas-admin',adminPassword,timezone:'UTC' }); t.after(() => s.close());
  const actor = s.login('nas-admin',adminPassword).actor, plan = s.createPlan(actor,planData('NAS settings plan'));
  const first = s.createNas(actor,{name:'NAS Alpha',ip:'192.0.2.10',exporter_ip:'192.0.2.10',coa_port:3799,rate_profile:'filter-id',secret:legacySecret});
  const second = s.createNas(actor,{name:'NAS Beta',ip:'192.0.2.11',exporter_ip:'192.0.2.11',coa_port:3799,rate_profile:'filter-id',secret:'SecondRadiusSecret'});
  return {s,actor,plan,first,second};
}
const rawNas = (s,id) => ({...s.db.prepare('SELECT * FROM nas WHERE id=?').get(id)});
const auditCount = s => s.db.prepare('SELECT COUNT(*) n FROM audit').get().n;

test('NAS settings expose opaque stable record/configuration revisions and never return a stored or plaintext shared secret',t=>{
  const {s,actor,first,second}=fixture(t), rows=s.listNas(actor);
  assert.match(first.revision,/^[a-f0-9]{64}$/);assert.match(second.revision,/^[a-f0-9]{64}$/);
  assert.equal(rows.find(row=>row.id===first.id).revision,first.revision);
  const cipher=rawNas(s,first.id).secret,publicJson=JSON.stringify(rows);
  assert.ok(!publicJson.includes(legacySecret));assert.ok(!publicJson.includes(cipher));assert.equal(first.secret,undefined);
  assert.notEqual(first.revision,createHash('sha256').update(legacySecret).digest('hex'));
  const expected=createHash('sha256').update(JSON.stringify([...rows].sort((a,b)=>a.id.localeCompare(b.id)).map(row=>[row.id,row.revision]))).digest('hex');
  assert.equal(s.nasConfigurationRevision(),expected);assert.equal(s.nasConfigurationRevision(),expected);
});

test('omitted and blank NAS secrets preserve the exact ciphertext and unchanged values preserve their revision',t=>{
  const {s,actor,first}=fixture(t), cipher=rawNas(s,first.id).secret,aggregate=s.nasConfigurationRevision();
  const blank=s.updateNas(actor,first.id,{revision:first.revision,secret:''});
  assert.equal(rawNas(s,first.id).secret,cipher);assert.equal(blank.revision,first.revision);assert.equal(s.nasConfigurationRevision(),aggregate);
  const omitted=s.updateNas(actor,first.id,{revision:blank.revision,name:'NAS renamed'});
  assert.equal(rawNas(s,first.id).secret,cipher);assert.notEqual(omitted.revision,blank.revision);
  assert.equal(s.radiusClients().find(row=>row.ip===first.ip).secret,legacySecret);
  assert.notEqual(s.nasConfigurationRevision(),aggregate);
});

test('updating all NAS connection fields preserves identity, creation date and existing session history',t=>{
  const {s,actor,plan,first,second}=fixture(t);
  const sub=s.createSubscriber(actor,{name:'Existing NAS user',username:'nas-history-user',password:'SubscriberPassword',plan_id:plan.id});
  const invoice=s.listInvoices(actor)[0];s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'NAS-HISTORY-INITIAL'});
  s.accounting({'NAS-IP-Address':first.ip,'User-Name':sub.username,'Acct-Session-Id':'nas-history','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.10.2'});
  const beforeSessions=s.db.prepare('SELECT * FROM sessions').all().map(row=>({...row})),beforeOther=rawNas(s,second.id);
  const saved=s.updateNas(actor,first.id,{revision:first.revision,name:'Updated NAS',ip:'192.0.2.20',exporter_ip:'192.0.2.21',coa_port:1700,rate_profile:'dashboard-split',secret:''});
  assert.equal(saved.id,first.id);assert.equal(saved.created_at,first.created_at);assert.equal(saved.ip,'192.0.2.20');assert.equal(saved.exporter_ip,'192.0.2.21');assert.equal(saved.coa_port,1700);assert.equal(saved.rate_profile,'dashboard-split');
  assert.deepEqual(s.db.prepare('SELECT * FROM sessions').all().map(row=>({...row})),beforeSessions);
  assert.deepEqual(rawNas(s,second.id),beforeOther);assert.equal(s.listNas(actor).length,2);
  assert.equal(s.isExporterAllowed(first.exporter_ip),false);assert.equal(s.isExporterAllowed(saved.exporter_ip),true);
  assert.throws(()=>s.authorize({'NAS-IP-Address':first.ip,'User-Name':sub.username}),{status:403});
  assert.equal(s.authorize({'NAS-IP-Address':saved.ip,'User-Name':sub.username})['reply:Mikrotik-Rate-Limit'].value[0],'0k/30000k');
});

test('NAS secret replacement changes only protected storage/revisions and stale editors cannot replace newer credentials',t=>{
  const {s,actor,first}=fixture(t),before=rawNas(s,first.id),aggregate=s.nasConfigurationRevision(),replacement='ReplacementRadiusSecret';
  const saved=s.updateNas(actor,first.id,{revision:first.revision,secret:replacement});
  assert.notEqual(rawNas(s,first.id).secret,before.secret);assert.notEqual(saved.revision,first.revision);assert.notEqual(s.nasConfigurationRevision(),aggregate);
  assert.equal(s.radiusClients().find(row=>row.ip===first.ip).secret,replacement);
  const after=rawNas(s,first.id),auditBefore=auditCount(s);
  assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,name:'Stale edit',secret:'StaleReplacementSecret'}),{status:409});
  assert.deepEqual(rawNas(s,first.id),after);assert.equal(auditCount(s),auditBefore);
  const records=JSON.stringify({public:s.listNas(actor),audit:s.db.prepare('SELECT * FROM audit').all()});
  for(const forbidden of [legacySecret,replacement,'StaleReplacementSecret',before.secret,after.secret])assert.ok(!records.includes(forbidden));
});

test('normalized NAS/exporter uniqueness fails atomically with clear conflict messages',t=>{
  const {s,actor,first,second}=fixture(t),before=rawNas(s,first.id),auditBefore=auditCount(s);
  assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,ip:second.ip,secret:'UnusedReplacementSecret'}),error=>error.status===409&&/NAS IP address/.test(error.message));
  assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,exporter_ip:second.exporter_ip}),error=>error.status===409&&/flow exporter IP/.test(error.message));
  assert.throws(()=>s.createNas(actor,{name:'Duplicate NAS',ip:first.ip,exporter_ip:'192.0.2.99',secret:'NewRadiusSecret'}),{status:409});
  assert.deepEqual(rawNas(s,first.id),before);assert.equal(auditCount(s),auditBefore);
  const ipv6=s.createNas(actor,{name:'Canonical IPv6 record',ip:'2001:0db8:0000:0000:0000:0000:0000:0010',exporter_ip:'2001:db8::20',secret:'IPv6RadiusSecret'});
  assert.equal(ipv6.ip,'2001:db8::10');
  assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,ip:'2001:db8::10'}),{status:409});
  assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,exporter_ip:'2001:0db8:0:0:0:0:0:20'}),{status:409});
});

test('NAS edits reject unknown fields, invalid values, missing revisions and non-administrators without writing',t=>{
  const {s,actor,first}=fixture(t),before=rawNas(s,first.id),auditBefore=auditCount(s);
  const invalid=[{coa_port:0},{coa_port:65536},{coa_port:1.5},{coa_port:'1700'},{ip:'access.example.test'},{exporter_ip:'192.0.2.0/24'},{rate_profile:'arbitrary-vendor'},{name:''},{secret:'short12'},{secret:'        '},{secret:null},{revision:'invalid'},{command:'whoami'},{id:'other-id'}];
  for(const data of invalid)assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,...data}),{status:400});
  assert.throws(()=>s.updateNas(actor,first.id,{name:'Missing revision'}),{status:428});
  assert.throws(()=>s.updateNas(actor,'not-a-nas',{revision:'0'.repeat(64),name:'Unknown NAS'}),{status:404});
  assert.throws(()=>s.createNas(actor,{name:'Unknown field',ip:'192.0.2.80',exporter_ip:'192.0.2.80',secret:'NewRadiusSecret',enabled:false}),{status:400});
  assert.deepEqual(rawNas(s,first.id),before);assert.equal(auditCount(s),auditBefore);
  const partner=s.createReseller(actor,{name:'NAS reseller',email:'nas-reseller@example.test',password:'ResellerPassword!123'}),scoped=s.login(partner.email,'ResellerPassword!123').actor;
  assert.throws(()=>s.listNas(scoped),{status:403});assert.throws(()=>s.updateNas(scoped,first.id,{revision:first.revision,name:'Denied'}),{status:403});
});

test('NAS profile changes validate the entire catalogue and enabled monthly profiles before updating credentials',t=>{
  const {s,actor,plan,first}=fixture(t),before=rawNas(s,first.id);
  const extras=s.getPlanExtras(actor,plan.id);extras.settings.monthly_fup={enabled:true,threshold_gb:1,profile:{download_kbps:32,upload_kbps:1000,international_kbps:null}};s.updatePlanExtras(actor,plan.id,extras);
  assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,rate_profile:'dashboard-split',secret:'UnappliedNewSecret'}),error=>error.status===400&&/incompatible/.test(error.message));
  assert.deepEqual(rawNas(s,first.id),before);
  const next=s.getPlanExtras(actor,plan.id);next.settings.monthly_fup.enabled=false;s.updatePlanExtras(actor,plan.id,next);
  s.createManagedService(actor,{name:'Full dashboard group service',price_cents:2000,currency:'USD'});
  assert.throws(()=>s.updateNas(actor,first.id,{revision:first.revision,name:'Still incompatible standard profile'}),error=>error.status===400&&/dashboard-split/.test(error.message));
  assert.equal(s.updateNas(actor,first.id,{revision:first.revision,rate_profile:'dashboard-split'}).rate_profile,'dashboard-split');
});

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function freePort(udp=false){const socket=udp?dgram.createSocket('udp4'):net.createServer();await new Promise((resolve,reject)=>{socket.once('error',reject);udp?socket.bind(0,'127.0.0.1',resolve):socket.listen(0,'127.0.0.1',resolve);});const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;}
test('HTTP NAS settings protect fixed broker actions and private snapshots, preserve both records and project apply status', {timeout:30000},async t=>{
  const temporary=mkdtempSync(join(tmpdir(),'nexus-nas-settings-')),database=join(temporary,'test.sqlite');
  const seed=createService({dbPath:database,encryptionKey,adminEmail:'nas-http-admin',adminPassword,timezone:'UTC'}),actor=seed.login('nas-http-admin',adminPassword).actor;
  const first=seed.createNas(actor,{name:'HTTP NAS one',ip:'192.0.2.50',exporter_ip:'192.0.2.50',coa_port:3799,secret:legacySecret}),second=seed.createNas(actor,{name:'HTTP NAS two',ip:'192.0.2.51',exporter_ip:'192.0.2.51',coa_port:1700,secret:'SecondHTTPRadiusSecret'});
  seed.createReseller(actor,{name:'HTTP NAS reseller',email:'nas-http-reseller@example.test',password:'ResellerPassword!123'});
  const initialRevision=seed.nasConfigurationRevision();seed.close();
  const port=await freePort(),internal=await freePort(),flow=await freePort(true),base=`http://127.0.0.1:${port}`;
  const radiusToken=randomBytes(32).toString('hex'),socketPath=process.platform==='win32'?`\\\\.\\pipe\\nexus-nas-test-${randomUUID()}`:join(temporary,'broker.sock');
  const privateMarker='PRIVATE-BROKER-CREDENTIAL-/etc/accel-radius/private.key',calls=[],jobs=new Map();let acceptedJobs=0;
  let brokerState={supported:true,busy:false,can_sync:true,applied_revision:null,last_applied_at:null,job:null,error:null,private_diagnostics:privateMarker,clients:[{secret:legacySecret}]};
  const broker=http.createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks).toString('utf8');
    calls.push({method:req.method,path:req.url,body:raw?JSON.parse(raw):null});
    res.setHeader('Content-Type','application/json');
    if(req.method==='GET'&&req.url==='/nas/status'){res.end(JSON.stringify({data:brokerState}));return;}
    assert.equal(req.method,'POST');assert.equal(req.url,'/nas/sync');
    const data=JSON.parse(raw);assert.deepEqual(Object.keys(data),['request_id']);assert.match(data.request_id,/^[a-f0-9-]{36}$/);
    if(!jobs.has(data.request_id)){
      acceptedJobs++;jobs.set(data.request_id,{id:data.request_id,status:'queued',stage:'queued',started_at:new Date().toISOString(),finished_at:null,message:privateMarker,error:privateMarker,secret:legacySecret});
    }
    brokerState={...brokerState,busy:true,can_sync:false,job:jobs.get(data.request_id)};
    res.writeHead(202);res.end(JSON.stringify({data:brokerState}));
  });
  await new Promise((resolve,reject)=>{broker.once('error',reject);broker.listen(socketPath,resolve);});
  let logs='';const child=spawn(process.execPath,['src/server.mjs'],{cwd:fileURLToPath(new URL('..',import.meta.url)),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,BIND_ADDRESS:'127.0.0.1',PORT:String(port),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:database,ENCRYPTION_KEY:encryptionKey,RADIUS_API_TOKEN:radiusToken,ADMIN_USERNAME:'',ADMIN_EMAIL:'nas-http-admin',ADMIN_PASSWORD:adminPassword,TIMEZONE:'UTC',DEMO:'0',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:'',NEXUS_UPDATE_SOCKET:socketPath}});
  const exited=new Promise(resolve=>{child.once('exit',resolve);child.once('error',resolve);});for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk.toString()).slice(-8000);});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await Promise.race([exited,pause(3000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}broker.closeAllConnections();await new Promise(resolve=>broker.close(resolve));const checked=resolve(temporary);if(checked.startsWith(resolve(tmpdir())+sep)&&basename(checked).startsWith('nexus-nas-settings-'))rmSync(checked,{recursive:true,force:true,maxRetries:3});});
  let ready=false;for(let i=0;i<100&&child.exitCode===null;i++){try{if((await fetch(`${base}/healthz`,{signal:AbortSignal.timeout(200)})).ok){ready=true;break;}}catch{}await pause(50);}assert.ok(ready,logs);
  async function api(path,{method='GET',body,cookie,headers={}}={}){const response=await fetch(base+path,{method,signal:AbortSignal.timeout(5000),headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(['GET','HEAD'].includes(method)?{}:{'X-Requested-With':'accel-radius',Origin:base}),...(cookie?{Cookie:cookie}:{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,payload:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};}
  async function internalRequest({method='GET',body,headers={}}={}){
    return await new Promise((resolve,reject)=>{
      const request=http.request({host:'127.0.0.1',port:internal,path:'/internal/radius/clients',method,headers:{...(body===undefined?{}:{'Content-Length':Buffer.byteLength(body)}),...headers}},response=>{
        const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>{const raw=Buffer.concat(chunks).toString('utf8');resolve({status:response.statusCode,payload:raw?JSON.parse(raw):null});});
      });request.on('error',reject);request.setTimeout(5000,()=>request.destroy(new Error('Internal request timed out.')));request.end(body);
    });
  }
  const admin=await api('/api/auth/login',{method:'POST',body:{email:'nas-http-admin',password:adminPassword}}),partner=await api('/api/auth/login',{method:'POST',body:{email:'nas-http-reseller@example.test',password:'ResellerPassword!123'}}),path=`/api/nas/${first.id}`,body={revision:first.revision,name:'Saved NAS settings',secret:''};
  assert.equal((await api(path,{method:'PATCH',body})).status,401);
  assert.equal((await api(path,{method:'PATCH',body,cookie:partner.cookie})).status,403);
  assert.equal((await api(path,{method:'PATCH',body,cookie:admin.cookie,headers:{'X-Requested-With':''}})).status,403);
  assert.equal((await api(path,{method:'PATCH',body,cookie:admin.cookie,headers:{Origin:'https://untrusted.example'}})).status,403);
  // Authorization and request validation must finish before the privileged broker is contacted.
  assert.equal((await api('/api/nas/status')).status,401);
  assert.equal((await api('/api/nas/status',{cookie:partner.cookie})).status,403);
  const requestId=randomUUID(),syncBody={request_id:requestId};
  assert.equal((await api('/api/nas/sync',{method:'POST',body:syncBody})).status,401);
  assert.equal((await api('/api/nas/sync',{method:'POST',body:syncBody,cookie:partner.cookie})).status,403);
  assert.equal((await api('/api/nas/sync',{method:'POST',body:syncBody,cookie:admin.cookie,headers:{'X-Requested-With':''}})).status,403);
  assert.equal((await api('/api/nas/sync',{method:'POST',body:syncBody,cookie:admin.cookie,headers:{Origin:'https://untrusted.example'}})).status,403);
  assert.equal((await api('/api/nas/sync',{method:'POST',body:syncBody,cookie:admin.cookie,headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
  for(const invalid of [{},{request_id:'not-a-uuid'},{request_id:requestId,clients:[{ip:first.ip,secret:legacySecret}]},{request_id:requestId,path:'/etc/freeradius/clients.conf'},{request_id:requestId,secret:legacySecret},{request_id:requestId,command:'restart'},[]]){
    assert.equal((await api('/api/nas/sync',{method:'POST',body:invalid,cookie:admin.cookie})).status,400);
  }
  assert.equal((await api('/api/nas/sync',{method:'POST',body:syncBody,cookie:admin.cookie,headers:{'Content-Type':'text/plain'}})).status,415);
  assert.equal((await api('/api/nas/sync',{method:'POST',body:{request_id:requestId,padding:'x'.repeat(2100)},cookie:admin.cookie})).status,413);
  for(const [endpoint,method] of [['/api/nas/sync','GET'],['/api/nas/sync','PATCH'],['/api/nas/status','POST'],['/api/nas/status','DELETE']])assert.equal((await api(endpoint,{method,cookie:admin.cookie})).status,405);
  assert.equal(calls.length,0);
  const status=await api('/api/nas/status',{cookie:admin.cookie});assert.equal(status.status,200);
  assert.equal(status.payload.data.current_revision,initialRevision);assert.equal(status.payload.data.applied_revision,null);assert.equal(status.payload.data.pending,true);
  assert.deepEqual(Object.keys(status.payload.data).sort(),['applied_revision','busy','can_sync','current_revision','error','job','last_applied_at','pending','supported']);
  const queued=await api('/api/nas/sync',{method:'POST',body:{request_id:requestId.toUpperCase()},cookie:admin.cookie});
  assert.equal(queued.status,202);assert.equal(queued.payload.data.job.id,requestId);assert.equal(queued.payload.data.job.message,'Waiting to apply RADIUS clients.');assert.equal(queued.payload.data.job.error,null);
  assert.deepEqual(Object.keys(queued.payload.data.job).sort(),['error','finished_at','id','message','stage','started_at','status']);
  const replay=await api('/api/nas/sync',{method:'POST',body:syncBody,cookie:admin.cookie});assert.equal(replay.status,202);assert.equal(replay.payload.data.job.id,requestId);assert.equal(acceptedJobs,1);
  assert.deepEqual(calls,[{method:'GET',path:'/nas/status',body:null},{method:'POST',path:'/nas/sync',body:syncBody},{method:'POST',path:'/nas/sync',body:syncBody}]);
  for(const payload of [status.payload,queued.payload,replay.payload])for(const secret of [legacySecret,privateMarker,radiusToken])assert.ok(!JSON.stringify(payload).includes(secret));
  // The secret-bearing endpoint is internal-only and does not accept cookie authentication or bodies.
  assert.equal((await api('/internal/radius/clients',{cookie:admin.cookie,headers:{Authorization:`Bearer ${radiusToken}`}})).status,404);
  assert.equal((await internalRequest()).status,401);assert.equal((await internalRequest({headers:{Cookie:admin.cookie}})).status,401);
  assert.equal((await internalRequest({headers:{Authorization:'Bearer wrong-token'}})).status,401);
  const internalHeaders={Authorization:`Bearer ${radiusToken}`};
  for(const method of ['POST','PUT','PATCH','DELETE','HEAD'])assert.equal((await internalRequest({method,headers:internalHeaders})).status,405);
  assert.equal((await internalRequest({headers:internalHeaders,body:'{}'})).status,400);
  assert.equal((await internalRequest({headers:{...internalHeaders,'Transfer-Encoding':'chunked'}})).status,400);
  const snapshot=await internalRequest({headers:{...internalHeaders,'Content-Length':'0'}});assert.equal(snapshot.status,200);
  assert.deepEqual(Object.keys(snapshot.payload).sort(),['clients','revision']);assert.equal(snapshot.payload.revision,initialRevision);
  assert.deepEqual(snapshot.payload.clients.sort((a,b)=>a.ip.localeCompare(b.ip)),[{ip:first.ip,secret:legacySecret},{ip:second.ip,secret:'SecondHTTPRadiusSecret'}]);
  brokerState={...brokerState,busy:false,can_sync:true,applied_revision:snapshot.payload.revision,last_applied_at:new Date().toISOString(),job:{...brokerState.job,status:'succeeded',stage:'complete',finished_at:new Date().toISOString()}};
  const applied=await api('/api/nas/status',{cookie:admin.cookie});assert.equal(applied.payload.data.pending,false);assert.equal(applied.payload.data.job.message,'RADIUS clients applied.');
  assert.equal((await api(path,{method:'PATCH',body:{name:'No revision'},cookie:admin.cookie})).status,428);
  assert.equal((await api(path,{method:'PATCH',body:{...body,command:'whoami'},cookie:admin.cookie})).status,400);
  assert.equal((await api(`/api/nas/unknown`,{method:'PATCH',body,cookie:admin.cookie})).status,404);
  const saved=await api(path,{method:'PATCH',body,cookie:admin.cookie});assert.equal(saved.status,200);assert.equal(saved.payload.data.name,'Saved NAS settings');assert.notEqual(saved.payload.data.revision,first.revision);assert.equal(saved.payload.data.secret,undefined);
  const changed=await api('/api/nas/status',{cookie:admin.cookie});assert.equal(changed.payload.data.pending,true);assert.equal(changed.payload.data.applied_revision,initialRevision);assert.notEqual(changed.payload.data.current_revision,initialRevision);
  const updatedSnapshot=await internalRequest({headers:internalHeaders});assert.equal(updatedSnapshot.payload.revision,changed.payload.data.current_revision);assert.deepEqual(updatedSnapshot.payload.clients.sort((a,b)=>a.ip.localeCompare(b.ip)),snapshot.payload.clients);
  brokerState={...brokerState,busy:false,can_sync:true,job:{...brokerState.job,status:'failed',stage:'failed',message:privateMarker,error:privateMarker,finished_at:new Date().toISOString()},error:privateMarker};
  const failed=await api('/api/nas/status',{cookie:admin.cookie});assert.equal(failed.payload.data.pending,true);assert.equal(failed.payload.data.job.message,'RADIUS clients could not be applied. Your saved NAS settings are kept.');assert.equal(failed.payload.data.job.error,failed.payload.data.job.message);assert.match(failed.payload.data.error,/temporarily unavailable/);assert.ok(!JSON.stringify(failed.payload).includes(privateMarker));
  assert.equal((await api(path,{method:'PATCH',body,cookie:admin.cookie})).status,409);
  assert.equal((await api(path,{method:'DELETE',cookie:admin.cookie})).status,404);
  const list=await api('/api/nas',{cookie:admin.cookie});assert.equal(list.payload.data.length,2);assert.equal(list.payload.data.find(row=>row.id===second.id).revision,second.revision);assert.ok(!JSON.stringify(list.payload).includes(legacySecret));assert.ok(!JSON.stringify(saved.payload).includes(legacySecret));
  for(const payload of [list.payload,saved.payload,changed.payload,failed.payload])for(const secret of [legacySecret,'SecondHTTPRadiusSecret',privateMarker,radiusToken])assert.ok(!JSON.stringify(payload).includes(secret));
  assert.ok(!logs.includes(legacySecret));assert.ok(!logs.includes('SecondHTTPRadiusSecret'));assert.ok(!logs.includes(radiusToken));
});
