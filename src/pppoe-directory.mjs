import {createHash} from 'node:crypto';
import {networkInterfaces} from 'node:os';
import {createSocket} from 'node:dgram';
import {isIP} from 'node:net';
import {localAdmission} from './accounting-recovery.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const token=/^[A-Za-z0-9_-]{43}$/;
export async function localAddresses(host,interfaces=networkInterfaces){
 try{return new Set(Object.values(interfaces()).flat().filter(row=>row&&!row.internal).map(row=>row.address));}
 catch{
  // The hardened Linux service allows IP sockets but restricts interface
  // enumeration. Ask the kernel which source it routes to this configured
  // NAS. A connected UDP socket sends nothing without an explicit send().
  if(!isIP(host))return new Set();
  return new Promise(resolve=>{
   let socket;
   const finish=address=>{
    try{socket?.close();}catch{}
    resolve(new Set(address?[address]:[]));
   };
   try{
    socket=createSocket(isIP(host)===4?'udp4':'udp6');
    socket.once('error',()=>finish());
    socket.connect(1812,host,()=>{try{finish(socket.address().address);}catch{finish();}});
   }catch{finish();}
  });
 }
}
const fresh=(when,at)=>Number.isFinite(Date.parse(when))&&at>=Date.parse(when)&&at-Date.parse(when)<4000;

export function sessionSource(row,source,addresses,admitted=false){
 if(source?.localKnown&&source.local.has(row.sid)){
  return source.local.get(row.sid)===row.username&&!admitted?
   {source:'pppoe_local',target:null}:{source:'conflict',target:null};
 }
 if(admitted)return {source:'this_radius',target:null};
 const target=source?.target??null;
 // A configured destination cannot prove which fallback accepted a login.
 if(!source?.localKnown)return {source:'unavailable',target};
 if(target&&addresses.size&&!addresses.has(target))return {source:'other_radius',target};
 return {source:'unverified',target};
}

const sessionKey=row=>JSON.stringify([row.sid,row.username]);
function admittedSessions(db,snap,at){
 const seen=new Set(),ambiguous=new Set();
 for(const item of snap.items){
  const key=sessionKey(item);
  if(seen.has(key))ambiguous.add(key);
  seen.add(key);
 }
 const rows=db.prepare(`SELECT t.acct_session_id sid,s.username,t.framed_ip
   FROM sessions t JOIN nas n ON n.id=t.nas_id JOIN subscribers s ON s.id=t.subscriber_id
   WHERE n.ip=? AND n.deleted_at IS NULL AND t.ended_at IS NULL AND ${localAdmission()}
   AND t.last_seen>? AND t.last_seen<=?`).iterate(snap.host,new Date(at-180000).toISOString(),new Date(at).toISOString());
 const admitted=new Map();
 for(const row of rows){
  const key=sessionKey(row);
  if(seen.has(key)&&!ambiguous.has(key))admitted.set(key,row.framed_ip);
 }
 return row=>{
  const ip=admitted.get(sessionKey(row));
  return ip!==undefined&&(!ip||!row.ip||ip===row.ip);
 };
}

// This view intentionally has no path to subscriber creation, quota or billing.
// A PPP session gets a new opaque selection key when its identity changes.
export function createPppoeDirectory({db,liveTrafficClient:client,service,fail,now=Date.now}){
 let loading=null,cache=null;
 async function sources(host){
  const at=now();
  if(cache?.host===host&&at>=cache.at&&at-cache.at<4500)return cache.value;
  if(!loading)loading=(async()=>{
   try{
    const value=await client.sources();
    cache={host,value,at};
    return value;
   }catch{cache=null;return [];}
  })().finally(()=>{loading=null;});
  return loading;
 }
 return async(actor,query)=>{
  const check=()=>{
   const current=service.authorizeApi(actor,'GET','/api/reference/pppoe-clients');
   if(current.role!=='admin'||current.read_only)fail(403,'Administrator access is required');
  };
  check();
  if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>!['watch','revision'].includes(key))||
     query.revision!==undefined&&(typeof query.revision!=='string'||!token.test(query.revision))||
     query.watch!==undefined&&(typeof query.watch!=='string'||query.watch.length>4400))fail(400,'Invalid client list filters');
  const ids=query.watch?query.watch.split(','):[],watch=new Set(ids);
  if(ids.length>100||ids.length!==watch.size||ids.some(id=>!token.test(id)))fail(400,'Choose up to 100 unique sessions');
  if(!client)fail(503,'The live traffic reader is unavailable');
  const started=now();
  client.demand();
  const ready=s=>s.configured&&s.status==='live'&&s.nas_reachable&&s.radius_enabled&&s.nas_enabled===true&&fresh(s.observed_at,now());
  const unavailable=s=>({data:{status:s.status==='live'?'stale':s.status??'not_configured',items:[],rates:[],total:null,revision:null,instances_ok:0,observed_at:null}});
  let initial=client.snapshot();
  if(!ready(initial)&&client.currentSnapshot){initial=await client.currentSnapshot();check();}
  if(!ready(initial)){cache=null;return unavailable(initial);}
  const [info,addresses]=await Promise.all([sources(initial.host),localAddresses(initial.host)]);
  const snap=client.currentSnapshot?await client.currentSnapshot():client.snapshot(),at=now();
  check();
  if(!ready(snap)||snap.host!==initial.host)return unavailable(snap);
  const items=[],rates=[],admitted=admittedSessions(db,snap,at);
  for(const row of snap.items){
   if(!fresh(row.observed_at,at))continue;
   const id=digest([snap.host,row.instance,row.sid,row.username,row.ifname,row.ifindex,row.ip]);
   items.push({id,instance:row.instance,username:row.username,ip:row.ip,ifname:row.ifname,...sessionSource(row,info[row.instance-1],addresses,admitted(row))});
   if(watch.has(id))rates.push({id,observed_at:row.observed_at,interval_seconds:row.interval_seconds,download_bps:row.download_bps,upload_bps:row.upload_bps});
  }
  // Keep the second and subsequent responses small on a stable NAS.
  const revision=digest(items);
  const sent=now();
  if(!fresh(snap.observed_at,sent))return unavailable(snap);
  return{data:{status:'live',host:snap.host,observed_at:snap.observed_at,server_time:new Date(sent).toISOString(),processing_ms:Math.max(0,sent-started),instances_ok:snap.instances_ok,total:items.length,revision,items:query.revision===revision?null:items,rates}};
 };
}
