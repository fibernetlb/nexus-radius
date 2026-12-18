import {indexLiveTraffic} from './live-traffic.mjs';
import {createPppoeDirectory} from './pppoe-directory.mjs';

const empty=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype&&!Object.keys(value).length;
const disabled=()=>({configured:false,radius_enabled:false,nas_enabled:null,nas_reachable:false,status:'not_configured',interval_seconds:1,has_credentials:false});
export function createReferenceLiveTraffic(ctx){
 const{db,service,liveTrafficClient:client,audit,fail}=ctx;
 const get=ctx.get||((sql,...args)=>db.prepare(sql).get(...args));
 const all=ctx.all||((sql,...args)=>db.prepare(sql).all(...args));
 const now=ctx.now||Date.now;
 const pppoeDirectory=createPppoeDirectory(ctx);
 const running=new Set(),cooldowns=new Map();
 function admin(actor){if(actor?.role!=='admin'||actor.read_only)fail(403,'Administrator access is required');}
 async function status(){if(!client)return disabled();try{return await client.status();}catch(error){if(!client.snapshot().configured)return disabled();throw error;}}
 async function control(actor,body){admin(actor);if(!client)fail(503,'The NAS traffic connector is not installed');if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Object.keys(body).every(k=>['radius_enabled','nas_enabled'].includes(k))||!Object.values(body).every(v=>typeof v==='boolean'))fail(400,'Choose one monitoring switch and an enabled or disabled value');audit?.(actor,'Live traffic monitoring change requested',Object.hasOwn(body,'nas_enabled')?'NAS reader':'RADIUS collector');const result=await client.control(body);audit?.(actor,'Live traffic monitoring settings updated',`RADIUS ${result.radius_enabled?'enabled':'disabled'}; NAS ${result.nas_enabled===null?'unavailable':result.nas_enabled?'enabled':'disabled'}`);return{data:result};}
 function scopedSession(actor,subscriberId,at,allowPending=false){
  if(actor.read_only)fail(403,'Read-only accounts cannot run active network diagnostics');
  const sub=get('SELECT id,reseller_id,username FROM subscribers WHERE id=?',subscriberId);
  if(!sub||actor.role!=='admin'&&sub.reseller_id!==actor.reseller_id)fail(404,'User not found');
  const rows=all('SELECT t.id,t.nas_id,t.acct_session_id,t.last_seen,n.ip nas_ip,t.framed_ip FROM sessions t JOIN nas n ON n.id=t.nas_id WHERE t.subscriber_id=? AND t.ended_at IS NULL AND n.deleted_at IS NULL AND t.last_seen<=? ORDER BY t.last_seen DESC,t.id DESC LIMIT 10001',subscriberId,new Date(at).toISOString());
  if(rows.length>10000)fail(413,'The retained session scope exceeds the diagnostic identity bound');
  const snapshot=client?.snapshot(),index=indexLiveTraffic(snapshot,at);
  const counts=new Map();for(const row of rows){const key=JSON.stringify([row.nas_ip,row.acct_session_id]);counts.set(key,(counts.get(key)||0)+1);}
  for(const row of rows){const measurement=index.get(JSON.stringify([row.acct_session_id,sub.username]));if(row.nas_ip===snapshot?.host&&counts.get(JSON.stringify([row.nas_ip,row.acct_session_id]))===1&&measurement)return{sub,session:row,observedIp:measurement.ip,identity:{instance:measurement.instance,sid:row.acct_session_id,username:sub.username}};}
  if(allowPending&&snapshot?.configured&&rows.some(row=>row.nas_ip===snapshot.host))return null;
  fail(409,'This user has no verified live NAS session. Check the API connection and traffic reader.');
 }
 function pingViaApi(subscriberId){const row=get("SELECT r.payload_json FROM sessions t JOIN nas n ON n.id=t.nas_id LEFT JOIN reference_settings r ON r.section='nas:'||n.id WHERE t.subscriber_id=? AND t.ended_at IS NULL AND n.deleted_at IS NULL ORDER BY t.last_seen DESC,t.id DESC LIMIT 1",subscriberId);try{return JSON.parse(row?.payload_json||'{}').ping_via_api===true;}catch{return false;}}
 // A repeat may assert the original session, never select a NAS or interface.
 function verifyTorch(chosen,expectedId){
  const {session,observedIp}=chosen,age=now()-Date.parse(session.last_seen);
  if((expectedId!==undefined&&session.id!==expectedId)||!Number.isFinite(age)||age<0||age>=180000||
     !session.framed_ip||(observedIp!=null&&observedIp!==session.framed_ip))
   fail(409,'Torch requires the same active session with fresh accounting and a matching address');
 }
 async function diagnostic(actor,subscriberId,action,expectedId){
  if(!client)fail(503,'The NAS traffic connector is not installed');
  const at=now();let chosen=scopedSession(actor,subscriberId,at,true);
  if(running.has(actor.id)||running.size>=2)fail(429,'Wait for the current diagnostic to finish');
  for(const[id,entry]of cooldowns)if(at-entry.startedAt>=5000)cooldowns.delete(id);
  const previous=cooldowns.get(actor.id);
  let waitMs=0;
  if(previous){
   const repeat=action==='torch'&&expectedId!==undefined&&previous.sessionId===expectedId&&previous.subscriberId===subscriberId;
   if(!repeat)fail(429,'Leave five seconds before starting a new diagnostic');
   waitMs=Math.max(0,previous.startedAt+1000-at);
   if(waitMs>100||(waitMs&&!chosen))fail(429,'Leave one second between Torch samples');
   if(waitMs)verifyTorch(chosen,expectedId);
  }
  // Only a completed, revalidated sample qualifies the next request for fast refresh.
  const entry={startedAt:at,subscriberId};
  const authorize=()=>service.authorizeApi(actor,'POST',`/api/reference/users/${subscriberId}/actions/${action}`);
  running.add(actor.id);
  cooldowns.set(actor.id,entry);
  try{
   if(waitMs){
    // Absorb small arrival jitter without admitting overlapping or faster samples.
    await new Promise(resolve=>setTimeout(resolve,waitMs));
    entry.startedAt=now();
    chosen=scopedSession(authorize(),subscriberId,entry.startedAt);
   }
   if(!chosen||action==='torch')client.demand?.();
   if(!chosen){await client.refresh?.();chosen=scopedSession(actor,subscriberId,now(),true);if(!chosen){await new Promise(resolve=>setTimeout(resolve,1100));await client.refresh?.();chosen=scopedSession(actor,subscriberId,now());}}
   if(action==='torch')verifyTorch(chosen,expectedId);
   audit?.(actor,`Subscriber API ${action} requested`,`Subscriber ${subscriberId}; verified current NAS session`,chosen.sub.reseller_id);
   const result=await client.diagnostic(action,chosen.identity);
   if(action==='torch')await client.currentSnapshot?.();
   const current=authorize(),owner=get('SELECT reseller_id,username FROM subscribers WHERE id=?',subscriberId);
   if(!owner||owner.username!==chosen.identity.username||current.role!=='admin'&&owner.reseller_id!==current.reseller_id)fail(404,'User not found');
   if(action==='torch'){
    const latest=scopedSession(current,subscriberId,now());
    verifyTorch(latest,chosen.session.id);
    if(latest.session.framed_ip!==chosen.session.framed_ip||latest.session.nas_id!==chosen.session.nas_id||
       latest.identity.sid!==chosen.identity.sid||latest.identity.instance!==chosen.identity.instance)
     fail(409,'The subscriber session changed during Torch');
   }else{
    const fresh=get('SELECT ended_at,last_seen,acct_session_id FROM sessions WHERE id=?',chosen.session.id);
    if(!fresh||fresh.ended_at||fresh.acct_session_id!==chosen.identity.sid)fail(409,'The subscriber session changed during the diagnostic');
   }
   audit?.(actor,`Subscriber API ${action} completed`,`Subscriber ${subscriberId}; verified NAS diagnostic`,chosen.sub.reseller_id);
   if(action==='ping'){
    const n=result.rtt_ms;return{data:{subscriber_id:subscriberId,session_id:chosen.session.id,target:chosen.session.framed_ip,address_family:'IPv4',source:'nas_api',reachable:result.reachable,packets:{transmitted:1,received:result.reachable?1:0,loss_percent:result.reachable?0:100},rtt_ms:n===null?null:{min:n,avg:n,max:n,mdev:0},bytes:result.bytes,ttl:result.ttl,completed:true,timed_out:false,output_truncated:false,exit_code:result.reachable?0:1,raw:'',observed_at:result.at,basis:'One bounded ICMP echo probe from the NAS through the verified current PPP interface.'}};
   }
   entry.sessionId=chosen.session.id;
   return{data:{subscriber_id:subscriberId,session_id:chosen.session.id,target:chosen.session.framed_ip,source:'nas_api',...result}};
  }finally{running.delete(actor.id);}
 }
 return{handle({actor,method,path,query={},body={}}){
  if(path==='/pppoe-clients'){
   admin(actor);
   if(method!=='GET')fail(405,'The PPPoE client list is read-only');
   if(!empty(body))fail(400,'Use an empty request body');
   return pppoeDirectory(actor,query);
  }
  if(path==='/settings/live-traffic'){
   admin(actor);if(!empty(query))fail(400,'Live Traffic settings do not accept query parameters');
   if(method==='GET'){if(!empty(body))fail(400,'Use an empty settings read');return status().then(data=>({data}));}
   if(method==='PATCH')return control(actor,body);
   fail(405,'Use GET or PATCH for Live Traffic settings');
  }
  const match=typeof path==='string'&&path.match(/^\/users\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/actions\/(ping|torch)$/);
  if(!match)return undefined;
  if(match[2]==='ping'&&!pingViaApi(match[1]))return undefined;
  if(method!=='POST')fail(405,'Use POST for a scoped NAS diagnostic');
  const repeat=match[2]==='torch'&&body&&typeof body==='object'&&Object.getPrototypeOf(body)===Object.prototype&&
   Object.keys(body).length===1&&Object.hasOwn(body,'expected_session_id')&&typeof body.expected_session_id==='string'&&
   /^[A-Za-z0-9_-]{1,128}$/.test(body.expected_session_id);
  if(!empty(query)||(!empty(body)&&!repeat))fail(400,'Use an empty request or the original session ID for a Torch refresh');
  return diagnostic(actor,match[1],match[2],repeat?body.expected_session_id:undefined);
 }};
}
