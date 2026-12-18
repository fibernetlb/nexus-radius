import {DatabaseSync} from 'node:sqlite';
import {isMainThread,workerData} from 'node:worker_threads';
import {protectConnection} from './sql-policy.mjs';
import {createHmac,randomUUID} from 'node:crypto';
import {constants,openSync,closeSync,lstatSync,fstatSync,realpathSync,existsSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {normalizeIp} from './ip.mjs';
import {validRadiusUsername,normalizeRadiusMac} from './radius-identity.mjs';

const DAY=86400000,MAX_BYTES=64*1024*1024,MAX_WAL=4*1024*1024;
const REASONS=new Set(['nas_unregistered','subscriber_unknown','inactive_or_unpaid','mac_binding','time_quota','invalid_request','policy_rejected','backend_error','out_of_order','nas_deleted','credential_mismatch']);
const SOURCES=new Set(['policy_backend','freeradius_post_auth','accounting_backend','coa_sender','node_service','netflow_collector']);
const TRANSPORT=new Set(['ETIMEDOUT','ENETUNREACH','EHOSTUNREACH','ECONNREFUSED','EACCES','EPERM','EADDRINUSE','ERR_SOCKET_BAD_PORT','UNKNOWN']);
const PACKETS=new Set(['Start','Interim-Update','Stop','Accounting-On','Accounting-Off','unknown']);
const METHODS=new Set(['PAP','CHAP','MS-CHAP','EAP','unknown']);
const ID=/^[A-Za-z0-9_-]{1,128}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value));
const codes={};
const add=(code,category,type,severity,outcome,message)=>{codes[code]=Object.freeze({category,type,severity,outcome,message});};
add('AUTH_POLICY_ALLOWED','authentication','policy','info','accepted','Subscriber policy lookup allowed access. Credential verification is performed by FreeRADIUS.');
add('AUTH_POLICY_REJECTED','authentication','policy','warning','rejected','Subscriber policy lookup rejected access.');
add('AUTH_POLICY_ERROR','authentication','policy','error','failed','Subscriber policy lookup could not be completed.');
for(const [name,outcome,severity]of[['ACCEPT','accepted','info'],['REJECT','rejected','warning'],['CHALLENGE','challenge','info']])add('AUTH_ACCESS_'+name,'authentication','reply',severity,outcome,'FreeRADIUS reported Access-'+name[0]+name.slice(1).toLowerCase()+'.');
add('AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH','authentication','reply','warning','rejected','Authentication rejected: password verification failed.');
for(const [type,label]of[['start','Start'],['interim','Interim-Update'],['stop','Stop'],['on','Accounting-On'],['off','Accounting-Off']])add('ACCT_'+type.toUpperCase()+'_ACCEPTED','accounting',type,'info','accepted','Accounting '+label+' was accepted.');
add('ACCT_REPLAY_IGNORED','accounting','state','info','ignored','Out-of-order or already ended accounting state was ignored.');
add('ACCT_REJECTED','accounting','service','warning','rejected','Accounting request was rejected.');
add('ACCT_ERROR','accounting','service','error','unconfirmed','Accounting processing could not be confirmed; stored state may already have changed.');
for(const family of['COA','DISCONNECT']){
 const label=family==='COA'?'CoA':'Disconnect';
 add(family+'_ATTEMPT','coa','attempt','info','attempted',label+' request attempt started.');
 add(family+'_ACK','coa','result','info','acknowledged','NAS authenticated '+label+' acknowledgement was received.');
 add(family+'_NAK','coa','result','warning','rejected','NAS authenticated '+label+' rejection was received.');
 add(family+'_TIMEOUT','coa','result','warning','failed','No authenticated '+label+' response arrived before the deadline.');
 add(family+'_TRANSPORT_ERROR','coa','result','error','failed',label+' transport could not complete.');
 add(family+'_REQUEST_INVALID','coa','result','error','failed',label+' request could not be constructed or started.');
}
for(const [code,severity,message]of[
 ['SERVICE_STARTED','info','RADIUS application listener started.'],['SERVICE_STOPPING','info','RADIUS application is stopping.'],
 ['LISTENER_FAILED','error','An application listener failed.'],['POLICY_RECONCILE_FAILED','error','Session policy reconciliation failed.'],
 ['RADIUS_HTTP_UNAUTHORIZED','warning','An internal RADIUS API request failed authentication.'],['RADIUS_HTTP_BAD_REQUEST','warning','An internal RADIUS API request was invalid.'],
 ['POST_AUTH_CAPTURE_FAILED','warning','A terminal authentication reply could not be added to per-user reply history.'],
 ['FLOW_DECODE_FAILED','warning','A flow datagram could not be decoded.'],['FLOW_INGEST_FAILED','warning','Decoded flow measurements could not be ingested.'],
 ['FLOW_EXPORTER_UNREGISTERED','warning','A datagram from an unregistered flow exporter was ignored.'],['FLOW_PROTOCOL_WARNING','warning','The collector reported unsupported or incomplete flow evidence.'],
 ['FLOW_SOCKET_FAILED','error','The flow collector socket failed.']])add(code,'system',code.startsWith('FLOW_')?'collector':'service',severity,severity==='info'?'info':severity==='warning'?'warning':'failed',message);
export const RADIUS_EVENT_CODES=Object.freeze(codes);
export const RADIUS_LOG_FILTERS=Object.freeze({categories:['all','authentication','accounting','coa','system'],outcomes:['accepted','rejected','ignored','attempted','acknowledged','failed','warning','info','challenge','observed','unconfirmed'],severities:['info','warning','error']});

function details(input={}){
 if(!plain(input))throw new TypeError('Invalid event details');const out={};
 const numeric={http_status:[100,599],duration_ms:[0,60000],attempt:[0,1000000],error_cause:[0,4294967295]};
 for(const [key,value]of Object.entries(input)){
  if(numeric[key]){const[min,max]=numeric[key];if(!Number.isSafeInteger(value)||value<min||value>max)throw new TypeError('Invalid event number');out[key]=value;}
  else if(key==='source'&&SOURCES.has(value)||key==='reason'&&REASONS.has(value)||key==='transport_error'&&TRANSPORT.has(value)||key==='packet_type'&&PACKETS.has(value)||key==='auth_method'&&METHODS.has(value))out[key]=value;
  else if(['duplicate','applied','nas_deleted'].includes(key)&&typeof value==='boolean')out[key]=value;
  else if(['session_id','action_id'].includes(key)&&typeof value==='string'&&ID.test(value))out[key]=value;
  else if(key==='mac_address'&&typeof value==='string'&&/^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/.test(value)&&normalizeRadiusMac(value)===value)out[key]=value;
  else if(key==='reported_at'&&typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value)out[key]=value;
  else throw new TypeError('Unsupported event detail');
 }
 if(Buffer.byteLength(JSON.stringify(out))>512)throw new TypeError('Event details exceed the bound');return out;
}
const safeText=(value,max)=>typeof value==='string'&&value.length<=max&&!/[\u0000-\u001f\u007f]/.test(value);
function privateFile(path,{required=false}={}){
 let row;try{row=lstatSync(path);}catch(error){if(error.code==='ENOENT'&&!required)return null;throw error;}
 if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1||process.platform!=='win32'&&(row.uid!==process.getuid()||(row.mode&0o777)!==0o600))throw new Error('Unsafe operational store file');return row;
}
function openPrivate(path){
 const parent=dirname(path),row=lstatSync(parent);if(!row.isDirectory()||row.isSymbolicLink()||realpathSync(parent)!==parent||process.platform!=='win32'&&(row.uid!==process.getuid()||(row.mode&0o022)))throw new Error('Unsafe operational store directory');
 for(const suffix of['','-wal','-shm'])privateFile(path+suffix);
 if(!existsSync(path)){const fd=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW||0),0o600);try{const opened=fstatSync(fd);if(!opened.isFile()||opened.nlink!==1)throw new Error('Unsafe operational store descriptor');}finally{closeSync(fd);}}
 const before=privateFile(path,{required:true}),db=new DatabaseSync(path);
 try{const after=privateFile(path,{required:true});if(before.dev!==after.dev||before.ino!==after.ino)throw new Error('Operational store changed during open');return db;}catch(error){db.close();throw error;}
}

// Stamp, validate and fingerprint at receipt. Only the validated event crosses
// the worker boundary. The server's encryption key stays with the producer.
export function prepareRadiusEvent(input,key,stamp=()=>new Date().toISOString()){
 try{
   if(!plain(input)||Object.keys(input).some(name=>!['code','user_id','username','unknown_username','nas_id','nas_name','nas_ip','details'].includes(name))||!Object.hasOwn(codes,input.code))return null;
   const event={id:randomUUID(),event_at:stamp(),received_at:stamp(),...codes[input.code],code:input.code,user_id:null,username:null,username_fingerprint:null,nas_id:null,nas_name:null,nas_ip:null,details:details(input.details)};
   for(const name of['user_id','nas_id'])if(input[name]!==undefined&&input[name]!==null){if(typeof input[name]!=='string'||!ID.test(input[name]))return null;event[name]=input[name];}
   if(input.username!==undefined&&input.username!==null){if(!event.user_id||!safeText(input.username,64))return null;event.username=input.username;}
   if(input.unknown_username!==undefined&&input.unknown_username!==null){if(event.user_id||!validRadiusUsername(input.unknown_username))return null;event.username=input.unknown_username;event.username_fingerprint=createHmac('sha256',Buffer.from(key,'hex')).update('radius-operational-unknown-name-v1\0').update(input.unknown_username).digest('hex');}
   if(input.nas_name!==undefined&&input.nas_name!==null){if(!event.nas_id||!safeText(input.nas_name,160))return null;event.nas_name=input.nas_name;}
   if(input.nas_ip!==undefined&&input.nas_ip!==null)event.nas_ip=normalizeIp(input.nas_ip);
   return Buffer.byteLength(JSON.stringify(event))<=2048?event:null;
 }catch{return null;}
}

export function createRadiusEvents({enabled=false,path=':memory:',key,now=()=>Date.now(),maxRows=200000,maxBytes=MAX_BYTES,queueLimit=2048,batchSize=100,autoStart=true,writeBatch}={}){
 const fromOwner=!isMainThread&&workerData?.kind==='radius-log';
 let db=null,timer=null,closed=false,available=false,lastError=null,queue=[],dropped=0,persistedDropped=0,pruned=0,startedAt=null,lastFlush=null,unclean=0,nextMaintenance=now()+60000;
 // This sidecar has a single writer. Rebuild from durable rows on every open
 // and advance the count and retention cursor only after successful writes.
 let stored=0,interimFrom='',expire,removeOldest;
 const pathName=path===':memory:'?path:resolve(path);
 const limits={retention_days:7,interim_retention_hours:24,max_rows:maxRows,max_database_bytes:maxBytes,wal_pressure_threshold_bytes:MAX_WAL,write_batch_limit:batchSize,prune_batch_limit:1000,queue_limit:queueLimit};
 const stamp=()=>new Date(now()).toISOString();
 const invalid=()=>{dropped++;return false;};
 if(enabled)try{
  if((!fromOwner&&!/^[a-f0-9]{64}$/i.test(key??''))||!Number.isSafeInteger(maxRows)||maxRows<1||maxRows>200000||!Number.isSafeInteger(maxBytes)||maxBytes<65536||maxBytes>MAX_BYTES||!Number.isSafeInteger(queueLimit)||queueLimit<1||queueLimit>2048||!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>100)throw new Error('Invalid operational store configuration');
  db=pathName===':memory:'?new DatabaseSync(':memory:'):openPrivate(pathName);
  const version=db.prepare('PRAGMA user_version').get().user_version;if(version>1)throw new Error('Operational store schema is newer');
  const objects=db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
  if(version===0&&objects.length||version===1&&(objects.some(row=>row.type==='trigger'||row.type==='view')||JSON.stringify(objects.filter(row=>row.type==='table').map(row=>row.name).sort())!==JSON.stringify(['radius_events','radius_log_state'])))throw new Error('Unexpected operational store schema');
  if(db.prepare('PRAGMA page_size').get().page_size!==4096||db.prepare('PRAGMA page_count').get().page_count*4096>maxBytes||pathName!==':memory:'&&privateFile(pathName,{required:true}).size>maxBytes)throw new Error('Operational store exceeds its size or page format limit');
  db.exec(`PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5; PRAGMA wal_autocheckpoint=128; PRAGMA journal_size_limit=1048576; PRAGMA max_page_count=${Math.floor(maxBytes/4096)};`);
  if(db.prepare('PRAGMA page_count').get().page_count>Math.floor(maxBytes/4096))throw new Error('Operational store exceeds its size limit');
  if(version===0)db.exec(`BEGIN;CREATE TABLE radius_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,event_at TEXT NOT NULL,received_at TEXT NOT NULL,category TEXT NOT NULL,type TEXT NOT NULL,code TEXT NOT NULL,severity TEXT NOT NULL,outcome TEXT NOT NULL,user_id TEXT,username TEXT,username_fingerprint TEXT,nas_id TEXT,nas_name TEXT,nas_ip TEXT,details_json TEXT NOT NULL CHECK(json_valid(details_json)));
   CREATE INDEX radius_events_time ON radius_events(event_at,seq);CREATE INDEX radius_events_category ON radius_events(category,event_at,seq);CREATE INDEX radius_events_nas ON radius_events(nas_id,event_at,seq);CREATE INDEX radius_events_user ON radius_events(user_id,event_at,seq);CREATE TABLE radius_log_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);PRAGMA user_version=1;COMMIT;`);
  protectConnection(db,{events:true});
  stored=db.prepare('SELECT COUNT(*) n FROM radius_events').get().n;
  // The two time ranges are disjoint. Preserve insertion order even when the
  // clock moves backwards, without scanning the table on every 250 ms flush.
  expire=db.prepare(`DELETE FROM radius_events WHERE seq IN(
   SELECT seq FROM radius_events INDEXED BY radius_events_time WHERE event_at<?
   UNION ALL
   SELECT seq FROM radius_events INDEXED BY radius_events_time WHERE event_at>=? AND event_at<?
    AND category='accounting' AND type='interim'
   ORDER BY seq LIMIT ?)`);
  removeOldest=db.prepare('DELETE FROM radius_events WHERE seq IN(SELECT seq FROM radius_events ORDER BY seq LIMIT ?)');
  const state=name=>db.prepare('SELECT value FROM radius_log_state WHERE key=?').get(name)?.value;
  startedAt=state('capture_started_at')??stamp();persistedDropped=Number(state('dropped_events')??0);pruned=Number(state('pruned_events')??0);unclean=Number(state('unclean_shutdowns')??0)+(state('clean_shutdown')==='0'?1:0);
  for(const[name,value]of[['capture_started_at',startedAt],['clean_shutdown','0'],['unclean_shutdowns',String(unclean)]])db.prepare('INSERT OR REPLACE INTO radius_log_state VALUES(?,?)').run(name,value);
  if(pathName!==':memory:')for(const suffix of['','-wal','-shm'])privateFile(pathName+suffix);
  available=true;
 }catch{lastError='STORE_UNAVAILABLE';try{db?.close();}catch{}db=null;}
 function enqueue(input){
  if(!enabled||closed)return false;
  if(!available||queue.length>=queueLimit)return invalid();
  const event=fromOwner?input:prepareRadiusEvent(input,key,stamp);
  if(!event)return invalid();
  queue.push(event);return true;
 }
 function noteDrops(count){if(Number.isSafeInteger(count)&&count>0)dropped+=count;}
 function persistState(nextPruned=pruned){const total=persistedDropped+dropped;for(const[name,value]of[['dropped_events',total],['pruned_events',nextPruned]])db.prepare('INSERT OR REPLACE INTO radius_log_state VALUES(?,?)').run(name,String(value));return total;}
 function trimOldest(count){return count>0?Number(removeOldest.run(count).changes):0;}
 function pruneRows(limit){
  const time=now(),cutoff=new Date(time-7*DAY).toISOString(),interim=new Date(time-DAY).toISOString();
  const expired=Number(expire.run(cutoff,interimFrom>cutoff?interimFrom:cutoff,interim,limit).changes);
  // A full batch can leave eligible records behind. Repeat the window until
  // it is exhausted. The seven-day check never skips earlier timestamps.
  const next=expired<limit?interim:interimFrom;
  return {removed:expired+trimOldest(Math.min(limit,stored-expired-maxRows)),next};
 }
 function prune(limit=1000){
  if(!db||!available||closed||!Number.isSafeInteger(limit)||limit<1||limit>10000)return 0;
  db.exec('BEGIN IMMEDIATE');
  try{
   const {removed,next}=pruneRows(limit);
   db.exec('COMMIT');
   stored-=removed;pruned+=removed;interimFrom=next;return removed;
  }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
 }
 function flush(maxBatch=batchSize){
  if(!db||!available||closed)return false;
  if(!queue.length&&!dropped&&now()<nextMaintenance)return true;
  try{
   if(pathName!==':memory:'){
    for(const suffix of['','-wal','-shm'])privateFile(pathName+suffix);
    if((privateFile(pathName+'-wal')?.size??0)>MAX_WAL){db.exec('PRAGMA wal_checkpoint(TRUNCATE)');if((privateFile(pathName+'-wal')?.size??0)>MAX_WAL){dropped+=queue.length;queue=[];lastError='WAL_BUSY';return false;}}
   }
   db.exec('BEGIN IMMEDIATE');const batch=queue.splice(0,Math.min(maxBatch,batchSize));
   try{
    let {removed,next}=pruneRows(1000);
    removed+=trimOldest(stored-removed+batch.length-maxRows);
    const insert=db.prepare('INSERT INTO radius_events(id,event_at,received_at,category,type,code,severity,outcome,user_id,username,username_fingerprint,nas_id,nas_name,nas_ip,details_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    writeBatch?.(batch);
    for(const event of batch){
     insert.run(event.id,event.event_at,event.received_at,event.category,event.type,event.code,event.severity,event.outcome,event.user_id,event.username,event.username_fingerprint,event.nas_id,event.nas_name,event.nas_ip,JSON.stringify(event.details));
     // Queued observations can predate the last sweep after a clock change.
     if(event.type==='interim'&&event.event_at<next)next=event.event_at;
    }
    removed+=trimOldest(stored-removed+batch.length-maxRows);
    const totalDropped=persistState(pruned+removed);db.exec('COMMIT');
    stored+=batch.length-removed;interimFrom=next;
    persistedDropped=totalDropped;dropped=0;pruned+=removed;lastFlush=stamp();lastError=null;nextMaintenance=now()+60000;
    if(pathName!==':memory:'&&(privateFile(pathName+'-wal')?.size??0)>MAX_WAL){try{db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}catch{}if((privateFile(pathName+'-wal')?.size??0)>MAX_WAL)lastError='WAL_BUSY';}
    return true;
   }catch(error){if(db.isTransaction)db.exec('ROLLBACK');dropped+=batch.length;lastError='WRITE_FAILED';if(error?.errcode===13)try{const removed=trimOldest(1000);stored-=removed;pruned+=removed;}catch{}return false;}
  }catch{lastError='STORE_UNAVAILABLE';dropped+=queue.length;queue=[];return false;}
 }
 function coverage(){
  let count=0,oldest=null,newest=null;
  if(db&&available)try{const row=db.prepare('SELECT (SELECT MIN(event_at) FROM radius_events) oldest,(SELECT MAX(event_at) FROM radius_events) newest').get();count=stored;oldest=row.oldest;newest=row.newest;}catch{available=false;lastError='STORE_UNAVAILABLE';}
  let walBytes=0;try{if(pathName!==':memory:')walBytes=privateFile(pathName+'-wal')?.size??0;}catch{}
  return {source:'application_events',enabled,available,capture_started_at:startedAt,oldest_event_at:oldest,newest_event_at:newest,...limits,wal_bytes:walBytes,stored_events:count,queued_events:queue.length,dropped_events:persistedDropped+dropped,pruned_events:pruned,unclean_shutdowns:unclean,last_flush_at:lastFlush,error_code:lastError,partial:true,historical_backfill:false,counter_basis:'Persisted sidecar counters plus current process; an abrupt stop may lose queued observations.',wal_basis:'A bounded write/prune batch may exceed the pressure threshold. Checkpoint and backpressure pause subsequent writes while a reader prevents truncation.'};
 }
 function query(filters={},{exporting=false}={}){
  const cov=coverage(),at=stamp(),from=filters.from??new Date(now()-DAY).toISOString(),to=filters.to??at,limit=exporting?10000:filters.page_size??50,page=filters.page??1;
  if(!db||!available)return{items:[],total:0,page,page_size:limit,snapshot:0,from,to,generated_at:at,coverage:cov,nas_options:[],truncated:false,limit};
  const snapshot=filters.snapshot??db.prepare('SELECT COALESCE(MAX(seq),0) n FROM radius_events').get().n,clauses=['seq<=?','event_at>=?','event_at<=?',"NOT(category='accounting' AND type='interim' AND event_at<?)"],args=[snapshot,from,to,new Date(now()-DAY).toISOString()];
  for(const name of['category','outcome','severity','nas_id'])if(filters[name]&&filters[name]!=='all'){clauses.push(name+'=?');args.push(filters[name]);}
  if(filters.user){clauses.push('(user_id=? OR username=?)');args.push(filters.user,filters.user);}
  if(filters.q){const pattern='%'+filters.q.replace(/[\\%_]/g,character=>'\\'+character)+'%',matched=Object.entries(codes).filter(([code,value])=>[code,value.type,value.message].some(text=>text.toLowerCase().includes(filters.q.toLowerCase()))).map(([code])=>code);clauses.push("(username LIKE ? ESCAPE '\\' OR nas_name LIKE ? ESCAPE '\\' OR nas_ip LIKE ? ESCAPE '\\' OR code LIKE ? ESCAPE '\\' OR json_extract(details_json,'$.mac_address') LIKE ? ESCAPE '\\'"+(matched.length?' OR code IN('+matched.map(()=>'?').join(',')+')':'')+')');args.push(pattern,pattern,pattern,pattern,pattern,...matched);}
  const where=clauses.join(' AND '),total=db.prepare('SELECT COUNT(*) n FROM radius_events WHERE '+where).get(...args).n;
  const rows=db.prepare('SELECT * FROM radius_events WHERE '+where+' ORDER BY seq DESC LIMIT ? OFFSET ?').all(...args,limit,exporting?0:(page-1)*limit);
  const items=rows.map(row=>{const fixed=codes[row.code];if(!fixed||['category','type','severity','outcome'].some(key=>row[key]!==fixed[key])||!ID.test(row.id)||!(row.username===null||(row.user_id?safeText(row.username,64):validRadiusUsername(row.username)))||!safeText(row.nas_name??'',160)||row.nas_ip!==null&&normalizeIp(row.nas_ip)!==row.nas_ip)throw new Error('Operational event data is invalid');const typed=details(JSON.parse(row.details_json));return{id:row.id,event_at:row.event_at,received_at:row.received_at,category:fixed.category,type:fixed.type,code:row.code,message:fixed.message,severity:fixed.severity,outcome:fixed.outcome,user_id:row.user_id,username:row.username,nas_id:row.nas_id,nas_name:row.nas_name,nas_ip:row.nas_ip,mac_address:typed.mac_address??null,details:typed};});
  const options=db.prepare('SELECT nas_id id,MAX(nas_name) name,MAX(nas_ip) ip FROM radius_events WHERE nas_id IS NOT NULL GROUP BY nas_id ORDER BY name LIMIT 1000').all().map(row=>({...row}));
  return{items,total,page,page_size:limit,snapshot,from,to,generated_at:at,coverage:cov,nas_options:options,truncated:exporting&&total>limit,limit};
 }
 function close(){if(closed)return;clearInterval(timer);for(let attempts=0;queue.length&&attempts<Math.ceil(queueLimit/batchSize);attempts++)if(!flush())break;dropped+=queue.length;queue=[];try{if(db){persistState();db.prepare('INSERT OR REPLACE INTO radius_log_state VALUES(?,?)').run('clean_shutdown','1');db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}}catch{}finally{try{db?.close();}catch{}closed=true;}}
 if(enabled&&available&&autoStart){timer=setInterval(()=>flush(),250);timer.unref();}
 return{enqueue,flush,query,coverage,close,prune,filters:RADIUS_LOG_FILTERS,...(fromOwner?{noteDrops,pending:()=>queue.length}:{})};
}

export function coaEventCode(disconnect,result,{constructionFailure=false}={}){
 const family=disconnect?'DISCONNECT':'COA',detail=typeof result?.detail==='string'?result.detail:'';
 if(constructionFailure)return{code:family+'_REQUEST_INVALID',details:{applied:false}};
 if(result?.ok===true)return{code:family+'_ACK',details:{}};
 const cause=detail.match(/^(?:CoA|Disconnect) rejected(?: \(Error-Cause (\d{1,10})\))?$/);
 if(cause)return{code:family+'_NAK',details:cause[1]&&Number(cause[1])<=4294967295?{error_cause:Number(cause[1])}:{}};
 if(/^No authenticated (?:CoA|Disconnect) response within \d{1,5} ms$/.test(detail))return{code:family+'_TIMEOUT',details:{}};
 const transport=detail.match(/^CoA (?:transport error|send failed|connection failed) \(([A-Z][A-Z0-9_]{0,40})\)$/);
 if(transport)return{code:family+'_TRANSPORT_ERROR',details:{transport_error:TRANSPORT.has(transport[1])?transport[1]:'UNKNOWN'}};
 return{code:family+'_REQUEST_INVALID',details:{...(constructionFailure?{applied:false}:{})}};
}
