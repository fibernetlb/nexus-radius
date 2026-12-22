import test from 'node:test';
import {brokerDeadline} from './broker-deadline.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { requestSystemControl,validateSystemRunRequest,normalizeSystemStatus,disabledSystemStatus,SystemClientError } from '../src/system-client.mjs';

const state=extra=>({supported:true,busy:false,can_run:true,radius_state:'active',observed_at:'2026-01-01T00:00:00Z',job:null,error:null,...extra});
const job=(action='restart-radius',extra={})=>({id:randomUUID(),action,status:'queued',stage:'queued',started_at:null,finished_at:null,service_verified:false,power_observed:false,...extra});
async function broker(t,handler){const path=process.platform==='win32'?`\\\\.\\pipe\\nexus-system-${process.pid}-${randomUUID()}`:join(tmpdir(),`nx-system-${randomUUID()}.sock`),requests=[],sockets=new Set();const server=http.createServer(async(req,res)=>{let bytes='';for await(const part of req)bytes+=part;const entry={method:req.method,path:req.url,headers:req.headers,body:bytes?JSON.parse(bytes):null};requests.push(entry);handler(entry,res);});server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});await new Promise((accept,reject)=>{server.once('error',reject);server.listen(path,accept);});t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});return {path,requests};}
const send=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};

test('system client sends only status/run over local IPC and strips root diagnostics',async t=>{
 const pending=job(),b=await broker(t,(entry,res)=>{const selected=entry.method==='POST'?{...pending,id:entry.body.request_id,action:entry.body.action}:pending;send(res,202,{data:{...state({busy:true,can_run:false,job:selected}),secret:'PRIVATE',path:'/root/private',job:{...selected,message:'PRIVATE',diagnostic:'PRIVATE'}}});});
 const result=await requestSystemControl('status',undefined,{socketPath:b.path});assert.equal(result.job.message,'Waiting for the system worker.');assert.equal(JSON.stringify(result).includes('PRIVATE'),false);assert.equal(JSON.stringify(result).includes('/root'),false);
 const id=randomUUID();await requestSystemControl('run',{request_id:id.toUpperCase(),action:'restart-radius',confirm:true},{socketPath:b.path});
 assert.deepEqual(b.requests.map(({method,path,body})=>({method,path,body})),[{method:'GET',path:'/system/status',body:null},{method:'POST',path:'/system/run',body:{request_id:id,action:'restart-radius',confirm:true}}]);assert.ok(b.requests.every(entry=>entry.headers.cookie===undefined));
});

test('mutation responses must match the submitted UUID and action rather than a stale job',async t=>{
 let mismatch='id';const b=await broker(t,(entry,res)=>send(res,202,{data:state({busy:true,can_run:false,job:job(mismatch==='action'?'shutdown':entry.body.action,{id:mismatch==='id'?randomUUID():entry.body.request_id})})}));
 for(mismatch of ['id','action'])await assert.rejects(requestSystemControl('run',{request_id:randomUUID(),action:'restart-radius',confirm:true},{socketPath:b.path}),SystemClientError);
 assert.equal(b.requests.length,2,'A mismatched response never causes an automatic mutation retry');
});

test('unit names, commands, paths, hosts and missing confirmation never reach the privileged socket',async t=>{
 const b=await broker(t,(_entry,res)=>send(res,200,{data:state()})),id=randomUUID();
 for(const body of [null,[],{}, {request_id:id,action:'reboot',confirm:false},{request_id:id,action:'reboot'},{request_id:id,action:'shell',confirm:true},{request_id:'../../root',action:'shutdown',confirm:true},...['unit','command','argv','path','host','environment'].map(field=>({request_id:id,action:'restart-radius',confirm:true,[field]:'untrusted'}))])await assert.rejects(requestSystemControl('run',body,{socketPath:b.path}),failure=>failure instanceof SystemClientError&&failure.status===400);
 await assert.rejects(requestSystemControl('restart',{request_id:id},{socketPath:b.path}),{status:400});assert.equal(b.requests.length,0);
 for(const action of ['restart-radius','reboot','shutdown'])assert.deepEqual(validateSystemRunRequest({request_id:id,action,confirm:true}),{request_id:id,action,confirm:true});
});

test('power actions can report requested but never observed completion',()=>{
 for(const action of ['reboot','shutdown']){
  const requested=normalizeSystemStatus(state({job:job(action,{status:'requested',stage:'requested'})}));assert.equal(requested.job.power_observed,false);assert.match(requested.job.message,/cannot be observed/);
  assert.throws(()=>normalizeSystemStatus(state({job:job(action,{status:'complete',stage:'complete',service_verified:true})})),SystemClientError);
  assert.throws(()=>normalizeSystemStatus(state({job:job(action,{status:'requested',stage:'requested',power_observed:true})})),SystemClientError);
 }
 const complete=normalizeSystemStatus(state({job:job('restart-radius',{status:'complete',stage:'complete',service_verified:true})}));assert.match(complete.job.message,/verified active/);
 assert.throws(()=>normalizeSystemStatus(state({job:job('restart-radius',{status:'complete',stage:'complete'})})),SystemClientError);
 const interrupted=normalizeSystemStatus(state({job:job('shutdown',{status:'failed',stage:'interrupted',error:'/root/private-log'})}));assert.match(interrupted.job.error,/unknown/);assert.equal(interrupted.job.error.includes('/root'),false);
});

test('broker error codes map to fixed public messages without returning secret output',async t=>{
 let code='busy';const b=await broker(t,(_entry,res)=>send(res,409,{code,error:'PRIVATE /etc/environment',stdout:'PRIVATE'}));
 for(code of ['busy','request_conflict','history_full','forbidden','constructor','__proto__','unknown'])await assert.rejects(requestSystemControl('status',undefined,{socketPath:b.path}),failure=>failure instanceof SystemClientError&&!/PRIVATE|\/etc/.test(failure.message));
});

test('hard deadlines, byte limits and malformed JSON never retry a system mutation',async t=>{
 const deadline=brokerDeadline(t,40);
 let scenario='stall';const b=await broker(t,(_entry,res)=>{if(scenario==='stall'){deadline.stall(res);res.writeHead(200,{'Content-Type':'application/json'});res.write('{"data":');}if(scenario==='large')res.end('x'.repeat(3000));if(scenario==='broken')res.end('{broken');});
 await deadline.check(timeoutMs=>requestSystemControl('run',{request_id:randomUUID(),action:'reboot',confirm:true},{socketPath:b.path,timeoutMs}),SystemClientError);
  for(scenario of ['large','broken'])await assert.rejects(requestSystemControl('status',undefined,{socketPath:b.path,maximumBytes:1024}),SystemClientError);assert.equal(b.requests.filter(entry=>entry.method==='POST').length,1);
});

test('disabled/demo state has no control and malformed or contradictory states fail closed',()=>{
 assert.deepEqual(normalizeSystemStatus(disabledSystemStatus()),disabledSystemStatus());assert.equal(disabledSystemStatus().can_run,false);
 for(const candidate of [state({can_run:'yes'}),state({busy:true,can_run:true}),state({supported:false,can_run:true}),state({radius_state:'/root/private'}),state({observed_at:'not a timestamp'}),state({job:job('restart-radius',{status:'running',stage:'complete'})})])assert.throws(()=>normalizeSystemStatus(candidate),SystemClientError);
});
