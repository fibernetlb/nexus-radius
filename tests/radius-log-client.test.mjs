import test from 'node:test';
import {brokerDeadline} from './broker-deadline.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestRadiusLogs, normalizeRadiusLogs, RadiusLogClientError, NATIVE_RADIUS_CODES } from '../src/radius-log-client.mjs';

const event=extra=>({id:'native-'+'a'.repeat(64),event_at:'2026-12-15T12:00:00.000Z',category:'system',type:'daemon',code:'daemon_unknown_client',message:'PRIVATE',severity:'warning',outcome:'observed',nas_ip:'192.0.2.9',details:{source:'freeradius_file',raw:'PRIVATE'},...extra});
const state=extra=>({supported:true,observed_at:'2026-12-15T12:00:00Z',events:[event()],coverage:{since:'2026-12-14T12:00:00Z',maximum_events:100,truncated:false,sanitized:true,file:'available',journal:'unavailable',hidden_lines:2,raw:'PRIVATE'},...extra});
async function broker(t,handler){const path=process.platform==='win32'?`\\\\.\\pipe\\nexus-radius-logs-${process.pid}-${randomUUID()}`:join(tmpdir(),`nx-rlog-${randomUUID()}.sock`),requests=[],sockets=new Set(),server=http.createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;requests.push({method:req.method,path:req.url,headers:req.headers,body});handler(res);});server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});await new Promise((accept,reject)=>{server.once('error',reject);server.listen(path,accept);});t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});return {path,requests};}
const send=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};

test('native log IPC has one fixed readonly request and canonical safe projection',async t=>{
 const b=await broker(t,res=>send(res,200,{data:{...state(),secret:'PRIVATE',path:'/root/private'}})),result=await requestRadiusLogs({socketPath:b.path});
 assert.equal(b.requests.length,1);assert.equal(b.requests[0].method,'GET');assert.equal(b.requests[0].path,'/radius/logs');assert.equal(b.requests[0].body,'');assert.equal(b.requests[0].headers.cookie,undefined);assert.equal(b.requests[0].headers.authorization,undefined);
 assert.equal(result.events[0].message,NATIVE_RADIUS_CODES.daemon_unknown_client[1]);assert.deepEqual(result.events[0].details,{source:'freeradius_file'});assert.equal(JSON.stringify(result).includes('PRIVATE'),false);assert.equal(JSON.stringify(result).includes('/root'),false);
});

test('native messages always come from fixed code text including withheld records',()=>{
 for(const [code,[severity,message]] of Object.entries(NATIVE_RADIUS_CODES)){
  const result=normalizeRadiusLogs(state({events:[event({code,severity,message:'PRIVATE',nas_ip:undefined})]}));assert.equal(result.events[0].message,message);assert.equal(result.events[0].severity,severity);assert.equal(JSON.stringify(result).includes('PRIVATE'),false);
 }
});

test('unknown codes, raw sources, identities, duplicate ids and malformed coverage fail closed',()=>{
 const invalid=[
  state({events:[event({code:'constructor'})]}),state({events:[event({code:'__proto__'})]}),
  state({events:[event({id:'password-fingerprint'})]}),state({events:[event(),event()]}),
  state({events:[event({event_at:'PRIVATE'})]}),state({events:[event({nas_ip:'192.0.2.9 PRIVATE'})]}),
  state({events:[event({category:'authentication'})]}),state({events:[event({type:'raw'})]}),
  state({events:[event({severity:'error'})]}),state({events:[event({outcome:'accept'})]}),
  state({events:[event({details:{source:'/etc/accel-radius/environment'}})]}),
  state({events:Array.from({length:101},()=>event())}),state({coverage:{...state().coverage,sanitized:false}}),
  state({coverage:{...state().coverage,maximum_events:1000}}),state({coverage:{...state().coverage,hidden_lines:-1}}),
  state({coverage:{...state().coverage,file:'PRIVATE'}}),state({supported:false}),state({observed_at:'PRIVATE'})
 ];for(const value of invalid)assert.throws(()=>normalizeRadiusLogs(value),RadiusLogClientError);
});

test('native reader failures return fixed public text and do not retry',async t=>{
 const b=await broker(t,res=>send(res,503,{code:'unavailable',error:'PRIVATE /etc/accel-radius/environment',stdout:'PRIVATE'}));
 await assert.rejects(requestRadiusLogs({socketPath:b.path}),failure=>failure instanceof RadiusLogClientError&&failure.status===503&&!/PRIVATE|\/etc/.test(failure.message));assert.equal(b.requests.length,1);
});

test('hard deadline, byte cap, wrong content type and malformed JSON are bounded',async t=>{
 const deadline=brokerDeadline(t,35);
 let scenario='stall';const b=await broker(t,res=>{if(scenario==='stall'){deadline.stall(res);res.writeHead(200,{'Content-Type':'application/json'});res.write('{"data":');}if(scenario==='large'){res.writeHead(200,{'Content-Type':'application/json'});res.end('x'.repeat(3000));}if(scenario==='broken'){res.writeHead(200,{'Content-Type':'application/json'});res.end('{broken');}if(scenario==='type'){res.writeHead(200,{'Content-Type':'text/plain'});res.end(JSON.stringify({data:state()}));}});
 await deadline.check(timeoutMs=>requestRadiusLogs({socketPath:b.path,timeoutMs}),RadiusLogClientError);
  for(scenario of ['large','broken','type'])await assert.rejects(requestRadiusLogs({socketPath:b.path,maximumBytes:1024}),RadiusLogClientError);assert.equal(b.requests.length,4);
});

test('transport options cannot add commands or bodies and invalid limits make no request',async t=>{
 const b=await broker(t,res=>send(res,200,{data:state({events:[]})}));
 for(const extra of [{timeoutMs:0},{timeoutMs:11000},{maximumBytes:0},{maximumBytes:65537},{socketPath:''}])await assert.rejects(requestRadiusLogs({socketPath:b.path,...extra}),RadiusLogClientError);
 assert.equal(b.requests.length,0);await requestRadiusLogs({socketPath:b.path,command:'cat /root/private',body:'PRIVATE',unit:'other.service'});assert.equal(b.requests[0].body,'');assert.equal(b.requests[0].path,'/radius/logs');
});
