import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import dgram from 'node:dgram';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createService} from '../src/service.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const prefix='reference-nases-http-';
const pause=milliseconds=>new Promise(done=>setTimeout(done,milliseconds));
const password=()=>randomBytes(24).toString('base64url');
const collection='/api/reference/nases';
const itemPath=id=>`${collection}/${encodeURIComponent(id)}`;
const revisions=row=>({revision:row.revision,metadata_revision:row.metadata_revision});
// Child startup output stays private and bounded. A failed assertion may show
// only this fixed category, never paths, environment values or credentials.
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
function startupException(stderr){
 const classes=new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','SystemError','AggregateError']);
 const match=stderr.match(/^(\w*Error)(?: \[([A-Z][A-Z0-9_]{1,63})\])?:/m);
 const exception=match&&classes.has(match[1])?match[1]:'unknown';
 const bracketCode=match?.[2]??'none';
 const files=new Set(['server.mjs','service.mjs','db.mjs','reference-nases.mjs','service-policies.mjs','security.mjs','ip.mjs','coa.mjs','reference-system.mjs','reference-subscribers.mjs','reference-auth.mjs','reference-access.mjs','reference-punishment.mjs','reference-telemetry.mjs','reference-auth-log.mjs','reference-purchases.mjs','service-commerce.mjs','imported-service.mjs','rate-profile.mjs','billing-term.mjs','netflow.mjs','reference-reports.mjs','reference-operations.mjs','reference-user-controls.mjs','reference-documents.mjs','reference-refunds.mjs','reference-refill-cancel.mjs','reference-diagnostics.mjs','reference-policy-observer.mjs','ui-preferences.mjs','update-client.mjs','nas-client.mjs','system-client.mjs']);
 const stack=[];
 for(const item of stderr.matchAll(/[/\\]([A-Za-z0-9_-]{1,80}\.mjs):(\d{1,7})(?::(\d{1,7}))?/g))if(files.has(item[1])&&stack.length<5)stack.push(`${item[1]}:${item[2]}${item[3]?':'+item[3]:''}`);
 return{exception,bracket_code:bracketCode,stack:[...new Set(stack)]};
}

async function freePort(udp=false){
 const socket=udp?dgram.createSocket('udp4'):createServer();
 await new Promise((done,reject)=>{socket.once('error',reject);udp?socket.bind(0,'127.0.0.1',done):socket.listen(0,'127.0.0.1',done);});
 const value=socket.address().port;
 await new Promise(done=>socket.close(done));
 return value;
}

async function isolated(t){
 const checkedRoot=realpathSync(tmpdir());
 const directory=mkdtempSync(join(checkedRoot,prefix)),dbPath=join(directory,'application.sqlite');
 let child,exited,inspection;
 t.after(async()=>{
  if(child){
   if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
   await Promise.race([exited,pause(3000)]);
   if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await Promise.race([exited,pause(3000)]);}
   assert.ok(child.exitCode!==null||child.signalCode!==null,'Fixture server must stop before its database is removed');
  }
  inspection?.close();
  const checked=realpathSync(directory);
  if(dirname(checked)!==checkedRoot||!basename(checked).startsWith(prefix)||checked!==resolve(directory))throw new Error('Refusing unsafe NAS HTTP fixture cleanup');
  rmSync(checked,{recursive:true,force:true,maxRetries:3});
 });
 const encryptionKey=randomBytes(32).toString('hex'),radiusToken=randomBytes(32).toString('hex');
 const adminLogin='nases-http-admin',adminPassword=password(),resellerPassword=password();
 const seed=createService({dbPath,encryptionKey,timezone:'UTC',adminEmail:adminLogin,adminPassword});
 let sessionNas,authNas,partner;
 try{
  const actor=seed.login(adminLogin,adminPassword).actor;
  partner=seed.createReseller(actor,{name:'Synthetic NAS HTTP reseller',email:'nases-http-reseller@example.test',password:resellerPassword});
  const plan=seed.createPlan(actor,{name:'Synthetic NAS HTTP service',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:10000,up_kbps:1000,fup_down_kbps:1000,fup_up_kbps:100});
  const subscriber=seed.createSubscriber(actor,{name:'Synthetic NAS history user',username:'nases-http-history-user',password:password(),plan_id:plan.id,reseller_id:partner.id});
  const invoice=seed.listInvoices(actor).find(row=>row.subscriber_id===subscriber.id);
  seed.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'SYNTHETIC-NASES-HTTP-PAYMENT'});
  sessionNas=seed.createNas(actor,{name:'Synthetic NAS with session history',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:password(),rate_profile:'filter-id'});
  authNas=seed.createNas(actor,{name:'Synthetic NAS with auth history',ip:'127.0.0.3',exporter_ip:'127.0.0.3',secret:password(),rate_profile:'filter-id'});
  seed.accounting({'NAS-IP-Address':sessionNas.ip,'User-Name':subscriber.username,'Acct-Session-Id':'synthetic-nases-history','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.10.2'});
  // The deletion guard needs retained history, not an active subscriber. End
  // this synthetic session before the child starts its real reconciliation
  // timer, so this HTTP-only fixture cannot send CoA to any access server.
  seed.accounting({'NAS-IP-Address':sessionNas.ip,'User-Name':subscriber.username,'Acct-Session-Id':'synthetic-nases-history','Acct-Status-Type':'Stop','Framed-IP-Address':'100.64.10.2'});
  assert.ok(seed.listSessions(actor).find(row=>row.nas_id===sessionNas.id)?.ended_at);
  assert.deepEqual(seed.pendingActions(),[],'The HTTP-only fixture must not queue any network policy actions');
  seed.recordRadiusPostAuth({nas_ip:authNas.ip,username_hex:Buffer.from(subscriber.username).toString('hex'),reply_code:'Access-Reject'});
 }finally{await seed.close();}
 const used=new Set();
 async function distinctPort(udp=false){let value;do{value=await freePort(udp);}while(used.has(value));used.add(value);return value;}
 const external=await distinctPort(),internal=await distinctPort(),flow=await distinctPort(true),base=`http://127.0.0.1:${external}`;
 const brokerSocket=process.platform==='win32'?`\\\\.\\pipe\\${prefix}${randomBytes(12).toString('hex')}`:join(directory,'no-privileged-broker.sock');
 child=spawn(process.execPath,['src/server.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'test',DEMO:'0',BIND_ADDRESS:'127.0.0.1',PORT:String(external),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:dbPath,ENCRYPTION_KEY:encryptionKey,RADIUS_API_TOKEN:radiusToken,ADMIN_USERNAME:adminLogin,ADMIN_EMAIL:'',ADMIN_PASSWORD:adminPassword,TIMEZONE:'UTC',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:base,NEXUS_UPDATE_SOCKET:brokerSocket}});
 exited=new Promise(done=>{child.once('exit',done);child.once('error',done);});
 // Consume child output without echoing generated credentials or cookies.
 let startupStderr='';
 child.stdout.on('data',()=>{});child.stderr.on('data',chunk=>{startupStderr=(startupStderr+chunk.toString('utf8')).slice(-8192);});
 let ready=false;
 for(let attempt=0;attempt<120&&child.exitCode===null;attempt++){
  try{if((await fetch(base+'/healthz',{signal:AbortSignal.timeout(250)})).ok){ready=true;break;}}catch{}
  await pause(50);
 }
 const code=startupFailureCode(startupStderr),exception=startupException(startupStderr);startupStderr='';
 const exitCode=Number.isInteger(child.exitCode)?child.exitCode:'pending';
 const signal=['SIGABRT','SIGBUS','SIGFPE','SIGILL','SIGINT','SIGKILL','SIGSEGV','SIGTERM'].includes(child.signalCode)?child.signalCode:'none';
 assert.equal(ready,true,`The isolated loopback application must become ready (startup_code=${code}; exit_code=${exitCode}; signal=${signal}; exception=${JSON.stringify(exception)})`);
 inspection=new DatabaseSync(dbPath,{readOnly:true});
 async function api(path,{method='GET',body,cookie,bearer,csrf=true,headers={}}={}){
  const response=await fetch(base+path,{method,signal:AbortSignal.timeout(10000),headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(csrf&&!['GET','HEAD'].includes(method)?{'X-Requested-With':'accel-radius',Origin:base}:{}),...(cookie?{Cookie:cookie}:{}),...(bearer?{Authorization:`Bearer ${bearer}`} :{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let payload=null;
  if(text){try{payload=JSON.parse(text);}catch{assert.fail(`HTTP ${response.status} must return JSON for ${path}`);}}
  return{status:response.status,payload,headers:response.headers,cookie:response.headers.get('set-cookie')?.split(';')[0]};
 }
 const login=(username,secret)=>api('/api/auth/login',{method:'POST',body:{username,password:secret}});
 const admin=await login(adminLogin,adminPassword),reseller=await login(partner.email,resellerPassword);
 for(const session of[admin,reseller]){assert.equal(session.status,200);assert.ok(session.cookie);}
 const audits=()=>inspection.prepare('SELECT * FROM audit ORDER BY rowid').all().map(row=>({...row}));
 const history=()=>Object.fromEntries(['sessions','reference_auth_reply_events'].map(name=>[name,inspection.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all().map(row=>({...row}))]));
 const nativeRows=()=>inspection.prepare('SELECT * FROM nas ORDER BY id').all().map(row=>({...row}));
 const secrets=[];
 function assertPublic(value){
  const serialized=JSON.stringify(value);
  for(const secret of[...secrets,encryptionKey,radiusToken,...nativeRows().map(row=>row.secret)])assert.equal(serialized.includes(secret),false,'Public NAS responses must omit plaintext secrets, storage ciphertext and server keys');
  function walk(node){
   if(!node||typeof node!=='object')return;
   for(const[key,child]of Object.entries(node)){
    assert.equal(['secret','api_password','secrets_json','payload_json','ciphertext'].includes(key),false,`Public NAS responses must omit ${key}`);
    walk(child);
   }
  }
  walk(value);
 }
 return{api,admin,reseller,inspection,audits,history,nativeRows,assertPublic,secrets,sessionNas,authNas};
}

test('Reference Nases HTTP routes enforce permissions, secret privacy, revisions and bounded native changes',{timeout:60000},async t=>{
 const f=await isolated(t),{api,admin,reseller}=f;
 let row;
 const radiusSecret=password(),apiPassword=password();f.secrets.push(radiusSecret,apiPassword);
 const createBody={name:'Synthetic editable HTTP NAS',ip:'192.0.2.110',exporter_ip:'192.0.2.111',secret:radiusSecret,coa_port:3799,rate_profile:'filter-id',type:'mikrotik',api_user:'synthetic-api-user',api_password:apiPassword,api_port:8728,counters_enabled:true,expired_pool_cidr:'100.100.0.45/22'};

 await t.test('sessions and administrator authority protect every NAS action',async()=>{
  const before=f.nativeRows(),auditBefore=f.audits();
  assert.equal((await api(collection)).status,401);
  assert.equal((await api(collection,{bearer:'synthetic-forged-bearer'})).status,401);
  assert.equal((await api(collection,{cookie:'ar_session='+'A'.repeat(43),headers:{'X-Actor-Role':'admin'}})).status,401);
  for(const[path,method,body]of[[collection,'GET'],[itemPath(f.sessionNas.id),'GET'],[collection,'POST',createBody],[itemPath(f.sessionNas.id),'PATCH',{name:'Forbidden',...revisions(f.sessionNas)}],[itemPath(f.sessionNas.id),'DELETE',{confirm_name:f.sessionNas.name,...revisions(f.sessionNas)}],[itemPath(f.sessionNas.id)+'/reveal','POST',{field:'secret'}]]){
   assert.equal((await api(path,{method,body,cookie:reseller.cookie,headers:{'X-Actor-Role':'admin','X-Reseller-Id':''}})).status,403,'Caller role headers must not elevate a reseller');
  }
  assert.equal((await api(collection,{method:'POST',body:createBody,cookie:admin.cookie,csrf:false})).status,403);
  assert.equal((await api(collection,{method:'POST',body:createBody,cookie:admin.cookie,headers:{Origin:'https://foreign.example'}})).status,403);
  assert.deepEqual(f.nativeRows(),before);assert.deepEqual(f.audits(),auditBefore);
 });

 await t.test('administrator list, creation and detail return only safe fields and actual capabilities',async()=>{
  const initial=await api(collection,{cookie:admin.cookie});assert.equal(initial.status,200);
  assert.ok(Array.isArray(initial.payload.data.items));assert.equal(initial.payload.data.items.length,2);
  for(const key of['summary','capabilities','collector'])assert.ok(initial.payload.data[key]&&typeof initial.payload.data[key]==='object',`NAS list must expose ${key}`);
  f.assertPublic(initial.payload);
  const created=await api(collection,{method:'POST',cookie:admin.cookie,body:createBody});assert.equal(created.status,201);
  assert.equal(created.payload.data.sync_required,true);row=created.payload.data.nas;
  assert.ok(row.id);assert.match(row.revision,/^[a-f0-9]{64}$/);assert.ok(Number.isSafeInteger(row.metadata_revision));
  assert.equal(row.name,createBody.name);assert.equal(row.ip,createBody.ip);assert.equal(row.type,'mikrotik');
  assert.equal(row.expired_pool_cidr,'100.100.0.0/22');
  assert.equal(row.accounting_method,'netflow');assert.equal(row.api_user,createBody.api_user);assert.equal(row.api_port,8728);assert.equal(row.counters_enabled,true);
  const detail=await api(itemPath(row.id),{cookie:admin.cookie});assert.equal(detail.status,200);assert.deepEqual(detail.payload.data,row);
  const listed=await api(collection,{cookie:admin.cookie});assert.equal(listed.status,200);assert.equal(listed.payload.data.items.length,3);
  for(const value of[created.payload,detail.payload,listed.payload])f.assertPublic(value);
 });

 await t.test('secrets require an explicit CSRF-protected audited no-store reveal',async()=>{
  const path=itemPath(row.id)+'/reveal',before=f.audits();
  assert.equal((await api(path,{method:'POST',cookie:admin.cookie,csrf:false,body:{field:'secret'}})).status,403);
  assert.equal((await api(path,{method:'POST',cookie:admin.cookie,body:{field:'encryption_key'}})).status,400);
  assert.equal((await api(path,{method:'POST',cookie:admin.cookie,body:{field:'secret',role:'admin'}})).status,400);
  assert.deepEqual(f.audits(),before,'Rejected reveal requests must not claim that a secret was revealed');
  for(const[field,value]of[['secret',radiusSecret],['api_password',apiPassword]]){
   const auditBefore=f.audits().length,result=await api(path,{method:'POST',cookie:admin.cookie,body:{field}});
   assert.equal(result.status,200);assert.deepEqual(result.payload.data,{field,value});assert.equal(result.headers.get('cache-control'),'no-store');
   const auditAfter=f.audits();assert.equal(auditAfter.length,auditBefore+1,'Every successful reveal must create an audit event');
   const logged=JSON.stringify(auditAfter.slice(auditBefore));for(const secret of f.secrets)assert.equal(logged.includes(secret),false,'Reveal audit must not contain the secret');
  }
  const detail=await api(itemPath(row.id),{cookie:admin.cookie});assert.equal(detail.status,200);f.assertPublic(detail.payload);
 });

 await t.test('strict fields and unavailable accounting/API actions fail without changing a NAS',async()=>{
  const before=f.nativeRows(),auditBefore=f.audits();
  assert.equal((await api(collection,{method:'POST',cookie:admin.cookie,body:{...createBody,api_password:'X'.repeat(17000)}})).status,413);
  assert.equal((await api(itemPath(row.id)+'/reveal',{method:'POST',cookie:admin.cookie,body:{field:'X'.repeat(17000)}})).status,413);
  for(const patch of[{collector_target:'127.0.0.1'},{role:'admin'},{type:'unsupported-vendor'},{api_port:0},{expired_pool_cidr:'0.0.0.0/0'}]){
   const body={...createBody,name:'Rejected synthetic NAS',ip:'192.0.2.120',exporter_ip:'192.0.2.121',...patch};
   assert.equal((await api(collection,{method:'POST',cookie:admin.cookie,body})).status,400);
  }
  for(const patch of[{accounting_method:'ip-accounting'},{ping_via_api:true}]){
   assert.equal((await api(collection,{method:'POST',cookie:admin.cookie,body:{...createBody,name:'Unsupported synthetic NAS',ip:'192.0.2.120',exporter_ip:'192.0.2.121',...patch}})).status,501);
   assert.equal((await api(itemPath(row.id),{method:'PATCH',cookie:admin.cookie,body:{...revisions(row),...patch}})).status,501);
  }
  assert.equal((await api(itemPath(row.id),{method:'PATCH',cookie:admin.cookie,body:{...revisions(row),collector_target:'127.0.0.1'}})).status,400);
  assert.deepEqual(f.nativeRows(),before);assert.deepEqual(f.audits(),auditBefore);
 });

 await t.test('native and metadata revisions independently reject stale writes and deletion',async()=>{
  const initial={...row};
  const native=await api(itemPath(row.id),{method:'PATCH',cookie:admin.cookie,body:{...revisions(row),name:'Synthetic renamed HTTP NAS'}});
  assert.equal(native.status,200);assert.equal(native.payload.data.sync_required,true);row=native.payload.data.nas;assert.notEqual(row.revision,initial.revision);
  const nativeBefore=f.nativeRows(),auditBefore=f.audits();
  assert.equal((await api(itemPath(row.id),{method:'PATCH',cookie:admin.cookie,body:{revision:initial.revision,metadata_revision:row.metadata_revision,name:'Stale native change'}})).status,409);
  assert.deepEqual(f.nativeRows(),nativeBefore);assert.deepEqual(f.audits(),auditBefore);
  const preMetadata={...row},metadata=await api(itemPath(row.id),{method:'PATCH',cookie:admin.cookie,body:{...revisions(row),api_user:'synthetic-updated-api-user',type:'linux'}});
  assert.equal(metadata.status,200);row=metadata.payload.data.nas;assert.ok(row.metadata_revision>preMetadata.metadata_revision);assert.equal(row.api_user,'synthetic-updated-api-user');assert.equal(row.type,'linux');
  const stale={revision:row.revision,metadata_revision:preMetadata.metadata_revision};
  assert.equal((await api(itemPath(row.id),{method:'PATCH',cookie:admin.cookie,body:{...stale,api_user:'Stale metadata change'}})).status,409);
  assert.equal((await api(itemPath(row.id),{method:'DELETE',cookie:admin.cookie,body:{...stale,confirm_name:row.name}})).status,409);
  const detail=await api(itemPath(row.id),{cookie:admin.cookie});assert.equal(detail.status,200);assert.deepEqual(detail.payload.data,row);f.assertPublic(detail.payload);
 });

 await t.test('internal NAS metadata cannot be listed or changed through generic preferences',async()=>{
  const path=`/api/reference/settings/preferences/nas:${row.id}`,before=f.nativeRows();
  assert.equal((await api(path,{cookie:admin.cookie})).status,404);
  assert.equal((await api(path,{method:'PATCH',cookie:admin.cookie,body:{revision:row.metadata_revision,values:{api_user:'Generic bypass',api_password:'SyntheticForbiddenPassword'}}})).status,404);
  const poolPath=`/api/reference/settings/preferences/nas-expired-pool:${row.id}`;
  assert.equal((await api(poolPath,{cookie:admin.cookie})).status,404);
  assert.equal((await api(poolPath,{method:'PATCH',cookie:admin.cookie,body:{revision:row.metadata_revision,values:{expired_pool_cidr:'100.100.4.0/22'}}})).status,404);
  const listed=await api('/api/reference/settings/preferences',{cookie:admin.cookie});assert.equal(listed.status,200);f.assertPublic(listed.payload);
  assert.equal(JSON.stringify(listed.payload).includes(`nas:${row.id}`),false);assert.equal(JSON.stringify(listed.payload).includes(row.api_user),false);
  assert.deepEqual(f.nativeRows(),before);
 });

 await t.test('unsupported methods return 405 without reaching a mutation or reveal',async()=>{
  const before=f.nativeRows(),auditBefore=f.audits();
  for(const[path,method]of[[collection,'PUT'],[itemPath(row.id),'POST'],[itemPath(row.id)+'/reveal','GET'],[itemPath(row.id)+'/reveal','PATCH']]){
   assert.equal((await api(path,{method,cookie:admin.cookie,...(['GET','HEAD'].includes(method)?{}:{body:{field:'secret'}})})).status,405);
  }
  assert.deepEqual(f.nativeRows(),before);assert.deepEqual(f.audits(),auditBefore);
 });

 await t.test('deletion preserves session/authentication history and requires the current exact confirmation',async()=>{
  const historyBefore=f.history();
  for(const seeded of[f.sessionNas,f.authNas]){
   const detail=await api(itemPath(seeded.id),{cookie:admin.cookie});assert.equal(detail.status,200);
   const deleted=await api(itemPath(seeded.id),{method:'DELETE',cookie:admin.cookie,body:{...revisions(detail.payload.data),confirm_name:seeded.name}});assert.equal(deleted.status,200);assert.equal(deleted.payload.data.history_retained,true);
   assert.equal((await api(itemPath(seeded.id),{cookie:admin.cookie})).status,404);
  }
  assert.deepEqual(f.history(),historyBefore);
  assert.equal((await api(itemPath(row.id),{method:'DELETE',cookie:admin.cookie,csrf:false,body:{...revisions(row),confirm_name:row.name}})).status,403);
  assert.equal((await api(itemPath(row.id),{method:'DELETE',cookie:admin.cookie,body:{...revisions(row),confirm_name:'Wrong confirmation'}})).status,400);
  const removed=await api(itemPath(row.id),{method:'DELETE',cookie:admin.cookie,body:{...revisions(row),confirm_name:row.name}});
  assert.equal(removed.status,200);assert.deepEqual(removed.payload.data,{id:row.id,sync_required:true,history_retained:true});
  assert.equal((await api(itemPath(row.id),{cookie:admin.cookie})).status,404);
  const listed=await api(collection,{cookie:admin.cookie});assert.equal(listed.status,200);assert.equal(listed.payload.data.items.length,0);f.assertPublic(listed.payload);
  assert.deepEqual(f.history(),historyBefore);
 });
});
