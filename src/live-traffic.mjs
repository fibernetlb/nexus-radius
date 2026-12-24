const FRESH_MS=4000;
const key=(sid,username)=>JSON.stringify([sid,username?.toLowerCase()]);
export function indexLiveTraffic(snapshot,at=Date.now()){
 const byIdentity=new Map();
 if(!snapshot?.configured||!snapshot.radius_enabled||snapshot.nas_enabled!==true||!snapshot.nas_reachable||snapshot.status!=='live'||!Array.isArray(snapshot.items))return byIdentity;
 for(const row of snapshot.items){
  const observed=Date.parse(row.observed_at);
  if(!Number.isFinite(observed)||observed>at||observed<=at-FRESH_MS)continue;
  const id=key(row.sid,row.username);if(byIdentity.has(id))byIdentity.set(id,null);else byIdentity.set(id,row);
 }
 return byIdentity;
}
export function summarizeNasTraffic(sessions,snapshot,at,{allowed=true,index=indexLiveTraffic(snapshot,at)}={}){
 const traffic={source:'nas_interface_counters',status:allowed?'offline':'restricted',complete:false,observed_at:null,active_sessions:sessions.length,measured_sessions:allowed?0:null,interval_seconds_min:null,interval_seconds_max:null,freshness_seconds:4};
 const unknown=()=>({download_bps:null,upload_bps:null,traffic});
 if(!allowed||!sessions.length)return unknown();
 if(snapshot.radius_enabled===false||snapshot.nas_enabled===false){traffic.status='disabled';return unknown();}
 let down=0,up=0,oldest=null,min=null,max=null;
 const seen=new Set();
 for(const session of sessions){
  if(session.nas_ip!==snapshot.host)continue;
  const id=key(session.acct_session_id,session.username),row=index.get(id);
  if(seen.has(id))continue;seen.add(id);
  if(!row||(row.ip&&session.framed_ip&&row.ip!==session.framed_ip)||![row.download_bps,row.upload_bps].every(v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER)||typeof row.interval_seconds!=='number'||row.interval_seconds<=0||row.interval_seconds>4)continue;
  const observed=Date.parse(row.observed_at);if(!Number.isFinite(observed)||observed>at||observed<=at-FRESH_MS)continue;
  down+=row.download_bps;up+=row.upload_bps;traffic.measured_sessions++;oldest=oldest===null?observed:Math.min(oldest,observed);min=min===null?row.interval_seconds:Math.min(min,row.interval_seconds);max=max===null?row.interval_seconds:Math.max(max,row.interval_seconds);
 }
 traffic.observed_at=oldest===null?null:new Date(oldest).toISOString();traffic.interval_seconds_min=min;traffic.interval_seconds_max=max;
 traffic.complete=traffic.measured_sessions===sessions.length&&[up,down].every(v=>Number.isFinite(v)&&v<=Number.MAX_SAFE_INTEGER);
 traffic.status=traffic.complete?'measured':traffic.measured_sessions?'partial':'unavailable';
 return traffic.complete?{download_bps:down,upload_bps:up,traffic}:unknown();
}
