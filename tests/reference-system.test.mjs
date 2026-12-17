import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, mkdirSync, symlinkSync, unlinkSync, linkSync, chmodSync } from 'node:fs';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { REFERENCE_SYSTEM_SCHEMA, createReferenceSystem } from '../src/reference-system.mjs';
import { runSecureBackup,startSecureBackups } from '../src/secure-backups.mjs';

function fixture(t,{memory=false,backupDir,observeNetworkInterfaces,observeDnsServers}={}){
 const tempParent=realpathSync(tmpdir()),directory=mkdtempSync(join(tempParent,'nexus-reference-system-'));
 const dbPath=memory?':memory:':join(directory,'application.sqlite'),db=new DatabaseSync(dbPath);
 t.after(()=>{db.close();const target=realpathSync(directory);if(dirname(target)!==tempParent||!basename(target).startsWith('nexus-reference-system-')||target!==resolve(directory))throw new Error('Refusing unsafe test cleanup');rmSync(target,{recursive:true,force:true});});
 db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA user_version=13;
 CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT,status TEXT);
 INSERT INTO operators VALUES('admin','admin','active'),('reseller','reseller','active');
 CREATE TABLE resellers(id TEXT PRIMARY KEY); INSERT INTO resellers VALUES('r1');
 CREATE TABLE subscribers(id TEXT PRIMARY KEY,name TEXT,secret TEXT); INSERT INTO subscribers VALUES('s1','Local test subscriber','v1:encrypted-application-secret');
 CREATE TABLE plans(id TEXT PRIMARY KEY); INSERT INTO plans VALUES('p1');
 CREATE TABLE nas(id TEXT PRIMARY KEY); CREATE TABLE invoices(id TEXT PRIMARY KEY); CREATE TABLE sessions(id TEXT PRIMARY KEY);
 CREATE TABLE system_audit(action TEXT,detail TEXT);
 ${REFERENCE_SYSTEM_SCHEMA}`);
 const state={failAudit:false},clock={now:Date.parse('2026-12-14T12:00:00Z')},admin={id:'admin',role:'admin'},reseller={id:'reseller',role:'reseller'};
 const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
 const ctx={db,dbPath,backupDir,version:'1.2.3',get:(sql,...args)=>db.prepare(sql).get(...args),all:(sql,...args)=>db.prepare(sql).all(...args),run:(sql,...args)=>db.prepare(sql).run(...args),tx:fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}},check:(actor,adminOnly)=>{if(!actor)fail(401,'Sign in');if(adminOnly&&actor.role!=='admin')fail(403,'Admin required');},audit:(actor,action,detail)=>{if(state.failAudit)throw new Error('Audit unavailable');db.prepare('INSERT INTO system_audit VALUES(?,?)').run(action,detail);},iso:()=>new Date(clock.now).toISOString(),fail};
 Object.assign(ctx,{observeNetworkInterfaces,observeDnsServers});const system=createReferenceSystem(ctx);
 const request=(method,path,body={},actor=admin,query={})=>system.handle({method,path,body,actor,query});
 const call=async(...args)=>{const response=await request(...args);assert.ok(response,'Route must be handled');return response.data;};
 const create=requestId=>call('POST','/settings/backups/create',{request_id:requestId??randomUUID()});
 const pathFor=id=>join(directory,'backups',id,'snapshot.sqlite');
 return {db,ctx,system,request,call,create,pathFor,directory,dbPath,clock,state,admin,reseller};
}

test('actual WAL-backed snapshots are checked, hashed, downloaded and request-idempotent',async t=>{
 const {create,call,request,db,pathFor,directory}=fixture(t);
 writeFileSync(join(directory,'server-encryption-key.env'),'OUTSIDE-KEY-MUST-NOT-BE-BUNDLED');
 const requestId=randomUUID(),response=await request('POST','/settings/backups/create',{request_id:requestId});
 assert.equal(response.status,201);const row=response.data;
 assert.equal(row.state,'ready');assert.match(row.id,/^[a-f0-9-]{36}$/);assert.match(row.filename,/^nexus-radius-.*\.sqlite$/);assert.equal(row.schema_version,13);
 assert.equal(row.application_version,'1.2.3');
 assert.ok(row.size>0);assert.equal(existsSync(pathFor(row.id)),true);
 const retried=await request('POST','/settings/backups/create',{request_id:requestId});assert.equal(retried.status,200);assert.equal(retried.data.id,row.id);
 assert.equal(db.prepare('SELECT COUNT(*) total FROM reference_backups').get().total,1);
 const downloaded=await call('GET',`/settings/backups/${row.id}/download`),bytes=Buffer.from(downloaded.base64,'base64');
 assert.equal(bytes.length,row.size);assert.equal(downloaded.sha256,createHash('sha256').update(bytes).digest('hex'));assert.equal(downloaded.media_type,'application/vnd.sqlite3');assert.equal(downloaded.encryption_key_included,false);
 assert.equal(bytes.includes(Buffer.from('OUTSIDE-KEY-MUST-NOT-BE-BUNDLED')),false);
 const copy=new DatabaseSync(pathFor(row.id),{readOnly:true});try{assert.equal(copy.prepare('SELECT COUNT(*) n FROM subscribers').get().n,1);assert.equal(copy.prepare('PRAGMA quick_check').get().quick_check,'ok');}finally{copy.close();}
 const list=await call('GET','/settings/backups');assert.equal(list.items.length,1);assert.equal(list.capabilities.restore,false);assert.match(list.notice,/original server encryption key/);
 if(process.platform!=='win32'){assert.equal(statSync(join(directory,'backups')).mode&0o777,0o700);assert.equal(statSync(pathFor(row.id)).mode&0o777,0o600);}
 assert.equal(typeof create,'function');
});

test('manual and scheduled snapshots both compact private SQLite copies and keep the live database intact',async t=>{
 const {db,call,clock,create,pathFor,system}=fixture(t);
 db.exec("CREATE TABLE login_sessions(token_hash TEXT);INSERT INTO login_sessions VALUES('synthetic session');INSERT INTO sessions VALUES('sample');");
 const manual=await create();
 await call('PATCH','/settings/backups/schedule',{revision:0,enabled:true,interval_hours:1,retention_days:0});
 const timed=await system.tick(clock.now);
 assert.equal(timed.success,true);
 for(const row of [manual,timed.backup]){
  const copy=new DatabaseSync(pathFor(row.id),{readOnly:true});
  try{
   assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM login_sessions').get().n,0);
   assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,0);
   assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM reference_backups').get().n,0);
   assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM subscribers').get().n,1);
   assert.equal(copy.prepare('PRAGMA foreign_key_check').get(),undefined);
  }finally{copy.close();}
 }
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_sessions').get().n,1);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,1);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reference_backups').get().n,2);
});

test('a confirmed SQL export recompacts a verified older snapshot and preserves the stored file and live state',async t=>{
 const {request,db,create,pathFor,admin,ctx,directory}=fixture(t);
 db.exec("CREATE TABLE login_sessions(token_hash TEXT); INSERT INTO login_sessions VALUES('synthetic login')");
 const row=await create(),path=pathFor(row.id),url='/settings/backups/'+row.id+'/sql-export';
 // Emulate a previously issued full SQLite snapshot exclusively with local fixtures.
 const historical=new DatabaseSync(path);
 try{
  historical.exec("INSERT INTO sessions VALUES('sample acct'); INSERT INTO login_sessions VALUES('old login');");
 }finally{historical.close();}
 const original=readFileSync(path);
 db.prepare('UPDATE reference_backups SET size=?,sha256=? WHERE id=?').run(original.length,createHash('sha256').update(original).digest('hex'),row.id);
 db.exec("INSERT INTO subscribers VALUES('extra','New subscriber','fixture')");
 const task=request('POST',url,{confirm:true}),other=createReferenceSystem(ctx);
 await assert.rejects(other.handle({actor:admin,method:'POST',path:url,body:{confirm:true}}),{status:409});
 const result=await task,download=result.download;
 assert.equal(download.media_type,'application/gzip');
 assert.equal(download.filename,'Nexus-RADIUS-V1.2.3-2026-12-14-12-00-00.sql.gz');
 assert.equal(Object.hasOwn(result,'data'),false);
 assert.equal(JSON.stringify(result).includes(directory),false);
 assert.equal(JSON.stringify(result).includes('stream'),false);
 await assert.rejects(request('GET','/settings/backups/'+row.id+'/file'),{status:409});
 const chunks=[];
 for await(const chunk of download.stream)chunks.push(chunk);
 const bytes=Buffer.concat(chunks);
 assert.equal(bytes.length,download.size);
 assert.equal(createHash('sha256').update(bytes).digest('hex'),download.sha256);
 const copy=new DatabaseSync(':memory:');
 try{
  copy.exec(gunzipSync(bytes).toString('utf8'));
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,0);
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM login_sessions').get().n,0);
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM subscribers').get().n,1);
  assert.equal(copy.prepare('SELECT name FROM subscribers').get().name,'Local test subscriber');
  assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{copy.close();}
 assert.deepEqual(readFileSync(path),original);
 assert.deepEqual(readdirSync(dirname(path)),['snapshot.sqlite']);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_sessions').get().n,1);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subscribers').get().n,2);
 assert.deepEqual(db.prepare("SELECT action FROM system_audit WHERE action LIKE 'Database SQL export%' ORDER BY rowid").all().map(r=>r.action),
   ['Database SQL export requested','Database SQL export completed']);
 assert.equal((await request('GET','/settings/backups/'+row.id+'/download')).data.size,original.length);
});

test('SQL exports require admin approval for a ready, unchanged snapshot and release their slot on refusal',async t=>{
 const {request,db,create,pathFor,reseller,admin,state}=fixture(t);
 const row=await create(),url='/settings/backups/'+row.id+'/sql-export',confirm={confirm:true};
 await assert.rejects(request('POST',url,confirm,reseller),{status:403});
 await assert.rejects(request('GET',url),{status:405});
 for(const body of [{},{confirm:false},{confirm:'true'},{confirm:true,filename:'backup'}])await assert.rejects(request('POST',url,body),{status:400});
 await assert.rejects(request('POST',url,confirm,admin,{include:'all'}),{status:400});
 db.prepare("UPDATE reference_backups SET state='failed' WHERE id=?").run(row.id);
 await assert.rejects(request('POST',url,confirm),{status:409});
 db.prepare("UPDATE reference_backups SET state='ready',size=? WHERE id=?").run(1073741825,row.id);
 await assert.rejects(request('POST',url,confirm),{status:413});
 db.prepare('UPDATE reference_backups SET size=? WHERE id=?').run(row.size,row.id);
 const path=pathFor(row.id),original=readFileSync(path),damaged=Buffer.from(original);
 damaged[damaged.length-1]^=1;
 writeFileSync(path,damaged);
 await assert.rejects(request('POST',url,confirm),{status:409});
 writeFileSync(path,original);
 state.failAudit=true;
 await assert.rejects(request('POST',url,confirm),{status:503});
 state.failAudit=false;
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM system_audit WHERE action='Database SQL export completed'").get().n,0);
 const next=await request('POST',url,confirm);
 const closed=once(next.download.stream,'close');
 next.download.stream.destroy();await closed;
 assert.equal((await request('GET','/settings/backups/'+row.id+'/download')).data.size,original.length);
});

test('delete confirms one manual, scheduled or archived SQLite snapshot and records only successful deletes',async t=>{
 const {call,db,dbPath,admin,create,ctx,pathFor,system,clock,reseller,state}=fixture(t);
 const first=await create(),second=await create();
 await call('PATCH','/settings/backups/schedule',{revision:0,enabled:true,interval_hours:1,retention_days:0});
 const scheduled=(await system.tick(clock.now)).backup;
 const url=row=>'/settings/backups/'+row.id+'/delete';
 const payload=row=>({revision:row.revision,confirm:true});
 const erase=row=>call('POST',url(row),payload(row));
 await assert.rejects(call('GET',url(first)),{status:405});
 await assert.rejects(call('POST',url(first),payload(first),reseller),{status:403});
 for(const body of [{},{confirm:false,revision:first.revision},{...payload(first),path:dbPath},{confirm:'true',revision:first.revision}]){
  await assert.rejects(call('POST',url(first),body),{status:400});
 }
 await assert.rejects(call('POST','/settings/backups/not-a-file/delete',payload(first)),{status:400});
 const archived=await call('POST','/settings/backups/'+first.id+'/archive',{revision:first.revision});
 await assert.rejects(erase(first),{status:409});
 state.failAudit=true;
 await assert.rejects(erase(archived),{status:503});
 state.failAudit=false;
 assert.equal(existsSync(pathFor(first.id)),true);
 const rollback=createReferenceSystem({...ctx,tx:work=>ctx.tx(()=>{work();throw new Error('Synthetic commit failure');})});
 await assert.rejects(rollback.handle({actor:admin,method:'POST',path:url(archived),body:payload(archived)}),{status:503});
 assert.equal(existsSync(pathFor(first.id)),true);
 assert.deepEqual(readdirSync(dirname(pathFor(first.id))),['snapshot.sqlite']);
 assert.equal((await call('GET','/settings/backups')).items.length,3);
 const task=erase(archived);
 await assert.rejects(createReferenceSystem(ctx).handle({actor:admin,method:'POST',path:url(second),body:payload(second)}),{status:409});
 assert.deepEqual(await task,{deleted:true,encrypted:false,id:first.id});
 assert.equal(existsSync(pathFor(first.id)),false);
 assert.equal(existsSync(pathFor(second.id)),true);
 assert.equal(existsSync(pathFor(scheduled.id)),true);
 await assert.rejects(erase(archived),{status:404});
 await erase(scheduled);
 assert.equal(existsSync(pathFor(scheduled.id)),false);
 assert.deepEqual((await call('GET','/settings/backups')).items.map(row=>row.id),[second.id]);
 const neighbor=join(dirname(pathFor(second.id)),'unrelated');
 writeFileSync(neighbor,'untouched');
 await erase(second);
 assert.equal(existsSync(pathFor(second.id)),false);
 assert.equal(readFileSync(neighbor,'utf8'),'untouched');
 assert.equal((await call('GET','/settings/backups')).items.length,0);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM system_audit WHERE action='Database backup deleted'").get().n,3);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,1);
 assert.equal(existsSync(dbPath),true);
});
test('delete refuses an active download and changed, redirected or hard-linked SQLite backups',async t=>{
 const {call,request,dbPath,db,create,pathFor}=fixture(t),row=await create();
 const file=pathFor(row.id),backup=readFileSync(file),erase=()=>call('POST','/settings/backups/'+row.id+'/delete',{revision:row.revision,confirm:true});
 const {download}=await request('GET','/settings/backups/'+row.id+'/file');
 await assert.rejects(erase(),{status:409});
 const closed=once(download.stream,'close');download.stream.destroy();await closed;
 const changed=Buffer.from(backup);changed[changed.length-1]^=1;writeFileSync(file,changed);
 await assert.rejects(erase(),{status:409});
 writeFileSync(file,backup);db.prepare('UPDATE reference_backups SET created_at=? WHERE id=?').run('2024-01-01T00:00:00.000Z',row.id);
 await assert.rejects(erase(),{status:409});
 db.prepare('UPDATE reference_backups SET created_at=? WHERE id=?').run(row.created_at,row.id);
 unlinkSync(file);linkSync(dbPath,file);
 await assert.rejects(erase(),{status:503});
 assert.ok(existsSync(file)&&existsSync(dbPath));
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_backups').get().n,1);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,1);
});
test('encrypted deletion verifies GCM in a worker, preserves neighboring backups and updates retention',async t=>{
 const {call,dbPath,db,create,pathFor,directory,state}=fixture(t);
 const native=await create(),key=randomUUID().replaceAll('-','').repeat(2),now=Date.now();
 runSecureBackup({key,dbPath,now:now-86400000});
 runSecureBackup({key,dbPath,now});
 const scheduler=startSecureBackups({dbPath,key,delay:1});
 t.after(()=>scheduler.stop());
 const limit=Date.now()+15000;
 while(!scheduler.status().last_verified_at&&!scheduler.status().last_error&&Date.now()<limit)await new Promise(done=>setTimeout(done,20));
 assert.equal(scheduler.status().retained,2);
 const list=async()=>(await call('GET','/settings/backups')).encrypted_items;
 const [recent,old]=await list();
 assert.match(recent.id,/^nxb-[a-f0-9]{64}$/);
 assert.equal(recent.created_at,new Date(now).toISOString());
 assert.equal(recent.encrypted,true);
 assert.deepEqual(Object.keys(recent).sort(),['created_at','encrypted','filename','id','revision','size','state']);
 const path=row=>join(directory,'secure-backups',row.filename);
 const erase=row=>call('POST','/settings/backups/'+row.id+'/delete',{revision:row.revision,confirm:true});
 await assert.rejects(erase({...recent,revision:recent.revision+1}),{status:409});
 state.failAudit=true;
 await assert.rejects(erase(recent),{status:503});
 state.failAudit=false;
 assert.ok(existsSync(path(recent)));
 assert.deepEqual(await erase(old),{id:old.id,deleted:true,encrypted:true});
 assert.equal(scheduler.status().retained,1);
 assert.ok(existsSync(path(recent))&&!existsSync(path(old))&&existsSync(pathFor(native.id)));
 assert.equal((await list()).length,1);
 await assert.rejects(erase(old),{status:404});
 const bytes=readFileSync(path(recent)),damaged=Buffer.from(bytes);damaged[100]^=1;
 writeFileSync(path(recent),damaged);
 const [item]=await list();
 await assert.rejects(erase(item),{status:503});
 assert.equal(existsSync(path(recent)),true);
 writeFileSync(path(recent),bytes);
 const [valid]=await list();await erase(valid);
 assert.equal(scheduler.status().retained,0);
 assert.equal(scheduler.status().last_verified_at,null);
 assert.deepEqual(await list(),[]);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM system_audit WHERE action='Database backup deleted'").get().n,2);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,1);
});

test('concurrent retries share one actual snapshot rather than duplicating files',async t=>{
 const {request,db,directory}=fixture(t),id=randomUUID();
 const [first,second]=await Promise.all([request('POST','/settings/backups/create',{request_id:id}),request('POST','/settings/backups/create',{request_id:id})]);
 assert.equal(first.data.id,second.data.id);assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_backups').get().n,1);
 assert.equal(readdirSync(join(directory,'backups')).filter(name=>!name.startsWith('.')).length,1);
});

test('distinct parallel snapshot requests are rejected across factories without extra records or files',async t=>{
 const {request,db,directory,ctx,admin}=fixture(t),first=request('POST','/settings/backups/create',{request_id:randomUUID()}),other=createReferenceSystem(ctx);
 const rejected=await Promise.allSettled(Array.from({length:8},()=>other.handle({actor:admin,method:'POST',path:'/settings/backups/create',body:{request_id:randomUUID()}})));
 assert.ok(rejected.every(result=>result.status==='rejected'&&result.reason.status===409));
 await first;assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_backups').get().n,1);assert.equal(readdirSync(join(directory,'backups')).length,1);
});

test('archive is revision checked and retains a verified downloadable physical snapshot',async t=>{
 const {create,call,pathFor}=fixture(t),row=await create();
 await assert.rejects(call('POST',`/settings/backups/${row.id}/archive`,{revision:1}),{status:409});
 const archived=await call('POST',`/settings/backups/${row.id}/archive`,{revision:row.revision});assert.ok(archived.archived_at);assert.equal(archived.revision,row.revision+1);assert.equal(existsSync(pathFor(row.id)),true);
 assert.equal((await call('GET',`/settings/backups/${row.id}/download`)).sha256,row.sha256);
 const restored=await call('POST',`/settings/backups/${row.id}/unarchive`,{revision:archived.revision});assert.equal(restored.archived_at,null);assert.equal(existsSync(pathFor(row.id)),true);
 await assert.rejects(call('DELETE',`/settings/backups/${row.id}`,{revision:archived.revision}),{status:501});
});

test('download refuses altered snapshots and size-limit violations',async t=>{
 const {create,call,pathFor,db}=fixture(t),row=await create(),path=pathFor(row.id),bytes=readFileSync(path);
 bytes[bytes.length-1]^=1;writeFileSync(path,bytes);
 await assert.rejects(call('GET',`/settings/backups/${row.id}/download`),{status:409});
 db.prepare('UPDATE reference_backups SET size=? WHERE id=?').run(101*1024*1024,row.id);
 await assert.rejects(call('GET',`/settings/backups/${row.id}/download`),{status:413});
});

test('binary file descriptor streams actual SQLite bytes with a verified hash and no serializable filesystem path',async t=>{
 const {db,create,request,call,directory}=fixture(t);
 db.exec('CREATE TABLE streaming_fixture(id INTEGER PRIMARY KEY,bytes BLOB); INSERT INTO streaming_fixture VALUES(1,zeroblob(2097152));');
 const row=await create(),result=await request('GET',`/settings/backups/${row.id}/file`),download=result.download;
 assert.equal(Object.hasOwn(result,'data'),false);assert.equal(download.media_type,'application/vnd.sqlite3');assert.equal(download.size,row.size);assert.equal(download.sha256,row.sha256);assert.equal(typeof download.stream.pipe,'function');
 const serialized=JSON.stringify(result);assert.equal(serialized.includes(directory),false);assert.equal(serialized.includes('snapshot.sqlite'),false);assert.equal(serialized.includes('_readableState'),false);assert.equal(serialized.includes('base64'),false);
 const hash=createHash('sha256');let count=0,header;
 for await(const chunk of download.stream){header??=chunk.subarray(0,16);hash.update(chunk);count+=chunk.length;}
 if(!download.stream.closed)await once(download.stream,'close');
 assert.equal(header.toString(),'SQLite format 3\0');assert.equal(count,row.size);assert.equal(hash.digest('hex'),row.sha256);
 const capabilities=(await call('GET','/settings/backups')).capabilities;assert.equal(capabilities.max_snapshot_bytes,1024*1024*1024);assert.equal(capabilities.max_download_bytes,100*1024*1024);assert.equal(capabilities.streaming_download,true);
 assert.equal((await call('GET',`/settings/backups/${row.id}/download`)).sha256,row.sha256,'Legacy bounded JSON download remains available after stream completion');
});

test('active streaming holds the shared download slot until disconnect, including across factories',async t=>{
 const {db,ctx,create,request,call,admin}=fixture(t);
 db.exec('CREATE TABLE disconnect_fixture(id INTEGER PRIMARY KEY,bytes BLOB); INSERT INTO disconnect_fixture VALUES(1,zeroblob(262144));');
 const row=await create(),other=createReferenceSystem(ctx),first=await request('GET',`/settings/backups/${row.id}/file`);
 db.prepare('INSERT INTO subscribers VALUES(?,?,?)').run('during-stream','Synthetic live writer','v1:encrypted-fixture');assert.equal(db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,2,'An open snapshot file stream must not hold a live SQLite transaction');
 await assert.rejects(other.handle({actor:admin,method:'GET',path:`/settings/backups/${row.id}/file`}),{status:409});
 await assert.rejects(call('GET',`/settings/backups/${row.id}/download`),{status:409});
 const closed=once(first.download.stream,'close');let received=0;
 first.download.stream.once('data',chunk=>{received+=chunk.length;first.download.stream.destroy();});
 await closed;assert.ok(received>0&&received<row.size,'Disconnect destroys a partially consumed stream');
 const next=await other.handle({actor:admin,method:'GET',path:`/settings/backups/${row.id}/file`});
 const errorClosed=new Promise(resolve=>next.download.stream.once('close',resolve));next.download.stream.destroy(new Error('Synthetic transport failure'));await errorClosed;
 assert.equal((await call('GET',`/settings/backups/${row.id}/download`)).sha256,row.sha256,'Stream error/close releases the slot');
});

test('stream preparation rejects checksum and permission changes and releases its slot on failure',async t=>{
 const {create,request,pathFor}=fixture(t),row=await create(),path=pathFor(row.id),original=readFileSync(path),corrupt=Buffer.from(original);corrupt[corrupt.length-1]^=1;writeFileSync(path,corrupt);
 await assert.rejects(request('GET',`/settings/backups/${row.id}/file`),{status:409});writeFileSync(path,original);
 if(process.platform!=='win32'){chmodSync(path,0o644);try{await assert.rejects(request('GET',`/settings/backups/${row.id}/file`),{status:503});}finally{chmodSync(path,0o600);}}
 const result=await request('GET',`/settings/backups/${row.id}/file`),closed=once(result.download.stream,'close');result.download.stream.destroy();await closed;
});

test('snapshot size limit can be tested without allocating a GiB and leaves no partial backup',async t=>{
 const {ctx,db,admin,directory,create}=fixture(t),estimate=db.prepare('PRAGMA page_count').get().page_count*db.prepare('PRAGMA page_size').get().page_size;
 const limited=createReferenceSystem({...ctx,maxSnapshotBytes:estimate-1});
 await assert.rejects(limited.handle({actor:admin,method:'POST',path:'/settings/backups/create',body:{request_id:randomUUID()}}),{status:413});
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_backups').get().n,0);assert.deepEqual(readdirSync(join(directory,'backups')),[]);
 assert.equal((await create()).state,'ready','Rejected preparation releases the snapshot slot');
 assert.throws(()=>createReferenceSystem({...ctx,maxSnapshotBytes:1024*1024*1024+1}),TypeError);
});

test('upload validation is read-only, bounded and removes generated staging files',async t=>{
 const {create,call,db,directory}=fixture(t),row=await create(),download=await call('GET',`/settings/backups/${row.id}/download`);
 db.prepare('INSERT INTO subscribers VALUES(?,?,?)').run('s2','Unchanged live subscriber','v1:another-encrypted-secret');
 const preview=await call('POST','/settings/backups/validate-upload',{base64:download.base64});
 assert.equal(preview.valid_sqlite,true);assert.equal(preview.quick_check,'ok');assert.equal(preview.schema_version,13);assert.equal(preview.compatible,true);assert.equal(preview.counts.subscribers,1);assert.equal(preview.restored,false);assert.equal(preview.apply_available,false);assert.equal(preview.staged,false);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,2,'Preview must not restore or replace live records');
 assert.equal(JSON.stringify(preview).includes('encrypted-application-secret'),false);
 assert.deepEqual(readdirSync(join(directory,'backups','.staging')),[]);
 await assert.rejects(call('POST','/settings/backups/validate-upload',{base64:download.base64,path:'../live.sqlite'}),{status:400});
 await assert.rejects(call('POST','/settings/backups/validate-upload',{base64:download.base64+'\n'}),{status:400});
 await assert.rejects(call('POST','/settings/backups/validate-upload',{base64:'A'.repeat(4*Math.ceil(8*1024*1024/3)+4)}),{status:413});
});

test('upload and download preparation each have one bounded active job and clear their locks',async t=>{
 const {create,call,ctx,admin,directory}=fixture(t),row=await create(),other=createReferenceSystem(ctx);
 const firstDownload=call('GET',`/settings/backups/${row.id}/download`);
 await assert.rejects(other.handle({actor:admin,method:'GET',path:`/settings/backups/${row.id}/download`}),{status:409});
 const data=await firstDownload;
 const firstValidation=call('POST','/settings/backups/validate-upload',{base64:data.base64});
 await assert.rejects(other.handle({actor:admin,method:'POST',path:'/settings/backups/validate-upload',body:{base64:data.base64}}),{status:409});
 await firstValidation;assert.deepEqual(readdirSync(join(directory,'backups','.staging')),[]);
 await assert.rejects(call('POST','/settings/backups/validate-upload',{base64:'not-canonical'}),{status:400});
 assert.equal((await call('POST','/settings/backups/validate-upload',{base64:data.base64})).valid_sqlite,true);
 assert.equal((await call('GET',`/settings/backups/${row.id}/download`)).sha256,row.sha256);
});

test('corrupt SQLite and incompatible schema versions produce safe preview diagnostics',async t=>{
 const {call,directory}=fixture(t);
 await assert.rejects(call('POST','/settings/backups/validate-upload',{base64:Buffer.from('not SQLite').toString('base64')}),{status:400});
 const corrupt=Buffer.alloc(512);Buffer.from('SQLite format 3\0').copy(corrupt);corrupt.writeUInt16BE(512,16);corrupt.writeUInt32BE(1,28);
 await assert.rejects(call('POST','/settings/backups/validate-upload',{base64:corrupt.toString('base64')}),{status:400});
 const futurePath=join(directory,'future.sqlite'),future=new DatabaseSync(futurePath);
 future.exec('PRAGMA user_version=99; CREATE TABLE operators(id TEXT); CREATE TABLE resellers(id TEXT); CREATE TABLE subscribers(id TEXT); CREATE TABLE plans(id TEXT);');future.close();
 const preview=await call('POST','/settings/backups/validate-upload',{base64:readFileSync(futurePath).toString('base64')});assert.equal(preview.valid_sqlite,true);assert.equal(preview.compatible,false);assert.equal(preview.schema_version,99);assert.equal(preview.restored,false);
 assert.deepEqual(readdirSync(join(directory,'backups','.staging')),[]);
});

test('private backup directory rejects symlink or junction redirection',async t=>{
 const {create,directory}=fixture(t),outside=join(directory,'redirect-target'),link=join(directory,'backups');mkdirSync(outside);
 try{symlinkSync(outside,link,process.platform==='win32'?'junction':'dir');}catch(error){if(['EPERM','EACCES','ENOTSUP'].includes(error.code)){t.skip('Symlink creation unavailable on this host');return;}throw error;}
 try{await assert.rejects(create(),{status:503});assert.deepEqual(readdirSync(outside),[]);}finally{unlinkSync(link);}
});

test('download refuses a replaced symlink instead of reading its target',async t=>{
 const {create,call,pathFor,directory}=fixture(t),row=await create(),path=pathFor(row.id),target=join(directory,'private-unrelated-file');writeFileSync(target,'DO-NOT-READ');unlinkSync(path);
 try{symlinkSync(target,path,'file');}catch(error){if(['EPERM','EACCES','ENOTSUP'].includes(error.code)){t.skip('File symlinks unavailable on this host');return;}throw error;}
 await assert.rejects(call('GET',`/settings/backups/${row.id}/download`),{status:503});assert.equal(readFileSync(target,'utf8'),'DO-NOT-READ');
});

test('download refuses a replaced hard link and preserves the unrelated target',async t=>{
 const {create,call,pathFor,directory}=fixture(t),row=await create(),path=pathFor(row.id),target=join(directory,'unrelated-hardlink-target');writeFileSync(target,'PRESERVE-THIS');unlinkSync(path);linkSync(target,path);
 await assert.rejects(call('GET',`/settings/backups/${row.id}/download`),{status:503});await assert.rejects(call('GET',`/settings/backups/${row.id}/file`),{status:503});assert.equal(readFileSync(target,'utf8'),'PRESERVE-THIS');
});

test('configured backup directories cannot escape the database backup root',async t=>{
 const {ctx,admin,db,directory}=fixture(t),outside=join(directory,'outside-config'),system=createReferenceSystem({...ctx,backupDir:outside});
 await assert.rejects(system.handle({actor:admin,method:'POST',path:'/settings/backups/create',body:{request_id:randomUUID()}}),{status:503});
 assert.equal(existsSync(outside),false);assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_backups').get().n,0);
});

test('schedule tick is explicit, persisted, interval checked and retention only soft-archives',async t=>{
 const {create,call,system,clock,pathFor,ctx}=fixture(t),old=await create();
 assert.deepEqual(await system.tick(clock.now),{ran:false,reason:'disabled'});
 clock.now+=3*86400000;
 const enabled=await call('PATCH','/settings/backups/schedule',{revision:0,enabled:true,interval_hours:1,retention_days:0});assert.equal(enabled.timer_installed,false);
 const [first,duplicate]=await Promise.all([system.tick(clock.now),system.tick(clock.now)]);assert.equal(first.ran,true);assert.equal(first.success,true);assert.equal(first.archived,0);assert.equal(duplicate.ran,false);
 assert.equal((await call('GET','/settings/backups')).items.find(row=>row.id===old.id).archived_at,null);
 await assert.rejects(call('PATCH','/settings/backups/schedule',{revision:0,retention_days:1}),{status:409});
 await call('PATCH','/settings/backups/schedule',{revision:1,retention_days:1});clock.now+=3600000;
 const recreated=createReferenceSystem(ctx),next=await recreated.tick(clock.now);assert.equal(next.success,true);assert.equal(next.archived,1);
 assert.ok((await call('GET','/settings/backups')).items.find(row=>row.id===old.id).archived_at);assert.equal(existsSync(pathFor(old.id)),true);
 assert.equal((await call('GET',`/settings/backups/${old.id}/download`)).sha256,old.sha256);
});

test('failed auditing never publishes a ready snapshot and its generated partial file is cleaned',async t=>{
 const {create,call,state,directory}=fixture(t),requestId=randomUUID();state.failAudit=true;
 await assert.rejects(create(requestId),{status:503});
 const list=await call('GET','/settings/backups');assert.equal(list.items.length,1);assert.equal(list.items[0].state,'failed');assert.equal(list.items[0].download_available,false);
 assert.deepEqual(readdirSync(join(directory,'backups')),[]);
 await assert.rejects(create(requestId),{status:409});
 state.failAudit=false;assert.equal((await create()).state,'ready','Failed snapshot creation must release the aggregate job lock');
});

test('admin gating, canonical UUIDs and in-memory capabilities prevent unintended operations',async t=>{
 const {call,create,reseller,request}=fixture(t,{memory:true});
 assert.equal((await call('GET','/settings/backups')).capabilities.create,false);
 await assert.rejects(create(),{status:501});
 await assert.rejects(call('GET','/settings/backups',{},reseller),{status:403});
 await assert.rejects(call('POST','/settings/backups/create',{request_id:'../database'}),{status:400});
 await assert.rejects(call('POST','/settings/backups/create',{request_id:randomUUID(),filename:'/tmp/arbitrary.sqlite'}),{status:400});
 await assert.rejects(call('PATCH','/settings/backups/schedule',{revision:0,enabled:true}),{status:501});
 await assert.rejects(call('POST','/settings/backups/import',{base64:'AAAA'}),{status:501});
 assert.equal(await request('GET','/settings/not-a-system-module'),undefined);
});

test('network and process status report observed facts and expose no control actions',async t=>{
 const {call,reseller}=fixture(t),network=await call('GET','/settings/network'),services=await call('GET','/settings/services');
 assert.equal(network.read_only,true);assert.equal(network.configuration_available,false);assert.ok(Array.isArray(network.interfaces));assert.ok(Array.isArray(network.dns_servers));
 assert.equal(typeof network.interfaces_available,'boolean');assert.equal(typeof network.dns_available,'boolean');assert.equal(network.interfaces_error,network.interfaces_available?null:'NETWORK_INTERFACES_UNAVAILABLE');assert.equal(network.dns_error,network.dns_available?null:'DNS_OBSERVATION_UNAVAILABLE');
 for(const item of network.interfaces)for(const address of item.addresses){assert.ok(['IPv4','IPv6'].includes(address.family));assert.equal(Object.hasOwn(address,'mac'),false);assert.equal(address.address.includes('%'),false);}
 assert.equal(services.application.version,'1.2.3');assert.equal(services.application.node_version,process.version);assert.ok(Math.abs(services.application.uptime_seconds-process.uptime())<2);assert.equal(services.radius.status,'not_observed');assert.equal(services.system_power_control,false);
 await assert.rejects(call('GET','/settings/network',{},reseller),{status:403});
 await assert.rejects(call('POST','/settings/network',{address:'192.0.2.1'}),{status:501});
 await assert.rejects(call('POST','/settings/services',{command:'shutdown'}),{status:501});
});

test('restricted interface observation returns honest unavailability while preserving independently observed DNS',async t=>{
 let calls=0;const restricted=()=>{calls++;throw Object.assign(new Error('private system diagnostic from uv_interface_addresses'),{code:'ERR_SYSTEM_ERROR',syscall:'uv_interface_addresses',errno:97});};
 const {call,db,reseller}=fixture(t,{observeNetworkInterfaces:restricted,observeDnsServers:()=>['192.0.2.53','2001:db8::53']}),before=db.prepare('SELECT * FROM system_audit').all(),result=await call('GET','/settings/network');
 assert.equal(calls,1);assert.deepEqual(result.interfaces,[]);assert.equal(result.interfaces_available,false);assert.equal(result.interfaces_error,'NETWORK_INTERFACES_UNAVAILABLE');assert.equal(result.dns_available,true);assert.equal(result.dns_error,null);assert.deepEqual(result.dns_servers,['192.0.2.53','2001:db8::53']);assert.equal(result.read_only,true);assert.equal(result.configuration_available,false);assert.equal(result.interfaces_source,'node:os.networkInterfaces');assert.equal(result.dns_source,'node:dns.getServers');assert.equal(JSON.stringify(result).includes('uv_interface_addresses'),false);assert.equal(JSON.stringify(result).includes('private system diagnostic'),false);assert.deepEqual(db.prepare('SELECT * FROM system_audit').all(),before);
 await assert.rejects(call('GET','/settings/network',{},reseller),{status:403});await assert.rejects(call('POST','/settings/network',{address:'192.0.2.10'}),{status:501});assert.equal(calls,1,'Unauthorized or mutation requests do not invoke observational hooks');
});

test('observed-empty network state differs from unavailable state and DNS failure does not discard valid interfaces',async t=>{
 const empty=fixture(t,{observeNetworkInterfaces:()=>({}),observeDnsServers:()=>[]}),observed=await empty.call('GET','/settings/network');assert.deepEqual(observed.interfaces,[]);assert.deepEqual(observed.dns_servers,[]);assert.equal(observed.interfaces_available,true);assert.equal(observed.interfaces_error,null);assert.equal(observed.dns_available,true);assert.equal(observed.dns_error,null);
 const partial=fixture(t,{observeNetworkInterfaces:()=>({'eth0\u0000private':[{address:'192.0.2.1',family:'IPv4',netmask:'255.255.255.0',cidr:'192.0.2.1/24',internal:false,mac:'PRIVATE-MAC'}]}),observeDnsServers:()=>{throw new Error('private resolver details');}}),result=await partial.call('GET','/settings/network');assert.equal(result.interfaces_available,true);assert.equal(result.interfaces_error,null);assert.deepEqual(result.interfaces,[{name:'eth0_private',addresses:[{address:'192.0.2.1',family:'IPv4',netmask:'255.255.255.0',cidr:'192.0.2.1/24',internal:false}]}]);assert.equal(result.dns_available,false);assert.equal(result.dns_error,'DNS_OBSERVATION_UNAVAILABLE');assert.deepEqual(result.dns_servers,[]);assert.equal(JSON.stringify(result).includes('PRIVATE-MAC'),false);assert.equal(JSON.stringify(result).includes('private resolver details'),false);
});

test('both failed observations are contained and later calls can report recovery without caching fabricated values',async t=>{
 let blocked=true;const f=fixture(t,{observeNetworkInterfaces:()=>{if(blocked)throw new Error('interface unavailable');return{lo:[{address:'127.0.0.1',netmask:'255.0.0.0',cidr:'127.0.0.1/8',internal:true}]};},observeDnsServers:()=>{if(blocked)throw new Error('resolver unavailable');return['192.0.2.53'];}}),failed=await f.call('GET','/settings/network');assert.equal(failed.interfaces_available,false);assert.equal(failed.dns_available,false);assert.deepEqual(failed.interfaces,[]);assert.deepEqual(failed.dns_servers,[]);
 blocked=false;const recovered=await f.call('GET','/settings/network');assert.equal(recovered.interfaces_available,true);assert.equal(recovered.dns_available,true);assert.equal(recovered.interfaces_error,null);assert.equal(recovered.dns_error,null);assert.equal(recovered.interfaces[0].addresses[0].address,'127.0.0.1');assert.deepEqual(recovered.dns_servers,['192.0.2.53']);
});
