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

// This directory is informational. Only the accounting admission path may
// mark a subscriber Online here or authorize policy changes.
export function sessionSource(row,source,addresses,admitted=false,match='',host=null){
 const conflict={source:'conflict',target:null};
 const route=source?.radius?.get(row.sid);
 const local=source?.localKnown&&source.local.has(row.sid);
 if(match==='duplicate'||local&&(route||admitted||source.local.get(row.sid)!==row.username))return conflict;
 if(local)return {source:'pppoe_local',target:null};
 if(route){
  if(route.username!==row.username||!row.ip||route.ip!==row.ip)return conflict;
  const remote=addresses.size>0&&!addresses.has(route.owner);
  if(admitted&&remote)return conflict;
  // A proxy route identifies the owner, including sessions carried across
  // a priority change. It cannot create a local admission on its own.
  return {source:admitted?'this_radius':remote?'external_radius':'radius_owner',target:null,owner:route.owner};
 }
 if(admitted)return {source:'this_radius',target:null};
 if(match==='mismatch'||match==='ambiguous')return conflict;
 if(match==='observed')return {source:'accounting_only',target:null};
 const target=source?.target??null;
 if(target&&(target===host||target==='::1'||target.startsWith('127.')))return {source:'proxy_target',target:null};
 if(!source?.localKnown)return {source:'unavailable',target};
 if(target&&addresses.size&&!addresses.has(target))return {source:'other_radius',target};
 return {source:'unverified',target};
}

const sessionKey=row=>JSON.stringify([row.sid,row.username.toLowerCase()]);
function sessionMatches(db,host,items,at){
 const candidates=new Map(),instances=new Map(),matches=new Map();
 for(const item of items){
  const key=sessionKey(item),slot=JSON.stringify([item.instance,item.sid]);
  const prior=instances.get(slot);
  if(prior){matches.set(prior,'duplicate');matches.set(item,'duplicate');}
  instances.set(slot,item);
  if(!candidates.has(key))candidates.set(key,[]);
  candidates.get(key).push(item);
 }
 const rows=db.prepare(`SELECT t.acct_session_id sid,s.username,t.framed_ip,${localAdmission()} admitted
   FROM sessions t JOIN nas n ON n.id=t.nas_id JOIN subscribers s ON s.id=t.subscriber_id
   WHERE n.ip=? AND n.deleted_at IS NULL AND t.ended_at IS NULL
   AND t.last_seen>? AND t.last_seen<=?`).iterate(host,new Date(at-180000).toISOString(),new Date(at).toISOString());
 for(const row of rows){
  const same=candidates.get(sessionKey(row));
  if(!same)continue;
  const eligible=same.filter(item=>!row.framed_ip||!item.ip||item.ip===row.framed_ip);
  for(const item of same){
   if(matches.get(item)==='duplicate')continue;
   if(matches.has(item)||eligible.length>1||same.length>1&&(!row.framed_ip||!item.ip)){
    matches.set(item,'ambiguous');
   }else if(eligible[0]===item)matches.set(item,row.admitted?'admitted':'observed');
   else if(same.length===1)matches.set(item,'mismatch');
  }
 }
 return matches;
}

// This view intentionally has no path to subscriber creation, quota or billing.
// A PPP session gets a new opaque selection key when its identity changes.
export function createPppoeDirectory({db,liveTrafficClient:client,service,fail,now=Date.now}){
 let loading=null,cache=null;
 async function sources(host){
  const at=now();
  if(cache?.host===host&&at>=cache.at&&at-cache.at<3000)return cache.value;
  if(loading?.host===host)return loading.result;
  const current={host};
  loading=current;
  current.result=Promise.resolve().then(()=>client.sources()).catch(()=>[]).then(value=>{
   if(current!==loading||now()-at>=4000)return [];
   cache={host,value,at};
   return value;
  }).finally(()=>{if(loading===current)loading=null;});
  return current.result;
 }
 return async(actor,query)=>{
  const check=()=>{
   const current=service.authorizeApi(actor,'GET','/api/reference/pppoe-clients');
   if((current.role!=='admin'&&!current.navigation_permissions?.includes('view_pppoe_clients'))||current.read_only)fail(403,'Administrator access is required');
  };
  check();
  if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>!['watch','revision','positions'].includes(key))||
     query.revision!==undefined&&(typeof query.revision!=='string'||!token.test(query.revision))||
     query.watch!==undefined&&(typeof query.watch!=='string'||query.watch.length>4400))fail(400,'Invalid client list filters');
  const positions=new Set();
  if(query.positions!==undefined){
   if(!query.revision||query.watch!==undefined||typeof query.positions!=='string'||query.positions.length>2500)fail(400,'Invalid selection');
   for(const item of query.positions.split(',')){
    if(!/^(0|[1-9][0-9]{0,3})$/.test(item)||positions.has(Number(item))||positions.size>=500)fail(400,'Invalid selection');
    positions.add(Number(item));
   }
  }
  const ids=query.watch?query.watch.split(','):[],watch=new Set(ids);
  if(ids.length>100||ids.length!==watch.size||ids.some(id=>!token.test(id)))fail(400,'Choose up to 100 unique sessions');
  if(!client)fail(503,'The live traffic reader is unavailable');
  const started=now();
  client.demand();
  const ready=s=>s.configured&&s.status==='live'&&s.nas_reachable&&s.radius_enabled&&s.nas_enabled===true&&fresh(s.observed_at,now());
  const unavailable=s=>({data:{status:s.status==='live'?'stale':s.status??'not_configured',items:[],rates:[],total:null,revision:null,instances_ok:0,observed_at:null}});
  let initial=client.snapshot();
  if(!ready(initial)&&client.currentSnapshot){initial=await client.currentSnapshot();check();}
  if(!ready(initial)){cache=null;loading=null;return unavailable(initial);}
  const [info,addresses]=await Promise.all([sources(initial.host),localAddresses(initial.host)]);
  const snap=client.currentSnapshot?await client.currentSnapshot():client.snapshot(),at=now();
  check();
  if(!ready(snap)||snap.host!==initial.host)return unavailable(snap);
  const active=snap.items.filter(row=>fresh(row.observed_at,at));
  const items=[],rates=[],matches=sessionMatches(db,snap.host,active,at);
  for(const row of active){
   const match=matches.get(row);
   const id=digest([snap.host,row.instance,row.sid,row.username,row.ifname,row.ifindex,row.ip]);
   const attribution=sessionSource(row,info[row.instance-1],addresses,match==='admitted',match,snap.host);
   items.push({id,instance:row.instance,username:row.username,ip:row.ip,ifname:row.ifname,owner:null,...attribution});
   if(watch.has(id)||positions.has(items.length-1))rates.push({id,observed_at:row.observed_at,interval_seconds:row.interval_seconds,download_bps:row.download_bps,upload_bps:row.upload_bps});
  }
  // Keep the second and subsequent responses small on a stable NAS.
  const revision=digest(items);
  if(positions.size&&revision!==query.revision)rates.length=0;
  const sent=now();
  if(!fresh(snap.observed_at,sent))return unavailable(snap);
  return{data:{status:'live',host:snap.host,observed_at:snap.observed_at,server_time:new Date(sent).toISOString(),processing_ms:Math.max(0,sent-started),instances_ok:snap.instances_ok,total:items.length,revision,items:query.revision===revision?null:items,rates}};
 };
}
