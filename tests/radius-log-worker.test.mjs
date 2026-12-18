import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,realpathSync,rmSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {startRadiusLogWorker} from '../src/radius-log-worker.mjs';
import {createReferenceRadiusLogs} from '../src/reference-radius-logs.mjs';

function fixture(t){
  const directory=mkdtempSync(join(realpathSync(tmpdir()),'radius-log-worker-'));
  const path=join(directory,'events.sqlite'),key=randomBytes(32).toString('hex');
  let store;
  async function close(){
    if(store)await store.close();
    store=undefined;
  }
  t.after(async()=>{
    await close();
    for(const suffix of ['','-wal','-shm','-journal'])rmSync(path+suffix,{force:true});
    rmdirSync(directory);
  });
  return {path,key,close,async open(){
    assert.equal(store,undefined);
    store=await startRadiusLogWorker({path,key});
    return store;
  }};
}

const nas={nas_id:'test-nas',nas_name:'Synthetic access server',nas_ip:'192.0.2.5'};
const accounting=attempt=>({...nas,code:'ACCT_INTERIM_ACCEPTED',user_id:'s1',username:'synthetic-user',
  details:{source:'accounting_backend',packet_type:'Interim-Update',attempt}});
const rejected=()=>({...nas,code:'AUTH_POLICY_REJECTED',unknown_username:'unmatched-test-user',
  details:{source:'policy_backend',reason:'subscriber_unknown',mac_address:'02:00:00:00:00:0A'}});

test('closing the log worker drains multiple batches and reopens in insertion order without a dirty shutdown',{timeout:20000},async t=>{
  const f=fixture(t),first=await f.open();
  const count=237;
  for(let i=0;i<count;i++)assert.equal(first.enqueue(accounting(i)),true);
  // No flush or delay. The close request must follow the complete accepted burst.
  await f.close();
  assert.equal(first.enqueue(accounting(count)),false);
  const second=await f.open(),coverage=await second.coverage();
  assert.equal(coverage.available,true);
  assert.equal(coverage.stored_events,count);
  assert.equal(coverage.queued_events,0);
  assert.equal(coverage.dropped_events,0);
  assert.equal(coverage.unclean_shutdowns,0);
  const result=await second.query({category:'accounting'},{exporting:true});
  assert.equal(result.total,count);
  assert.equal(new Set(result.items.map(row=>row.id)).size,count);
  assert.deepEqual(result.items.map(row=>row.details.attempt),Array.from({length:count},(_,i)=>count-1-i));
});

test('overload bounds both queues, replies to every request, and durably counts drops through shutdown',{timeout:30000},async t=>{
  const f=fixture(t),store=await f.open();
  const {queue_limit:limit}=await store.coverage();
  assert.equal(limit,2048);
  // No event loop turn until the entire burst has been submitted. This
  // keeps releases from the worker from racing the producer's queue bound.
  const excess=179;
  for(let i=0;i<limit+excess;i++)assert.equal(store.enqueue(accounting(i)),i<limit);
  const replies=await Promise.allSettled(Array.from({length:12},()=>store.coverage()));
  assert.equal(replies.filter(row=>row.status==='fulfilled').length,8);
  for(const reply of replies){
    if(reply.status==='rejected')assert.equal(reply.reason.status,503);
    else{
      assert.equal(reply.value.dropped_events,excess);
      assert.equal(reply.value.stored_events+reply.value.queued_events,limit);
    }
  }
  assert.equal(await store.flush(),true);
  const before=await store.coverage();
  assert.equal(before.dropped_events,excess);
  assert.ok(before.stored_events>0);
  // Coverage includes the live counter. Verify the completed flush on
  // disk independently, before close has a chance to persist anything.
  const db=new DatabaseSync(f.path,{readOnly:true});
  try{
    assert.equal(db.prepare("SELECT value FROM radius_log_state WHERE key='dropped_events'").get().value,String(excess));
  }finally{db.close();}
  // A last rejected event has no subsequent query or flush to carry its
  // drop notification. Closing must persist that counter as well.
  assert.equal(store.enqueue({code:'INVALID_SYNTHETIC_CODE'}),false);
  await f.close();
  const reopened=await f.open(),after=await reopened.coverage();
  assert.equal(after.dropped_events,excess+1);
  assert.equal(after.queued_events,0);
  assert.equal(after.stored_events,limit);
  const data=await reopened.query({category:'accounting'},{exporting:true});
  assert.equal(data.total,limit);
  assert.deepEqual(data.items.map(row=>row.details.attempt),Array.from({length:limit},(_,i)=>limit-1-i));
});

test('worker flush, concurrent filtered reads and snapshot exports preserve the RADIUS event contract',{timeout:20000},async t=>{
  const f=fixture(t),store=await f.open();
  assert.equal(store.enqueue(accounting(1)),true);
  assert.equal(store.enqueue(rejected()),true);
  assert.equal(store.enqueue(accounting(2)),true);
  await store.flush();
  const [first,rejects,coverage]=await Promise.all([
    store.query({category:'accounting',user:'s1',nas_id:nas.nas_id,page_size:1}),
    store.query({category:'authentication',severity:'warning',outcome:'rejected',q:'02:00:00:00:00:0A'}),
    store.coverage()
  ]);
  assert.equal(coverage.source,'application_events');
  assert.equal(coverage.stored_events,3);
  assert.equal(coverage.queued_events,0);
  assert.equal(first.total,2);
  assert.equal(first.items.length,1);
  assert.equal(first.items[0].details.attempt,2);
  assert.deepEqual(first.nas_options,[{id:nas.nas_id,name:nas.nas_name,ip:nas.nas_ip}]);
  assert.equal(rejects.total,1);
  assert.equal(rejects.items[0].username,'unmatched-test-user');
  assert.equal(rejects.items[0].mac_address,'02:00:00:00:00:0A');
  assert.equal(store.enqueue(accounting(3)),true);
  await store.flush();
  const filter={category:'accounting',snapshot:first.snapshot,page:2,page_size:1};
  const page=await store.query(filter),exported=await store.query(filter,{exporting:true});
  assert.equal(page.total,2);
  assert.equal(page.items[0].details.attempt,1);
  assert.deepEqual(exported.items,[...first.items,...page.items]);
  assert.equal(exported.limit,10000);
  assert.equal(exported.truncated,false);
  assert.equal((await store.query({category:'accounting'})).total,3);
  // Outstanding requests must settle before the worker exits. New work
  // during shutdown is unavailable immediately, never left pending.
  const outstanding=store.query({category:'accounting'}),closing=f.close();
  await assert.rejects(store.coverage(),{status:503});
  assert.equal((await outstanding).total,3);
  await closing;
});

test('unexpected event fields never reach persisted logs, coverage or exports',{timeout:20000},async t=>{
  const f=fixture(t),store=await f.open(),marker='synthetic-private-field-'+randomBytes(8).toString('hex');
  for(const input of [
    {...accounting(1),raw_packet:marker},
    {...accounting(2),message:marker},
    {...rejected(),details:{password:marker}},
    {...rejected(),details:{attributes:{'User-Password':marker}}}
  ])assert.equal(store.enqueue(input),false);
  assert.equal(store.enqueue(rejected()),true);
  await store.flush();
  const rows=await store.query({},{exporting:true});
  assert.equal(rows.total,1);
  assert.equal(rows.items[0].details.reason,'subscriber_unknown');
  const coverage=await store.coverage();
  assert.equal(coverage.dropped_events,4);
  const output=JSON.stringify([rows,coverage]);
  for(const text of [marker,f.key,'raw_packet','details_json','username_fingerprint','User-Password']){
    assert.equal(output.includes(text),false);
  }
  await f.close();
  assert.equal(readFileSync(f.path).includes(marker),false);
});

test('reference log reads and exports authorize the stored operator before dispatching a worker query',{timeout:20000},async t=>{
  const store=await fixture(t).open(),db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT,status TEXT);
    CREATE TABLE reference_operator_access(operator_id TEXT PRIMARY KEY);
    INSERT INTO operators VALUES('full','admin','active'),('limited','admin','active'),('partner','reseller','active');
    INSERT INTO reference_operator_access VALUES('limited');`);
  assert.equal(store.enqueue(rejected()),true);
  assert.equal(store.enqueue(rejected()),true);
  await store.flush();
  const requests=[];
  const logs=createReferenceRadiusLogs({db,store:{query(filters,options){
    requests.push(options.exporting);
    return store.query(filters,options);
  }}});
  const full={id:'full',role:'admin'};
  const read=async(actor,path,query={page_size:'1'})=>logs.handle({actor,path,method:'GET',query});
  for(const path of ['/radius-logs','/radius-logs/export']){
    for(const actor of [{...full,read_only:true},{...full,id:'limited'},{...full,id:'partner'}]){
      await assert.rejects(read(actor,path),{status:403});
    }
    await assert.rejects(read({...full,id:'missing'},path),{status:401});
    await assert.rejects(read(full,path,{unsupported:'field'}),{status:400});
  }
  assert.deepEqual(requests,[]);
  const {data:page}=await read(full,'/radius-logs');
  assert.equal(page.total,2);
  assert.equal(page.items.length,1);
  assert.equal(page.capabilities.export,true);
  assert.ok(page.filters.categories.includes('authentication'));
  const {data:exported}=await read(full,'/radius-logs/export');
  assert.equal(exported.items.length,2);
  assert.deepEqual(exported.items[0],page.items[0]);
  const inFlight=read(full,'/radius-logs/export');
  db.exec("UPDATE operators SET status='suspended' WHERE id='full'");
  await assert.rejects(inFlight,{status:401});
  await assert.rejects(read(full,'/radius-logs/export'),{status:401});
  assert.deepEqual(requests,[false,true,true]);
});
