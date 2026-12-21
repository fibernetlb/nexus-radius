import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, renameSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { freemem } from 'node:os';

const MiB=1024*1024, LIMIT=1024*MiB, DAY=86400000, KEEP=7;
const MAGIC=Buffer.from('NXRBK001'), HEADER=64, TAG=16, CHUNK=MiB;
const NAME=/^nexus-(\d{13})-[a-f0-9]{32}\.nxb$/;
const NOFOLLOW=constants.O_NOFOLLOW || 0;
const supported=typeof DatabaseSync.prototype.serialize==='function'&&typeof DatabaseSync.prototype.deserialize==='function';
class BackupError extends Error {}
function requireSafe(condition,message='Check the private backup directory and file permissions.'){
  if(!condition)throw new BackupError(message);
}
function privateEntry(info,dir=false){
  return (dir?info.isDirectory():info.isFile()&&info.nlink===1)&&
    (typeof process.getuid!=='function'||(info.uid===process.getuid()&&(info.mode&0o077)===0));
}
const ARCHIVE_LIMIT=0xffffffff; // NXRBK001 has a 32-bit byte length.
function requireCapacity(size,limit=LIMIT){
  requireSafe(Number.isSafeInteger(size)&&size>=512&&size<=limit,'Snapshot size outside the supported range.');
  requireSafe(Math.min(process.availableMemory(),freemem())>=3*size+128*MiB,'Insufficient spare memory to safely verify a snapshot.');
}
function privateRoot(path,create=true){
  const parent=dirname(path),info=lstatSync(parent);
  requireSafe(realpathSync(path)===path&&lstatSync(path).isFile()&&info.isDirectory()&&
    (typeof process.getuid!=='function'||(info.uid===process.getuid()&&(info.mode&0o022)===0)));
  const root=join(parent,'secure-backups');
  if(create)try{mkdirSync(root,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  requireSafe(privateEntry(lstatSync(root),true)&&realpathSync(root)===root);
  return root;
}
function readCommitted(path){
  // A read transaction pins one committed SQLite view, including the WAL.
  const source=new DatabaseSync(path,{readOnly:true,allowExtension:false,timeout:3000});
  try{
    source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN');
    const size=source.prepare('PRAGMA page_count').get().page_count*source.prepare('PRAGMA page_size').get().page_size;
    requireCapacity(size);
    const data=source.serialize();
    requireSafe(data.length===size,'Incomplete SQLite snapshot.');
    return data;
  }finally{source.close();}
}
// SQL is fixed here. No table, statement or path can be selected by an HTTP
// caller. Only the detached in-memory copy is opened for writes.
const omit=[
  ['login_sessions','DELETE FROM login_sessions'],
  ['reference_auth_attempts','DELETE FROM reference_auth_attempts'],
  ['reference_totp','UPDATE reference_totp SET pending_secret=NULL,pending_expires_at=NULL'],
  ['security_alerts','DELETE FROM security_alerts'],
  ['reference_auth_reply_events','DELETE FROM reference_auth_reply_events'],
  ['reference_accounting_samples','DELETE FROM reference_accounting_samples'],
  ['reference_hourly_usage','DELETE FROM reference_hourly_usage'],
  ['reference_daily_snapshots','DELETE FROM reference_daily_snapshots'],
  ['accounting_recovery','DELETE FROM accounting_recovery'],
  ['accounting_admissions','DELETE FROM accounting_admissions'],
  ['coa_actions','DELETE FROM coa_actions'],
  ['policy_accounting_time','DELETE FROM policy_accounting_time'],
  ['sessions','DELETE FROM sessions'],
  ['flow_batches','DELETE FROM flow_batches'],
  ['collector_stats','UPDATE collector_stats SET last_seen=NULL,accepted_batches=0,rejected_batches=0,rejected_records=0,unmapped_records=0,ambiguous_records=0'],
  ['reference_backups','DELETE FROM reference_backups'],
  ['reference_backup_schedule','UPDATE reference_backup_schedule SET last_run_at=NULL,last_success_at=NULL,last_error=NULL']
];
function checkCopy(copy){
  const tables=copy.prepare("SELECT COUNT(*) AS total FROM sqlite_schema WHERE type='table' AND name IN ('operators','subscribers','plans','resellers')").get().total;
  requireSafe(tables===4&&copy.prepare('PRAGMA user_version').get().user_version>0&&
    copy.prepare('PRAGMA integrity_check(1)').get().integrity_check==='ok'&&
    !copy.prepare('PRAGMA foreign_key_check').get(),'The restored database did not pass schema, integrity and relationship checks.');
}
function openCompactCopy(source){
  requireSafe(supported,'Compact snapshots require Node.js 24.16 or newer with SQLite serialization.');
  const copy=new DatabaseSync(':memory:',{allowExtension:false});
  try{
    // A standalone in-memory database must use rollback journaling, even for WAL input.
    source[18]=1;source[19]=1;
    try{copy.deserialize(source);}finally{source.fill(0);}
    copy.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA journal_mode=OFF; PRAGMA foreign_keys=ON; BEGIN');
    const tables=new Set(copy.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(t=>t.name));
    for(const [name,sql] of omit)if(tables.has(name))copy.exec(sql);
    copy.exec('COMMIT; VACUUM; PRAGMA query_only=ON');
    checkCopy(copy);
    return copy;
  }catch(error){copy.close();throw error;}
}
function compactSnapshot(path){
  const copy=openCompactCopy(readCommitted(path));
  try{
    const data=copy.serialize();
    requireSafe(data.length<=LIMIT,'The compact database exceeds 1 GiB.');
    return data;
  }finally{copy.close();}
}
// Build only retained tables. The attached WAL reader is read-only and is
// detached before index construction, encryption or verification.
function retainedSnapshot(path){
  const copy=new DatabaseSync(':memory:',{allowExtension:false,timeout:3000});
  try{
    const available=Math.min(process.availableMemory(),freemem());
    const budget=Math.min(ARCHIVE_LIMIT,Math.floor((available-128*MiB)/4));
    requireSafe(budget>=MiB,'Insufficient spare memory for backup.');
    copy.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=OFF; PRAGMA temp_store=MEMORY; PRAGMA main.journal_mode=OFF; PRAGMA main.secure_delete=ON');
    const page=copy.prepare('PRAGMA main.page_size').get().page_size;
    copy.exec('PRAGMA main.max_page_count='+Math.floor(budget/page));
    copy.prepare('ATTACH DATABASE ? AS original').run(pathToFileURL(path).href+'?mode=ro');
    copy.exec('BEGIN');
    const schema=copy.prepare("SELECT type,name,sql FROM original.sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid").all();
    const quote=name=>'"'+name.replaceAll('"','""')+'"';
    const skipped=new Set(omit.filter(([,sql])=>sql.startsWith('DELETE FROM ')).map(([name])=>name));
    const tables=schema.filter(r=>r.type==='table');
    for(const {name,sql} of tables){
      requireSafe(/^CREATE TABLE /i.test(sql),'Unsupported snapshot schema.');
      copy.exec(sql);
      if(skipped.has(name))continue;
      const table=quote(name);
      const columns=copy.prepare('SELECT name FROM pragma_table_xinfo(?,?) WHERE hidden=0').all(name,'original').map(r=>quote(r.name)).join(',');
      copy.exec('INSERT INTO main.'+table+' ('+columns+') SELECT '+columns+' FROM original.'+table);
    }
    if(copy.prepare("SELECT 1 FROM original.sqlite_schema WHERE name='sqlite_sequence'").get()){
      copy.exec('DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM original.sqlite_sequence');
    }
    for(const field of ['user_version','application_id']){
      const value=copy.prepare('PRAGMA original.'+field).get()[field];
      copy.exec('PRAGMA main.'+field+'='+value);
    }
    copy.exec('COMMIT; DETACH DATABASE original');
    for(const [name,sql] of omit)if(!skipped.has(name)&&tables.some(t=>t.name===name))copy.exec(sql);
    for(const kind of ['index','view','trigger']){
      for(const row of schema)if(row.type===kind)copy.exec(row.sql);
    }
    copy.exec('PRAGMA foreign_keys=ON; PRAGMA query_only=ON');
    checkCopy(copy);
    requireCapacity(page*copy.prepare('PRAGMA page_count').get().page_count,ARCHIVE_LIMIT);
    return copy.serialize();
  }finally{copy.close();}
}
function requireStorage(root,size){
  const {bavail,bsize}=statfsSync(root);
  requireSafe(bavail*bsize>=size+512*MiB,'Insufficient disk space for a new snapshot plus the 512 MiB reserve.');
}
function deriveKey(key,header){
  requireSafe(typeof key==='string'&&/^[a-f0-9]{64}$/i.test(key),'Missing or invalid application encryption key.');
  return hkdfSync('sha256',Buffer.from(key,'hex'),header.subarray(20,52),'nexus-radius/secure-backup/v1',32);
}
function seal(file,data,key,created){
  // Magic/version, UTC milliseconds, size, per-file HKDF salt and GCM nonce.
  const header=Buffer.alloc(HEADER);
  MAGIC.copy(header);
  header.writeBigUInt64BE(BigInt(created),8);
  header.writeUInt32BE(data.length,16);
  randomBytes(44).copy(header,20);
  const cipher=createCipheriv('aes-256-gcm',deriveKey(key,header),header.subarray(52));
  cipher.setAAD(header);
  const fd=openSync(file,'wx',0o600);
  try{
    writeFileSync(fd,header);
    for(let p=0;p<data.length;p+=CHUNK)writeFileSync(fd,cipher.update(data.subarray(p,p+CHUNK)));
    writeFileSync(fd,cipher.final());
    writeFileSync(fd,cipher.getAuthTag());
    fsyncSync(fd);
  }finally{closeSync(fd);}
}
function readExact(fd,buffer,start=null){
  for(let offset=0;offset<buffer.length;){
    const n=readSync(fd,buffer,offset,buffer.length-offset,start===null?null:start+offset);
    requireSafe(n>0,'Snapshot ended prematurely.');
    offset+=n;
  }
}
function unseal(file,key){
  const fd=openSync(file,constants.O_RDONLY|NOFOLLOW);
  try{
    const info=fstatSync(fd);
    requireSafe(privateEntry(info));
    const header=Buffer.alloc(HEADER);
    readExact(fd,header);
    const size=header.readUInt32BE(16),created=Number(header.readBigUInt64BE(8));
    requireSafe(header.subarray(0,8).equals(MAGIC)&&info.size===HEADER+size+TAG&&Number.isSafeInteger(created),'Invalid snapshot header or size.');
    requireCapacity(size,ARCHIVE_LIMIT);
    const decipher=createDecipheriv('aes-256-gcm',deriveKey(key,header),header.subarray(52));
    decipher.setAAD(header);
    const data=Buffer.allocUnsafe(size),chunk=Buffer.allocUnsafe(Math.min(size,CHUNK));
    try{
      for(let p=0;p<size;p+=CHUNK){
        const bytes=chunk.subarray(0,size-p);
        readExact(fd,bytes);
        const plain=decipher.update(bytes);
        plain.copy(data,p);plain.fill(0);
      }
      const tag=Buffer.alloc(TAG);
      readExact(fd,tag);
      decipher.setAuthTag(tag);
      decipher.final();
      return {created,data};
    }catch{
      data.fill(0);
      throw new BackupError('Snapshot authentication failed. Check the archive and original encryption key.');
    }
  }finally{closeSync(fd);}
}
function verifyRestored(data){
  const restored=new DatabaseSync(':memory:',{allowExtension:false});
  try{
    restored.deserialize(data,{readOnly:true});
    restored.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
    checkCopy(restored);
  }finally{restored.close();}
}
// Recovery is offline-only. No server route accepts a path or can replace a database.
export function recoverSnapshot(file,key,output){
  const {data,created}=unseal(file,key);
  try{
    verifyRestored(data);
    if(output!==undefined){
      const fd=openSync(output,'wx',0o600);
      try{writeFileSync(fd,data);fsyncSync(fd);}finally{closeSync(fd);}
    }
    return created;
  }finally{data.fill(0);}
}
function createChecked(path,root,key,now){
  const file=join(root,'nexus-'+now+'-'+randomBytes(16).toString('hex')+'.nxb');
  const pending=file+'.part';
  try{
    const data=retainedSnapshot(path);
    try{requireStorage(root,data.length+HEADER+TAG);seal(pending,data,key,now);}finally{data.fill(0);}
    requireSafe(recoverSnapshot(pending,key)===now,'The snapshot creation time is inconsistent.');
    renameSync(pending,file);
    if(process.platform!=='win32'){
      const fd=openSync(root,'r');
      try{fsyncSync(fd);}finally{closeSync(fd);}
    }
  }catch(error){
    try{unlinkSync(pending);}catch{}
    throw error;
  }
}
export function runSecureBackup({dbPath,key,now=Date.now()}){
  requireSafe(supported,'Encrypted snapshot verification requires Node.js 24.16 or newer with SQLite serialization.');
  const path=resolve(dbPath),root=privateRoot(path),files=[];
  for(const name of readdirSync(root)){
    const file=join(root,name);
    if(NAME.test(name)){
      requireSafe(privateEntry(lstatSync(file)));
      files.push(name);
    }else if(name.endsWith('.part')&&NAME.test(name.slice(0,-5))){
      const info=lstatSync(file);
      if(privateEntry(info)&&info.mtimeMs<now-DAY)unlinkSync(file);
    }
  }
  files.sort();
  let created=files.length?Number(NAME.exec(files.at(-1))[1]):0;
  if(created&&now-created<DAY){
    requireSafe(created<=now&&recoverSnapshot(join(root,files.at(-1)),key)===created,'Check the backup timestamp and system clock.');
  }else{
    createChecked(path,root,key,now);
    created=now;
    while(files.length>=KEEP)unlinkSync(join(root,files.shift()));
    return {retained:files.length+1,created};
  }
  return {retained:files.length,created};
}
if(!isMainThread&&workerData?.job==='compact-database'){
  const data=compactSnapshot(workerData.dbPath);
  try{
    requireStorage(dirname(workerData.dbPath),data.length);
    // The main thread holds an exclusive, private file descriptor throughout.
    writeFileSync(workerData.fd,data);
    parentPort.postMessage({ok:true});
  }finally{data.fill(0);}
}
if(!isMainThread&&workerData?.job==='snapshot-sql'){
  const {fd,size,sha256}=workerData;
  requireCapacity(size);
  // The parent holds the verified, private file open until this worker exits.
  // Check the exact bytes consumed to avoid a second path lookup or WAL files.
  const input=Buffer.allocUnsafe(size);
  readExact(fd,input,0);
  requireSafe(createHash('sha256').update(input).digest('hex')===sha256);
  const {databaseDump}=await import('./database-dump.mjs');
  const copy=openCompactCopy(input);
  let archive;
  try{archive=await databaseDump(copy);}finally{copy.close();}
  if(!Buffer.isBuffer(archive)||archive.length<18||archive.length>LIMIT||archive[0]!==31||archive[1]!==139){
    throw new Error('The SQL export did not produce a bounded gzip archive.');
  }
  // The dumper owns its exact-sized ArrayBuffer. Transfer it once without
  // allocating a second archive or including any unrelated buffer bytes.
  const bytes=archive.byteOffset===0&&archive.length===archive.buffer.byteLength?archive:Uint8Array.from(archive);
  const digest=createHash('sha256').update(bytes).digest('hex');
  parentPort.postMessage({ok:true,bytes,sha256:digest},[bytes.buffer]);
}
const active=new Set(),schedulers=new Map();
export async function withBackupLock(path,action){
  const dbPath=resolve(path);
  if(active.has(dbPath))throw Object.assign(new Error('A backup operation is already running.'),{status:409});
  active.add(dbPath);
  try{return await action();}finally{active.delete(dbPath);}
}
function snapshotWorker(path,job){
  if(!supported)throw Object.assign(new Error('Compact snapshots require Node.js 24.16 or newer with SQLite serialization.'),{status:503});
  return withBackupLock(path,()=>workerTask(job));
}
function workerTask(job){
  return new Promise((done,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:job,env:{},execArgv:[]});
    const timer=setTimeout(()=>worker.terminate(),900000);
    let result;
    worker.once('message',message=>{result=message;});
    worker.once('error',()=>{result=null;});
    worker.once('exit',code=>{
      clearTimeout(timer);
      if(code===0&&result?.ok)done(result);
      else reject(new Error('Could not produce a compact snapshot.'));
    });
  });
}
export function writeCompactSnapshot(path,fd){
  return snapshotWorker(path,{job:'compact-database',dbPath:resolve(path),fd});
}
export function exportSnapshotSQL(path,fd,size,sha256){
  return snapshotWorker(path,{job:'snapshot-sql',fd,size,sha256});
}

// Listing reads a fixed-size header and authentication tag only. Bind the
// opaque selection to the private file identity and its authenticated metadata.
function envelope(fd,filename){
  const m=NAME.exec(filename),info=fstatSync(fd);
  requireSafe(m&&privateEntry(info)&&info.size>=HEADER+TAG+512&&info.size<=ARCHIVE_LIMIT+HEADER+TAG);
  const header=Buffer.alloc(HEADER),tag=Buffer.alloc(TAG),created=Number(m[1]);
  readExact(fd,header,0);readExact(fd,tag,info.size-TAG);
  requireSafe(header.subarray(0,8).equals(MAGIC)&&header.readBigUInt64BE(8)===BigInt(created)&&
    header.readUInt32BE(16)===info.size-HEADER-TAG);
  const fingerprint=createHash('sha256').update(JSON.stringify([filename,info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs]))
    .update(header).update(tag).digest('hex');
  return {header,tag,item:{id:'nxb-'+fingerprint,filename,revision:parseInt(fingerprint.slice(0,12),16),
    created_at:new Date(created).toISOString(),size:info.size,encrypted:true,state:'ready'}};
}
export function encryptedItems(dbPath){
  if(!dbPath||dbPath===':memory:')return [];
  const rows=[];
  let root;
  try{root=privateRoot(resolve(dbPath),false);}catch{return [];}
  for(const name of readdirSync(root).filter(n=>NAME.test(n)).sort().reverse().slice(0,256)){
    let fd;
    try{
      const path=join(root,name);
      const before=lstatSync(path);
      if(!privateEntry(before)||realpathSync(path)!==path)continue;
      fd=openSync(path,constants.O_RDONLY|NOFOLLOW);
      const after=fstatSync(fd);
      if(after.ino===before.ino&&after.dev===before.dev)rows.push(envelope(fd,name).item);
    }catch{}finally{if(fd!==undefined)closeSync(fd);}
  }
  return rows;
}
if(!isMainThread&&workerData?.job==='verify-archive'){
  const {fd,filename,key,id}=workerData;
  const {header,tag,item}=envelope(fd,filename);
  requireSafe(item.id===id);
  // Authenticate all ciphertext without retaining the decrypted database.
  const decipher=createDecipheriv('aes-256-gcm',deriveKey(key,header),header.subarray(52));
  decipher.setAAD(header);decipher.setAuthTag(tag);
  const chunk=Buffer.allocUnsafe(CHUNK);
  for(let i=HEADER;i<item.size-TAG;i+=CHUNK){
    const part=chunk.subarray(0,item.size-TAG-i);
    readExact(fd,part,i);decipher.update(part).fill(0);
  }
  decipher.final();
  parentPort.postMessage({ok:true});
}
export async function verifyEncryptedItem(dbPath,fd,row){
  const scheduler=schedulers.get(resolve(dbPath));
  requireSafe(scheduler&&active.has(resolve(dbPath))&&envelope(fd,row.filename).item.id===row.id);
  await workerTask({job:'verify-archive',fd,filename:row.filename,key:scheduler.key,id:row.id});
  requireSafe(!scheduler.stopped&&envelope(fd,row.filename).item.id===row.id);
}
export function encryptedRemoved(dbPath,row,remaining){
  const state=schedulers.get(resolve(dbPath))?.state;
  if(state){
    state.retained=remaining;
    if(state.last_verified_at===row.created_at)state.last_verified_at=null;
  }
}
if(!isMainThread&&workerData?.job==='secure-snapshot'){
  try{parentPort.postMessage(runSecureBackup(workerData));}
  catch(error){parentPort.postMessage({error:error instanceof BackupError?error.message:'Snapshot failed. Check SQLite, file permissions and available storage.'});}
}

export function startSecureBackups({dbPath,key,enabled=true,delay=60000}){
  const state={enabled:enabled&&dbPath!==':memory:',running:false,last_verified_at:null,next_run_at:null,last_error:null,retained:0,retention:KEEP,interval_hours:24};
  const scheduler={state,key,stopped:false};
  if(state.enabled)schedulers.set(resolve(dbPath),scheduler);
  let stopped=false,timer,worker;
  function schedule(ms){
    if(stopped||!state.enabled)return;
    state.next_run_at=new Date(Date.now()+ms).toISOString();
    timer=setTimeout(start,ms);
    timer.unref();
  }
  function start(){
    if(active.has(resolve(dbPath))){schedule(300000);return;}
    active.add(resolve(dbPath));
    state.running=true;
    state.next_run_at=null;
    let result;
    function finish(){
      active.delete(resolve(dbPath));
      worker=null;
      state.running=false;
      if(stopped)return;
      if(!result?.created){
        state.last_error=result?.error||'Backup worker failed or exceeded its 15 minute time limit.';
        console.error('Encrypted backups:',state.last_error);
        schedule(3600000);
        return;
      }
      state.last_verified_at=new Date(result.created).toISOString();
      state.last_error=null;
      state.retained=result.retained;
      schedule(Math.max(60000,result.created+DAY-Date.now()));
    }
    try{
      worker=new Worker(new URL(import.meta.url),{workerData:{job:'secure-snapshot',dbPath,key},env:{},execArgv:[]});
      worker.once('message',message=>{result=message;});
      worker.once('error',()=>{result=null;});
      worker.once('exit',()=>{clearTimeout(timer);finish();});
      timer=setTimeout(()=>worker.terminate(),900000);timer.unref();
      worker.unref();
    }catch{finish();}
  }
  schedule(delay);
  return {
    status:()=>({...state}),
    stop(){
      scheduler.stopped=stopped=true;
      if(state.enabled&&schedulers.get(resolve(dbPath))===scheduler)schedulers.delete(resolve(dbPath));
      clearTimeout(timer);state.next_run_at=null;worker?.terminate();
    }
  };
}
if(import.meta.main&&isMainThread){
  try{
    const [mode,file,output,...extra]=process.argv.slice(2);
    requireSafe(file&&!extra.length&&((mode==='--verify'&&!output)||(mode==='--recover'&&output)),
      'Usage: secure-backups.mjs --verify ARCHIVE or --recover ARCHIVE NEW_FILE');
    const created=recoverSnapshot(file,process.env.ENCRYPTION_KEY,output);
    console.log('Snapshot verified:',new Date(created).toISOString(),output?'and recovered to a new file.':'');
  }catch(error){
    console.error(error instanceof BackupError?error.message:'Recovery failed. Confirm input permissions, key, disk space and that the destination does not exist.');
    process.exitCode=1;
  }
}
