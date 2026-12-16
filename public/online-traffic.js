const STATES=['measured','partial','unavailable','offline','restricted','disabled'];
const READER_STATES=['not_configured','credentials_required','disabled','connecting','live','stale','nas_disabled','unreachable','authentication_failed','protocol_error','configuration_error'];
const SOURCES={radius_accounting_interval:{freshness:180,maximumInterval:180},nas_interface_counters:{freshness:4,maximumInterval:4}};
const validRate=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER;
const validTime=value=>typeof value==='string'&&value.length<=32&&Number.isFinite(Date.parse(value));
const PRESENCE_FIELDS=['presence_source','presence_observed_at','last_accounting_at','accounting_fresh'];
const freshNasPresence=(row,now)=>row?.presence_source==='nas_api'&&validTime(row.presence_observed_at)&&now>=Date.parse(row.presence_observed_at)&&now-Date.parse(row.presence_observed_at)<4000;
const freshAccounting=(row,now)=>row?.accounting_fresh===true&&validTime(row.last_accounting_at)&&now>=Date.parse(row.last_accounting_at)&&now-Date.parse(row.last_accounting_at)<180000;
const presenceHelp=(row,now)=>row?.presence_source==='nas_api'?` ${row.online&&freshNasPresence(row,now)?'Presence verified by NAS API.':'NAS presence is not currently verified.'} Last accounting: ${validTime(row.last_accounting_at)?new Date(row.last_accounting_at).toLocaleString():'unknown'} (${freshAccounting(row,now)?'fresh':'stale'}).`:'';
const withheldRate=(row,online)=>({...row,online,download_bps:null,upload_bps:null,traffic:{...row.traffic,status:row.traffic?.status==='restricted'?'restricted':online?'unavailable':'offline',complete:false,observed_at:null,interval_seconds_min:null,interval_seconds_max:null}});
export const ONLINE_TRAFFIC_HELP='Live rates use PPP interface byte counters when available. Accounting rates are interval averages from RADIUS updates. Missing, disabled or stale measurements show —.';

export function formatTrafficRate(value){
 if(!validRate(value))return '—';
 if(value>0&&value<0.001)return '<0.001 bit/s';
 const unit=value>=1e9?3:value>=1e6?2:value>=1e3?1:0;
 return (value/1000**unit).toLocaleString(undefined,{maximumFractionDigits:3})+' '+['bit/s','Kbit/s','Mbit/s','Gbit/s'][unit];
}

export function trafficRateView(row,direction,{now=Date.now()}={}){
 const traffic=row?.traffic,download=direction==='download',name=download?'Download':'Upload';
 let reason='Waiting for a fresh, valid measurement.';
 if(traffic?.status==='restricted')reason='Traffic measurements require permission to view user graphs.';
 else if(traffic?.status==='disabled')reason='Live traffic monitoring is disabled.';
 else if(!row?.online||traffic?.status==='offline')reason='No current online session.';
 else if(row?.presence_source==='nas_api'&&!freshNasPresence(row,now))reason='NAS presence confirmation is stale or unavailable.';
 else if(traffic?.status==='partial')reason='Not all online sessions have a fresh, valid measurement.';
 else if(traffic?.status==='measured'){
  const rule=SOURCES[traffic.source],observed=Date.parse(traffic.observed_at),fresh=rule&&traffic.complete===true&&Number.isFinite(observed)&&now>=observed&&now-observed<rule.freshness*1000&&validRate(row.download_bps)&&validRate(row.upload_bps)&&Number.isFinite(traffic.interval_seconds_min)&&traffic.interval_seconds_min>0&&Number.isFinite(traffic.interval_seconds_max)&&traffic.interval_seconds_max>=traffic.interval_seconds_min&&traffic.interval_seconds_max<=rule.maximumInterval;
  if(fresh){
   const seconds=n=>n.toLocaleString(undefined,{maximumFractionDigits:3}),interval=traffic.interval_seconds_min===traffic.interval_seconds_max?seconds(traffic.interval_seconds_min):seconds(traffic.interval_seconds_min)+'–'+seconds(traffic.interval_seconds_max),value=row[download?'download_bps':'upload_bps'];
   return{value,text:formatTrafficRate(value),title:`${name} from the subscriber’s perspective. ${traffic.source==='nas_interface_counters'?'PPP interface byte counters measured':'RADIUS accounting average'} over ${interval} ${interval==='1'?'second':'seconds'}; oldest contributing update ${new Date(observed).toLocaleString()}.`+presenceHelp(row,now),available:true};
  }
  reason='The last measurement is stale or unavailable. Waiting for a fresh update.';
 }
 return{value:null,text:'—',title:name+': '+reason+presenceHelp(row,now),available:false};
}

export function unavailableOnlineTraffic(rows,{now=Date.now()}={}){return rows.map(row=>row.presence_source==='nas_api'?{...withheldRate(row,Boolean(row.online)&&freshAccounting(row,now)),presence_observed_at:null}:withheldRate(row,row.online));}
export function expireNasPresence(rows,{now=Date.now()}={}){return rows.map(row=>row.presence_source==='nas_api'&&!freshNasPresence(row,now)?withheldRate(row,Boolean(row.online)&&freshAccounting(row,now)):row);}

export function validateOnlineTrafficSnapshot(value){
 if(!value||!Array.isArray(value.items)||value.items.length>100000||value.complete!==true||value.truncated!==false||value.total!==value.items.length||!validTime(value.observed_at)||![1,10].includes(value.poll_min_interval_seconds??10)||Object.hasOwn(value,'reader_status')&&!READER_STATES.includes(value.reader_status))throw Error('Invalid online traffic response');
 const seen=new Set();
 return{...value,items:value.items.map(row=>{
  if(!row||typeof row.id!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(row.id)||seen.has(row.id)||row.online!==true||!['none','fiber','dsl'].includes(row.line_type)||typeof row.archived!=='boolean'||!row.traffic||!Object.hasOwn(SOURCES,row.traffic.source)||!STATES.includes(row.traffic.status)||![row.download_bps,row.upload_bps].every(rate=>rate===null||validRate(rate)))throw Error('Invalid online traffic item');
  const presence=PRESENCE_FIELDS.some(key=>Object.hasOwn(row,key));
  if(presence&&(row.presence_source!=='nas_api'||!validTime(row.presence_observed_at)||!validTime(row.last_accounting_at)||typeof row.accounting_fresh!=='boolean'))throw Error('Invalid online presence metadata');
  seen.add(row.id);return{id:row.id,online:true,line_type:row.line_type,archived:row.archived,download_bps:row.download_bps,upload_bps:row.upload_bps,traffic:row.traffic,...(presence?Object.fromEntries(PRESENCE_FIELDS.map(key=>[key,row[key]])):{})};
 })};
}

export function mergeOnlineTraffic(rows,items,{onlineOnly=false,now=Date.now()}={}){
 const byId=new Map(items.map(row=>[row.id,row]));
 return rows.filter(row=>!onlineOnly||byId.has(row.id)).map(row=>{
  const current=byId.get(row.id);
  if(current){const merged={...row,online:true,download_bps:current.download_bps,upload_bps:current.upload_bps,traffic:current.traffic,...Object.fromEntries(PRESENCE_FIELDS.map(key=>[key,current[key]]))};return expireNasPresence([merged],{now})[0];}
  return{...row,online:false,download_bps:null,upload_bps:null,traffic:{source:'radius_accounting_interval',status:'offline',complete:false,observed_at:null,active_sessions:0,measured_sessions:0,interval_seconds_min:null,interval_seconds_max:null,freshness_seconds:180}};
 });
}

export function retainTrafficRows(previous,next){const byId=new Map(previous.map(row=>[row.id,row]));return next.map(row=>{const old=byId.get(row.id);return old?Object.assign(old,row):row;});}
export function sameTrafficDirectory(previous,next){return previous.length===next.length&&previous.every((row,index)=>row.id===next[index]?.id&&row.online===next[index].online);}
export function createTrafficCellBindings(element,{clock=Date.now}={}){
 const bindings=new Map();
 const paint=(node,row,direction)=>{const value=trafficRateView(row,direction,{now:clock()});if(node.textContent!==value.text)node.textContent=value.text;node.title=value.title;node.setAttribute('aria-label',value.title+' '+value.text);};
 return{render(row,direction){const node=element('span',{});if(node.style)Object.assign(node.style,{whiteSpace:'nowrap',fontVariantNumeric:'tabular-nums'});paint(node,row,direction);bindings.set(node,{id:row.id,direction});return node;},update(rows){const byId=new Map(rows.map(row=>[row.id,row]));for(const[node,binding]of bindings){if(!node.isConnected){bindings.delete(node);continue;}const row=byId.get(binding.id);if(row)paint(node,row,binding.direction);}},clear(){bindings.clear();}};
}

/** One bounded list request per refresh. The full directory reloads only when online membership changes. */
export function createOnlineUsersPoller({initialRows=[],loadTraffic,reloadRows,onRows=()=>{},onState=()=>{},isActive=()=>true,eligible=()=>true,onlineOnly=false,requireCompleteMembership=onlineOnly,documentRef=globalThis.document,schedule=setTimeout,cancel=clearTimeout,intervalMs=10000,startImmediately=false,clock=Date.now}={}){
 if(typeof loadTraffic!=='function'||typeof reloadRows!=='function'||!Number.isFinite(intervalMs)||intervalMs<1000)throw new TypeError('Invalid online traffic poller');
 let rows=initialRows,stopped=false,busy=false,timer=null,presenceTimer=null,controller=null,epoch=0,resumeRequested=false,cadenceMs=intervalMs,lastDirectoryAttempt=-Infinity,readerStatus,source=initialRows.length&&initialRows.every(row=>row.traffic?.source==='nas_interface_counters')?'nas_interface_counters':'radius_accounting_interval';
 let membership=new Set(rows.filter(row=>row.online).map(row=>row.id));
 const active=()=>!stopped&&isActive(),hidden=()=>Boolean(documentRef?.hidden);
 const state=value=>{if(active())onState(value,{source,poll_interval_seconds:cadenceMs/1000,reader_status:readerStatus});};
 function queue(){cancel(timer);timer=null;if(active()&&!hidden())timer=schedule(()=>void refresh(),cadenceMs);}
 function queuePresenceExpiry(){
  cancel(presenceTimer);presenceTimer=null;if(!active()||hidden())return;const at=clock();let deadline=Infinity;
  for(const row of rows)if(row.online&&row.presence_source==='nas_api'){
   if(freshNasPresence(row,at))deadline=Math.min(deadline,Date.parse(row.presence_observed_at)+4000);
   else if(freshAccounting(row,at))deadline=Math.min(deadline,Date.parse(row.last_accounting_at)+180000);
  }
  if(Number.isFinite(deadline))presenceTimer=schedule(()=>{presenceTimer=null;if(!active()||hidden())return;rows=expireNasPresence(rows,{now:clock()});onRows(rows,null);queuePresenceExpiry();},Math.max(1,deadline-at));
 }
 async function refresh(){
  if(!active()||busy)return;if(hidden()){state('paused');return;}
  busy=true;cancel(timer);timer=null;const ticket=++epoch;controller=new AbortController();state('refreshing');
  const current=()=>active()&&!hidden()&&ticket===epoch;
  try{
   const snapshot=validateOnlineTrafficSnapshot(await loadTraffic({signal:controller.signal}));if(!current())return;
   const fastPolling=snapshot.poll_min_interval_seconds===1,items=snapshot.items.filter(eligible),sources=new Set(items.map(row=>row.traffic.source));
   cadenceMs=fastPolling?1000:10000;readerStatus=snapshot.reader_status;source=sources.size>1?'mixed':sources.size===1?[...sources][0]:'none';
   const next=new Set(items.map(row=>row.id)),known=new Set(rows.map(row=>row.id)),unknown=items.some(row=>!known.has(row.id));let directory=rows,pending=false;
   if(fastPolling?unknown:next.size!==membership.size||[...next].some(id=>!membership.has(id))){
    if(fastPolling&&clock()-lastDirectoryAttempt<10000)pending=true;
    else{
    lastDirectoryAttempt=clock();
    if(fastPolling){rows=mergeOnlineTraffic(rows,items,{onlineOnly,now:clock()});onRows(rows,snapshot);queuePresenceExpiry();state('list_pending');}
    const fresh=await reloadRows({signal:controller.signal});if(!current())return;
    if(!Array.isArray(fresh))throw Error('Invalid user directory response');directory=fresh;
    }
   }
   const merged=mergeOnlineTraffic(directory,items,{onlineOnly,now:clock()}),resolved=new Set(merged.map(row=>row.id));
   if(requireCompleteMembership&&items.some(row=>!resolved.has(row.id))){if(fastPolling)pending=true;else throw Error('Online membership changed during refresh');}
   rows=merged;membership=next;onRows(rows,snapshot);queuePresenceExpiry();state(pending?'list_pending':'live');
  }catch{
   if(current()){rows=unavailableOnlineTraffic(rows,{now:clock()});onRows(rows,null);queuePresenceExpiry();state('unavailable');}
  }finally{busy=false;controller=null;if(resumeRequested&&active()&&!hidden()){resumeRequested=false;void refresh();}else queue();}
 }
 function visibility(){if(!active())return;if(hidden()){++epoch;resumeRequested=false;cancel(timer);timer=null;cancel(presenceTimer);presenceTimer=null;controller?.abort();rows=unavailableOnlineTraffic(rows,{now:clock()});onRows(rows,null);state('paused');}else{const expired=expireNasPresence(rows,{now:clock()});if(expired.some((row,index)=>row!==rows[index])){rows=expired;onRows(rows,null);}queuePresenceExpiry();state('live');if(busy)resumeRequested=true;else void refresh();}}
 documentRef?.addEventListener('visibilitychange',visibility);if(hidden())visibility();else{const expired=expireNasPresence(rows,{now:clock()});if(expired.some((row,index)=>row!==rows[index])){rows=expired;onRows(rows,null);}queuePresenceExpiry();if(startImmediately)void refresh();else{queue();state('live');}}
 return{refresh,stop(){if(stopped)return;stopped=true;++epoch;cancel(timer);cancel(presenceTimer);controller?.abort();documentRef?.removeEventListener('visibilitychange',visibility);},get busy(){return busy;}};
}

export function onlineTrafficStateLabel(state,{source='radius_accounting_interval',poll_interval_seconds=10,reader_status}={}){
 const interval=`${poll_interval_seconds} second${poll_interval_seconds===1?'':'s'}`,neutral=`Rates · refresh every ${interval}`;
 const readerLabels={credentials_required:'NAS API login required',disabled:'RADIUS collector disabled',connecting:'Connecting to NAS',stale:'NAS measurements stale',nas_disabled:'NAS reader disabled',unreachable:'NAS unreachable',authentication_failed:'NAS API authentication failed',protocol_error:'NAS API response unavailable',configuration_error:'NAS API configuration required'};
 const label=Object.hasOwn(readerLabels,reader_status)?`${readerLabels[reader_status]} · refresh every ${interval}`:!reader_status||source==='none'?neutral:reader_status==='live'&&source==='nas_interface_counters'?`Live · every ${interval}`:reader_status==='live'&&source==='mixed'?`Live + accounting · every ${interval}`:source==='radius_accounting_interval'?`Accounting · ${poll_interval_seconds===10?'every':'refresh every'} ${interval}`:neutral;
 return{live:label,refreshing:'Refreshing rates…',list_pending:'Rates · refreshing user list',paused:'Rate updates paused while this tab is hidden',unavailable:'Rates unavailable · retrying automatically'}[state]||'Traffic rates';
}

export function onlineUsersStyleRoute(hash,style){
 if(typeof hash!=='string')return null;const[page,search='']=hash.replace(/^#/,'').split('?'),query=new URLSearchParams(search);
 if(style==='reference'&&page==='subscribers'&&query.get('filter')==='online')return '#ref/users?status=online';
 if(style==='clearline'&&page==='ref/users'&&['1','online'].includes(query.get('status')))return '#subscribers?filter=online';
 return null;
}
