import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {requestUpdates,validateUpdateRequest,normalizeUpdateStatus,disabledUpdateStatus,UpdateClientError} from '../src/update-client.mjs';

const state=extra=>({supported:true,repository:'fibernetlb/nexus-radius',mode:'check',current_version:'1.0.0',latest_version:'v1.2.3',last_checked:'2000-01-01T00:00:00Z',available:true,can_apply:true,job:null,error:null,...extra});
const job=extra=>({id:randomUUID(),action:'apply',status:'running',stage:'validating',message:'Validating the release.',error:null,started_at:'2000-01-01T00:00:00Z',finished_at:null,restart_expected:true,...extra});
const endpoint=()=>process.platform==='win32'?`\\\\.\\pipe\\nexus-update-client-${process.pid}-${randomUUID()}`:join(tmpdir(),`nx-upd-${randomUUID()}.sock`);
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function broker(t,handler){
 const sockets=new Set(),requests=[];const path=endpoint();
 const server=http.createServer(async(req,res)=>{let bytes='';for await(const chunk of req)bytes+=chunk;const record={method:req.method,path:req.url,headers:req.headers,body:bytes?JSON.parse(bytes):null};requests.push(record);handler(record,res,req);});
 server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(path,resolve);});
 t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});
 return {path,requests,sockets};
}
const send=(res,code,body)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(body));};
const unavailable=error=>error instanceof UpdateClientError&&error.status===503&&error.code==='unavailable'&&!/secret|private|\/etc\/|token=/.test(error.message);

test('Unix HTTP client sends only fixed verbs and validated payloads and projects the public status',async t=>{
 const active=job(),publicState=state({job:active});
 const b=await broker(t,(_request,res)=>send(res,202,{data:{...publicState,private_log:'secret log',environment:{token:'secret-token'},backup:'/var/backups/private',job:{...active,pid:99,stdout:'secret stdout',credentials:'secret'}}}));
 const loaded=await requestUpdates('status',undefined,{socketPath:b.path});assert.deepEqual(loaded,publicState);
 const requestId=randomUUID().toUpperCase();
 await requestUpdates('check',{request_id:requestId},{socketPath:b.path});
 await requestUpdates('apply',{request_id:randomUUID(),version:'v1.2.3'},{socketPath:b.path});
 assert.deepEqual(b.requests.map(({method,path})=>({method,path})),[{method:'GET',path:'/status'},{method:'POST',path:'/check'},{method:'POST',path:'/apply'}]);
 assert.equal(b.requests[0].body,null);assert.deepEqual(b.requests[1].body,{request_id:requestId.toLowerCase()});
 assert.deepEqual(Object.keys(b.requests[2].body).sort(),['request_id','version']);assert.equal(b.requests[2].body.version,'v1.2.3');
 for(const request of b.requests)assert.equal(request.headers.cookie,undefined);
 assert.ok(!JSON.stringify(loaded).includes('secret'));assert.equal(loaded.job.pid,undefined);
});

test('validation rejects command, repository, argument and version injection before transport',async t=>{
 const b=await broker(t,(_request,res)=>send(res,200,{data:state()}));const id=randomUUID();
 for(const [action,payload]of [
  ['configure',{request_id:id}],['apply',{request_id:id}],['check',{}],['check',{request_id:'not-a-uuid'}],
  ['check',{request_id:id,action:'apply'}],['apply',{request_id:id,version:'v1.2.3',args:['--tag','v9.0.0']}],
  ['apply',{request_id:id,version:'v1.2.3',repository:'attacker/project'}],
  ...['latest','v1.2.3-beta','v01.2.3','v1.2.3;touch /tmp/unsafe','../v1.2.3','https://example.test/v1.2.3','1.2','9007199254740992.0.0'].map(version=>['apply',{request_id:id,version}])
 ])await assert.rejects(requestUpdates(action,payload,{socketPath:b.path}),error=>error instanceof UpdateClientError&&error.status===400);
 assert.equal(b.requests.length,0);
 assert.deepEqual(validateUpdateRequest('apply',{request_id:id,version:'1.2.3'}),{request_id:id,version:'1.2.3'});
});

test('broker failures expose only bounded public error codes, including prototype-named unknown codes',async t=>{
 let code='busy';const b=await broker(t,(_request,res)=>send(res,409,{code,error:'/etc/private/environment token=secret',stack:'private stack'}));
 await assert.rejects(requestUpdates('status',undefined,{socketPath:b.path}),error=>error.code==='busy'&&error.status===409&&!error.message.includes('secret'));
 const safe=new UpdateClientError().message;
 for(code of ['unknown','constructor','__proto__'])await assert.rejects(requestUpdates('status',undefined,{socketPath:b.path}),error=>error.code==='unavailable'&&error.message===safe);
});

test('deadline covers missing headers and a stalled response body, closes the socket, and never retries',async t=>{
 for(const bodyStarted of [false,true])await t.test(bodyStarted?'body stall':'header stall',async t=>{
  const b=await broker(t,(_request,res)=>{if(bodyStarted){res.writeHead(200,{'Content-Type':'application/json'});res.write('{"data":');}});
  const started=Date.now();await assert.rejects(requestUpdates('check',{request_id:randomUUID()},{socketPath:b.path,timeoutMs:35}),unavailable);
  assert.ok(Date.now()-started<1500,'The whole request must have a bounded deadline');
  await pause(35);assert.equal(b.requests.length,1);assert.equal(b.sockets.size,0);
 });
});

test('oversized, malformed, truncated or structurally invalid broker responses fail closed',async t=>{
 let scenario='oversized';const b=await broker(t,(_request,res)=>{
  if(scenario==='oversized'){res.writeHead(200,{'Content-Type':'application/json'});res.end('x'.repeat(2048));}
  else if(scenario==='malformed')res.end('{broken');
  else if(scenario==='truncated'){res.writeHead(200,{'Content-Length':500});res.write('{"data":');res.destroy();}
  else send(res,200,{data:state({job:{...job(),status:'shell_running'}})});
 });
 for(scenario of ['oversized','malformed','truncated','invalid'])await assert.rejects(requestUpdates('status',undefined,{socketPath:b.path,maximumBytes:1024,timeoutMs:1000}),unavailable);
 assert.equal(b.requests.length,4);
 assert.throws(()=>normalizeUpdateStatus(state({current_version:'latest'})),UpdateClientError);
 assert.throws(()=>normalizeUpdateStatus(state({job:{...job(),restart_expected:'yes'}})),UpdateClientError);
});

test('a missing broker is unavailable and invalid deadline/size options never open a connection',async t=>{
 await assert.rejects(requestUpdates('status',undefined,{socketPath:endpoint(),timeoutMs:1000}),unavailable);
 const b=await broker(t,(_request,res)=>send(res,200,{data:state()}));
 for(const timeoutMs of [0,-1,NaN,Infinity])await assert.rejects(requestUpdates('status',undefined,{socketPath:b.path,timeoutMs}));
 for(const maximumBytes of [0,-1,NaN,Infinity,1.5])await assert.rejects(requestUpdates('status',undefined,{socketPath:b.path,maximumBytes}));
 assert.equal(b.requests.length,0);
});

test('disabled installed-server state remains complete and never advertises an actionable update',()=>{
 const disabled=disabledUpdateStatus('1.0.0');assert.equal(disabled.supported,false);assert.equal(disabled.can_apply,false);assert.equal(disabled.available,false);assert.equal(disabled.job,null);assert.deepEqual(normalizeUpdateStatus(disabled),disabled);
});
