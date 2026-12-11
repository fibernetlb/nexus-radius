import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,sep,basename} from 'node:path';
import {fileURLToPath} from 'node:url';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const publicState=extra=>({supported:true,repository:'fibernetlb/nexus-radius',mode:'check',current_version:'1.0.0',latest_version:'v1.2.3',last_checked:'2000-01-01T00:00:00Z',available:true,can_apply:true,job:null,error:null,...extra});
const publicJob=(id,action,extra={})=>({id,action,status:'queued',stage:'queued',message:'The update task is queued.',error:null,started_at:null,finished_at:null,restart_expected:action==='apply',...extra});
const socketPath=()=>process.platform==='win32'?`\\\\.\\pipe\\nexus-api-updates-${process.pid}-${randomUUID()}`:join(tmpdir(),`nx-api-${randomUUID()}.sock`);
async function freeTcp(){const listener=net.createServer();await new Promise((resolve,reject)=>{listener.once('error',reject);listener.listen(0,'127.0.0.1',resolve);});const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));return port;}
async function freeUdp(){const socket=dgram.createSocket('udp4');await new Promise((resolve,reject)=>{socket.once('error',reject);socket.bind(0,'127.0.0.1',resolve);});const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;}

async function fixture(t,{demo=false}={}){
 const folder=mkdtempSync(join(tmpdir(),'nx-updates-api-')),path=socketPath(),requests=[],sockets=new Set();
 let state=publicState(),override=null,app=null,logs='';
 const broker=http.createServer(async(req,res)=>{
  let bytes='';for await(const chunk of req)bytes+=chunk;
  const entry={method:req.method,path:req.url,body:bytes?JSON.parse(bytes):null};requests.push(entry);
  if(override){override(entry,res,req);return;}
  if(entry.method==='POST')state={...state,can_apply:false,job:publicJob(entry.body.request_id,entry.path.slice(1))};
  res.writeHead(entry.method==='POST'?202:200,{'Content-Type':'application/json'});
  res.end(JSON.stringify({data:{...state,private_log:'DO_NOT_EXPOSE_LOG',environment:{password:'DO_NOT_EXPOSE_PASSWORD'},backup:'/private/backup',job:state.job?{...state.job,pid:4321,stdout:'DO_NOT_EXPOSE_STDOUT'}:null}}));
 });
 broker.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
 await new Promise((resolve,reject)=>{broker.once('error',reject);broker.listen(path,resolve);});
 const port=await freeTcp(),internal=await freeTcp(),flow=await freeUdp(),base=`http://127.0.0.1:${port}`;
 const password='UpdatesAdminPassword!123';
 const env={...process.env,BIND_ADDRESS:'127.0.0.1',PORT:String(port),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:join(folder,'test.sqlite'),ENCRYPTION_KEY:randomBytes(32).toString('hex'),RADIUS_API_TOKEN:randomBytes(32).toString('hex'),ADMIN_USERNAME:'updates-admin',ADMIN_EMAIL:'',ADMIN_PASSWORD:password,TIMEZONE:'UTC',DEMO:demo?'1':'0',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:'',NEXUS_UPDATE_SOCKET:path};
 async function stop(){if(!app)return;const child=app;app=null;if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await Promise.race([child.done,pause(3000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await child.done;}}
 async function start(){
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:project,env,windowsHide:true,stdio:['ignore','pipe','pipe']});app=child;
  child.done=new Promise(resolve=>{child.once('exit',resolve);child.once('error',resolve);});
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk.toString()).slice(-16000);});
  let ready=false;
  for(let attempt=0;attempt<160&&child.exitCode===null&&child.signalCode===null;attempt++){
   try{const response=await fetch(base+'/healthz',{signal:AbortSignal.timeout(300)});await response.text();if(response.status===200){ready=true;break;}}catch{}
   await pause(50);
  }
  assert.ok(ready,'Isolated API server did not start: '+logs);
 }
 t.after(async()=>{await stop();for(const socket of sockets)socket.destroy();await new Promise(resolve=>broker.close(resolve));const checked=resolve(folder);if(checked.startsWith(resolve(tmpdir())+sep)&&basename(checked).startsWith('nx-updates-api-'))rmSync(checked,{recursive:true,force:true,maxRetries:3});});
 async function api(route,{method='GET',body,raw,cookie,headers={}}={}){
  const data=raw!==undefined?raw:body!==undefined?JSON.stringify(body):undefined;
  const response=await fetch(base+route,{method,signal:AbortSignal.timeout(7000),headers:{...(data===undefined?{}:{'Content-Type':'application/json'}),...(!['GET','HEAD'].includes(method)?{'X-Requested-With':'accel-radius',Origin:base}:{}),...(cookie?{Cookie:cookie}:{}),...headers},...(data===undefined?{}:{body:data})});
  return {status:response.status,payload:await response.json(),headers:response.headers,cookie:response.headers.get('set-cookie')?.split(';')[0]};
 }
 await start();
 const login=await api('/api/auth/login',{method:'POST',body:{username:'updates-admin',password}});assert.equal(login.status,200);
 return {api,requests,cookie:login.cookie,get state(){return state;},set state(value){state=value;},setHandler(value){override=value;},restart:async()=>{await stop();await start();},get logs(){return logs;}};
}

test('update routes require an administrator and CSRF before contacting the privileged broker',{timeout:30000},async t=>{
 const f=await fixture(t),created=await f.api('/api/resellers',{method:'POST',cookie:f.cookie,body:{name:'Updates reseller',email:'updates-reseller@example.test',password:'UpdatesResellerPassword!123'}});assert.equal(created.status,201);
 const reseller=await f.api('/api/auth/login',{method:'POST',body:{email:'updates-reseller@example.test',password:'UpdatesResellerPassword!123'}});assert.equal(reseller.status,200);
 const before=f.requests.length;
 assert.equal((await f.api('/api/updates')).status,401);
 assert.equal((await f.api('/api/updates/check',{method:'POST',body:{request_id:randomUUID()}})).status,401);
 for(const route of ['/api/updates','/api/updates/check','/api/updates/apply'])assert.equal((await f.api(route,{method:route==='/api/updates'?'GET':'POST',cookie:reseller.cookie,...(route==='/api/updates'?{}:{body:{request_id:randomUUID(),...(route.endsWith('/apply')?{version:'v1.2.3'}:{})}})})).status,403);
 for(const headers of [{'X-Requested-With':''},{Origin:'https://untrusted.example'},{'Sec-Fetch-Site':'cross-site'}])assert.equal((await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,body:{request_id:randomUUID()},headers})).status,403);
 assert.equal((await f.api('/api/updates/check',{cookie:f.cookie})).status,405);
 assert.equal((await f.api('/api/updates',{method:'POST',cookie:f.cookie,body:{}})).status,405);
 assert.equal(f.requests.length,before,'Rejected callers must not reach the root broker');
});

test('API rejects malformed, oversized and arbitrary-command inputs before any broker request',{timeout:30000},async t=>{
 const f=await fixture(t),before=f.requests.length,id=randomUUID();
 for(const [route,body]of [
  ['/api/updates/check',{}],['/api/updates/check',{request_id:'invalid'}],['/api/updates/check',{request_id:id,action:'apply'}],
  ['/api/updates/apply',{request_id:id}],['/api/updates/apply',{request_id:id,version:'v1.2.3',command:'configure evil/repo'}],
  ...['latest','v1.2.3-beta','v1.2.3;reboot','../v1.2.3','https://example.test/update'].map(version=>['/api/updates/apply',{request_id:id,version}])
 ])assert.equal((await f.api(route,{method:'POST',cookie:f.cookie,body})).status,400);
 assert.equal((await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,raw:'{broken'})).status,400);
 assert.equal((await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,body:{request_id:id},headers:{'Content-Type':'text/plain'}})).status,415);
 assert.equal((await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,raw:' '.repeat(2500)+JSON.stringify({request_id:id})})).status,413);
 assert.equal(f.requests.length,before);
});

test('accepted jobs return public progress and survive application restart without a second apply',{timeout:30000},async t=>{
 const f=await fixture(t),loaded=await f.api('/api/updates',{cookie:f.cookie});assert.equal(loaded.status,200);assert.equal(loaded.payload.data.current_version,'1.0.0');assert.equal(loaded.headers.get('cache-control'),'no-store');
 const checkId=randomUUID(),checked=await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,body:{request_id:checkId}});assert.equal(checked.status,202);assert.equal(checked.payload.data.job.id,checkId);
 f.state=publicState();const applyId=randomUUID(),accepted=await f.api('/api/updates/apply',{method:'POST',cookie:f.cookie,body:{request_id:applyId,version:'v1.2.3'}});
 assert.equal(accepted.status,202);assert.deepEqual(accepted.payload.data.job,publicJob(applyId,'apply'));assert.ok(!JSON.stringify(accepted.payload).includes('DO_NOT_EXPOSE'));
 f.state={...f.state,job:publicJob(applyId,'apply',{status:'running',stage:'restarting',message:'Reconnecting after restart.',started_at:'2000-01-01T00:00:00Z'})};
 await f.restart();const resumed=await f.api('/api/updates',{cookie:f.cookie});assert.equal(resumed.status,200);assert.equal(resumed.payload.data.job.id,applyId);assert.equal(resumed.payload.data.job.stage,'restarting');
 assert.equal(f.requests.filter(request=>request.method==='POST'&&request.path==='/apply').length,1,'Reconnecting must only read the durable job');
 assert.deepEqual(f.requests.find(request=>request.path==='/apply').body,{request_id:applyId,version:'v1.2.3'});
 assert.ok(!JSON.stringify(resumed.payload).includes('DO_NOT_EXPOSE'));assert.equal(resumed.payload.data.private_log,undefined);assert.equal(resumed.payload.data.job.pid,undefined);
});

test('broker errors are sanitized and unavailable transport never claims a queued task',{timeout:30000},async t=>{
 const f=await fixture(t);f.setHandler((_entry,res)=>{res.writeHead(409,{'Content-Type':'application/json'});res.end(JSON.stringify({code:'busy',error:'/etc/private token=DO_NOT_EXPOSE'}));});
 const busy=await f.api('/api/updates/apply',{method:'POST',cookie:f.cookie,body:{request_id:randomUUID(),version:'v1.2.3'}});assert.equal(busy.status,409);assert.equal(busy.payload.code,'busy');assert.ok(!JSON.stringify(busy.payload).includes('DO_NOT_EXPOSE'));
 f.setHandler((_entry,res)=>res.destroy());const before=f.requests.length;
 const missing=await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,body:{request_id:randomUUID()}});assert.equal(missing.status,503);assert.equal(missing.payload.code,'unavailable');assert.equal(missing.payload.data,undefined);assert.equal(f.requests.length,before+1);
});

test('demo update page is explicitly unsupported and valid actions never contact a broker',{timeout:30000},async t=>{
 const f=await fixture(t,{demo:true}),before=f.requests.length;
 const loaded=await f.api('/api/updates',{cookie:f.cookie});assert.equal(loaded.status,200);assert.equal(loaded.payload.data.supported,false);assert.equal(loaded.payload.data.can_apply,false);
 assert.equal((await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,body:{request_id:randomUUID()}})).status,409);
 assert.equal((await f.api('/api/updates/apply',{method:'POST',cookie:f.cookie,body:{request_id:randomUUID(),version:'v1.2.3'}})).status,409);
 assert.equal((await f.api('/api/updates/check',{method:'POST',cookie:f.cookie,body:{}})).status,400);
 assert.equal(f.requests.length,before);
});
