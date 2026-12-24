import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import dgram from 'node:dgram';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createService} from '../src/service.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const pause=milliseconds=>new Promise(done=>setTimeout(done,milliseconds));
const password=()=>randomBytes(24).toString('base64url');
async function freePort(udp=false){
 const socket=udp?dgram.createSocket('udp4'):createServer();
 await new Promise((done,reject)=>{socket.once('error',reject);udp?socket.bind(0,'127.0.0.1',done):socket.listen(0,'127.0.0.1',done);});
 const value=socket.address().port;await new Promise(done=>socket.close(done));return value;
}

function startupFailureCode(stderr){
 for(const code of['EADDRINUSE','EACCES','EPERM','ENOENT','ERR_MODULE_NOT_FOUND','ERR_SYSTEM_ERROR','ERR_SQLITE_ERROR','ERR_SOCKET_BAD_PORT','SQLITE_BUSY','SQLITE_CONSTRAINT','ENETUNREACH','EHOSTUNREACH'])if(new RegExp('\\b'+code+'\\b').test(stderr))return code;
 if(/Set independent ENCRYPTION_KEY/.test(stderr))return'CONFIG_KEYS_INVALID';
 if(/Set ADMIN_USERNAME/.test(stderr))return'CONFIG_ADMIN_INVALID';
 if(/External HTTP requires/.test(stderr))return'CONFIG_TLS_REQUIRED';
 if(/Internal RADIUS HTTP must/.test(stderr))return'CONFIG_BIND_INVALID';
 if(/package\.json must contain/.test(stderr))return'PACKAGE_VERSION_INVALID';
 if(/Invalid flow collector port/.test(stderr))return'COLLECTOR_PORT_INVALID';
 return stderr?'UNCLASSIFIED_STARTUP_FAILURE':'NO_STARTUP_DIAGNOSTIC';
}

async function isolated(t){
 const checkedRoot=realpathSync(tmpdir());
 const directory=mkdtempSync(join(checkedRoot,'reference-auth-log-http-')),dbPath=join(directory,'application.sqlite');
 let child,exited,inspection;
 t.after(async()=>{
  if(child){
   if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
   await Promise.race([exited,pause(3000)]);
   if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}
  }
  inspection?.close();
  const checked=realpathSync(directory);
  if(dirname(checked)!==checkedRoot||!basename(checked).startsWith('reference-auth-log-http-')||checked!==resolve(directory))throw new Error('Refusing unsafe authentication HTTP fixture cleanup');
  rmSync(checked,{recursive:true,force:true,maxRetries:3});
 });
 const encryptionKey=randomBytes(32).toString('hex'),radiusToken=randomBytes(32).toString('hex');
 const adminLogin='auth-log-http-admin',adminPassword=password(),resellerPassword=password(),readerPassword=password();
 const seed=createService({dbPath,encryptionKey,timezone:'UTC',adminEmail:adminLogin,adminPassword});
 let partners,users,nas,group,reader;
 try{
  const actor=seed.login(adminLogin,adminPassword).actor;
  const plan=seed.createPlan(actor,{name:'Synthetic auth history service',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:10000,up_kbps:1000,fup_down_kbps:1000,fup_up_kbps:100});
  partners=[1,2].map(n=>seed.createReseller(actor,{name:`Auth history partner ${n}`,email:`auth-log-http-partner-${n}@example.test`,password:resellerPassword}));
  users=partners.map((partner,n)=>seed.createSubscriber(actor,{name:`Auth history subscriber ${n+1}`,username:`auth-log-http-user-${n+1}`,password:password(),plan_id:plan.id,reseller_id:partner.id}));
  nas=seed.createNas(actor,{name:'Synthetic loopback history NAS',ip:'127.0.0.1',exporter_ip:'127.0.0.1',secret:password(),rate_profile:'filter-id'});
  const ref=async(path,body)=>{const result=await seed.referenceRequest({actor,method:'POST',path,body,query:{}});assert.ok(result);return result.data;};
  group=await ref('/permissions/groups',{name:'Authentication history viewers',permissions:['view_users','view_logs']});
  const profile=await ref('/readonly-users',{name:'Authentication history reader',username:'auth-log-http-reader',reseller_ids:[partners[0].id],permission_group_ids:[group.id],disabled:false});
  reader=await ref(`/readonly-users/${profile.id}/activate`,{revision:profile.revision,reseller_id:partners[0].id,password:readerPassword});
  assert.equal(reader.login_enabled,true);
 }finally{await seed.close();}
 const used=new Set();
 async function distinctPort(udp=false){let value;do{value=await freePort(udp);}while(used.has(value));used.add(value);return value;}
 let base,internalBase;
 for(let attempt=0;attempt<3;attempt++){
 const external=await distinctPort(),internal=await distinctPort(),flow=await distinctPort(true);
 base=`http://127.0.0.1:${external}`,internalBase=`http://127.0.0.1:${internal}`;
 child=spawn(process.execPath,['src/server.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'test',DEMO:'0',BIND_ADDRESS:'127.0.0.1',PORT:String(external),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:dbPath,ENCRYPTION_KEY:encryptionKey,RADIUS_API_TOKEN:radiusToken,ADMIN_USERNAME:adminLogin,ADMIN_EMAIL:'',ADMIN_PASSWORD:adminPassword,TIMEZONE:'UTC',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:base,NEXUS_UPDATE_SOCKET:join(directory,'no-privileged-broker.sock')}});
 exited=new Promise(done=>{child.once('exit',done);child.once('error',done);});
 child.stdout.on('data',()=>{});let diagnostic='';child.stderr.on('data',chunk=>{diagnostic=(diagnostic+chunk.toString('utf8')).slice(-8192);});
 let ready=false;
 for(let n=0;n<240&&child.exitCode===null&&child.signalCode===null;n++){
  try{if((await fetch(base+'/healthz',{signal:AbortSignal.timeout(250)})).ok){ready=true;break;}}catch{}
  await pause(50);
 }
 if(ready)break;
 const code=startupFailureCode(diagnostic);
 // A released ephemeral port may be claimed before the child binds it.
 if(code==='EADDRINUSE'&&child.exitCode!==null&&attempt<2)continue;
 assert.fail('Isolated loopback startup failed ('+code+', exit='+child.exitCode+', signal='+child.signalCode+')');
 }
 inspection=new DatabaseSync(dbPath,{readOnly:true});
 async function request(origin,path,{method='GET',body,raw,cookie,bearer,headers={}}={}){
  const encoded=raw??(body===undefined?undefined:JSON.stringify(body));
  const response=await fetch(origin+path,{method,signal:AbortSignal.timeout(10000),headers:{...(encoded===undefined?{}:{'Content-Type':'application/json'}),...(origin===base&&!['GET','HEAD'].includes(method)?{'X-Requested-With':'accel-radius',Origin:base}:{}),...(cookie?{Cookie:cookie}:{}),...(bearer?{Authorization:`Bearer ${bearer}`} :{}),...headers},...(encoded===undefined?{}:{body:encoded})});
  const text=await response.text();let payload=null;
  if(text){try{payload=JSON.parse(text);}catch{assert.fail(`HTTP ${response.status} returned non-JSON for ${path}`);}}
  return{status:response.status,payload,text,cookie:response.headers.get('set-cookie')?.split(';')[0]};
 }
 const api=(path,options)=>request(base,path,options),internalRequest=(options={})=>request(internalBase,'/internal/radius/post-auth',{method:'POST',bearer:radiusToken,...options});
 const login=(username,secret)=>api('/api/auth/login',{method:'POST',body:{username,password:secret}});
 const admin=await login(adminLogin,adminPassword),owner=await login(partners[0].email,resellerPassword),other=await login(partners[1].email,resellerPassword),readonly=await login(reader.username,readerPassword);
 for(const session of[admin,owner,other,readonly]){assert.equal(session.status,200);assert.ok(session.cookie);}
 const rows=()=>inspection.prepare('SELECT * FROM reference_auth_reply_events ORDER BY seq').all().map(row=>({...row}));
 const business=()=>Object.fromEntries(['subscribers','invoices','payments','sessions','daily_usage','policy_monthly_usage'].map(name=>[name,inspection.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all().map(row=>({...row}))]));
 const fact=(patch={})=>({nas_ip:nas.ip,username_hex:Buffer.from(users[0].username).toString('hex'),reply_code:'Access-Reject',...patch});
 return{api,internalRequest,inspection,rows,business,fact,admin,owner,other,readonly,users,nas,group,encryptionKey,radiusToken};
}

test('actual HTTP authentication reply history is internal-only, bounded, private and scoped',{timeout:60000},async t=>{
 const f=await isolated(t),path=id=>`/api/reference/users/${id}/logs/authentication-replies`;

 await t.test('the private listener accepts only its bearer and the public listener never exposes the hook',async()=>{
  const before=f.rows();
  for(const bearer of['', 'incorrect-synthetic-bearer'])assert.equal((await f.internalRequest({bearer,body:f.fact()})).status,401);
  assert.equal((await f.internalRequest({bearer:'',cookie:f.admin.cookie,body:f.fact()})).status,401);
  for(const method of['GET','PUT'])assert.equal((await f.internalRequest({method})).status,405);
  assert.equal((await f.api('/internal/radius/post-auth',{method:'POST',bearer:f.radiusToken,body:f.fact()})).status,404);
  assert.equal((await f.api('/internal/radius/post-auth',{bearer:f.radiusToken,cookie:f.admin.cookie})).status,404);
  assert.deepEqual(f.rows(),before);
 });

 await t.test('strict transport rejects content types, oversized bodies, invalid JSON and credential-bearing fields',async()=>{
  const before=f.rows();
  assert.equal((await f.internalRequest({raw:JSON.stringify(f.fact()),headers:{'Content-Type':'text/plain'}})).status,415);
  assert.equal((await f.internalRequest({raw:'{"padding":"'+'x'.repeat(4096)+'"}'})).status,413);
  assert.equal((await f.internalRequest({raw:'{'})).status,400);
  for(const patch of[{password:'SyntheticPPPPassword'},{'User-Password':'SyntheticPPPPassword'},{secret:'SyntheticNASSecret'},{username:f.users[0].username},{event_at:'2001-01-01T00:00:00Z'},{unexpected:true}])assert.equal((await f.internalRequest({body:f.fact(patch)})).status,400);
  for(const username_hex of['1','gg','ff','610062'])assert.equal((await f.internalRequest({body:f.fact({username_hex})})).status,400);
  assert.equal((await f.internalRequest({body:f.fact({nas_ip:'192.0.2.253'})})).status,403);
  assert.deepEqual(f.rows(),before);
 });

 await t.test('reported reject and accept facts are independent of credentials, payments and accounting',async()=>{
  const before=f.business();
  for(const reply_code of['Access-Reject','Access-Accept']){
   const response=await f.internalRequest({body:f.fact({reply_code})});assert.equal(response.status,204);assert.equal(response.text,'');
  }
  const response=await f.internalRequest({body:f.fact({username_hex:Buffer.from(f.users[1].username).toString('hex'),reply_code:'Access-Reject'})});assert.equal(response.status,204);
  const rows=f.rows();assert.deepEqual(rows.map(row=>row.reply_code),['Access-Reject','Access-Accept','Access-Reject']);
  assert.deepEqual(rows.map(row=>row.subscriber_id),[f.users[0].id,f.users[0].id,f.users[1].id]);
  for(const row of rows){assert.equal(row.nas_id,f.nas.id);assert.equal(row.nas_ip,'127.0.0.1');assert.match(row.event_at,/Z$/);assert.equal(row.username_fingerprint,null);}
  assert.deepEqual(f.business(),before);
 });

 await t.test('deduplication binds the complete event and unknown names remain keyed fingerprints',async()=>{
  const event_id='synthetic-http-event:1',payload=f.fact({event_id});
  assert.equal((await f.internalRequest({body:payload})).status,204);const before=f.rows();
  assert.equal((await f.internalRequest({body:payload})).status,204);assert.deepEqual(f.rows(),before);
  assert.equal((await f.internalRequest({body:{...payload,reply_code:'Access-Accept'}})).status,409);assert.deepEqual(f.rows(),before);
  const known=before.at(-1),hmac=(domain,value)=>createHmac('sha256',Buffer.from(f.encryptionKey,'hex')).update(domain+'\0').update(JSON.stringify(value)).digest('hex');
  assert.equal(known.dedup_key,hmac('nexus-reference-auth-reply-id-v1',[f.nas.id,event_id]));
  assert.equal(known.payload_hmac,hmac('nexus-reference-auth-reply-payload-v1',[f.nas.id,f.nas.ip,f.users[0].username,'Access-Reject']));
  const unknown='unknown"\\%{User-Password}é',result=await f.internalRequest({body:f.fact({username_hex:Buffer.from(unknown).toString('hex'),reply_code:'Access-Reject',event_id:'synthetic-http-unknown:1'})});
  assert.equal(result.status,204);assert.equal(result.text,'');const row=f.rows().at(-1);
  assert.equal(row.subscriber_id,null);assert.equal(row.username,null);assert.equal(row.username_fingerprint,hmac('nexus-reference-auth-reply-unknown-user-v1',unknown));
  assert.notEqual(row.username_fingerprint,createHash('sha256').update(unknown).digest('hex'));
  const stored=JSON.stringify(f.rows());for(const secret of[unknown,event_id,'SyntheticPPPPassword',f.encryptionKey,f.radiusToken])assert.equal(stored.includes(secret),false);
 });

 await t.test('public history uses session authentication and current reseller ownership',async()=>{
  assert.equal((await f.api(path(f.users[0].id))).status,401);
  assert.equal((await f.api(path(f.users[0].id),{bearer:f.radiusToken})).status,401);
  assert.equal((await f.api(path(f.users[0].id),{cookie:'ar_session='+'A'.repeat(43),headers:{'X-Actor-Role':'admin'}})).status,401);
  for(const session of[f.admin,f.owner]){
   const result=await f.api(path(f.users[0].id),{cookie:session.cookie});assert.equal(result.status,200);assert.equal(result.payload.data.total,3);
   assert.equal(result.payload.data.evidence,'freeradius_post_auth');assert.equal(result.payload.data.historical_backfill,false);
   for(const item of result.payload.data.items)assert.deepEqual(Object.keys(item).sort(),['id','subscriber_id','username','nas_id','nas_ip','nas_name','reply_code','event_at'].sort());
   assert.equal(JSON.stringify(result.payload).includes('username_fingerprint'),false);assert.equal(JSON.stringify(result.payload).includes('payload_hmac'),false);
  }
  assert.equal((await f.api(path(f.users[1].id),{cookie:f.owner.cookie})).status,404);
  assert.equal((await f.api(path(f.users[0].id),{cookie:f.other.cookie})).status,404);
  assert.equal((await f.api(path(f.users[1].id),{cookie:f.other.cookie})).payload.data.total,1);
 });

 await t.test('activated readonly accounts require both current log and user view grants',async()=>{
  assert.equal(f.readonly.payload.data.read_only,true);
  assert.equal((await f.api(path(f.users[0].id),{cookie:f.readonly.cookie})).status,200);
  assert.equal((await f.api(path(f.users[1].id),{cookie:f.readonly.cookie})).status,404);
  let group=f.group;
  for(const permissions of[['view_users'],['view_users','view_logs'],['view_logs']]){
   const changed=await f.api(`/api/reference/permissions/groups/${group.id}`,{method:'PATCH',cookie:f.admin.cookie,body:{revision:group.revision,permissions}});
   assert.equal(changed.status,200);group=changed.payload.data;
   const viewed=await f.api(path(f.users[0].id),{cookie:f.readonly.cookie});assert.equal(viewed.status,permissions.length===2?200:403);
  }
 });
});
