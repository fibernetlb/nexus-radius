import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import dgram from 'node:dgram';
import {randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,rmdirSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createService} from '../src/service.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const pause=milliseconds=>new Promise(done=>setTimeout(done,milliseconds));
const password=()=>randomBytes(24).toString('base64url');
const privateMarker='SYNTHETIC_BROKER_PRIVATE';
const state=extra=>({supported:true,busy:false,can_run:true,radius_state:'active',observed_at:'2030-01-01T00:00:00.000Z',job:null,error:null,...extra});
const job=(id,action,extra={})=>({id,action,status:'queued',stage:'queued',started_at:null,finished_at:null,service_verified:false,power_observed:false,...extra});
const send=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};

async function freePort(udp=false){
 const socket=udp?dgram.createSocket('udp4'):createServer();
 await new Promise((done,reject)=>{socket.once('error',reject);udp?socket.bind(0,'127.0.0.1',done):socket.listen(0,'127.0.0.1',done);});
 const value=socket.address().port;await new Promise(done=>socket.close(done));return value;
}

async function isolated(t){
 const tempRoot=join(root,'.test-tmp');mkdirSync(tempRoot,{recursive:true,mode:0o700});
 const checkedRoot=realpathSync(tempRoot);assert.equal(dirname(checkedRoot),realpathSync(root));
 const directory=mkdtempSync(join(checkedRoot,'system-http-')),dbPath=join(directory,'application.sqlite');
 const socketPath=process.platform==='win32'?`\\\\.\\pipe\\nexus-system-http-${process.pid}-${randomUUID()}`:join(directory,'broker.sock');
 const broker={mode:'normal',requests:[],sockets:new Set()},ipc=http.createServer(async(req,res)=>{
  let bytes='';for await(const part of req)bytes+=part;
  let body=null;try{body=bytes?JSON.parse(bytes):null;}catch{}
  const entry={method:req.method,path:req.url,headers:req.headers,body};broker.requests.push(entry);
  if(!['/system/status','/system/run'].includes(entry.path))return send(res,404,{code:'invalid_request'});
  if(broker.mode==='malformed'){res.writeHead(200,{'Content-Type':'application/json'});return res.end('{broken');}
  if(broker.mode==='forbidden')return send(res,403,{code:'forbidden',error:privateMarker,stdout:privateMarker});
  if(broker.mode==='contradictory')return send(res,200,{data:state({busy:true,can_run:true}),diagnostic:privateMarker});
  if(broker.mode==='large')return send(res,200,{data:state(),diagnostic:privateMarker.repeat(2000)});
  if(entry.method==='GET')return send(res,200,{data:state({error:privateMarker,path:'/root/synthetic-private',job:{...job(randomUUID(),'restart-radius',{status:'complete',stage:'complete',service_verified:true,started_at:'2030-01-01T00:00:00.000Z',finished_at:'2030-01-01T00:00:01.000Z'}),message:privateMarker,diagnostic:privateMarker}}),secret:privateMarker});
  const selected=job(broker.mode==='stale-id'?randomUUID():body.request_id,broker.mode==='stale-action'?(body.action==='shutdown'?'reboot':'shutdown'):body.action);
  return send(res,202,{data:state({busy:true,can_run:false,job:{...selected,message:privateMarker,diagnostic:privateMarker}}),stderr:privateMarker});
 });
 ipc.on('connection',socket=>{broker.sockets.add(socket);socket.on('close',()=>broker.sockets.delete(socket));});
 let child,exited,inspection,ipcListening=false;
 t.after(async()=>{
  if(child){
   if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
   await Promise.race([exited,pause(3000)]);
   if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}
  }
  inspection?.close();
  for(const socket of broker.sockets)socket.destroy();
  if(ipcListening)await new Promise(done=>ipc.close(done));
  const checked=realpathSync(directory);
  if(dirname(checked)!==checkedRoot||!basename(checked).startsWith('system-http-')||checked!==resolve(directory))throw new Error('Refusing unsafe system HTTP fixture cleanup');
  rmSync(checked,{recursive:true,force:true,maxRetries:3});
  try{rmdirSync(checkedRoot);}catch(error){if(!['ENOTEMPTY','ENOENT','EEXIST'].includes(error.code))throw error;}
 });
 await new Promise((done,reject)=>{ipc.once('error',reject);ipc.listen(socketPath,done);});ipcListening=true;
 const encryptionKey=randomBytes(32).toString('hex'),adminLogin='system-http-admin',adminPassword=password(),resellerPassword=password(),readerPassword=password();
 const seed=createService({dbPath,encryptionKey,timezone:'UTC',adminEmail:adminLogin,adminPassword});
 let reseller,reader,adminId;
 try{
  const actor=seed.login(adminLogin,adminPassword).actor;adminId=actor.id;
  reseller=seed.createReseller(actor,{name:'Synthetic system HTTP partner',email:'system-http-partner@example.test',password:resellerPassword});
  const ref=async(path,body)=>{const result=await seed.referenceRequest({actor,method:'POST',path,body,query:{}});assert.ok(result);return result.data;};
  const group=await ref('/permissions/groups',{name:'Synthetic system readonly views',permissions:['view_users','view_logs']});
  const profile=await ref('/readonly-users',{name:'Synthetic system readonly reader',username:'system-http-reader',reseller_ids:[reseller.id],permission_group_ids:[group.id],disabled:false});
  reader=await ref(`/readonly-users/${profile.id}/activate`,{revision:profile.revision,reseller_id:reseller.id,password:readerPassword});
  assert.equal(reader.login_enabled,true);
 }finally{await seed.close();}
 const used=new Set();
 async function distinctPort(udp=false){let value;do{value=await freePort(udp);}while(used.has(value));used.add(value);return value;}
 const external=await distinctPort(),internal=await distinctPort(),flow=await distinctPort(true),base=`http://127.0.0.1:${external}`;
 child=spawn(process.execPath,['src/server.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'test',DEMO:'0',BIND_ADDRESS:'127.0.0.1',PORT:String(external),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:dbPath,ENCRYPTION_KEY:encryptionKey,RADIUS_API_TOKEN:randomBytes(32).toString('hex'),ADMIN_USERNAME:adminLogin,ADMIN_EMAIL:'',ADMIN_PASSWORD:adminPassword,TIMEZONE:'UTC',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:base,NEXUS_UPDATE_SOCKET:socketPath}});
 exited=new Promise(done=>{child.once('exit',done);child.once('error',done);});child.stdout.on('data',()=>{});child.stderr.on('data',()=>{});
 let ready=false;
 for(let n=0;n<120&&child.exitCode===null;n++){try{if((await fetch(base+'/healthz',{signal:AbortSignal.timeout(250)})).ok){ready=true;break;}}catch{}await pause(50);}
 assert.equal(ready,true,'The isolated loopback system HTTP server must become ready');
 inspection=new DatabaseSync(dbPath,{readOnly:true});
 async function api(path,{method='GET',body,raw,cookie,headers={}}={}){
  const encoded=raw??(body===undefined?undefined:JSON.stringify(body));
  const response=await fetch(base+path,{method,signal:AbortSignal.timeout(12000),headers:{...(encoded===undefined?{}:{'Content-Type':'application/json'}),...(['GET','HEAD'].includes(method)?{}:{'X-Requested-With':'accel-radius',Origin:base}),...(cookie?{Cookie:cookie}:{}),...headers},...(encoded===undefined?{}:{body:encoded})});
  const text=await response.text();let payload=null;if(text){try{payload=JSON.parse(text);}catch{assert.fail(`HTTP ${response.status} returned non-JSON for ${path}`);}}
  return{status:response.status,payload,text,cookie:response.headers.get('set-cookie')?.split(';')[0]};
 }
 const login=(username,secret)=>api('/api/auth/login',{method:'POST',body:{username,password:secret}});
 const admin=await login(adminLogin,adminPassword),partner=await login(reseller.email,resellerPassword),readonly=await login(reader.username,readerPassword);
 for(const session of[admin,partner,readonly]){assert.equal(session.status,200);assert.ok(session.cookie);}
 const audits=()=>inspection.prepare("SELECT operator_id,action,detail FROM audit WHERE action LIKE 'System maintenance %' ORDER BY rowid").all().map(row=>({...row}));
 return{api,broker,admin,partner,readonly,adminId,audits};
}

test('system HTTP routes authorize, validate and safely proxy only confirmed synthetic IPC actions',{timeout:60000},async t=>{
 const f=await isolated(t),valid=(action='restart-radius')=>({request_id:randomUUID(),action,confirm:true});

 await t.test('missing sessions, reseller and readonly sessions never reach the broker',async()=>{
  assert.equal((await f.api('/api/system/status')).status,401);
  assert.equal((await f.api('/api/system/run',{method:'POST',body:valid()})).status,401);
  assert.equal((await f.api('/api/system/status',{cookie:'ar_session='+'A'.repeat(43),headers:{'X-Actor-Role':'admin'}})).status,401);
  for(const session of[f.partner,f.readonly]){
   assert.equal((await f.api('/api/system/status',{cookie:session.cookie})).status,403);
   assert.equal((await f.api('/api/system/run',{method:'POST',cookie:session.cookie,body:valid()})).status,403);
  }
  assert.equal(f.readonly.payload.data.read_only,true);assert.equal(f.broker.requests.length,0);assert.deepEqual(f.audits(),[]);
 });

 await t.test('CSRF, method, query, body and confirmation errors fail before IPC or audit',async()=>{
  const run=options=>f.api('/api/system/run',{method:'POST',cookie:f.admin.cookie,body:valid(),...options});
  for(const headers of[{'X-Requested-With':''},{Origin:'https://foreign.example'},{'Sec-Fetch-Site':'cross-site'}])assert.equal((await run({headers})).status,403);
  assert.equal((await f.api('/api/system/status',{method:'POST',cookie:f.admin.cookie,body:valid()})).status,405);
  assert.equal((await f.api('/api/system/run',{cookie:f.admin.cookie})).status,405);
  assert.equal((await f.api('/api/system/run',{method:'PUT',cookie:f.admin.cookie,body:valid()})).status,405);
  assert.equal((await f.api('/api/system/status?unit=untrusted',{cookie:f.admin.cookie})).status,400);
  assert.equal((await f.api('/api/system/run?action=shutdown',{method:'POST',cookie:f.admin.cookie,body:valid()})).status,400);
  assert.equal((await run({headers:{'Content-Type':'text/plain'}})).status,415);
  assert.equal((await run({raw:'{'})).status,400);
  assert.equal((await run({raw:'{"padding":"'+'x'.repeat(2048)+'"}'})).status,413);
  for(const body of[null,[],{}, {request_id:randomUUID(),action:'reboot'}, {...valid(),confirm:false}, {...valid(),confirm:'true'}, {...valid(),action:'systemctl'}, {...valid(),request_id:'../../root'}, ...['unit','command','argv','path','host','environment'].map(field=>({...valid(),[field]:'untrusted'}))])assert.equal((await run({body})).status,400);
  assert.equal(f.broker.requests.length,0);assert.deepEqual(f.audits(),[]);
 });

 await t.test('status has an allowlisted projection and forwards no browser identity or diagnostics',async()=>{
  const result=await f.api('/api/system/status',{cookie:f.admin.cookie});assert.equal(result.status,200);
  const data=result.payload.data;assert.deepEqual(Object.keys(data).sort(),['supported','busy','can_run','radius_state','observed_at','job','error'].sort());
  assert.equal(data.radius_state,'active');assert.equal(data.job.service_verified,true);assert.equal(data.job.power_observed,false);assert.match(data.job.message,/verified active/);
  assert.deepEqual(Object.keys(data.job).sort(),['id','action','status','stage','message','error','service_verified','power_observed','started_at','finished_at'].sort());
  assert.equal(result.text.includes(privateMarker),false);assert.equal(result.text.includes('/root'),false);
  const entry=f.broker.requests.at(-1);assert.deepEqual({method:entry.method,path:entry.path,body:entry.body},{method:'GET',path:'/system/status',body:null});
  for(const name of['cookie','authorization','origin','x-requested-with'])assert.equal(entry.headers[name],undefined);
  assert.deepEqual(f.audits(),[]);
 });

 await t.test('each of the three confirmed actions submits its exact normalized UUID once and records bounded audits',async()=>{
  const before=f.broker.requests.length;
  for(const action of['restart-radius','reboot','shutdown']){
   const request_id=randomUUID(),body={request_id:request_id.toUpperCase(),action,confirm:true};
   const result=await f.api('/api/system/run',{method:'POST',cookie:f.admin.cookie,body});assert.equal(result.status,202);
   assert.equal(result.payload.data.job.id,request_id);assert.equal(result.payload.data.job.action,action);assert.equal(result.payload.data.job.power_observed,false);
   assert.equal(result.text.includes(privateMarker),false);
   const entry=f.broker.requests.at(-1);assert.deepEqual({method:entry.method,path:entry.path,body:entry.body},{method:'POST',path:'/system/run',body:{request_id,action,confirm:true}});
   for(const name of['cookie','authorization','origin','x-requested-with'])assert.equal(entry.headers[name],undefined);
   assert.deepEqual(f.audits().slice(-2),[{operator_id:f.adminId,action:'System maintenance requested',detail:`${action}; request ${request_id}`},{operator_id:f.adminId,action:'System maintenance accepted',detail:`${action}; request ${request_id}`}]);
  }
  assert.equal(f.broker.requests.length,before+3);assert.equal(f.audits().length,6);
 });

 await t.test('stale identities, malformed and oversized replies fail closed without automatic mutation retry',async()=>{
  for(const mode of['stale-id','stale-action','malformed','contradictory','large']){
   f.broker.mode=mode;const before=f.broker.requests.length,auditBefore=f.audits().length,body=valid('reboot');
   const result=await f.api('/api/system/run',{method:'POST',cookie:f.admin.cookie,body});assert.equal(result.status,503,mode);assert.equal(result.payload.code,'unavailable');assert.equal(result.text.includes(privateMarker),false);
   await pause(50);assert.equal(f.broker.requests.length,before+1,`${mode} must not repeat a mutation`);
   assert.deepEqual(f.broker.requests.at(-1).body,body);
   assert.deepEqual(f.audits().slice(auditBefore),[{operator_id:f.adminId,action:'System maintenance requested',detail:`reboot; request ${body.request_id}`}]);
  }
  f.broker.mode='forbidden';const before=f.broker.requests.length,result=await f.api('/api/system/status',{cookie:f.admin.cookie});assert.equal(result.status,403);assert.equal(result.payload.code,'forbidden');assert.equal(result.text.includes(privateMarker),false);assert.equal(f.broker.requests.length,before+1);
 });
});
