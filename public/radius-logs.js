import {referenceElement as el,referenceIcon as icon} from './reference-layout.js';
import {csvCell} from './reference-csv.js';
import {createPppoeSyslog} from './pppoe-syslog.js';

const CATEGORIES=['all','authentication','accounting','coa','system'];
const SYSLOG='pppoe-syslog',TABS=[...CATEGORIES,SYSLOG];
const OUTCOMES=['accepted','rejected','ignored','attempted','acknowledged','failed','warning','info','challenge','observed','unconfirmed'];
const SEVERITIES=['info','warning','error'];
const LABELS={credential_mismatch:'Password verification failed',all:'All',authentication:'Authentication',accounting:'Accounting',coa:'CoA',system:'System',info:'Info',warning:'Warning',error:'Error',accepted:'Accepted',rejected:'Rejected',ignored:'Ignored',attempted:'Attempted',acknowledged:'Acknowledged',failed:'Failed',challenge:'Challenge',observed:'Observed',unconfirmed:'Unconfirmed'};
const RANGES={'15m':900000,'1h':3600000,'24h':86400000,'7d':604800000};
const DETAIL_FIELDS={source:'Source',reason:'Reason',http_status:'HTTP status',duration_ms:'Duration (ms)',attempt:'Attempt',error_cause:'RADIUS error cause',transport_error:'Transport result',reported_at:'Reported at',packet_type:'Accounting packet',auth_method:'Authentication method',duplicate:'Duplicate',applied:'Applied',nas_deleted:'NAS removed',session_id:'Session ID',action_id:'Action ID'};
const enumRule=values=>value=>values.includes(value);
const numericRule=(min,max)=>value=>Number.isSafeInteger(value)&&value>=min&&value<=max;
const DETAIL_RULES={source:enumRule(['policy_backend','freeradius_post_auth','accounting_backend','coa_sender','node_service','netflow_collector','freeradius_file','freeradius_journal']),reason:enumRule(['nas_unregistered','subscriber_unknown','inactive_or_unpaid','mac_binding','time_quota','invalid_request','policy_rejected','backend_error','out_of_order','nas_deleted','credential_mismatch']),http_status:numericRule(100,599),duration_ms:numericRule(0,60000),attempt:numericRule(0,1000000),error_cause:numericRule(0,4294967295),transport_error:enumRule(['ETIMEDOUT','ENETUNREACH','EHOSTUNREACH','ECONNREFUSED','EACCES','EPERM','EADDRINUSE','ERR_SOCKET_BAD_PORT','UNKNOWN']),reported_at:value=>time(value),packet_type:enumRule(['Start','Interim-Update','Stop','Accounting-On','Accounting-Off','unknown']),auth_method:enumRule(['PAP','CHAP','MS-CHAP','EAP','unknown']),duplicate:value=>typeof value==='boolean',applied:value=>typeof value==='boolean',nas_deleted:value=>typeof value==='boolean',session_id:value=>typeof value==='string'&&/^[-A-Za-z0-9._:]{1,128}$/.test(value),action_id:value=>typeof value==='string'&&/^[-A-Za-z0-9._:]{1,128}$/.test(value)};
const CORE_FIELDS=[['id','Event ID'],['received_at','Received'],['type','Event type'],['code','Code'],['user_id','Subscriber ID'],['nas_id','NAS ID']];
const EXPORT_FIELDS=['event_at','received_at','category','type','code','severity','outcome','username','mac_address','nas_name','nas_ip','message','id'];
const MAC_ADDRESS=/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const text=(value,max=500)=>typeof value==='string'?value.slice(0,max).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,''):null;
function attemptedUsername(value){
 if(value===undefined||value===null)return null;
 if(typeof value!=='string'||!value.length||value.length>253||/[\u0000-\u001f\u007f-\u009f]/.test(value))throw Error('Invalid attempted username');
 const bytes=new TextEncoder().encode(value);
 if(bytes.length>253||new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)!==value)throw Error('Invalid attempted username');
 return text(value,253);
}
function clientMac(value){
 if(value===undefined||value===null)return null;
 if(typeof value!=='string'||!MAC_ADDRESS.test(value))throw Error('Invalid client MAC');
 return value;
}
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const time=value=>typeof value==='string'&&value.length<=32&&Number.isFinite(Date.parse(value));
const formattedTime=value=>time(value)?new Date(value).toLocaleString():'Not recorded';
const number=value=>integer(value)?value.toLocaleString():'—';
const label=value=>LABELS[value]||String(value||'').replace(/[_-]/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
const replace=(node,...children)=>node.replaceChildren(...children.flat(Infinity).filter(value=>value!==null&&value!==undefined&&value!==false));
const admin=actor=>actor?.role==='admin'&&!actor.read_only;
let nextId=0;

function safeEvent(source){
 if(!source||typeof source!=='object'||!time(source.event_at)||!CATEGORIES.slice(1).includes(source.category)||!OUTCOMES.includes(source.outcome)||!SEVERITIES.includes(source.severity))throw Error('Invalid log event');
 const row={};for(const key of EXPORT_FIELDS)row[key]=key==='event_at'||key==='received_at'?time(source[key])?source[key]:null:key==='username'?attemptedUsername(source[key]):key==='mac_address'?clientMac(source[key]):text(source[key],key==='message'?500:160);
 if(typeof source.code==='number'&&Number.isSafeInteger(source.code))row.code=String(source.code);
 row.user_id=text(source.user_id,128);row.nas_id=text(source.nas_id,128);row.details={};
 if(source.details&&typeof source.details==='object'&&!Array.isArray(source.details))for(const key of Object.keys(DETAIL_FIELDS)){const value=source.details[key];if(DETAIL_RULES[key](value))row.details[key]=value;}
 if(!row.id||!row.type||!row.message)throw Error('Incomplete log event');return row;
}

function safePage(value,{exporting=false}={}){
 if(!value||!Array.isArray(value.items)||value.items.length>(exporting?10000:100)||!value.coverage||typeof value.coverage.available!=='boolean')throw Error('Invalid log response');
 if(!exporting&&(!integer(value.total)||!integer(value.snapshot)||!time(value.generated_at)||!time(value.from)||!time(value.to)||!integer(value.page)||value.page<1||!integer(value.page_size)||value.page_size<1||value.page_size>100))throw Error('Invalid log page');
 return{...value,items:value.items.map(safeEvent),nas_options:Array.isArray(value.nas_options)?value.nas_options.filter(n=>n&&typeof n.id==='string'&&typeof n.name==='string'&&typeof n.ip==='string').slice(0,10000):[]};
}
function safeNative(value){
 const states=['available','missing','unavailable'],c=value?.coverage;
 if(!value||typeof value.supported!=='boolean'||!time(value.observed_at)||!Array.isArray(value.events)||value.events.length>100||!c||!states.includes(c.file)||!states.includes(c.journal)||!time(c.since)||c.maximum_events!==100||typeof c.truncated!=='boolean'||c.sanitized!==true)throw Error('Invalid daemon diagnostics');
 const events=value.events.map(safeEvent);if(events.some(row=>row.category!=='system'||row.type!=='daemon'||!['freeradius_file','freeradius_journal'].includes(row.details.source)))throw Error('Invalid daemon source');return{supported:value.supported,observed_at:value.observed_at,events,coverage:c};
}

export function radiusLogCsv(rows){
 return '\uFEFF'+[EXPORT_FIELDS.map(csvCell).join(','),...rows.map(source=>{const row=safeEvent(source);return EXPORT_FIELDS.map(key=>csvCell(row[key]??'')).join(',');})].join('\r\n');
}

function control(labelText,callback,{symbol,primary=false,quiet=false,...props}={}){
 return el('button',{type:'button',class:'rl-button'+(primary?' rl-button--primary':'')+(quiet?' rl-button--quiet':''),onclick:callback,...props},symbol?icon(symbol):null,el('span',{},labelText));
}

/** Operational event viewer shared by both dashboard shells. */
export function createRadiusLogs({api,actor={},toast=()=>{},style='clearline'}={}){
 let disposeCurrent=null,generation=0;
 function destroy(){generation++;disposeCurrent?.();disposeCurrent=null;}
 async function render(main,query=new URLSearchParams()){
  destroy();const ticket=generation;
  if(!admin(actor)){replace(main,el('div',{class:'radius-logs'},el('h1',{},'RADIUS Logs'),el('p',{role:'alert'},'RADIUS logs are available to administrators.')));return;}
  let disposed=false,fetching=false,exporting=false,queued=false,filterTurn=0,timer=null,data=null,nativeData=null,page=1,pageSize=50,snapshot=null,rangeFence=null,userPaused=false,lastSuccess=null,loadError='',exportNotice='',nativeError='';
  const expanded=new Set(),listeners=[],urls=new Set(),urlTimers=new Set();
  const filters={category:CATEGORIES.includes(query.get('category'))?query.get('category'):'all',outcome:OUTCOMES.includes(query.get('outcome'))?query.get('outcome'):'',severity:SEVERITIES.includes(query.get('severity'))?query.get('severity'):'',q:(query.get('q')||'').slice(0,120),user:(query.get('user')||'').slice(0,253),nas_id:(query.get('nas_id')||'').slice(0,128),range:'24h',from:'',to:''};
  const localDate=value=>{if(!time(value))return '';const date=new Date(value);return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);};
  if(time(query.get('from'))&&time(query.get('to'))){filters.range='custom';filters.from=localDate(query.get('from'));filters.to=localDate(query.get('to'));}
  const root=el('section',{class:'radius-logs','aria-label':'RADIUS logs'});
  const active=()=>!disposed&&ticket===generation&&main.isConnected;
  let syslogActive=query.get('category')===SYSLOG;
  const listen=(target,name,callback)=>{target.addEventListener(name,callback);listeners.push(()=>target.removeEventListener(name,callback));};
  disposeCurrent=()=>{disposed=true;filterTurn++;clearTimeout(timer);syslog.destroy();for(const remove of listeners)remove();for(const id of urlTimers)clearTimeout(id);for(const url of urls)URL.revokeObjectURL(url);urls.clear();expanded.clear();};
  const updated=el('span',{class:'rl-updated'}),liveState=el('span',{class:'rl-live-state'}),rangeState=el('span'),warning=el('div',{class:'rl-alert rl-alert--error',role:'alert',hidden:true}),exportState=el('p',{class:'rl-alert',role:'status',hidden:true});
  const pause=control('Pause live',()=>{userPaused=!userPaused;paintState();schedule();},{symbol:'activity'});
  const refresh=control('Refresh',()=>{if(page===1){snapshot=null;rangeFence=null;}void load();},{symbol:'refresh'});
  const download=control('Download logs',()=>void downloadLogs(),{symbol:'download',primary:true,disabled:true,'aria-label':'Download filtered application logs'});
  const tabbar=el('div',{class:'rl-tabs',role:'tablist','aria-label':'RADIUS log categories'}),tabs=new Map(),panelId='rl-events-'+(++nextId);
  function selectTab(category){
   if(category===(syslogActive?SYSLOG:filters.category))return;
   syslogActive=category===SYSLOG;
   if(syslogActive){
    filterTurn++;queued=false;clearTimeout(timer);nativeSection.hidden=true;paintState();void syslog.load();
   }else{
    filters.category=category;resetAndLoad();
   }
  }
  for(const category of TABS){
   const tab=el('button',{type:'button',role:'tab',class:'rl-tab',id:'rl-tab-'+(++nextId),'aria-controls':category===SYSLOG?panelId+'-syslog':panelId,onclick:()=>selectTab(category)},category===SYSLOG?'PPPoE syslog':label(category));
   tabs.set(category,tab);tabbar.append(tab);
  }
  listen(tabbar,'keydown',event=>{const index=TABS.findIndex(c=>tabs.get(c)===event.target);if(index<0||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?TABS.length-1:(index+(event.key==='ArrowRight'?1:-1)+TABS.length)%TABS.length;tabs.get(TABS[next]).focus();tabs.get(TABS[next]).click();});
  const syslog=createPppoeSyslog({api,active,control,id:panelId+'-syslog',tabId:tabs.get(SYSLOG).id,query:syslogActive?query:new URLSearchParams()});
  const actions=el('div',{class:'rl-actions'},pause,refresh,download);
  const heading=el('div',{class:'rl-heading'},el('div',{class:'rl-heading-copy'},el('h1',{},style==='reference'?'RADIUS LOGS':'RADIUS Logs'),updated),actions,syslog.refresh);
  const filterForm=el('form',{class:'rl-filters','aria-label':'Filter RADIUS logs'}),inputs={};
  const field=(name,title,node,extra='')=>{inputs[name]=node;const id='rl-field-'+(++nextId);node.id=id;node.classList.add('rl-input');return el('label',{class:'rl-field '+extra,for:id},el('span',{},title),node);};
  const options=(items,empty)=>[el('option',{value:''},empty),...items.map(value=>el('option',{value},label(value)))];
  filterForm.append(field('q','Search',el('input',{type:'search',value:filters.q,maxlength:120,placeholder:'Event, user, MAC or address',autocomplete:'off'}),'rl-field--search'),field('outcome','Result',el('select',{},options(OUTCOMES,'All results'))),field('severity','Severity',el('select',{},options(SEVERITIES,'All severities'))),field('nas_id','NAS',el('select',{},el('option',{value:''},'All NASes'))),field('user','Username',el('input',{type:'text',value:filters.user,maxlength:253,placeholder:'Exact username or subscriber ID',autocomplete:'off'})),field('range','Time range',el('select',{},...Object.entries({'15m':'Last 15 minutes','1h':'Last hour','24h':'Last 24 hours','7d':'Last 7 days',custom:'Custom range'}).map(([value,title])=>el('option',{value},title))),'rl-field--time'));
  for(const key of ['outcome','severity','range'])inputs[key].value=filters[key];
  const apply=control('Apply filters',null,{type:'submit',primary:true}),clear=control('Clear',()=>{filterForm.reset();Object.assign(filters,{category:'all',outcome:'',severity:'',q:'',user:'',nas_id:'',range:'24h',from:'',to:''});for(const key of Object.keys(inputs))inputs[key].value=filters[key]??'';inputs.from.required=inputs.to.required=false;inputs.to.setCustomValidity('');inputs.user.setCustomValidity('');customRange.hidden=true;resetAndLoad();},{quiet:true});
  filterForm.append(el('div',{class:'rl-filter-buttons'},apply,clear));
  const customRange=el('div',{class:'rl-custom-range',hidden:filters.range!=='custom'},field('from','From (local time)',el('input',{type:'datetime-local',value:filters.from})),field('to','To (local time)',el('input',{type:'datetime-local',value:filters.to})),el('small',{},'Dates use this browser’s timezone and are sent to the server as UTC. Event capture is retained for up to 7 days.'));
  filterForm.append(customRange);
  inputs.from.required=inputs.to.required=filters.range==='custom';
  listen(inputs.range,'change',()=>{customRange.hidden=inputs.range.value!=='custom';inputs.from.required=inputs.to.required=inputs.range.value==='custom';inputs.to.setCustomValidity('');});
  listen(inputs.user,'input',()=>inputs.user.setCustomValidity(''));
  listen(filterForm,'submit',event=>{event.preventDefault();if(new TextEncoder().encode(inputs.user.value).length>253){inputs.user.setCustomValidity('Use a shorter username.');inputs.user.reportValidity();return;}if(!filterForm.reportValidity())return;if(inputs.range.value==='custom'&&(!inputs.from.value||!inputs.to.value||new Date(inputs.from.value)>new Date(inputs.to.value))){inputs.to.setCustomValidity('Choose an end time at or after the start.');inputs.to.reportValidity();return;}for(const key of Object.keys(filters))if(inputs[key])filters[key]=inputs[key].value;resetAndLoad();});
  listen(inputs.to,'input',()=>inputs.to.setCustomValidity(''));listen(inputs.from,'input',()=>inputs.to.setCustomValidity(''));
  const coverageCopy=el('div',{class:'rl-coverage-copy'}),coverageLabel=el('span',{},'Sources & retention · partial coverage'),coverage=el('details',{class:'rl-coverage'},el('summary',{},icon('info'),coverageLabel),coverageCopy);
  const statebar=el('div',{class:'rl-statebar'},liveState,rangeState,coverage);
  const table=el('table',{class:'rl-table'}),tbody=el('tbody');table.append(el('caption',{class:'rl-sr-only'},'Recorded RADIUS application events'),el('thead',{},el('tr',{},...[['','rl-toggle-column'],['Time','rl-time-column'],['Type','rl-type-column'],['Result',''],['Severity',''],['Username / MAC','rl-person-column'],['NAS','rl-person-column'],['Event','rl-event-column']].map(([name,cls])=>el('th',{scope:'col',class:cls},name||el('span',{class:'rl-sr-only'},'Details'))))),tbody);
  const empty=el('div',{class:'rl-empty',role:'status'},el('strong',{},'Loading RADIUS events…'),'Reading recorded application events.'),scroll=el('div',{class:'rl-table-scroll',tabindex:0,'aria-label':'RADIUS events, scroll horizontally for all columns'},table);
  const size=el('select',{class:'rl-input rl-page-size','aria-label':'Rows per page'},...[25,50,100].map(value=>el('option',{value,selected:value===pageSize},value)));
  const count=el('span'),pageCount=el('span'),previous=control('Previous',()=>{if(page>1&&!fetching){page--;expanded.clear();void load();}},{symbol:'chevron'}),next=control('Next',()=>{if(data&&page*pageSize<data.total&&!fetching){page++;expanded.clear();void load();}},{symbol:'chevron'});
  const footer=el('div',{class:'rl-table-footer'},el('label',{},'Rows per page',size),count,el('nav',{class:'rl-pages','aria-label':'Event pages'},previous,pageCount,next));
  previous.querySelector('svg').style.transform='rotate(180deg)';
  listen(size,'change',()=>{pageSize=Number(size.value);resetAndLoad();});
  const eventPanel=el('div',{id:panelId,role:'tabpanel'},filterForm,statebar,warning,exportState,empty,scroll,footer),nativeSection=el('section',{class:'rl-native',hidden:true,'aria-label':'Recent daemon events'});
  const workarea=el('div',{class:'rl-workarea'},tabbar,eventPanel,syslog.panel);root.append(heading,workarea,nativeSection);replace(main,root);
  listen(document,'visibilitychange',()=>{paintState();schedule();});

  function pauseReason(){return userPaused?'Paused by you':document.hidden?'Paused while this tab is hidden':page!==1?'Paused on an older page':expanded.size?'Paused while event details are open':exporting?'Paused during download':'';}
  function schedule(){clearTimeout(timer);if(active()&&!syslogActive&&!pauseReason()&&!fetching)timer=setTimeout(()=>void load(),10000);}
  function paintState(){
   if(!active())return;const reason=pauseReason();replace(liveState,icon(reason?'clock':'activity'),'Application events · '+(fetching?'Refreshing…':reason||'Live · every 10 seconds'));liveState.classList.toggle('is-paused',!!reason);pause.querySelector('span').textContent=userPaused?'Resume live':'Pause live';pause.setAttribute('aria-pressed',String(userPaused));
   updated.textContent=lastSuccess?'Updated '+formattedTime(lastSuccess):'Waiting for first update';refresh.disabled=fetching;apply.disabled=fetching;size.disabled=fetching;download.disabled=fetching||exporting||!data?.items.length;download.setAttribute('aria-busy',String(exporting));root.setAttribute('aria-busy',String(!syslogActive&&fetching));
   const selected=syslogActive?SYSLOG:filters.category;
   updated.hidden=actions.hidden=eventPanel.hidden=syslogActive;
   syslog.refresh.hidden=syslog.panel.hidden=!syslogActive;
   for(const [category,tab]of tabs){tab.setAttribute('aria-selected',String(category===selected));tab.tabIndex=category===selected?0:-1;}eventPanel.setAttribute('aria-labelledby',tabs.get(filters.category).id);
   previous.disabled=fetching||page<=1;next.disabled=fetching||!data||page*pageSize>=data.total;pageCount.textContent=data?'Page '+page+' of '+Math.max(1,Math.ceil(data.total/pageSize)):'Page —';
   warning.hidden=!loadError;replace(warning,loadError,loadError?control('Try again',()=>void load(),{quiet:true}):null);exportState.hidden=!exportNotice;exportState.textContent=exportNotice;
  }
  function params({exporting:forExport=false}={}){
   const result=new URLSearchParams({category:filters.category});for(const key of ['outcome','severity','q','user','nas_id'])if(filters[key])result.set(key,filters[key]);
   if((page>1||forExport)&&rangeFence){result.set('from',rangeFence.from);result.set('to',rangeFence.to);}else if(filters.range==='custom'){result.set('from',new Date(filters.from).toISOString());result.set('to',new Date(filters.to).toISOString());}else{const now=Date.now();result.set('from',new Date(now-(RANGES[filters.range]||RANGES['24h'])).toISOString());result.set('to',new Date(now).toISOString());}
   if(snapshot!==null&&(page>1||forExport))result.set('snapshot',String(snapshot));
   if(!forExport){result.set('page',String(page));result.set('page_size',String(pageSize));}return result;
  }
  function resetAndLoad(){filterTurn++;page=1;snapshot=null;rangeFence=null;expanded.clear();exportNotice='';paintState();drawNative();void load();}
  function drawCoverage(){
   const c=data.coverage||{};replace(coverageCopy,
    el('p',{},'Recorded application events only. Passwords, shared secrets and raw RADIUS packets are excluded. Earlier events are not reconstructed.'),
    el('p',{},'New connection events include the attempted username. Client MACs appear when supplied by the NAS. Older unknown usernames and missing MACs cannot be recovered.'),
    el('p',{},'Password verification failed identifies confirmed PAP or CHAP credential mismatches. Other rejected connections may have a different cause.'),
    el('p',{},'Capture started: '+formattedTime(c.capture_started_at)+'. Retention: '+number(c.retention_days)+' days; interim accounting: '+number(c.interim_retention_hours)+' hours.'),
    el('p',{},number(c.stored_events)+' stored · '+number(c.queued_events)+' queued · '+number(c.dropped_events)+' dropped · '+number(c.pruned_events)+' pruned. Capture '+(c.enabled===false?'disabled':'enabled')+'.'),
    el('p',{},'Capacity: '+number(c.max_rows)+' events and '+(integer(c.max_database_bytes)?(c.max_database_bytes/1048576).toLocaleString():'—')+' MiB database. Capacity limits can trim events sooner than the retention period.'),
    el('p',{},'Write-ahead log: '+(integer(c.wal_bytes)?(c.wal_bytes/1048576).toLocaleString(undefined,{maximumFractionDigits:2}):'—')+' MiB; '+(integer(c.wal_pressure_threshold_bytes)?(c.wal_pressure_threshold_bytes/1048576).toLocaleString():'—')+' MiB checkpoint threshold. A write batch can exceed this threshold; further writes pause if a reader prevents checkpointing.'),
    el('p',{},number(c.unclean_shutdowns)+' unclean shutdowns. An abrupt stop can leave gaps in queued observations; this is not an exact count of lost events. Last flush: '+formattedTime(c.last_flush_at)+'.'),
    el('p',{},'Oldest event: '+formattedTime(c.oldest_event_at)+'. Newest event: '+formattedTime(c.newest_event_at)+'. Coverage is partial; daemon diagnostics are shown separately on All and System.'),
    ['STORE_UNAVAILABLE','WRITE_FAILED','WAL_BUSY'].includes(c.error_code)?el('p',{},'Capture status: '+({STORE_UNAVAILABLE:'event store unavailable',WRITE_FAILED:'some event writes failed',WAL_BUSY:'storage checkpoint busy'}[c.error_code])+'.'):null);
   rangeState.textContent=formattedTime(data.from)+' – '+formattedTime(data.to);
   coverageLabel.textContent='Sources & retention · partial coverage'+(integer(c.dropped_events)&&c.dropped_events?' · '+number(c.dropped_events)+' dropped':'')+(integer(c.unclean_shutdowns)&&c.unclean_shutdowns?' · possible gaps':'');
  }
  function detailContent(row){
   const entries=['authentication','accounting','coa'].includes(row.category)||row.username||row.mac_address?[['Attempted username',row.username??'Not recorded'],['Client MAC reported by NAS',row.mac_address??'Not reported']]:[];
   entries.push(...CORE_FIELDS.flatMap(([key,title])=>row[key]!=null?[[title,key==='received_at'?formattedTime(row[key]):row[key]]]:[]));
   for(const [key,title]of Object.entries(DETAIL_FIELDS))if(Object.hasOwn(row.details,key)){const value=row.details[key];entries.push([title,key==='reported_at'?formattedTime(value):key==='reason'?label(value):typeof value==='boolean'?value?'Yes':'No':String(value)]);}
   return el('dl',{class:'rl-detail-grid'},...entries.map(([title,value])=>el('div',{},el('dt',{},title),el('dd',{},value))));
  }
  function drawRows(){
   if(!active()||!data)return;const currentIds=new Set(data.items.map(row=>row.id));for(const id of expanded)if(!currentIds.has(id))expanded.delete(id);
   replace(tbody,...data.items.flatMap(row=>{
    const detailId='rl-detail-'+(++nextId),detail=el('tr',{class:'rl-detail-row',id:detailId,hidden:!expanded.has(row.id)},el('td',{colspan:8},detailContent(row)));
    const toggle=control('Details',()=>{if(expanded.has(row.id))expanded.delete(row.id);else expanded.add(row.id);detail.hidden=!expanded.has(row.id);toggle.setAttribute('aria-expanded',String(expanded.has(row.id)));paintState();schedule();},{symbol:'chevron',quiet:true,class:'rl-button rl-button--quiet rl-button--icon rl-row-toggle','aria-label':'Details for '+label(row.type)+' at '+formattedTime(row.event_at),'aria-expanded':String(expanded.has(row.id)),'aria-controls':detailId});toggle.querySelector('span').remove();
    const tone=['failed','rejected'].includes(row.outcome)?'error':['warning','ignored','challenge'].includes(row.outcome)?'warning':['accepted','acknowledged'].includes(row.outcome)?'success':'';
    const connection=['authentication','accounting','coa'].includes(row.category),identity=el('td',{class:'rl-person-column'},el('bdi',{class:'rl-attempted-username',dir:'auto'},row.username||'Not recorded'),row.mac_address?el('small',{class:'rl-client-mac',title:'MAC reported by NAS','aria-label':'MAC reported by NAS '+row.mac_address},row.mac_address):connection?el('small',{class:'rl-client-mac',title:'The NAS did not report a valid client MAC.'},'MAC not reported'):null);
    return[el('tr',{},el('td',{class:'rl-toggle-column'},toggle),el('td',{class:'rl-time-column'},el('time',{datetime:row.event_at},formattedTime(row.event_at))),el('td',{class:'rl-type-column'},el('strong',{},label(row.category)),el('small',{},label(row.type))),el('td',{},el('span',{class:'rl-badge'+(tone?' rl-badge--'+tone:'')},label(row.outcome))),el('td',{},el('span',{class:'rl-badge'+(row.severity==='error'?' rl-badge--error':row.severity==='warning'?' rl-badge--warning':'')},label(row.severity))),identity,el('td',{class:'rl-person-column'},el('strong',{},row.nas_name||'Not identified'),row.nas_ip?el('small',{},row.nas_ip):null),el('td',{class:'rl-event-column'},row.message)),detail];
   }));
   scroll.hidden=data.items.length===0;empty.hidden=data.items.length!==0;replace(empty,el('strong',{},data.coverage.available===false?'Event capture is unavailable':'No matching RADIUS events'),data.coverage.available===false?'The application event store is unavailable. Check the System tab for recent daemon diagnostics.':'Try another time range or filter. Events appear after the server records new RADIUS activity.');
   count.textContent=data.total?number((page-1)*pageSize+1)+'–'+number(Math.min(page*pageSize,data.total))+' of '+number(data.total):'0 events';
   const selected=inputs.nas_id.value||filters.nas_id;replace(inputs.nas_id,el('option',{value:''},'All NASes'),...data.nas_options.map(n=>el('option',{value:n.id},n.name+' · '+n.ip)));if(selected&&!data.nas_options.some(n=>n.id===selected))inputs.nas_id.append(el('option',{value:selected},'Selected NAS'));inputs.nas_id.value=selected;drawCoverage();paintState();
  }
  function drawNative(){
   if(!active())return;nativeSection.hidden=syslogActive||!['all','system'].includes(filters.category);if(nativeSection.hidden)return;
   const c=nativeData?.coverage,header=el('div',{class:'rl-native-heading'},el('div',{},el('h2',{},'Recent daemon diagnostics'),el('p',{},'Up to 100 recognized FreeRADIUS messages from the last 24 hours. Application filters and CSV downloads do not apply to this separate source.')),nativeData?el('span',{class:'rl-updated'},'Observed '+formattedTime(nativeData.observed_at)):null);
   const coverageLine=c?el('div',{class:'rl-statebar'},'File: '+c.file+' · journal: '+c.journal+' · '+number(nativeData.events.length)+' shown'+(c.truncated?' · latest results limited':'')+(integer(c.hidden_lines)&&c.hidden_lines?' · '+number(c.hidden_lines)+' other lines excluded':'')):null;
   const error=nativeError?el('p',{class:'rl-alert rl-alert--error',role:'alert'},nativeError):null;
   let content;
   if(nativeData?.events.length){const rows=nativeData.events.map(row=>el('tr',{},el('td',{class:'rl-time-column'},formattedTime(row.event_at)),el('td',{},el('span',{class:'rl-badge'+(row.severity==='error'?' rl-badge--error':row.severity==='warning'?' rl-badge--warning':'')},label(row.severity))),el('td',{},row.details.source==='freeradius_file'?'FreeRADIUS file':'FreeRADIUS journal'),el('td',{class:'rl-event-column'},row.message)));
    content=el('div',{class:'rl-table-scroll',tabindex:0,'aria-label':'Recent daemon diagnostics, scroll horizontally for all columns'},el('table',{class:'rl-table'},el('caption',{class:'rl-sr-only'},'Recent sanitized FreeRADIUS daemon diagnostics'),el('thead',{},el('tr',{},...['Time','Severity','Source','Event'].map(name=>el('th',{scope:'col'},name)))),el('tbody',{},rows)));
   }else content=el('div',{class:'rl-empty',role:'status'},el('strong',{},nativeData?.supported===false?'Native diagnostics unavailable':nativeData?'No recognized daemon messages':nativeError?'Daemon diagnostics could not be loaded':'Reading daemon diagnostics…'),nativeData?.supported===false?'Daemon diagnostics require the installed Linux service agent.':nativeData?'No matching recognized messages were observed in this fixed window.':'Only sanitized diagnostic events are shown.');
   replace(nativeSection,header,el('div',{class:'rl-workarea'},error,coverageLine,content));
  }
  async function load(){
   if(!active()||syslogActive)return;if(fetching){queued=true;return;}fetching=true;queued=false;clearTimeout(timer);const turn=filterTurn;paintState();
   try{
    const includeNative=['all','system'].includes(filters.category),requests=[api('/reference/radius-logs?'+params(),{timeoutMs:15000})];if(includeNative)requests.push(api('/reference/radius-logs/native',{timeoutMs:15000}));
    const results=await Promise.allSettled(requests);if(!active()||turn!==filterTurn)return;
    if(includeNative){try{if(results[1].status!=='fulfilled')throw Error();nativeData=safeNative(results[1].value);nativeError='';}catch{nativeError=nativeData?'Daemon refresh failed. Showing the last successful diagnostics; they may be stale.':'Daemon diagnostics are unavailable. Application events remain separate.';}drawNative();}
    if(results[0].status!=='fulfilled')throw Error();const value=safePage(results[0].value);data=value;snapshot=value.snapshot;rangeFence={from:value.from,to:value.to};lastSuccess=value.generated_at;loadError='';drawRows();
   }
   catch{if(active()&&turn===filterTurn){loadError=data?'Refresh failed. Showing the last successful results; these events may be stale.':'RADIUS events could not be loaded. Try again.';if(!data){replace(empty,el('strong',{},'RADIUS events could not be loaded'),'Use Try again to check recorded events.');scroll.hidden=true;}paintState();}}
   finally{fetching=false;if(active()){paintState();if(queued){queued=false;void load();}else schedule();}}
  }
  async function downloadLogs(){
   if(!active()||exporting||!data)return;exporting=true;exportNotice='';clearTimeout(timer);paintState();const turn=filterTurn;
   try{const result=safePage(await api('/reference/radius-logs/export?'+params({exporting:true}),{timeoutMs:30000}),{exporting:true});if(!active()||turn!==filterTurn)return;const csv=radiusLogCsv(result.items),url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));urls.add(url);const link=el('a',{href:url,download:'nexus-radius-logs.csv'});document.body.append(link);link.click();link.remove();const id=setTimeout(()=>{URL.revokeObjectURL(url);urls.delete(url);urlTimers.delete(id);},1000);urlTimers.add(id);exportNotice=result.truncated?'Downloaded the first '+number(result.items.length)+' matching application events. Narrow the filters to include the remaining events.':'Downloaded '+number(result.items.length)+' application events. Daemon diagnostics are separate.';}
   catch{if(active())exportNotice='The log download could not be completed. Your filters are kept; try again.';}
   finally{exporting=false;if(active()){paintState();schedule();}}
  }
  paintState();drawNative();scroll.hidden=true;
  if(syslogActive)await syslog.load();else await load();
 }
 return{render,destroy};
}
