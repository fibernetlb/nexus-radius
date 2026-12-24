import {beirutTime} from './beirut-date.js';
import {referenceElement as el,referenceHeading as heading,referencePanel as panel,referenceTable as table} from './reference-layout.js';
import {createTrafficWatch,createTrafficCellBindings,trafficRateView,trafficPollDelay} from './online-traffic.js';

const labels={
 pppoe_local:'PPPoE server',this_radius:'This RADIUS',external_radius:'Other RADIUS',radius_owner:'RADIUS owner',
 accounting_only:'Accounting only',other_radius:'Configured target',proxy_target:'RADIUS proxy',
 unverified:'Owner unconfirmed',unavailable:'No owner data',conflict:'Conflicting records',unknown:'Owner unconfirmed'
};
export function sourceName(row){
 const label=labels[row.source]||labels.unknown;
 if(['this_radius','external_radius','radius_owner'].includes(row.source)&&row.owner)return label+' · '+row.owner;
 if(row.target&&row.source==='other_radius')return label+' · '+row.target+' · unconfirmed';
 if(row.target&&['unavailable','unverified'].includes(row.source))return label+' · target '+row.target;
 return label;
}
export const sourceHelp=row=>({
 pppoe_local:'The local login record matches this PPPoE instance, session and username.',
 this_radius:'Fresh accounting matches a login accepted by this RADIUS.'+(row.owner?' The PPPoE proxy confirms the session owner.':''),
 external_radius:'The PPPoE proxy reports this RADIUS server as the owner of the matching session. The current server priority may differ.',
 radius_owner:'The PPPoE proxy confirms the session owner. This dashboard has no matching local acceptance with fresh accounting.',
 accounting_only:'This RADIUS received accounting without a matching local acceptance. The PPPoE proxy did not identify the owner.',
 other_radius:'This is the configured destination. It cannot identify the RADIUS server that accepted this login.',
 proxy_target:'The configured destination is a proxy. No individual server has been confirmed for this session.',
 unavailable:'The PPPoE monitoring API supplied no matching owner or local login inventory. Check that the BNG dashboard and Nexus both support session ownership.',
 conflict:'Session identifiers, subscriber addresses or login records disagree. No owner is assumed.'
}[row.source]||'The PPPoE server did not identify a matching session owner or local login. A configured target alone cannot confirm a login.');
const availability={disabled:'RADIUS collection is off',nas_disabled:'NAS monitoring is off',unreachable:'NAS unreachable',authentication_failed:'Check NAS API login',credentials_required:'NAS API login required',not_configured:'NAS monitoring is not configured',configuration_error:'Check NAS configuration',protocol_error:'NAS reply unavailable',stale:'Waiting for a fresh NAS sample'};
export function clientRates(row,rate){
 const measured=rate&&Number.isFinite(rate.download_bps)&&Number.isFinite(rate.upload_bps);
 return {...row,online:true,download_bps:rate?.download_bps??null,upload_bps:rate?.upload_bps??null,
  traffic:{source:'nas_interface_counters',status:measured?'measured':'unavailable',complete:Boolean(measured),observed_at:rate?.observed_at??null,
   interval_seconds_min:rate?.interval_seconds??null,interval_seconds_max:rate?.interval_seconds??null}};
}

// Keep the four-second deadline on a monotonic clock. Client wall time can
// differ from RADIUS time, and another copy of a frame cannot renew it.
export function clientSampleWindow(data,started,received,previous){
 const observed=Date.parse(data.observed_at),legacy=data.server_time===undefined;
 const server=legacy?Date.now():Date.parse(data.server_time);
 if(!Number.isFinite(observed)||!Number.isFinite(server)||observed>server)return null;
 const elapsed=legacy?0:Math.max(0,received-started);
 const processing=Number.isFinite(data.processing_ms)?Math.max(0,Math.min(elapsed,data.processing_ms)):0;
 let expires=received+4000-(server-observed)-(elapsed-processing);
 if(previous?.observed===observed)expires=Math.min(previous.expires,expires);
 return expires>received?{observed,expires}:null;
}

// The first request after idle wakes demand-driven NAS sampling. The
// collector can still report its previous idle health until the next poll.
export function startingCounters(status,elapsed){
 return elapsed>=0&&elapsed<4000&&['connecting','stale','unreachable'].includes(status);
}

export function showPppoeClients(main,{actor,request,isActive,back}){
 if((actor.role!=='admin'&&!actor.navigation_permissions?.includes('view_pppoe_clients'))||actor.read_only)throw Error('Administrator access is required.');
 let sample;
 const clock=()=>sample?sample.observed+4000+(performance.now()-sample.expires):Date.now();
 const watch=createTrafficWatch({element:el,actorId:actor.id}),cells=createTrafficCellBindings(el,{clock});
 const state=el('span',{class:'rf-table-status',style:{fontVariantNumeric:'tabular-nums'}},'Reading PPPoE sessions…');
 const status=el('span',{class:'rf-table-status',role:'status'});
 const filter=el('select',{class:'rf-input','aria-label':'Filter by RADIUS source',style:{width:'auto'},onchange:()=>paint(true)},el('option',{value:''},'All sources'),...Object.entries(labels).map(([key,name])=>el('option',{value:key},name)));
 const grid=table({rows:[],onVisibleRows:watch.setVisible,liveRows:true,caption:'Connected PPPoE clients',search:'Search connected clients',pageSize:30,emptyText:'No matching sessions.',columns:[
  {key:'username',label:'Username',filter:true,render:row=>el('bdi',{},row.username)},
  {key:'instance',label:'Server',filter:true,render:row=>'PPPoE '+row.instance},
  {key:'source',label:'RADIUS / login source',value:sourceName,liveKey:sourceName,filter:true,render:row=>el('span',{class:'rf-status'+(['pppoe_local','this_radius','external_radius','radius_owner'].includes(row.source)?' is-success':''),title:sourceHelp(row)},sourceName(row))},
  {key:'ip',label:'Client IP',filter:true},{key:'ifname',label:'Interface',filter:true},
  {key:'live',label:el('label',{style:{whiteSpace:'nowrap',cursor:'pointer',display:'inline-flex',alignItems:'center',gap:'4px'}},watch.pageBox,'Live'),width:'1%',filter:false,sortable:false,align:'center',render:row=>watch.checkbox(row)},
  ...['download','upload'].map(direction=>({key:direction+'_bps',liveRate:true,label:direction==='download'?'Download':'Upload',filter:false,align:'right',
   value:row=>trafficRateView(row,direction,{now:clock()}).value,render:row=>cells.render(row,direction)}))
 ]});
 const bar=grid.querySelector('.rf-table-toolbar');
 Object.assign(bar.style,{flexWrap:'wrap',gap:'10px'});bar.append(filter,watch.controls);
 const help=el('span',{tabindex:'0',class:'rf-status',title:'Owner IPs come from a matching live PPPoE session. This RADIUS requires local acceptance and fresh accounting. A configured target alone cannot confirm the owner.'},'!');
 main.replaceChildren(heading('All PPPoE clients',[state,el('a',{class:'rf-button',href:back},'Online Users')]),panel('',el('div',{style:{display:'flex',alignItems:'center',gap:'8px',padding:'8px 12px'}},status,help),grid));
 let stopped=false,busy=false,timer,expiry,epoch=0,again=false,revision='',rows=[],rated=new Set(),opened=performance.now();
 const active=()=>!stopped&&isActive()&&!document.hidden;
 const label=(node,text)=>{if(node.textContent!==text)node.textContent=text;};
 function paint(directoryChanged){
  if(directoryChanged||grid.hasLiveQuery())grid.setRows(filter.value?rows.filter(row=>row.source===filter.value):rows);
  cells.update(rows);
 }
 function rateQuery(){
  if(watch.size<=100)return watch.query;
  // Positions are valid only for the exact server directory revision.
  return '?positions='+rows.filter(row=>watch.has(row.id)).map(row=>row.directoryIndex).join(',');
 }
 function updateDirectory(items){
  items=items.map((item,directoryIndex)=>({...item,directoryIndex}));
  // CLI ordering can change independently of the sessions. Append newcomers
  // after existing rows, keeping the operator's view steady between polls.
  const incoming=new Map(items.map(item=>[item.id,item]));
  const retained=[];
  for(const row of rows){
   const item=incoming.get(row.id);if(!item)continue;
   Object.assign(row,item);retained.push(row);incoming.delete(row.id);
  }
  for(const item of incoming.values())retained.push(watch.mask(clientRates(item,null)));
  rows=retained;
 }
 function updateRates(samples){
  const rates=new Map(samples.map(sample=>[sample.id,sample])),next=new Set();
  for(const row of rows){
   if(!rated.has(row.id)&&!watch.has(row.id))continue;
   if(watch.has(row.id))next.add(row.id);
   Object.assign(row,watch.mask(clientRates(row,rates.get(row.id))));
  }
  rated=next;
 }
 function pause(message,discard=false){
  clearTimeout(expiry);label(state,message);
  if(discard){revision='';rows=[];rated.clear();}
  label(status,rows.length?'Last known sessions · live readings unavailable':'No current readings');
  updateRates([]);paint(discard);
 }
 async function refresh(){
  if(!active())return;
  if(busy){again=true;return;}
  busy=true;clearTimeout(timer);const ticket=++epoch,started=performance.now();
  let deadline=Infinity,interval=watch.seconds*1000;
  try{
   const data=await request('/pppoe-clients'+rateQuery()+(revision?'&revision='+revision:''),{timeoutMs:5000});
   if(!active()||ticket!==epoch)return;
   if(data.status!=='live'){
    if(startingCounters(data.status,performance.now()-opened)){
     interval=1000;
     label(state,'Starting live traffic…');
     label(status,rows.length?'Last known sessions · reconnecting':'Collecting PPPoE counters…');
     return;
    }
    if(['connecting','stale'].includes(data.status))interval=1000;
    pause(availability[data.status]||'Connecting to NAS…',!['connecting','stale','unreachable'].includes(data.status));return;
   }
   opened=-Infinity;
   const next=clientSampleWindow(data,started,performance.now(),sample);
   if(!next){interval=1000;pause(availability.stale);return;}
   const changed=revision!==data.revision;
   if(changed&&!Array.isArray(data.items)||data.total!==(data.items??rows).length||!Array.isArray(data.rates))throw Error();
   sample=next;deadline=sample.expires;
   if(changed){
    updateDirectory(data.items);revision=data.revision;
    if(data.instances_ok===38)watch.prune(new Set(rows.map(row=>row.id)));
   }
   updateRates(data.rates);
   paint(changed);
   label(state,data.host+' · '+beirutTime(data.observed_at));
   const coverage=data.instances_ok===38?'All 38 servers':(data.instances_ok??0)+'/38 servers · partial list';
   label(status,data.total.toLocaleString()+' connected sessions · '+coverage);
   clearTimeout(expiry);expiry=setTimeout(()=>{
    if(!active())return;
    pause('Waiting for a fresh NAS sample');
   },Math.max(1,deadline-performance.now()));
  }catch(error){if(active()&&ticket===epoch)pause('Client list unavailable · retrying',[401,403].includes(error.status));}
  finally{
   busy=false;
   if(active()){
    if(again){again=false;void refresh();}
    else{
     const end=performance.now();
     timer=setTimeout(refresh,trafficPollDelay(interval,end-started,deadline-end));
    }
   }
  }
 }
 function visibility(){
  ++epoch;clearTimeout(timer);again=false;
  if(document.hidden)pause('Paused while hidden');
  else{opened=performance.now();void refresh();}
 }
 watch.subscribe(()=>{
  ++epoch;
  for(const row of rows)if(rated.has(row.id)&&!watch.has(row.id))Object.assign(row,watch.mask(row));
  paint(false);void refresh();
 });
 document.addEventListener('visibilitychange',visibility);void refresh();
 return()=>{stopped=true;epoch++;clearTimeout(timer);clearTimeout(expiry);document.removeEventListener('visibilitychange',visibility);watch.destroy();cells.clear();};
}
