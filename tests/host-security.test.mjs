import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {hostSecurity} from '../src/host-security.mjs';

function fixture(){
  const events=[], calls=[];
  const fail=(status,message)=>Object.assign(new Error(message),{status});
  const actor={id:'example',role:'admin'};
  const service={
    listNas(){return [{ip:'198.51.100.2',exporter_ip:'203.0.113.5',name:'example',revision:'private'}];},
    auditHostSecurity(who,event,action){assert.equal(who,actor);events.push([event,action]);}
  };
  const env={}, req={method:'GET',socket:{remoteAddress:'::ffff:192.0.2.8'},headers:{'x-forwarded-for':'192.0.2.9'}};
  const args={service,actor,env,req,fail,demo:false,port:443,flowPort:2055,tls:true};
  const status={management:[],updates:false,pending:null,firewall:false,stale:false};
  const exchange=async payload=>{calls.push(payload);return status;};
  const invoke=(input,options={})=>hostSecurity({...args,input,req:{...req,method:input?'POST':'GET'},...options},exchange);
  return {calls,events,invoke,status};
}
const preview={action:'stage',confirm:true,management:['192.0.2.0/24']};

test('Host guard reads registration and direct HTTPS peer without exposing unrelated settings', async()=>{
  const {invoke,calls,events}=fixture();
  const result=await invoke();
  assert.equal(result.peer,'192.0.2.8');
  assert.deepEqual(result.nas,['198.51.100.2']);
  assert.deepEqual(result.exporters,['203.0.113.5']);
  assert.deepEqual(calls[0],{action:'status',operator:'example',nas:result.nas,exporters:result.exporters,peer:result.peer});
  assert.deepEqual(events,[]);
});

test('Host changes are admin-only, confirmed, restricted to supported ports and unavailable in demo', async()=>{
  const {invoke,calls,events}=fixture();
  for(const options of [{actor:{role:'reseller'}},{actor:{role:'admin',read_only:true}}])await assert.rejects(invoke(preview,options),{status:403});
  for(const options of [{tls:false},{demo:true},{port:8443},{flowPort:9995}])await assert.rejects(invoke(preview,options),{status:409});
  for(const input of [{...preview,confirm:false},{...preview,nas:[]},{...preview,management:[]},{...preview,management:['not a network']},{...preview,management:['192.0.2.0/0']},{...preview,peer:'192.0.2.9'},{action:'confirm',confirm:true,id:'unknown'}])await assert.rejects(invoke(input),{status:400});
  assert.equal((await invoke(undefined,{demo:true})).supported,false);
  assert.deepEqual(calls,[]);assert.deepEqual(events,[]);
});

test('Host preview and confirmation use bounded, explicit inputs and audit events', async()=>{
  const {invoke,calls,events,status}=fixture();
  const id='6e12f182-13b0-4742-93ce-aef2a9b1da0d';
  status.pending={management:preview.management,id,expires_at:'2026-04-19T09:20:15Z',can_confirm:true,seconds_remaining:80};
  assert.equal((await invoke(preview)).pending.seconds_remaining,80);
  assert.deepEqual(calls[0].management,preview.management);
  for(const action of ['confirm','cancel','disable','updates']){
    const body=['confirm','cancel'].includes(action)?{action,confirm:true,id}:{action,confirm:true};
    await invoke(body);
    assert.equal(calls.at(-1).action,action);
    assert.deepEqual(events.slice(-2),[['requested',action],['accepted',action]]);
  }
  status.error='stale';
  await assert.rejects(invoke(preview),{status:409});
  assert.deepEqual(events.at(-1),['failed','stage']);
});

test('Linux host policy, automatic rollback and APT controls use simulated host I/O', {skip:process.platform!=='linux'},()=>{
  const path=fileURLToPath(new URL('../deploy/update/host-security.test.py',import.meta.url));
  const child=spawnSync('/usr/bin/python3',['-I','-B',path],{encoding:'utf8',timeout:15000});
  assert.equal(child.status,0,child.stderr);
});
