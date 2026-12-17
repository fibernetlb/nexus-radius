import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {createSocket} from 'node:dgram';
import {mkdtempSync,realpathSync,rmSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../src/db.mjs';
import {protectConnection} from '../src/sql-policy.mjs';
import {createPppoeSyslog} from '../src/pppoe-syslog.mjs';

const host='127.0.0.1',admin={id:'example-admin',role:'admin'};
const header='<30>Dec 17 12:31:00 access-1 accel-pppd[42]: ';
const sample=header+'ppp42: alice: authentication succeeded';
const temporary=()=>{
  const parent=realpathSync(tmpdir()),dir=mkdtempSync(join(parent,'nexus-pppoe-events-'));
  return {dir,clean:()=>{
    const checked=realpathSync(dir);
    assert.equal(dirname(checked),parent);
    assert.match(basename(checked),/^nexus-pppoe-events-[a-zA-Z0-9]+$/);
    rmSync(checked,{recursive:true,force:true,maxRetries:3});
  }};
};
async function socket(){
  const s=createSocket('udp4');
  await new Promise((ok,fail)=>{s.once('error',fail);s.bind(0,host,ok);});
  return s;
}
async function until(read){
  for(let i=0;i<150;i++){const result=read();if(result)return result;await sleep(30);}
  assert.fail('Receiver did not reach the expected state.');
}
async function setup(t,dir,options={}){
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  protectConnection(db);
  const create=()=>createPppoeSyslog({db,dbPath:dir?join(dir,'app.sqlite'):':memory:',address:host,...options});
  const receiver=create(),sender=await socket(),probe=await socket(),port=probe.address().port;
  await new Promise(ok=>probe.close(ok));
  t.after(()=>{sender.close();receiver.close();});
  const send=data=>new Promise((ok,fail)=>sender.send(data,port,host,e=>e?fail(e):ok()));
  const register=()=>db.prepare('INSERT INTO nas(id,name,ip,coa_port,secret,exporter_ip,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('nas1','Lab',host,3799,randomBytes(16).toString('hex'),'192.0.2.1',new Date().toISOString());
  return {db,receiver,create,send,port,register,sender};
}
test('only current NAS peers can send typed PPPoE diagnostics, never raw lines or billing writes',async t=>{
  const {dir,clean}=temporary();
  let time=Date.UTC(2026,11,17,9);
  const {receiver,create,db,send,port,register}=await setup(t,dir,{now:()=>time});
  let next;
  t.after(()=>{next?.close();clean();});
  const query=params=>receiver.list(new URLSearchParams(params));
  receiver.configure(admin,{enabled:true,port,revision:0});
  await until(()=>query().status.state==='listening');
  await send(sample);
  await until(()=>query().status.rejected===1);
  register();
  const marker=randomBytes(24).toString('hex');
  await send(sample+' notes='+marker);
  await send(sample+' password='+marker);
  await send(header+'ppp31: bob: authentication failed');
  await send(Buffer.alloc(4097));
  await until(()=>query().status.accepted===2);
  const {status,items,total}=query();
  assert.equal(total,2);assert.equal(status.rejected,3);assert.equal(status.received,5);
  assert.equal(status.last_received_at,new Date(time).toISOString());
  assert.deepEqual(status.nases.map(n=>({...n})),[{id:'nas1',name:'Lab',ip:host}]);
  assert.equal(items[0].kind,'auth_failure');assert.equal(items[0].username,'bob');
  assert.equal(items[1].username,'alice');assert.equal(items[1].source_ip,host);
  assert.equal(query('username=alice&kind=auth_success&nas_id=nas1&day=2026-12-17').total,1);
  for(const filter of ['username=ali','username=ALICE','username=%25','nas_id=nas2','day=2026-12-18'])assert.equal(query(filter).total,0);
  for(const filter of ['page=0','page=801','page=1&page=2','kind=raw','day=2026-02-29','sql=x'])assert.throws(()=>query(filter),{status:400});
  db.prepare('UPDATE nas SET deleted_at=? WHERE id=?').run(new Date(time).toISOString(),'nas1');
  await send(sample);
  await until(()=>query().status.rejected===4);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM daily_usage').get().n,0);
  receiver.close();
  for(const file of readdirSync(dir))assert.equal(readFileSync(join(dir,file)).includes(marker),false);
  next=create();next.start();
  assert.equal(next.list().total,2);assert.equal(next.list().status.port,port);
  time+=8*86400000;
  assert.equal(next.list().total,0);
});
test('admin settings are revision checked, audited and persistent, with reserved ports protected',async t=>{
  const {receiver,create,db,port,sender}=await setup(t);
  const input={enabled:true,port,revision:0};
  for(const actor of [null,{role:'reseller'},{...admin,read_only:true}])assert.throws(()=>receiver.configure(actor,input),{status:403});
  for(const bad of [0,53,1023,65536,1812,2055,3799,'5514',null])assert.throws(()=>receiver.configure(admin,{...input,port:bad}),{status:400});
  assert.throws(()=>receiver.configure(admin,{...input,extra:1}),{status:400});
  receiver.configure(admin,{...input,port:sender.address().port});
  await until(()=>receiver.list().status.state==='error');
  assert.equal(receiver.list().status.error_code,'port_in_use');
  assert.throws(()=>receiver.configure(admin,input),{status:409});
  receiver.configure(admin,{...input,revision:1});
  await until(()=>receiver.list().status.state==='listening');
  const saved=receiver.configure(admin,{port:514,enabled:false,revision:2});
  assert.equal(saved.status.state,'disabled');assert.equal(saved.status.revision,3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM audit WHERE operator_id=?').get(admin.id).n,3);
  receiver.close();
  const next=create();t.after(()=>next.close());next.start();
  assert.equal(next.list().status.state,'disabled');assert.equal(next.list().status.port,514);
});
test('demo and failed diagnostic storage never enable a collector or block the primary database',async t=>{
  const {dir,clean}=temporary(),demo=await setup(t,null,{demo:true});
  demo.receiver.start();assert.equal(demo.receiver.list().status.state,'demo');
  assert.throws(()=>demo.receiver.configure(admin,{port:5514,enabled:true,revision:0}),{status:409});
  const {receiver,db}=await setup(t,dir);
  t.after(clean);
  writeFileSync(join(dir,'pppoe-syslog.sqlite'),'invalid database',{mode:0o600});
  receiver.start();assert.equal(receiver.list().status.error_code,'storage_unavailable');
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n,0);
});
test('dedicated storage waits for a mount, resumes and never falls back to the main database directory',async t=>{
  const app=temporary(),disk=temporary();
  let ready=false;
  const inspectVolume=()=>({path:disk.dir,ready,device:ready?'lab-volume':null,reason:ready?null:'not_mounted'});
  let time=Date.UTC(2026,11,17);
  const {receiver,register,send,port}=await setup(t,app.dir,{inspectVolume,retentionDays:365,now:()=>time});
  t.after(()=>{app.clean();disk.clean();});
  register();receiver.configure(admin,{enabled:true,port,revision:0});
  assert.equal(receiver.list().status.error_code,'storage_unavailable');
  assert.deepEqual(readdirSync(app.dir),[]);assert.deepEqual(readdirSync(disk.dir),[]);
  ready=true;
  await until(()=>receiver.list().status.state==='listening');
  await send(sample);
  await until(()=>receiver.list().total===1);
  assert.equal(receiver.list().status.retention_days,365);
  time+=364*86400000;
  assert.equal(receiver.list().total,1);
  assert.ok(readdirSync(disk.dir).includes('pppoe-syslog.sqlite'));
  ready=false;
  assert.equal(receiver.list().status.state,'error');
  assert.equal(receiver.list().total,0);
  ready=true;assert.equal(receiver.list().total,1);
  time+=2*86400000;
  assert.equal(receiver.list().total,0);
  receiver.close();assert.deepEqual(readdirSync(app.dir),[]);
});

test('settings survive a restart and expanding retention cannot expose expired rows from a detached drive',async t=>{
  const app=temporary(),disk=temporary();
  let ready=true,time=Date.UTC(2026,11,17);
  const inspectVolume=()=>({path:disk.dir,ready,device:ready?'lab-volume':null,reason:ready?null:'not_mounted'});
  const {receiver,create,register,send,port,db}=await setup(t,app.dir,{inspectVolume,retentionDays:365,now:()=>time});
  let next;
  t.after(()=>{next?.close();app.clean();disk.clean();});
  register();receiver.configure(admin,{enabled:true,port,revision:0});
  await until(()=>receiver.list().status.state==='listening');
  await send(sample);await until(()=>receiver.list().total===1);
  ready=false;time+=31*86400000;
  assert.equal(receiver.settings().state,'error');
  const input={enabled:true,port,revision:1,retention_days:30,destinations_enabled:false,destinations_hours:48};
  assert.throws(()=>receiver.configure(admin,input,true),{status:409});
  receiver.configure(admin,{...input,confirm_retention_reduction:true},true);
  receiver.configure(admin,{...input,revision:2,retention_days:365},true);
  receiver.close();ready=true;next=create();next.start();
  assert.equal(next.list().total,0);
  assert.deepEqual(next.destinationSettings(),{enabled:false,retention_hours:48});
  assert.equal(next.settings().revision,3);
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE action='Log settings'").get().n,2);
});

test('event pages are bounded and a burst never overfills the writer',async t=>{
  const {receiver,register,send,port}=await setup(t,null,{now:()=>Date.UTC(2026,11,17,12)});
  register();receiver.configure(admin,{enabled:true,port,revision:0});
  await until(()=>receiver.list().status.state==='listening');
  for(let i=0;i<27;i++){for(let j=0;j<10;j++)await send(sample);await sleep(5);}
  await until(()=>receiver.list().status.accepted===250);
  assert.ok(receiver.list().status.dropped>0);
  const first=receiver.list(),second=receiver.list(new URLSearchParams('page=2'));
  assert.equal(first.items.length,50);assert.equal(second.items.length,50);
  assert.ok(first.items.at(-1).id>second.items[0].id);
});
