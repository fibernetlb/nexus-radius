import { DatabaseSync } from 'node:sqlite';
import { writeCompactSnapshot, exportSnapshotSQL, withBackupLock, encryptedItems,
  verifyEncryptedItem, encryptedRemoved } from './secure-backups.mjs';
import { Readable } from 'node:stream';
import { constants, existsSync, fstatSync, lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { mkdir, lstat, realpath, open, chmod, unlink, rmdir } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { networkInterfaces, platform, arch } from 'node:os';
import { getServers } from 'node:dns';
import { isIP } from 'node:net';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

export const REFERENCE_SYSTEM_SCHEMA = `
CREATE TABLE reference_backups(
 id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL CHECK(state IN ('creating','ready','failed')),
 filename TEXT NOT NULL,application_version TEXT NOT NULL,size INTEGER NOT NULL DEFAULT 0,sha256 TEXT,schema_version INTEGER,
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),created_by TEXT REFERENCES operators(id),created_at TEXT NOT NULL,
 completed_at TEXT,archived_at TEXT,error_code TEXT
);
CREATE INDEX reference_backups_created ON reference_backups(created_at,archived_at);
CREATE TABLE reference_backup_schedule(
 id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 interval_hours INTEGER NOT NULL DEFAULT 24 CHECK(interval_hours BETWEEN 1 AND 24),
 retention_days INTEGER NOT NULL DEFAULT 0 CHECK(retention_days BETWEEN 0 AND 36500),
 revision INTEGER NOT NULL DEFAULT 0,configured_by TEXT REFERENCES operators(id),updated_at TEXT,
 last_run_at TEXT,last_success_at TEXT,last_error TEXT
);
INSERT INTO reference_backup_schedule(id) VALUES(1);
`;

const MAX_DOWNLOAD = 100 * 1024 * 1024;
const MAX_SNAPSHOT = 1024 * 1024 * 1024;
const MAX_UPLOAD = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TABLES = ['operators','resellers','subscribers','plans','nas','invoices','sessions'];
const TABS = ['Backups','Import','Google Drive','USB Device','FTP Server','Settings'];
const KEY_NOTICE = 'SQLite downloads contain private application data. New snapshots omit sessions, diagnostics and temporary records. Protect the file and preserve the original server encryption key separately.';
const noFollow = constants.O_NOFOLLOW ?? 0;
const WORKLOADS = new WeakMap();

function inside(base,path) {const diff=relative(base,path);return diff===''||!isAbsolute(diff)&&diff!=='..'&&!diff.startsWith('..\\')&&!diff.startsWith('../');}
function privateFile(info){return info.isFile()&&info.nlink===1&&(typeof process.getuid!=='function'||info.uid===process.getuid()&&(info.mode&0o077)===0);}
function sameFile(a,b) {return a.dev===b.dev&&a.ino===b.ino&&privateFile(a)&&privateFile(b);}
function sanitizedError(status,message){return Object.assign(new Error(message),{status});}

function inspectDatabase(path,maxVersion) {
 let db;
 try {
  db=new DatabaseSync(path,{readOnly:true,allowExtension:false,enableForeignKeyConstraints:false,timeout:1000});
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
  const checks=db.prepare('PRAGMA quick_check(1)').all();
  if(checks.length!==1||Object.values(checks[0])[0]!=='ok')return {ok:false};
  const schemaVersion=db.prepare('PRAGMA user_version').get().user_version;
  const ordinary=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND upper(ltrim(sql)) LIKE 'CREATE TABLE%'").all().map(row=>row.name));
  const counts={};for(const table of TABLES)if(ordinary.has(table))counts[table]=db.prepare(`SELECT COUNT(*) AS total FROM "${table}"`).get().total;
  const missing=['operators','resellers','subscribers','plans'].filter(table=>!ordinary.has(table));
  return {ok:true,quick_check:'ok',schema_version:schemaVersion,compatible:schemaVersion>0&&schemaVersion<=maxVersion&&missing.length===0,compatibility_scope:'schema_version_and_core_table_names_only',offline_restore_review_required:true,missing_core_tables:missing,counts};
 } catch {return {ok:false};}
 finally {try{db?.close();}catch{}}
}

if(!isMainThread&&workerData?.reference_system_validation===true){parentPort.postMessage(inspectDatabase(workerData.path,workerData.maxVersion));parentPort.close();}

function inspectInWorker(path,maxVersion,timeout=8000) {
 return new Promise((resolveResult,reject)=>{
  const worker=new Worker(new URL(import.meta.url),{workerData:{reference_system_validation:true,path,maxVersion},execArgv:[]});
  let settled=false;
  const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);if(error)reject(error);else resolveResult(value);};
  const timer=setTimeout(()=>{worker.terminate().then(()=>finish(sanitizedError(400,'SQLite validation exceeded its time limit')),()=>finish(sanitizedError(400,'SQLite validation failed')));},timeout);
  worker.once('message',value=>finish(null,value));
  worker.once('error',()=>finish(sanitizedError(400,'SQLite validation failed')));
  worker.once('exit',code=>{if(!settled)finish(sanitizedError(400,code?'SQLite validation failed':'SQLite validation produced no result'));});
 });
}

export function createReferenceSystem(ctx) {
 const {db,get,all,run,tx,check,audit,iso,fail}=ctx;
 if(!WORKLOADS.has(db))WORKLOADS.set(db,{snapshots:new Map(),validating:false,downloading:false,deleting:false});
 const workload=WORKLOADS.get(db),inFlight=workload.snapshots;
 const available=typeof ctx.dbPath==='string'&&ctx.dbPath!==':memory:'&&ctx.dbPath.length>0;
 const snapshotLimit=ctx.maxSnapshotBytes??MAX_SNAPSHOT;
 if(!Number.isSafeInteger(snapshotLimit)||snapshotLimit<1||snapshotLimit>MAX_SNAPSHOT)throw new TypeError('Snapshot limit must be within 1 GiB');
 const time=value=>new Date(value??Date.parse(iso())).toISOString();
 const version=typeof ctx.version==='string'?ctx.version.replace(/[^A-Za-z0-9.+_-]/g,'').slice(0,40):'unknown';
 function object(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).some(key=>!allowed.includes(key)))fail(400,'Unsupported system request field');}
 function uuid(value){if(typeof value!=='string'||!UUID.test(value))fail(400,'Use a canonical lowercase UUID');return value;}
 function admin(actor){check(actor,true);if(!actor?.id||actor.role!=='admin')fail(403,'Administrator access is required');}
 function revision(body,row){if(!Number.isSafeInteger(body.revision)||body.revision!==row.revision)fail(409,'Settings changed; reload the current revision');}
 function publicBackup(row){return {id:row.id,request_id:row.request_id,state:row.state,filename:row.filename,application_version:row.application_version,size:row.size,sha256:row.sha256,schema_version:row.schema_version,revision:row.revision,created_at:row.created_at,completed_at:row.completed_at,archived_at:row.archived_at,error_code:row.error_code,download_available:row.state==='ready'&&row.size>0&&row.size<=MAX_SNAPSHOT,json_download_available:row.state==='ready'&&row.size>0&&row.size<=MAX_DOWNLOAD};}
 function snapshotRow(id){const row=get('SELECT * FROM reference_backups WHERE id=?',uuid(id));if(!row)fail(404,'Backup not found');return row;}
 function liveVersion(){return get('PRAGMA user_version').user_version;}
 async function secureDirectory(path,create=true){
  if(create)try{await mkdir(path,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  const info=await lstat(path);if(info.isSymbolicLink()||!info.isDirectory()||typeof process.getuid==='function'&&info.uid!==process.getuid())throw sanitizedError(503,'Backup directory is unsafe');
  await chmod(path,0o700);const canonical=await realpath(path);if(resolve(canonical)!==resolve(path))throw sanitizedError(503,'Backup directory is unsafe');return canonical;
 }
 async function storage(){
  if(!available)fail(501,'Snapshots require a persistent SQLite database file');
  try{
   const actual=await realpath(resolve(ctx.dbPath));const info=await lstat(actual);if(!info.isFile())throw new Error('Not a database file');
   if(typeof db.location==='function'){const opened=db.location('main');if(opened&&await realpath(opened)!==actual)throw new Error('Database path mismatch');}
   const parent=dirname(actual),parentInfo=await lstat(parent);if(typeof process.getuid==='function'&&(parentInfo.uid!==process.getuid()||(parentInfo.mode&0o022)!==0))throw new Error('Database directory permits unsafe writers');const root=join(parent,'backups');await secureDirectory(root);
   const target=ctx.backupDir?resolve(ctx.backupDir):root;if(!inside(root,target))throw new Error('Backup directory outside root');
   let current=root;for(const component of relative(root,target).split(/[\\/]/).filter(Boolean)){current=join(current,component);await secureDirectory(current);}
   return {root:target};
  }catch(error){if(error.status)throw error;fail(503,'Backup storage is unavailable or unsafe');}
 }
 async function privateJob(root,id){const directory=join(root,uuid(id));if(!inside(root,directory))fail(503,'Unsafe backup location');await mkdir(directory,{mode:0o700});await secureDirectory(directory);return directory;}
 async function safeOpen(path,flags=constants.O_RDONLY){const before=await lstat(path);if(before.isSymbolicLink()||!privateFile(before))fail(503,'Backup file is unavailable or unsafe');const handle=await open(path,flags|noFollow);try{const after=await handle.stat();if(!sameFile(before,after))fail(503,'Backup file identity changed');return handle;}catch(error){await handle.close();throw error;}}
 async function verifyIdentity(path,handle){const [named,opened]=await Promise.all([lstat(path),handle.stat()]);if(named.isSymbolicLink()||!sameFile(named,opened))fail(503,'Backup file identity changed');return opened;}
 async function syncDirectory(path){if(process.platform==='win32')return;const handle=await open(path,constants.O_RDONLY|(constants.O_DIRECTORY??0)|noFollow);try{await handle.sync();}finally{await handle.close();}}
 async function cleanup(directory,basename){if(!directory)return;for(const suffix of ['','-wal','-shm','-journal']){try{await unlink(join(directory,basename+suffix));}catch(error){if(error.code!=='ENOENT')throw error;}}await rmdir(directory);}
 async function digest(handle,size){if(!Number.isSafeInteger(size)||size<1||size>MAX_SNAPSHOT)fail(413,'Snapshot exceeds its checksum size bound');const hash=createHash('sha256'),buffer=Buffer.alloc(64*1024);let position=0;while(position<size){const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,size-position),position);if(!bytesRead)fail(409,'Backup file changed while checksumming');hash.update(buffer.subarray(0,bytesRead));position+=bytesRead;}return hash.digest('hex');}
 function reserve(actor,requestId,created){return tx(()=>{const existing=get('SELECT * FROM reference_backups WHERE request_id=?',requestId);if(existing)return {existing};const id=randomUUID(),filename=`nexus-radius-${created.replace(/[:.]/g,'-')}-${id}.sqlite`;run('INSERT INTO reference_backups(id,request_id,state,filename,application_version,created_by,created_at) VALUES(?,?,?,?,?,?,?)',id,requestId,'creating',filename,version,actor.id,created);return {row:snapshotRow(id)};});}
 async function createSnapshot(actor,requestId,created=time()) {
  if(workload.deleting)fail(409,'Backup deletion is in progress.');
  if(inFlight.has(requestId))return inFlight.get(requestId);
  const known=get('SELECT * FROM reference_backups WHERE request_id=?',requestId);
  if(known){if(known.state==='ready')return {data:publicBackup(known),status:200};if(inFlight.has(requestId))return inFlight.get(requestId);fail(409,known.state==='creating'?'Snapshot creation is already in progress':'This request previously failed; use a new request_id');}
  if(inFlight.size)fail(409,'Another snapshot is in progress; retry after it finishes');
  const task=(async()=>{
   const {root}=await storage();
   const estimate=get('PRAGMA page_count').page_count*get('PRAGMA page_size').page_size;if(estimate>snapshotLimit)fail(413,'Database exceeds the configured snapshot limit (maximum 1 GiB)');
   const reserved=reserve(actor,requestId,created);if(reserved.existing){if(reserved.existing.state==='ready')return {data:publicBackup(reserved.existing),status:200};fail(409,'Snapshot request is already recorded');}
   const row=reserved.row;let directory,handle;
   try{
    directory=await privateJob(root,row.id);const path=join(directory,'snapshot.sqlite');
    handle=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|noFollow,0o600);
    await writeCompactSnapshot(ctx.dbPath,handle.fd);await handle.sync();const info=await verifyIdentity(path,handle);await chmod(path,0o600);
    if(info.size>snapshotLimit)fail(413,'Snapshot exceeds the configured limit (maximum 1 GiB)');
    const inspected=await inspectInWorker(path,liveVersion(),30000);if(!inspected.ok)fail(503,'Snapshot consistency check failed');
    const sha256=await digest(handle,info.size);const checked=await verifyIdentity(path,handle);if(checked.size!==info.size)fail(409,'Backup file size changed while checksumming');await handle.close();handle=null;await syncDirectory(directory);await syncDirectory(root);
    const ready=tx(()=>{run("UPDATE reference_backups SET state='ready',size=?,sha256=?,schema_version=?,revision=revision+1,completed_at=? WHERE id=? AND state='creating'",info.size,sha256,inspected.schema_version,time(),row.id);audit(actor,'Database snapshot created','Consistent SQLite snapshot; encryption key excluded');return snapshotRow(row.id);});
    return {data:publicBackup(ready),status:201};
   }catch(error){
    try{await handle?.close();}catch{}handle=null;
    try{await cleanup(directory,'snapshot.sqlite');}catch{}
    tx(()=>run("UPDATE reference_backups SET state='failed',error_code='SNAPSHOT_FAILED',revision=revision+1 WHERE id=? AND state='creating'",row.id));
    if(error.status)throw error;fail(503,'Snapshot creation failed; no downloadable backup was published');
   }
  })();
  inFlight.set(requestId,task);try{return await task;}finally{if(inFlight.get(requestId)===task)inFlight.delete(requestId);}
 }
 async function performDownload(id){const row=snapshotRow(id);if(row.state!=='ready')fail(409,'Backup is not ready');if(row.size>MAX_DOWNLOAD)fail(413,'Backup exceeds the download limit');const {root}=await storage(),directory=join(root,row.id);let handle;try{await secureDirectory(directory,false);const path=join(directory,'snapshot.sqlite');handle=await safeOpen(path);const info=await handle.stat();if(info.size!==row.size||info.size>MAX_DOWNLOAD)fail(409,'Backup file size does not match its recorded snapshot');const data=await handle.readFile();await verifyIdentity(path,handle);const sha256=createHash('sha256').update(data).digest('hex');if(sha256!==row.sha256)fail(409,'Backup file checksum does not match its recorded snapshot');return {filename:row.filename,media_type:'application/vnd.sqlite3',base64:data.toString('base64'),sha256,size:data.length,encryption_key_included:false};}catch(error){if(error.status)throw error;fail(503,'Backup file is unavailable or unsafe');}finally{await handle?.close();}}
 async function download(id){if(workload.downloading)fail(409,'Another backup download is being prepared; retry after it finishes');workload.downloading=true;try{return await performDownload(id);}finally{workload.downloading=false;}}
 async function deleteBackup(actor,id,body){
  object(body,['revision','confirm']);
  if(body.confirm!==true||!Number.isSafeInteger(body.revision))fail(400,'Confirm deletion of one backup and supply its revision.');
  if(!available)fail(501,'Deleting backups requires an installed database.');
  const encrypted=/^nxb-[a-f0-9]{64}$/.test(id);
  if(!encrypted)uuid(id);
  if(workload.downloading||workload.validating||workload.deleting||inFlight.size)fail(409,'A backup operation is already in progress.');
  workload.deleting=workload.downloading=true;
  try{
   return await withBackupLock(ctx.dbPath,async()=>{
    const source=resolve(ctx.dbPath),location=db.location?.('main');
    if(!location||await realpath(location)!==source||await realpath(source)!==source)fail(503,'Unable to verify the active database.');
    const entries=encrypted?encryptedItems(source):[];
    const row=encrypted?entries.find(entry=>entry.id===id):snapshotRow(id);
    if(!row)fail(404,'The selected backup is no longer available.');
    revision(body,row);
    if(row.state!=='ready'||!Number.isSafeInteger(row.size)||row.size<1||row.size>MAX_SNAPSHOT+(encrypted?80:0))fail(409,'Only verified, ready backups can be deleted.');
    if(!encrypted&&(time(row.created_at)!==row.created_at||row.filename!==`nexus-radius-${row.created_at.replace(/[:.]/g,'-')}-${row.id}.sqlite`))
      fail(409,'Backup metadata changed. Reload the list.');
    const base=join(dirname(source),encrypted?'secure-backups':'backups');
    const root=!encrypted&&ctx.backupDir?resolve(ctx.backupDir):base;
    const directory=encrypted?root:join(root,row.id);
    if(!inside(base,directory))fail(503,'The backup directory is unavailable.');
    const path=join(directory,encrypted?row.filename:'snapshot.sqlite');
    const checkDirectory=()=>{
     for(const folder of new Set([base,root,directory])){
      const info=lstatSync(folder);
      if(!info.isDirectory()||realpathSync(folder)!==folder||typeof process.getuid==='function'&&
        (info.uid!==process.getuid()||(info.mode&0o077)!==0))fail(503,'The backup directory is unsafe.');
     }
    };
    checkDirectory();
    const handle=await safeOpen(path);
    try{
     const before=await handle.stat(),live=lstatSync(source);
     if(before.size!==row.size||live.dev===before.dev&&live.ino===before.ino)fail(409,'Backup file identity or size changed.');
     if(encrypted)await verifyEncryptedItem(source,handle.fd,row);
     else if(await digest(handle,row.size)!==row.sha256)fail(409,'Backup file checksum does not match the recorded snapshot.');
     // Stage the selected inode under the same directory until the audit and
     // catalog transaction commits. A rollback must leave the file available.
     const held=join(directory,'.delete-'+randomUUID());
     let staged=false,committed=false;
     try{
      tx(()=>{
       checkDirectory();
       const after=fstatSync(handle.fd);
       if(!sameFile(before,after)||!sameFile(after,lstatSync(path))||before.mtimeMs!==after.mtimeMs||
          before.ctimeMs!==after.ctimeMs||after.size!==row.size||existsSync(held))fail(409,'The selected file changed during verification.');
       if(!encrypted){
        const changed=run("DELETE FROM reference_backups WHERE id=? AND revision=? AND state='ready' AND size=? AND sha256=? AND created_at=? AND filename=?",
          row.id,row.revision,row.size,row.sha256,row.created_at,row.filename);
        if(changed.changes!==1)fail(409,'Backup metadata changed. Reload the list.');
       }
       audit(actor,'Database backup deleted',(encrypted?'Encrypted archive ':'SQLite snapshot ')+row.id);
       renameSync(path,held);staged=true;
       if(!sameFile(after,lstatSync(held)))fail(409,'Backup identity changed.');
      });
      committed=true;
      checkDirectory();
      const stagedInfo=lstatSync(held);
      if(!sameFile(before,stagedInfo)||!sameFile(stagedInfo,fstatSync(handle.fd))||
         before.mtimeMs!==stagedInfo.mtimeMs||before.size!==stagedInfo.size)fail(409,'Backup identity changed.');
      unlinkSync(held);
     }catch(error){
      if(staged&&!existsSync(path)&&sameFile(before,lstatSync(held))){
       renameSync(held,path);
       if(committed)tx(()=>{
        if(!encrypted)run('INSERT INTO reference_backups(id,request_id,state,filename,application_version,size,sha256,schema_version,revision,created_by,created_at,completed_at,archived_at,error_code) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          row.id,row.request_id,row.state,row.filename,row.application_version,row.size,row.sha256,row.schema_version,row.revision,row.created_by,row.created_at,row.completed_at,row.archived_at,row.error_code);
        audit(actor,'Database backup deletion reversed','File retained '+row.id);
       });
      }
      throw error;
     }
    }finally{await handle.close();}
    if(encrypted)encryptedRemoved(source,row,entries.length-1);
    else try{await rmdir(directory);}catch{} // Leave unrelated files alone.
    return {data:{id,encrypted,deleted:true}};
   });
  }catch(error){if(error.status)throw error;fail(503,'Unable to verify or delete the selected backup.');}
  finally{workload.deleting=workload.downloading=false;}
 }
 async function streamDownload(id,sqlActor=null){
  if(workload.downloading)fail(409,'Another backup download is active; retry after it closes');
  workload.downloading=true;let handle;
  try{
   const row=snapshotRow(id);if(row.state!=='ready')fail(409,'Backup is not ready');if(!Number.isSafeInteger(row.size)||row.size<1||row.size>MAX_SNAPSHOT)fail(413,'Backup exceeds the 1 GiB streaming limit');
   if(sqlActor)audit(sqlActor,'Database SQL export requested','Snapshot '+row.id);
   const {root}=await storage(),directory=join(root,row.id);await secureDirectory(directory,false);const path=join(directory,'snapshot.sqlite');handle=await safeOpen(path);
   const before=await handle.stat();if(before.size!==row.size)fail(409,'Backup file size does not match its recorded snapshot');
   const sha256=await digest(handle,row.size);const checked=await verifyIdentity(path,handle);if(checked.size!==row.size||sha256!==row.sha256)fail(409,'Backup file checksum does not match its recorded snapshot');
   let stream,descriptor;
   if(sqlActor){
    const result=await exportSnapshotSQL(ctx.dbPath,handle.fd,row.size,sha256);
    const after=await verifyIdentity(path,handle);
    if(after.size!==row.size||after.mtimeMs!==before.mtimeMs)fail(409,'Snapshot changed during SQL export.');
    await handle.close();handle=null;
    const {bytes}=result;
    if(!(bytes instanceof Uint8Array)||bytes.length<18||bytes.length>MAX_SNAPSHOT)fail(413,'SQL archive exceeds the supported size.');
    const stamp=time(row.created_at).slice(0,19).replace(/[T:]/g,'-');
    const release=/^\d+\.\d+\.\d+$/.test(row.application_version)?row.application_version:version;
    descriptor={size:bytes.length,filename:`Nexus-RADIUS-V${release}-${stamp}.sql.gz`,media_type:'application/gzip',sha256:result.sha256};
    audit(sqlActor,'Database SQL export completed','Prepared snapshot '+row.id+' for download');
    stream=Readable.from((function*(){for(let i=0;i<bytes.length;i+=65536)yield bytes.subarray(i,i+65536);})(),{objectMode:false,highWaterMark:65536});
   }else{
    stream=handle.createReadStream({start:0,end:row.size-1,autoClose:true,highWaterMark:64*1024});handle=null;
    descriptor={size:row.size,filename:row.filename,media_type:'application/vnd.sqlite3',sha256};
   }
   let released=false;const release=()=>{if(!released){released=true;workload.downloading=false;}};
   stream.once('end',release);stream.once('error',release);stream.once('close',release);
   // The stream is an internal transport handle, never JSON response content.
   Object.defineProperty(descriptor,'stream',{value:stream,enumerable:false});
   return {download:descriptor};
  }catch(error){workload.downloading=false;try{await handle?.close();}catch{}if(error.status)throw error;fail(503,'Backup file is unavailable or unsafe');}
 }
 function decodeUpload(base64){if(typeof base64==='string'&&base64.length>4*Math.ceil(MAX_UPLOAD/3))fail(413,'Upload exceeds the 8 MiB limit');if(typeof base64!=='string'||base64.length===0||base64.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(base64))fail(400,'Supply canonical base64 SQLite data within the 8 MiB limit');const buffer=Buffer.from(base64,'base64');if(buffer.length>MAX_UPLOAD)fail(413,'Upload exceeds the 8 MiB limit');if(buffer.toString('base64')!==base64||buffer.length<512||!buffer.subarray(0,16).equals(Buffer.from('SQLite format 3\0')))fail(400,'Upload is not a standalone SQLite database');const encoded=buffer.readUInt16BE(16),pageSize=encoded===1?65536:encoded,pageCount=buffer.readUInt32BE(28);if(pageSize<512||pageSize>65536||(pageSize&(pageSize-1))!==0||buffer.length%pageSize!==0||pageCount>buffer.length/pageSize)fail(400,'SQLite file has invalid page boundaries');return buffer;}
 async function performUploadValidation(actor,body){object(body,['base64']);const buffer=decodeUpload(body.base64),{root}=await storage();const staging=join(root,'.staging');await secureDirectory(staging);let directory,handle;try{directory=await privateJob(staging,randomUUID());const path=join(directory,'upload.sqlite');handle=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|noFollow,0o600);await handle.writeFile(buffer);await handle.sync();await verifyIdentity(path,handle);await handle.close();handle=null;const result=await inspectInWorker(path,liveVersion(),4000);if(!result.ok)fail(400,'Upload is not a valid standalone SQLite database');audit(actor,'Database upload validated','Read-only preview; no restore applied');return {valid_sqlite:true,...result,size:buffer.length,sha256:createHash('sha256').update(buffer).digest('hex'),apply_available:false,restored:false,staged:false,notice:KEY_NOTICE};}finally{try{await handle?.close();}finally{await cleanup(directory,'upload.sqlite');}}}
 async function validateUpload(actor,body){if(workload.validating)fail(409,'Another upload validation is in progress; retry after it finishes');workload.validating=true;try{return await performUploadValidation(actor,body);}finally{workload.validating=false;}}
 function schedule(){const row=get('SELECT * FROM reference_backup_schedule WHERE id=1');return {enabled:Boolean(row.enabled),interval_hours:row.interval_hours,retention_days:row.retention_days,revision:row.revision,updated_at:row.updated_at,last_run_at:row.last_run_at,last_success_at:row.last_success_at,last_error:row.last_error,retention_mode:'soft_archive_only',timer_installed:typeof ctx.timerInstalled==='function'&&ctx.timerInstalled()===true};}
 function saveSchedule(actor,body){object(body,['revision','enabled','interval_hours','retention_days']);if(body.enabled!==undefined&&typeof body.enabled!=='boolean'||body.interval_hours!==undefined&&(!Number.isSafeInteger(body.interval_hours)||body.interval_hours<1||body.interval_hours>24)||body.retention_days!==undefined&&(!Number.isSafeInteger(body.retention_days)||body.retention_days<0||body.retention_days>36500))fail(400,'Invalid backup schedule value');if(body.enabled&&!available)fail(501,'Scheduled snapshots require a persistent database file');return tx(()=>{const before=schedule();revision(body,before);run('UPDATE reference_backup_schedule SET enabled=?,interval_hours=?,retention_days=?,revision=revision+1,configured_by=?,updated_at=? WHERE id=1',body.enabled===undefined?Number(before.enabled):Number(body.enabled),body.interval_hours??before.interval_hours,body.retention_days??before.retention_days,actor.id,time());audit(actor,'Backup schedule updated','Retention soft-archives only; no backup files purged');return schedule();});}
 async function tick(at=Date.now()){
  if(workload.deleting)return {ran:false,reason:'busy'};
  if(!Number.isSafeInteger(at)||at<0||at>8640000000000000)throw new TypeError('Invalid schedule timestamp');
  const claimed=tx(()=>{const current=get('SELECT * FROM reference_backup_schedule WHERE id=1');if(!current.enabled)return {skip:'disabled'};if(current.last_run_at&&at-Date.parse(current.last_run_at)<current.interval_hours*3600000)return {skip:'not_due'};const actor=get("SELECT id,role,status FROM operators WHERE id=? AND status='active'",current.configured_by);if(!actor||actor.role!=='admin'&&!ctx.hasGrant?.(ctx.projectActor?.(actor),'manage_backups'))return {skip:'configured_operator_unavailable'};run('UPDATE reference_backup_schedule SET last_run_at=?,last_error=NULL WHERE id=1',time(at));return {current,actor};});
  if(claimed.skip)return {ran:false,reason:claimed.skip};
  try{const created=await createSnapshot(claimed.actor,randomUUID(),time(at));const archived=tx(()=>{let count=0;const active=schedule();if(active.enabled&&active.retention_days>0){const cutoff=time(at-active.retention_days*86400000);count=Number(run("UPDATE reference_backups SET archived_at=?,revision=revision+1 WHERE state='ready' AND archived_at IS NULL AND created_at<?",time(at),cutoff).changes);}run('UPDATE reference_backup_schedule SET last_success_at=?,last_error=NULL WHERE id=1',time(at));if(count)audit(claimed.actor,'Old backups soft-archived',`Snapshots archived: ${count}; files retained`);return count;});return {ran:true,success:true,backup:created.data,archived};}catch{run("UPDATE reference_backup_schedule SET last_error='SNAPSHOT_FAILED' WHERE id=1");return {ran:true,success:false,error:'SNAPSHOT_FAILED'};}
 }
 function network(){
  // These trusted context functions are test seams, never request fields. A
  // hardened runtime may prohibit the OS interface query (e.g. AF_NETLINK).
  let interfaces=[],dns=[],interfacesAvailable=true,dnsAvailable=true;
  try{
   const observed=(ctx.observeNetworkInterfaces??networkInterfaces)(),items=[];
   for(const [rawName,addresses]of Object.entries(observed).slice(0,128)){
    const name=rawName.replace(/[^A-Za-z0-9_. :()-]/g,'_').slice(0,80),values=[];
    for(const entry of addresses??[]){const family=isIP(entry.address);if(!family||entry.address.includes('%')||values.length>=64)continue;const cidr=typeof entry.cidr==='string'&&entry.cidr.includes('/')&&isIP(entry.cidr.split('/')[0])===family&&Number(entry.cidr.split('/')[1])>=0&&Number(entry.cidr.split('/')[1])<=(family===4?32:128)?entry.cidr:null;values.push({address:entry.address,family:family===4?'IPv4':'IPv6',netmask:isIP(entry.netmask)===family?entry.netmask:null,cidr,internal:Boolean(entry.internal)});}
    if(values.length)items.push({name,addresses:values});
   }
   interfaces=items;
  }catch{interfacesAvailable=false;}
  try{dns=(ctx.observeDnsServers??getServers)().filter(server=>typeof server==='string'&&(isIP(server)||/^\[[0-9a-f:]+\]:\d{1,5}$/i.test(server)||/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(server))).slice(0,32);}catch{dnsAvailable=false;}
  return {interfaces,dns_servers:dns,interfaces_available:interfacesAvailable,interfaces_error:interfacesAvailable?null:'NETWORK_INTERFACES_UNAVAILABLE',dns_available:dnsAvailable,dns_error:dnsAvailable?null:'DNS_OBSERVATION_UNAVAILABLE',read_only:true,configuration_available:false,observed_at:time(),interfaces_source:'node:os.networkInterfaces',dns_source:'node:dns.getServers'};
 }
 return {
  tick,
  async handle({actor,method,path,body={},query={}}){
   if(typeof path!=='string'||!path.startsWith('/settings/'))return undefined;
   const supported=path==='/settings/network'||path==='/settings/services'||path==='/settings/backups'||path.startsWith('/settings/backups/');if(!supported)return undefined;const key=path==='/settings/network'?'view_network_settings':path==='/settings/services'?'manage_system_services':'manage_backups';if(!ctx.hasGrant?.(actor,key))admin(actor);object(query,[]);method=String(method).toUpperCase();
   if(path==='/settings/network'){if(method==='GET')return {data:network()};fail(501,'Network configuration requires a privileged broker; no changes applied');}
   if(path==='/settings/services'){if(method==='GET')return {data:{application:{version,node_version:process.version,uptime_seconds:Math.floor(process.uptime()),platform:platform(),architecture:arch(),running:true},radius:{status:'not_observed',managed:false},system_power_control:false,observed_at:time()}};fail(501,'System service changes require a privileged broker; no changes applied');}
   if(path==='/settings/backups'&&method==='GET')return {data:{items:all('SELECT * FROM reference_backups ORDER BY created_at DESC,id').map(publicBackup),encrypted_items:encryptedItems(ctx.dbPath),tabs:TABS,capabilities:{create:available,download:available,streaming_download:available,validate_upload:available,restore:false,external_storage:false,scheduling:'tick_hook',soft_archive:true,max_snapshot_bytes:snapshotLimit,max_download_bytes:MAX_DOWNLOAD,max_upload_bytes:MAX_UPLOAD},notice:KEY_NOTICE}};
   if(workload.deleting)fail(409,'Backup deletion is in progress.');
   if(path==='/settings/backups/create'&&method==='POST'){object(body,['request_id']);return createSnapshot(actor,uuid(body.request_id));}
   if(path==='/settings/backups/validate-upload'&&method==='POST')return {data:await validateUpload(actor,body)};
   if(path==='/settings/backups/schedule'){if(method==='GET')return {data:schedule()};if(method==='PATCH')return {data:saveSchedule(actor,body)};return undefined;}
   const action=path.match(/^\/settings\/backups\/([^/]+)\/(download|file|archive|unarchive|sql-export|delete)$/);
   if(action&&action[2]==='delete'){
    if(method!=='POST')fail(405,'Use POST to confirm deletion of one backup.');
    return deleteBackup(actor,action[1],body);
   }
   if(action&&action[2]==='sql-export'){
    if(method!=='POST')fail(405,'Use POST to confirm a private SQL export.');
    object(body,['confirm']);
    if(body.confirm!==true)fail(400,'Confirm the unencrypted SQL archive download.');
    return streamDownload(action[1],actor);
   }
   if(action&&action[2]==='download'&&method==='GET')return {data:await download(action[1])};
   if(action&&action[2]==='file'&&method==='GET')return streamDownload(action[1]);
   if(action&&['archive','unarchive'].includes(action[2])&&method==='POST'){object(body,['revision']);return {data:tx(()=>{const row=snapshotRow(action[1]);revision(body,row);if(row.state!=='ready')fail(409,'Only ready snapshots can be archived');const archive=action[2]==='archive';if(Boolean(row.archived_at)!==archive){run('UPDATE reference_backups SET archived_at=?,revision=revision+1 WHERE id=?',archive?time():null,row.id);audit(actor,archive?'Database snapshot archived':'Database snapshot unarchived','Snapshot file retained');}return publicBackup(snapshotRow(row.id));})};}
   if(method!=='GET')fail(501,'Live restore, purge and external backup storage require a separate authorized worker; no changes applied');
   return undefined;
  }
 };
}


