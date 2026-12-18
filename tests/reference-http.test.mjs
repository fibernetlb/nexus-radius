import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import dgram from 'node:dgram';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createService } from '../src/service.mjs';
import { generateTotpCode } from '../src/reference-auth.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const pause=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
const password=()=>randomBytes(24).toString('base64url');
async function port(udp=false){const socket=udp?dgram.createSocket('udp4'):createServer();await new Promise((resolveResult,reject)=>{socket.once('error',reject);udp?socket.bind(0,'127.0.0.1',resolveResult):socket.listen(0,'127.0.0.1',resolveResult);});const result=socket.address().port;await new Promise(resolveResult=>socket.close(resolveResult));return result;}

async function isolated(t){
 const checkedRoot=realpathSync(tmpdir());
 const directory=mkdtempSync(join(checkedRoot,'reference-http-')),dbPath=join(directory,'application.sqlite');
 let child,exited,inspection;
 t.after(async()=>{
  if(child){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await Promise.race([exited,pause(3000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}}
  inspection?.close();
  const checked=realpathSync(directory);if(dirname(checked)!==checkedRoot||!basename(checked).startsWith('reference-http-')||checked!==resolve(directory))throw new Error('Refusing unsafe HTTP fixture cleanup');
  rmSync(checked,{recursive:true,force:true,maxRetries:3});
 });
 const adminLogin='reference-http-admin',adminPassword=password(),resellerPassword=password(),readerPassword=password(),encryptionKey=randomBytes(32).toString('hex');
 const seed=createService({dbPath,encryptionKey,timezone:'UTC',adminEmail:adminLogin,adminPassword});
 let adminActor,partners,users,reader,documents;
 try{
  adminActor=seed.login(adminLogin,adminPassword).actor;
  const plan=seed.createPlan(adminActor,{name:'HTTP reference plan',price_cents:1200,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  partners=[1,2].map(number=>seed.createReseller(adminActor,{name:`HTTP reference partner ${number}`,email:`reference-http-partner-${number}@example.test`,password:resellerPassword}));
  users=partners.map((partner,index)=>seed.createSubscriber(adminActor,{name:`HTTP reference subscriber ${index+1}`,username:`reference-http-user-${index+1}`,password:password(),plan_id:plan.id,reseller_id:partner.id}));
  const ref=async(path,body)=>{const result=await seed.referenceRequest({actor:adminActor,method:'POST',path,body,query:{}});assert.ok(result,'Fixture reference route must be integrated');return result.data;};
  documents=[];for(const user of users)documents.push(await ref(`/users/${user.id}/documents`,{kind:'id_front',filename:'fixture.pdf',media_type:'application/pdf',size_bytes:120,sha256:'a'.repeat(64),note:'Synthetic metadata only'}));
  await ref(`/users/${users[0].id}/wallet`,{direction:'add',amount_cents:700,confirm_amount_cents:700,currency:'USD',request_id:randomUUID()});
  await ref('/money/wallet',{owner_kind:'reseller',owner_id:partners[0].id,direction:'add',amount_cents:5000,confirm_amount_cents:5000,currency:'USD',request_id:randomUUID()});
  const group=await ref('/permissions/groups',{name:'HTTP readonly views',permissions:['view_users','list_services','view_dashboard_active']});
  const profile=await ref('/readonly-users',{name:'HTTP readonly viewer',username:'reference-http-reader',reseller_ids:[partners[0].id],permission_group_ids:[group.id],disabled:false});
  reader=await ref(`/readonly-users/${profile.id}/activate`,{revision:profile.revision,password:readerPassword,reseller_id:partners[0].id});
  assert.equal(reader.login_enabled,true);assert.equal(reader.read_only,true);
  // A native, valid SQLite snapshot exceeding the old 256 KiB body limit.
  // This synthetic padding contains no source or production records.
  seed.db.exec('CREATE TABLE reference_http_padding(id INTEGER PRIMARY KEY,bytes BLOB); INSERT INTO reference_http_padding VALUES(1,zeroblob(393216)); DELETE FROM login_sessions;');
 }finally{await seed.close();}
 const used=new Set();let external;do{external=await port();}while(used.has(external));used.add(external);let internal;do{internal=await port();}while(used.has(internal));used.add(internal);let flow;do{flow=await port(true);}while(used.has(flow));
 const base=`http://127.0.0.1:${external}`;
 child=spawn(process.execPath,['src/server.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'test',DEMO:'0',BIND_ADDRESS:'127.0.0.1',PORT:String(external),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:dbPath,ENCRYPTION_KEY:encryptionKey,RADIUS_API_TOKEN:randomBytes(32).toString('hex'),ADMIN_USERNAME:adminLogin,ADMIN_EMAIL:'',ADMIN_PASSWORD:adminPassword,TIMEZONE:'UTC',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:base,NEXUS_UPDATE_SOCKET:join(directory,'no-privileged-broker.sock')}});
 exited=new Promise(resolveExit=>{child.once('exit',resolveExit);child.once('error',resolveExit);});
 // Consume output without printing credentials, cookies or environment values.
 child.stdout.on('data',()=>{});child.stderr.on('data',()=>{});
 let ready=false;for(let n=0;n<120&&child.exitCode===null;n++){try{if((await fetch(base+'/healthz',{signal:AbortSignal.timeout(250)})).ok){ready=true;break;}}catch{}await pause(50);}
 assert.equal(ready,true,'Isolated loopback server must reach healthz');
 inspection=new DatabaseSync(dbPath,{readOnly:true});
 async function api(path,{method='GET',body,cookie,headers={}}={}){
  const response=await fetch(base+path,{method,signal:AbortSignal.timeout(15000),headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(['GET','HEAD'].includes(method)?{}:{'X-Requested-With':'accel-radius',Origin:base}),...(cookie?{Cookie:cookie}:{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  let payload;try{payload=await response.json();}catch{assert.fail(`HTTP ${response.status} must return JSON for ${path}`);}
  return {status:response.status,payload,cookie:response.headers.get('set-cookie')?.split(';')[0],headers:response.headers};
 }
 const login=(username,secret,extra={})=>api('/api/auth/login',{method:'POST',body:{username,password:secret,...extra}});
 const admin=await login(adminLogin,adminPassword),owner=await login(partners[0].email,resellerPassword),other=await login(partners[1].email,resellerPassword),readonly=await login(reader.username,readerPassword);
 for(const result of [admin,owner,other,readonly])assert.equal(result.status,200,'Synthetic local operator must log in');
 const sessions=operatorId=>inspection.prepare('SELECT COUNT(*) total FROM login_sessions WHERE operator_id=?').get(operatorId).total;
 return {api,login,inspection,admin,owner,other,readonly,adminLogin,adminPassword,adminActor,partners,users,reader,documents,sessions};
}

test('reference HTTP integration enforces auth/scope/readonly/TOTP and real bounded backup previews',{timeout:60000},async t=>{
 const f=await isolated(t),{api,admin,owner,other,readonly,users,inspection}=f;

 await t.test('PPP setup HTTP preview is admin-only, origin checked and limited to non-sensitive account fields',async()=>{
  const path='/api/reference/users/ppp-setup',cookie=admin.cookie;
  assert.equal((await api(path)).status,401);
  for(const restricted of [owner,other,readonly]){
   assert.equal((await api(path,{cookie:restricted.cookie})).status,403);
   assert.equal((await api(path,{cookie:restricted.cookie,method:'POST',body:{}})).status,403);
  }
  assert.equal((await api(path+'?unexpected=1',{cookie})).status,400);
  const directory=await api(path,{cookie});
  assert.equal(directory.status,200);assert.equal(directory.headers.get('cache-control'),'no-store');
  const items=directory.payload.data.items;
  assert.equal(items.length,users.length);
  for(const entry of items)assert.deepEqual(Object.keys(entry).sort(),['id','provisioning_required','revision','username']);
  const rows=items.map(({id,username,revision})=>({id,expected_username:username,revision}));
  const request={method:'POST',cookie,body:{phase:'preview',rows}};
  for(const headers of [{'X-Requested-With':''},{Origin:'https://foreign.example'}]){
   assert.equal((await api(path,{...request,headers})).status,403);
  }
  const preview=await api(path,request);
  assert.equal(preview.status,200);assert.equal(preview.payload.data.replace_count,users.length);
  assert.equal(preview.headers.get('cache-control'),'no-store');
  assert.deepEqual(Object.keys(preview.payload.data).sort(),['expires_at','new_count','preview_token','replace_count','requires_code']);
 });

 await t.test('sign-in, CSRF and async dispatch preserve unrelated reference GET and POST routes',async()=>{
  assert.equal((await api('/api/reference/users')).status,401);
  const payload={title:'HTTP ticket',subscriber_id:users[0].id,reseller_id:f.partners[0].id};
  assert.equal((await api('/api/reference/tickets',{method:'POST',cookie:admin.cookie,body:payload,headers:{'X-Requested-With':''}})).status,403);
  assert.equal((await api('/api/reference/tickets',{method:'POST',cookie:admin.cookie,body:payload,headers:{Origin:'https://foreign.example'}})).status,403);
  const created=await api('/api/reference/tickets',{method:'POST',cookie:admin.cookie,body:payload});assert.equal(created.status,201);assert.equal(created.payload.data.title,'HTTP ticket');
  assert.equal((await api(`/api/reference/tickets/${created.payload.data.id}`,{cookie:owner.cookie})).status,200);
  assert.equal((await api(`/api/reference/tickets/${created.payload.data.id}`,{cookie:other.cookie})).status,404);
  const listed=await api('/api/reference/users',{cookie:admin.cookie});assert.equal(listed.status,200);assert.ok(Array.isArray(listed.payload.data.items));assert.equal(listed.payload.data.items.length,2,'System async fallback must not swallow users route');
 });

 await t.test('resellers cannot cross subscriber, wallet or document scope through HTTP',async()=>{
  const entries=inspection.prepare('SELECT COUNT(*) n FROM reference_wallet_entries').get().n,documents=inspection.prepare('SELECT COUNT(*) n FROM reference_user_documents').get().n;
  assert.equal((await api(`/api/reference/users/${users[0].id}`,{cookie:owner.cookie})).status,200);
  for(const suffix of ['','/wallet','/documents'])assert.equal((await api(`/api/reference/users/${users[1].id}${suffix}`,{cookie:owner.cookie})).status,404);
  assert.equal((await api(`/api/reference/money/wallet?owner_kind=subscriber&owner_id=${users[1].id}`,{cookie:owner.cookie})).status,404);
  assert.equal((await api(`/api/reference/users/${users[1].id}`,{method:'PATCH',cookie:owner.cookie,body:{revision:0,name:'Forbidden cross-scope change'}})).status,404);
  assert.equal((await api(`/api/reference/users/${users[1].id}/wallet`,{method:'POST',cookie:owner.cookie,body:{direction:'add',amount_cents:1,confirm_amount_cents:1,currency:'USD',request_id:randomUUID()}})).status,404);
  assert.equal((await api(`/api/reference/users/${users[1].id}/documents`,{method:'POST',cookie:owner.cookie,body:{kind:'id_back',filename:'forbidden.pdf',media_type:'application/pdf',size_bytes:10}})).status,404);
  assert.equal(inspection.prepare('SELECT COUNT(*) n FROM reference_wallet_entries').get().n,entries);assert.equal(inspection.prepare('SELECT COUNT(*) n FROM reference_user_documents').get().n,documents);
 });

 await t.test('activated readonly login stays scoped, rejects business writes and always receives Pulse',async()=>{
  assert.equal(readonly.payload.data.read_only,true);assert.equal(readonly.payload.data.role,'reseller');
  const list=await api('/api/reference/users',{cookie:readonly.cookie});assert.equal(list.status,200);assert.deepEqual(list.payload.data.items.map(row=>row.id),[users[0].id]);
  assert.equal((await api(`/api/reference/users/${users[1].id}`,{cookie:readonly.cookie})).status,404);
  const before=inspection.prepare('SELECT name,status FROM subscribers WHERE id=?').get(users[0].id);
  const mutations=[
   [`/api/reference/users/${users[0].id}`,'PATCH',{revision:0,name:'Readonly forbidden change'}],
   [`/api/reference/users/${users[0].id}/wallet`,'POST',{direction:'add',amount_cents:1,confirm_amount_cents:1,request_id:randomUUID()}],
   ['/api/reference/tickets','POST',{title:'Readonly forbidden ticket'}],
   [`/api/subscribers/${users[0].id}`,'PATCH',{status:'suspended'}]
  ];for(const [path,method,body]of mutations)assert.equal((await api(path,{method,body,cookie:readonly.cookie})).status,403);
  assert.deepEqual(inspection.prepare('SELECT name,status FROM subscribers WHERE id=?').get(users[0].id),before);
  const pulse={dashboard_style:'pulse',reference_theme:'light',updated_at:null};
  const preferences=body=>api('/api/ui-preferences',{method:'PATCH',cookie:readonly.cookie,body});
  assert.equal((await preferences({dashboard_style:'reference'})).status,400);
  const saved=await preferences({dashboard_style:'pulse',reference_theme:'dark'});
  assert.equal(saved.status,200);assert.deepEqual(saved.payload.data,pulse);
  for(const who of [readonly,admin])assert.deepEqual((await api('/api/ui-preferences',{cookie:who.cookie})).payload.data,pulse);
  assert.equal((await api('/api/reference/settings/preferences',{cookie:readonly.cookie})).status,403);
 });

 await t.test('HTTP snapshot/download and a native upload above 256 KiB work without restoring live state',async()=>{
  const listed=await api('/api/reference/settings/backups',{cookie:admin.cookie});assert.equal(listed.status,200);assert.equal(listed.payload.data.capabilities.create,true);
  const created=await api('/api/reference/settings/backups/create',{method:'POST',cookie:admin.cookie,body:{request_id:randomUUID()}});assert.equal(created.status,201);const row=created.payload.data;assert.equal(row.state,'ready');
  const afterList=await api('/api/reference/settings/backups',{cookie:admin.cookie});assert.ok(afterList.payload.data.items.some(item=>item.id===row.id));
  const download=await api(`/api/reference/settings/backups/${row.id}/download`,{cookie:admin.cookie});assert.equal(download.status,200);const bytes=Buffer.from(download.payload.data.base64,'base64');assert.ok(bytes.length>256*1024);assert.equal(createHash('sha256').update(bytes).digest('hex'),download.payload.data.sha256);assert.equal(download.headers.get('cache-control'),'no-store');
  const quote=await api('/api/reference/user-purchase-quote',{method:'POST',cookie:owner.cookie,body:{plan_id:users[0].plan_id}});assert.equal(quote.status,200);assert.equal(quote.payload.data.can_purchase,true);
  const newUser=await api('/api/reference/users',{method:'POST',cookie:owner.cookie,body:{name:'HTTP post-snapshot subscriber',username:'reference-http-after-snapshot',password:password(),plan_id:users[0].plan_id,request_id:randomUUID(),quote_token:quote.payload.data.quote_token}});assert.equal(newUser.status,201);assert.equal(newUser.payload.data.purchase.invoice.status,'paid');
  const liveBefore=inspection.prepare('SELECT COUNT(*) n FROM subscribers').get().n;
  const preview=await api('/api/reference/settings/backups/validate-upload',{method:'POST',cookie:admin.cookie,body:{base64:download.payload.data.base64}});assert.equal(preview.status,200,'Valid base64 above the ordinary body cap must reach the bounded preview endpoint');assert.equal(preview.payload.data.valid_sqlite,true);assert.equal(preview.payload.data.restored,false);assert.equal(preview.payload.data.apply_available,false);assert.equal(preview.payload.data.counts.subscribers,2);assert.equal(inspection.prepare('SELECT COUNT(*) n FROM subscribers').get().n,liveBefore);assert.equal(liveBefore,3);
  const unrelated=await api('/api/reference/users',{cookie:admin.cookie});assert.equal(unrelated.status,200);assert.equal(unrelated.payload.data.items.length,3);
  assert.equal((await api('/api/reference/settings/backups',{cookie:owner.cookie})).status,403);
 });

 await t.test('TOTP challenge errors serialize and failed proofs never create a session token',async()=>{
  const pending=await api('/api/reference/settings/two-factor-auth/enroll',{method:'POST',cookie:admin.cookie,body:{current_password:f.adminPassword}});assert.equal(pending.status,201);
  const enabled=await api('/api/reference/settings/two-factor-auth/confirm',{method:'POST',cookie:admin.cookie,body:{code:generateTotpCode(pending.payload.data.secret)}});assert.equal(enabled.status,200);assert.equal(enabled.payload.data.enabled,true);assert.equal(enabled.payload.data.recovery_codes.length,10);assert.equal(f.sessions(f.adminActor.id),0);
  assert.equal((await api('/api/auth/me',{cookie:admin.cookie})).status,401,'Enabling TOTP must revoke the inherited HTTP session');
  const required=await f.login(f.adminLogin,f.adminPassword);assert.equal(required.status,401);assert.equal(required.payload.code,'TOTP_REQUIRED');assert.equal(required.cookie,undefined);assert.equal(f.sessions(f.adminActor.id),0);
  const invalid=await f.login(f.adminLogin,f.adminPassword,{code:'not-six-digits'});assert.equal(invalid.status,401);assert.equal(invalid.payload.code,'TOTP_INVALID');assert.equal(invalid.cookie,undefined);assert.equal(f.sessions(f.adminActor.id),0);
  // Enrollment already consumed its time step. A valid +1-step proof avoids a
  // wall-clock sleep while exercising the documented acceptance window.
  const verified=await f.login(f.adminLogin,f.adminPassword,{code:generateTotpCode(pending.payload.data.secret,Date.now()+30000)});assert.equal(verified.status,200);assert.ok(verified.cookie);assert.equal(f.sessions(f.adminActor.id),1);
  assert.equal((await api('/api/auth/me',{cookie:verified.cookie})).status,200);
 });
});
