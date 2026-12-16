import test from 'node:test';
import assert from 'node:assert/strict';
import {canRunUserDiagnostics,pingSourceHelp,validateTorchResult,createTorchController} from '../public/user-diagnostics.js';
const sample=extra=>({source:'nas_api',subscriber_id:'synthetic-user',session_id:'synthetic-session',target:'100.64.0.2',at:'2026-12-16T12:00:00Z',packets:2,sample_seconds:1,packet_limit:512,limited:false,flows:[{src:'100.64.0.2',dst:'192.0.2.3',protocol:'TCP',src_port:50000,dst_port:443,upload_bps:8000,download_bps:0,packets:2}],...extra});
test('active diagnostics allow normal administrators and resellers but exclude read-only accounts',()=>{
 for(const role of['admin','reseller']){assert.equal(canRunUserDiagnostics({role}),true);assert.equal(canRunUserDiagnostics({role,read_only:true}),false);}assert.equal(canRunUserDiagnostics({role:'other'}),false);assert.match(pingSourceHelp({source:'nas_api'}),/NAS API/);assert.match(pingSourceHelp({}),/RADIUS server/);
});
test('opening Torch sends no request; explicit runs send one empty scoped POST and cannot overlap',async()=>{
 const calls=[];let finish;const controller=createTorchController({subscriberId:'synthetic-user',request:async(path,options)=>{calls.push({path,options});return new Promise(resolve=>{finish=resolve;});}});assert.equal(calls.length,0);const running=controller.run();await controller.run();assert.equal(calls.length,1);assert.equal(controller.state.busy,true);assert.deepEqual(calls[0],{path:'/users/synthetic-user/actions/torch',options:{method:'POST',body:{},timeoutMs:12000}});finish(sample());await running;assert.equal(controller.state.busy,false);assert.equal(controller.state.result.flows[0].download_bps,0);
});
test('Torch only returns bounded known fields and rejects a different subscriber or malformed values',()=>{
 const value=validateTorchResult(sample({raw:'must not render',credentials:'must not render'}),'synthetic-user');assert.equal(value.raw,undefined);assert.equal(value.credentials,undefined);assert.equal(value.flows[0].download_bps,0);
 for(const extra of[{subscriber_id:'another-user'},{source:'other'},{packet_limit:10000},{sample_seconds:60},{packets:513},{flows:Array(101).fill(sample().flows[0])},{flows:[{...sample().flows[0],upload_bps:Infinity}]},{flows:[{...sample().flows[0],dst_port:65536}]}])assert.throws(()=>validateTorchResult(sample(extra),'synthetic-user'));
});
test('failed or invalid samples clear old results and do not retry or expose server payloads',async()=>{
 let count=0;const controller=createTorchController({subscriberId:'synthetic-user',request:async()=>{if(++count===1)return sample();throw Object.assign(Error('sensitive transport content'),{status:409});}});await controller.run();assert.ok(controller.state.result);await controller.run();assert.equal(count,2);assert.equal(controller.state.result,null);assert.match(controller.state.error,/No verified live NAS session/);assert.doesNotMatch(controller.state.error,/sensitive/);
});
test('disposal ignores late samples and denied diagnostics never start a request',async()=>{
 let finish,painted=0;const controller=createTorchController({subscriberId:'synthetic-user',onChange:()=>painted++,request:()=>new Promise(resolve=>{finish=resolve;})});const pending=controller.run();controller.destroy();finish(sample());await pending;assert.equal(painted,1);assert.equal(controller.state.result,null);let calls=0;const denied=createTorchController({subscriberId:'synthetic-user',allowed:false,request:async()=>{calls++;}});await denied.run();assert.equal(calls,0);
});
