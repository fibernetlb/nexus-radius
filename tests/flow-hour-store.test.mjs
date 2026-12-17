import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createHourStore} from '../src/flow-hour-store.mjs';

const HOUR=3600000, at=Date.parse('2032-01-01T00:59:59.999Z');
const key={hour:'2032-01-01T00',subscriber_id:'sub-1'};
const item={remote_ip:'192.0.2.1',protocol:6,remote_port:443,download_bytes:50,
  upload_bytes:25,flows:1,last_seen:'2032-01-01T00:20:00.000Z'};
const row={...key,...item};
function fixture(t,dbPath=':memory:',retention_hours=24){
  let time=at;
  const store=createHourStore({dbPath,now:()=>time,retention_hours});
  t.after(()=>store.close());
  return {store,advance:ms=>time+=ms};
}
function files(t){
  const parent=fs.realpathSync(tmpdir()), dir=fs.mkdtempSync(join(parent,'flow-hour-test-'));
  const dbPath=join(dir,'main.sqlite'), file=join(dir,'flow-hours.sqlite');
  t.after(()=>{
    const checked=fs.realpathSync(dir);
    assert.equal(dirname(checked),parent);
    assert.ok(basename(checked).startsWith('flow-hour-test-'));
    fs.rmSync(checked,{recursive:true,maxRetries:3});
  });
  // Keep the tests independent of free space on the host running the suite.
  let free=6*1024**3;
  t.mock.method(fs,'statfsSync',folder=>{
    assert.equal(folder,dir);
    return {bsize:4096,bavail:free/4096};
  });
  return {dbPath,file,setFree:value=>free=value};
}

test('upserts add deltas and keep the latest timestamp within the exact subscriber, hour and endpoint',t=>{
  const {store}=fixture(t);
  const previous={...row,hour:'2031-12-31T23',last_seen:'2031-12-31T23:30:00.000Z'};
  const other={...row,subscriber_id:'sub-2'};
  assert.equal(store.write([row,other,previous,{...row,protocol:17},{...row,remote_port:80}]),5);
  assert.equal(store.write([{...row,download_bytes:0,upload_bytes:30,flows:5,last_seen:'2032-01-01T00:01:00.000Z'}]),1);
  assert.deepEqual(store.query(key),{items:[
    {...item,upload_bytes:55,flows:6},{...item,remote_port:80},{...item,protocol:17}
  ],total:3});
  assert.deepEqual(store.query(other),{items:[item],total:1});
  assert.deepEqual(store.query(previous),{items:[{...item,last_seen:previous.last_seen}],total:1});
  assert.deepEqual(store.query({...key,subscriber_id:'missing'}),{items:[],total:0});
});

test('unknown protocol and port merge across batches while numeric zero remains distinct',t=>{
  const {store}=fixture(t);
  const unknown={...item,protocol:null,remote_port:null,remote_ip:'2001:db8::1'};
  store.write([{...key,...unknown},{...key,...unknown,protocol:0},{...key,...unknown,protocol:6,remote_port:0}]);
  store.write([{...key,...unknown,remote_ip:'2001:0DB8:0000::1'}]);
  assert.deepEqual(store.query(key),{items:[
    {...unknown,flows:2,download_bytes:100,upload_bytes:50},{...unknown,protocol:0},
    {...unknown,protocol:6,remote_port:0}
  ],total:3});
});

test('search is an IP prefix or exact port, with a single result for endpoints matching both',t=>{
  const {store}=fixture(t);
  store.write([row,{...row,remote_ip:'2001:db8::1',remote_port:4430},
    {...row,remote_ip:'198.51.100.10',remote_port:192},{...row,remote_port:192},
    {...row,subscriber_id:'other'}]);
  const search=value=>store.query({...key,search:value});
  assert.equal(search('192').total,3);
  assert.equal(search('192.0.').total,2);
  assert.deepEqual(search(' 2001:DB8: ').items.map(x=>x.remote_ip),['2001:db8::1']);
  assert.deepEqual(search('443'),{items:[item],total:1});
  for(const value of ['51.100','44','192.0.%','_', '*',"' OR 1=1 --",'99999'])
    assert.deepEqual(search(value),{items:[],total:0});
});

test('stable 100-row pages rank combined traffic first, then break ties by endpoint',t=>{
  const {store}=fixture(t);
  store.write(Array.from({length:205},(_,n)=>({...row,remote_port:205-n,upload_bytes:n===0?100:25})));
  const pages=[1,2,3,4].map(page=>store.query({...key,page,search:'192.0.'}));
  assert.deepEqual(pages.map(p=>p.total),[205,205,205,205]);
  assert.deepEqual(pages.map(p=>p.items.length),[100,100,5,0]);
  assert.deepEqual(pages.flatMap(p=>p.items.map(i=>i.remote_port)),[205,...Array.from({length:204},(_,n)=>n+1)]);
  assert.deepEqual(store.query({...key,page:2}),pages[1]);
  for(const page of [0,1.5,-1,Number.MAX_SAFE_INTEGER])assert.throws(()=>store.query({...key,page}),TypeError);
});

test('UTC hour rollover immediately hides expired rows and cleanup is bounded per call',t=>{
  const {store,advance}=fixture(t);
  const oldest={...row,hour:'2031-12-31T01',last_seen:'2031-12-31T01:30:00.000Z'};
  const expired={...row,hour:'2031-12-31T00',last_seen:'2031-12-31T00:30:00.000Z'};
  const future={...row,hour:'2032-01-01T01',last_seen:'2032-01-01T01:00:00.000Z'};
  assert.equal(store.write([row,expired,future]),1);
  for(let n=0;n<15003;n+=2000)
    store.write(Array.from({length:Math.min(2000,15003-n)},(_,i)=>({...oldest,remote_port:n+i+1})));
  assert.equal(store.query(oldest).total,15003);
  assert.equal(store.prune(),0);
  advance(1);
  assert.equal(store.query(oldest).total,0);
  assert.equal(store.query(future).total,0);
  assert.equal(store.write([oldest]),0);
  assert.equal(store.prune(),15000);
  assert.equal(store.prune(),3);
  assert.equal(store.prune(),0);
  assert.equal(store.query(key).total,1);
  advance(23*HOUR);
  assert.equal(store.prune(),1);
});

test('live retention ranges from just this UTC hour through the previous 167 hours',t=>{
  const {store}=fixture(t,':memory:',168);
  const old={...row,hour:'2031-12-25T01',last_seen:'2031-12-25T01:30:00.000Z'};
  const expired={...row,hour:'2031-12-25T00',last_seen:'2031-12-25T00:30:00.000Z'};
  assert.equal(store.write([old,expired,row]),2);
  assert.equal(store.query(old).total,1);
  assert.equal(store.prune(),0);
  assert.equal(store.setRetention(1),1);
  assert.equal(store.write([old]),0);
  assert.equal(store.query(key).total,1);
  store.setRetention(168);
  assert.equal(store.query(old).total,0);
  assert.equal(store.write([old]),1);
  for(const value of [0,169,1.5,'24'])assert.throws(()=>store.setRetention(value),RangeError);
  assert.equal(store.query(old).total,1);
});

test('restart and immediate expansion cannot expose rows awaiting bounded cleanup',t=>{
  const {dbPath}=files(t);
  const {store}=fixture(t,dbPath,168);
  const old={...row,hour:'2031-12-28T01',last_seen:'2031-12-28T01:30:00.000Z'};
  for(let n=0;n<15001;n+=2000)
    store.write(Array.from({length:Math.min(2000,15001-n)},(_,i)=>({...old,remote_port:n+i+1})));
  store.write([row]);
  assert.equal(store.setRetention(1),15000);
  store.close();
  const reopened=fixture(t,dbPath,168).store;
  assert.equal(reopened.query(old).total,0);
  assert.equal(reopened.prune(),1);
  assert.equal(reopened.query(key).total,1);
  reopened.close();
});

test('an existing version-one history database upgrades without losing valid rows',t=>{
  const {dbPath,file}=files(t);
  const {store}=fixture(t,dbPath,168);
  store.write([row]);
  store.close();
  const legacy=new DatabaseSync(file);
  legacy.exec('DROP TABLE flow_expiry; PRAGMA user_version=1');
  legacy.close();
  const reopened=fixture(t,dbPath,168).store;
  assert.deepEqual(reopened.query(key),{items:[item],total:1});
  reopened.close();
});

test('malformed data and overflow roll back the complete batch without corrupting totals',t=>{
  const {store}=fixture(t);
  store.write([row]);
  for(const changes of [{protocol:256},{remote_port:-1},{flows:0},{upload_bytes:-1},
    {download_bytes:0.5},{subscriber_id:''},{remote_ip:'bad'},{hour:'2031-02-30T01'},
    {last_seen:'2032-01-01T01:00:00.000Z'},{flows:Number.MAX_SAFE_INTEGER},
    {download_bytes:Number.MAX_SAFE_INTEGER},{upload_bytes:Number.MAX_SAFE_INTEGER+1}]){
    assert.throws(()=>store.write([{...row,remote_port:80},{...row,...changes}]));
    assert.deepEqual(store.query(key),{items:[item],total:1});
  }
  assert.throws(()=>store.write(Array(2001).fill(row)),RangeError);
  assert.equal(store.write([row]),1);
  assert.equal(store.query(key).items[0].flows,2);
});

test('private history persists independently of the primary database and pauses on low space',t=>{
  const {dbPath,file,setFree}=files(t);
  fs.writeFileSync(dbPath,'synthetic primary file',{mode:0o600});
  const {store}=fixture(t,dbPath);
  store.write([row]);
  if(process.platform!=='win32')for(const suffix of ['','-wal','-shm']){
    const info=fs.lstatSync(file+suffix);
    assert.equal(info.mode&0o777,0o600);
    assert.equal(info.uid,process.getuid());
  }
  setFree(5*1024**3-4096);
  assert.throws(()=>store.write([row]),/space/);
  assert.deepEqual(store.query(key),{items:[item],total:1});
  setFree(6*1024**3);
  store.write([row]);
  store.close();
  const reopened=fixture(t,dbPath).store;
  assert.equal(reopened.query(key).items[0].flows,2);
  reopened.close();
  assert.equal(fs.readFileSync(dbPath,'utf8'),'synthetic primary file');
});

test('path collisions, hard links and foreign schemas are refused before any data changes',t=>{
  const {dbPath,file}=files(t);
  assert.throws(()=>createHourStore({dbPath:file}),/path/);
  fs.writeFileSync(dbPath,'untouched',{mode:0o600});
  fs.linkSync(dbPath,file);
  assert.throws(()=>createHourStore({dbPath}),/Unsafe/);
  assert.equal(fs.readFileSync(dbPath,'utf8'),'untouched');
  fs.unlinkSync(file);
  fs.writeFileSync(file,'',{mode:0o600});
  const other=new DatabaseSync(file);
  other.exec('CREATE TABLE other(id TEXT); PRAGMA user_version=1');
  other.close();
  const before=fs.readFileSync(file);
  assert.throws(()=>createHourStore({dbPath}),/schema/);
  assert.deepEqual(fs.readFileSync(file),before);
});
