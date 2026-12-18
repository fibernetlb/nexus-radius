import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,readFileSync,lstatSync,writeFileSync,linkSync,symlinkSync,unlinkSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {createRadiusEvents,coaEventCode} from '../src/radius-events.mjs';
import {validRadiusUsername,decodeRadiusUsernameHex,normalizeRadiusMac} from '../src/radius-identity.mjs';

const key='b6'.repeat(32);
function temporary(t){const parent=realpathSync(tmpdir()),directory=mkdtempSync(join(parent,'radius-events-')),connections=[];t.after(()=>{for(const store of connections)store.close();const checked=realpathSync(directory);assert.equal(dirname(checked),parent);assert.ok(basename(checked).startsWith('radius-events-'));rmSync(checked,{recursive:true,force:true,maxRetries:3});});return{directory,path:join(directory,'radius-events.sqlite'),track:store=>{connections.push(store);return store;}};}
function fixture(t,options={}){let clock=Date.parse('2032-02-10T12:00:00.000Z');const store=createRadiusEvents({enabled:true,key,autoStart:false,now:()=>clock,...options});t.after(()=>store.close());return{store,advance:ms=>clock+=ms};}

test('event allowlists reject raw packets, messages, attributes, secrets and unbounded values without throwing',t=>{
 const{store}=fixture(t);
 for(const input of[{code:'arbitrary'},{code:'SERVICE_STARTED',message:'secret'},{code:'SERVICE_STARTED',details:{password:'secret'}},{code:'SERVICE_STARTED',details:{source:'caller-supplied'}},{code:'COA_ACK',details:{error_cause:-1}},{code:'SERVICE_STARTED',nas_ip:'example.test'},{code:'AUTH_POLICY_ALLOWED',username:'No authoritative user ID'},{code:'AUTH_POLICY_REJECTED',unknown_username:'x'.repeat(254)}])assert.equal(store.enqueue(input),false);
 assert.equal(store.enqueue({code:'SERVICE_STARTED',details:{source:'node_service'}}),true);assert.equal(store.flush(),true);
 const result=store.query();assert.equal(result.total,1);assert.equal(result.coverage.dropped_events,8);assert.equal(result.items[0].message,'RADIUS application listener started.');assert.equal(JSON.stringify(result).includes('secret'),false);
});

test('new attempted names and canonical MACs are visible while old unknown fingerprints remain unrecoverable',t=>{
 const f=temporary(t),store=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false})),unknown='Synthetic unknown / العميل_%!';
 assert.equal(store.enqueue({code:'AUTH_POLICY_REJECTED',unknown_username:unknown,nas_ip:'2001:0db8::1',details:{source:'policy_backend',reason:'subscriber_unknown',mac_address:'AA:BB:CC:DD:EE:FF'}}),true);store.flush();
 const d=new DatabaseSync(f.path);const row=d.prepare('SELECT * FROM radius_events').get();assert.equal(row.username,unknown);assert.match(row.username_fingerprint,/^[a-f0-9]{64}$/);assert.notEqual(row.username_fingerprint,createHash('sha256').update(unknown).digest('hex'));
 const result=store.query({user:unknown});assert.equal(result.total,1);assert.equal(result.items[0].username,unknown);assert.equal(result.items[0].mac_address,'AA:BB:CC:DD:EE:FF');assert.equal(result.items[0].details.mac_address,'AA:BB:CC:DD:EE:FF');
 assert.equal(store.query({q:'AA:BB:CC:DD:EE:FF'}).total,1);assert.equal(store.query({q:"%' OR 1=1 --"}).total,0);const json=JSON.stringify(result);for(const text of[row.username_fingerprint,'details_json',key])assert.equal(json.includes(text),false);assert.equal(result.items[0].nas_ip,'2001:db8::1');
 // This is the exact old representation: no attempted name was retained.
 d.prepare('UPDATE radius_events SET username=NULL').run();assert.equal(d.prepare('PRAGMA user_version').get().user_version,1);d.close();assert.equal(store.query().items[0].username,null);assert.equal(store.query({user:unknown}).total,0);
});

test('identity metadata is byte-bounded UTF-8 and only complete six-octet NAS MACs normalize',t=>{
 const{store}=fixture(t),name='é'.repeat(126)+'x';assert.equal(Buffer.byteLength(name),253);assert.equal(validRadiusUsername(name),true);assert.equal(decodeRadiusUsernameHex(Buffer.from(name).toString('hex')),name);
 for(const bad of['','x'.repeat(254),'é'.repeat(127),'bad\nname','bad\u0085name','bad\ud800name']){assert.equal(validRadiusUsername(bad),false);assert.equal(store.enqueue({code:'AUTH_POLICY_REJECTED',unknown_username:bad}),false);}
 for(const raw of['aa:bb:cc:dd:ee:ff','aa-bb-cc-dd-ee-ff','aabbccddeeff','aabb.ccdd.eeff'])assert.equal(normalizeRadiusMac(raw),'AA:BB:CC:DD:EE:FF');
 for(const raw of[undefined,null,123,'','aa:bb:cc:dd:ee','aa:bb-cc:dd:ee:ff','gg:bb:cc:dd:ee:ff','aa:bb:cc:dd:ee:ff:00','MAC aa:bb:cc:dd:ee:ff','x'.repeat(254)])assert.equal(normalizeRadiusMac(raw),null);
 assert.equal(decodeRadiusUsernameHex('ff'),null);assert.equal(decodeRadiusUsernameHex('a'),null);assert.equal(store.enqueue({code:'AUTH_POLICY_REJECTED',unknown_username:name,details:{mac_address:'aa:bb:cc:dd:ee:ff'}}),false);
 assert.equal(store.enqueue({code:'AUTH_POLICY_REJECTED',unknown_username:name}),true);store.flush();assert.equal(store.query({user:name}).items[0].username,name);assert.equal(store.query().items[0].mac_address,null);
});

test('confirmed password-failure records use fixed messages and searchable typed reason only',t=>{
 const{store}=fixture(t);assert.equal(store.enqueue({code:'AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH',unknown_username:'Synthetic attempted user',details:{source:'freeradius_post_auth',reason:'credential_mismatch'}}),true);store.flush();
 const row=store.query({q:'password verification failed'}).items[0];assert.equal(row.code,'AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH');assert.equal(row.message,'Authentication rejected: password verification failed.');assert.equal(row.details.reason,'credential_mismatch');assert.equal(row.outcome,'rejected');
 assert.equal(store.enqueue({code:'AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH',details:{'Module-Failure-Message':'Sensitive raw error'}}),false);
});

test('bounded queue drops are explicit and repeated writes enforce the global row cap',t=>{
 const{store}=fixture(t,{queueLimit:3,maxRows:2});for(let index=0;index<3;index++)assert.equal(store.enqueue({code:'SERVICE_STARTED'}),true);assert.equal(store.enqueue({code:'SERVICE_STARTED'}),false);assert.equal(store.coverage().queued_events,3);
 assert.equal(store.flush(),true);assert.equal(store.query().total,2);assert.equal(store.coverage().dropped_events,1);assert.equal(store.coverage().pruned_events,1);
 store.enqueue({code:'SERVICE_STOPPING'});store.flush();assert.equal(store.query().total,2);assert.equal(store.coverage().pruned_events,2);
});

test('late batch failures retain previous events and do not publish rolled-back prune/drop counters',t=>{
 let fail=false;const{store,advance}=fixture(t,{writeBatch:()=>{if(fail)throw new Error('Sensitive injected storage failure');}});
 store.enqueue({code:'SERVICE_STARTED'});store.flush();advance(8*86400000);store.enqueue({code:'SERVICE_STOPPING'});fail=true;
 assert.equal(store.flush(),false);const coverage=store.coverage();assert.equal(coverage.stored_events,1);assert.equal(coverage.pruned_events,0);assert.equal(coverage.dropped_events,1);assert.equal(coverage.error_code,'WRITE_FAILED');assert.equal(JSON.stringify(coverage).includes('Sensitive'),false);
});

test('interim retention is24h while retained lifecycle evidence survives up to7days and queries never revive expired interims',t=>{
 const{store,advance}=fixture(t);store.enqueue({code:'ACCT_INTERIM_ACCEPTED'});store.enqueue({code:'ACCT_START_ACCEPTED'});store.flush();advance(2*86400000);
 const all=store.query({from:'2032-02-01T00:00:00.000Z'});assert.equal(all.items.length,1);assert.equal(all.items[0].code,'ACCT_START_ACCEPTED');assert.equal(store.prune(),1);advance(6*86400000);assert.equal(store.prune(),1);assert.equal(store.coverage().stored_events,0);
});

test('steady event flushes avoid recounts and search both retention ranges by event time',t=>{
 const f=temporary(t),prepared=[],prepare=DatabaseSync.prototype.prepare;
 t.mock.method(DatabaseSync.prototype,'prepare',function(sql,...args){prepared.push(sql);return prepare.call(this,sql,...args);});
 const {store,advance}=fixture(t,{path:f.path,maxRows:7});
 f.track(store);
 const expiry=prepared.find(sql=>sql.startsWith('DELETE FROM radius_events WHERE seq IN(')&&sql.includes('event_at'));
 assert.ok(expiry);
 prepared.length=0;
 for(let i=0;i<12;i++){
  store.enqueue({code:'ACCT_INTERIM_ACCEPTED'});advance(250);
  assert.equal(store.flush(),true);
  assert.equal(store.coverage().stored_events,Math.min(i+1,7));
 }
 assert.ok(!prepared.some(sql=>/\bCOUNT\s*\(/i.test(sql)),'flush and coverage must not recount the sidecar');
 const reader=new DatabaseSync(f.path,{readOnly:true});
 try{
  const plan=reader.prepare('EXPLAIN QUERY PLAN '+expiry).all('2032-02-03','','2032-02-09',1000).map(row=>row.detail);
  assert.equal(plan.filter(line=>/SEARCH radius_events USING .*radius_events_time/.test(line)).length,2);
  assert.ok(!plan.some(line=>/SCAN radius_events/.test(line)));
  assert.deepEqual(reader.prepare('SELECT seq FROM radius_events ORDER BY seq').all().map(r=>r.seq),[6,7,8,9,10,11,12]);
 }finally{reader.close();}
});

test('retention handles backdated batches and drains both expiry windows in sequence order with strict boundaries',t=>{
 const f=temporary(t),day=86400000,{store,advance}=fixture(t,{path:f.path});
 f.track(store);
 const enqueue=(age,code)=>{advance(-age);assert.ok(store.enqueue({code}));advance(age);};
 // Advance the scan before older queued observations arrive.
 assert.equal(store.prune(),0);
 enqueue(2*day,'ACCT_INTERIM_ACCEPTED');
 enqueue(8*day,'ACCT_START_ACCEPTED');
 enqueue(day,'ACCT_INTERIM_ACCEPTED');
 enqueue(7*day,'ACCT_STOP_ACCEPTED');
 assert.ok(store.flush());
 const reader=new DatabaseSync(f.path,{readOnly:true});
 try{
  const remaining=()=>reader.prepare('SELECT seq FROM radius_events ORDER BY seq').all().map(r=>r.seq);
  assert.equal(store.prune(1),1);assert.deepEqual(remaining(),[2,3,4]);
  assert.equal(store.prune(1),1);assert.deepEqual(remaining(),[3,4]);
  assert.equal(store.prune(1),0);assert.equal(store.coverage().stored_events,2);
  advance(1);assert.equal(store.prune(1),1);assert.deepEqual(remaining(),[4]);
  assert.equal(store.prune(1),1);assert.deepEqual(remaining(),[]);
  assert.equal(store.coverage().pruned_events,4);assert.equal(store.coverage().stored_events,0);
 }finally{reader.close();}
});

test('a rolled back retention sweep leaves the interim cursor and row cap accurate on retry and reopen',t=>{
 const f=temporary(t);let fail=false;
 const {store,advance}=fixture(t,{path:f.path,maxRows:2,writeBatch:()=>{if(fail)throw Error('synthetic write failure');}});
 f.track(store);
 store.enqueue({code:'ACCT_INTERIM_ACCEPTED'});store.enqueue({code:'ACCT_START_ACCEPTED'});assert.ok(store.flush());
 advance(86400001);fail=true;store.enqueue({code:'SERVICE_STARTED'});assert.equal(store.flush(),false);
 assert.equal(store.coverage().stored_events,2);assert.equal(store.coverage().pruned_events,0);
 fail=false;assert.equal(store.prune(),1);
 for(const code of ['SERVICE_STARTED','SERVICE_STOPPING','ACCT_STOP_ACCEPTED'])store.enqueue({code});
 assert.ok(store.flush());assert.equal(store.coverage().stored_events,2);store.close();
 const reopened=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false,maxRows:2,now:()=>Date.parse('2032-02-11T12:00:01.000Z')}));
 const {coverage,items}=reopened.query();
 assert.deepEqual(items.map(r=>r.code),['ACCT_STOP_ACCEPTED','SERVICE_STOPPING']);
 assert.equal(coverage.stored_events,2);assert.equal(coverage.pruned_events,3);assert.equal(coverage.dropped_events,1);
});

test('private sidecar reopens with stable evidence/counters and clean shutdown flushes all bounded queued entries',t=>{
 const f=temporary(t);let store=createRadiusEvents({enabled:true,path:f.path,key,autoStart:false,queueLimit:2});store.enqueue({code:'SERVICE_STARTED'});store.enqueue({code:'SERVICE_STOPPING'});store.enqueue({code:'SERVICE_STARTED'});store.close();
 store=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false}));assert.equal(store.query().total,2);assert.equal(store.coverage().dropped_events,1);assert.equal(store.coverage().unclean_shutdowns,0);
 if(process.platform!=='win32')for(const suffix of['','-wal','-shm']){const info=lstatSync(f.path+suffix);assert.equal(info.nlink,1);assert.equal(info.mode&0o777,0o600);assert.equal(info.uid,process.getuid());}
});

test('preexisting hard links and unsafe file modes are refused without touching the other file',t=>{
 const f=temporary(t),target=join(f.directory,'unrelated.bin');writeFileSync(target,'Synthetic unrelated content',{mode:0o600});linkSync(target,f.path);
 const store=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false}));assert.equal(store.coverage().available,false);assert.equal(store.enqueue({code:'SERVICE_STARTED'}),false);assert.equal(readFileSync(target,'utf8'),'Synthetic unrelated content');unlinkSync(f.path);
 if(process.platform!=='win32'){writeFileSync(f.path,'',{mode:0o644});const unsafe=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false}));assert.equal(unsafe.coverage().available,false);chmodSync(f.path,0o600);}
});

test('dangling sidecar/WAL symlinks cannot redirect SQLite writes',t=>{
 const f=temporary(t),target=join(f.directory,'must-not-be-created.sqlite');try{symlinkSync(target,f.path+'-wal','file');}catch{t.skip('File symlinks unavailable on this host');return;}
 const store=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false}));assert.equal(store.coverage().available,false);assert.equal(store.enqueue({code:'SERVICE_STARTED'}),false);assert.throws(()=>lstatSync(target),{code:'ENOENT'});
});

test('sidecar page limit remains bounded when a high-volume batch exhausts storage',t=>{
 const f=temporary(t),store=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false,maxBytes:65536,queueLimit:100}));
 assert.equal(store.coverage().available,true);for(let round=0;round<10;round++){for(let index=0;index<100;index++)store.enqueue({code:'AUTH_POLICY_ALLOWED',user_id:'user-id',username:'u'.repeat(64),nas_id:'nas-id',nas_name:'n'.repeat(160),nas_ip:'192.0.2.1',details:{source:'policy_backend',http_status:200}});assert.doesNotThrow(()=>store.flush());}
 assert.ok(lstatSync(f.path).size<=65536);assert.ok(store.coverage().dropped_events>0);assert.equal(JSON.stringify(store.coverage()).includes(f.path),false);
 assert.ok(store.enqueue({code:'SERVICE_STARTED'}));assert.ok(store.flush());
 const reader=new DatabaseSync(f.path,{readOnly:true});
 try{
  const coverage=store.coverage();
  assert.equal(coverage.stored_events,reader.prepare('SELECT COUNT(*) n FROM radius_events').get().n);
  assert.equal(coverage.stored_events+coverage.pruned_events+coverage.dropped_events,1001);
 }finally{reader.close();}
});

test('CoA outcome classifier accepts only authenticated result vocabulary and fixed transport codes',()=>{
 assert.equal(coaEventCode(false,{ok:true,detail:'arbitrary sensitive text'}).code,'COA_ACK');assert.deepEqual(coaEventCode(true,{ok:false,detail:'Disconnect rejected (Error-Cause 503)'}),{code:'DISCONNECT_NAK',details:{error_cause:503}});
 assert.equal(coaEventCode(false,{ok:false,detail:'No authenticated CoA response within 2000 ms'}).code,'COA_TIMEOUT');assert.deepEqual(coaEventCode(false,{ok:false,detail:'CoA transport error (ENETUNREACH)'}).details,{transport_error:'ENETUNREACH'});
 const result=coaEventCode(false,{ok:false,detail:'User-Password=SensitiveSecret'});assert.equal(result.code,'COA_REQUEST_INVALID');assert.equal(JSON.stringify(result).includes('SensitiveSecret'),false);
 for(const result of[{ok:true,detail:'CoA acknowledged'},{ok:false,detail:'CoA rejected (Error-Cause 503)'},{ok:false,detail:'No authenticated CoA response within 2000 ms'}])assert.equal(coaEventCode(false,result,{constructionFailure:true}).code,'COA_REQUEST_INVALID');
});

test('nonstandard or oversized preexisting sidecars fail closed before tuning or writing their data',t=>{
 const f=temporary(t),other=new DatabaseSync(f.path);other.exec('PRAGMA page_size=8192; CREATE TABLE radius_events(id TEXT); CREATE TABLE radius_log_state(key TEXT,value TEXT); PRAGMA user_version=1');other.close();if(process.platform!=='win32')chmodSync(f.path,0o600);
 const before=readFileSync(f.path),store=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false}));assert.equal(store.coverage().available,false);assert.deepEqual(readFileSync(f.path),before);
});

test('a held WAL reader triggers honest pressure/backpressure and logging resumes after checkpoint becomes possible',t=>{
 const f=temporary(t),store=f.track(createRadiusEvents({enabled:true,path:f.path,key,autoStart:false,queueLimit:100}));store.enqueue({code:'SERVICE_STARTED'});store.flush();
 const reader=new DatabaseSync(f.path,{readOnly:true});
 try{
  reader.exec('BEGIN');reader.prepare('SELECT COUNT(*) n FROM radius_events').get();
  for(let round=0;round<200&&store.coverage().error_code!=='WAL_BUSY';round++){
   for(let index=0;index<100;index++)store.enqueue({code:'AUTH_POLICY_ALLOWED',user_id:'held-reader-user',username:'u'.repeat(64),nas_id:'held-reader-nas',nas_name:'n'.repeat(160),nas_ip:'192.0.2.1',details:{source:'policy_backend',http_status:200}});
   store.flush();
  }
  const pressure=store.coverage();assert.equal(pressure.error_code,'WAL_BUSY');assert.ok(pressure.wal_bytes>pressure.wal_pressure_threshold_bytes);assert.equal(pressure.max_wal_bytes,undefined);
  const before=pressure.stored_events;store.enqueue({code:'SERVICE_STOPPING'});assert.equal(store.flush(),false);assert.equal(store.coverage().stored_events,before);assert.ok(store.coverage().dropped_events>0);
  reader.exec('ROLLBACK');store.enqueue({code:'SERVICE_STOPPING'});assert.equal(store.flush(),true);assert.equal(store.coverage().error_code,null);assert.ok(store.coverage().wal_bytes<store.coverage().wal_pressure_threshold_bytes);assert.ok(lstatSync(f.path).size<=67108864);
 }finally{reader.close();}
});
