import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {createService} from '../src/service.mjs';
import {startDashboardReader} from '../src/dashboard-reader.mjs';

test('dashboard reads committed records during a write, verifies sessions and restricts routes',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'dash-reader-')),dbPath=join(dir,'app.sqlite');
 const s=createService({dbPath,demo:true,timezone:'UTC',adminEmail:'admin@example.test',adminPassword:'DemoAccess!2026',encryptionKey:'ad'.repeat(32)});
 const reader=startDashboardReader(dbPath,'UTC');
 t.after(async()=>{await reader.close();s.close();rmSync(dir,{recursive:true,force:true});});
 const {actor,token}=s.login('admin@example.test','DemoAccess!2026');
 const get=(path,extra={})=>reader.get({path,actorId:actor.id,token,query:{},compress:true,...extra});
 const read=async(path,extra)=>{
  const response=await get(path,extra);
  assert.equal(response?.status,200,path);
  return JSON.parse(Buffer.from(response.gzip?gunzipSync(response.body):response.body).toString()).data;
 };
 const before=s.referenceRequest({actor,method:'GET',path:'/users/directory',query:{},body:{}}).data;
 s.db.exec("BEGIN IMMEDIATE; UPDATE subscribers SET name='Uncommitted'");
 try{
  const data=await read('/users/directory');
  assert.deepEqual(data.items.map(x=>x.name),before.items.map(x=>x.name));
  assert.equal((await read('/overview')).metrics.subscribers,before.total);
  assert.ok((await read('/resellers')).items.length);
  const feed=await read('/users/online-traffic');
  assert.ok(feed.items.length);
  assert.ok(Number.isSafeInteger(feed.before_sample_ms)&&feed.before_sample_ms>=0);
  assert.ok(await read('/users/quota-usage'));
 }finally{s.db.exec('ROLLBACK');}
 const observed_at=new Date().toISOString();
 const live={username:'rana.nassar',sid:'verified',instance:1,ip:'198.51.100.2',observed_at,interval_seconds:1,download_bps:42,upload_bps:20};
 const snapshot={host:'192.0.2.10',configured:true,status:'live',radius_enabled:true,nas_reachable:true,nas_enabled:true,observed_at,items:[live]};
 const owners={host:snapshot.host,at:Date.now(),owners:[{local:new Map(),radius:new Map([[live.sid,{username:live.username,ip:live.ip,owner:'192.0.2.18'}]])}],local:new Set(['192.0.2.18'])};
 const online=async()=> (await read('/users/directory',{evidence:{snapshot,owners},query:{status:'online'}})).items.find(x=>x.username===live.username);
 assert.equal((await online()).presence_source,'verified_owner');
 owners.at-=4001;
 assert.equal(await online(),undefined);
 assert.equal(await get('/settings/backups'),null);
 assert.equal((await get('/overview',{actorId:'unrelated'})).status,401);
 const partner=s.createReseller(actor,{name:'New partner',email:'new@example.test',password:'TestPartner!123'});
 const login=s.login(partner.email,'TestPartner!123');
 const restricted=await get('/users/directory',{actorId:login.actor.id,token:login.token});
 assert.ok(restricted);
 if(restricted.status===200)assert.equal(JSON.parse(Buffer.from(restricted.body).toString()).data.total,0);
 else assert.equal(restricted.status,403);
 s.logout(token);
 assert.equal((await get('/overview')).status,401);
});
