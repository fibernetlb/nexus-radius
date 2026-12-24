import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createService } from '../src/service.mjs';
import { createFlowQueue } from '../src/flow-ingest.mjs';
import { startFlowWorker } from '../src/flow-worker.mjs';

const host='127.0.0.1', client='100.64.100.1', remote='198.51.100.1';

// NetFlow v9 template 256: IPv4 source/destination, octets, first/last switched.
function v9(sequence,rows=[],template=true) {
  const packet=Buffer.alloc(20+(template?28:0)+(rows.length?4+24*rows.length:0));
  packet.writeUInt16BE(9,0);
  packet.writeUInt16BE(rows.length+Number(template),2);
  packet.writeUInt32BE(100000,4);
  packet.writeUInt32BE(Math.floor(Date.now()/1000),8);
  packet.writeUInt32BE(sequence,12);
  packet.writeUInt32BE(1,16);
  let offset=20;
  if(template){
    for(const n of [0,28,256,5,8,4,12,4,1,8,22,4,21,4])offset=packet.writeUInt16BE(n,offset);
  }
  if(rows.length){
    offset=packet.writeUInt16BE(256,offset);
    offset=packet.writeUInt16BE(4+24*rows.length,offset);
    for(const [src,dst,bytes] of rows){
      for(const ip of [src,dst])offset+=Buffer.from(ip.split('.').map(Number)).copy(packet,offset);
      offset=packet.writeBigUInt64BE(BigInt(bytes),offset);
      offset=packet.writeUInt32BE(98000,offset);
      offset=packet.writeUInt32BE(99000,offset);
    }
  }
  return packet;
}

// A second FlowSet without a template signals receipt of this datagram on the
// worker before its batch timer, without making assumptions about UDP latency.
function packetWithWarning() {
  const packet=Buffer.concat([v9(1,[[client,remote,37]]),Buffer.from([1,1,0,8,0,0,0,1])]);
  packet.writeUInt16BE(3,2);
  return packet;
}

async function until(description,ready) {
  const deadline=performance.now()+8000;
  while(!ready()){
    if(performance.now()>deadline)assert.fail('Timed out waiting for '+description);
    await delay(15);
  }
}

async function fixture(t,{registered=true,onEvent,onReconcile}={}) {
  const dir=await mkdtemp(join(tmpdir(),'nexus-flow-worker-'));
  const dbPath=join(dir,'fixture.sqlite'), timezone='UTC', adminPassword=randomUUID();
  const failures=[], reconciled=[];
  let service,worker,sender,closing;
  const close=()=>closing??=worker.close();
  t.after(async()=>{
    try{
      sender?.close();
      if(worker)await close();
    }finally{
      await service?.close();
      await rm(dir,{recursive:true,force:true,maxRetries:5});
    }
    assert.deepEqual(failures,[]);
  });
  const writerSignal=new Int32Array(new SharedArrayBuffer(4));
  service=createService({writerSignal,dbPath,timezone,encryptionKey:randomBytes(32).toString('hex'),adminEmail:'flow-worker',adminPassword});
  const actor=service.login('flow-worker',adminPassword).actor;
  const plan=service.createPlan(actor,{name:'Worker',price_cents:500,currency:'USD',cycle_days:30,
    daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  const register=()=>service.createNas(actor,{name:'Worker NAS',ip:'192.0.2.45',exporter_ip:host,secret:randomUUID()});
  function subscribe(username,address) {
    const sub=service.createSubscriber(actor,{name:username,username,password:randomUUID(),plan_id:plan.id});
    service.accounting({'NAS-IP-Address':'192.0.2.45','User-Name':username,'Acct-Session-Id':username+'-session',
      'Acct-Status-Type':'Start','Framed-IP-Address':address,'Event-Timestamp':new Date(Date.now()-30000).toISOString()});
    return sub.id;
  }
  function setup() {
    register();
    return subscribe('worker-first',client);
  }
  const id=registered?setup():null;
  const collector={packets:0,decode_errors:0,ingest_errors:0,last_packet:null,last_error:null};
  const options={writerSignal,dbPath,timezone,host,port:0,collector,onEvent,onFailure:error=>failures.push(error),
    onReconcile(ids){reconciled.push(...ids);if(onReconcile)onReconcile(ids);else service.reconcile(ids);}};
  worker=await startFlowWorker(options);
  assert.equal(worker.address.address,host);
  assert.ok(worker.address.port>0);
  sender=createSocket('udp4');
  sender.bind(0,host);
  await once(sender,'listening');
  sender.connect(worker.address.port,host);
  await once(sender,'connect');
  const send=packet=>new Promise((resolve,reject)=>sender.send(packet,error=>error?reject(error):resolve()));
  const stats=()=>service.db.prepare('SELECT * FROM collector_stats WHERE id=1').get();
  const usage=()=>service.db.prepare('SELECT * FROM daily_usage').all();
  return {service,actor,setup,subscribe,id,collector,options,worker,reconciled,send,close,stats,usage};
}

test('NetFlow worker resolves v9 session owners, directions and bypass once across replay',async t=>{
  const f=await fixture(t), peer='100.64.100.2', shared='100.64.100.3';
  const peerId=f.subscribe('worker-peer',peer);
  f.subscribe('worker-shared-a',shared);
  f.subscribe('worker-shared-b',shared);
  f.service.createBypass(f.actor,{name:'Cache',cidr:'203.0.113.0/24'});
  await f.send(v9(1));
  const data=v9(2,[[client,remote,40],[remote,client,100],['203.0.113.1',client,30],
    [client,peer,20],[remote,'198.51.100.2',50],[shared,client,80]],false);
  await f.send(data);
  await f.send(data);
  await until('template, data and replay',()=>f.collector.packets===3);
  await f.close();
  const stats=f.stats(), usage=f.usage();
  assert.equal(stats.accepted_batches,1);
  assert.equal(stats.unmapped_records,1);
  assert.equal(stats.ambiguous_records,1);
  assert.equal(usage.length,2);
  const first=usage.find(row=>row.subscriber_id===f.id);
  assert.equal(first.chargeable_bytes,160);
  assert.equal(first.chargeable_download_bytes,100);
  assert.equal(first.chargeable_upload_bytes,60);
  assert.equal(first.bypass_bytes,30);
  assert.equal(first.bypass_download_bytes,30);
  assert.equal(usage.find(row=>row.subscriber_id===peerId).chargeable_download_bytes,20);
  assert.deepEqual(f.reconciled.sort(),[f.id,peerId].sort());
  assert.equal(f.collector.last_error,null);
});

test('NetFlow worker drops unknown exporters before decoding or caching templates and sees new registrations',async t=>{
  const f=await fixture(t,{registered:false});
  const rows=[[remote,client,42]];
  await f.send(v9(1,rows));
  await f.send(Buffer.from([0,9]));
  await until('unregistered datagrams',()=>f.collector.packets===2);
  assert.equal(f.collector.decode_errors,0);
  assert.equal(f.stats().accepted_batches,0);
  assert.deepEqual(f.usage(),[]);
  const id=f.setup();
  await f.send(v9(2,rows,false));
  await until('missing template warning',()=>f.collector.packets===3);
  assert.match(f.collector.last_error,/missing/i);
  await f.send(v9(3,rows));
  await until('new exporter usage',()=>f.stats().accepted_batches===1);
  await f.close();
  assert.equal(f.usage()[0].chargeable_bytes,42);
  assert.deepEqual(f.reconciled,[id]);
});

test('NetFlow worker reports decode and transaction errors without losing the next valid batch',async t=>{
  const f=await fixture(t);
  await f.send(Buffer.from([0,9]));
  await until('decode failure',()=>f.collector.decode_errors===1);
  assert.match(f.collector.last_error,/truncated/i);
  // Valid individual records that would exceed the safe daily byte total together.
  await f.send(v9(1,Array(10).fill([remote,client,1_000_000_000_000_000])));
  await f.send(v9(2,[[remote,client,89]]));
  await until('failed and accepted batches',()=>f.collector.ingest_errors===1 && f.stats().accepted_batches===1);
  await f.close();
  assert.equal(f.collector.packets,3);
  assert.equal(f.usage()[0].chargeable_bytes,89);
  assert.deepEqual(f.reconciled,[f.id]);
});

test('NetFlow worker waits for a competing SQLite writer and charges replayed input once',async t=>{
  const events=[];
  const f=await fixture(t,{onEvent:code=>events.push(code)});
  const packet=packetWithWarning();
  f.service.db.exec('BEGIN IMMEDIATE');
  try{
    await f.send(packet);
    await f.send(packet);
    await until('worker receipt under lock',()=>events.includes('FLOW_PROTOCOL_WARNING'));
    await delay(100); // Hold the writer lock beyond the 20 ms batch flush.
    assert.equal(f.stats().accepted_batches,0);
    assert.deepEqual(f.usage(),[]);
    assert.deepEqual(f.reconciled,[]);
  }finally{
    f.service.db.exec('COMMIT');
  }
  await until('commit after writer release',()=>f.reconciled.length && f.collector.packets===2);
  await f.close();
  assert.equal(f.collector.ingest_errors,0);
  assert.equal(f.stats().accepted_batches,1);
  assert.equal(f.usage()[0].chargeable_upload_bytes,37);
  assert.deepEqual(f.reconciled,[f.id]);
});

test('NetFlow worker sees committed bypass additions and removals without reclassifying prior traffic',async t=>{
  const f=await fixture(t);
  async function download(sequence,bytes){
    await f.send(v9(sequence,[[remote,client,bytes]],sequence===1));
    await until('flow commit '+sequence,()=>f.stats().accepted_batches===sequence);
  }
  const total=column=>f.usage().reduce((sum,row)=>sum+row[column],0);
  await download(1,41);
  assert.equal(total('chargeable_download_bytes'),41);
  const rule=f.service.createBypass(f.actor,{name:'Temporary cache',cidr:'198.51.100.0/24'});
  await download(2,52);
  assert.equal(total('chargeable_download_bytes'),41);
  assert.equal(total('bypass_download_bytes'),52);
  f.service.deleteBypass(f.actor,rule.id);
  await download(3,63);
  await f.close();
  assert.equal(total('chargeable_download_bytes'),104);
  assert.equal(total('bypass_download_bytes'),52);
  assert.equal(f.collector.last_error,null);
});

test('NetFlow worker drains queued records on immediate shutdown after a protocol warning',async t=>{
  let closing;
  const f=await fixture(t,{onEvent(code){if(code==='FLOW_PROTOCOL_WARNING')closing=f.close();}});
  await f.send(packetWithWarning());
  await until('close request',()=>closing);
  await closing;
  assert.equal(f.collector.packets,1);
  assert.match(f.collector.last_error,/257 is missing/i);
  assert.equal(f.stats().accepted_batches,1);
  assert.equal(f.usage()[0].chargeable_upload_bytes,37);
  assert.deepEqual(f.reconciled,[f.id]);
});

test('NetFlow worker commits during a blocked main event loop and flushes stats and reconciliation on close',async t=>{
  const f=await fixture(t);
  const waitCell=new Int32Array(new SharedArrayBuffer(4));
  await f.send(v9(1,[[client,remote,123]]));
  // No main-thread timers, message handlers or queued callbacks can run here.
  const deadline=performance.now()+5000;
  while(!f.usage().length && performance.now()<deadline)Atomics.wait(waitCell,0,0,15);
  assert.equal(f.usage()[0]?.chargeable_upload_bytes,123);
  await f.close();
  assert.deepEqual(f.reconciled,[f.id]);
  assert.equal(f.collector.packets,1);
  assert.ok(Number.isFinite(Date.parse(f.collector.last_packet)));
  assert.equal(f.collector.last_error,null);
});

test('Post-commit policy failures report an error without retrying usage or blocking further notifications',async t=>{
  const events=[];
  const f=await fixture(t,{onEvent:code=>events.push(code),onReconcile(){
    if(!events.length)throw Error('Synthetic policy failure');
  }});
  const packet=v9(1,[[remote,client,80]]);
  await f.send(packet);
  await until('policy failure',()=>events.length);
  assert.deepEqual(events,['POLICY_RECONCILE_FAILED']);
  assert.equal(f.stats().accepted_batches,1);
  assert.equal(f.usage()[0].chargeable_bytes,80);
  await f.send(packet);
  await f.send(v9(2,[[remote,client,23]]));
  await until('next notification',()=>f.reconciled.length===2);
  await f.close();
  assert.equal(f.collector.ingest_errors,1);
  assert.equal(f.stats().accepted_batches,2);
  assert.equal(f.usage().reduce((sum,row)=>sum+row.chargeable_bytes,0),103);
  assert.deepEqual(f.reconciled,[f.id,f.id]);
});

test('one committed quota crossing queues one FUP change for an admitted session',async t=>{
  // Start far enough before the synthetic v9 interval, on the same UTC day.
  const now=Date.now()-60000;
  t.mock.timers.enable({apis:['Date'],now:now%86400000<10000?now-60000:now});
  const f=await fixture(t);
  const {service,actor}=f;
  const [invoice]=service.listInvoices(actor);
  service.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:randomUUID()});
  const username='worker-first',nas='192.0.2.45',address='100.64.100.15';
  const identity={'NAS-IP-Address':nas,'User-Name':username};
  service.accounting({...identity,'Acct-Session-Id':'worker-first-session','Framed-IP-Address':client,
    'Acct-Status-Type':'Stop','Acct-Session-Time':30,'Event-Timestamp':new Date().toISOString()});
  service.authorize(identity);
  service.recordRadiusPostAuth({nas_ip:nas,username_hex:Buffer.from(username).toString('hex'),
    reply_code:'Access-Accept',event_id:randomUUID()});
  service.accounting({...identity,'Acct-Session-Id':'admitted','Framed-IP-Address':address,
    'Acct-Status-Type':'Start','Event-Timestamp':new Date().toISOString()});
  const pending=()=>service.pendingActions({reconcile:false});
  for(const action of service.pendingActions())service.completeAction(action.id,true,'Fixture ACK');
  t.mock.timers.tick(5000);
  const packet=v9(1,[[remote,address,999999],[address,remote,1],[remote,address,7]]);
  await f.send(packet);
  await f.send(packet);
  await until('post-commit FUP check',()=>f.reconciled.length&&f.collector.packets===2);
  await f.close();
  assert.equal(f.stats().accepted_batches,1);
  assert.equal(f.usage()[0].chargeable_bytes,1000007);
  assert.deepEqual(pending().map(a=>[a.session_id,a.rate,a.disconnect]),[['admitted','500/200',false]]);
});

test('a database lock retries the original group once and never replays committed work',()=>{
  for(const failure of ['once','persistent','committed']){
    const calls=[],errors=[];
    const queue=createFlowQueue({
      ingest:packets=>{
        calls.push(packets.length);
        if(failure!=='once'||calls.length===1)
          throw Object.assign(Error('busy'),{errcode:5,flowCommitted:failure==='committed'});
      },
      onError:(error,packet)=>errors.push(packet.batch_id)
    });
    for(let i=1;i<=4;i++)queue.push({batch_id:i,records:[{}]});
    queue.flush();
    assert.deepEqual(calls,failure==='committed'?[4]:[4,4]);
    assert.deepEqual(errors,failure==='once'?[]:failure==='committed'?[1]:[1,2,3,4]);
  }
});

test('NetFlow worker rejects a busy socket at startup and leaves the first listener working',async t=>{
  const f=await fixture(t);
  await assert.rejects(async()=>{
    const second=await startFlowWorker({...f.options,collector:{...f.collector},port:f.worker.address.port});
    await second.close();
  },/EADDRINUSE/);
  await f.send(v9(1,[[remote,client,56]]));
  await until('original listener commit',()=>f.stats().accepted_batches===1);
  await f.close();
  assert.equal(f.usage()[0].chargeable_bytes,56);
});

test('UDP reception continues during a SQLite writer stall and drains exact counted and bypass totals',async t=>{
  const f=await fixture(t);
  f.service.createBypass(f.actor,{name:'Cache',cidr:'203.0.113.0/24'});
  const total=640;
  f.service.db.exec('BEGIN IMMEDIATE');
  try{
    await f.send(v9(1));
    for(let i=0;i<total;i++){
      await f.send(v9(i+2,[[remote,client,53],[client,remote,17],['203.0.113.1',client,31]],false));
      if(i%8===0)await delay(4);
    }
    await delay(100);
    assert.equal(f.stats().accepted_batches,0);
  }finally{f.service.db.exec('ROLLBACK');}
  await until('all delayed datagrams committed',()=>f.stats().accepted_batches===total);
  await f.close();
  assert.equal(f.collector.packets,total+1);
  assert.equal(f.collector.ingest_errors,0);
  assert.equal(f.collector.decode_errors,0);
  const [usage]=f.usage();
  assert.equal(usage.chargeable_bytes,70*total);
  assert.equal(usage.bypass_bytes,31*total);
});

test('foreground transactions signal the writer and release it after rollback or commit',async t=>{
  const f=await fixture(t);
  const signal=f.options.writerSignal;
  const seen=[];
  f.service.db.function('test_foreground',()=>{seen.push(Atomics.load(signal,0));return 1;});
  f.service.db.exec(`CREATE TEMP TRIGGER fail_foreground BEFORE INSERT ON plans
    BEGIN SELECT test_foreground(); SELECT RAISE(ABORT,'forced rollback'); END;`);
  const plan={name:'Writer coordination',price_cents:500,currency:'USD',cycle_days:30,
    daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200};
  assert.throws(()=>f.service.createPlan(f.actor,plan),/forced rollback/);
  assert.deepEqual(seen,[1]);
  assert.equal(Atomics.load(signal,0),0);
  f.service.db.exec('DROP TRIGGER fail_foreground');
  f.service.createPlan(f.actor,plan);
  assert.equal(Atomics.load(signal,0),0);
});
