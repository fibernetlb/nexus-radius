import {referenceElement as el,referenceIcon as icon,referenceButton as button,referenceDialog as dialog} from './reference-layout.js';
import {csvCell} from './reference-csv.js';
import {createAdminCells} from './admin-cells.js';

const portField={type:'number',required:true,min:1,max:65535,step:1};
const expiredPoolHelp='The NAS must already have a pool named expired and routing rules that restrict its traffic. Enter its IPv4 subnet. Nexus sends Framed-Pool = expired on eligible sign-ins. Leave blank to disable.';
function parseExpiredPool(raw){
 const value=raw.trim();
 if(!value)return '';
 const match=/^(\d{1,3}(?:\.\d{1,3}){3})\/([1-9]\d?)$/.exec(value);
 if(!match||Number(match[2])>32||match[1].split('.').some(part=>Number(part)>255||String(Number(part))!==part)){
  throw Error('Enter an IPv4 subnet with a prefix from /1 to /32, such as 192.0.2.0/24, or leave it blank.');
 }
 return value;
}
const inlineFields={
 name:{name:'name',label:'NAS name',required:true},
 ip:{name:'ip',label:'NAS address',required:true},
 type:{name:'type',label:'NAS type',type:'select',options:[{value:'',label:'Not set'},{value:'mikrotik',label:'Mikrotik'},{value:'linux',label:'Linux'}],parse:value=>value||null},
 api_user:{name:'api_user',label:'API user'},
 api_port:{name:'api_port',label:'API port',...portField},
 coa_port:{name:'coa_port',label:'CoA port',...portField},
 counters_enabled:{name:'counters_enabled',label:'Counters enabled',type:'checkbox'},
 ping_via_api:{name:'ping_via_api',label:'Ping through API',type:'checkbox'},
 exporter_ip:{name:'exporter_ip',label:'Flow exporter source IP',required:true},
 expired_pool_cidr:{name:'expired_pool_cidr',label:'Expired subscriber subnet',help:expiredPoolHelp,maxlength:48,parse:parseExpiredPool},
 rate_profile:{name:'rate_profile',label:'Shaper profile',type:'select',required:true,options:[{value:'filter-id',label:'Filter-Id'},{value:'dashboard-split',label:'Dashboard split'}]}
};

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH=/^[0-9a-f]{64}$/;
const ACTIVE=new Set(['queued','running']);
const number=value=>Number.isFinite(Number(value))?Number(value).toLocaleString():'0';
const date=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString():'Not observed';
const replace=(node,...children)=>node.replaceChildren(...children.flat(Infinity).filter(value=>value!==null&&value!==undefined&&value!==false));
let sequence=0;
function glyph(name){
 const paths={plus:'M12 5v14M5 12h14',copy:'M9 9h12v12H9zM15 9V3H3v12h6',edit:'m16 3 5 5-13 13H3v-5zM13 6l5 5',more:'M12 4a1 1 0 1 0 0 2 1 1 0 0 0 0-2M12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2M12 18a1 1 0 1 0 0 2 1 1 0 0 0 0-2',trash:'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7'};
 if(!paths[name])return icon(name);
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
 for(const [key,value]of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':1.7,'stroke-linecap':'round','stroke-linejoin':'round',class:'rf-icon','aria-hidden':'true',focusable:'false'}))svg.setAttribute(key,value);
 const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',paths[name]);svg.append(path);return svg;
}
function action(label,callback,options={}){
 const node=button(label,callback,options);
 if(options.nasIcon){node.prepend(glyph(options.nasIcon));node.removeAttribute('nasIcon');}
 return node;
}
function segmentKeys(group,controls,select){
 group.addEventListener('keydown',event=>{
  const entries=[...controls.entries()],index=entries.findIndex(([,node])=>node===event.target);if(index<0||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
  event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?entries.length-1:(index+(event.key==='ArrowRight'?1:-1)+entries.length)%entries.length;
  select(entries[next][0]);entries[next][1].focus();
 });
}
function help(label,text){
 const id='rf-nas-help-'+(++sequence),tip=el('span',{id,role:'tooltip',class:'rf-nas-tooltip'},text);
 const place=()=>{const bounds=trigger.getBoundingClientRect(),width=Math.min(270,window.innerWidth-32);tip.style.width=width+'px';tip.style.left=Math.max(16,Math.min(window.innerWidth-width-16,bounds.left))+'px';tip.style.top=Math.min(window.innerHeight-100,bounds.bottom+7)+'px';};
 const trigger=el('button',{type:'button',class:'rf-nas-help','aria-label':'Help: '+label,'aria-describedby':id,onmouseenter:place,onfocus:place},icon('info'));
 return el('span',{class:'rf-nas-help-wrap'},trigger,tip);
}
const errorText=failure=>failure?.status===403?'Your account cannot manage NAS settings.':failure?.status===409||failure?.status===428?'This NAS changed while you were editing. Your entries are kept here. Close this form and reload the NAS before trying again.':failure?.status===400?'Check the NAS address, expired subscriber subnet, required fields, ports and shared secret.':failure?.status===501?'That operation is not available on this installation.':'The result could not be confirmed. Close this form and check the NAS list before trying again.';

function checkedStatus(value){
 const timestamp=input=>input===null||typeof input==='string'&&input.length<=64&&Number.isFinite(Date.parse(input));
 const revision=input=>input===null||typeof input==='string'&&HASH.test(input);
 if(!value||typeof value!=='object'||typeof value.supported!=='boolean'||typeof value.busy!=='boolean'||typeof value.can_sync!=='boolean'||!revision(value.applied_revision)||!revision(value.current_revision)||typeof value.pending!=='boolean'||!timestamp(value.last_applied_at))throw Error('Unverified NAS apply status');
 if(value.job!==null&&(!value.job||!UUID.test(value.job.id)||!['queued','running','succeeded','failed'].includes(value.job.status)||typeof value.job.stage!=='string'||value.job.stage.length>40))throw Error('Unverified NAS job');
 return value;
}

export function createReferenceNases({api,actor={},toast}={}){
 let view=null,generation=0;
 const administrator=actor.role==='admin'&&!actor.read_only;
 const request=(path,options)=>api('/reference'+path,options);
 function destroy(){++generation;view?.dispose();view=null;}
 async function render(main){
  destroy();const ticket=generation;
  if(!administrator){replace(main,el('h1',{},'NASES'),el('p',{class:'rf-message',role:'alert'},'NAS settings are available to administrators.'));return;}
  let disposed=false,data=null,rows=[],query='',sort='id',ascending=true,page=1,pageSize=10,loading=false,status=null,statusError='',notice='',posting=false,polling=false,pollTimer=null,currentMenu=null;
  let pendingId=null,trackingError='',modal=null;
  const timers=new Set(),secrets=new Set(),listeners=[],storageKey='nexus.reference.nas.apply.'+actor.id;
  let storage;
  try{storage=window.localStorage;const raw=storage.getItem(storageKey);if(raw!==null){const saved=JSON.parse(raw);if(!saved||Object.keys(saved).join(',')!=='request_id'||!UUID.test(saved.request_id))throw Error();pendingId=saved.request_id;}}catch{trackingError='Apply tracking is unavailable in this browser. Settings can be saved; check the local RADIUS status before applying.';}
  const active=()=>!disposed&&generation===ticket&&view===local&&main.isConnected;
  const listen=(target,event,callback)=>{target.addEventListener(event,callback);listeners.push(()=>target.removeEventListener(event,callback));};
  const hideSecrets=()=>{for(const secret of secrets)secret.hide();};
  const closeMenu=()=>{if(currentMenu){currentMenu.menu.hidden=true;currentMenu.trigger.setAttribute('aria-expanded','false');currentMenu=null;}};
  const local={dispose(){disposed=true;clearTimeout(pollTimer);for(const timer of timers)clearTimeout(timer);timers.clear();hideSecrets();secrets.clear();for(const remove of listeners)remove();closeMenu();if(modal){modal.close();modal.remove();modal=null;}}};view=local;
  listen(window,'blur',hideSecrets);
  listen(document,'visibilitychange',()=>{if(document.hidden)hideSecrets();});
  listen(document,'click',event=>{if(currentMenu&&!currentMenu.host.contains(event.target))closeMenu();});
  listen(document,'keydown',event=>{if(event.key==='Escape'&&currentMenu){const trigger=currentMenu.trigger;closeMenu();trigger.focus();}});
  listen(window,'storage',event=>{if(event.key===storageKey&&active()){try{const raw=storage.getItem(storageKey);if(raw===null)pendingId=null;else{const saved=JSON.parse(raw);if(!saved||Object.keys(saved).join(',')!=='request_id'||!UUID.test(saved.request_id))throw Error();pendingId=saved.request_id;}trackingError='';}catch{trackingError='Apply tracking could not be read. Check status before applying.';}void refreshStatus();}});
  const pageRoot=el('div',{class:'rf-nas-page'});
  const cards=el('div',{class:'rf-nas-stats','aria-label':'NAS summary'});
  const statusLabel=el('strong'),statusDetail=el('span'),statusAlert=el('span',{class:'rf-nas-apply-error',role:'alert',hidden:true});
  const checkStatus=action('Check status',()=>void refreshStatus(),{variant:'quiet',icon:'refresh'});
  const retry=action('Retry same request',()=>void applySettings(true),{variant:'quiet',icon:'refresh',hidden:true});
  const apply=action('Apply NAS settings',()=>void applySettings(false),{variant:'quiet',icon:'check'});
  const syncLine=el('div',{class:'rf-nas-apply-line','aria-label':'Local RADIUS clients'},
   el('div',{class:'rf-nas-apply-copy',role:'status','aria-live':'polite'},statusLabel,statusDetail,help('Applying NAS settings','Saving applies changed RADIUS clients automatically. Only the local RADIUS service may restart briefly. This status does not indicate whether a NAS device is online.')),
   el('div',{class:'rf-nas-apply-actions'},checkStatus,retry,apply),statusAlert);
  const search=el('input',{type:'search',class:'rf-input',placeholder:'Search NAS address','aria-label':'Search NAS address',autocomplete:'off',oninput:()=>{query=search.value;page=1;drawTable();}});
  const searchWrap=el('div',{class:'rf-nas-search'},icon('search'),search);
  const table=el('table',{class:'rf-nas-table'}),head=el('thead'),body=el('tbody'),tableState=el('span',{class:'rf-visually-hidden','aria-live':'polite'});
  table.append(el('caption',{class:'rf-visually-hidden'},'Registered NAS access servers'),head,body);
  const footer=el('div',{class:'rf-nas-table-footer'}),rowCount=el('span',{class:'rf-nas-row-count'});
  const size=el('select',{'aria-label':'Rows per page',onchange:()=>{pageSize=Number(size.value);page=1;drawTable();}},...[5,10,15,30,50,100,500].map(value=>el('option',{value,selected:value===pageSize},value)));
  const previous=action('Previous page',()=>{page--;drawTable();},{variant:'quiet',icon:'chevron','aria-label':'Previous page',className:'rf-nas-prev'});
  const next=action('Next page',()=>{page++;drawTable();},{variant:'quiet',icon:'chevron','aria-label':'Next page'});
  const pageNumber=el('span',{class:'rf-nas-page-number','aria-live':'polite'});
  footer.append(el('label',{},'Rows per page:',size),rowCount,el('nav',{class:'rf-nas-pagination','aria-label':'NAS pages'},previous,pageNumber,next));
  const loadError=el('div',{class:'rf-nas-load-error',role:'alert',hidden:true});
  const reload=action('Refresh',()=>void load(),{variant:'quiet',icon:'refresh','aria-label':'Refresh NAS records'});
  const download=action('Download',()=>downloadCsv(),{variant:'quiet',icon:'download','aria-label':'Download NAS list',className:'rf-nas-download',disabled:true});
  const add=action('Add NAS',()=>openEditor(null),{variant:'primary',nasIcon:'plus',className:'rf-nas-add',disabled:true});
  // Keep credential rotation in the existing dialog. Apply the saved client
  // configuration once per batch, including when only some rows succeeded.
  let syncRequired=false,resetCells=false;
  const makeCells=()=>createAdminCells({actor,toast,refresh(){resetCells=true;return load();},
   async save(row,patch){
    const result=await request('/nases/'+encodeURIComponent(row.id),{method:'PATCH',body:{...patch,revision:row.revision,metadata_revision:row.metadata_revision}});
    syncRequired ||= result.sync_required;
    Object.assign(row,result.nas);
   },
   async afterSave(){
    const apply=syncRequired;syncRequired=false;
    if(!active())return;
    if(apply)await applySettings(false,true);else await refreshStatus();
   }
  });
  let admin=makeCells();
  const adminBar=el('div',{},admin.bar());
  pageRoot.append(el('div',{class:'rf-page-heading rf-nas-heading'},el('h1',{},'NASES'),el('div',{class:'rf-heading-actions'},reload,download,add)),cards,syncLine,
   el('section',{class:'rf-nas-workarea','aria-label':'NAS list'},el('div',{class:'rf-nas-toolbar'},searchWrap),adminBar,loadError,el('div',{class:'rf-nas-table-scroll',tabindex:0,'aria-label':'NAS table, scroll horizontally for all columns'},table),footer,tableState));
  replace(main,pageRoot);main.setAttribute('aria-busy','true');
  listen(window,'resize',closeMenu);listen(window,'scroll',closeMenu);listen(table.parentElement,'scroll',closeMenu);

  function persistPending(id){
   try{const raw=JSON.stringify({request_id:id});storage.setItem(storageKey,raw);if(storage.getItem(storageKey)!==raw)throw Error();pendingId=id;trackingError='';return true;}catch{trackingError='The apply request could not be tracked safely. No apply request was sent.';drawStatus();return false;}
  }
  function clearPending(){
   try{const raw=storage?.getItem(storageKey);if(raw!==null&&raw!==undefined){const saved=JSON.parse(raw);if(saved.request_id===pendingId)storage.removeItem(storageKey);}pendingId=null;trackingError='';}catch{trackingError='The completed request could not be cleared from browser tracking. Check status before applying.';}
  }
  function verifiedApplied(){return status?.supported===true&&typeof status.current_revision==='string'&&status.applied_revision===status.current_revision&&!status.pending;}
  function busy(){return Boolean(status?.busy||status?.job&&ACTIVE.has(status.job.status));}
  function drawStatus(){
   if(!active())return;let label='Checking RADIUS status',detail=notice,tone='';
   if(posting){label='Applying settings';detail='Submitting the saved RADIUS clients.';}
   else if(busy()){label='Applying settings';detail=status?.job?.message||'Waiting for the current configuration task.';}
   else if(pendingId){label='Apply unconfirmed';detail='Check status or retry the same tracked request.';tone='warning';}
   else if(!status){label='Status unavailable';detail=statusError||'Check status before applying RADIUS clients.';tone='warning';}
   else if(!status.supported){label='Preview';detail=notice||'RADIUS apply is available on an installed Linux server.';}
   else if(status.job?.status==='failed'){label='Apply pending';detail=status.job.error||'Saved settings are retained. Check status and retry apply.';tone='warning';}
   else if(!verifiedApplied()){label='Apply pending';detail=notice||'Saved NAS settings are ready to apply.';tone='warning';}
   else{label='Applied';detail=notice||'Saved RADIUS clients are active.';tone='success';}
   statusLabel.className='rf-nas-status rf-nas-status--'+(tone||'neutral');statusLabel.textContent=label;statusDetail.textContent=detail;
   statusAlert.textContent=trackingError||statusError;statusAlert.hidden=!statusAlert.textContent;
   apply.hidden=verifiedApplied()&&!pendingId&&!posting&&!busy();apply.disabled=posting||polling||busy()||Boolean(pendingId)||Boolean(trackingError)||status?.supported!==true||status?.can_sync!==true;
   retry.hidden=!pendingId;retry.disabled=posting||polling||busy()||Boolean(trackingError)||status?.supported!==true||status?.can_sync!==true;
   checkStatus.disabled=posting||polling;apply.setAttribute('aria-busy',String(posting||busy()));checkStatus.setAttribute('aria-busy',String(polling));
  }
  function scheduleStatus(){clearTimeout(pollTimer);if(active())pollTimer=setTimeout(()=>void refreshStatus(),busy()||pendingId?1500:12000);}
  async function refreshStatus(){
   if(!active()||polling||posting)return false;polling=true;drawStatus();
   try{const value=checkedStatus(await api('/nas/status',{timeoutMs:10000}));if(!active())return false;status=value;statusError='';if(pendingId&&(value.job?.id===pendingId||!busy()&&verifiedApplied()))clearPending();return true;}
   catch{if(active())statusError='RADIUS apply status could not be verified. Your saved settings are kept.';return false;}
   finally{polling=false;if(active()){drawStatus();scheduleStatus();}}
  }
  async function applySettings(retryExisting,afterSave=false){
   if(!active()||posting||trackingError)return;
   const existing=pendingId;if(existing&&!retryExisting){drawStatus();return;}
   if(!await refreshStatus()||!active())return;
   if(status.supported===false){if(afterSave)notice='NAS settings saved in this preview.';drawStatus();return;}
   if(busy()||!status.can_sync){if(afterSave)notice='NAS settings saved. Apply when the current operation finishes.';drawStatus();return;}
   if(retryExisting&&pendingId!==existing){drawStatus();return;}
   let id=retryExisting?existing:null;
   if(!id){try{id=crypto.randomUUID();}catch{trackingError='A secure apply request identifier could not be created. No request was sent.';drawStatus();return;}if(!UUID.test(id)||!persistPending(id))return;}
   posting=true;statusError='';drawStatus();
   try{const value=checkedStatus(await api('/nas/sync',{method:'POST',body:{request_id:id},timeoutMs:10000}));if(!active())return;status=value;if(value.job?.id===id||!busy()&&verifiedApplied())clearPending();}
   catch(failure){if(!active())return;if(failure?.status&&failure.status<500){if(pendingId===id)clearPending();statusError='Settings are saved. Apply is pending; check status before trying again.';}else statusError='Apply was requested, but its result is unconfirmed. Check status before retrying the same request.';}
   finally{posting=false;if(active()){drawStatus();scheduleStatus();}}
  }
  function drawCards(){
   const summary=data?.summary||{},definitions=data?.definitions||{};
   const blocks=[['NASes',number(summary.nases),'network','purple','Registered NAS access servers.'],['Online sessions',number(summary.online_sessions),'activity','green',typeof definitions.online_sessions==='string'?definitions.online_sessions:'Fresh accounting sessions reported to this RADIUS server.'],['Mikrotik / Linux',number(summary.mikrotik)+' / '+number(summary.linux),'cpu','orange',summary.unknown?number(summary.unknown)+' NAS records have no assigned type.':'NAS types assigned in their settings.'],['Counters on',number(summary.counters_on)+' of '+number(summary.nases),'chart','purple','NAS traffic counting toward users’ quotas.']];
   replace(cards,...blocks.map(([label,value,name,tone,description])=>el('div',{class:'rf-nas-stat rf-nas-tone-'+tone},el('span',{class:'rf-nas-stat-icon'},icon(name)),el('div',{},el('span',{class:'rf-nas-stat-label'},label),el('strong',{},value)),help(label,description))));
  }
  const columns=[['id','ID'],['name','NAS'],['type','Type'],['online_sessions','Online'],['secret','Secret'],['api_user','API'],['coa_port','CoA port'],['accounting_method','Accounting'],['counters_enabled','Counters'],['exporter_ip','Exporter IP'],['rate_profile','Shaper'],['ping_via_api','API ping'],['expired_pool_cidr','Expired subscriber subnet'],['actions','']];
  const headers=new Map(),tr=el('tr');
  for(const [key,label]of columns){const th=el('th',{scope:'col',class:'rf-nas-col-'+key});if(['secret','actions'].includes(key)){th.append(label?el('span',{},label):el('span',{class:'rf-visually-hidden'},'Actions'));}else{const control=action(label,()=>{ascending=sort===key?!ascending:true;sort=key;page=1;drawTable();},{variant:'quiet',className:'rf-nas-sort'});control.append(icon('down'));th.append(control);headers.set(key,th);}tr.append(th);}head.append(tr);
  function matchingRows(){
   const needle=query.trim().toLocaleLowerCase(),filtered=rows.filter(row=>!needle||[row.id,row.name,row.ip,row.exporter_ip,row.type,row.api_user,row.api_port,row.coa_port,row.accounting_method,row.rate_profile,row.expired_pool_cidr].some(value=>String(value??'').toLocaleLowerCase().includes(needle)));
   return filtered.sort((a,b)=>{let left=a[sort],right=b[sort];const comparison=typeof left==='number'||typeof right==='number'||typeof left==='boolean'?Number(left||0)-Number(right||0):String(left??'').localeCompare(String(right??''),undefined,{numeric:true,sensitivity:'base'});return(ascending?1:-1)*comparison||String(a.id).localeCompare(String(b.id));});
  }
  function mask(row,field){
   const available=field==='secret'?row.has_secret:row.has_api_password,value=el('span',{class:'rf-nas-secret-value','aria-label':available?'Stored secret is hidden':'No stored secret'},available?'••••••••':'—');
   let revealed=false,epoch=0,timeout=null;
   const reveal=action('Show',()=>void operate(false),{variant:'quiet',className:'rf-nas-secret-action','aria-label':'Show '+(field==='secret'?'RADIUS secret':'API password')+' for '+row.name,disabled:!available});
   const copy=action('Copy',()=>void operate(true),{variant:'quiet',className:'rf-nas-secret-action','aria-label':'Copy '+(field==='secret'?'RADIUS secret':'API password')+' for '+row.name,nasIcon:'copy',disabled:!available});
   reveal.replaceChildren(icon('eye'));copy.querySelector('span')?.remove();
   function hide(){epoch++;if(timeout){clearTimeout(timeout);timers.delete(timeout);timeout=null;}revealed=false;value.textContent=available?'••••••••':'—';value.setAttribute('aria-label',available?'Stored secret is hidden':'No stored secret');reveal.setAttribute('aria-label','Show '+(field==='secret'?'RADIUS secret':'API password')+' for '+row.name);reveal.disabled=!available;copy.disabled=!available;}
   const holder={hide};secrets.add(holder);
   async function operate(clipboard){
    if(!active())return;if(revealed&&!clipboard){hide();return;}const requestEpoch=++epoch;reveal.disabled=true;copy.disabled=true;
    let result;
    try{result=await request('/nases/'+encodeURIComponent(row.id)+'/reveal',{method:'POST',body:{field}});if(!active()||requestEpoch!==epoch||!value.isConnected)return;if(result?.field!==field||typeof result.value!=='string'||result.value.length>4096)throw Error();
     if(clipboard){if(!navigator.clipboard?.writeText)throw Error();await navigator.clipboard.writeText(result.value);if(active()&&requestEpoch===epoch){toast?.('Secret copied.');hide();}}
     else{revealed=true;value.textContent=result.value;value.setAttribute('aria-label','Revealed '+(field==='secret'?'RADIUS secret':'API password'));reveal.setAttribute('aria-label','Hide '+(field==='secret'?'RADIUS secret':'API password')+' for '+row.name);timeout=setTimeout(()=>{timers.delete(timeout);hide();},20000);timers.add(timeout);}
    }catch{if(active()&&requestEpoch===epoch)toast?.(clipboard?'The secret could not be copied.':'The secret could not be shown.');}
    finally{if(result&&typeof result==='object')result.value='';if(active()&&requestEpoch===epoch&&value.isConnected){reveal.disabled=!available;copy.disabled=!available;}}
   }
   return el('div',{class:'rf-nas-secret'},value,reveal,copy);
  }
  function rowActions(row){
   const menu=el('div',{class:'rf-nas-menu',role:'menu',hidden:true});
   const trigger=action('Actions',()=>{const open=menu.hidden;closeMenu();if(open){menu.hidden=false;const rect=trigger.getBoundingClientRect(),width=menu.offsetWidth,height=menu.offsetHeight;menu.style.left=Math.max(8,Math.min(window.innerWidth-width-8,rect.right-width))+'px';menu.style.top=(rect.bottom+height+8>window.innerHeight?Math.max(8,rect.top-height-4):rect.bottom+4)+'px';trigger.setAttribute('aria-expanded','true');currentMenu={menu,trigger,host};menu.querySelector('button')?.focus();}},{variant:'quiet',className:'rf-nas-menu-trigger','aria-label':'Actions for '+row.name,'aria-haspopup':'menu','aria-expanded':'false',nasIcon:'more'});trigger.querySelector('span')?.remove();
   menu.append(action('Connection settings',()=>{closeMenu();openEditor(row);},{variant:'quiet',role:'menuitem',nasIcon:'edit'}),action('Delete',()=>{closeMenu();openDelete(row);},{variant:'quiet',role:'menuitem',nasIcon:'trash',className:'rf-nas-delete-action',disabled:!row.can_delete,title:'Delete NAS and retain its history'}));
   const host=el('div',{class:'rf-nas-menu-host'},trigger,menu);return host;
  }
  function drawTable(){
   if(!active())return;hideSecrets();secrets.clear();closeMenu();const filtered=matchingRows(),pages=Math.max(1,Math.ceil(filtered.length/pageSize));page=Math.max(1,Math.min(page,pages));
   for(const [key,th]of headers)th.setAttribute('aria-sort',sort===key?(ascending?'ascending':'descending'):'none');
   const maxOnline=Math.max(1,...rows.map(row=>Number(row.online_sessions)||0));
   replace(body,...filtered.slice((page-1)*pageSize,page*pageSize).map(row=>{
    const online=Number(row.online_sessions)||0,type=row.type==='mikrotik'?'Mikrotik':row.type==='linux'?'Linux':'Not set';
    const cell=(key,display)=>admin.cell(row,inlineFields[key],display);
    return el('tr',{},el('td',{class:'rf-nas-col-id',title:'NAS identifier: '+row.id},el('span',{},'#'+String(row.id).slice(0,8))),
     el('td',{class:'rf-nas-col-name'},el('strong',{},cell('name',row.name)),el('span',{class:'rf-nas-address'},cell('ip',row.ip))),
     el('td',{},cell('type',el('span',{class:'rf-nas-type rf-nas-type--'+(row.type||'unknown')},row.type?icon(row.type==='linux'?'cpu':'router'):null,type))),
     el('td',{class:'rf-nas-online',title:'Last accounting: '+date(row.last_accounting_at)},el('strong',{},number(online)),el('span',{class:'rf-nas-online-track','aria-hidden':'true'},el('span',{style:{width:(online/maxOnline*100)+'%'}}))),
     el('td',{},mask(row,'secret')),
     el('td',{class:'rf-nas-api'},el('div',{class:'rf-nas-api-user'},el('strong',{},cell('api_user',row.api_user||'Not configured')),el('span',{},':',cell('api_port',row.api_port))),mask(row,'api_password')),
     el('td',{},cell('coa_port',row.coa_port)),
     el('td',{},el('span',{class:'rf-nas-accounting',title:'NetFlow collector accepts v5, v7, v9 and IPFIX.'},'NetFlow')),
     el('td',{},cell('counters_enabled',el('span',{class:'rf-nas-counter '+(row.counters_enabled?'is-on':'is-off')},row.counters_enabled?icon('check'):null,row.counters_enabled?'On':'Off'))),
     el('td',{},cell('exporter_ip',row.exporter_ip)),
     el('td',{},cell('rate_profile',row.rate_profile==='dashboard-split'?'Dashboard split':'Filter-Id')),
     el('td',{},data.capabilities?.ping_via_api===true?cell('ping_via_api',row.ping_via_api?'On':'Off'):el('span',{class:'rf-nas-muted'},'Unavailable')),
     el('td',{},cell('expired_pool_cidr',row.expired_pool_cidr||'Disabled')),
     el('td',{class:'rf-nas-col-actions'},rowActions(row)));
   }));
   if(!filtered.length)body.append(el('tr',{},el('td',{colspan:columns.length,class:'rf-nas-empty'},el('strong',{},rows.length?'No matching NAS records':'No NAS records yet'),el('span',{},rows.length?'Try another name or NAS address.':'Add the router or server that sends RADIUS requests.'))));
   previous.disabled=page===1;next.disabled=page===pages;pageNumber.textContent=String(page);rowCount.textContent=filtered.length?((page-1)*pageSize+1)+'–'+Math.min(page*pageSize,filtered.length)+' of '+filtered.length:'0 records';tableState.textContent=filtered.length+' NAS records. Page '+page+' of '+pages+'.';download.disabled=!rows.length;
  }
  async function load(){
   if(!active()||loading)return;loading=true;reload.disabled=true;main.setAttribute('aria-busy','true');
   try{const response=await request('/nases');if(!active())return;if(!response||!Array.isArray(response.items)||!response.summary)throw Error();
    if(resetCells){admin=makeCells();replace(adminBar,admin.bar());resetCells=false;}
    data=response;rows=response.items;loadError.hidden=true;drawCards();drawTable();add.disabled=false;}
   catch{if(active()){replace(loadError,el('p',{},'NAS records could not be loaded. Check your connection and refresh the list.'),action('Try again',()=>void load(),{variant:'quiet',icon:'refresh'}));loadError.hidden=false;}}
   finally{loading=false;if(active()){reload.disabled=false;main.removeAttribute('aria-busy');}}
  }
  function downloadCsv(){
   if(!active())return;const fields=['id','name','ip','type','online_sessions','api_user','api_port','coa_port','accounting_method','counters_enabled','exporter_ip','rate_profile','expired_pool_cidr'];
   const safe=value=>csvCell(typeof value==='string'&&/^[=+\-@\t\r]/.test(value)?"'"+value:value);
   const csv=[fields.join(','),...matchingRows().map(row=>fields.map(key=>safe(row[key]??'')).join(','))].join('\r\n');
   const url=URL.createObjectURL(new Blob(['\uFEFF',csv],{type:'text/csv;charset=utf-8'})),link=el('a',{href:url,download:'nases.csv'});document.body.append(link);link.click();link.remove();const timer=setTimeout(()=>{URL.revokeObjectURL(url);timers.delete(timer);},1000);timers.add(timer);
  }
  function mountDialog(title,subtitle,content,actions,onClose){
   if(modal)return null;const previousFocus=document.activeElement,descId='rf-nas-description-'+(++sequence);
   const target=dialog(title,content,{className:'rf-nas-dialog',actions,onClose:()=>{for(const input of target.querySelectorAll('input[type="password"]'))input.value='';target.remove();if(modal===target)modal=null;onClose?.();if(active()&&previousFocus?.isConnected)previousFocus.focus();}});
   const header=target.querySelector('.rf-dialog-heading'),h2=header.querySelector('h2'),titleBlock=el('div',{class:'rf-nas-dialog-title'});h2.replaceWith(titleBlock);titleBlock.append(h2,el('p',{id:descId},subtitle));header.prepend(el('span',{class:'rf-nas-dialog-symbol'},glyph(title.startsWith('Add')?'plus':'edit')));target.setAttribute('aria-describedby',descId);
   modal=target;document.body.append(target);target.showModal();return target;
  }
  function openEditor(row){
   if(!active()||modal||!data)return;
   let type=row?.type||null,accounting='netflow',saving=false,uncertain=false;
   const controls={},formId='rf-nas-form-'+(++sequence),editor=el('form',{id:formId,class:'rf-nas-form'}),problem=el('p',{class:'rf-nas-form-error',role:'alert',hidden:true});
   const field=(name,label,props={},description='')=>{
    const {wide,...inputProps}=props,id='rf-nas-field-'+(++sequence),input=el('input',{id,name,class:'rf-input',autocomplete:'off',...inputProps});controls[name]=input;
    return el('div',{class:'rf-nas-field '+(wide?'rf-nas-field--wide':'')},el('label',{for:id},label,description?help(label,description):null),input);
   };
   const ipField=field('ip','NAS address',{value:row?.ip||'',required:true,maxlength:45,placeholder:'192.0.2.10'},'The IP address this NAS sends RADIUS requests from.');
   const nameField=field('name','Short name',{value:row?.name||'',required:true,maxlength:120},'How this NAS appears in lists.');
   const secretField=field('secret','RADIUS secret',{type:'password',value:'',required:!row,minlength:8,maxlength:256,autocomplete:'new-password',wide:true,placeholder:row?'Leave blank to keep the current secret':''},row?'Leave blank to retain the current RADIUS and CoA secret. A replacement must match the NAS.':'Must match the shared secret configured on the NAS.');
   editor.append(ipField,nameField,secretField);
   const typeButtons=new Map(),typeBar=el('div',{class:'rf-nas-segments',role:'tablist','aria-label':'NAS type'});
   const typeSection=el('div',{class:'rf-nas-field rf-nas-field--wide'},el('span',{class:'rf-nas-field-label'},'NAS type'),typeBar);
   for(const [value,label,shape]of [['mikrotik','Mikrotik','router'],['linux','Linux','cpu']]){const control=action(label,()=>{type=value;drawType();},{variant:'quiet',role:'tab','aria-selected':String(type===value)});control.prepend(icon(shape));typeButtons.set(value,control);typeBar.append(control);}
   const apiInfo=el('div',{class:'rf-nas-field-label rf-nas-api-label'},'Management API',help('Management API','These credentials are stored encrypted and connect this RADIUS server to the NAS restricted API for live traffic and supported diagnostics. Use the dedicated API login configured on the NAS.'));
   const apiUser=field('api_user','API user',{value:row?.api_user||'',maxlength:160}),apiPassword=field('api_password','API password',{type:'password',value:'',maxlength:2048,autocomplete:'new-password',placeholder:row?.has_api_password?'Leave blank to keep the stored password':''},'Leave blank to keep an existing API password.');
   const apiPort=field('api_port','API port',{type:'number',value:row?.api_port??(type==='linux'?8443:8728),min:1,max:65535,step:1,required:true},'For the Linux NAS restricted API, use its existing HTTPS dashboard port, commonly 8443. The connection uses the configured NAS API login.');
   const coaPort=field('coa_port','CoA port',{type:'number',value:row?.coa_port??3799,min:1,max:65535,step:1,required:true},'Used to change speed or disconnect a session. It must match the port already configured on the NAS.');
   editor.append(typeSection,el('div',{class:'rf-nas-field--wide'},apiInfo),apiUser,apiPassword,apiPort,coaPort);
   const accountingBar=el('div',{class:'rf-nas-segments',role:'tablist','aria-label':'Accounting'}),accountingButtons=new Map();
   for(const [value,label]of [['ip-accounting','IP Accounting (v6)'],['netflow','NetFlow']]){const control=action(label,()=>{accounting=value;drawAccounting();},{variant:'quiet',role:'tab','aria-selected':String(accounting===value)});accountingButtons.set(value,control);accountingBar.append(control);}
   const unavailable=el('p',{class:'rf-nas-unavailable',hidden:true},'IP Accounting through a NAS API is unavailable. Choose NetFlow to collect usage on this installation.');
   const collector=data.collector||{},host=location.hostname.includes(':')?'['+location.hostname+']':location.hostname;
   const collectorField=field('collector_target','NetFlow collector URL',{value:collector.target||'udp://'+host+':'+(collector.port||2055),readonly:true,wide:true},'Use an address of this RADIUS server that the NAS can reach. The UDP collector accepts NetFlow v5, v7, v9 and IPFIX. This field does not configure the NAS.');
   const netflowContent=el('div',{class:'rf-nas-field--wide rf-nas-netflow'},collectorField);
   const switchField=(name,label,checked,description,disabled=false)=>{
    const input=el('input',{type:'checkbox',id:'rf-nas-switch-'+(++sequence),name,checked,disabled,role:'switch'});controls[name]=input;
    return el('label',{class:'rf-nas-switch-field',for:input.id},el('span',{},el('strong',{},label),el('small',{},description)),el('span',{class:'rf-nas-switch-control'},input,el('span',{'aria-hidden':'true'})));
   };
   const counters=switchField('counters_enabled','Counters enabled',row?.counters_enabled!==false,'Off excludes new traffic from quota and pauses service counters. Daily, queue and hourly measurements continue.');
   const canPing=data.capabilities?.ping_via_api===true;
   const ping=switchField('ping_via_api','Ping through API',row?.ping_via_api===true,canPing?'Use the configured restricted NAS API for supported subscriber ping diagnostics.':'Install the restricted NAS API connector to enable this option.',!canPing);
   const expiredPool=field('expired_pool_cidr',inlineFields.expired_pool_cidr.label,{
    value:row?.expired_pool_cidr??'',maxlength:inlineFields.expired_pool_cidr.maxlength,placeholder:'192.0.2.0/24',wide:true
   },expiredPoolHelp);
   const advanced=el('details',{class:'rf-nas-advanced rf-nas-field--wide'},el('summary',{},'RADIUS compatibility'));
   const exporter=field('exporter_ip','Flow exporter source IP',{value:row?.exporter_ip||'',maxlength:45,placeholder:'Same as NAS address'},'The source address of flow packets. Each exporter must map to one NAS.');
   const profile=el('select',{class:'rf-input',name:'rate_profile',id:'rf-nas-profile-'+(++sequence)},el('option',{value:'filter-id'},'Standard accel-ppp · Filter-Id'),el('option',{value:'dashboard-split'},'Installed dashboard split shaper'));profile.value=row?.rate_profile||'filter-id';controls.rate_profile=profile;
   advanced.append(el('div',{class:'rf-nas-advanced-fields'},exporter,el('div',{class:'rf-nas-field'},el('label',{for:profile.id},'Shaper profile',help('Shaper profile','Use the profile installed on the NAS. Changing the NAS type above never changes shaping compatibility.')),profile)));
   editor.append(el('div',{class:'rf-nas-field rf-nas-field--wide'},el('span',{class:'rf-nas-field-label'},'Accounting'),accountingBar),unavailable,netflowContent,counters,ping,expiredPool,advanced,problem);
   problem.classList.add('rf-nas-field--wide');
   const cancel=action('Cancel',()=>target.close(),{variant:'quiet',className:'rf-nas-cancel'});
   const save=action(row?'Save changes':'Add NAS',()=>void submit(),{variant:'primary',className:'rf-nas-save'});
   const target=mountDialog(row?'Edit '+row.name:'Add NAS',row?'Change how this NAS talks to RADIUS.':'Connect a router or server that sends users to RADIUS.',editor,[cancel,save]);
   if(!target)return;controls.ip.focus();
   target.addEventListener('cancel',event=>{if(saving)event.preventDefault();});
   target.addEventListener('click',event=>{if(saving&&event.target===target){event.preventDefault();event.stopImmediatePropagation();}},true);
   editor.addEventListener('submit',event=>{event.preventDefault();void submit();});
   function drawType(){for(const [key,control]of typeButtons){control.setAttribute('aria-selected',String(key===type));control.tabIndex=key===(type||'mikrotik')?0:-1;}apiPort.title=type==='mikrotik'?'Mikrotik API commonly uses 8728.':'';}
   function drawAccounting(){for(const [key,control]of accountingButtons){control.setAttribute('aria-selected',String(key===accounting));control.tabIndex=key===accounting?0:-1;}unavailable.hidden=accounting!=='ip-accounting';netflowContent.hidden=accounting!=='netflow';ping.hidden=accounting!=='netflow';save.disabled=accounting!=='netflow'||saving||uncertain;}
   segmentKeys(typeBar,typeButtons,value=>{type=value;drawType();});segmentKeys(accountingBar,accountingButtons,value=>{accounting=value;drawAccounting();});
   drawType();drawAccounting();
   async function submit(){
    if(!active()||modal!==target||saving||uncertain||accounting!=='netflow')return;
    if(!editor.reportValidity())return;
    if(!row&&!type){problem.textContent='Choose Mikrotik or Linux for this NAS.';problem.hidden=false;typeButtons.get('mikrotik').focus();return;}
    const payload={name:controls.name.value,ip:controls.ip.value,exporter_ip:controls.exporter_ip.value.trim()||controls.ip.value,coa_port:Number(controls.coa_port.value),rate_profile:controls.rate_profile.value,type,api_user:controls.api_user.value,api_port:Number(controls.api_port.value),counters_enabled:controls.counters_enabled.checked,accounting_method:'netflow',ping_via_api:canPing&&controls.ping_via_api.checked};
    let subnet;
    try{subnet=parseExpiredPool(controls.expired_pool_cidr.value);}
    catch(error){problem.textContent=error.message;problem.hidden=false;controls.expired_pool_cidr.focus();return;}
    if(!row||subnet!==(row.expired_pool_cidr??''))payload.expired_pool_cidr=subnet;
    if(!row||controls.secret.value!=='')payload.secret=controls.secret.value;
    if(controls.api_password.value!=='')payload.api_password=controls.api_password.value;
    if(row){payload.revision=row.revision;payload.metadata_revision=row.metadata_revision;}
    saving=true;problem.hidden=true;save.disabled=true;cancel.disabled=true;target.querySelector('[aria-label="Close dialog"]').disabled=true;save.textContent='Saving…';target.setAttribute('aria-busy','true');
    try{
     const result=await request('/nases'+(row?'/'+encodeURIComponent(row.id):''),{method:row?'PATCH':'POST',body:payload});
     if(!active()||modal!==target)return;
     notice='NAS settings saved.';target.close();await load();if(active()){toast?.('NAS settings saved.');if(result?.sync_required)await applySettings(false,true);else await refreshStatus();}
    }catch(failure){if(active()&&modal===target){uncertain=!failure?.status||failure.status>=500||failure.status===409||failure.status===428;problem.textContent=errorText(failure);problem.hidden=false;if(uncertain){cancel.textContent='Close & review';const check=action('Check saved records',()=>{target.close();void load();},{variant:'quiet'});problem.append(' ',check);}}}
    finally{payload.secret='';payload.api_password='';saving=false;if(active()&&modal===target){cancel.disabled=false;target.querySelector('[aria-label="Close dialog"]').disabled=false;save.textContent=row?'Save changes':'Add NAS';save.disabled=uncertain||accounting!=='netflow';target.removeAttribute('aria-busy');}}
   }
  }
  function openDelete(row){
   if(!active()||modal||!row.can_delete)return;
   let deleting=false,needsReview=false;const typed=el('input',{class:'rf-input',type:'text',autocomplete:'off','aria-label':'Type NAS name to delete'}),problem=el('p',{class:'rf-nas-form-error',role:'alert',hidden:true});
   const proceed=action('Delete NAS',()=>void remove(),{variant:'danger',disabled:true}),cancel=action('Cancel',()=>target.close(),{variant:'quiet'});
   const content=el('div',{class:'rf-nas-delete-confirm'},el('p',{},'Delete this NAS from the active list and remove its RADIUS client configuration. Past accounting, authentication, usage and billing records are kept.'),el('dl',{},el('dt',{},'NAS'),el('dd',{},row.name),el('dt',{},'Address'),el('dd',{},row.ip)),el('label',{},'Type '+row.name+' to confirm',typed),problem);
   if(row.online_sessions>0)content.prepend(el('p',{},row.online_sessions+' fresh accounting '+(row.online_sessions===1?'session is':'sessions are')+' associated with this NAS. Existing connections may remain connected. New authentication and accounting will stop after the RADIUS configuration is applied.'));
   const target=mountDialog('Delete NAS','The NAS device itself will not be changed.',content,[cancel,proceed]);if(!target)return;typed.focus();
   target.addEventListener('cancel',event=>{if(deleting)event.preventDefault();});
   target.addEventListener('click',event=>{if(deleting&&event.target===target){event.preventDefault();event.stopImmediatePropagation();}},true);
   typed.addEventListener('input',()=>{proceed.disabled=typed.value!==row.name||deleting||needsReview;});
   async function remove(){
    if(!active()||modal!==target||deleting||needsReview||typed.value!==row.name)return;deleting=true;proceed.disabled=true;cancel.disabled=true;target.querySelector('[aria-label="Close dialog"]').disabled=true;problem.hidden=true;
    try{await request('/nases/'+encodeURIComponent(row.id),{method:'DELETE',body:{confirm_name:typed.value,revision:row.revision,metadata_revision:row.metadata_revision}});if(!active()||modal!==target)return;target.close();notice='NAS deleted.';await load();if(active())await applySettings(false,true);}
    catch(failure){if(active()&&modal===target){needsReview=true;problem.textContent=[409,428].includes(failure?.status)?'The NAS settings changed. Check the NAS list before trying again.':'The deletion result could not be confirmed. Check the NAS list before trying again.';problem.append(' ',action('Check NAS list',()=>{target.close();void Promise.allSettled([load(),refreshStatus()]);},{variant:'quiet'}));problem.hidden=false;}}
    finally{deleting=false;if(active()&&modal===target){cancel.disabled=false;target.querySelector('[aria-label="Close dialog"]').disabled=false;proceed.disabled=true;}}
   }
  }
  drawStatus();await Promise.allSettled([load(),refreshStatus()]);
 }
 return{render,destroy};
}
