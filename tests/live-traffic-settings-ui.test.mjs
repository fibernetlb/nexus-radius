import test from 'node:test';
import assert from 'node:assert/strict';
import {validateLiveTrafficSettings,createLiveTrafficSettingsController} from '../public/live-traffic-settings.js';
const value=extra=>({configured:true,radius_enabled:true,nas_enabled:true,nas_reachable:true,interval_seconds:1,...extra});

test('settings distinguish an unreachable unknown NAS state from a confirmed disabled reader',()=>{
 assert.equal(validateLiveTrafficSettings(value({nas_reachable:false,nas_enabled:null})).nas_enabled,null);
 for(const bad of[value({radius_enabled:null}),value({nas_enabled:null}),value({interval_seconds:60}),value({configured:'true'})])assert.throws(()=>validateLiveTrafficSettings(bad));
});

test('each monitoring toggle sends one explicit boolean and uses only authoritative returned state',async()=>{
 const calls=[];let current=value();const controller=createLiveTrafficSettingsController({request:async(path,options)=>{calls.push({path,options});if(options.method==='PATCH')current={...current,...options.body};return current;}});
 await controller.load();await controller.set('radius_enabled',false);assert.equal(controller.state.settings.radius_enabled,false);assert.equal(controller.state.settings.nas_enabled,true);assert.equal(controller.state.notice,'Monitoring setting applied.');
 const patch=calls.find(x=>x.options.method==='PATCH');assert.equal(patch.path,'/reference/settings/live-traffic');assert.deepEqual(patch.options.body,{radius_enabled:false});assert.equal(patch.options.timeoutMs,3000);
 await assert.rejects(controller.set('unexpected',false));assert.equal(calls.filter(x=>x.options.method==='PATCH').length,1);
});

test('failed or contradictory writes reconcile with one GET and never report a success',async()=>{
 for(const contradict of[false,true]){
  const calls=[];let reads=0;const controller=createLiveTrafficSettingsController({request:async(path,options)=>{calls.push(options.method||'GET');if(options.method==='PATCH'){if(contradict)return value();throw Error('Synthetic unavailable transport');}return++reads===1?value():value({radius_enabled:false});}});
  await controller.load();await controller.set('radius_enabled',false);assert.deepEqual(calls,['GET','PATCH','GET']);assert.equal(controller.state.settings.radius_enabled,false);assert.equal(controller.state.notice,'');assert.match(controller.state.error,/could not be confirmed/);assert.equal(controller.state.uncertain,false);
 }
});

test('an uncertain failed reconciliation blocks more writes until a fresh status succeeds',async()=>{
 let reads=0,patches=0,restore=false;const controller=createLiveTrafficSettingsController({request:async(path,options)=>{if(options.method==='PATCH'){patches++;throw Error('Synthetic failed write');}if(++reads===1||restore)return value();throw Error('Synthetic failed read');}});
 await controller.load();await controller.set('radius_enabled',false);assert.equal(controller.state.uncertain,true);await controller.set('nas_enabled',false);assert.equal(patches,1);restore=true;await controller.load();assert.equal(controller.state.uncertain,false);
});

test('NAS controls stay unavailable while unreachable, and duplicate submissions do not overlap',async()=>{
 let patches=0,resolve;const pending=new Promise(done=>{resolve=done;});const controller=createLiveTrafficSettingsController({request:async(path,options)=>{if(options.method==='PATCH'){patches++;return pending;}return value({nas_reachable:false,nas_enabled:null});}});
 await controller.load();await controller.set('nas_enabled',false);assert.equal(patches,0);const first=controller.set('radius_enabled',false);await controller.set('radius_enabled',false);assert.equal(patches,1);resolve(value({radius_enabled:false,nas_reachable:false,nas_enabled:null}));await first;assert.equal(controller.state.settings.radius_enabled,false);
});

test('changing tabs during a read does not leave the settings controller stuck busy',async()=>{
 let active=true,resolve;const pending=new Promise(done=>{resolve=done;});let calls=0;const controller=createLiveTrafficSettingsController({isActive:()=>active,request:()=>++calls===1?pending:Promise.resolve(value())});
 const first=controller.load();active=false;resolve(value());await first;assert.equal(controller.state.busy,false);active=true;await controller.load();assert.equal(calls,2);assert.equal(controller.state.settings.radius_enabled,true);
});

test('disposal ignores late replies and does not start a write or reconciliation after navigation',async()=>{
 let resolve,calls=0;const pending=new Promise(done=>{resolve=done;}),changes=[];const controller=createLiveTrafficSettingsController({request:()=>{calls++;return pending;},onChange:x=>changes.push(x)});
 const first=controller.load();controller.destroy();resolve(value());await first;await controller.set('radius_enabled',false);assert.equal(calls,1);assert.equal(changes.length,1);
});
