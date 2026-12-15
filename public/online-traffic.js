const STATES=['measured','partial','unavailable','offline','restricted'];
const validRate=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER;
const validTime=value=>typeof value==='string'&&value.length<=32&&Number.isFinite(Date.parse(value));
export const ONLINE_TRAFFIC_HELP='Latest RADIUS accounting interval averages. The list refreshes every 10 seconds; rates update when the NAS sends accounting. Missing or stale measurements show —.';

export function formatTrafficRate(value){
 if(!validRate(value))return '—';
 if(value>0&&value<0.001)return '<0.001 bit/s';
 const unit=value>=1e9?3:value>=1e6?2:value>=1e3?1:0;
 return (value/1000**unit).toLocaleString(undefined,{maximumFractionDigits:3})+' '+['bit/s','Kbit/s','Mbit/s','Gbit/s'][unit];
}

export function trafficRateView(row,direction,{now=Date.now()}={}){
 const traffic=row?.traffic,download=direction==='download',name=download?'Download':'Upload';
 let reason='Waiting for a valid accounting interval.';
 if(traffic?.status==='restricted')reason='Traffic measurements require permission to view user graphs.';
 else if(!row?.online||traffic?.status==='offline')reason='No current online session.';
 else if(traffic?.status==='partial')reason='Not all online sessions have a fresh, valid accounting interval.';
 else if(traffic?.status==='measured'){
  const observed=Date.parse(traffic.observed_at),fresh=traffic.source==='radius_accounting_interval'&&traffic.complete===true&&Number.isFinite(observed)&&now>=observed&&now-observed<180000&&validRate(row.download_bps)&&validRate(row.upload_bps)&&Number.isFinite(traffic.interval_seconds_min)&&traffic.interval_seconds_min>0&&Number.isFinite(traffic.interval_seconds_max)&&traffic.interval_seconds_max>=traffic.interval_seconds_min&&traffic.interval_seconds_max<=180;
  if(fresh){
   const seconds=n=>n.toLocaleString(undefined,{maximumFractionDigits:3}),interval=traffic.interval_seconds_min===traffic.interval_seconds_max?seconds(traffic.interval_seconds_min):seconds(traffic.interval_seconds_min)+'–'+seconds(traffic.interval_seconds_max),value=row[download?'download_bps':'upload_bps'];
   return{value,text:formatTrafficRate(value),title:`${name} from the subscriber’s perspective. Average over ${interval} seconds; oldest contributing update ${new Date(observed).toLocaleString()}.`,available:true};
  }
  reason='The last accounting interval is stale or unavailable. Waiting for a fresh update.';
 }
 return{value:null,text:'—',title:name+': '+reason,available:false};
}

export function unavailableOnlineTraffic(rows){return rows.map(row=>({...row,download_bps:null,upload_bps:null,traffic:{...row.traffic,status:row.traffic?.status==='restricted'?'restricted':row.online?'unavailable':'offline',complete:false,observed_at:null,interval_seconds_min:null,interval_seconds_max:null}}));}

export function validateOnlineTrafficSnapshot(value){
 if(!value||!Array.isArray(value.items)||value.items.length>100000||value.complete!==true||value.truncated!==false||value.total!==value.items.length||!validTime(value.observed_at))throw Error('Invalid online traffic response');
 const seen=new Set();
 return{...value,items:value.items.map(row=>{
  if(!row||typeof row.id!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(row.id)||seen.has(row.id)||row.online!==true||!['none','fiber','dsl'].includes(row.line_type)||typeof row.archived!=='boolean'||!row.traffic||row.traffic.source!=='radius_accounting_interval'||!STATES.includes(row.traffic.status)||![row.download_bps,row.upload_bps].every(rate=>rate===null||validRate(rate)))throw Error('Invalid online traffic item');
  seen.add(row.id);return{id:row.id,online:true,line_type:row.line_type,archived:row.archived,download_bps:row.download_bps,upload_bps:row.upload_bps,traffic:row.traffic};
 })};
}

export function mergeOnlineTraffic(rows,items,{onlineOnly=false}={}){
 const byId=new Map(items.map(row=>[row.id,row]));
 return rows.filter(row=>!onlineOnly||byId.has(row.id)).map(row=>{
  const current=byId.get(row.id);
  return current?{...row,online:true,download_bps:current.download_bps,upload_bps:current.upload_bps,traffic:current.traffic}:{...row,online:false,download_bps:null,upload_bps:null,traffic:{source:'radius_accounting_interval',status:'offline',complete:false,observed_at:null,active_sessions:0,measured_sessions:0,interval_seconds_min:null,interval_seconds_max:null,freshness_seconds:180}};
 });
}

/** One bounded list request per refresh. The full directory reloads only when online membership changes. */
export function createOnlineUsersPoller({initialRows=[],loadTraffic,reloadRows,onRows=()=>{},onState=()=>{},isActive=()=>true,eligible=()=>true,onlineOnly=false,requireCompleteMembership=onlineOnly,documentRef=globalThis.document,schedule=setTimeout,cancel=clearTimeout,intervalMs=10000}={}){
 if(typeof loadTraffic!=='function'||typeof reloadRows!=='function'||intervalMs<10000)throw new TypeError('Invalid online traffic poller');
 let rows=initialRows,stopped=false,busy=false,timer=null,controller=null,epoch=0,resumeRequested=false;
 let membership=new Set(rows.filter(row=>row.online).map(row=>row.id));
 const active=()=>!stopped&&isActive(),hidden=()=>Boolean(documentRef?.hidden);
 const state=value=>{if(active())onState(value);};
 function queue(){cancel(timer);timer=null;if(active()&&!hidden())timer=schedule(()=>void refresh(),intervalMs);}
 async function refresh(){
  if(!active()||busy)return;if(hidden()){state('paused');return;}
  busy=true;cancel(timer);timer=null;const ticket=++epoch;controller=new AbortController();state('refreshing');
  const current=()=>active()&&!hidden()&&ticket===epoch;
  try{
   const snapshot=validateOnlineTrafficSnapshot(await loadTraffic({signal:controller.signal}));if(!current())return;
   const items=snapshot.items.filter(eligible),next=new Set(items.map(row=>row.id));let directory=rows;
   if(next.size!==membership.size||[...next].some(id=>!membership.has(id))){
    const fresh=await reloadRows({signal:controller.signal});if(!current())return;
    if(!Array.isArray(fresh))throw Error('Invalid user directory response');directory=fresh;
   }
   const merged=mergeOnlineTraffic(directory,items,{onlineOnly}),resolved=new Set(merged.map(row=>row.id));
   if(requireCompleteMembership&&items.some(row=>!resolved.has(row.id)))throw Error('Online membership changed during refresh');
   rows=merged;membership=next;onRows(rows,snapshot);state('live');
  }catch{
   if(current()){rows=unavailableOnlineTraffic(rows);onRows(rows,null);state('unavailable');}
  }finally{busy=false;controller=null;if(resumeRequested&&active()&&!hidden()){resumeRequested=false;void refresh();}else queue();}
 }
 function visibility(){if(!active())return;if(hidden()){++epoch;resumeRequested=false;cancel(timer);timer=null;controller?.abort();rows=unavailableOnlineTraffic(rows);onRows(rows,null);state('paused');}else{state('live');if(busy)resumeRequested=true;else void refresh();}}
 documentRef?.addEventListener('visibilitychange',visibility);if(hidden())visibility();else{queue();state('live');}
 return{refresh,stop(){if(stopped)return;stopped=true;++epoch;cancel(timer);controller?.abort();documentRef?.removeEventListener('visibilitychange',visibility);},get busy(){return busy;}};
}

export function onlineTrafficStateLabel(state){return{live:'Live · every 10 seconds',refreshing:'Refreshing live rates…',paused:'Live rates paused while this tab is hidden',unavailable:'Live rates unavailable · retrying automatically'}[state]||'Live rates';}

export function onlineUsersStyleRoute(hash,style){
 if(typeof hash!=='string')return null;const[page,search='']=hash.replace(/^#/,'').split('?'),query=new URLSearchParams(search);
 if(style==='reference'&&page==='subscribers'&&query.get('filter')==='online')return '#ref/users?status=online';
 if(style==='clearline'&&page==='ref/users'&&['1','online'].includes(query.get('status')))return '#subscribers?filter=online';
 return null;
}
