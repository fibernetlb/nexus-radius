import {createHmac} from 'node:crypto';
import {normalizeIp} from './ip.mjs';

export const REFERENCE_AUTH_LOG_SCHEMA=`
CREATE TABLE reference_auth_reply_events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
 subscriber_id TEXT REFERENCES subscribers(id),nas_id TEXT NOT NULL REFERENCES nas(id),nas_ip TEXT NOT NULL,
 username TEXT,username_fingerprint TEXT CHECK(username_fingerprint IS NULL OR length(username_fingerprint)=64),
 reply_code TEXT NOT NULL CHECK(reply_code IN ('Access-Accept','Access-Reject','Access-Challenge')),
 event_at TEXT NOT NULL,dedup_key TEXT UNIQUE CHECK(dedup_key IS NULL OR length(dedup_key)=64),payload_hmac TEXT NOT NULL CHECK(length(payload_hmac)=64),
 CHECK((subscriber_id IS NOT NULL AND username IS NOT NULL AND username_fingerprint IS NULL) OR (subscriber_id IS NULL AND username IS NULL AND username_fingerprint IS NOT NULL))
);
CREATE INDEX reference_auth_reply_subscriber ON reference_auth_reply_events(subscriber_id,event_at DESC,seq DESC);
CREATE INDEX reference_auth_reply_unknown ON reference_auth_reply_events(seq DESC) WHERE subscriber_id IS NULL;
CREATE INDEX reference_auth_reply_age ON reference_auth_reply_events(event_at,seq);
CREATE TRIGGER reference_auth_reply_immutable_update BEFORE UPDATE ON reference_auth_reply_events BEGIN SELECT RAISE(ABORT,'Authentication reply facts are immutable'); END;
`;

const REPLIES=new Set(['Access-Accept','Access-Reject','Access-Challenge']);
const ID=/^[A-Za-z0-9_-]{1,128}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value));
const LIMIT=1000,RETENTION_DAYS=30,RETENTION_MS=RETENTION_DAYS*86400000;

export function createReferenceAuthLog(ctx){
 const {db,tx,check,service}=ctx;
 if(typeof ctx.operationKey!=='string'||!/^[a-f0-9]{64}$/i.test(ctx.operationKey))throw new Error('Authentication reply logging requires a valid operation key');
 if(typeof ctx.randomId!=='function')throw new Error('Authentication reply logging requires an ID generator');
 const key=Buffer.from(ctx.operationKey,'hex'),now=ctx.now??(()=>Date.now());
 const get=ctx.get??((sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;});
 const all=ctx.all??((sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})));
 const run=ctx.run??((sql,...args)=>db.prepare(sql).run(...args));
 const fail=(status,message)=>{if(ctx.fail)return ctx.fail(status,message);throw Object.assign(new Error(message),{status});};
 const fingerprint=(domain,data)=>createHmac('sha256',key).update(domain+'\0').update(JSON.stringify(data)).digest('hex');
 function window(){const time=now();if(!Number.isSafeInteger(time)||time<0||time>8640000000000000)throw new Error('Authentication reply logger clock is invalid');return{event_at:new Date(time).toISOString(),cutoff:new Date(time-RETENTION_MS).toISOString()};}
 function prune(limit=10000){
  if(!Number.isSafeInteger(limit)||limit<1||limit>10000)fail(400,'Authentication reply cleanup limit must be an integer between 1 and 10,000');
  const {cutoff}=window();return tx(()=>{
   const result=run('DELETE FROM reference_auth_reply_events WHERE seq IN(SELECT seq FROM reference_auth_reply_events WHERE event_at<? ORDER BY event_at,seq LIMIT ?)',cutoff,limit);
   return{deleted:Number(result.changes),limit,has_more:!!get('SELECT seq FROM reference_auth_reply_events WHERE event_at<? ORDER BY event_at,seq LIMIT 1',cutoff),retention_days:RETENTION_DAYS,retention_basis:'server_received_at',cutoff};
  });
 }
 function recordReply(data){
  if(!plain(data)||Object.keys(data).some(name=>!['nas_ip','username','reply_code','event_id'].includes(name)))fail(400,'Supply only NAS IP, username, final reply code and optional event ID');
  if(typeof data.nas_ip!=='string'||data.nas_ip.length>64)fail(400,'A numeric registered NAS IP is required');
  let nasIp;try{nasIp=normalizeIp(data.nas_ip);}catch{fail(400,'A numeric registered NAS IP is required');}
  if(typeof data.username!=='string'||!data.username.length||Buffer.byteLength(data.username)>253||Buffer.from(data.username,'utf8').toString('utf8')!==data.username||/[\u0000-\u001f\u007f]/.test(data.username))fail(400,'A bounded printable UTF-8 username is required');
  if(!REPLIES.has(data.reply_code))fail(400,'Only final Access-Accept, Access-Reject or Access-Challenge replies can be recorded');
  if(data.event_id!==undefined&&(typeof data.event_id!=='string'||!/^[-A-Za-z0-9._:]{1,128}$/.test(data.event_id)))fail(400,'The optional event ID must contain at most 128 safe characters');
  const {event_at:eventAt,cutoff}=window();
  return tx(()=>{
   const nas=get(`SELECT id FROM nas WHERE ip=? ${ctx.activeNasSession?'AND deleted_at IS NULL':''}`,nasIp);if(!nas)fail(403,'Authentication reply NAS is not registered');
   const dedupKey=data.event_id===undefined?null:fingerprint('nexus-reference-auth-reply-id-v1',[nas.id,data.event_id]);
   const payloadHmac=fingerprint('nexus-reference-auth-reply-payload-v1',[nas.id,nasIp,data.username,data.reply_code]);
   if(dedupKey){const previous=get('SELECT id,subscriber_id,reply_code,event_at,payload_hmac FROM reference_auth_reply_events WHERE dedup_key=?',dedupKey);if(previous&&previous.event_at>=cutoff){if(previous.payload_hmac!==payloadHmac)fail(409,'This authentication reply event ID was already used for a different event');return{recorded:false,deduplicated:true,id:previous.id,subscriber_id:previous.subscriber_id,reply_code:previous.reply_code,event_at:previous.event_at};}if(previous)run('DELETE FROM reference_auth_reply_events WHERE id=?',previous.id);}
   // Keep the NAS spelling for CoA only after a unique account match. An
   // unrecognised name is never persisted in plaintext or as an unkeyed hash.
   const sub=get('SELECT id,username FROM subscribers WHERE id=(SELECT min(id) FROM subscribers WHERE username=? COLLATE NOCASE HAVING count(*)=1)',data.username),id=ctx.randomId();
   run('INSERT INTO reference_auth_reply_events(id,subscriber_id,nas_id,nas_ip,username,username_fingerprint,reply_code,event_at,dedup_key,payload_hmac) VALUES(?,?,?,?,?,?,?,?,?,?)',id,sub?.id??null,nas.id,nasIp,sub?data.username:null,sub?null:fingerprint('nexus-reference-auth-reply-unknown-user-v1',data.username),data.reply_code,eventAt,dedupKey,payloadHmac);
   if(sub)run('DELETE FROM reference_auth_reply_events WHERE seq IN(SELECT seq FROM reference_auth_reply_events WHERE subscriber_id=? AND event_at<? ORDER BY event_at,seq LIMIT 1000)',sub.id,cutoff);
   else run('DELETE FROM reference_auth_reply_events WHERE seq IN(SELECT seq FROM reference_auth_reply_events WHERE subscriber_id IS NULL AND event_at<? ORDER BY event_at,seq LIMIT 1000)',cutoff);
   if(sub)run('DELETE FROM reference_auth_reply_events WHERE subscriber_id=? AND seq NOT IN(SELECT seq FROM reference_auth_reply_events WHERE subscriber_id=? ORDER BY seq DESC LIMIT ?)',sub.id,sub.id,LIMIT);
   else run('DELETE FROM reference_auth_reply_events WHERE subscriber_id IS NULL AND seq NOT IN(SELECT seq FROM reference_auth_reply_events WHERE subscriber_id IS NULL ORDER BY seq DESC LIMIT ?)',LIMIT);
   return{recorded:true,deduplicated:false,id,subscriber_id:sub?.id??null,reply_code:data.reply_code,event_at:eventAt};
  });
 }
 function recordPostAuth(data){
  if(!plain(data)||Object.keys(data).some(name=>!['nas_ip','username_hex','reply_code','event_id'].includes(name)))fail(400,'Unsupported post-authentication transport field');
  if(typeof data.username_hex!=='string'||!/^(?:[a-f0-9]{2}){1,253}$/i.test(data.username_hex))fail(400,'A bounded hexadecimal username is required');
  let username;try{username=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.from(data.username_hex,'hex'));}catch{fail(400,'The authentication username is not valid UTF-8');}
  return recordReply({nas_ip:data.nas_ip,username,reply_code:data.reply_code,...(data.event_id===undefined?{}:{event_id:data.event_id})});
 }
 function actorNow(actor,subscriberId){
  check(actor);
  const op=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);
  if(!op||op.status!=='active'||!['admin','reseller'].includes(op.role)||op.role!==actor.role||op.role==='reseller'&&op.reseller_id!==actor.reseller_id)fail(401,'Sign in to continue');
  if(op.role==='reseller'&&get('SELECT status FROM resellers WHERE id=?',op.reseller_id)?.status!=='active')fail(401,'Sign in to continue');
  const table=get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'"),link=table&&get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',op.id);
  if(link){
   if(typeof service?.authorizeApi!=='function')fail(403,'Readonly authentication logs require current central view permissions');
   const current=service.authorizeApi(actor,'GET',`/api/reference/users/${subscriberId}/logs/authentication-replies`);
   if(!current||current.id!==op.id||current.role!==op.role||current.reseller_id!==op.reseller_id||current.read_only!==true||!Array.isArray(current.permissions)||!current.permissions.includes('view_users')||!current.permissions.includes('view_logs'))fail(403,'This account does not have permission to view authentication reply logs');
  }else if(actor.read_only===true)fail(401,'The readonly access profile changed; sign in again');
  return op;
 }
 function integer(value,label,min,max){if(typeof value==='string'&&/^\d{1,10}$/.test(value))value=Number(value);if(!Number.isSafeInteger(value)||value<min||value>max)fail(400,`${label} is outside its supported range`);return value;}
 function utc(value,end=false){
  if(typeof value!=='string'||value.length>24)fail(400,'Use UTC dates or UTC ISO timestamps for authentication log filters');
  let source=value;if(/^\d{4}-\d{2}-\d{2}$/.test(value))source=value+(end?'T23:59:59.999Z':'T00:00:00.000Z');
  else if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value))source=value.slice(0,-1)+'.000Z';
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(source)||!Number.isFinite(Date.parse(source))||new Date(source).toISOString()!==source)fail(400,'Use valid UTC dates or UTC ISO timestamps for authentication log filters');return source;
 }
 function list(actor,subscriberId,query={}){
  if(typeof subscriberId!=='string'||!ID.test(subscriberId))fail(400,'A valid user ID is required');
  const op=actorNow(actor,subscriberId),sub=get(`SELECT id FROM subscribers WHERE id=?${op.role==='admin'?'':' AND reseller_id=?'}`,subscriberId,...(op.role==='admin'?[]:[op.reseller_id]));if(!sub)fail(404,'User not found');
  if(query instanceof URLSearchParams){const names=[...query.keys()];if(new Set(names).size!==names.length)fail(400,'Authentication log filters cannot repeat');query=Object.fromEntries(query);}
  if(!plain(query)||Object.keys(query).some(name=>!['from','to','page','page_size'].includes(name)))fail(400,'Unsupported authentication log filter');
  const page=integer(query.page??1,'Page',1,1000000),pageSize=integer(query.page_size??30,'Page size',1,100),requestedFrom=query.from===undefined?null:utc(query.from),requestedTo=query.to===undefined?null:utc(query.to,true);
  if(requestedFrom&&requestedTo&&requestedFrom>requestedTo)fail(400,'The authentication log start must not follow its end');
  const {cutoff,event_at:generatedAt}=window(),from=requestedFrom&&requestedFrom>cutoff?requestedFrom:cutoff,to=requestedTo&&requestedTo<generatedAt?requestedTo:generatedAt;
  const args=[sub.id,from,to],where=['e.subscriber_id=?','e.event_at>=?','e.event_at<=?'];
  const condition=where.join(' AND '),total=get(`SELECT COUNT(*) n FROM reference_auth_reply_events e WHERE ${condition}`,...args).n;
  const items=all(`SELECT e.id,e.subscriber_id,e.username,e.nas_id,e.nas_ip,n.name nas_name,e.reply_code,e.event_at FROM reference_auth_reply_events e JOIN nas n ON n.id=e.nas_id WHERE ${condition} ORDER BY e.event_at DESC,e.seq DESC LIMIT ? OFFSET ?`,...args,pageSize,(page-1)*pageSize);
  return{items,total,page,page_size:pageSize,from,to,requested_from:requestedFrom,requested_to:requestedTo,range_empty:from>to,timezone:'UTC',retention_per_subscriber:LIMIT,retention_days:RETENTION_DAYS,retention_basis:'server_received_at',retention_window:{from:cutoff,to:generatedAt},evidence:'freeradius_post_auth',historical_backfill:false};
 }
 function handle({actor,method,path,query={}}){
  const match=typeof path==='string'&&path.length<=512&&path.match(/^\/users\/([^/]+)\/logs\/authentication-replies$/);if(!match)return undefined;
  if(method!=='GET')fail(405,'Use GET to read authentication reply logs');
  let id;try{id=decodeURIComponent(match[1]);}catch{fail(400,'Invalid user ID encoding');}return{data:list(actor,id,query)};
 }
 return{recordReply,recordPostAuth,list,prune,handle};
}
