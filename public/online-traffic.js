import {beirutStamp} from './beirut-date.js';
const STATES=['measured','partial','unavailable','offline','restricted','disabled'];
const READER_STATES=['not_configured','credentials_required','disabled','connecting','live','stale','nas_disabled','unreachable','authentication_failed','protocol_error','configuration_error'];
const SOURCES={radius_accounting_interval:{freshness:180,maximumInterval:180},nas_interface_counters:{freshness:4,maximumInterval:4}};
const validRate=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER;
const validTime=value=>typeof value==='string'&&value.length<=32&&Number.isFinite(Date.parse(value));
const PRESENCE_FIELDS=['presence_source','presence_observed_at','last_accounting_at','accounting_fresh'];
export const PPPOE_ONLY_HELP='Live PPPoE username match. No current accounting on this RADIUS server.';
const fromNas=row=>row?.presence_source==='verified_owner'||row?.presence_source==='nas_api'||row?.presence_source==='pppoe_only';
const freshNasPresence=(row,now)=>fromNas(row)&&validTime(row.presence_observed_at)&&now>=Date.parse(row.presence_observed_at)&&now-Date.parse(row.presence_observed_at)<4000;
const freshAccounting=(row,now)=>row?.accounting_fresh===true&&validTime(row.last_accounting_at)&&now>=Date.parse(row.last_accounting_at)&&now-Date.parse(row.last_accounting_at)<180000;
function presenceHelp(row,now){
 if(row?.presence_source==='verified_owner')return ' Live PPPoE session verified on this RADIUS server.';
 if(row?.presence_source==='pppoe_only')return row.online&&freshNasPresence(row,now)?' '+PPPOE_ONLY_HELP:' PPPoE presence is not currently verified.';
 return row?.presence_source==='nas_api'?` ${row.online&&freshNasPresence(row,now)?'Presence verified by NAS API.':'NAS presence is not currently verified.'} Last accounting: ${validTime(row.last_accounting_at)?beirutStamp(row.last_accounting_at):'unknown'} (${freshAccounting(row,now)?'fresh':'stale'}).`:'';
}
const withheldRate=(row,online)=>({...row,online,download_bps:null,upload_bps:null,traffic:{...row.traffic,status:row.traffic?.status==='restricted'?'restricted':online?'unavailable':'offline',complete:false,observed_at:null,interval_seconds_min:null,interval_seconds_max:null}});
// During a rolling update an older response may still contain a username
// match or stale NAS-only presence. Neither should promote a local user.
export function localOnlineRow(row){
 if(row?.presence_source==='verified_owner'||!fromNas(row)||row.presence_source==='nas_api'&&row.accounting_fresh===true)return row;
 return {...withheldRate(row,false),presence_source:undefined,presence_observed_at:null,last_accounting_at:null,accounting_fresh:false};
}
export const ONLINE_TRAFFIC_HELP='Online includes verified live sessions owned by this RADIUS, with fresh accepted accounting as fallback. All PPPoE clients shows connections across servers. Live rates use interface counters when available. Missing or stale rates show —.';

// Daily totals come from classified flows, never from the traffic-rate sample.
// A missing or incomplete response must not clear the last displayed amounts.
export function validateQuotaSnapshot(value){
 const count=n=>Number.isSafeInteger(n)&&n>=0;
 if(!value||!Array.isArray(value.items)||value.items.length>100000||value.complete!==true||
    value.truncated!==false||value.total!==value.items.length||!validTime(value.observed_at)||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.day))throw Error('Invalid quota response');
 const seen=new Set();
 for(const row of value.items){
  if(!row||typeof row.id!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(row.id)||seen.has(row.id)||
     !count(row.used_bytes)||!count(row.bypass_bytes)||row.quota_bytes!=null&&!count(row.quota_bytes)||
     row.free_time_bytes!=null&&!count(row.free_time_bytes)||row.network_bypass_bytes!=null&&!count(row.network_bypass_bytes))throw Error('Invalid quota item');
  if(Object.hasOwn(row,'display_fup_level')||Object.hasOwn(row,'display_quota_bytes')){
   const {display_fup_level:level,display_quota_bytes:threshold}=row;
   if(!Number.isInteger(level)||level<1||level>1000||
      threshold!==null&&(!count(threshold)||threshold===0))throw Error('Invalid quota item');
  }
  seen.add(row.id);
 }
 if(value.collector!=null){
  const {last_seen,accepted_batches}=value.collector;
  if(!count(accepted_batches)||last_seen!==null&&!validTime(last_seen))throw Error('Invalid quota collector status');
 }
 return value;
}
export function quotaFeedWarning({collector,observed_at}){
 if(!collector)return '';
 if(!collector.last_seen||!collector.accepted_batches)return 'No NetFlow batches accepted. Check the exporter and NAS settings.';
 if(Date.parse(observed_at)-Date.parse(collector.last_seen)>=300000)return 'No NetFlow batches in 5 minutes. Quota totals may be delayed.';
 return '';
}
export function applyQuotaUsage(rows,byId){
 let changed=false;
 for(const row of rows){
  const current=byId.get(row.id);
  if(!current)continue;
  if(current.used_bytes!==row.used_bytes||current.bypass_bytes!==row.bypass_bytes||
      current.quota_bytes!=null&&current.quota_bytes!==row.quota_bytes||
      current.display_fup_level!==row.display_fup_level||current.display_quota_bytes!==row.display_quota_bytes||
      current.free_time_bytes!==row.free_time_bytes||current.network_bypass_bytes!==row.network_bypass_bytes){
   if(current.quota_bytes!=null)row.quota_bytes=current.quota_bytes;
   if(current.display_fup_level!=null){
    row.display_fup_level=current.display_fup_level;
    row.display_quota_bytes=current.display_quota_bytes;
   }else if(row.display_fup_level!=null||Object.hasOwn(row,'display_quota_bytes')){
    delete row.display_fup_level;
    delete row.display_quota_bytes;
   }
   row.free_time_bytes=current.free_time_bytes;
   row.network_bypass_bytes=current.network_bypass_bytes;
   row.used_bytes=current.used_bytes;
   row.bypass_bytes=current.bypass_bytes;
   changed=true;
  }
 }
 return changed;
}
export function createQuotaPoller({load,onSnapshot,onError=()=>{},documentRef=globalThis.document,schedule=setTimeout,cancel=clearTimeout}){
 let running=false,timer,request;
 const visible=()=>running&&!documentRef?.hidden;
 async function refresh(){
  if(!visible()||request)return;
  const token=request=new AbortController();
  try{
   const response=await load({signal:token.signal});
   if(visible()&&token===request)onSnapshot(validateQuotaSnapshot(response));
  }catch(error){
   if(visible()&&token===request)onError(error);
  }finally{
   if(request===token){
    request=null;
    if(visible())timer=schedule(refresh,20000);
   }
  }
 }
 function sync(){
  cancel(timer);timer=undefined;
  request?.abort();request=null;
  if(visible())void refresh();
 }
 return {
  start(){
   if(running)return;
   running=true;documentRef?.addEventListener('visibilitychange',sync);sync();
  },
  stop(){
   if(!running)return;
   running=false;documentRef?.removeEventListener('visibilitychange',sync);sync();
  }
 };
}

// The NAS expires samples after four seconds. Keep all live display intervals
// below that deadline. Only the interval is persisted, never a subscriber list.
const INTERVALS=[1,2,3];
// Count the request itself toward the interval. Allow time for the next
// response to arrive before the current sample expires, even on a slow link.
export function trafficPollDelay(intervalMs,elapsedMs,remainingMs=Infinity){
 return Math.max(500,Math.min(intervalMs-Math.max(0,elapsedMs),remainingMs-550));
}
const intervalKey=actorId=>'nexus.traffic.seconds.'+actorId;
export function trafficInterval(actorId){
 try{const seconds=Number(globalThis.localStorage.getItem(intervalKey(actorId)));if(INTERVALS.includes(seconds))return seconds;}catch{}
 return 2;
}
export function trafficIntervalField(element,actorId,onChange=()=>{}){
 const select=element('select',{'aria-label':'Live traffic refresh interval',class:'rf-input control',onchange:()=>{
  const seconds=Number(select.value);if(!INTERVALS.includes(seconds))return;
  try{globalThis.localStorage.setItem(intervalKey(actorId),String(seconds));}catch{}
  onChange(seconds);
 }},...INTERVALS.map(seconds=>element('option',{value:String(seconds)},seconds+' s')));
 select.value=String(trafficInterval(actorId));
 Object.assign(select.style,{width:'auto',minWidth:'66px',height:'30px',minHeight:'30px',paddingBlock:'0'});
 const label=element('label',{title:'Refresh live traffic in this browser. The NAS samples shared interface counters once per second.'},'Refresh',select);
 Object.assign(label.style,{display:'inline-flex',alignItems:'center',gap:'6px',margin:'0'});
 return label;
}
export function createTrafficWatch({element,actorId,onChange=()=>{}}){
 const selected=new Set(),listeners=new Set([onChange]),inputs=new Map();
 let seconds=trafficInterval(actorId);
 let pageIds=[];
 const pageBox=element('input',{type:'checkbox','aria-label':'Watch live traffic for visible users',onchange:()=>{
   const remove=pageIds.every(id=>selected.has(id))||selected.size>=500;
   for(const id of pageIds){
     if(remove)selected.delete(id);
     else if(selected.size<500)selected.add(id);
   }
   notify();
 }});
 Object.assign(pageBox.style,{width:'16px',height:'16px',verticalAlign:'middle',cursor:'pointer',margin:'0'});
 function pageState(){
   const n=pageIds.filter(id=>selected.has(id)).length;
   pageBox.checked=n>0&&n===pageIds.length;
   pageBox.indeterminate=n>0&&n<pageIds.length;
   pageBox.disabled=!pageIds.length||(!n&&selected.size>=500);
   pageBox.title=selected.size>=500?'500 watching · clear selections to watch more':'Watch all eligible users on this page (500 total maximum)';
 }
 function setVisible(rows){
   pageIds=rows.filter(r=>r.online!==false&&r.traffic?.status!=='restricted').map(r=>r.id);
   pageState();
 }
 const count=element('span',{'aria-live':'polite'});
 const clear=element('button',{type:'button',class:'rf-button btn small','aria-label':'Clear live traffic selection',onclick:()=>{selected.clear();notify();}},'Clear');
 const controls=element('div',{role:'group','aria-label':'Live traffic'},trafficIntervalField(element,actorId,value=>{seconds=value;notify();}),count,clear);
 Object.assign(controls.style,{display:'inline-flex',flexWrap:'wrap',gap:'8px',alignItems:'center',fontSize:'12px',whiteSpace:'nowrap'});
 Object.assign(clear.style,{minHeight:'30px',height:'30px',paddingBlock:'0'});
 function paint(){
  pageState();
  const label=selected.size===500?'500 watching · limit reached':selected.size+' watching';
  if(count.textContent!==label)count.textContent=label;
  if(clear.disabled!==!selected.size)clear.disabled=!selected.size;
  for(const [input,entry] of inputs){
   if(!input.isConnected){inputs.delete(input);continue;}
   sync(input,entry);
  }
 }
 function notify(){paint();for(const fn of listeners)fn();}
 function sync(input,{id,restricted,offline}){
  input.checked=selected.has(id);
  const limit=!input.checked&&selected.size>=500;
  input.disabled=restricted||limit||offline&&!input.checked;
  input.title=restricted?'Requires permission to view user graphs.':limit?'Clear a selection to watch another user.':input.checked?'Stop watching live traffic':offline?'No current online session.':'Watch download and upload';
 }
 function checkbox(row){
  const entry={id:row.id,restricted:row.traffic?.status==='restricted',offline:row.online===false};
  const input=element('input',{type:'checkbox','aria-label':'Watch traffic for '+row.username+(row.ifname?' on '+row.ifname:''),onchange:()=>{
   if(input.checked&&!entry.restricted&&!entry.offline&&selected.size<500)selected.add(row.id);else selected.delete(row.id);
   notify();
  }});
  Object.assign(input.style,{width:'16px',height:'16px',verticalAlign:'middle',cursor:'pointer',margin:'0'});
  sync(input,entry);inputs.set(input,entry);return input;
 }
 paint();
 return{controls,checkbox,pageBox,setVisible,has:id=>selected.has(id),get seconds(){return seconds;},get size(){return selected.size;},
  // The existing unfiltered subscriber endpoint is permission scoped. Mask
  // nonselected rates locally when the exact ID query would exceed its bound.
  get query(){
   const ids=[...selected].join(',');
   return selected.size>100||ids.length>6000?'':'?watch='+ids;
  },
  mask(row){
   if(selected.has(row.id))return row;
   const masked=withheldRate(row,row.online);
   if(masked.traffic.status!=='restricted'&&row.online)masked.traffic.status='unwatched';
   masked.traffic.measured_sessions=null;return masked;
  },
  subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
  prune(ids){
   const before=selected.size;
   for(const id of selected)if(!ids.has(id))selected.delete(id);
   if(before!==selected.size)paint();
   else for(const input of inputs.keys())if(!input.isConnected)inputs.delete(input);
  },
  destroy(){inputs.clear();listeners.clear();selected.clear();}
 };
}

export function formatTrafficRate(value){
 if(!validRate(value))return '—';
 if(value>0&&value<0.1)return '<0.1 bit/s';
 const unit=value>=1e9?3:value>=1e6?2:value>=1e3?1:0;
 return (value/1000**unit).toLocaleString(undefined,{maximumFractionDigits:1})+' '+['bit/s','Kbit/s','Mbit/s','Gbit/s'][unit];
}

// Keep original timestamps for tooltips. Anchor freshness to the server's
// snapshot clock and charge the entire request duration against its lifetime.
const localObservation=Symbol('localObservation');
const observedTime=t=>t?.[localObservation]??Date.parse(t?.observed_at);
export function stableNasRates(previous,items,serverAt,startedAt,now){
 const prior=new Map(previous.map(row=>[row.id,row]));
 return items.map(item=>{
  const t=item.traffic;
  if(t.source!=='nas_interface_counters')return item;
  const age=serverAt-Date.parse(t.observed_at);
  if(t.status==='measured'&&age>=0)return {...item,traffic:{...t,[localObservation]:startedAt-age}};
  const old=prior.get(item.id);
  if(t.status!=='unavailable'||t.active_sessions!==1||t.measured_sessions!==0||
     old?.traffic?.source!==t.source||old.traffic.active_sessions!==1||
     !trafficRateView(old,'download',{now}).available||
     (item.uptime_seconds!=null&&old.uptime_seconds!=null&&item.uptime_seconds<old.uptime_seconds))return item;
  return {...item,traffic:old.traffic,download_bps:old.download_bps,upload_bps:old.upload_bps};
 });
}
export function trafficRateView(row,direction,{now=Date.now()}={}){
 const traffic=row?.traffic,download=direction==='download',name=download?'Download':'Upload';
 let reason='Waiting for a fresh, valid measurement.';
 if(traffic?.status==='restricted')reason='Traffic measurements require permission to view user graphs.';
 else if(traffic?.status==='unwatched')reason='Select Live to monitor download and upload.';
 else if(traffic?.status==='disabled')reason='Live traffic monitoring is disabled.';
 else if(!row?.online||traffic?.status==='offline')reason='No current online session.';
 else if(fromNas(row)&&!freshNasPresence(row,now))reason='NAS presence confirmation is stale or unavailable.';
 else if(row?.presence_source==='pppoe_only'&&traffic?.source!=='nas_interface_counters')reason='Waiting for live PPPoE counters.';
 else if(traffic?.status==='partial')reason='Not all online sessions have a fresh, valid measurement.';
 else if(traffic?.status==='measured'){
  const rule=SOURCES[traffic.source],observed=observedTime(traffic),fresh=rule&&traffic.complete===true&&Number.isFinite(observed)&&now>=observed&&now-observed<rule.freshness*1000&&validRate(row.download_bps)&&validRate(row.upload_bps)&&Number.isFinite(traffic.interval_seconds_min)&&traffic.interval_seconds_min>0&&Number.isFinite(traffic.interval_seconds_max)&&traffic.interval_seconds_max>=traffic.interval_seconds_min&&traffic.interval_seconds_max<=rule.maximumInterval;
  if(fresh){
   const seconds=n=>n.toLocaleString(undefined,{maximumFractionDigits:3}),interval=traffic.interval_seconds_min===traffic.interval_seconds_max?seconds(traffic.interval_seconds_min):seconds(traffic.interval_seconds_min)+'–'+seconds(traffic.interval_seconds_max),value=row[download?'download_bps':'upload_bps'];
   return{value,text:formatTrafficRate(value),title:`${name} from the subscriber’s perspective. ${traffic.source==='nas_interface_counters'?'PPP interface byte counters measured':'RADIUS accounting average'} over ${interval} ${interval==='1'?'second':'seconds'}; oldest contributing update ${beirutStamp(traffic.observed_at)}.`+presenceHelp(row,now),available:true};
  }
  reason='The last measurement is stale or unavailable. Waiting for a fresh update.';
 }
 return{value:null,text:'—',title:name+': '+reason+presenceHelp(row,now),available:false};
}

// A username-only match has no accounting fallback. Explicitly clear metadata
// so retaining the existing table row cannot preserve an earlier live badge.
function withdrawPresence(row,now){
 if(row.presence_source==='pppoe_only')return {...withheldRate(row,false),presence_source:undefined,presence_observed_at:null,last_accounting_at:null,accounting_fresh:false};
 return {...withheldRate(row,Boolean(row.online)&&freshAccounting(row,now)),checking:row.presence_source==='verified_owner',presence_observed_at:null};
}
export function unavailableOnlineTraffic(rows,{now=Date.now()}={}){return rows.map(row=>row.presence_source==='verified_owner'&&freshNasPresence(row,now)?withheldRate(row,row.online):fromNas(row)?withdrawPresence(row,now):withheldRate(row,row.online));}
export function expireNasPresence(rows,{now=Date.now()}={}){return rows.map(row=>fromNas(row)&&!freshNasPresence(row,now)?withdrawPresence(row,now):row);}

// Keep the display clock out of subscriber searches, edits and downloads.
// The row copies made by the traffic watch preserve symbol properties.
const uptimeSample=Symbol('uptime');
export function currentUptime(row,at=performance.now()){
 if(!row.online)return null;
 const sample=row[uptimeSample];
 if(!sample)return row.uptime_seconds??null;
 const elapsed=Math.max(0,at-sample.at);
 if(elapsed>=sample.remaining)return null;
 // The accounting lifetime is a whole number of seconds. Carry the
 // fractional second through each poll so it cannot restart the clock.
 return sample.seconds+Math.floor((elapsed+(180000-sample.remaining)%1000)/1000);
}
export function validateOnlineTrafficSnapshot(value){
 if(!value||!Array.isArray(value.items)||value.items.length>100000||value.complete!==true||value.truncated!==false||value.total!==value.items.length||!validTime(value.observed_at)||![1,10].includes(value.poll_min_interval_seconds??10)||Object.hasOwn(value,'reader_status')&&!READER_STATES.includes(value.reader_status))throw Error('Invalid online traffic response');
 const seen=new Set(),received=performance.now();
 return{...value,items:value.items.map(row=>{
  if(!row||typeof row.id!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(row.id)||seen.has(row.id)||row.online!==true||!['none','fiber','dsl'].includes(row.line_type)||typeof row.archived!=='boolean'||!row.traffic||!Object.hasOwn(SOURCES,row.traffic.source)||!STATES.includes(row.traffic.status)||![row.download_bps,row.upload_bps].every(rate=>rate===null||validRate(rate)))throw Error('Invalid online traffic item');
  const presence=PRESENCE_FIELDS.some(key=>Object.hasOwn(row,key));
  if(presence){
   const accounting=row.presence_source==='nas_api'&&validTime(row.last_accounting_at)&&typeof row.accounting_fresh==='boolean';
   const usernameOnly=row.presence_source==='pppoe_only'&&row.accounting_fresh===false&&row.last_accounting_at===null
     &&(row.traffic.source==='nas_interface_counters'||(row.download_bps===null&&row.upload_bps===null&&row.traffic.status!=='measured'));
   const verified=row.presence_source==='verified_owner'&&row.accounting_fresh===false&&
     (row.last_accounting_at===null||validTime(row.last_accounting_at))&&row.traffic.source==='nas_interface_counters';
   if(!validTime(row.presence_observed_at)||!(verified||accounting||usernameOnly))throw Error('Invalid online presence metadata');
  }
  const seconds=row.uptime_seconds,remaining=row.uptime_valid_for_ms;
  const timed=seconds!==undefined||remaining!==undefined;
  if(timed&&(!Number.isSafeInteger(seconds)||seconds<0||!Number.isInteger(remaining)||remaining<1||remaining>180000))
    throw Error('Invalid session uptime');
  seen.add(row.id);return{id:row.id,online:true,line_type:row.line_type,archived:row.archived,download_bps:row.download_bps,upload_bps:row.upload_bps,traffic:row.traffic,
   ...(timed?{[uptimeSample]:{seconds,remaining,at:received}}:{}),
   ...(presence?Object.fromEntries(PRESENCE_FIELDS.map(key=>[key,row[key]])):{})};
 })};
}

export function mergeOnlineTraffic(rows,items,{onlineOnly=false,now=Date.now()}={}){
 const byId=new Map(items.map(row=>[row.id,row]));
 return rows.filter(row=>!onlineOnly||byId.has(row.id)).map(row=>{
  const current=byId.get(row.id);
  if(current){const merged={...row,checking:false,online:true,download_bps:current.download_bps,upload_bps:current.upload_bps,traffic:current.traffic,...Object.fromEntries(PRESENCE_FIELDS.map(key=>[key,current[key]]))};
   if(current[uptimeSample])merged[uptimeSample]=current[uptimeSample];
   else if(current.presence_source==='verified_owner'){merged[uptimeSample]=undefined;merged.uptime_seconds=null;}
   return expireNasPresence([merged],{now})[0];}
  return{...row,checking:false,[uptimeSample]:undefined,uptime_seconds:null,presence_source:undefined,presence_observed_at:undefined,last_accounting_at:undefined,accounting_fresh:undefined,online:false,download_bps:null,upload_bps:null,traffic:{source:'radius_accounting_interval',status:'offline',complete:false,observed_at:null,active_sessions:0,measured_sessions:0,interval_seconds_min:null,interval_seconds_max:null,freshness_seconds:180}};
 });
}

export function retainTrafficRows(previous,next){const byId=new Map(previous.map(row=>[row.id,row]));return next.map(row=>{const old=byId.get(row.id);return old?Object.assign(old,row):row;});}
export function sameTrafficDirectory(previous,next){return previous.length===next.length&&previous.every((row,index)=>row.id===next[index]?.id&&row.online===next[index].online&&!!row.checking===!!next[index].checking);}
export function createTrafficCellBindings(element,{clock=Date.now}={}){
 const bindings=new Map();
 const paint=(node,row,direction)=>{
  const value=trafficRateView(row,direction,{now:clock()});
  if(node.textContent===value.text&&node.title===value.title)return;
  if(node.textContent!==value.text)node.textContent=value.text;
  if(node.title!==value.title)node.title=value.title;
  node.setAttribute('aria-label',value.title+' '+value.text);
 };
 return{render(row,direction){const node=element('span',{});if(node.style)Object.assign(node.style,{display:'inline-block',width:'15ch',whiteSpace:'nowrap',fontVariantNumeric:'tabular-nums'});paint(node,row,direction);bindings.set(node,{id:row.id,direction});return node;},update(rows){const byId=new Map(rows.map(row=>[row.id,row]));for(const[node,binding]of bindings){if(!node.isConnected){bindings.delete(node);continue;}const row=byId.get(binding.id);if(row)paint(node,row,binding.direction);}},clear(){bindings.clear();}};
}

/** One bounded list request per refresh. The full directory reloads only when online membership changes. */
export function createOnlineUsersPoller({watch,backgroundDirectory=false,initialRows=[],loadTraffic,reloadRows,onRows=()=>{},onState=()=>{},isActive=()=>true,eligible=()=>true,onlineOnly=false,requireCompleteMembership=onlineOnly,documentRef=globalThis.document,schedule=setTimeout,cancel=clearTimeout,intervalMs=10000,startImmediately=false,clock=Date.now}={}){
 if(typeof loadTraffic!=='function'||typeof reloadRows!=='function'||!Number.isFinite(intervalMs)||intervalMs<1000)throw new TypeError('Invalid online traffic poller');
 let loadingDirectory=false,readyDirectory=null;
 initialRows=initialRows.map(localOnlineRow).filter(row=>!onlineOnly||row.online);
 let rows=initialRows,stopped=false,busy=false,timer=null,presenceTimer=null,controller=null,epoch=0,resumeRequested=false,cadenceMs=intervalMs,lastDirectoryAttempt=-Infinity,readerStatus,source=initialRows.length&&initialRows.every(row=>row.traffic?.source==='nas_interface_counters')?'nas_interface_counters':'radius_accounting_interval';
 let membership=new Set(rows.filter(row=>row.online).map(row=>row.id));
 const active=()=>!stopped&&isActive(),hidden=()=>Boolean(documentRef?.hidden);
 if(watch){rows=rows.map(watch.mask);cadenceMs=watch.seconds*1000;}
 const state=value=>{if(active())onState(value,{source,poll_interval_seconds:cadenceMs/1000,reader_status:readerStatus,watching:watch?.size});};
 let nasDeadline=Infinity;
 function queue(startedAt=clock()){
  cancel(timer);timer=null;if(!active()||hidden())return;
  let delay=cadenceMs;
  if(watch&&cadenceMs<10000&&Number.isFinite(nasDeadline)){
   const at=clock(),elapsed=Math.max(0,at-startedAt);
   // The registered users endpoint allows at most one scheduled start per second.
   delay=Math.max(1000-elapsed,trafficPollDelay(cadenceMs,elapsed,nasDeadline-at));
  }
  timer=schedule(()=>void refresh(),delay);
 }
 function watchedObservation(row){
  const traffic=row.traffic;
  return traffic?.source==='nas_interface_counters'&&traffic.status==='measured'&&traffic.complete&&watch?.has(row.id)?observedTime(traffic):NaN;
 }
 function queuePresenceExpiry(){
  cancel(presenceTimer);presenceTimer=null;if(!active()||hidden())return;const at=clock();let accountingDeadline=Infinity;
  nasDeadline=Infinity;
  for(const row of rows)if(row.online){
   if(freshNasPresence(row,at))nasDeadline=Math.min(nasDeadline,Date.parse(row.presence_observed_at)+4000);
   else if(row.presence_source==='nas_api'&&freshAccounting(row,at))accountingDeadline=Math.min(accountingDeadline,Date.parse(row.last_accounting_at)+180000);
   const observed=watchedObservation(row);
   if(at>=observed&&at-observed<4000)nasDeadline=Math.min(nasDeadline,observed+4000);
  }
  const deadline=Math.min(nasDeadline,accountingDeadline);
  if(Number.isFinite(deadline))presenceTimer=schedule(()=>{
   presenceTimer=null;if(!active()||hidden())return;
   const now=clock();
   rows=expireNasPresence(rows,{now}).map(row=>now-watchedObservation(row)>=4000?withheldRate(row,row.online):row);
   onRows(rows,null);queuePresenceExpiry();
  },Math.max(1,deadline-at));
 }
 async function refresh(){
  if(!active()||busy)return;if(hidden()){state('paused');return;}
  busy=true;cancel(timer);timer=null;const ticket=++epoch,startedAt=clock();controller=new AbortController();if(!watch||ticket===1)state('refreshing');
  const current=()=>active()&&!hidden()&&ticket===epoch;
  try{
   const snapshot=validateOnlineTrafficSnapshot(await loadTraffic({signal:controller.signal,query:watch?.query??''}));if(!current())return;
   snapshot.items=snapshot.items.filter(row=>localOnlineRow(row).online);
   snapshot.total=snapshot.items.length;
   const fastPolling=snapshot.poll_min_interval_seconds===1,items=snapshot.items.filter(eligible);
   if(watch){
    const permitted=new Set(items.filter(row=>row.traffic.status!=='restricted').map(row=>row.id));
    if(!fastPolling||snapshot.reader_status==='live'&&!snapshot.ownership_pending)watch.prune(permitted);
    snapshot.items=snapshot.items.map(watch.mask);
   }
   const sources=new Set(items.filter(row=>!watch||watch.has(row.id)).map(row=>row.traffic.source));
   cadenceMs=fastPolling?(watch?.seconds??1)*1000:10000;readerStatus=snapshot.reader_status;source=sources.size>1?'mixed':sources.size===1?[...sources][0]:'none';
   const next=new Set(items.map(row=>row.id)),known=new Set(rows.map(row=>row.id)),unknown=items.some(row=>!known.has(row.id));let directory=readyDirectory??rows,pending=false;
   const refreshed=!!readyDirectory;readyDirectory=null;
   if(fastPolling?unknown&&!refreshed:next.size!==membership.size||[...next].some(id=>!membership.has(id))){
    if(fastPolling&&(loadingDirectory||clock()-lastDirectoryAttempt<10000))pending=true;
    else if(fastPolling&&backgroundDirectory){
     // A slow membership lookup must never stall the next counters or uptime poll.
     lastDirectoryAttempt=clock();pending=true;loadingDirectory=true;
     Promise.resolve(reloadRows({signal:controller.signal})).then(fresh=>{
      if(active()&&!hidden()&&Array.isArray(fresh))readyDirectory=fresh;
     }).catch(()=>{}).finally(()=>{loadingDirectory=false;});
    }
    else{
    lastDirectoryAttempt=clock();
    if(fastPolling&&!watch){rows=mergeOnlineTraffic(rows,items,{onlineOnly,now:clock()});onRows(rows,snapshot);queuePresenceExpiry();state('list_pending');}
    else if(fastPolling&&watch){
     // Update the expiry timer before awaiting a potentially slow directory.
     const stamps=new Map(items.filter(r=>r.presence_source==='verified_owner').map(r=>[r.id,r.presence_observed_at]));
     if(stamps.size){
      rows=rows.map(row=>row.presence_source==='verified_owner'&&stamps.has(row.id)?{...row,presence_observed_at:stamps.get(row.id)}:row);
      queuePresenceExpiry();
     }
    }
    const fresh=await reloadRows({signal:controller.signal});if(!current())return;
    if(!Array.isArray(fresh))throw Error('Invalid user directory response');directory=fresh;
    }
   }
   // Queueing before the server sampled the counters cannot age those counters.
   const waited=Number.isSafeInteger(snapshot.before_sample_ms)&&snapshot.before_sample_ms>0
    ?Math.min(snapshot.before_sample_ms,Math.max(0,clock()-startedAt)):0;
   const rates=watch&&fastPolling&&readerStatus==='live'?stableNasRates(rows,items,Date.parse(snapshot.observed_at),startedAt+waited,clock()):items;
   const merged=mergeOnlineTraffic(directory,rates,{onlineOnly,now:clock()}),resolved=new Set(merged.map(row=>row.id));
   if(snapshot.ownership_pending&&!onlineOnly){
    const uncertain=new Set(rows.filter(r=>r.checking||r.presence_source==='verified_owner').map(r=>r.id));
    for(const r of merged)if(!r.online&&uncertain.has(r.id))r.checking=true;
   }
   if(requireCompleteMembership&&items.some(row=>!resolved.has(row.id))){if(fastPolling)pending=true;else throw Error('Online membership changed during refresh');}
   rows=watch?merged.map(watch.mask):merged;membership=next;onRows(rows,snapshot);queuePresenceExpiry();state(pending?'list_pending':'live');
  }catch{
   if(current()){rows=unavailableOnlineTraffic(rows,{now:clock()});onRows(rows,null);queuePresenceExpiry();state('unavailable');}
  }finally{busy=false;controller=null;if(resumeRequested&&active()&&!hidden()){resumeRequested=false;void refresh();}else queue(startedAt);}
 }
 function visibility(){if(!active())return;if(hidden()){++epoch;resumeRequested=false;cancel(timer);timer=null;cancel(presenceTimer);presenceTimer=null;controller?.abort();rows=unavailableOnlineTraffic(rows,{now:clock()});onRows(rows,null);state('paused');}else{const expired=expireNasPresence(rows,{now:clock()});if(expired.some((row,index)=>row!==rows[index])){rows=expired;onRows(rows,null);}queuePresenceExpiry();state('live');if(busy)resumeRequested=true;else void refresh();}}
 const unsubscribe=watch?.subscribe(()=>{
  if(!active())return;
  ++epoch;controller?.abort();cancel(timer);timer=null;rows=rows.map(watch.mask);onRows(rows,null);
  if(hidden())return;
  if(busy)resumeRequested=true;else void refresh();
 });
 documentRef?.addEventListener('visibilitychange',visibility);if(hidden())visibility();else{const expired=expireNasPresence(rows,{now:clock()});if(expired.some((row,index)=>row!==rows[index])){rows=expired;onRows(rows,null);}queuePresenceExpiry();if(startImmediately)void refresh();else{queue();state('live');}}
 return{refresh,stop(){if(stopped)return;stopped=true;unsubscribe?.();++epoch;cancel(timer);cancel(presenceTimer);controller?.abort();documentRef?.removeEventListener('visibilitychange',visibility);},get busy(){return busy;}};
}

export function onlineTrafficStateLabel(state,{source='radius_accounting_interval',poll_interval_seconds=10,reader_status,watching}={}){
 if(watching===0&&['refreshing','live'].includes(state)&&(!reader_status||['live','not_configured'].includes(reader_status)))return 'Select Live to watch traffic';
 const interval=`${poll_interval_seconds} second${poll_interval_seconds===1?'':'s'}`,neutral=`Rates · refresh every ${interval}`;
 const readerLabels={credentials_required:'NAS API login required',disabled:'RADIUS collector disabled',connecting:'Connecting to NAS',stale:'NAS measurements stale',nas_disabled:'NAS reader disabled',unreachable:'NAS unreachable',authentication_failed:'NAS API authentication failed',protocol_error:'NAS API response unavailable',configuration_error:'NAS API configuration required'};
 const label=Object.hasOwn(readerLabels,reader_status)?`${readerLabels[reader_status]} · refresh every ${interval}`:!reader_status||source==='none'?neutral:reader_status==='live'&&source==='nas_interface_counters'?`Live · every ${interval}`:reader_status==='live'&&source==='mixed'?`Live + accounting · every ${interval}`:source==='radius_accounting_interval'?`Accounting · ${poll_interval_seconds===10?'every':'refresh every'} ${interval}`:neutral;
 return{live:label,refreshing:'Refreshing rates…',list_pending:'Rates · refreshing user list',paused:'Rate updates paused while this tab is hidden',unavailable:'Rates unavailable · retrying automatically'}[state]||'Traffic rates';
}

// Translate saved subscriber links from older dashboard versions.
export function pulseSubscriberRoute(search){
 const query=new URLSearchParams(search);
 const filter=query.get('filter');
 query.delete('filter');
 if(!query.has('status')&&['online','offline','active','inactive','stopped','expired','expiring_soon'].includes(filter))
  query.set('status',filter);
 return '/users'+(query.size?'?'+query:'');
}
