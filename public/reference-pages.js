import {beirutStamp,beirutInstant,beirutInput} from './beirut-date.js';
import {logoPicker} from './dashboard-logo.js';
import { groupAllows, groupDetailTab, applyDashboardName, formatUptime, referenceElement as el, referenceButton as button, referenceHeading as heading, referencePanel as panel, referenceTable as table, referenceTabs as tabs, referenceForm as form, referenceDialog as dialog } from './reference-layout.js';
import {subscriberEditor} from './subscriber-editor.js';
import {showLbAbuse} from './lb-abuse.js';
import {quotaGauge,quotaCandles,quotaAmounts,quotaHint,quotaHistoryPeriod} from './quota-candles.js';
import {currentUptime,createQuotaPoller,quotaFeedWarning} from './online-traffic.js';
import {resellerEditor} from './reseller-editor.js';
import {personalCopy} from './personal-copy.js';
import {userGrid,additionalUserFields} from './admin-users.js';
import {createUserColumns} from './user-column-settings.js';
import {userColumnPicker} from './user-column-picker.js';
import {createUsernameColumn} from './username-status.js';
import {createUserSelection} from './user-selection.js';
import {userActionButton} from './user-action-icons.js';
import {showBulkProfiles} from './bulk-profiles.js';
import {mountProradiusImport} from './proradius-import.js';
import {confirmDelete} from './backup-delete.js';
import {excelTab} from './excel-tab.js';
import {parseSubscriberCsv,csvCell} from './reference-csv.js';
import {createReferenceIntents} from './reference-intents.js';
import {accountingChart,speedHistoryChart} from './reference-traffic.js';
import {renderReferenceSystemControls} from './reference-system.js';
import {createReferenceNases} from './reference-nases.js';
import {createRadiusLogs} from './radius-logs.js';
import {showPppoeClients} from './pppoe-clients.js';
import {createOnlineUsersPoller,createTrafficWatch,trafficRateView,onlineTrafficStateLabel,createTrafficCellBindings,retainTrafficRows,sameTrafficDirectory,localOnlineRow,ONLINE_TRAFFIC_HELP} from './online-traffic.js';
import {createLiveTrafficSettings} from './live-traffic-settings.js';
import {canRunUserDiagnostics,canShowOnlineTorch} from './user-diagnostics.js';
import {openPingPanel} from './ping-panel.js';
import {openTorchPanel} from './torch-panel.js';

const items = value => Array.isArray(value) ? value : value?.items || [];
const replace=(node,...children)=>Element.prototype.replaceChildren.call(node,...children.flat().filter(value=>value!==null&&value!==undefined&&value!==false));
const human = key => key.replace(/_/g,' ').replace(/\b\w/g,c=>c.toUpperCase()).replace(/\b(?:fup|ip|nas|dns|cdn|api|cpe|iptv)\b/gi,c=>c.toUpperCase());
const shown = value => value == null || value === '' ? '—' : typeof value === 'boolean' ? value?'Yes':'No' : typeof value === 'object' ? Object.entries(value).map(([k,v])=>`${human(k)}: ${shown(v)}`).join(' · ') : String(value);
const moneyFormats=new Map();
const money=(cents,currency='USD')=>{
  if(cents==null)return '—';
  if(!moneyFormats.has(currency))moneyFormats.set(currency,new Intl.NumberFormat(undefined,{style:'currency',currency}));
  return moneyFormats.get(currency).format(cents/100);
};
// One timer per visible view. Recompute from elapsed time after a paused
// tab instead of incrementing a counter or refetching the dashboard.
function everySecond(paint,active){
  let timer;
  const stop=()=>{clearInterval(timer);document.removeEventListener('visibilitychange',schedule);};
  function tick(){
    if(!active()){stop();return;}
    if(!document.hidden)paint();
  }
  function schedule(){
    clearInterval(timer);
    if(document.hidden||!active())return;
    tick();
    timer=setInterval(tick,1000);
  }
  document.addEventListener('visibilitychange',schedule);
  schedule();
  return stop;
}
const date = value => value?beirutStamp(value):'—';
const bytes = value => value==null?'—':`${(Number(value)/1e9).toLocaleString(undefined,{maximumFractionDigits:2})} GB`;
const formatUsage=value=>{
  if(value==null)return '—';
  if(value<1000)return value+' B';
  const unit=value>=1e9?'GB':value>=1e6?'MB':'KB';
  return (value/({GB:1e9,MB:1e6,KB:1e3})[unit]).toLocaleString(undefined,{maximumFractionDigits:2})+' '+unit;
};
const text = (name,label=human(name),extra={}) => ({name,label,...extra});
const number = (name,label=human(name),extra={}) => {
  const monetary=name.endsWith('_cents');
  return text(name,monetary?label.replace(/\s+cents\b/i,'').replace(/\s*\(cents\)/i,'').replace(/\bCents\b/,'').trim():label,{type:'number',min:0,step:monetary?0.01:1,...extra,...(monetary?{money:true,step:0.01,min:(extra.min??0)/100,...(extra.max!=null?{max:extra.max/100}:{})}: {})});
};
const select = (name,label,options,extra={}) => text(name,label,{type:'select',options,...extra});
const check = (name,label=human(name)) => text(name,label,{type:'checkbox'});
const section = label => ({type:'section',label});
const option = (value,label) => ({value,label});
const emptyOption = label => option('',label);
const serviceRoutes = {'/services':'services','/services/add':'service-add','/services/reseller':'service-resellers','/services/static-ip':'static-ips','/services/static-price':'static-prices','/services/distribution':'service-distribution','/services/counters':'service-counters','/services/adjust-bandwidth/list':'bandwidth-rules','/services/traffic-queues':'traffic-queues','/services/table':'plans'};

import { createPlanChange } from './plan-change.js';
import { openRecharge } from './auto-recharge.js';
import {archivedSnapshots,billingHistory,canReadHistory,historyOptions,historyKind,historySearchFields} from './billing-history.js';
import {resellerCaption} from './reseller-caption.js';
export {resellerCaption};
const resellerLabel=r=>r?.login?.trim()||r?.username?.trim()||r?.name?.trim()||'Unavailable';
export function resellerListRows(rows,adminOnly=false){
  // Look up parents before filtering, using only accounts visible to this operator.
  const labels=new Map(rows.map(r=>[r.id,resellerLabel(r)]));
  return rows.filter(r=>!adminOnly||r.permission_group==='admin_reseller').map(({parent_reseller_id,...row})=>({
    ...row,Parent:parent_reseller_id?(labels.get(parent_reseller_id)??'Unavailable'):'—'
  }));
}
export function createReferencePages(ctx) {
  const {api,navigate,actor,settings,toast,legacy}=ctx;
  const nases=createReferenceNases({api,navigate,actor,settings,toast});
  const radiusLogs=createRadiusLogs({api,actor,toast,style:'reference'});
  const drafts=new Map(),userTabs=new Map();let generation=0,currentRoute='/',stopView=null;
  const intents=createReferenceIntents({send:(path,options)=>api('/reference'+path,options),storageKey:'nexus.reference.pending.'+actor.id+(actor.admin_view?'.admin.'+actor.admin_view.id:'')});
  const request=(path,options={})=>intents.request(path,options);
  async function collection(path) {
    const first=await request(path);
    if(!Number.isInteger(first?.total)||!Number.isInteger(first?.page_size)||first.total<=items(first).length)return first;
    if(first.total>10000)throw Error('This collection exceeds10,000 records. Narrow the filters before loading it.');
    const base=new URL(path,'http://nexus.local'),all=[];
    for(let page=1;page<=Math.ceil(first.total/500);page++){base.searchParams.set('page',page);base.searchParams.set('page_size',500);const result=await request(base.pathname+base.search);all.push(...items(result));}
    return{...first,items:all,page:1,page_size:all.length};
  }
  const refresh=()=>navigate(currentRoute,{reload:true});
  const changeService=createPlanChange({api,request,actor,toast,refresh,reviewPending,money,date,navigate,intents});
  const message=(body,tone='')=>el('p',{class:`rf-message ${tone}`,role:tone==='error'?'alert':undefined},body);
  const visibleField=name=>actor.role!=='reseller'||!/(?:^|[_ -])ids?$/i.test(name);
  function recordColumns(columns) {
    columns=columns.filter(c=>visibleField(typeof c==='string'?c:c.label??c.key));
    return columns.map(c=>typeof c==='string'?{key:c,label:human(c.replace(/_cents$/,'')),filter:true,render:(row,v)=>/_bytes$/.test(c)?bytes(v):/_cents$/.test(c)?money(v,row.currency||settings.billing_currency):/(_at|valid_until|expires_at)$/.test(c)?date(v):shown(v)}:c);
  }
  function recordTable(rows,columns,options={}) {
    return table({rows,columns:recordColumns(columns),search:'Search records',caption:options.caption||'Records',...options});
  }
  function usageHistoryContent(content,history,key){
    let rows,period,chartPeriod;
    if(key==='hourly'){rows=history;period='hour_utc';chartPeriod='hourly';}
    else ({rows,tablePeriod:period,chartPeriod}=quotaHistoryPeriod(history,key));
    const readings=rows.map(row=>({...row,...quotaAmounts(row)}));
    const measures=[['total','Total'],['free','Free'],['charged','Counted'],['bypass','Bypass'],
      ...(readings.some(row=>row.legacy)?[['legacy','Earlier free + bypass']]:[]),
      ['download_bytes','Download'],['upload_bytes','Upload'],['chargeable_download_bytes','Counted down'],
      ['chargeable_upload_bytes','Counted up'],['bypass_download_bytes','Excluded down'],['bypass_upload_bytes','Excluded up']];
    const columns=[period,...measures.map(([name,label])=>({key:name,label,filter:true,render:(row,value)=>name==='total'
      ?quotaHint(el('span',{},formatUsage(value)),row,row[period])
      :el('span',{title:value==null?'No separate measurement':Number(value).toLocaleString()+' bytes'},formatUsage(value))}))];
    replace(content,quotaCandles(rows,chartPeriod),recordTable(readings,columns,{caption:human(key)+' usage',emptyText:'No measurements recorded for this period.'}));
  }
  function userUsageDialog(row){
    const content=el('div',{},message('Loading quota history…'));
    const popup=dialog('Usage graph · '+row.username,content,{className:'rf-dialog--wide',onClose:()=>popup.remove()});
    document.body.append(popup);popup.showModal();
    request('/users/'+encodeURIComponent(row.id)).then(data=>{
      if(!popup.open)return;
      const history=data.tabs?.quota;
      if(!history)throw Error('Quota history is unavailable for this user.');
      const body=el('div'),view=el('div');
      const nav=tabs(['Daily','Weekly','Monthly','Yearly'].map(label=>({label,value:label.toLowerCase()})),key=>{usageHistoryContent(view,history,key);addGraphs(view,row.id,key);},{label:'Usage graph period'});
      body.append(nav,view);content.replaceChildren(body);usageHistoryContent(view,history,'daily');addGraphs(view,row.id);
    }).catch(error=>{if(popup.open)content.replaceChildren(message(error.message,'error'));});
  }
  function userConnectionDialog(row){
    const content=el('div',{},message('Loading connection history…'));
    const popup=dialog('Connection history · '+row.username,content,{className:'rf-dialog--wide',onClose:()=>popup.remove()});
    document.body.append(popup);popup.showModal();
    const profile=request('/users/'+encodeURIComponent(row.id));
    const replies=request('/users/'+encodeURIComponent(row.id)+'/logs/authentication-replies?page=1&page_size=100');
    Promise.allSettled([profile,replies]).then(([profileResult,repliesResult])=>{
      if(!popup.open)return;
      if(profileResult.status==='rejected'){content.replaceChildren(message(profileResult.reason.message||'Connection history is unavailable.','error'));return;}
      const data=profileResult.value,sessions=data.tabs?.live_graph?.sessions||[];
      const sessionRows=sessions.map(item=>({...item,duration:formatUptime(Number(item.session_time)),
        download_bytes:item.output_bytes,upload_bytes:item.input_bytes}));
      const sessionsTable=recordTable(sessionRows,[
        {key:'started_at',label:'Started',render:item=>date(item.started_at)},
        {key:'ended_at',label:'Ended',render:item=>date(item.ended_at)},
        {key:'last_seen',label:'Last seen',render:item=>date(item.last_seen)},
        'nas_name','nas_ip','framed_ip','duration',
        {key:'download_bytes',label:'Download',render:item=>formatUsage(item.download_bytes)},
        {key:'upload_bytes',label:'Upload',render:item=>formatUsage(item.upload_bytes)}
      ],{caption:'Recorded PPP sessions',emptyText:'No local PPP sessions were recorded.'});
      let authSection;
      if(repliesResult.status==='fulfilled'){
        const result=repliesResult.value;
        authSection=el('section',{},el('h3',{class:'rf-form-section'},'RADIUS login replies'),
          message('Actual replies observed by this RADIUS server. Retention is limited to 30 days and 1,000 events per subscriber.'),
          recordTable(result.items||[],[
            {key:'event_at',label:'Reply time',render:item=>date(item.event_at)},
            {key:'reply_code',label:'Result',render:item=>item.reply_code==='Access-Accept'?'Accepted':item.reply_code==='Access-Reject'?'Rejected':shown(item.reply_code)},
            'nas_name','nas_ip','username'
          ],{caption:'RADIUS authentication replies',emptyText:'No local RADIUS login replies were recorded.'}));
      }else authSection=message('RADIUS login replies are unavailable for this account. Session records are shown below.');
      content.replaceChildren(details({username:data.user?.username,service:data.user?.plan_name,ip_address:row.framed_ip,mac_address:row.mac_address}),
        el('section',{},el('h3',{class:'rf-form-section'},'PPP sessions'),sessionsTable),authSection);
    });
  }
  function userProfileDialog(row){
    const content=el('div',{},message('Loading subscriber…'));
    const popup=dialog('Subscriber · '+row.username,content,{className:'rf-dialog--wide',onClose:()=>popup.remove()});
    document.body.append(popup);popup.showModal();
    request('/users/'+encodeURIComponent(row.id)).then(async data=>{
      if(!popup.open)return;
      if(row.infoOnly||row.archived_at||actor.read_only){content.replaceChildren(panel('Subscriber',details(data.tabs?.info||data.user)));return;}
      const formView=await subscriberEditor({api,data,actor,currency:settings.billing_currency,
        onChangeService:()=>{popup.close();changeService(data.user);},
        onCancel:()=>popup.close(),onActions:()=>{popup.close();userActions(data.user);},
        onSaved:()=>{popup.close();toast('Subscriber updated.');refresh();}});
      if(popup.open)content.replaceChildren(formView);
    }).catch(error=>{if(popup.open)content.replaceChildren(message(error.message||'Unable to load subscriber.','error'));});
  }
  function deviceWebInterface(row){
    if(!row.online||typeof row.framed_ip!=='string')return;
    const ip=row.framed_ip.trim();
    let host;
    if(/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip)&&ip.split('.').every(part=>Number(part)<=255))host=ip;
    else if(ip.includes(':')&&/^[0-9a-f:]+$/i.test(ip))host='['+ip+']';
    if(!host){toast('This online user does not have a valid IP address to open.',true);return;}
    window.open('http://'+host+'/','_blank','noopener,noreferrer');
  }
  function visibleKeys(row){
    const keys=Object.keys(row);
    return keys.filter(visibleField);
  }
  function details(value,usageHint=null) {
    if(value&&Array.isArray(value.items))return el('div',{},value.help||value.basis?message(value.help||value.basis):null,details(value.items));
    if(Array.isArray(value))return value.length?recordTable(value,visibleKeys(value[0]).filter(k=>!['secret','password_hash'].includes(k)).slice(0,12)):message('No records yet.');
    if(value&&typeof value==='object'){
      const entries=Object.entries(value).filter(([k])=>visibleField(k)&&!['password_hash','secret'].includes(k)),simple=entries.filter(([,v])=>v==null||typeof v!=='object'),nested=entries.filter(([,v])=>v&&typeof v==='object');
      return el('div',{},simple.length?el('dl',{class:'rf-detail-grid'},...simple.flatMap(([k,v])=>{
        const cell=el('dd',{},/_bytes$/.test(k)?bytes(v):shown(v));
        if(k==='daily_usage'&&usageHint)quotaHint(cell,usageHint);
        return [el('dt',{},human(k)),cell];
      })):null,...nested.map(([k,v])=>el('section',{class:'rf-detail-section'},el('h3',{},human(k)),details(v))));
    }
    return message(shown(value));
  }
  async function withBusy(control,action) {
    if(control?.disabled)return;const label=control?.textContent;
    if(control){control.disabled=true;control.setAttribute('aria-busy','true');}
    try{return await action();}catch(error){toast(error.message,true);if(error.pendingIntent&&intents.pending().some(p=>p.key===error.pendingIntent.key))reviewPending(error.pendingIntent);}finally{if(control?.isConnected){control.disabled=false;control.removeAttribute('aria-busy');if(label)control.textContent=label;}}
  }
  function editor(title,fields,{values={},save,afterSave=refresh,key=currentRoute,submitLabel='Save changes',cancel=true,success='Changes saved',safeRead=false,individualSubscriber=false,changedOnly=false}={}) {
    const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
    const ownSecurity=key.startsWith('/settings/two-factor-auth')||key==='/account/password';
    const readOnly=actor.read_only&&!ownSecurity&&!safeRead;
    const saveButton=button(submitLabel,null,{variant:'primary',type:'submit',disabled:readOnly});
    const defaults={...values,...(changedOnly?{}:drafts.get(key))};
    const newPasswords=new Set(fields.filter(field=>field.type==='password'||field.revealPassword).map(field=>field.name));
    for(const name of newPasswords)delete defaults[name];
    function canonicalValues(data){const out={...data};for(const field of fields)if(field.money&&out[field.name]!=null){const raw=Number(out[field.name])*100,amount=Math.round(raw);if(!Number.isSafeInteger(amount)||Math.abs(raw-amount)>0.00001)throw Error('Use a monetary amount with at most two decimal places');out[field.name]=amount;}return out;}
    const f=form(fields.map(x=>{let value=defaults[x.name];if(x.money&&value!=null)value/=100;if(x.type==='datetime-local'&&value){const d=new Date(value);if(Number.isFinite(d.getTime()))value=beirutInput(d).slice(0,16);}return {...x,label:x.money&&!/\([A-Z]{3}\)/.test(x.label)?`${x.label} (${settings.billing_currency})`:x.label,disabled:readOnly||x.disabled,...(x.name&&Object.hasOwn(defaults,x.name)?{value}:{})};}),{changedOnly,actions:[cancel?button('Discard changes',()=>{drafts.delete(key);refresh();}):null,saveButton],onSubmit:async(data)=>{
      if(readOnly)return;
      error.hidden=true;saveButton.disabled=true;saveButton.setAttribute('aria-busy','true');saveButton.querySelector('span').textContent='Saving…';
      try{
        if(changedOnly&&!Object.keys(data).length)throw Error('Change a value before saving.');
        const result=await save(canonicalValues(data));
        drafts.delete(key);
        if(afterPassword&&data.password){f.controls.get('password').value='';await afterPassword(result.user?.id,data.password);}
        if(success)toast(success);
        await afterSave?.(result);
      }catch(e){error.textContent=e.message;if(e.pendingIntent&&intents.pending().some(p=>p.key===e.pendingIntent.key))error.append(button('Review recorded outcome',()=>reviewPending(e.pendingIntent),{variant:'quiet'}));error.hidden=false;error.tabIndex=-1;error.focus();}finally{saveButton.disabled=false;saveButton.removeAttribute('aria-busy');saveButton.querySelector('span').textContent=submitLabel;}
    }});
    const afterPassword=individualSubscriber?personalCopy(f.controls.get('password'),{actor,api,kind:'subscriber'}):null;
    if(!changedOnly)f.addEventListener('input',()=>{try{drafts.set(key,canonicalValues(Object.fromEntries([...f.controls].filter(([k])=>!newPasswords.has(k)).map(([k,c])=>[k,c.multiple?[...c.selectedOptions].map(o=>o.value):c.type==='checkbox'?c.checked:c.type==='number'?(c.value===''?null:Number(c.value)):c.value]))));}catch{}});
    f.prepend(error);return panel(title,f);
  }
  function modalEditor(title,fields,options) {
    let d;const content=editor('',fields,{...options,cancel:false,afterSave:async value=>{d.close();await(options.afterSave||refresh)(value);}});d=dialog(title,content,{onClose:()=>d.remove()});document.body.append(d);d.showModal();return d;
  }
  async function reviewPending(intent) {
    try {
      const result=await request('/operations/'+intent.id),settled=result.found&&['completed','ready','failed'].includes(result.state);let d;
      const copy=settled?'The server recorded this outcome. Review it before starting another action.':'The outcome is not yet confirmed. Retry the unchanged submission to reuse its original request ID.';
      d=dialog('Recorded action',el('div',{},message(copy),details(result)),{actions:[button('Close',()=>d.close()),settled?button('Acknowledge outcome',()=>{intents.acknowledge(intent.key);d.close();toast('Recorded outcome acknowledged. You can submit a new action.');},{variant:'primary'}):null],onClose:()=>d.remove()});document.body.append(d);d.showModal();
    }catch(error){toast(error.message,true);}
  }
  function exportCsv(rows,name='report') {
    if(!rows.length){toast('There are no rows to download');return;}
    const keys=visibleKeys(rows[0]).filter(k=>!['password_hash','secret'].includes(k));
    const data=[keys.map(csvCell).join(','),...rows.map(row=>keys.map(k=>csvCell(typeof row[k]==='object'?shown(row[k]):row[k])).join(','))].join('\r\n');
    const url=URL.createObjectURL(new Blob(['\ufeff'+data],{type:'text/csv;charset=utf-8'})),a=el('a',{href:url,download:`nexus-${name}.csv`});a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  async function resource(main,{title,path,columns,fields,description,canCreate=true,canEdit=true,canDelete=false,actions,extraFields,defaults={},data:initial}) {
    if(actor.read_only){canCreate=false;canEdit=false;canDelete=false;}
    const data=initial||await collection(path),rows=data.system_group?[data.system_group,...items(data)]:items(data);
    if(fields==='schema')fields=await schemaFields(data.schema||{},data);
    const adminForm=canEdit&&(actor.role==='admin'||path==='/permissions/groups'&&actor.navigation_permissions?.includes('manage_permission_groups'))&&Array.isArray(fields);
    if(adminForm){
      const editable=fields.filter(f=>f.name&&!['password','hidden','section'].includes(f.type));
      const available=new Map(editable.map(f=>[f.name,f]));
      const keys=new Set(columns.map(c=>c.key||c));
      const tableFields=recordColumns([...columns,...editable.filter(f=>!keys.has(f.name)).map(f=>f.name)]);
      for(const col of tableFields) {
        const field=available.get(col.key);
        if(!field)continue;
        col.label=field.label||col.label;
        if(field.options){
          const labels=new Map(field.options.map(o=>[String(o.value??o),o.label??o]));
          col.render=(row,v)=>row.id==='system-administrator'&&path==='/permissions/groups'?'All permissions':(Array.isArray(v)?v:[v??'']).map(k=>labels.get(String(k))||shown(k)).join(', ')||'—';
        }
        const spec=data.schema?.[field.name];
        if(spec&&!spec.nullable&&['id','datetime','integer','number'].includes(spec.type))field.required=true;
      }
      columns=tableFields;
    }
    const edit=row=>{
      let formFields=typeof fields==='function'?fields(row):fields;
      if(row&&adminForm&&path==='/customers')formFields=formFields.filter(f=>!['portal_login','password'].includes(f.name));
      return modalEditor((row?'Edit ':'Add ')+title,formFields,{
        values:{...defaults,...row},key:path+'/'+(row?.id||'new'),changedOnly:!!row,
        save:values=>{
          const patch=normalizeSchemaValues(values,data.schema||{});
          if(row&&Object.keys(patch).length!==Object.keys(values).length)throw Error('A required value is missing.');
          return request(path+(row?'/'+encodeURIComponent(row.id):''),{method:row?'PATCH':'POST',
            body:{...patch,...(row?{revision:row.revision}:{}),...extraFields?.(values,row)}});
        }
      });
    };
    const actionsColumn={key:'actions',label:'Actions',sortable:false,filter:false,render:row=>row.locked&&path==='/permissions/groups'?el('strong',{},row.id==='system-administrator'?'Locked · All permissions':'Locked'):el('div',{class:'rf-row-actions'},canEdit&&fields?button('Edit',()=>edit(row),{variant:'quiet'}):null,adminForm&&path==='/customers'?button('Portal login',()=>modalEditor('Customer portal',[text('portal_login','Portal login'),text('password','New portal password',{type:'password',revealPassword:true,autocomplete:'new-password',help:'Leave blank to keep the current password.'})],{key:path+'/'+row.id+'/login',changedOnly:true,values:{portal_login:row.portal_login},save:values=>request(path+'/'+encodeURIComponent(row.id),{method:'PATCH',body:{...values,revision:row.revision}})}),{variant:'quiet'}):null,actions?.(row),canDelete?button('Archive',()=>{const warning=el('div',{},message(`Archive ${row.name||row.title||title}? Existing history will be retained.`));let d;const apply=button('Archive',()=>withBusy(apply,async()=>{await request(path+'/'+encodeURIComponent(row.id),{method:'DELETE',body:{revision:row.revision}});d.close();refresh();}),{variant:'danger'});d=dialog('Archive record',warning,{actions:[button('Cancel',()=>d.close()),apply],onClose:()=>d.remove()});document.body.append(d);d.showModal();}):null)};
    replace(main,heading(title,[button('Download',()=>exportCsv(rows,title.toLowerCase().replace(/\W+/g,'-')),{icon:'download'}),canCreate&&fields?button(`Add ${title}`,()=>edit(),{variant:'primary'}):null]),description?message(description):null,data?.capabilities?.note?message(data.capabilities.note):null,panel('',recordTable(rows,[...columns,((canEdit&&fields)||canDelete||actions)?actionsColumn:null].filter(Boolean))));
  }
  async function userFields() {
    const [plans,resellers,customers]=await Promise.all([api('/plans'),actor.role==='admin'?api('/resellers'):[],collection('/customers').catch(()=>({items:[]}))]);
    return [section('Login'),text('username','Username',{required:true,props:{maxlength:64,autocomplete:'off'}}),text('password','Password',{type:'password',revealPassword:true,props:{minlength:1},help:'Optional. PPP login stays off until a password is set.',autocomplete:'new-password'}),text('name','Full name',{required:true}),text('email','Email',{type:'email'}),section('Service'),select('plan_id','Service',plans.map(p=>option(p.id,p.name)),{required:true}),...(actor.role==='admin'?[select('reseller_id','Reseller',[emptyOption('Direct account'),...resellers.map(r=>option(r.id,r.name))])]:[]),section('Customer details'),select('customer_id','Customer',[emptyOption('No customer'),...items(customers).map(c=>option(c.id,c.name))]),text('mobile','Mobile'),text('nationality'),text('address'),text('region'),text('building'),text('cable_tag','Cable tag'),text('landline','Phone line'),select('line_type','Line type',['none','fiber','dsl'].map(x=>option(x,human(x)))),text('line_id','Line ID'),text('switch_name','Switch'),text('collector_name','Collector'),text('device'),text('mac_address','MAC address'),text('note','Notes',{type:'textarea',wide:true}),section('Tenant'),text('tenant_name','Tenant name'),text('tenant_phone','Tenant phone'),section('Billing'),check('own_price','Own price'),number('own_price_cents',`Own price (${settings.billing_currency} cents)`,{help:'Applies to future customer invoices. The reseller rate is set under Services.'}),number('discount_percent','Customer discount (%)',{min:0,max:100,step:0.01,value:0}),number('invoice_due_days','Invoice due after (days)',{disabled:!(actor.role==='admin'||actor.navigation_permissions?.includes('edit_invoice_due_days')),max:3650,value:1}),section('Location & network'),number('latitude','Latitude',{min:-90,max:90,step:'any'}),number('longitude','Longitude',{min:-180,max:180,step:'any'}),text('framed_ip','Static IPv4'),text('framed_pool','NAS address pool')];
  }
  async function userList(main,path,query) {
    const statusNames={'1':'online','3':'active','5':'stopped','6':'expiring_soon'},archived=path.endsWith('/archived'),status=archived?'archived':statusNames[query.get('status')]||query.get('status')||'all',line=query.get('line_type')||'all';
    const imported=archived&&query.get('tab')==='imported';
    const archiveTabs=archived&&(actor.role==='admin'||actor.navigation_permissions?.includes('manage_billing_history'))&&!actor.read_only?tabs([
      {value:'restorable',label:'Restorable users'},{value:'imported',label:'Imported snapshots'}
    ],value=>navigate(value==='imported'?path+'?tab=imported':path),
    {label:'Archived users',value:imported?'imported':'restorable'}):null;
    if(imported){
      const snapshots=archivedSnapshots({actor,request,search:query.get('search')||''});
      replace(main,heading('Archived Users'),archiveTabs,snapshots.node);
      return snapshots.ready;
    }
    const ticket=generation;let disposed=false,live=null,currentTable=null,watch=null;
    const active=()=>!disposed&&ticket===generation&&main.isConnected;
    const rateCells=createTrafficCellBindings(el);
    const clocks=new Map();
    let stopClock=null;
    function paintClocks(){
      const now=performance.now();
      for(const [node,row] of clocks){
        if(!node.isConnected){clocks.delete(node);continue;}
        const label=formatUptime(currentUptime(row,now));
        if(node.textContent!==label)node.textContent=label;
      }
    }
    function renderClock(row){
      const value=el('span',{style:{fontVariantNumeric:'tabular-nums',whiteSpace:'nowrap'}},formatUptime(currentUptime(row)));
      clocks.set(value,row);
      if(!groupAllows(actor,'/users?status=online'))return value;
      return el('button',{type:'button',class:'rf-uptime-open',title:'Open this subscriber’s connection history',
        'aria-label':'Connection history for '+row.username+', uptime '+formatUptime(currentUptime(row)),
        onclick:event=>{event?.stopPropagation?.();userConnectionDialog(row);}},value);
    }
    let quotaPoll=null,quotaById=new Map(),usernames;
    stopView=()=>{disposed=true;usernames?.stop();quotaPoll?.stop();quotaById.clear();stopClock?.();clocks.clear();live?.stop();live=null;watch?.destroy();rateCells.clear();};
    const title=archived?'Archived Users':status==='online'?'Online Users':'Users';
    const params=new URLSearchParams({status,line_type:line}),endpoint='/users/directory?'+params;
    const host=el('div',{class:'rf-user-list'}),liveState=el('span',{class:'rf-table-status',title:ONLINE_TRAFFIC_HELP,hidden:true});
    const quotaState=el('span',{class:'rf-table-status',role:'status',hidden:true,style:{fontSize:'12px',color:'var(--rf-orange)'},title:'Daily usage comes from NetFlow. Live traffic rates do not consume quota directly.'});
    const statuses=['all','online','offline','active','inactive','stopped','expired','expiring_soon','new_this_month','schedule_renew','pending_refill','no_pending_refill','has_freetime','has_static_ip','monthly_fup','overdue','owes_money','line_cancelled','top_daily','top_monthly'].filter(k=>k!=='online'||groupAllows(actor,'/users?status=online'));
    const filters=form([
      select('status','Status',archived?[option('archived','Archived')]:statuses.map(v=>option(v,human(v))),{value:status}),
      select('line_type','Line type',['all','none','fiber','dsl'].map(v=>option(v,human(v))),{value:line})
    ],{className:'rf-user-filters',onSubmit:values=>navigate(path+'?'+new URLSearchParams(values))});
    filters.addEventListener('change',()=>filters.requestSubmit());
    const toolbarHost=el('div',{class:'rf-user-search'});
    const toolbar=el('div',{class:'rf-user-tools',role:'group','aria-label':'Subscriber filters and actions'},toolbarHost,filters);
    const tools=el('div',{class:'rf-user-controls'},toolbar);
    replace(main,heading(title),archiveTabs,tools,el('p',{class:'rf-message',role:'status'},'Loading users…'));
    const data=await request(endpoint);if(!active())return;
    if(!archived)watch=createTrafficWatch({element:el,actorId:actor.id});
    const masked=row=>watch?watch.mask(row):row;
    const fullAdmin=!archived&&actor.role==='admin'&&!actor.read_only;
    const matchesStatus=u=>status==='online'?u.online:status==='offline'?!u.inactive&&!u.online&&!u.checking:true;
    // Older responses may still include admin-only PPPoE matches.
    const directoryRows=data=>items(data).filter(u=>fullAdmin||u.presence_source!=='pppoe_only')
      .map(u=>({...localOnlineRow(u),abuse:u.abuse===true})).filter(matchesStatus);
    const onlineLabel=u=>u.online?'Online':u.checking?'Checking':'Offline';
    const resellerLabel=u=>resellerCaption(u.reseller_username,u.reseller_name);
    const onlineColumn={key:'online',label:'Online',filter:true,liveKey:onlineLabel,
      searchValue:onlineLabel,
      render:u=>el('span',{class:`rf-status ${u.online?'is-success':''}`,title:'Online means a current session on this RADIUS server.'},onlineLabel(u))};
    let rows=directoryRows(data).map(masked),selected=[],exporting=false,ratesVisible=false;
    // A rate poll can return a copy of the original directory row. Keep
    // daily measurements separate so that copy cannot reset the quota cell.
    const used=row=>quotaById.get(row.id)?.used_bytes??row.used_bytes;
    const allowance=row=>quotaById.get(row.id)?.quota_bytes??row.quota_bytes;
    const usageColumn={key:'used_bytes',label:'Used Bytes',filter:true,value:used,
      liveKey:row=>{
        const q=quotaById.get(row.id),target=q??row;
        return [used(row),q?.bypass_bytes,allowance(row),q?.free_time_bytes,q?.network_bypass_bytes,
          target.display_fup_level,target.display_quota_bytes].join('/');
      },
      render:(row,value)=>{
        const q=quotaById.get(row.id),target=q??row;
        if(!groupDetailTab(actor,'Quota'))return bytes(value);
        const gauge=quotaGauge({id:row.id,used:value,free:q?.bypass_bytes,limit:allowance(row),
          display_fup_level:target.display_fup_level,display_quota_bytes:target.display_quota_bytes,
          time:q?.free_time_bytes,bypass:q?.network_bypass_bytes});
        gauge.addEventListener('click',event=>{event?.preventDefault?.();event?.stopPropagation?.();userUsageDialog(row);});
        return gauge;
      }};
    usernames=createUsernameColumn({observedAt:data.observed_at,readOnly:actor.read_only,archived,
      refresh:()=>{if(active())currentTable.setRows(tableRows());},onOpen:userProfileDialog});
    const addressColumn={key:'ip_mac',label:'IP / MAC',filter:true,
      value:u=>[u.framed_ip,u.mac_address].filter(Boolean).join(' '),
      render:u=>{
        const values=[el('span',{title:'IP address'},u.framed_ip||'—'),el('span',{title:'MAC address'},u.mac_address||'—')];
        return u.online&&u.framed_ip
      ?el('span',{class:'rf-user-address'},el('button',{type:'button',class:'rf-user-address-open',title:'Open the online user IP in a new tab',
            'aria-label':'Open web interface at '+u.framed_ip+' in a new tab',onclick:event=>{event?.stopPropagation?.();deviceWebInterface(u);}},...values))
          :el('span',{class:'rf-user-address'},...values);
      }};
    const definitions=[usernames.column,{key:'name',label:'Customer',filter:true},{key:'mobile',label:'Mobile',filter:true},{key:'plan_name',label:'Service',filter:true},{key:'reseller_username',label:'Reseller',filter:true,value:resellerLabel},onlineColumn,{key:'valid_until',label:'Expiry date',filter:true,liveKey:u=>[u.valid_until,u.scheduled_until,u.scheduled_count,u.waiting_funds].join('|'),
      render:u=>!u.scheduled_count?date(u.valid_until):el('div',{class:'rf-expiry-stack'},
        el('span',{},date(u.valid_until)),
        el('span',{class:'rf-scheduled-date',title:'Projected expiry · '+u.scheduled_count+' renewals remaining'},
          u.scheduled_until?date(u.scheduled_until):'Scheduled',el('b',{},'×'+u.scheduled_count),
          u.waiting_funds?el('small',{},'Awaiting funds'):null))},'status',usageColumn,'monthly_recorded_bytes','price_cents',addressColumn,'last_activity',
      {key:'uptime_seconds',label:'Uptime',filter:true,liveRate:true,value:u=>currentUptime(u),
        render:renderClock,searchValue:u=>formatUptime(currentUptime(u))},
      'created_at','address','building','switch_name','device','line_type','line_id','note'].map(c=>typeof c==='string'?{key:c,label:human(c.replace(/_cents$/,'')),filter:true,render:(u,v)=>/_bytes$/.test(c)?bytes(v):/_cents$/.test(c)?money(v,settings.billing_currency):/(_at|last_activity)$/.test(c)?date(v):shown(v)}:c);
    if(!archived&&groupAllows(actor,'/graph'))definitions.splice(6,0,...['download','upload'].map(direction=>({key:direction+'_bps',liveRate:true,label:direction==='download'?'Download':'Upload',filter:true,align:'right',value:u=>trafficRateView(u,direction).value,searchValue:u=>trafficRateView(u,direction).text,render:u=>rateCells.render(u,direction)})));
    const grid=fullAdmin?userGrid({actor,request,params}):null;
    if(grid)definitions.push(...grid.moreColumns());
    definitions.push({key:'actions',label:'Actions',sortable:false,filter:false,
      liveKey:u=>JSON.stringify([u.id,u.username,canShowOnlineTorch(actor,u)]),
      render:u=>el('div',{class:'rf-row-actions'},
        button('Actions',event=>{event?.stopPropagation?.();selection&&selected.length>1&&selected.includes(u.id)?selection.show():userActions(u);},{variant:'quiet','aria-label':'Actions for '+u.username}),
        actor.read_only?null:button('Renew',event=>{event?.stopPropagation?.();return userActions(u,'renew');},{variant:'primary','aria-label':'Renew '+u.username}))});
    const defaults=['username','name','mobile','plan_name','reseller_username','online','valid_until','status','used_bytes','ip_mac','actions'];
    if(status==='online'&&groupAllows(actor,'/graph'))defaults.push('download_bps','upload_bps');
    const layout=createUserColumns({actor,archived,online:status==='online',definitions,defaults,
      onError:()=>toast('Browser storage is unavailable. This column layout will last until you leave the page.',true)});
    const {chosen}=layout;
    const selection=!actor.read_only&&!archived?createUserSelection({actor,request,toast,refresh,
      clear:()=>currentTable.clearSelection(),openSingle:userActions,
      openBulk:(_ids,rows)=>{drafts.set('bulkSelection',rows);navigate('/users/update-bulk');}
    }):null;
    const download=button('Download selected',()=>downloadUsers(true),{disabled:true});
    const downloadAll=button('Download',()=>downloadUsers(false));
    const syncDownloads=()=>{download.disabled=exporting||!selected.length;downloadAll.disabled=exporting;};
    const selectionChanged=ids=>{
      selected=ids;
      const keys=new Set(ids);
      selection?.update(ids.length?rows.filter(row=>keys.has(row.id)):[]);
      syncDownloads();
    };
    async function downloadUsers(selectedOnly){
      if(!active()||exporting||selectedOnly&&(actor.read_only||!selected.length))return;
      // Hold the clicked selection stable while the server rechecks access.
      const ids=selectedOnly?new Set(selected):null,control=selectedOnly?download:downloadAll;
      exporting=true;syncDownloads();control.setAttribute('aria-busy','true');
      try{
        const full=directoryRows(await request('/users/export?'+params));
        if(!active())return;
        const records=ids?full.filter(row=>ids.has(row.id)):full;
        if(ids&&records.length!==ids.size){toast('Some selected users are no longer available. Refresh the list and select them again.',true);return;}
        exportCsv(records.map(masked),selectedOnly?'selected-users':'users');
      }catch(error){if(active())toast(error.message,true);}
      finally{exporting=false;control.removeAttribute('aria-busy');syncDownloads();}
    }
    const tableRows=()=>status==='top_daily'&&quotaById.size
      ?[...rows].sort((a,b)=>used(b)-used(a)||a.username.localeCompare(b.username)):rows;
    const quotaNotice=text=>{
      if(quotaState.textContent!==text)quotaState.textContent=text;
      quotaState.hidden=!text;
    };
    const syncQuota=enabled=>{
      if(!enabled){quotaPoll?.stop();quotaPoll=null;quotaNotice('');return;}
      if(quotaPoll)return;
      quotaPoll=createQuotaPoller({
        load:()=>request('/users/quota-usage',{timeoutMs:6000}),
        onSnapshot:snapshot=>{
          if(!active()||!quotaPoll)return;
          quotaNotice(fullAdmin?quotaFeedWarning(snapshot):'');
          const next=new Map(snapshot.items.map(row=>[row.id,row]));
          const changed=rows.some(row=>{
            const before=quotaById.get(row.id),after=next.get(row.id);
            // Absence on a fresh item disables the target even if the directory had one.
            const prior=before??row,target=after??row;
            return (after?.used_bytes??row.used_bytes)!==(before?.used_bytes??row.used_bytes)||
              (after?.quota_bytes??row.quota_bytes)!==(before?.quota_bytes??row.quota_bytes)||
              target.display_fup_level!==prior.display_fup_level||target.display_quota_bytes!==prior.display_quota_bytes||
              after?.free_time_bytes!==before?.free_time_bytes||after?.network_bypass_bytes!==before?.network_bypass_bytes||
              after?.bypass_bytes!==before?.bypass_bytes;
          });
          quotaById=next;
          if(changed)currentTable.setRows(tableRows());
        },
        onError:()=>{if(active()&&quotaPoll)quotaNotice('Quota refresh unavailable');}
      });
      quotaPoll.start();
    };
    const syncLive=enabled=>{
      ratesVisible=enabled;liveState.hidden=!enabled;
      if(archived||!enabled&&!stopClock&&status!=='online'){live?.stop();live=null;return;}if(live)return;
      // The traffic feed covers the whole authorized directory. Don't request
      // a new filtered list just because a different subscriber came online.
      const scopedIds=status==='online'||status==='all'?null:new Set(rows.map(u=>u.id));
      const eligible=u=>!u.archived&&(line==='all'||u.line_type===line)&&(!scopedIds||scopedIds.has(u.id));
      live=createOnlineUsersPoller({watch,backgroundDirectory:true,initialRows:rows,startImmediately:true,
        loadTraffic:({query})=>request('/users/online-traffic'+(ratesVisible?query:'?watch='),{timeoutMs:6500}),
        reloadRows:async()=>directoryRows(await request(endpoint,{timeoutMs:8000})),onRows:next=>{
        next=next.filter(matchesStatus);
        const stable=sameTrafficDirectory(rows,next)&&rows.every((row,i)=>row.username===next[i].username&&
          row.scheduled_count===next[i].scheduled_count&&row.scheduled_until===next[i].scheduled_until&&row.waiting_funds===next[i].waiting_funds&&
          row.valid_until===next[i].valid_until&&row.status===next[i].status&&row.inactive===next[i].inactive&&row.abuse===next[i].abuse&&
          row.framed_ip===next[i].framed_ip&&row.mac_address===next[i].mac_address&&
          row.expired===next[i].expired&&row.expiring_soon===next[i].expiring_soon&&row.abuse===next[i].abuse&&row.provisioning_required===next[i].provisioning_required&&
          resellerLabel(row)===resellerLabel(next[i])&&(row.traffic?.status==='restricted')===(next[i].traffic?.status==='restricted'));
        rows=retainTrafficRows(rows,next);
        if(!stable||(ratesVisible||stopClock)&&currentTable.hasLiveQuery()){
          currentTable.setRows(tableRows());
          const ids=currentTable.getSelected();
          if(ids.length!==selected.length)selectionChanged(ids);
        }
        if(ratesVisible)rateCells.update(rows);
        if(stopClock)paintClocks();
      },onState:(value,context)=>{
        const text=onlineTrafficStateLabel(value,context);
        if(liveState.textContent!==text)liveState.textContent=text;
      },isActive:active,eligible,onlineOnly:status==='online'});
    };
    const liveHeader=watch&&el('label',{style:{whiteSpace:'nowrap',cursor:'pointer',display:'inline-flex',alignItems:'center',gap:'4px'}},watch.pageBox,'Live');
    function orderedColumns(){
      const visible=layout.visible().map(c=>({...c,maxChars:layout.width(c.key),fixedWidth:layout.fixed(c.key),onResize:n=>picker.resize(c.key,n)}));
      const ratesAt=!watch?-1:visible.findIndex(c=>c.key==='download_bps'||c.key==='upload_bps');
      // The Live checkbox travels with the first visible rate, separate from row selection.
      if(ratesAt>=0)visible.splice(ratesAt,0,{key:'live',label:liveHeader,width:'1%',align:'center',sortable:false,filter:false,liveKey:u=>JSON.stringify([u.username,u.online,u.traffic?.status==='restricted']),render:u=>watch.checkbox(u)});
      return {visible,ratesAt};
    }
    let detailsReady=false,loadingDetails=false;
    async function loadExtraColumns(){
      if(!grid||detailsReady||loadingDetails||!additionalUserFields.some(f=>chosen.has(f.name)))return;
      loadingDetails=true;
      try{
        await grid.load();
        detailsReady=true;
        if(active())currentTable.setRows(tableRows());
      }catch(error){if(active())toast(error.message,true);}
      finally{loadingDetails=false;}
    }
    const renderRows=()=>{
      rateCells.clear();
      stopClock?.();clocks.clear();
      stopClock=!archived&&chosen.has('uptime_seconds')?everySecond(paintClocks,active):null;
      const {visible,ratesAt}=orderedColumns();
      const showQuota=!archived&&chosen.has('used_bytes');
      currentTable=recordTable(tableRows(),visible,{initialSort:['top_daily','top_monthly'].includes(status)?null:'username',onVisibleRows:ratesAt>=0?watch?.setVisible:undefined,search:'Search users',toolbarHost,liveRows:showQuota||ratesAt>=0||!!stopClock||status==='online',selectable:!actor.read_only,selectOnRowClick:!!selection,selectMatching:!!selection,onSelectionChange:selectionChanged,caption:'Subscribers'});
      if(watch)watch.controls.hidden=ratesAt<0;
      if(selected.length)currentTable.setSelected(selected);
      replace(host,currentTable);syncLive(ratesAt>=0);syncQuota(showQuota);
      void loadExtraColumns();
    };
    const picker=userColumnPicker({definitions,layout,onVisibility:renderRows,onWidth:(key,n)=>currentTable.setColumnWidth(key,n),
      onOrder:()=>currentTable.reorderColumns(orderedColumns().visible.map(c=>c.key))});
    const choices=picker.element;
    choices.hidden=true;
    const columns=button('Columns',()=>{
      choices.hidden=!choices.hidden;
      columns.setAttribute('aria-expanded',String(!choices.hidden));
    },{'aria-controls':choices.id,'aria-expanded':'false',className:'rf-user-columns'});
    toolbar.append(columns);
    if(selection){
      selection.element.prepend(el('span',{class:'rf-click-hint','aria-hidden':'true',title:'Select users by clicking rows'},'Click rows'));
      toolbar.append(selection.element);
    }
    if(!actor.read_only)toolbar.append(download);
    if(watch){
      watch.controls.className='rf-user-watch';
      watch.controls.style.flexWrap='nowrap';
      toolbar.append(watch.controls);
    }
    // Let column choices expand below the row without widening its scroll area.
    tools.append(choices);
    const clients=status==='online'&&(actor.role==='admin'||actor.navigation_permissions?.includes('view_pppoe_clients'))&&!actor.read_only?el('a',{class:'rf-button rf-button--secondary',href:'#ref/pppoe-clients'},'All PPPoE clients'):null;
    replace(main,heading(title,[quotaState,liveState,clients,downloadAll,groupAllows(actor,'/users/add')?button('Add User',()=>navigate('/users/add'),{variant:'primary'}):null]),archiveTabs,tools,panel('',host));renderRows();
  }
  function customerLedger(rows, onRecorded, summary=[]) {
    const actions=r=>{
      const base='/users/'+encodeURIComponent(r.subscriber_id)+'/retail-invoices';
      const history=button('Receipts',e=>withBusy(e.currentTarget,async()=>{
        const info=Array.isArray(r.payments)?r:items(await request(base)).find(x=>x.id===r.id);
        if(!info)throw Error('Invoice has moved. Reload to review the latest receipts.');
        const body=el('div',{},details({original:money(info.base_cents,info.currency),discount:money(info.discount_cents,info.currency),total:money(info.total_cents,info.currency),remaining:money(info.remaining_cents,info.currency),due:date(info.due_at)}),
          recordTable((info.payments||[]).map(p=>({...p,currency:info.currency})),['created_at','amount_cents','reference'],{emptyText:'No payments recorded.'}));
        const d=dialog('Customer invoice '+info.number,body,{onClose:()=>d.remove()});
        document.body.append(d);d.showModal();
      }),{variant:'quiet'});
      const collect=button('Record payment',()=>{
        const request_id=crypto.randomUUID();
        modalEditor('Collect '+r.number,[
          text('balance','Remaining',{readOnly:true,value:money(r.remaining_cents,r.currency)}),
          number('amount_cents','Amount ('+r.currency+')',{required:true,min:1,max:r.remaining_cents}),
          text('reference','Receipt reference',{required:true,props:{maxlength:100},help:'Enter a unique cash or transfer receipt number.'})
        ],{key:base+'/'+r.id+'/payment',values:{amount_cents:r.remaining_cents},success:'Customer payment recorded',submitLabel:'Record payment',
          save:values=>request(base+'/'+encodeURIComponent(r.id)+'/payments',{method:'POST',body:{request_id,amount_cents:values.amount_cents,reference:values.reference}}),
          afterSave:onRecorded});
      },{variant:'quiet'});
      return el('div',{class:'rf-row-actions'},history,...(actor.read_only||r.remaining_cents===0?[]:[collect]));
    };
    return panel('Customer invoices',
      summary.length?message(summary.map(x=>money(x.total_cents,x.currency)+' billed · '+money(x.paid_cents,x.currency)+' paid · '+money(x.remaining_cents,x.currency)+' due').join('   /   ')):null,
      recordTable(rows,['number','username','service_name','total_cents','paid_cents','remaining_cents','due_at',
      {key:'status',label:'Status',filter:true,render:r=>r.overdue?'Overdue · '+human(r.status):human(r.status)},
      {key:'actions',label:'Actions',render:actions}],{emptyText:'No customer invoices for this selection.'}));
  }
  async function customerInvoicesPage(main,query) {
    const status=query.get('status')||'all', search=query.get('search')||'', page=Math.max(1,parseInt(query.get('page'),10)||1);
    const url=(n,s=status,q=search)=>'/retail-invoices?'+new URLSearchParams({status:s,search:q,page:String(n),page_size:'100'});
    const result=await request(url(page));
    const filter=editor('Filters',[select('status','Payment status',['all','unpaid','pending','partial','overdue','paid'].map(k=>option(k,human(k)))),text('search','Search')],
      {values:{status,search},key:'customer-ledger',safeRead:true,cancel:false,success:null,submitLabel:'Search',save:async values=>values,afterSave:v=>navigate(url(1,v.status,v.search||''))});
    replace(main,heading('Customer billing'),filter,customerLedger(items(result),refresh,result.totals_by_currency),
      el('div',{class:'rf-row-actions'},button('Previous',()=>navigate(url(page-1)),{disabled:page<=1,variant:'quiet'}),
        el('span',{},result.total+' invoices · Page '+page+' of '+Math.max(1,Math.ceil(result.total/result.page_size))),
        button('Next',()=>navigate(url(page+1)),{disabled:page*result.page_size>=result.total,variant:'quiet'})));
  }
  async function userDetail(main,id,requestedTab) {
    const pageGeneration=generation;
    const response=await request('/users/'+encodeURIComponent(id)),u=localOnlineRow(response.user),data={...response,user:u};
    if(pageGeneration!==generation||!main.isConnected)return;
    const host=el('div',{class:'rf-user-tab-content'});let ticket=0,stopUserView=null,profileEditor=null;
    stopView=()=>{ticket++;stopUserView?.();};
    const show=async name=>{stopUserView?.();stopUserView=null;userTabs.set(id,name);const turn=++ticket;replace(host,message('Loading…'));try{let node;
      if(name==='overview'){
        const overview=turn===1?data.tabs.overview:await request('/users/'+encodeURIComponent(id)+'/overview');
        if(turn!==ticket)return;
        // Keep profile edits bound to their original revision while refreshing usage.
        const current=localOnlineRow(overview.user??u);
        node=el('div',{class:'rf-user-overview'},
          panel('Account',details({name:current.name,username:current.username,service:current.plan_name,reseller:current.reseller_name||'Direct',
            status:current.status,online:current.online,expiry:current.valid_until?date(current.valid_until):'Unpaid',phone:current.mobile,
            email:current.email,created:date(current.created_at)})),
          panel('Usage & billing',details({daily_usage:formatUsage(current.used_bytes),'free + bypass':formatUsage(current.bypass_bytes),
            daily_allowance:formatUsage(current.quota_bytes),fup:current.fup,level:current.fup_level,
            customer_due:current.customer_outstanding_by_currency?.map(v=>money(v.amount_cents,v.currency)).join(' · ')||'—',
            unpaid_customer_invoices:current.unpaid_customer_invoices||0,unpaid_invoices:overview.invoices.pending,paid_invoices:overview.invoices.paid},
            overview.today??{chargeable_bytes:current.used_bytes,bypass_bytes:current.bypass_bytes,quota_bytes:current.quota_bytes})),
          panel('Recent sessions',details(overview.sessions)));
      }
      else if(name==='info'&&actor.read_only)node=panel('Info',details(Object.fromEntries(['name','username','email','mobile','address','region','building','line_type','line_id','tenant_name','tenant_phone','note'].map(k=>[k,u[k]]))));
      else if(name==='info'){
        const reload=()=>{if(host.isConnected)navigate('/users/edit/'+encodeURIComponent(id)+'?tab=info',{reload:true});};
        node=profileEditor??=await subscriberEditor({api,data,actor,currency:settings.billing_currency,
          onChangeService:()=>changeService(u),
          onCancel:reload,onActions:()=>userActions(u),onSaved:()=>{toast('Subscriber updated.');reload();}});
      }
      else if(name==='location')node=editor('Location',[number('latitude','Latitude',{min:-90,max:90,step:'any'}),number('longitude','Longitude',{min:-180,max:180,step:'any'}),text('address'),text('region'),text('building')],{values:u,key:`user/${id}/location`,save:values=>request('/users/'+encodeURIComponent(id),{method:'PATCH',body:{...values,revision:data.revision}})});
      else if(name==='invoices'){
        const retail=actor.read_only?null:await request('/users/'+encodeURIComponent(id)+'/retail-invoices');
        const purchases=panel('Service purchases',recordTable(items(data.tabs.invoices),['number','plan_name','amount_cents','currency','status','created_at',{key:'actions',label:'Actions',render:r=>r.status==='pending'&&!actor.read_only?button('Record payment',()=>navigate('/billing?id='+encodeURIComponent(r.id)),{variant:'quiet'}):null}]));
        const archive=turn===ticket&&canReadHistory(actor)?billingHistory({actor,request,subscriberId:id}):null;
        node=el('div',{},retail?customerLedger(items(retail),()=>show('invoices'),retail.totals_by_currency):null,purchases,archive?.node);
      }
      else if(name==='wallet')node=walletPanel(u,data.tabs.wallet);
      else if(name==='documents')node=await documentPanel(u,data.tabs.documents);
      else if(name==='logs')node=authenticationLogPanel(id,data.tabs.logs);
      else if(name==='quota'){
        const value=data.tabs.quota,content=el('div');
        let quotaTurn=0;
        const showQuota=async key=>{
          const sequence=++quotaTurn;
          try{
            let history=value;
            if(key==='hourly'){
              replace(content,message('Loading hourly measurements…'));
              const result=await request(`/users/${encodeURIComponent(id)}/quota/hourly`);
              history=result.items;
            }else if(turn>1||sequence>1){
              replace(content,message('Loading usage…'));
              history=await request(`/users/${encodeURIComponent(id)}/quota`);
            }
            if(sequence!==quotaTurn||turn!==ticket)return;
            usageHistoryContent(content,history,key);addGraphs(content,id,key);
          }catch(error){if(sequence===quotaTurn&&turn===ticket)replace(content,message(error.message,'error'));}
        };
        node=panel('Quota',tabs(['Daily','Weekly','Monthly','Yearly','Hourly'].map(label=>({label,value:label.toLowerCase()})),showQuota,{label:'Usage period'}),content);showQuota('daily');
      }else if(name==='live_graph'){const graph=liveGraphPanel(id);node=graph.node;if(turn===ticket){stopUserView=graph.dispose;graph.start();}}
      else if(name==='speed_history'){const graph=speedHistoryPanel(id);node=graph.node;if(turn===ticket){stopUserView=graph.dispose;graph.start();}}
      else {const value=data.tabs?.[name]??await request(`/users/${encodeURIComponent(id)}/${name}`);node=panel(human(name),details(value));}
      if(turn===ticket&&host.isConnected)replace(host,node);
    }catch(e){if(turn===ticket)replace(host,message(e.message,'error'));}};
    const names=['Overview','Info','Location','Documents','Quota','Live graph','Speed history','Invoices','Wallet','Counters','Refills','Logs'].filter(label=>groupDetailTab(actor,label));
    const selected=requestedTab||userTabs.get(id)||'overview',entries=names.map(label=>({label,value:label.toLowerCase().replace(' ','_')})),initial=entries.some(e=>e.value===selected)?selected:'overview';
    const setupNote=u.provisioning_required===true?el('p',{class:'rf-chart-caption',role:'note'},'PPP login is off. Set a password in Info to enable login.'):null;
    replace(main,heading(u.username,[button('Back to users',()=>navigate('/users')),!actor.read_only?button('Change Service',()=>changeService(u)):null,!actor.read_only?button('Actions',()=>userActions(u)):null]),setupNote,tabs(entries,show,{label:'User sections',value:initial}),host);await show(initial);
    if(['actions','change-service'].includes(requestedTab)&&!actor.read_only&&host.isConnected){
      currentRoute='/users/edit/'+encodeURIComponent(id);
      history.replaceState(null,'','#ref'+currentRoute);
      if(requestedTab==='change-service')await changeService(u);
      else await userActions(u);
    }
  }
  function liveGraphPanel(id) {
    const content=el('div'),state=el('p',{class:'rf-chart-status','aria-live':'polite'});let disposed=false,timer=null,busy=false;
    const chartHost=el('div',{class:'rf-live-plot'}),readings=el('details',{},el('summary',{style:{cursor:'pointer',padding:'10px'}},'Accounting intervals'));
    const rows=el('div');
    readings.append(rows);
    content.append(chartHost,readings);
    const speed=v=>Number.isFinite(v)?(v/1e6).toLocaleString(undefined,{maximumFractionDigits:v>=1e6?1:3})+' Mbps':'—';
    let previous;
    async function load(){
      if(disposed||busy||document.hidden)return;
      busy=true;
      try{
        const value=await request('/users/'+encodeURIComponent(id)+'/live-graph');
        if(disposed)return;
        const series=value.series,latest=series.at(-1);
        state.textContent=value.latest_observed_at?(value.fresh?'Latest sample':'Stale sample')+' · '+beirutStamp(value.latest_observed_at)+' · Checks every 10 s':'Waiting for accounting samples';
        const key=[latest?.id,latest?.observed_at,series.length].join('/');
        if(previous===key)return;
        const chart=accountingChart(series);
        const metric=(key,label,color)=>{
          const peak=series.slice(-120).reduce((n,r)=>Number.isFinite(r[key])?Math.max(n??0,r[key]):n,null);
          return el('div',{style:{borderLeft:'3px solid '+color,padding:'6px 12px'}},
            el('strong',{style:{color}},label),
            el('div',{style:{fontSize:'clamp(15px,2vw,23px)',fontWeight:'700',fontVariantNumeric:'tabular-nums'}},speed(latest?.[key])),
            el('small',{},'Peak '+speed(peak)));
        };
        replace(chartHost,el('div',{style:{padding:'12px'}},
          el('div',{style:{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'10px',marginBottom:'14px'}},
            metric('download_bps','Download','#078153'),metric('upload_bps','Upload','#2563eb')),
          chart||message('Waiting for a measured interval.'),
          el('small',{class:'rf-chart-caption'},'Last '+Math.min(series.length,120)+' samples · Interval averages · Hover or tap for details')));
        replace(rows,message(value.basis),recordTable(series,[{key:'observed_at',label:'Observed',render:r=>date(r.observed_at)},
          {key:'download_bps',label:'Download',render:r=>speed(r.download_bps)},
          {key:'upload_bps',label:'Upload',render:r=>speed(r.upload_bps)},'input_bytes','output_bytes'],
          {caption:'Measured accounting intervals',emptyText:'Samples will appear after new RADIUS accounting updates.'}));
        previous=key;
      }catch(error){if(!disposed)state.textContent=error.message}finally{busy=false}
    }
    return{node:panel({title:'Live graph',actions:[button('Refresh',()=>load())]},state,content),start(){load();timer=setInterval(load,10000);},dispose(){disposed=true;clearInterval(timer);}};
  }
  function speedHistoryPanel(id,selected){
    const periods=[['Daily','daily'],['Weekly','weekly'],['Monthly','monthly'],['Yearly','yearly']].filter(([,key])=>!selected||key===selected);let disposed=false,sequence=0;
    const rate=value=>Number.isFinite(value)?(value/1e6).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})+' Mbps':'—';
    const stats=(label,items,key)=>{
      const measured=items.filter(row=>Number.isFinite(row[key])),latest=measured.at(-1),max=measured.length?Math.max(...measured.map(row=>row[key])):null,weight=measured.reduce((sum,row)=>sum+(Number.isFinite(row.measured_seconds)&&row.measured_seconds>0?row.measured_seconds:1),0),average=weight?measured.reduce((sum,row)=>sum+row[key]*(Number.isFinite(row.measured_seconds)&&row.measured_seconds>0?row.measured_seconds:1),0)/weight:null;
      return el('section',{class:'rf-speed-direction '+(key==='download_bps'?'is-download':'is-upload')},el('h3',{},label),el('div',{class:'rf-speed-metrics'},...[["Max",max],["Average",average],["Current",latest?.[key]??null]].map(([name,value])=>el('div',{class:'rf-speed-metric'},el('span',{},name),el('strong',{},rate(value))))));
    };
    const cards=periods.map(()=>el('div',{class:'sg-card'}));
    const refresh=button(selected?'Refresh graph':'Refresh graphs',load);
    const node=panel({title:'Traffic history',actions:[refresh]},el('div',{class:'sg-grid'},...cards));
    async function load(){
      const turn=++sequence;
      refresh.disabled=true;
      await Promise.all(periods.map(async ([label,period],i)=>{
        const card=cards[i];
        replace(card,message('Loading '+label.toLowerCase()+' graph…'));
        try{
          const data=await request('/users/'+encodeURIComponent(id)+'/speed-history?period='+period);
          if(disposed||turn!==sequence)return;
          const rows=data.items,chart=speedHistoryChart(rows,period,data.range);
          replace(card,el('div',{class:'sg-title'},el('strong',{},label+' Graph'),el('span',{},data.resolution_label)),
            chart||message('No measured speeds in this period.'),
            stats('Download',rows,'download_bps'),stats('Upload',rows,'upload_bps'),
            el('small',{},Number(data.observed_hours).toFixed(2)+' hours observed · Beirut time · Hover for interval averages. Current is the latest measured average.'+(data.active_bucket_partial?' Last interval is partial.':'')+' Gaps indicate missing samples.'));
        }catch(e){if(!disposed&&turn===sequence)replace(card,message(label+' · '+e.message,'error'));}
      }));
      if(!disposed&&turn===sequence)refresh.disabled=false;
    }
    return {node,start:load,dispose(){disposed=true;sequence++;}};
  }
  function addGraphs(view,id,key='daily'){
    if(key==='hourly')return;
    if(actor.read_only&&!actor.permissions?.includes('view_user_graph'))return;
    const graphs=speedHistoryPanel(id,key);
    const [candles,...rest]=view.children;
    replace(view,candles,graphs.node,...rest);
    graphs.start();
  }
  function graphDirectory(main){
    const input=el('input',{class:'rf-input',type:'search',placeholder:'Search username, customer, IP, MAC, service…','aria-label':'Search subscribers'});
    const matches=el('div',{class:'sg-matches'}),out=el('div');
    let dead=false,graph,entries=[];
    replace(main,panel('Graph',input,matches),out);
    function pick(user){
      const slot=el('div',{class:'sg-selected'});
      const show=key=>{
        graph?.dispose();
        graph=speedHistoryPanel(user.id,key);
        replace(slot,graph.node);
        graph.start();
      };
      const nav=tabs(['Daily','Weekly','Monthly','Yearly'].map(label=>({label,value:label.toLowerCase()})),show,{label:'Traffic history period'});
      replace(out,el('h2',{},user.username+' · '+user.name),nav,slot);
      input.value=user.username;replace(matches);show('daily');
    }
    function find(){
      const words=input.value.toLowerCase().trim().split(/\s+/);
      const results=entries.filter(e=>words.every(w=>e.text.includes(w)));
      replace(matches,el('small',{},results.length>30?'Showing 30 of '+results.length+' · Refine your search':results.length+' matches'),
        ...results.slice(0,30).map(({user:u})=>button([u.username,u.name,u.plan_name,u.framed_ip].filter(Boolean).join(' · '),()=>pick(u),{variant:'quiet'})));
      return results;
    }
    input.addEventListener('input',find);
    input.addEventListener('keydown',e=>{if(e.key==='Enter'){const list=find();if(list.length===1)pick(list[0].user);}});
    replace(matches,message('Loading subscribers…'));
    request('/users/directory?status=all&line_type=all').then(({items})=>{
      if(dead)return;
      entries=items.map(user=>({user,text:[user.username,user.name,user.mobile,user.plan_name,user.reseller_name,user.reseller_username,user.framed_ip,user.mac_address,user.address,user.building,user.line_type,user.switch_name,user.line_id,user.note,user.status].filter(Boolean).join(' ').toLowerCase()}));
      find();
    }).catch(e=>{if(!dead)replace(matches,message(e.message,'error'));});
    return ()=>{dead=true;graph?.dispose();};
  }
  function authenticationLogPanel(id,activity) {
    const host=el('div');let turn=0;
    const show=async section=>{const current=++turn;if(section==='activity'){replace(host,details(activity.items||[]));return;}replace(host,message('Loading RADIUS reply records…'));try{
      let page=1,rows=[];const content=el('div'),more=button('Load older replies',async e=>withBusy(e.currentTarget,async()=>load()),{variant:'quiet'});
      const load=async()=>{const result=await request(`/users/${encodeURIComponent(id)}/logs/authentication-replies?page=${page}&page_size=100`);if(current!==turn)return;rows.push(...result.items);page++;replace(content,recordTable(rows,['event_at','reply_code','nas_name','nas_ip','username'],{caption:'Actual RADIUS replies',emptyText:'No RADIUS replies have been recorded for this user.'}));more.hidden=rows.length>=result.total;};
      await load();if(current===turn)replace(host,message('Actual replies observed by the local FreeRADIUS post-authentication hook. Retained for30 days, up to1,000 per user. Earlier events are not reconstructed.'),content,more);
    }catch(error){if(current===turn)replace(host,message(error.message,'error'));}};
    const node=panel('Logs',tabs([{label:'Activity',value:'activity'},{label:'RADIUS replies',value:'radius'}],show,{label:'Log type'}),host);show('activity');return node;
  }
  async function userActions(row,shortcut) {
    const pageGeneration=generation;
    try {
      const data=await request('/users/'+encodeURIComponent(row.id)),user=data.user,base='/users/'+encodeURIComponent(user.id),entries=[];let d;
      if(pageGeneration!==generation)return;
      const renew=()=>openRecharge({base,user,request,confirmPurchase,details,message,money,date,toast,refresh,navigate});
      if(shortcut==='renew'&&!actor.read_only)return await renew();
      const add=(label,fn,{disabled=false,reason=''}={})=>entries.push(userActionButton(label,()=>{d.close();Promise.resolve().then(fn).catch(error=>toast(error.message,true));},{variant:'quiet',disabled,title:reason||undefined}));
      const tab=name=>navigate('/users/edit/'+encodeURIComponent(user.id)+'?tab='+name);
      const addDiagnostics=()=>{
        add('Ping',()=>pingPanel(user));
        add('Torch',()=>torchPanel(user));
      };
      const diagnosticsFirst=canShowOnlineTorch(actor,row);
      if(diagnosticsFirst)addDiagnostics();
      const execute=async(action,body={})=>{const result=await request(base+'/'+action,{method:'POST',body:{...body,request_id:crypto.randomUUID()}});toast((action==='actions/reset-mac'?'Device MAC and login restriction cleared. ':'')+(result.queued_sessions>0?'Disconnect queued. Check session delivery status.':result.queued_sessions===0?'No disconnect queued.':'Action recorded'));refresh();return result;};
      const grant=(action,label,days=false)=>modalEditor(label,[...(days?[number('days','Days',{required:true,min:1,max:366})]:[]),text('reason','Reason',{required:true,type:'textarea'}),check('confirm_complimentary','Confirm this is a complimentary grant without a charge')],{save:values=>request(base+'/actions/'+action,{method:'POST',body:{...values,request_id:crypto.randomUUID()}})});
      add(actor.read_only?'View info':'Edit',()=>tab('info'));
      if(groupDetailTab(actor,'Live graph'))add('View User Sessions',()=>tab('live_graph'));
      if(groupDetailTab(actor,'Wallet'))add('Wallet',()=>tab('wallet'));
      add('Copy Details',async()=>{await navigator.clipboard.writeText(`${user.username}\n${user.name}\n${user.plan_name}\n${user.framed_ip||''}`);toast('User details copied');});
      if(!actor.read_only){
        add('Renew',renew);
        add('Bind MAC',()=>modalEditor('Bind MAC',[text('mac_address','MAC address',{required:true,value:user.mac_address||'',help:'The NAS must include Calling-Station-Id in RADIUS requests. A changed binding reconnects active sessions.'})],{save:values=>request(base+'/actions/bind-mac',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})}));
        add('Reset Mac',()=>execute('actions/reset-mac'));
        add('In/active',async()=>{await request(base,{method:'PATCH',body:{revision:data.revision,status:user.status==='active'?'suspended':'active'}});refresh();});
        add('Disconnect',()=>execute('disconnect',{revision:data.revision}));
        const fee=data.controls?.daily_reset_charge;
        const allowed=actor.role==='admin'||actor.navigation_permissions?.includes('resetfup_users');
        add(fee?'Reset FUP · '+money(fee.amount_cents,fee.currency):'Reset FUP',
          ()=>resetFupPanel(user,base,data.controls),{
            disabled:!allowed||!!fee&&!fee.can_reset,
            reason:!allowed?'Requires quota reset permission.':fee?.unavailable_reason
          });
        add('Reset Monthly Quota',()=>grant('reset-monthly-quota','Reset monthly FUP'),{disabled:actor.role!=='admin'&&!actor.navigation_permissions?.includes('reset_monthly_quota_users'),reason:'Requires quota reset permission.'});
        add('Change Service',()=>changeService(user));
        add('Refill',async()=>{const extra=await api('/plans/'+encodeURIComponent(user.plan_id)+'/extras'),packages=extra.settings.refills.filter(r=>r.enabled);if(!packages.length)throw Error('This service has no enabled refill packages');modalEditor('Refill',[select('refill_id','Refill package',packages.map(p=>option(p.id,`${p.name} · ${p.quota_mb} MB · ${money(p.price_cents,p.currency)}`)),{required:true})],{save:values=>request(base+'/refills',{method:'POST',body:{...values,request_id:crypto.randomUUID()}}),afterSave:invoice=>navigate('/billing?id='+encodeURIComponent(invoice.id))});});
        add('Add Days',()=>grant('add-days','Complimentary days',true),{disabled:actor.role!=='admin'&&!actor.navigation_permissions?.includes('add_days_users')});
        if((actor.role==='admin'||actor.navigation_permissions?.includes('edit_invoice_due_days')))add('Add Overdue Days',()=>modalEditor('Add Overdue Days',[number('days','Additional days',{required:true,min:1,max:365}),text('current_deadline','Current invoice due after (days)',{readOnly:true,value:String(user.invoice_due_days),help:'Extends the payment deadline. Paid expiry and subscriber access remain unchanged.'})],{save:values=>{const due=Number(user.invoice_due_days||0)+values.days;if(due>365)throw Error('The total invoice due period cannot exceed365 days');return request(base,{method:'PATCH',body:{revision:data.revision,invoice_due_days:due}});}}));
        add('Rename',()=>modalEditor('Rename user',[text('username','Username',{required:true,value:user.username,help:'Wait until the user is offline. The router must use the new username at the next login.'})],{save:values=>request(base+'/actions/rename',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})}),{disabled:actor.role!=='admin'&&!actor.navigation_permissions?.includes('rename_users')});
        add('Add On',()=>navigate('/addons/users?subscriber_id='+encodeURIComponent(user.id)));add('Rent Static',()=>navigate('/services/static-ip'));
        add('Stop Connection',async()=>{await request(base,{method:'PATCH',body:{revision:data.revision,status:'suspended'}});refresh();});
        add(user.archived_at?'Restore':'Delete',()=>user.archived_at?request(base+'/restore',{method:'POST',body:{revision:data.revision}}).then(refresh):modalEditor('Archive user',[text('reason','Reason',{required:true,help:'Billing history is kept. Restore the user from Archived Users.'})],{save:values=>request(base+'/archive',{method:'POST',body:{...values,revision:data.revision}}),afterSave:()=>navigate('/users/archived')}));
        if(!diagnosticsFirst&&canRunUserDiagnostics(actor))addDiagnostics();
        add('Punish',async()=>{const plans=await api('/plans');modalEditor('Restrict user speed',[select('profile_plan_id','Rate template',plans.map(p=>option(p.id,p.name)),{required:true,help:'Uses the selected service’s compatible rate profile. Billing, address assignment and measured usage are preserved.'}),text('reason','Reason',{required:true,type:'textarea',props:{minlength:3}})],{key:base+'/punish',save:values=>request(base+'/actions/punish',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})});},{disabled:actor.role!=='admin'&&!actor.navigation_permissions?.includes('punish_users'),reason:'Select a compatible rate template.'});
        add('Unpunish',()=>modalEditor('Restore normal speed',[text('reason','Reason',{required:true,type:'textarea',props:{minlength:3}})],{key:base+'/unpunish',save:values=>request(base+'/actions/unpunish',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})}),{disabled:actor.role!=='admin'&&!actor.navigation_permissions?.includes('punish_users')||!data.punishment?.active,reason:data.punishment?.active?'Requires Punish Users permission.':'This user has no active speed restriction.'});
        if(actor.role==='admin'||actor.navigation_permissions?.includes('allow_refund'))add('Refund',()=>refundPanel(user,data));
        add('Cancel Refill',()=>{const pending=items(data.tabs.refills).filter(i=>i.status==='pending');modalEditor('Cancel pending refill',[select('invoice_id','Pending refill',pending.map(i=>option(i.id,`${i.number} · ${money(i.amount_cents,i.currency)}`)),{required:true,help:'Cancels an unpaid refill invoice. Paid refills and granted quota cannot be cancelled here.'})],{key:base+'/cancel-refill',submitLabel:'Cancel refill',save:values=>request(base+'/actions/cancel-refill',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})});},{disabled:!items(data.tabs.refills).some(i=>i.status==='pending'),reason:'There is no pending refill invoice.'});
      }
      d=dialog(user.username,el('div',{class:'rf-action-grid'},entries),{onClose:()=>d.remove()});document.body.append(d);d.showModal();
    }catch(error){toast(error.message,true);}
  }
  function confirmPurchase(quote,submit,action='add user') {
    return new Promise((resolve,reject)=>{
      let settled=false,inFlight=false,d;const paid=quote.payment_mode==='reseller_wallet',error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
      const terms=quote.billing_terms||{}, customer=quote.customer_invoice;
      const review=el('div',{},details({
        ...(paid?{reseller:quote.reseller_name||quote.reseller_id,reseller_cost:money(quote.amount_cents,quote.currency),
          wallet_before:money(quote.wallet_before_cents,quote.currency),wallet_after:money(quote.wallet_after_cents,quote.currency),credit_limit:money(quote.credit_limit_cents||0,quote.currency),...(quote.credit_draw_cents?{new_credit_used:money(quote.credit_draw_cents,quote.currency),debt_after:money(quote.credit_after_cents,quote.currency)}:{})}:{invoice:money(quote.amount_cents,quote.currency)}),
        ...(terms.period_end?{paid_through:date(terms.period_end),billing_days:terms.period_days+' / '+terms.cycle_days,renews:'Day '+terms.anchor_day+' · '+terms.expiry_time+' '+terms.timezone}:{term:(terms.count||1)+' '+(terms.unit||'period')}),
        ...(customer?{customer_price:money(customer.base_cents,customer.currency),discount:money(customer.discount_cents,customer.currency),
          customer_invoice:money(customer.total_cents,customer.currency),due_in_days:customer.due_days}:{})}),
        message(paid?'Confirm the debit to the assigned reseller wallet.':'Record payment on the service invoice to activate this direct account.'),
        quote.can_purchase===false?message('The cost exceeds the reseller’s balance and available credit.','error'):null,error);
      const apply=button(paid?'Debit wallet & '+action:action==='renew'?'Create renewal invoice':'Add user',async()=>{
        inFlight=true;for(const control of d.querySelectorAll('button'))control.disabled=true;apply.setAttribute('aria-busy','true');error.hidden=true;
        try{const result=await submit();settled=true;d.close();resolve(result);}catch(e){error.textContent=e.message;if(e.pendingIntent&&intents.pending().some(p=>p.key===e.pendingIntent.key))error.append(button('Review recorded outcome',()=>reviewPending(e.pendingIntent),{variant:'quiet'}));error.hidden=false;}finally{inFlight=false;if(apply.isConnected){for(const control of d.querySelectorAll('button'))control.disabled=false;apply.disabled=quote.can_purchase===false;apply.removeAttribute('aria-busy');}}
      },{variant:'primary',disabled:quote.can_purchase===false});
      d=dialog('Confirm '+action,review,{actions:[button('Cancel',()=>d.close()),apply],onClose:()=>{d.remove();if(!settled)reject(Error('Purchase cancelled.'));}});d.addEventListener('cancel',event=>{if(inFlight)event.preventDefault();});document.body.append(d);d.showModal();
    });
  }
  function pingPanel(user) { openPingPanel({actor,user,request}); }
  function torchPanel(user) { openTorchPanel({actor,user,request}); }
  function resetFupPanel(user,base,controls){
    const fee=controls.daily_reset_charge;
    const zone=controls.daily_timezone;
    const clock={format:beirutStamp};
    const when=value=>value?clock.format(new Date(value)):'No expiry set';
    const currency=fee?.currency||settings.billing_currency||'USD';
    const price=value=>money(value,currency);
    const amount=fee?.amount_cents??0;
    const rows=[
      ['Reset day · '+zone,beirutStamp(controls.day)+' · on confirmation'],
      ['Next daily reset',when(controls.next_daily_reset)],
      ['Daily FUP usage',bytes(controls.daily.effective_bytes)+' → 0 GB'],
      ['Expiry unchanged',when(user.valid_until)],
      ['Reset fee',price(amount)+' · one reset']
    ];
    if(fee){
      rows.push(['Reseller wallet',fee.reseller_name],
        ['Balance − fee = new balance',price(fee.balance_cents)+' − '+price(amount)+' = '+price(fee.after_cents)]);
      if(fee.credit_limit_cents>0)rows.push(['Credit limit',price(fee.credit_limit_cents)],
        ['Available after reset',price(fee.after_cents)+' + '+price(fee.credit_limit_cents)+' = '+price(fee.after_cents+fee.credit_limit_cents)]);
    }
    const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
    const content=el('div',{},el('strong',{},user.username+' · '+(user.plan_name||'Daily FUP')),
      el('dl',{class:'rf-detail-grid'},...rows.map(([label,value])=>el('div',{},el('dt',{},label),el('dd',{},value)))),
      message('Monthly quota and measured traffic history stay unchanged.'),error);
    const body={request_id:crypto.randomUUID(),reason:'Daily FUP reset confirmed from subscriber actions',
      ...(fee?{confirm_charge:true,confirm_amount_cents:amount,reseller_id:fee.reseller_id,plan_id:fee.plan_id,
        day:fee.day,currency:fee.currency,quote_token:fee.quote_token}:{confirm_complimentary:true})};
    let popup;
    const confirm=button('Confirm reset FUP'+(fee?' · '+price(amount):''),async()=>{
      if(confirm.disabled)return;
      confirm.disabled=true;error.hidden=true;
      try{
        await request(base+'/actions/reset-fup',{method:'POST',body});
        popup.close();toast('Daily FUP reset · '+user.username+' · '+price(amount));refresh();
      }catch(e){error.hidden=false;error.textContent=e.message;confirm.disabled=false;}
    },{variant:'primary'});
    popup=dialog('Reset daily FUP',content,{actions:[button('Cancel',()=>popup.close()),confirm],onClose:()=>popup.remove()});
    document.body.append(popup);popup.showModal();
  }
  async function refundPanel(user) {
    const base='/users/'+encodeURIComponent(user.id);
    const q=await request(base+'/refund-options?automatic=1');
    if(!q.preview_token||!q.amount_cents)throw Error('Refund calculation unavailable. Refresh and try again.');
    const amount=money(q.amount_cents,q.currency),cash=q.method==='manual_cash';
    const dayRate=(q.paid_cents/100/q.billed_days).toFixed(5);
    const rows=[
      ['Original payment',money(q.paid_cents,q.currency)+' · '+q.number],
      ['Billed days',Number(q.billed_days.toFixed(5))],
      ['Cost per day',dayRate+' '+q.currency],
      ['Unused days',Number(q.days_removed.toFixed(5))],
      ['Current expiry',date(q.before_expiry)],
      ['New expiry',date(q.after_expiry)+' (now)'],
      ...(q.returned_cents?[['Previously refunded',money(q.returned_cents,q.currency)]]:[]),
      ['Refund to',cash?'Cash · recorded only':'Original '+q.destination+' wallet'],
      ['Refund amount',amount]
    ];
    const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
    const content=el('div',{},el('strong',{},user.username+' · '+amount),
      el('dl',{class:'rf-detail-grid'},...rows.flatMap(([label,value])=>[el('dt',{},label),el('dd',{},String(value))])),
      message('Service expires immediately.'+(q.cancels_auto_recharge?' The scheduled renewal will be cancelled.':'')+
        (cash?' Confirm only after returning '+amount+' in cash. Nexus records the return and sends no money.':'')),error);
    const body={automatic:true,request_id:crypto.randomUUID(),quoted_at:q.after_expiry,preview_token:q.preview_token};
    let popup;
    const confirm=button('Confirm refund '+amount,async()=>{
      if(confirm.disabled)return;
      confirm.disabled=true;error.hidden=true;
      try{
        const receipt=await request(base+'/actions/refund',{method:'POST',body});
        popup.close();toast('Refund recorded · '+amount+' · Expiry '+date(receipt.after_expiry));refresh();
      }catch(e){error.hidden=false;error.textContent=e.message;confirm.disabled=false;}
    },{variant:'primary'});
    popup=dialog('Refund',content,{actions:[button('Cancel',()=>popup.close()),confirm],onClose:()=>popup.remove()});
    document.body.append(popup);popup.showModal();
  }
  function walletPanel(user,value) {
    const adjust=()=>modalEditor('Adjust wallet',[select('direction','Direction',[option('add','Add money'),option('withdraw','Withdraw money')]),number('amount_cents','Amount (cents)',{required:true,min:1}),number('confirm_amount_cents','Confirm amount (cents)',{required:true,min:1}),text('note','Note',{type:'textarea'})],{save:values=>request(`/users/${user.id}/wallet`,{method:'POST',body:{...values,currency:settings.billing_currency,request_id:crypto.randomUUID()}})});
    return panel({title:'Wallet',actions:actor.read_only?[]:[button('Adjust wallet',adjust,{variant:'primary'})]},message('Local wallet credits are recorded separately from manual cash collections. Invoice payments debit the wallet exactly once.'),details(value));
  }
  async function documentPanel(user,value) {
    const host=el('div'),base=`/users/${user.id}/documents`;let archived=false;
    const download=async row=>{const data=await request(`${base}/${row.id}/content`),binary=atob(data.base64),content=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)content[i]=binary.charCodeAt(i);const url=URL.createObjectURL(new Blob([content],{type:data.media_type})),a=el('a',{href:url,download:data.filename});a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
    function upload(row) {
      let d;const fields=[...(!row?[select('kind','Document',['id_front','id_back','residence','connection'].map(v=>option(v,human(v))))]:[]),select('document_mode','Customer type',[option('individual','Individual'),option('company','Company')]),text('document_type','Document type'),text('note','Notes',{type:'textarea'})];
      const file=el('input',{type:'file',class:'rf-input',accept:'image/jpeg,image/png,application/pdf',required:true,id:'document-upload-file'}),error=el('p',{class:'rf-form-error',role:'alert',hidden:true}),submit=button(row?'Replace file':'Upload document',null,{type:'submit',variant:'primary'});
      const f=form(fields.map(field=>({...field,value:row?.[field.name]})),{actions:[submit],onSubmit:async values=>{
        submit.disabled=true;submit.setAttribute('aria-busy','true');error.hidden=true;
        try{const selected=file.files[0],base64=await readFileBase64(selected,value.limits.max_file_bytes),media_type=selected.type||(/\.pdf$/i.test(selected.name)?'application/pdf':/\.png$/i.test(selected.name)?'image/png':'image/jpeg');await request(row?`${base}/${row.id}/content`:`${base}/upload`,{method:row?'PATCH':'POST',body:{...values,filename:selected.name,media_type,base64,...(row?{revision:row.revision}:{})}});d.close();toast('Encrypted document saved');refresh();}
        catch(e){error.textContent=e.message;error.hidden=false;}finally{submit.disabled=false;submit.removeAttribute('aria-busy');}
      }});f.prepend(el('div',{class:'rf-field rf-field--wide'},el('label',{for:file.id},'JPEG, PNG or PDF · up to1 MiB'),file),error);d=dialog(row?'Replace document':'Upload document',f,{onClose:()=>d.remove()});document.body.append(d);d.showModal();
    }
    const renderRows=data=>replace(host,recordTable(items(data),['kind','filename','media_type','size_bytes','updated_at',{key:'actions',label:'Actions',filter:false,sortable:false,render:row=>el('div',{class:'rf-row-actions'},button('Download',e=>withBusy(e.currentTarget,()=>download(row)),{disabled:!row.has_content}),!actor.read_only&&!archived?button('Replace',()=>upload(row),{variant:'quiet'}):null,!actor.read_only?button(archived?'Restore':'Archive',e=>withBusy(e.currentTarget,async()=>{await request(`${base}/${row.id}`+(archived?'/restore':''),{method:archived?'POST':'DELETE',body:{revision:row.revision}});await show(archived?'archived':'active');}),{variant:'quiet'}):null)}]));
    const show=async tab=>{archived=tab==='archived';try{renderRows(archived?await request(base+'?archived=true'):await request(base));}catch(e){replace(host,message(e.message,'error'));}};
    const node=panel({title:'Documents',actions:actor.read_only?[]:[button('Upload document',()=>upload(),{variant:'primary'})]},message(value.notice),tabs([{label:'Active',value:'active'},{label:'Archived',value:'archived'}],show,{label:'Documents status'}),host);await show('active');return node;
  }
  async function bulkWorkspace(main,path,query,token){
    const combined=path==='/users/bulk';
    const canAdd=groupAllows(actor,'/users/add-bulk'),canEdit=groupAllows(actor,'/users/update-bulk');
    if(combined)path=canEdit?'/users/update-bulk':'/users/add-bulk';
    const adding=path==='/users/add-bulk',updating=path==='/users/update-bulk';
    const csv=adding||updating&&query.get('format')==='csv';
    const title=adding?'Add Bulk':updating?'Update Bulk':'Change Bulk';
    if(actor.read_only){replace(main,heading(title),panel('Read-only access','You need edit access to change subscriber information.'));return;}
    if(combined||updating&&query.get('format')==='listusers'&&actor.role==='admin'){
      const sheet=excelTab({actor,api,request,mode:adding?'create':'profile',inlinePasswords:canEdit,listImport:actor.role==='admin',reviewPending,active:()=>token===generation&&main.isConnected,
        dirty:()=>false,onSaved:()=>{},lock:()=>{}});
      stopView=sheet.clearPasswords;
      replace(main,heading('Add and edit bulk users',groupAllows(actor,'/users')?[button('Back to users',()=>navigate('/users'))]:[]),sheet,
        actor.role==='reseller'&&canEdit&&canAdd?button('Add new users',()=>navigate('/users/add-bulk')):null);
      return;
    }
    const selectedRows=updating?drafts.get('bulkSelection')??[]:[];
    const ids=selectedRows.map(row=>row.id);
    drafts.delete('bulkSelection');
    const editorHost=el('div',{role:'tabpanel'}),sheetHost=el('div',{role:'tabpanel',hidden:true});
    const active=()=>token===generation&&main.isConnected;
    let dirty=false,changed=false,locked=false;
    const unsaved=()=>dirty||Boolean(editorHost.querySelector('textarea[name="csv"]')?.value.trim());
    const bar=tabs([{label:csv?'CSV editor':'Table editor',value:'editor'},{label:'Excel',value:'excel',icon:'grid'}],section=>{
      if(locked){bar.select(!editorHost.hidden?'editor':'excel',false);return;}
      if(section!=='excel')sheet?.clearPasswords();
      if(section==='editor'&&changed){refresh();return;}
      editorHost.hidden=section!=='editor';sheetHost.hidden=section!=='excel';
    },{label:title+' format',className:'ex-tabs'});
    const sheet=excelTab({actor,api,request,selectedRows,inlinePasswords:updating,mode:adding?'create':'profile',reviewPending,active:()=>active()&&!sheetHost.hidden,
      dirty:unsaved,
      onSaved:()=>{changed=true;},lock:value=>{locked=value;bar.inert=value;}});
    stopView=sheet.clearPasswords;
    sheetHost.append(heading(title),sheet);
    const other=actor.role==='reseller'&&canAdd&&canEdit?
      button(adding?'Edit existing users':'Add new users',()=>navigate(adding?'/users/update-bulk':'/users/add-bulk')):null;
    replace(main,...(other?[other]:[]),bar,editorHost,sheetHost);
    if(csv)await bulkUsers(editorHost,updating);
    else await showBulkProfiles(editorHost,{request,actor,navigate,toast,title,selectedIds:ids,selectedRows,reviewPending,active,
      onBusy:value=>{locked=value;bar.inert=value;},onDraft:value=>{dirty=value;}});
  }
  async function bulkUsers(main,update=false) {
    let preview=null;const previewHost=el('div');
    const fields=[text('csv','CSV rows',{type:'textarea',rows:12,wide:true,required:true,help:update?'Header: id,revision,name,mobile,status. Only supplied supported fields change.':'Header: username,password,name,plan_id,reseller_id,mobile. Maximum100 rows.'})];
    replace(main,heading(update?'Update Bulk · CSV':'Add Bulk',update?[button('Table editor',()=>navigate('/users/update-bulk'))]:[]),editor('Choose users',fields,{submitLabel:'Preview',save:async values=>{
      const rows=parseSubscriberCsv(values.csv);
      if(update&&rows.some(r=>Object.keys(r).some(k=>/password|secret/i.test(k))))throw Error('The CSV editor does not accept credentials. Use Excel for password import.');
      preview={mode:update?'update':'create',dry_run:true,rows};return request('/users/bulk',{method:'POST',body:preview});
    },afterSave:result=>{if(result.batch_quote_token)preview.batch_quote_token=result.batch_quote_token;replace(previewHost,panel('Preview',!update?message('Review every wallet charge below. Apply debits the assigned resellers’ wallets and creates the entire batch in one transaction.'):null,details(result),button(update?'Apply changes':'Confirm charges & add users',async e=>{await withBusy(e.currentTarget,async()=>{const result=await request('/users/bulk',{method:'POST',body:{...preview,dry_run:false,request_id:crypto.randomUUID()}});toast('Batch applied');replace(previewHost,panel('Result',details(result)));});},{variant:'primary'})));}}),previewHost);
  }
  async function report(main,path,title,query) {
    const counterReport=path==='/users/counter-statistics';
    const [plans,resellers,counters]=await Promise.all([api('/plans').catch(()=>[]),actor.role==='admin'?api('/resellers'):[],counterReport?api('/counters').catch(()=>[]):[]]);
    const fields=[text('from','Start date',{type:'date'}),text('to','End date',{type:'date'}),select('reseller_id','Reseller',[emptyOption('All resellers'),...resellers.map(r=>option(r.id,r.name))]),select('service_id','Service',[emptyOption('All services'),...plans.map(p=>option(p.id,p.name))]),...(path==='/reports/ip-audit'?[text('ip','IP address')]:[]),...(path==='/reports/heavy-users'?[number('above_percent','Above %')]:[])];
    if(counterReport){
      fields.push(select('period','Period',[option('daily','Daily'),option('monthly','Monthly')]));
      if(Array.isArray(counters)&&counters.length)fields.push(select('counter_id','Counter',[emptyOption('All counters'),...counters.map(c=>option(c.id,c.name))]));
    }
    const owners=new Map(resellers.map(r=>[r.id,r]));
    const reportRow=row=>{
      if(!row.reseller_id&&!row.reseller_username&&!row.reseller_name)return row;
      const owner=owners.get(row.reseller_id);
      const own=actor.role==='reseller'&&actor.reseller_id===row.reseller_id;
      const login=row.reseller_username||owner?.login||owner?.username||owner?.email||(own?actor.reseller_username:null);
      const name=row.reseller_name||owner?.name||(own?actor.reseller_name:null)||row.reseller;
      if(!login&&!name)return row;
      const copy={...row};
      delete copy.reseller_username;
      delete copy.reseller_name;
      return {reseller:resellerCaption(login,name),...Object.fromEntries(Object.entries(copy).filter(([key])=>key!=='reseller'))};
    };
    const output=el('div');let lastRows=[],reportTurn=0;
    const download=button('Download',()=>{if(!download.disabled)exportCsv(lastRows,title.toLowerCase().replace(/\W+/g,'-'));});
    const showHistory=path==='/transactions'&&canReadHistory(actor);
    function transactionFields(category,f) {
      const history=Boolean(historyKind(category));
      f.controls.get('service_id').disabled=category==='transfers';
      for(const {name} of historySearchFields){
        const input=f.controls.get(name);
        if(!input)continue;
        input.disabled=!history;
        const field=input.closest?.('.rf-field');
        if(field)field.hidden=!history;
      }
      if(history)download.hidden=download.disabled=true;
    }
    if(path==='/transactions'){
      fields.find(f=>f.name==='service_id').disabled=query.get('category')==='transfers';
      fields.push(select('category','Transaction type',[option('invoices','Invoices'),option('commissions','Commissions'),option('transfers','Transfers'),...(showHistory?historyOptions:[])],
        {onChange:(value,input)=>{transactionFields(value,input.form);input.form.requestSubmit?.();}}));
      if(showHistory)fields.push(...historySearchFields);
    }
    const load=async values=>{
      const turn=++reportTurn;
      const params=new URLSearchParams(Object.entries(values).filter(([,v])=>v!==''&&v!=null));
      if(path==='/transactions'){
        const kind=historyKind(params.get('category'));
        lastRows=[];
        download.hidden=download.disabled=Boolean(kind)||params.has('history');
        if(params.has('history'))throw Error('Select an imported transaction type to view history.');
        if(kind){
          if(!showHistory)throw Error('You do not have access to imported billing history.');
          const report=billingHistory({actor,request,kind,filters:values});
          replace(output,report.node);
          return report.ready;
        }
        params.delete('search');
        if(!query.has('status')||historyKind(query.get('category')))params.delete('status');
      }
      if(path==='/transactions'&&params.get('category')==='transfers'){
        const transferHost=el('div');lastRows=[];replace(output,transferHost);
        return transferPage(transferHost,false,params,rows=>{if(turn===reportTurn&&transferHost.isConnected)lastRows=rows;});
      }
      const commissions=path==='/transactions'&&params.get('category')==='commissions';if(path==='/transactions')params.delete('category');if(commissions)params.set('type','comisson');const value=await collection((commissions?'/report':path)+(params.size?'?'+params:''));
      if(turn!==reportTurn)return;
      lastRows=commissions?items(value):items(value).map(reportRow);const cols=commissions?value.columns:counterReport?['day','username','reseller','counter_name','plan_name',...[['quota_bytes','Quota'],['free_quota_bytes','Free quota'],['peak_quota_bytes','Peak quota'],['download_bytes','Download'],['upload_bytes','Upload']].map(([key,label])=>({key,label,filter:true,render:(_row,v)=>formatUsage(v)}))]:lastRows.length?visibleKeys(lastRows[0]).filter(k=>!['secret','resource_snapshot','billing_terms','password_hash'].includes(k)).slice(0,16):['date','user','amount'];replace(output,value?.basis?message(value.basis):null,value?.total>lastRows.length?message('Showing '+lastRows.length+' of '+value.total+' results. Narrow the filters to see a smaller range.'):null,panel('',recordTable(lastRows,cols)));};
    const filter=editor('Filters',fields,{values:Object.fromEntries(query),submitLabel:'Search',cancel:false,success:null,safeRead:true,save:load,afterSave:()=>{}});
    if(path==='/transactions')transactionFields(query.get('category'),filter.querySelector('form'));
    replace(main,heading(title,[download]),filter,output);await load(Object.fromEntries(query));
  }
  async function generatedReports(main,query) {
    const [initial,plans,resellers,counters]=await Promise.all([request('/report'),api('/plans').catch(()=>[]),actor.role==='admin'?request('/resellers?page_size=500').then(items):[],api('/counters').catch(()=>[])]);
    const output=el('div');let lastRows=[],filterForm;
    const fields=[select('type','Type',initial.types.map(t=>({value:t.value,label:t.label,disabled:!t.available}))),text('from','Start date (UTC)',{type:'date'}),text('to','End date (UTC)',{type:'date'}),select('reseller_id','Reseller',[emptyOption('All resellers'),...resellers.map(r=>option(r.id,r.name))]),select('service_id','Service',[emptyOption('All services'),...plans.map(p=>option(p.id,p.name))]),select('counter_id','Counter',[emptyOption('All counters'),...counters.map(c=>option(c.id,c.name))]),number('min_gb','Minimum consumption (GB)',{step:'any'}),number('max_gb','Maximum consumption (GB)',{step:'any'})];
    const descriptor=value=>initial.types.find(t=>t.value===value)||initial.types.find(t=>t.value==='account-summary');
    const applicable=()=>{const selected=descriptor(filterForm.controls.get('type').value);for(const [name,control]of filterForm.controls){if(name==='type')continue;const enabled=['from','to'].includes(name)?selected.time_basis!=='current_snapshot':selected.filters.includes(name);control.disabled=!enabled;control.closest('.rf-field').hidden=!enabled;}};
    fields[0].onChange=()=>applicable();
    const load=async values=>{
      const selected=descriptor(values.type||'account-summary'),allowed=new Set(['type',...selected.filters,...(selected.time_basis==='current_snapshot'?[]:['from','to'])]);
      const params=new URLSearchParams(Object.entries({...values,type:selected.value}).filter(([k,v])=>allowed.has(k)&&v!==''&&v!=null));
      const result=await request('/report?'+params);lastRows=result.items;
      replace(output,message(result.available?result.basis:result.reason,result.available?'':'error'),result.range_applied?message(`UTC interval: ${result.range.from} to ${result.range.to} (end excluded)`):null,result.available?panel('',recordTable(lastRows,result.columns)):null);
    };
    const filters=editor('Report filters',fields,{values:{type:query.get('type')||'account-summary',...Object.fromEntries(query)},safeRead:true,submitLabel:'Generate report',cancel:false,success:null,save:load,afterSave:()=>{}});filterForm=filters.querySelector('form');applicable();
    const unavailable=initial.types.filter(t=>!t.available);
    replace(main,heading('Generate Reports',[button('Download',()=>exportCsv(lastRows,'report'))]),filters,unavailable.length?el('details',{class:'rf-report-availability'},el('summary',{},'Unavailable report types'),el('ul',{},...unavailable.map(t=>el('li',{},`${t.label}: ${t.reason}`)))):null,output);await load(Object.fromEntries(query));
  }
  async function render(route,main) {
    stopView?.();stopView=null;const token=++generation;currentRoute=route;
    const url=new URL(route,'http://nexus.local'),path=url.pathname,query=url.searchParams;
    replace(main,message('Loading…'));main.setAttribute('aria-busy','true');
    try {
      if(!groupAllows(actor,route)){replace(main,message('This page is unavailable for your permission group.'));return;}
      if(path==='/'||path==='/overview'){
        const [data,{renderPulseDashboard}]=await Promise.all([request('/overview'),import('./pulse-dashboard.js')]);
        if(token===generation){
          renderPulseDashboard(main,data,{actor,navigate,refresh});
          const uptime=main.querySelector('.pl-uptime .server-clock');
          const initial=data.server?.uptime_seconds,start=performance.now();
          if(uptime&&Number.isFinite(initial)&&initial>=0)
            stopView=everySecond(()=>{uptime.textContent=formatUptime(initial+(performance.now()-start)/1000);},
              ()=>token===generation&&uptime.isConnected);
        }
      }
      else if(path==='/resellers/subservices')await subservices(main,path,query);
      else if(serviceRoutes[path]||/^\/services\/edit\//.test(path))await legacy(serviceRoutes[path]||'service-edit',main,/^\/services\/edit\//.test(path)?new URLSearchParams({id:decodeURIComponent(path.split('/').at(-1))}):query);
      else if(path==='/nases'){stopView=()=>nases.destroy();await nases.render(main,query);}
      else if(path==='/radius-logs'){stopView=()=>radiusLogs.destroy();await radiusLogs.render(main,query);}
      else if(path==='/graph')stopView=graphDirectory(main);
      else if(path==='/pppoe-clients')stopView=showPppoeClients(main,{actor,request,isActive:()=>token===generation&&main.isConnected,back:ctx.onlineBack?.()??'#ref/users?status=online'});
      else if(path==='/updates')await legacy('updates',main,query);
      else if(path==='/retail-invoices')await customerInvoicesPage(main,query);
      else if(path==='/billing')await legacy('invoices',main,query);
      else if(['/users','/users/archived'].includes(path))await userList(main,path,query);
      else if(path==='/users/add')replace(main,heading('Add User'),editor('New user',await userFields(),{individualSubscriber:true,values:{line_type:'none'},submitLabel:'Review & add user',save:async values=>{const body={...values,reseller_id:actor.role==='admin'?values.reseller_id||null:actor.reseller_id};if(!body.password)delete body.password;for(const k of ['framed_ip','framed_pool','latitude','longitude'])if(body[k]===''||body[k]==null)delete body[k];if(!body.own_price)delete body.own_price_cents;const quote=await request('/user-purchase-quote',{method:'POST',body:{plan_id:body.plan_id,reseller_id:body.reseller_id,discount_percent:body.discount_percent??0,invoice_due_days:body.invoice_due_days??1,...(body.own_price?{own_price:true,own_price_cents:body.own_price_cents}:{})}});return confirmPurchase(quote,()=>request('/users',{method:'POST',body:{...body,quote_token:quote.quote_token,request_id:crypto.randomUUID()}}));},afterSave:value=>navigate('/users/edit/'+encodeURIComponent(value.user?.id||value.id))}));
      else if(/^\/users\/edit\//.test(path))await userDetail(main,decodeURIComponent(path.split('/').at(-1)),query.get('tab'));
      else if(['/settings/change-bulk','/users/bulk','/users/add-bulk','/users/update-bulk'].includes(path))await bulkWorkspace(main,path,query,token);
      else if(path==='/users/subresellers'){
        const users=items(await request(path));
        replace(main,heading('Subreseller Users'),panel('Direct subresellers · '+users.length+' users',
          recordTable(users,['username','customer','reseller','service','status',{key:'valid_until',label:'Expiry date',filter:true,render:r=>date(r.valid_until)}],
            {caption:'Subreseller users',search:'Search username, customer, reseller or service'})));
      }
      else if(path==='/users/locations'){const data=await request('/users/export');replace(main,heading('Users Locations'),panel('',recordTable(items(data).filter(u=>u.latitude!=null&&u.longitude!=null),['username','name','latitude','longitude','address','region','building'])));}
      else if(path==='/report')await generatedReports(main,query);
      else if(path==='/transactions/admin-transfers')await transferPage(main,false,query);
      else if(path.startsWith('/reports/')||path.startsWith('/transactions/')||path==='/audit/list'||/^\/users\/(fup-log|counter-fup-log|counter-statistics)$/.test(path)){
        const apiPath=path==='/audit/list'?'/audit':path==='/transactions/list'?'/transactions':path==='/reports/wallet-transactions'?'/reports/wallet':path;
        await report(main,apiPath,({'/audit/list':'Audit Log','/transactions/list':'Transactions'})[path]||human(path.split('/').at(-1).replace(/-/g,'_')),query);
      }
      else await renderModule(main,path,query);
    }catch(e){if(token===generation&&main.isConnected)replace(main,heading('This view could not be loaded'),message(e.message,'error'),button('Try again',refresh,{variant:'primary'}));}
    finally{if(token===generation)main.removeAttribute('aria-busy');}
  }

  async function renderModule(main,path,query) {
    const resources={
      '/iptv/durations':{title:'Durations',columns:['name','mode','period_days','end_date','provider_duration_id']},
      '/iptv/packages':{title:'Packages',columns:['name','provider_package_id','description','is_addon','special','one_time','disabled'],actions:row=>button('Prices',()=>navigate('/iptv/prices?package_id='+encodeURIComponent(row.id)),{variant:'quiet'})},
      '/iptv/prices':{title:'Duration prices',columns:['package_id','duration_id','price_cents','currency']},
      '/iptv/users':{title:'ITV Users',columns:['subscriber_id','package_id','duration_id','expires_at','status'],description:'Local entitlement records. External IPTV activation requires a connected provider.'},
      '/addons':{title:'Addons',columns:['name','period_days','price_cents','currency','pool_name','address_list']},
      '/addons/users':{title:'Addon Users',columns:['subscriber_id','addon_id','expires_at','status'],description:'Local assignments. The NAS policy integration must be configured before these records change subscriber access.'},
      '/cpe/firmware':{title:'Firmware',columns:['manufacturer','model','version','url','created_at'],description:'Firmware URL catalogue. Files are not downloaded or pushed to devices automatically.'},
      '/cpe/list':{title:'CPE Devices',columns:['name','serial_number','manufacturer','model','software_version','subscriber_id','observed_at'],description:'Recorded device observations. Remote device commands require an authenticated ACS connection.'},
      '/permissions/groups':{title:'Permission Groups',columns:['name','created_at'],description:'Administrator is locked with full access. Admin Reseller starts empty. Choose permissions, then assign it under Edit Reseller → Permission group. Global permissions apply across the server.'},
      '/readonly-users/list':{title:'Readonly Users',columns:['name','username','phone','disabled','login_enabled'],description:'Activate each restricted account with a password and exactly one reseller scope. Account and permission changes are checked on every request.',actions:r=>button('Activate login',()=>modalEditor('Activate restricted login',[text('password','Password',{type:'password',required:true,autocomplete:'new-password',props:{minlength:12}}),select('reseller_id','Reseller scope',(r.reseller_ids||[]).map(id=>option(id,id)),{required:true})],{save:values=>request(`/readonly-users/${r.id}/activate`,{method:'POST',body:{...values,revision:r.revision}})}),{variant:'quiet'})},
      '/settings/domains':{title:'Domains',columns:['domain','reseller_id','logo_url'],description:'Domain and reseller branding records. DNS, TLS and virtual-host routing require server configuration.'}
    };
    if(resources[path])return resource(main,{path,fields:'schema',canDelete:true,...resources[path]});
    if(path==='/readonly-users/add'){const data=await request('/readonly-users/add');replace(main,heading('Add Readonly User'),message(data.reason),editor('Account definition',await schemaFields(data.schema),{save:values=>request('/readonly-users',{method:'POST',body:normalizeSchemaValues(values,data.schema)}),afterSave:()=>navigate('/readonly-users/list')}));return;}
    if(path==='/customers'){
      const owners=actor.role==='admin'&&!actor.read_only?items(await collection('/resellers')):null;
      return resource(main,{title:'Customers',path:'/customers',columns:['name','portal_login','mobile','landline','users','status','created_at'],fields:[text('name','Customer name',{required:true}),text('portal_login','Portal login'),...(owners?[select('reseller_id','Reseller',[emptyOption('Direct'),...owners.map(r=>option(r.id,resellerLabel(r)))])]:[]),text('password','Portal password',{type:'password',revealPassword:true,autocomplete:'new-password',help:'Portal login becomes available when customer authentication is configured.'}),text('mobile'),text('landline'),select('status','Status',['active','disabled']),text('note','Note',{type:'textarea'})],canDelete:true,extraFields:v=>owners&&Object.hasOwn(v,'reseller_id')?{reseller_id:v.reseller_id||null}:{}});
    }
    if(path.startsWith('/resellers/'))return resellerPage(main,path);
    if(path.startsWith('/money/'))return moneyPage(main,path);
    if(path==='/users/cancel-line')return cancellationPage(main);
    if(path.startsWith('/tickets/')||path.startsWith('/helpdesk/'))return ticketPage(main,path);
    if(path==='/notifications')return notificationPage(main);
    if(path==='/settings/preferences')return preferencePage(main,query);
    if(actor.admin_view&&['/settings/two-factor-auth','/account','/account/password'].includes(path))
      return replace(main,heading('Account settings'),message('Return to admin to manage account security.'));
    if(path==='/settings/two-factor-auth')return securityPage(main);
    if(path==='/settings/backups')return backupsPage(main);
    if(path==='/settings/network'){
      const data=await request(path),rows=data.interfaces.flatMap(n=>n.addresses.map(a=>({interface:n.name,...a})));
      replace(main,heading('Network'),panel('Current interfaces',data.interfaces_available===false?message('Interface details are unavailable under the server’s security restrictions.'):recordTable(rows,['interface','family','address','netmask','cidr','internal'])),panel('DNS',data.dns_available===false?message('DNS server details are temporarily unavailable.'):details({servers:data.dns_servers.join(', ')||'No DNS servers reported',observed:date(data.observed_at)})),message('Network configuration is read-only. Live address changes require a privileged network worker with timed rollback.'));
      return;
    }

    if(path==='/settings/services') {stopView=renderReferenceSystemControls(main,{api,actor,toast,navigate});return;}
    if(path==='/account'||path==='/account/password')return accountPage(main,path.endsWith('/password'));
    if(path==='/company-expenses'&&actor.role==='admin'&&!actor.read_only&&!actor.admin_view)return (await import('./company-expenses.js')).showExpenses({main,request,toast});
    if(path==='/load-balance/list-reports')return showLbAbuse({main,actor,request,toast,onUser:row=>userProfileDialog({...row,infoOnly:true})});
    if(path.startsWith('/settings/'))return systemPage(main,path);
    replace(main,heading('Page not found'),message('Choose a page from the navigation.'),button('Open dashboard',()=>navigate('/'),{variant:'primary'}));
  }

  function normalizeSchemaValues(values,schema) {
    const out={...values};for(const [key,spec]of Object.entries(schema)){if(!Object.hasOwn(out,key))continue;
      if((out[key]===''||out[key]===null)&&spec.nullable)out[key]=null;
      else if((out[key]===''||out[key]===null)&&['datetime','integer','number','id'].includes(spec.type))delete out[key];
      else if(['secret','sha256'].includes(spec.type)&&out[key]==='')delete out[key];
      else if(spec.type==='datetime'&&out[key])out[key]=beirutInstant(out[key]);
      else if(spec.type==='ip_list'&&typeof out[key]==='string')out[key]=out[key].split(/[\s,]+/).filter(Boolean);
    }return out;
  }
  async function schemaFields(schema,metadata={}) {
    const lookups={subscriber_id:'/users/export',reseller_id:'/resellers',reseller_ids:'/resellers',package_id:'/iptv/packages',duration_id:'/iptv/durations',addon_id:'/addons',permission_group_ids:'/permissions/groups'};
    const caches=new Map();
    return Promise.all(Object.entries(schema).map(async([name,spec])=>{
      const label=human(name.replace(/_id$/,'')),common={help:spec.type==='secret'?'Leave blank to retain the saved secret.':undefined};
      if(spec.type==='boolean')return check(name,label);
      if(spec.type==='enum')return select(name,label,spec.values.map(v=>option(v,human(v))),common);
      if(['integer','number'].includes(spec.type))return number(name,label,{min:spec.min,max:spec.max,step:spec.type==='number'?'any':1});
      if(['id','id_list','permission_list'].includes(spec.type)){
        let choices=[];
        if(spec.type==='permission_list')return {name,label,type:'checklist',wide:true,options:(metadata.permission_keys||[]).map(v=>option(v,human(v)))};
        else if(name==='assignee_id')choices=[option(actor.id,actor.name||actor.email)];
        else if(lookups[name]){const endpoint=lookups[name];if(!caches.has(endpoint))caches.set(endpoint,collection(endpoint).then(items).catch(()=>[]));choices=(await caches.get(endpoint)).map(r=>option(r.id,r.username?`${r.username} · ${r.name||''}`:r.name||r.title||r.id));}
        return select(name,label,[...(spec.type==='id'?[emptyOption('Choose…')]:[]),...choices],{type:spec.type==='id'?'select':'multiselect',props:spec.type==='id'?{}:{size:Math.min(10,Math.max(3,choices.length))},wide:spec.type!=='id',...common});
      }
      return text(name,label,{type:spec.type==='text'||spec.type==='ip_list'?'textarea':spec.type==='secret'?'password':spec.type==='datetime'?'datetime-local':spec.type==='time'?'time':spec.type==='https_url'?'url':'text',wide:['text','ip_list'].includes(spec.type),props:spec.max?{maxlength:spec.max}:{},...common});
    }));
  }
  async function preferencePage(main,query=new URLSearchParams()) {
    const ticket=generation;let preferenceTurn=0,disposed=false,liveSettings=null;
    stopView=()=>{disposed=true;preferenceTurn++;liveSettings?.destroy();};
    const liveOnly=actor.role==='reseller'&&!actor.navigation_permissions?.includes('manage_preferences');
    const data=liveOnly?{sections:[]}:await request('/settings/preferences'),content=el('div');if(disposed||ticket!==generation)return;
    const canManageLive=(actor.role==='admin'||actor.navigation_permissions?.includes('manage_live_traffic'))&&!actor.read_only;
    const show=async slug=>{const turn=++preferenceTurn;liveSettings?.destroy();liveSettings=null;try{
      if(slug==='live-traffic'&&canManageLive){liveSettings=createLiveTrafficSettings({actorId:actor.id,request:api,element:el,button:(label,action)=>button(label,action,{variant:'quiet'}),panel,noteClass:'rf-chart-status',isActive:()=>!disposed&&turn===preferenceTurn&&ticket===generation&&main.isConnected});replace(content,liveSettings.element);await liveSettings.load();return;}
      const row=data.sections.find(s=>s.section===slug),schema=data.schema[slug],fields=await schemaFields(schema.fields);if(turn!==preferenceTurn)return;
      if(slug==='daily-quota-fup'||slug==='dashboard-name'){
        const isQuota=slug==='daily-quota-fup';
        let field;
        if(isQuota){
          const levels=row.available_levels??[],current=row.values.level;
          const choices=[option(0,'Base quota (default)'),...levels.map(n=>option(n,'FUP '+n))];
          if(current>0&&!levels.includes(current))choices.push({...option(current,'FUP '+current+' · unavailable'),disabled:true});
          field=select('level','Display level',choices,{required:true,help:'Users shows counted bytes as a percentage of this threshold. Services without this level use their base quota. Counting and speeds stay the same.'});
        }else{
          field=text('name','Display name',{required:true,props:{maxlength:64,autocomplete:'off'},help:'Shown to everyone in the sidebar, on the sign-in page and in the browser tab. Enter Nexus RADIUS to restore the original name.'});
        }
        const picker=isQuota?null:logoPicker(row.values.logo,actor.read_only);
        const send=values=>request('/settings/preferences/'+slug,{method:'PATCH',body:{revision:row.revision,values}});
        const view=editor(row.title,[field],{values:row.values,key:'preference/'+slug,cancel:false,submitLabel:'Save',success:isQuota?'Daily quota display saved':'Dashboard name and logo saved',
          save:values=>isQuota?send({level:Number(values.level)}):picker.save(values.name,send),
          afterSave:async saved=>{
            Object.assign(row,saved);
            if(!isQuota)applyDashboardName(saved.values.name,saved.values.logo??'');
            if(!disposed&&turn===preferenceTurn&&ticket===generation)await show(slug);
          }
        });
        if(picker){
          const form=view.querySelector('form');
          form.insertBefore(picker.element,form.querySelector('.rf-form-actions'));
        }
        replace(content,view);return;
      }
      if(slug==='billing-cycle'){
        const names={enabled:'Monthly cycle for imported plans',day:'Renewal day of month',expiry_time:'Local expiry time',prorate:'Prorate first period',separate_customer_price:'Separate customer price and discount',retail_invoices:'Issue customer invoices',allow_reseller_credit:'Allow configured reseller credit limits',charge_daily_reset:'Charge reseller for confirmed daily FUP resets'};
        for(const field of fields)if(names[field.name])field.label=names[field.name];
      }
      const activeCurrency=row.application==='billing_currency_only';
      if(slug==='user-policies'){
        const labels={audit_transfers:'Require a second approval step for administrator transfers',fund_transfers_on_approval:'Credit approved transfers before full collection',
          allow_downgrade:'Allow downgrades',allow_downgrade_no_refund:'Allow downgrades without refund',
          autorecharge_on_renew:'Offer auto-recharge when renewing before expiry',pay_parent_commissions:'Credit the parent reseller with the service price difference'};
        for(const field of fields)if(labels[field.name])field.label=labels[field.name];
      }
      const description=row.application==='local_user_policies'?'Transfer approval, funding, downgrade refunds, parent commissions and auto-recharge affect new transactions. Other fields are drafts.':row.application==='service_change_fees'?'Zero fees match the current plans. A nonzero upgrade or downgrade fee stops the change for manual review. Other fees are drafts.':row.application==='invoice_cycle'?'Changes apply to future invoices. Existing invoices keep their terms. A zero credit limit requires prepayment.':row.application==='local_peak_quota'?'Peak hours measure the charged traffic in each counter, in the daily reset timezone. The end minute is included. Leave both times empty to turn peak tracking off. Other fields here are saved as drafts.':activeCurrency?'System currency applies to future billing. Existing invoices and payments retain their recorded currency. Exchange-rate and portal fields are saved configuration drafts.':row.application==='local_daily_snapshots'?'Records one daily observation at the configured local time. Missing days are not reconstructed. Retention is capped at366 days, including when0 is selected.':row.application==='local_ticket_cap_only'?'The open-ticket limit is enforced for local helpdesk tickets.':'These reference preferences are configuration drafts. They take effect only when their corresponding integration is available.';
      replace(content,message(description),editor(row.title,fields,{values:row.values,key:'preference/'+slug,submitLabel:activeCurrency||['local_ticket_cap_only','local_daily_snapshots','local_peak_quota','invoice_cycle','local_user_policies','service_change_fees'].includes(row.application)?'Save all changes':'Save configuration draft',save:values=>request('/settings/preferences/'+slug,{method:'PATCH',body:{revision:row.revision,values:normalizeSchemaValues(values,schema.fields),...(activeCurrency?{billing_revision:row.billing_revision}:{})}})}));
      if(slug==='currency'||slug==='expiry'){
        const billing=await api('/billing-settings');if(turn!==preferenceTurn)return;
        const fields=slug==='currency'?[select('quota_bytes_per_mb','Quota unit',[option(1000000,'Decimal MB · 1,000,000 bytes'),option(1048576,'Binary MiB · 1,048,576 bytes')])]:[text('daily_reset_timezone','Daily reset timezone',{required:true,help:'Daily quotas reset at midnight in this IANA timezone.'})];
        content.append(editor(slug==='currency'?'Quota units':'Daily quota reset',fields,{values:billing,key:'global-billing/'+slug,save:values=>api('/billing-settings',{method:'PATCH',body:{revision:billing.revision,currency:billing.currency,quota_bytes_per_mb:values.quota_bytes_per_mb==null?billing.quota_bytes_per_mb:Number(values.quota_bytes_per_mb),daily_reset_timezone:values.daily_reset_timezone||billing.daily_reset_timezone}})}));
      }
    }catch(error){if(turn===preferenceTurn)replace(content,message(error.message,'error'));}};
    const initial=canManageLive&&(liveOnly||query.get('tab')==='live-traffic')?'live-traffic':data.sections.some(x=>x.section===query.get('tab'))?query.get('tab'):'expiry';
    replace(main,heading('Preferences'),tabs([...data.sections.map(s=>({label:s.title,value:s.section})),...(canManageLive?[{label:'Live Traffic',value:'live-traffic'}]:[])],show,{label:'Preference sections',value:initial}),content);await show(initial);
  }
  async function systemPage(main,path) {
    const data=await request(path),titles={'/settings/network':'Network','/settings/backups':'Database Backups','/settings/two-factor-auth':'Two Factor Authentication','/settings/license':'License','/settings/ssl':'SSL Certificates'};
    const content=el('div',{},message(data.reason||'This capability requires an installed system adapter.'));
    if(path==='/settings/license')replace(content,details({product:'Nexus RADIUS',version:settings.version,license:'See the licence included with this installation',reference_interface:'Optional interface; no PROradius licence is claimed.'}));
    if(path==='/settings/backups'){const host=el('div');const names=['Backups','Import','Google Drive','USB Device','FTP Server','Settings'];content.append(tabs(names,()=>replace(host,message(data.reason)),{label:'Backup destinations'}),host);}
    if(path==='/settings/ssl')content.append(form([text('domain','Domain',{disabled:true}),text('email','Email',{type:'email',disabled:true})]));
    if(path==='/settings/network')content.append(form([select('mode','Mode',['DHCP','Static IP'],{disabled:true}),text('ip_address','IP address',{disabled:true}),text('subnet','Subnet',{disabled:true}),text('gateway','Gateway',{disabled:true}),text('dns','DNS servers',{disabled:true})]));
    replace(main,heading(titles[path]||human(path.split('/').at(-1))),panel('',content));
  }
  async function accountPage(main,password=false) {
    const data=await request('/account');replace(main,heading(password?'Change password':'Edit profile'),editor(password?'Password':'Profile',password?[text('current_password','Current password',{type:'password',required:true,autocomplete:'current-password'}),text('new_password','New password',{type:'password',required:true,autocomplete:'new-password',props:actor.role==='reseller'&&!actor.read_only?{minlength:1,maxlength:1024}:{minlength:12}})]:[text('name','Name',{required:true}),text('email','Login',{required:true})],{values:password?{}:data,save:values=>request(password?'/account/password':'/account',{method:password?'POST':'PATCH',body:values}),afterSave:password?()=>location.reload():value=>{Object.assign(actor,value);refresh();}}));
  }
  async function securityPage(main) {
    const status=await request('/settings/two-factor-auth'),content=el('div');
    const recoveryResult=result=>{
      const codes=el('ul',{class:'rf-recovery-codes'},...(result.recovery_codes||[]).map(code=>el('li',{},el('code',{},code))));
      replace(main,heading('Two Factor Authentication'),panel('Recovery codes',message('Save these codes now. Each code works once. They will not be displayed again.'),codes),message('Your existing sessions have been signed out. After saving the codes, sign in with a fresh authenticator code or one recovery code.'),button('Sign in again',()=>location.reload(),{variant:'primary'}));
    };
    replace(main,heading('Two Factor Authentication'),panel('Account security',details({two_factor_enabled:status.enabled,recovery_codes_remaining:status.recovery_codes_remaining,pending_enrollment:status.pending_enrollment})),content);
    if(!status.enabled){
      content.append(editor('Set up authenticator',[text('current_password','Current password',{type:'password',required:true,autocomplete:'current-password'})],{key:'/settings/two-factor-auth/enroll',submitLabel:'Start setup',success:null,save:values=>request('/settings/two-factor-auth/enroll',{method:'POST',body:values}),afterSave:enrollment=>{
        replace(content,panel('Authenticator setup',message('Add this account in your authenticator app using the setup key. Then enter its six-digit code.'),details({setup_key:enrollment.secret,expires:date(enrollment.expires_at)})),editor('Confirm setup',[text('code','Authenticator code',{required:true,autocomplete:'one-time-code',props:{inputmode:'numeric',pattern:'[0-9]{6}',maxlength:6}})],{key:'/settings/two-factor-auth/confirm',submitLabel:'Enable two-factor login',success:null,save:values=>request('/settings/two-factor-auth/confirm',{method:'POST',body:values}),afterSave:recoveryResult}));
      }}));
    }else {
      const proof=[text('current_password','Current password',{type:'password',required:true,autocomplete:'current-password'}),text('factor','Authenticator or recovery code',{required:true,autocomplete:'one-time-code'})];
      const submit=(action,values)=>{const {factor,...rest}=values;return request('/settings/two-factor-auth/'+action,{method:'POST',body:{...rest,[/^\d{6}$/.test(factor)?'code':'recovery_code']:factor}});};
      content.append(editor('Replace recovery codes',proof,{key:'/settings/two-factor-auth/recovery-codes',submitLabel:'Generate new codes',success:null,save:values=>submit('recovery-codes',values),afterSave:recoveryResult}),editor('Disable two-factor login',proof,{key:'/settings/two-factor-auth/disable',submitLabel:'Disable two-factor login',save:values=>submit('disable',values),afterSave:()=>{replace(main,heading('Two Factor Authentication'),message('Two-factor login is disabled. Sign in again to continue.'),button('Sign in',()=>location.reload(),{variant:'primary'}));}}));
    }
  }
  function readFileBase64(file,maxBytes) {
    if(!file)throw Error('Choose a file');if(file.size>maxBytes)throw Error(`Use a file no larger than${Math.round(maxBytes/1048576)} MiB`);
    return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(Error('The file could not be read'));reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.readAsDataURL(file);});
  }
  async function backupsPage(main) {
    let disposeImport;
    stopView=()=>{disposeImport?.();disposeImport=null;};
    const deleteControl=row=>button('Delete',()=>confirmDelete(row,{request,refresh,toast}),{variant:'quiet',disabled:row.state!=='ready'||actor.read_only});
    function offerSql(row){
      const stop=new AbortController(),status=el('p',{role:'status',class:'rf-muted'});
      const content=el('div',{},
        message('This compact SQLite dump is compressed, not encrypted. It includes private customer, billing and configuration data. Save it in a protected location.'),
        message('Use it only to rebuild an empty Nexus SQLite database offline. Keep the original server encryption key separately. This export is different from a PROradius backup.'),
        status);
      const save=button('Download .sql.gz',event=>withBusy(event.currentTarget,async()=>{
        try{
          status.textContent='Preparing and verifying the SQL archive…';
          const response=await fetch('/api/reference/settings/backups/'+encodeURIComponent(row.id)+'/sql-export',{
            method:'POST',credentials:'same-origin',redirect:'error',signal:stop.signal,
            headers:{'Content-Type':'application/json','X-Requested-With':'accel-radius'},
            body:JSON.stringify({confirm:true})
          });
          if(!response.ok)throw Error((await response.json().catch(()=>null))?.error||'Export unavailable. Check the snapshot and try again.');
          const name=/^attachment; filename="([A-Za-z0-9_.-]+\.sql\.gz)"$/.exec(response.headers.get('Content-Disposition'))?.[1];
          if(!name||response.headers.get('Content-Type')!=='application/gzip')throw Error('The server did not return a SQL archive.');
          const bytes=await response.arrayBuffer();
          if(bytes.byteLength!==Number(response.headers.get('Content-Length'))||!crypto.subtle)throw Error('Download incomplete or no secure connection. Use HTTPS and retry.');
          const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
          if(digest!==response.headers.get('X-Content-SHA256'))throw Error('The archive checksum did not match. Please try again.');
          if(stop.signal.aborted||!d.open)return;
          const href=URL.createObjectURL(new Blob([bytes],{type:'application/gzip'}));
          try{el('a',{href,download:name}).click();}finally{setTimeout(()=>URL.revokeObjectURL(href),60000);}
          d.close();toast('SQL dump verified. Download started.');
        }catch(error){if(!stop.signal.aborted)status.textContent=error.message;}
      }),{variant:'primary'});
      const d=dialog('Download private SQLite dump',content,{actions:[button('Cancel',()=>d.close()),save],onClose:()=>{stop.abort();d.remove();}});
      document.body.append(d);d.showModal();
    }
    const [data,schedule]=await Promise.all([request('/settings/backups'),request('/settings/backups/schedule')]),content=el('div');
    const download=async row=>{const a=el('a',{href:`/api/reference/settings/backups/${row.id}/file`,download:row.filename});a.click();};
    const show=tab=>{
      disposeImport?.();disposeImport=null;
      if(tab==='Backups'){
        const encrypted=data.encrypted_items||[];
        replace(content,panel('Database snapshots',message(data.notice),recordTable(items(data),['created_at','application_version','state','size','schema_version','archived_at',{key:'actions',label:'Actions',render:r=>el('div',{class:'rf-row-actions'},button('SQLite',e=>withBusy(e.currentTarget,()=>download(r)),{disabled:!r.download_available}),button('SQL.gz',()=>offerSql(r),{disabled:!r.download_available}),r.state==='ready'?button(r.archived_at?'Restore to list':'Archive',e=>withBusy(e.currentTarget,async()=>{await request(`/settings/backups/${r.id}/${r.archived_at?'unarchive':'archive'}`,{method:'POST',body:{revision:r.revision}});refresh();}),{variant:'quiet'}):null,deleteControl(r))}])));
        if(encrypted.length)content.append(panel('Encrypted daily backups',recordTable(encrypted,['created_at','filename','size',{key:'actions',label:'Actions',sortable:false,filter:false,render:deleteControl}])));
      }
      else if(tab==='Settings')replace(content,panel('Backup runner',details({running:schedule.timer_installed,last_success:schedule.last_success_at?date(schedule.last_success_at):'No scheduled snapshot yet',last_error:schedule.last_error||'None'})),editor('Schedule',[check('enabled','Scheduled snapshots'),number('interval_hours','Interval (hours)',{min:1,max:24,required:true}),number('retention_days','Archive after (days)',{min:0,max:36500,help:'Zero keeps every snapshot in the active list. Archiving retains the physical backup file.'})],{values:schedule,save:values=>request('/settings/backups/schedule',{method:'PATCH',body:{...values,revision:schedule.revision}})}));
      else if(tab==='Import'){
        const output=el('div'),id='backup-upload-file',input=el('input',{id,type:'file',class:'rf-input',accept:'.sqlite,.sqlite3,.db',required:true});
        const submit=button('Validate upload',null,{variant:'primary',type:'submit',disabled:!data.capabilities.validate_upload});
        const f=el('form',{class:'rf-form'},el('div',{class:'rf-field rf-field--wide'},el('label',{for:id},'Database file'),input),el('div',{class:'rf-form-actions'},submit));
        f.addEventListener('submit',event=>{event.preventDefault();withBusy(submit,async()=>{const base64=await readFileBase64(input.files[0],data.capabilities.max_upload_bytes),result=await request('/settings/backups/validate-upload',{method:'POST',body:{base64}});replace(output,panel('Validation preview',details(result)));});});
        const importHost=el('div');
        replace(content,importHost,panel('Nexus SQLite validation',message('Validate a standalone SQLite snapshot before an offline restore. Validation does not replace the live database.'),f),output);
        if((actor.role==='admin'||actor.navigation_permissions?.includes('manage_backup_import'))&&!actor.read_only)disposeImport=mountProradiusImport(importHost,{actor,toast});
      }else replace(content,panel(tab,message('This external backup destination has no connected adapter. Use local snapshots and verified downloads above.')));
    };
    const create=button('Create backup',e=>withBusy(e.currentTarget,async()=>{const result=await request('/settings/backups/create',{method:'POST',body:{request_id:crypto.randomUUID()}});toast(result.state==='ready'?'Database snapshot created and checked':`Database snapshot state: ${result.state}`,result.state==='failed');refresh();}),{variant:'primary',disabled:!data.capabilities.create});
    replace(main,heading('Database Backups',[create]),tabs(data.tabs,show,{label:'Backup sections'}),content);show('Backups');
  }
  async function subservices(main,path,query){
    const id=query.get('reseller_id'),data=await request(path+(id?'?reseller_id='+encodeURIComponent(id):''));
    const {partners,services,currency,selected,unavailable=[]}=data;
    const alphabetical=new Intl.Collator('en',{numeric:true,sensitivity:'base'});
    partners.sort((a,b)=>alphabetical.compare(a.login||a.name,b.login||b.name));
    const title=heading('Subreseller Services');
    if(!partners.length)return replace(main,title,message('No direct subresellers.'));
    const option=(value,label,selected=false)=>el('option',{value,selected},label);
    const owner=el('select',{'aria-label':'Subreseller'},partners.map(p=>option(p.id,[p.login,p.name].filter(Boolean).join(' · '),p.id===selected)));
    const feedback=el('span',{role:'status'}),save=button('Save all changes',submit,'primary');
    const labels=['Service','Your cost','Custom profit (%)','Price ('+currency+')','Profit ('+currency+')','Active users','Monthly profit','Limit type','User limit','Sales & renewals'];
    const rows=services.map(p=>{
      const input=(label,attrs)=>el('input',{'aria-label':label+' · '+p.name,...attrs});
      const custom=input('Custom profit (%)',{type:'number',min:0,max:10000000,step:'0.01',inputmode:'decimal',
        placeholder:'Default',value:p.custom_bps==null?'':p.custom_bps/100,title:'Leave blank to use the default profit on cost. Enter 0 to sell at cost.'});
      const monthly=el('strong',{class:'ss-monthly'});
      const amount=el('span',{class:'ss-amount',title:'Selling price minus your cost per service'});
      const price=input('Reseller price',{type:'number',min:0,step:'0.01',required:true,value:(p.price_cents/100).toFixed(2)});
      const mode=el('select',{'aria-label':'Limit type · '+p.name},option('none','No limit'),option('fixed','Fixed count'),option('percentage','Percentage'));
      mode.value=p.limit_mode||'none';
      const limit=input('User limit',{type:'number',min:0,required:true,value:p.limit_value||0});
      const enabled=input('Allow sales and renewals',{type:'checkbox',checked:p.state!=='Blocked'});
      const state=el('small',{},p.state);
      const values=()=>({plan_id:p.id,custom_bps:custom.value===''?null:Math.round(custom.valueAsNumber*100),price_cents:Math.round(price.valueAsNumber*100),limit_mode:mode.value,
        limit_value:mode.value==='none'?0:limit.valueAsNumber,enabled:enabled.checked});
      const update=()=>{
        limit.disabled=mode.value==='none';
        limit.max=mode.value==='percentage'?100:10000000;
        limit.step=mode.value==='percentage'?'0.01':'1';
        price.min=enabled.checked?p.cost/100:0;
      };
      update();
      const tr=el('tr',{},[el('div',{},el('strong',{},p.name),state),money(p.cost,currency),custom,price,amount,p.active_users.toLocaleString(),monthly,mode,limit,enabled]
        .map((v,i)=>el('td',{'data-label':labels[i]},v)));
      const row={tr,values,initial:JSON.stringify(values()),price,limit,state,update,enabled,custom,amount,cost:p.cost,active:p.active_users,monthly};
      tr.oninput=tr.onchange=e=>{update();if(e.target===custom)preview();else sync()};
      return row;
    });
    const activeTotal=[...services,...unavailable].reduce((n,p)=>n+p.active_users,0);
    const total=el('strong',{class:'ss-total'});
    const summary=el('div',{class:'ss-summary'},
      el('span',{},'Active users ',el('strong',{},activeTotal.toLocaleString())),
      el('span',{},'Estimated monthly profit ',total));
    function showProfit(node,cents){
      node.textContent=Number.isSafeInteger(cents)?money(cents,currency):'—';
      node.dataset.sign=cents>0?'positive':cents<0?'negative':'neutral';
    }
    let fixed=0;
    const readonly=unavailable.map(p=>{
      const gain=p.price_cents-p.cost,monthly=gain*p.active_users;
      fixed+=monthly;
      return el('tr',{},[el('div',{},p.name,el('small',{},'Read-only')),money(p.cost,currency),'—',
        money(p.price_cents,currency),money(gain,currency),p.active_users.toLocaleString(),money(monthly,currency),'—','—','Unavailable']
        .map((v,i)=>el('td',{'data-label':labels[i]},v)));
    });
    const toggles=[];
    function allSales(mobile){
      const control=el('input',{type:'checkbox',disabled:!rows.length,'aria-label':'Enable all services',
        onchange:event=>{
          for(const row of rows){
            row.enabled.checked=event.target.checked;
            row.update();
          }
          sync();
        }});
      toggles.push(control);
      return el('label',{class:mobile?'ss-all ss-mobile':'ss-all'},control,mobile?'All services · Sales & renewals':'Sales & renewals');
    }
    function sync(){
      const count=rows.filter(r=>r.enabled.checked).length;
      for(const control of toggles){
        control.checked=count>0&&count===rows.length;
        control.indeterminate=count>0&&count<rows.length;
      }
      let estimate=fixed;
      const changed=rows.filter(r=>{
        const current=r.values(),gain=current.price_cents-r.cost;
        const valid=Number.isSafeInteger(gain)&&!r.price.validity.stepMismatch;
        r.amount.textContent=valid?money(gain,currency):'—';
        r.amount.dataset.sign=valid&&gain!==0?(gain>0?'positive':'negative'):'neutral';
        const monthly=r.active===0?0:valid?gain*r.active:NaN;
        showProfit(r.monthly,monthly);
        estimate+=monthly;
        const dirty=r.initial!==JSON.stringify(current);
        r.tr.classList.toggle('pending',dirty);
        return dirty;
      });
      showProfit(total,estimate);
      save.disabled=!changed.length&&!ruleChanged();
      feedback.textContent=changed.length?changed.length+' changed':ruleChanged()?'Pricing changed':rows.length+' services';
      return changed;
    }
    owner.onchange=()=>{
      if((sync().length||ruleChanged())&&!confirm('Discard unsaved service changes?')){owner.value=selected;return}
      navigate(path+'?reseller_id='+encodeURIComponent(owner.value));
    };
    let savedRate=data.markup_bps??null;
    const auto=el('input',{type:'checkbox',checked:savedRate!==null});
    const profit=el('input',{type:'number',min:0,max:10000000,step:'0.01',required:true,placeholder:'20',inputmode:'decimal',value:savedRate===null?'':savedRate/100});
    const rate=()=>auto.checked?Math.round(profit.valueAsNumber*100):null;
    const ruleChanged=()=>savedRate!==rate();
    function calculate(){
      if(!profit.checkValidity())return false;
      const basisPoints=Math.round(profit.valueAsNumber*100);
      // Round once in cents, using the original cost even on repeated applications.
      if(auto.checked&&rows.some(r=>!r.custom.checkValidity()))return false;
      const prices=services.map(({cost},i)=>{
        const custom=rows[i].custom;
        const product=cost*(auto.checked&&custom.value!==''?Math.round(custom.valueAsNumber*100):basisPoints);
        if(!Number.isSafeInteger(product+5000))return NaN;
        return cost+Math.floor((product+5000)/10000);
      });
      const invalid=prices.findIndex(n=>!Number.isSafeInteger(n)||n>1000000000||n<0);
      if(invalid!==-1){
        feedback.textContent=services[invalid].name+' exceeds the price limit. Reduce the percentage.';
        return false;
      }
      rows.forEach((row,i)=>{row.price.value=(prices[i]/100).toFixed(2)});
      sync();return true;
    }
    const apply=button('Apply to all',()=>{if(profit.reportValidity())calculate()});
    function preview(){
      for(const r of rows){
        r.price.readOnly=auto.checked;
        r.custom.disabled=!auto.checked;
        r.custom.placeholder=auto.checked&&profit.value!==''?'Default '+profit.value+'%':'Default';
      }
      apply.hidden=auto.checked;
      sync();
      if(auto.checked)calculate();
    }
    auto.onchange=preview;
    profit.oninput=()=>{if(auto.checked)preview()};
    profit.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();apply.click()}};
    const pricing=el('div',{class:'ss-profit'},el('label',{},'Default profit on cost (%)',profit),apply,el('label',{},auto,'Auto-update prices'));
    const grid=el('fieldset',{},allSales(true),el('table',{'aria-label':'Subreseller service prices and limits'},
      el('thead',{},el('tr',{},labels.map((label,i)=>el('th',{scope:'col'},i===labels.length-1?allSales(false):label)))),el('tbody',{},[...rows.map((r,i)=>({tr:r.tr,name:services[i].name})),...readonly.map((tr,i)=>({tr,name:unavailable[i].name}))]
        .sort((a,b)=>alphabetical.compare(a.name,b.name)).map(r=>r.tr))));
    async function submit(){
      if(auto.checked&&(!profit.reportValidity()||rows.some(r=>!r.custom.reportValidity())||!calculate()))return;
      const changed=sync();
      if(!changed.length&&!ruleChanged())return;
      for(const r of changed)if(!r.price.reportValidity()||!r.limit.reportValidity())return;
      const changes=changed.map(r=>({...r.values(),...(!auto.checked?{custom_bps:null}:{})}));
      auto.disabled=profit.disabled=apply.disabled=grid.disabled=owner.disabled=save.disabled=true;feedback.textContent='Saving…';
      try{
        await request(path,{method:'POST',body:{reseller_id:selected,changes,...(ruleChanged()?{markup_bps:rate()}:{})}});
        savedRate=rate();
        if(!auto.checked)for(const r of rows){
          r.custom.value='';
          r.initial=JSON.stringify({...JSON.parse(r.initial),custom_bps:null});
        }
        changed.forEach((r,i)=>{
          r.initial=JSON.stringify(changes[i]);r.state.textContent=changes[i].enabled?'Assigned':'Blocked';
        });
        sync();feedback.textContent=savedRate!==null?'Auto pricing saved':changed.length?'Saved '+changed.length+' of '+rows.length+' services':'Manual pricing saved';
      }catch(error){feedback.textContent=error.message||'Save failed';save.disabled=false}
      finally{auto.disabled=profit.disabled=apply.disabled=grid.disabled=owner.disabled=false}
    }
    preview();
    const toolbar=el('div',{class:'ss-toolbar'},el('label',{},'Subreseller ',owner),pricing,feedback,save);
    replace(main,title,panel({className:'ss-batch'},toolbar,summary,rows.length||readonly.length?grid:message('No services available for assignment.')));
  }
  async function resellerPage(main,path) {
    const editing=path.startsWith('/resellers/edit/');
    if((editing||path==='/resellers/add')&&(actor.role!=='admin'&&!actor.navigation_permissions?.includes('manage_resellers')||actor.read_only))throw Error('Full administrator access required.');
    const [{resellerGrid},result]=await Promise.all([import('./admin-resellers.js'),collection('/resellers')]);
    const rows=items(result);
    if(editing||path==='/resellers/add'){
      const endpoint=editing?'/resellers/'+encodeURIComponent(decodeURIComponent(path.split('/').at(-1))):'/resellers';
      const row=editing?await request(endpoint):null;
      if(!main.isConnected)return;
      const back=()=>navigate('/resellers/list');
      replace(main,heading(editing?row.name:'Add Reseller',[button('Back to resellers',back)]),
        resellerEditor({actor,api,rows,row,settings,request,onCancel:back,
          onServices:()=>navigate('/services/reseller?reseller_id='+encodeURIComponent(row.id)),
          onSaved:()=>{if(main.isConnected){toast(editing?'Reseller updated.':'Reseller created.');if(editing)refresh();else back();}}}));
      return;
    }
    const adminOnly=path.endsWith('admin-list'),visible=resellerListRows(rows,adminOnly);
    const accounts=adminOnly?rows.filter(r=>r.permission_group==='admin_reseller'):rows;
    const openAccount=async r=>{
      if(actor.role!=='admin'&&!actor.navigation_permissions?.includes('manage_resellers')||actor.read_only)return;
      const content=el('div',{},message('Loading reseller…'));
      const popup=dialog('Reseller · '+r.login,content,{className:'rf-dialog--wide',onClose:()=>popup.remove()});
      document.body.append(popup);
      popup.showModal();
      try{
        const row=await request('/resellers/'+encodeURIComponent(r.id));
        if(!popup.open)return;
        if(!main.isConnected){popup.close();return;}
        content.replaceChildren(resellerEditor({actor,api,rows,row,settings,request,
          onCancel:()=>popup.close(),
          onServices:()=>{popup.close();navigate('/services/reseller?reseller_id='+encodeURIComponent(row.id));},
          onSaved:()=>{
            if(popup.open)popup.close();
            if(main.isConnected){toast('Reseller updated.');refresh();}
          }}));
        content.querySelector('[name="login"]')?.focus({preventScroll:true});
      }catch(error){
        if(popup.open)content.replaceChildren(message(error.message||'Unable to load reseller.','error'));
      }
    };
    const grid=resellerGrid({rows:accounts,allRows:rows,actor,request,toast,refresh,settings,openAccount,loginAs:ctx.loginAs});
    const columns=grid?.columns??['name','login',{key:'Parent',label:'Parent',filter:true},'total_users','active_users','online_users','status',{key:'balance',label:'Balance',render:r=>r.wallet?.length?r.wallet.map(w=>money(w.balance_cents,w.currency)).join(' · '):money(0,settings.billing_currency)},{key:'credit_limit_cents',label:'Credit limit',render:r=>money(r.credit_limit_currency===settings.billing_currency?r.credit_limit_cents:0,settings.billing_currency)},{key:'outstanding_by_currency',label:'Unpaid purchases',render:r=>r.outstanding_by_currency?.length?r.outstanding_by_currency.map(w=>money(w.amount_cents,w.currency)).join(' · '):'—'}];
    if(actor.role==='reseller'&&!actor.read_only&&accounts.some(r=>Number.isInteger(r.password_revision))){
      columns.splice(2,0,{key:'dashboardPassword',label:'Dashboard password',filter:false,sortable:false,
        render:r=>!Number.isInteger(r.password_revision)?'—':button('Change password',()=>modalEditor('Change password · '+r.login,[
          text('new_password','New dashboard password',{type:'password',required:true,revealPassword:true,
            autocomplete:'new-password',props:{minlength:1,maxlength:1024},help:'This signs the subreseller out of the dashboard.'})
        ],{key:'/resellers/subpassword/'+r.id,submitLabel:'Change password',success:'Dashboard password changed',
          save:values=>request('/resellers/subpassword',{method:'POST',body:{reseller_id:r.id,login:r.login,revision:r.password_revision,new_password:values.new_password}})}))});
    }
    replace(main,heading(adminOnly?'List Admin Resellers':'List Resellers',[
      button('Download',()=>exportCsv(visible,'resellers')),
      grid&&groupAllows(actor,'/resellers/add')?button('Add Reseller',()=>navigate('/resellers/add'),{variant:'primary'}):null
    ]),panel('',grid?.bar,recordTable(grid?accounts:visible,columns,{initialSort:'login',search:'Search resellers',onRowClick:grid?.onRowClick})));
  }
  const transferMethods=['cash','western_union','whish','cheque','discount','maintenance'].map(v=>option(v,v==='western_union'?'WU':human(v)));
  const transferParty=(row,key)=>row[key]||row[key+'_login']?resellerCaption(row[key+'_login'],row[key]):row[key+'_id']||'Admin';
  const transferParties=row=>transferParty(row,'from_reseller')+' → '+transferParty(row,'to_reseller');
  const transferMethod={key:'method',label:'Method',filter:true,value:r=>transferMethods.find(m=>m.value===r.method)?.label||human(r.method)};
  const transferPath=row=>'/money/transfers/'+encodeURIComponent(row.id);
  async function transferHistory(row) {
    const data=await request(transferPath(row)+'/payments'),r=data.transfer;
    const summary=el('dl',{class:'rf-detail-grid'},...[['From → To',transferParties(r)],['Amount',money(r.amount_cents,r.currency)],['Paid',money(r.paid_cents,r.currency)],['Left',money(r.remaining_cents,r.currency)],['Wallet posted',date(r.posted_at)]].flatMap(([k,v])=>[el('dt',{},k),el('dd',{},v)]));
    const receipts=data.history_available?recordTable(items(data),['created_at','amount_cents',transferMethod,'reference','operator_name','comment'],{caption:'Transfer payments',emptyText:'No payments recorded.'}):message('This transfer has a payment status only. No individual receipts were recorded.');
    const d=dialog('Payment history',el('div',{},summary,receipts),{onClose:()=>d.remove()});
    document.body.append(d);d.showModal();
  }
  function transferPayment(row,afterSave) {
    const fullOnly=row.funding_mode==='prepaid',limits={required:true,min:1,max:row.remaining_cents};
    const fields=[section(transferParties(row)),section(`Paid ${money(row.paid_cents,row.currency)} · Left ${money(row.remaining_cents,row.currency)}`),
      ...(fullOnly?[section('Full payment posts this transfer to the wallet.')]:[number('amount_cents',`Payment (${row.currency})`,limits)]),
      number('confirm_amount_cents',`Confirm amount (${row.currency})`,limits),
      ...(!fullOnly?[select('method','Method',transferMethods),text('reference','Reference',{maxLength:160}),text('comment','Comment',{type:'textarea',wide:true,maxLength:1000})]:[])];
    modalEditor('Pay transfer',fields,{key:transferPath(row)+'/payments/'+row.revision,values:{amount_cents:row.remaining_cents,method:'cash'},
      submitLabel:fullOnly?'Record full payment':'Record payment',success:'Payment recorded',afterSave,
      save:values=>{
        const amount=fullOnly?row.remaining_cents:values.amount_cents;
        if(!Number.isSafeInteger(amount)||amount<1||amount>row.remaining_cents)throw Error('Enter a payment within the remaining balance.');
        if(amount!==values.confirm_amount_cents)throw Error('The amount and confirmation must match.');
        const body={request_id:crypto.randomUUID(),revision:row.revision};
        if(!fullOnly)Object.assign(body,values,{currency:row.currency});
        return request(transferPath(row)+(fullOnly?'/mark-paid':'/payments'),{method:'POST',body});
      }});
  }
  async function transferPage(main,pending,query=new URLSearchParams(),reportRows=null) {
    const admin=(actor.role==='admin'||actor.navigation_permissions?.includes('manage_transfers'))&&!actor.read_only,host=el('div'),title=pending?'Pending Transfers':'Admin Transfers';
    const choices=pending?['All','Pending','Approved','Rejected']:['All','Paid','Partial','Unpaid'];
    const statusKey=pending?'status':'payment_status',states=choices.map(label=>option(label==='Unpaid'?'not_paid':label.toLowerCase(),label));
    const fields=[text('from','Start date',{type:'date'}),text('to','End date',{type:'date'})];
    if(!pending&&actor.role==='admin'&&!reportRows){
      const resellers=items(await collection('/resellers'));
      fields.push(select('reseller_id','Reseller',[emptyOption('All resellers'),...resellers.map(r=>option(r.id,resellerCaption(r.login,r.name)))]));
    }
    let rows=[],visible=[],selected=states.find(s=>s.value===query.get(statusKey))?.value||'all',filters=Object.fromEntries(fields.filter(f=>query.has(f.name)).map(f=>[f.name,query.get(f.name)]));
    function actions(r) {
      if(r.request_only)return 'Request only';
      const controls=[];
      if(admin&&pending&&r.status==='pending')for(const action of ['approve','reject']){
        controls.push(button(human(action),e=>withBusy(e.currentTarget,async()=>{
          await request(transferPath(r)+'/'+action,{method:'POST',body:{revision:r.revision,request_id:crypto.randomUUID()}});
          await reload();
        }),{variant:action==='approve'?'primary':'quiet'}));
      }
      if((actor.role==='admin'||actor.navigation_permissions?.includes('manage_transfer_settlements'))&&(r.can_record_payment||r.funding_mode==='prepaid'&&r.status==='approved'&&!r.posted_at&&r.payment_status==='not_paid'))
        controls.push(button('Pay',()=>transferPayment(r,reload),{variant:'primary'}));
      if(!actor.read_only)controls.push(button('Payment history',e=>withBusy(e.currentTarget,()=>transferHistory(r)),{variant:'quiet'}));
      return el('div',{class:'rf-row-actions'},...controls);
    }
    const columns=[{key:'requested_at',label:'Date',render:r=>date(r.requested_at)},
      {key:'parties',label:'From → To',value:transferParties,filter:true},...(pending?['kind']:[]),'amount_cents',
      {key:'paid_cents',label:'Paid / Left',render:r=>money(r.paid_cents,r.currency)+' / '+money(r.remaining_cents,r.currency)},
      {key:'payment_status',label:pending?'Payment':'Status',filter:true,value:r=>r.payment_status==='not_paid'?'Unpaid':human(r.payment_status)},
      ...(pending?[{key:'status',label:'Approval',filter:true,value:r=>human(r.status)},{key:'posted_at',label:'Wallet',value:r=>r.posted_at?'Posted':r.status==='rejected'?'Rejected':r.funding_mode==='prepaid'&&r.payment_status==='not_paid'?'Awaiting payment':'Awaiting approval'}]:[]),
      transferMethod,'comment',...(!actor.read_only?[{key:'actions',label:'Actions',sortable:false,render:actions}]:[])];
    function show(status) {
      selected=status;
      visible=rows.filter(r=>status==='all'||r[statusKey]===status);
      reportRows?.(visible);
      replace(host,panel('',recordTable(visible,columns,{caption:title,search:'Search transfers'})));
    }
    async function load(values) {
      const params=new URLSearchParams(Object.entries(values).filter(([,v])=>v!==''&&v!=null));
      if(!pending){params.set('kind','transfer');params.set('status','approved');}
      const data=await collection('/money/transfers'+(params.size?'?'+params:''));
      filters=values;rows=items(data);show(selected);
    }
    async function reload() {
      try{await load(filters);}catch(error){replace(host,message(error.message,'error'),button('Reload transfers',reload));}
    }
    if(reportRows&&query.get('reseller_id'))filters.reseller_id=query.get('reseller_id');
    const controls=pending||reportRows?null:editor('Filters',fields,{values:filters,submitLabel:'Search',cancel:false,success:null,safeRead:true,save:load,afterSave:()=>{}});
    replace(main,reportRows?null:heading(title,[button('Download',()=>exportCsv(visible,'transfers'))]),controls,tabs(states,show,{value:selected,label:pending?'Approval status':'Payment status'}),host);
    await reload();
  }
  async function moneyPage(main,path) {
    if(path==='/money/pending')return transferPage(main,true);
    const preview=el('span',{class:'wallet-preview','aria-live':'polite'});
    let wallet=null,sequence=0,rawAmount='';
    function draw(){
      if(!wallet)return;
      const {balance_cents:current,currency:code,credit_limit_cents:limit}=wallet;
      const raw=Number(rawAmount)*100,cents=Math.round(raw);
      const valid=cents>0&&Number.isSafeInteger(cents)&&Math.abs(raw-cents)<=0.00001;
      const next=valid?current+(withdraw?-cents:cents):null;
      const credit=wallet.credit_enabled&&wallet.credit_limit_currency===code?limit:0;
      const available=Math.max(0,current+credit);
      const exceeded=withdraw&&valid&&cents>available;
      const metric=(title,value,accent='')=>el('span',{class:'wallet-metric '+accent},el('small',{},title),el('strong',{},value));
      replace(preview,metric('Current balance',money(current,code)),
        metric('Credit limit',money(limit,wallet.credit_limit_currency)+(limit&&!wallet.credit_enabled?' (inactive)':'')),
        metric('New balance after posting',money(next,code),exceeded?'negative':next<0?'credit-used':'projected'),
        withdraw?el('small',{class:exceeded?'wallet-warning':'wallet-available'},
          (exceeded?'Insufficient wallet funds and credit. ':'')+'Maximum withdrawal: '+money(available,code)+
          (valid&&!exceeded?' · Available after withdrawal: '+money(available-cents,code):'')):null);
    }
    async function loadWallet(value){
      const token=++sequence;
      wallet=null;
      caption.textContent=choices.find(c=>c.value===value)?.label||'';
      preview.textContent=value?'Loading wallet…':'Choose a reseller to preview the wallet.';
      if(!value)return;
      try{
        const data=await request('/money/preview?kind='+(withdraw?'withdrawal':'transfer')+'&reseller_id='+encodeURIComponent(value));
        if(token!==sequence)return;
        if(data.currency!==settings.billing_currency)throw Error('Currency changed. Refresh this page.');
        wallet=data;draw();
      }catch(error){if(token===sequence)preview.textContent=error.message;}
    }
    const withdraw=path.endsWith('/withdraw'),
      resellers=items(await collection(actor.role==='admin'?'/resellers':'/money/targets?kind='+(withdraw?'withdrawal':'transfer'))),
      choices=resellers.map(r=>option(r.id,resellerCaption(r.login,r.name)+(r.id===actor.reseller_id?' (my account)':'')))
        .sort((a,b)=>a.label.localeCompare(b.label,undefined,{numeric:true,sensitivity:'base'})),
      caption=el('span',{'aria-live':'polite',style:'overflow-wrap:anywhere'}),
      fields=[select('reseller_id','Reseller',[emptyOption('Choose reseller'),...choices],{required:true,help:caption,onChange:loadWallet}),number('amount_cents',`Amount (${settings.billing_currency} cents)`,{min:1,required:true,props:{oninput:e=>{rawAmount=e.target.value;draw();}}}),section(preview),number('confirm_amount_cents','Confirm amount (cents)',{min:1,required:true}),text('comment','Comment',{type:'textarea',wide:true}),...(!withdraw?[select('method','Money Transfer Method',transferMethods),select('payment_status','Payment',[{value:'paid',label:'Paid',disabled:actor.role!=='admin'},option('not_paid','Not paid yet')])]:[])];
    replace(main,heading('Money Management'),message(actor.role==='reseller'?'Requests for another reseller require approval. Only the selected wallet is affected.':withdraw?'Take money out of a reseller’s local balance.':'With funding on approval enabled, the full transfer reaches the reseller wallet on approval. Record later installments under Admin Transfers. No external payment is sent.'),editor(withdraw?'Withdraw Money':'Transfer Money',fields,{values:{payment_status:actor.role==='admin'?'paid':'not_paid'},submitLabel:actor.role==='reseller'?(withdraw?'Request withdrawal':'Request top-up'):withdraw?'Withdraw money':'Add money',save:values=>{if(values.amount_cents!==values.confirm_amount_cents)throw Error('The amount and confirmation must match');const owner=values.reseller_id;if(!resellers.some(r=>r.id===owner))throw Error('Choose a reseller');delete values.reseller_id;return request(withdraw?'/money/withdrawals':'/money/transfers',{method:'POST',body:{...values,[withdraw?'from_reseller_id':'to_reseller_id']:owner,currency:settings.billing_currency,request_id:crypto.randomUUID()}});},afterSave:()=>groupAllows(actor,'/money/pending')?navigate('/money/pending'):refresh()}));
    rawAmount=main.querySelector('form')?.elements?.namedItem('amount_cents')?.value||'';
    await loadWallet(main.querySelector('form')?.elements?.namedItem('reseller_id')?.value||'');
  }
  async function cancellationPage(main) {
    const [data,users]=await Promise.all([request('/users/cancel-line'),request('/users?page_size=500')]);
    replace(main,heading('Cancel Line Requests',[button('New request',()=>modalEditor('Cancel line',[select('subscriber_id','User',items(users).map(u=>option(u.id,u.username)),{required:true}),text('reason','Reason',{type:'textarea',required:true})],{save:values=>{const {subscriber_id,...body}=values;return request(`/users/${encodeURIComponent(subscriber_id)}/line-requests`,{method:'POST',body});}}),{variant:'primary'})]),panel('',recordTable(items(data),['requested_at','username','reason','status','decided_at',{key:'actions',label:'Actions',render:r=>r.status==='pending'&&(actor.role==='admin'||actor.navigation_permissions?.includes('manage_line_requests'))?el('div',{class:'rf-row-actions'},...['approve','reject'].map(action=>button(human(action),e=>withBusy(e.currentTarget,async()=>{await request(`/line-requests/${r.id}/${action}`,{method:'POST',body:{revision:r.revision}});refresh();})))):null}])));
  }
  async function ticketPage(main,path) {
    const help=path.startsWith('/helpdesk/'),base=help?'/helpdesk/tickets':'/tickets',writable=(actor.role==='admin'||actor.navigation_permissions?.includes(help?'manage_helpdesk':'manage_tickets'))&&!actor.read_only;
    const [data,lookup]=await Promise.all([request(path),writable?request('/lookups'):{}]);
    const rows=items(data),{resellers=[],operators=[],subscribers=[]}=lookup;
    const names=new Map(resellers.map(r=>[r.id,resellerCaption(r.email||r.login||r.username,r.name)])),staff=new Map(operators.map(r=>[r.id,r.name]));
    const users=new Map(subscribers.map(r=>[r.id,r.username])),byOwner=new Map();
    if(!help)for(const user of subscribers){
      const owner=user.reseller_id??null;
      if(!byOwner.has(owner))byOwner.set(owner,[emptyOption('No subscriber')]);
      byOwner.get(owner).push(option(user.id,user.username));
    }
    const eligible=row=>!actor.read_only&&!(help&&writable&&row.assignee_id&&row.assignee_id!==actor.id);
    const save=async(row,patch)=>{
      const values={...patch};
      for(const key of ['subscriber_id','assignee_id'])if(values[key]==='')values[key]=null;
      if(!row)return request(base,{method:'POST',body:values});
      const result=await request(base+'/'+encodeURIComponent(row.id),{method:'PATCH',body:{...values,revision:row.revision}});
      Object.assign(row,result);
      return result;
    };
    const admin=writable;
    const standard={
      title:text('title','Title',{required:true,props:{maxlength:240}}),
      priority:select('priority','Priority',data.priorities.map(v=>option(v,human(v)))),
      status:select('status','Status',data.statuses.map(v=>option(v,human(v)))),
      description:text('description','Description',{type:'textarea',wide:true,required:!admin,props:{maxlength:10000}})
    };
    const ticketFields=row=>{
      const fields={...standard};
      if(row?.status==='closed')fields.status={...fields.status,options:fields.status.options.filter(o=>['open','closed'].includes(o.value))};
      if(admin){
        const owner=row?.reseller_id??null;
        const choices=operators.filter(o=>o.role==='admin'||(!help&&(!row||o.reseller_id===owner))).map(o=>option(o.id,o.name));
        fields.assignee_id=select('assignee_id','Assignee',[emptyOption('Unassigned'),...choices],{parse:v=>v||null});
        if(!help){
          const choices=row?(byOwner.get(owner)||[emptyOption('No subscriber')]):[emptyOption('No subscriber'),...subscribers.map(u=>option(u.id,u.username))];
          fields.subscriber_id=select('subscriber_id','Subscriber',choices,{parse:v=>v||null});
        }
        // Do not silently clear a historical link if its target is no longer selectable.
        for(const key of ['subscriber_id','assignee_id'])if(row?.[key]&&fields[key]&&!fields[key].options.some(o=>o.value===row[key])){
          fields[key].options=[...fields[key].options,option(row[key],'Current · unavailable')];
        }
      }
      return fields;
    };
    const edit=row=>{
      const fields=Object.values(ticketFields(row));
      if(admin&&!row)fields.unshift(select('reseller_id','Reseller',[emptyOption('Choose reseller'),...resellers.map(r=>option(r.id,r.name))],{required:help}));
      const modal=modalEditor(row?'Edit ticket':'New Ticket',fields,{key:base+'/'+(row?.id||'new'),changedOnly:!!row,values:{priority:'medium',status:'open',...row},save:values=>save(row,values)});
      if(admin&&!row&&!help){
        const controls=modal.querySelector('form').controls;
        const owner=controls.get('reseller_id'),user=controls.get('subscriber_id'),assignee=controls.get('assignee_id');
        const owners=new Map(subscribers.map(u=>[u.id,u.reseller_id]));
        const agents=new Map(operators.filter(o=>o.role!=='admin').map(o=>[o.id,o.reseller_id]));
        const restrict=(control,allowed)=>{
          if(!allowed(control.value))control.value='';
          for(const choice of control.options)choice.disabled=choice.hidden=!allowed(choice.value);
        };
        const filterAgents=()=>{
          const selected=owner.value||owners.get(user.value)||null;
          restrict(assignee,id=>!agents.has(id)||agents.get(id)===selected);
        };
        const filterUsers=()=>{
          restrict(user,id=>!id||!owner.value||owners.get(id)===owner.value);
          filterAgents();
        };
        owner.addEventListener('change',filterUsers);user.addEventListener('change',filterAgents);filterUsers();
      }
    };
    const open=async row=>{const detail=await request(base+'/'+row.id);let d;
      const reason=detail.status==='closed'?'Reopen this ticket to reply.':help&&admin&&detail.assignee_id!==actor.id?
        (detail.assignee_id?'Only the assigned operator can reply.':'Claim this ticket to reply.'):'';
      const reply=actor.read_only?null:reason?message(reason):editor('Reply',[text('message','Message',{type:'textarea',required:true,wide:true})],{key:'reply/'+row.id,submitLabel:'Send reply',save:values=>request(base+'/'+row.id+'/messages',{method:'POST',body:{...values,revision:detail.revision}}),afterSave:()=>{d.close();refresh();}});
      const conversation=el('div',{},el('p',{},detail.description),details(detail.messages||[]),reply);
      d=dialog(row.title,conversation,{onClose:()=>d.remove()});document.body.append(d);d.showModal();};
    const actions=r=>el('div',{class:'rf-row-actions'},button('Open',()=>open(r),{variant:'quiet'}),eligible(r)?button('Edit',()=>edit(r),{variant:'quiet'}):null,help&&admin&&!r.assignee_id&&r.status!=='closed'?button('Claim',e=>withBusy(e.currentTarget,async()=>{await request(base+'/'+r.id+'/claim',{method:'POST',body:{revision:r.revision}});refresh();})):null);
    const column=(key,label,value)=>({key,label,value,filter:true});
    const columns=[
      column('title','Title',r=>r.title),column('priority','Priority',r=>human(r.priority)),column('status','Status',r=>human(r.status)),
      {key:'reseller_id',label:'Reseller',value:r=>names.get(r.reseller_id)??(r.reseller_id&&r.reseller_id===actor.reseller_id?resellerCaption(actor.reseller_username,actor.reseller_name):'—'),filter:true},
      ...(!help&&admin?[column('subscriber_id','Subscriber',r=>users.get(r.subscriber_id)??shown(r.subscriber_id))]:[]),
      column('assignee_id','Assignee',r=>staff.get(r.assignee_id)??r.assignee_id??'Unassigned'),
      ...(admin?[{...column('description','Description',r=>r.description),render:(row,value)=>(value?.length>60?value.slice(0,60)+'…':shown(value))}]:[]),
      'created_at',{key:'actions',label:'Actions',render:actions}
    ];
    let body;
    if(path.endsWith('/board')) {
      const lanes=(data.statuses||[]).map(status=>{
        const cards=rows.filter(r=>r.status===status).map(r=>admin?
          el('div',{class:'rf-ticket-card'},columns.filter(c=>c.value).map(c=>el('div',{},el('small',{},c.label+' '),c.render?c.render(r,c.value(r)):c.value(r))),actions(r)):
          el('div',{class:'rf-ticket-card'},button(r.title,()=>open(r),{variant:'quiet'}),el('span',{class:'rf-status'},human(r.priority)),eligible(r)?button('Edit',()=>edit(r),{variant:'quiet'}):null));
        return panel(human(status),cards);
      });
      body=el('div',{class:'rf-ticket-board'},lanes);
    } else body=panel('',recordTable(rows,columns,{search:'Search tickets'}));
    replace(main,heading(help?'Helpdesk':'Tickets',[!actor.read_only?button('New Ticket',()=>edit(),{variant:'primary'}):null]),path.endsWith('/dashboard')?details(data.counts):null,body);
  }
  async function notificationPage(main) {
    if(actor.role!=='admin'&&!actor.navigation_permissions?.includes('manage_notifications')){
      const data=await request('/notifications/inbox');replace(main,heading('Notifications'),...items(data).map(row=>panel(row.name,el('p',{class:'rf-notification-body'},row.message),el('small',{},date(row.delivered_at)))));if(!items(data).length)main.append(panel('',message('There are no announcements in your inbox.')));return;
    }
    const data=await request('/notifications');
    await resource(main,{title:'Notifications',path:'/notifications',data,fields:'schema',columns:['name','status','expires_at','updated_at'],canDelete:true,description:'Deliver announcements to reseller inboxes in this dashboard. Email, SMS, WhatsApp and push require configured delivery providers.',actions:r=>el('div',{class:'rf-row-actions'},button('Preview',async()=>{const value=await request(`/notifications/${r.id}/preview`),d=dialog('Preview',details(value),{onClose:()=>d.remove()});document.body.append(d);d.showModal();},{variant:'quiet'}),button('Deliver in app',e=>withBusy(e.currentTarget,async()=>{const result=await request(`/notifications/${r.id}/deliver`,{method:'POST',body:{revision:r.revision,channel:'in_app'}});toast(`${result.delivered} local inbox deliveries recorded`);} ),{disabled:r.status!=='enabled'}))});
  }
  return {render,reviewPending,confirmPurchase,request,pendingActions:()=>intents.pending(),stopLiveView(){stopView?.();stopView=null;},dispose(){generation++;stopView?.();stopView=null;drafts.clear();userTabs.clear();intents.dispose();},get hasDrafts(){return drafts.size>0;}};
}
