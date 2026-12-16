import { referenceElement as el, referenceButton as button, referenceHeading as heading, referencePanel as panel, referenceTable as table, referenceTabs as tabs, referenceForm as form, referenceDialog as dialog, renderReferenceDashboard } from './reference-layout.js';
import {parseSubscriberCsv,csvCell} from './reference-csv.js';
import {createReferenceIntents} from './reference-intents.js';
import {accountingChart} from './reference-traffic.js';
import {renderReferenceSystemControls} from './reference-system.js';
import {createReferenceNases} from './reference-nases.js';
import {createRadiusLogs} from './radius-logs.js';
import {createOnlineUsersPoller,trafficRateView,formatTrafficRate,onlineTrafficStateLabel,createTrafficCellBindings,retainTrafficRows,sameTrafficDirectory,ONLINE_TRAFFIC_HELP} from './online-traffic.js';
import {createLiveTrafficSettings} from './live-traffic-settings.js';
import {canRunUserDiagnostics,pingSourceHelp,TORCH_HELP,createTorchController} from './user-diagnostics.js';

const items = value => Array.isArray(value) ? value : value?.items || [];
const replace=(node,...children)=>Element.prototype.replaceChildren.call(node,...children.flat().filter(value=>value!==null&&value!==undefined&&value!==false));
const human = key => key.replace(/_/g,' ').replace(/\b\w/g,c=>c.toUpperCase()).replace(/\b(?:fup|ip|nas|dns|cdn|api|cpe|iptv)\b/gi,c=>c.toUpperCase());
const shown = value => value == null || value === '' ? '—' : typeof value === 'boolean' ? value?'Yes':'No' : typeof value === 'object' ? Object.entries(value).map(([k,v])=>`${human(k)}: ${shown(v)}`).join(' · ') : String(value);
const money = (cents,currency='USD') => cents == null?'—':new Intl.NumberFormat(undefined,{style:'currency',currency}).format(cents/100);
const date = value => value?new Date(value).toLocaleString():'—';
const bytes = value => value==null?'—':`${(Number(value)/1e9).toLocaleString(undefined,{maximumFractionDigits:2})} GB`;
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

export function createReferencePages(ctx) {
  const {api,navigate,actor,settings,toast,legacy}=ctx;
  const nases=createReferenceNases({api,navigate,actor,settings,toast});
  const radiusLogs=createRadiusLogs({api,actor,toast,style:'reference'});
  const drafts=new Map(),userTabs=new Map();let generation=0,currentRoute='/',stopView=null;
  const intents=createReferenceIntents({send:(path,options)=>api('/reference'+path,options),storageKey:'nexus.reference.pending.'+actor.id});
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
  const message=(body,tone='')=>el('p',{class:`rf-message ${tone}`,role:tone==='error'?'alert':undefined},body);
  function recordTable(rows,columns,options={}) {
    return table({rows,columns:columns.map(c=>typeof c==='string'?{key:c,label:human(c.replace(/_cents$/,'')),filter:true,render:(row,v)=>/_bytes$/.test(c)?bytes(v):/_cents$/.test(c)?money(v,row.currency||settings.billing_currency):/(_at|valid_until|expires_at)$/.test(c)?date(v):shown(v)}:c),search:'Search records',caption:options.caption||'Records',...options});
  }
  function details(value) {
    if(value&&Array.isArray(value.items))return el('div',{},value.help||value.basis?message(value.help||value.basis):null,details(value.items));
    if(Array.isArray(value))return value.length?recordTable(value,Object.keys(value[0]).filter(k=>!['secret','password_hash'].includes(k)).slice(0,12)):message('No records yet.');
    if(value&&typeof value==='object'){
      const entries=Object.entries(value).filter(([k])=>!['password_hash','secret'].includes(k)),simple=entries.filter(([,v])=>v==null||typeof v!=='object'),nested=entries.filter(([,v])=>v&&typeof v==='object');
      return el('div',{},simple.length?el('dl',{class:'rf-detail-grid'},...simple.flatMap(([k,v])=>[el('dt',{},human(k)),el('dd',{},/_bytes$/.test(k)?bytes(v):shown(v))])):null,...nested.map(([k,v])=>el('section',{class:'rf-detail-section'},el('h3',{},human(k)),details(v))));
    }
    return message(shown(value));
  }
  async function withBusy(control,action) {
    if(control?.disabled)return;const label=control?.textContent;
    if(control){control.disabled=true;control.setAttribute('aria-busy','true');}
    try{return await action();}catch(error){toast(error.message,true);if(error.pendingIntent&&intents.pending().some(p=>p.key===error.pendingIntent.key))reviewPending(error.pendingIntent);}finally{if(control?.isConnected){control.disabled=false;control.removeAttribute('aria-busy');if(label)control.textContent=label;}}
  }
  function editor(title,fields,{values={},save,afterSave=refresh,key=currentRoute,submitLabel='Save changes',cancel=true,success='Changes saved',safeRead=false}={}) {
    const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
    const ownSecurity=key.startsWith('/settings/two-factor-auth')||key==='/account/password';
    const readOnly=actor.read_only&&!ownSecurity&&!safeRead;
    const saveButton=button(submitLabel,null,{variant:'primary',type:'submit',disabled:readOnly});
    const defaults={...values,...drafts.get(key)};
    function canonicalValues(data){const out={...data};for(const field of fields)if(field.money&&out[field.name]!=null){const raw=Number(out[field.name])*100,amount=Math.round(raw);if(!Number.isSafeInteger(amount)||Math.abs(raw-amount)>0.00001)throw Error('Use a monetary amount with at most two decimal places');out[field.name]=amount;}return out;}
    const f=form(fields.map(x=>{let value=defaults[x.name];if(x.money&&value!=null)value/=100;if(x.type==='datetime-local'&&value){const d=new Date(value);if(Number.isFinite(d.getTime()))value=new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}return {...x,label:x.money&&!/\([A-Z]{3}\)/.test(x.label)?`${x.label} (${settings.billing_currency})`:x.label,disabled:readOnly||x.disabled,...(x.name&&Object.hasOwn(defaults,x.name)?{value}:{})};}),{actions:[cancel?button('Discard changes',()=>{drafts.delete(key);refresh();}):null,saveButton],onSubmit:async(data)=>{
      if(readOnly)return;
      error.hidden=true;saveButton.disabled=true;saveButton.setAttribute('aria-busy','true');saveButton.querySelector('span').textContent='Saving…';
      try{const result=await save(canonicalValues(data));drafts.delete(key);if(success)toast(success);await afterSave?.(result);}catch(e){error.textContent=e.message;if(e.pendingIntent&&intents.pending().some(p=>p.key===e.pendingIntent.key))error.append(button('Review recorded outcome',()=>reviewPending(e.pendingIntent),{variant:'quiet'}));error.hidden=false;error.tabIndex=-1;error.focus();}finally{saveButton.disabled=false;saveButton.removeAttribute('aria-busy');saveButton.querySelector('span').textContent=submitLabel;}
    }});
    f.addEventListener('input',()=>{try{drafts.set(key,canonicalValues(Object.fromEntries([...f.controls].map(([k,c])=>[k,c.multiple?[...c.selectedOptions].map(o=>o.value):c.type==='checkbox'?c.checked:c.type==='number'?(c.value===''?null:Number(c.value)):c.value]))));}catch{}});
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
    const keys=Object.keys(rows[0]).filter(k=>!['password_hash','secret'].includes(k));
    const data=[keys.map(csvCell).join(','),...rows.map(row=>keys.map(k=>csvCell(typeof row[k]==='object'?shown(row[k]):row[k])).join(','))].join('\r\n');
    const url=URL.createObjectURL(new Blob(['\ufeff'+data],{type:'text/csv;charset=utf-8'})),a=el('a',{href:url,download:`nexus-${name}.csv`});a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  async function resource(main,{title,path,columns,fields,description,canCreate=true,canEdit=true,canDelete=false,actions,extraFields,defaults={},data:initial}) {
    if(actor.read_only){canCreate=false;canEdit=false;canDelete=false;}
    const data=initial||await collection(path),rows=items(data);
    if(fields==='schema')fields=await schemaFields(data.schema||{},data);
    const edit=row=>modalEditor(row?`Edit ${title}`:`Add ${title}`,typeof fields==='function'?fields(row):fields,{values:{...defaults,...row},key:`${path}/${row?.id||'new'}`,save:values=>request(path+(row?'/'+encodeURIComponent(row.id):''),{method:row?'PATCH':'POST',body:{...normalizeSchemaValues(values,data.schema||{}),...(row?{revision:row.revision}:{}),...extraFields?.(values,row)}})});
    const actionsColumn={key:'actions',label:'Actions',sortable:false,filter:false,render:row=>el('div',{class:'rf-row-actions'},canEdit&&fields?button('Edit',()=>edit(row),{variant:'quiet'}):null,actions?.(row),canDelete?button('Archive',()=>{const warning=el('div',{},message(`Archive ${row.name||row.title||title}? Existing history will be retained.`));let d;const apply=button('Archive',()=>withBusy(apply,async()=>{await request(path+'/'+encodeURIComponent(row.id),{method:'DELETE',body:{revision:row.revision}});d.close();refresh();}),{variant:'danger'});d=dialog('Archive record',warning,{actions:[button('Cancel',()=>d.close()),apply],onClose:()=>d.remove()});document.body.append(d);d.showModal();}):null)};
    replace(main,heading(title,[button('Download',()=>exportCsv(rows,title.toLowerCase().replace(/\W+/g,'-')),{icon:'download'}),canCreate&&fields?button(`Add ${title}`,()=>edit(),{variant:'primary'}):null]),description?message(description):null,data?.capabilities?.note?message(data.capabilities.note):null,panel('',recordTable(rows,[...columns,(canEdit||canDelete||actions)?actionsColumn:null].filter(Boolean))));
  }
  async function userFields() {
    const [plans,resellers,customers]=await Promise.all([api('/plans'),actor.role==='admin'?api('/resellers'):[],collection('/customers').catch(()=>({items:[]}))]);
    return [section('Login'),text('username','Username',{required:true,props:{maxlength:64,autocomplete:'off'}}),text('password','Password',{type:'password',required:true,autocomplete:'new-password'}),text('name','Full name',{required:true}),text('email','Email',{type:'email'}),section('Service'),select('plan_id','Service',plans.map(p=>option(p.id,p.name)),{required:true}),...(actor.role==='admin'?[select('reseller_id','Reseller',[emptyOption('Direct account'),...resellers.map(r=>option(r.id,r.name))])]:[]),section('Customer details'),select('customer_id','Customer',[emptyOption('No customer'),...items(customers).map(c=>option(c.id,c.name))]),text('mobile','Mobile'),text('nationality'),text('address'),text('region'),text('building'),text('cable_tag','Cable tag'),text('landline','Phone line'),select('line_type','Line type',['none','fiber','dsl'].map(x=>option(x,human(x)))),text('line_id','Line ID'),text('switch_name','Switch'),text('collector_name','Collector'),text('device'),text('mac_address','MAC address'),text('note','Notes',{type:'textarea',wide:true}),section('Tenant'),text('tenant_name','Tenant name'),text('tenant_phone','Tenant phone'),section('Billing'),check('own_price','Own price'),number('own_price_cents',`Own price (${settings.billing_currency} cents)`,{help:'Applies to future service invoices. Paid invoices keep their original amount.'}),number('invoice_due_days','Invoice due after (days)',{max:365,value:1})];
  }
  async function userList(main,path,query) {
    const statusNames={'1':'online','3':'active','5':'stopped','6':'expiring_soon'},archived=path.endsWith('/archived'),status=archived?'archived':statusNames[query.get('status')]||query.get('status')||'all',line=query.get('line_type')||'all';
    const ticket=generation;let disposed=false,live=null,currentTable=null;
    const active=()=>!disposed&&ticket===generation&&main.isConnected;
    stopView=()=>{disposed=true;live?.stop();live=null;};
    const endpoint='/users/export?'+new URLSearchParams({status,line_type:line}),data=await request(endpoint);if(!active())return;
    let rows=items(data),selected=[];
    const rateCells=createTrafficCellBindings(el);let repaintPending=false;
    const host=el('div'),selection=el('span',{'aria-live':'polite'},'No users selected'),liveState=el('span',{class:'rf-table-status',title:ONLINE_TRAFFIC_HELP,hidden:true});
    const statuses=['all','online','offline','active','inactive','stopped','expired','expiring_soon','pending_refill','no_pending_refill','has_freetime','has_static_ip','monthly_fup','overdue','owes_money','line_cancelled','top_daily','top_monthly'];
    const filters=form([select('status','Status',archived?[option('archived','Archived')]:statuses.map(v=>option(v,human(v))),{value:status}),select('line_type','Line type',['all','none','fiber','dsl'].map(v=>option(v,human(v))),{value:line})],{actions:[button('Filter',null,{type:'submit'})],onSubmit:values=>navigate(path+'?'+new URLSearchParams(values))});filters.classList.add('rf-user-filter-form');
    const definitions=[{key:'username',label:'User',filter:true,render:u=>el('a',{href:'#ref/users/edit/'+encodeURIComponent(u.id)},u.username)},{key:'name',label:'Customer',filter:true},{key:'mobile',label:'Mobile',filter:true},{key:'plan_name',label:'Service',filter:true},{key:'reseller_name',label:'Reseller',filter:true},{key:'online',label:'Online',filter:true,searchValue:u=>u.online?'Online':'Offline',render:u=>el('span',{class:`rf-status ${u.online?'is-success':''}`},u.online?'Online':'Offline')},{key:'valid_until',label:'Expiry date',filter:true,render:u=>date(u.valid_until)},'status','used_bytes','monthly_recorded_bytes','price_cents','framed_ip','mac_address','last_activity','uptime_seconds','created_at','address','building','switch_name','device','line_type','line_id','note'].map(c=>typeof c==='string'?{key:c,label:human(c.replace(/_cents$/,'')),filter:true,render:(u,v)=>/_bytes$/.test(c)?bytes(v):/_cents$/.test(c)?money(v,settings.billing_currency):/(_at|last_activity)$/.test(c)?date(v):shown(v)}:c);
    if(!archived)definitions.splice(6,0,...['download','upload'].map(direction=>({key:direction+'_bps',label:direction==='download'?'Download':'Upload',filter:true,align:'right',value:u=>trafficRateView(u,direction).value,searchValue:u=>trafficRateView(u,direction).text,render:u=>rateCells.render(u,direction)})));
    const chosen=new Set(['username','name','mobile','plan_name','reseller_name','online','valid_until','status','used_bytes']);
    if(status==='online'){chosen.add('download_bps');chosen.add('upload_bps');}
    const update=button('Edit selected',()=>{const batch=rows.filter(r=>selected.includes(r.id));if(batch.length>100){toast('Choose at most100 users for one batch.',true);return;}drafts.set('/users/update-bulk',{csv:[['id','revision','name','mobile','status'].join(','),...batch.map(r=>[r.id,r.revision,r.name,r.mobile,r.status].map(csvCell).join(','))].join('\r\n')});navigate('/users/update-bulk');},{disabled:true});
    const download=button('Download selected',()=>exportCsv(rows.filter(r=>selected.includes(r.id)),'selected-users'),{disabled:true});
    const selectionChanged=ids=>{selected=ids;selection.textContent=ids.length?`${ids.length} users selected`:'No users selected';update.disabled=download.disabled=!ids.length;};
    const syncLive=()=>{
      const enabled=!archived&&(status==='online'||chosen.has('download_bps')||chosen.has('upload_bps'));liveState.hidden=!enabled;
      if(!enabled){live?.stop();live=null;return;}if(live)return;
      live=createOnlineUsersPoller({initialRows:rows,startImmediately:true,loadTraffic:()=>request('/users/online-traffic',{timeoutMs:3000}),reloadRows:async()=>items(await request(endpoint,{timeoutMs:3000})),onRows:next=>{
        const stable=sameTrafficDirectory(rows,next),sortsRates=[...host.querySelectorAll('th[aria-sort]')].some(th=>th.getAttribute('aria-sort')!=='none'&&['Download','Upload'].includes(th.textContent.trim())),filtersRates=[...host.querySelectorAll('input[aria-label="Filter Download"],input[aria-label="Filter Upload"],input[aria-label="Search users"]')].some(input=>input.value.trim());
        rows=retainTrafficRows(rows,next);rateCells.update(rows);
        if(stable&&!sortsRates&&!filtersRates&&!repaintPending)return;
        const focus=document.activeElement;if(stable&&focus?.closest('.rf-pagination')&&currentTable?.contains(focus)){repaintPending=true;return;}
        const scroll=host.querySelector('.rf-table-scroll'),left=scroll?.scrollLeft??0,focusLabel=currentTable?.contains(focus)?focus?.getAttribute('aria-label'):null,focusHref=currentTable?.contains(focus)?focus?.closest('tr')?.querySelector('a[href]')?.getAttribute('href'):null,focusText=focus?.tagName==='BUTTON'?focus.textContent:null;
        currentTable?.setRows(rows);repaintPending=false;selectionChanged(currentTable?.getSelected()??[]);if(scroll)scroll.scrollLeft=left;
        const replacement=focusLabel?[...host.querySelectorAll('input,button,a')].find(node=>node.getAttribute('aria-label')===focusLabel):focusHref&&focusText?[...host.querySelectorAll('a[href]')].find(node=>node.getAttribute('href')===focusHref)?.closest('tr')?.querySelector('button'):null;if(replacement)replacement.focus({preventScroll:true});
      },onState:(value,context)=>{liveState.textContent=onlineTrafficStateLabel(value,context);},isActive:active,eligible:u=>!u.archived&&(line==='all'||u.line_type===line),onlineOnly:status==='online'});
    };
    const renderRows=()=>{selectionChanged([]);currentTable=recordTable(rows,[...definitions.filter(c=>chosen.has(c.key)),{key:'actions',label:'Actions',sortable:false,filter:false,render:u=>button('Actions',()=>userActions(u),{variant:'quiet'})}],{search:'Search users',selectable:!actor.read_only,onSelectionChange:selectionChanged,caption:'Subscribers'});replace(host,currentTable);syncLive();};
    const columns=el('details',{class:'rf-column-options'},el('summary',{},'Columns'),el('div',{class:'rf-column-options-list'},...definitions.map(c=>el('label',{},el('input',{type:'checkbox',checked:chosen.has(c.key),disabled:c.key==='username',onchange:event=>{event.target.checked?chosen.add(c.key):chosen.delete(c.key);renderRows();}}),c.label))));
    replace(main,heading(archived?'Archived Users':status==='online'?'Online Users':'Users',[liveState,button('Download',()=>exportCsv(rows,'users')),!actor.read_only?button('Add User',()=>navigate('/users/add'),{variant:'primary'}):null]),panel('Filters',filters),columns,!actor.read_only?el('div',{class:'rf-selection-toolbar'},selection,update,download):null,panel('',host));renderRows();
  }
  async function userDetail(main,id,requestedTab) {
    const data=await request('/users/'+encodeURIComponent(id)),u=data.user;
    const host=el('div',{class:'rf-user-tab-content'});let ticket=0,stopUserView=null;
    stopView=()=>{ticket++;stopUserView?.();};
    const show=async name=>{stopUserView?.();stopUserView=null;userTabs.set(id,name);const turn=++ticket;replace(host,message('Loading…'));try{let node;
      if(name==='overview')node=el('div',{class:'rf-user-overview'},panel('Account',details({name:u.name,username:u.username,service:u.plan_name,reseller:u.reseller_name||'Direct',status:u.status,online:u.online,expiry:u.valid_until?date(u.valid_until):'Unpaid',phone:u.mobile,email:u.email,created:date(u.created_at)})),panel('Usage & billing',details({daily_usage:bytes(u.used_bytes),bypass_usage:bytes(u.bypass_bytes),daily_allowance:bytes(u.quota_bytes),fup:u.fup,level:u.fup_level,unpaid_invoices:data.tabs.overview.invoices.pending,paid_invoices:data.tabs.overview.invoices.paid})),panel('Recent sessions',details(data.tabs.overview.sessions)));
      else if(name==='info'&&actor.read_only)node=panel('Info',details(Object.fromEntries(['name','username','email','mobile','address','region','building','line_type','line_id','tenant_name','tenant_phone','note'].map(k=>[k,u[k]]))));
      else if(name==='info'){const fields=(await userFields()).filter(f=>!['username','password','reseller_id'].includes(f.name));fields.splice(0,0,select('status','Status',[option('active','Active'),option('suspended','Stopped')]),text('password','New password',{type:'password',help:'Leave blank to keep the current password.',autocomplete:'new-password'}));node=editor('Info',fields.map(f=>actor.role!=='admin'&&['own_price','own_price_cents'].includes(f.name)?{...f,disabled:true}:f),{values:u,key:`user/${id}/info`,save:values=>{if(!values.password)delete values.password;if(actor.role!=='admin'){delete values.own_price;delete values.own_price_cents;}return request('/users/'+encodeURIComponent(id),{method:'PATCH',body:{...values,revision:data.revision}});}});}
      else if(name==='location')node=editor('Location',[number('latitude','Latitude',{min:-90,max:90,step:'any'}),number('longitude','Longitude',{min:-180,max:180,step:'any'}),text('address'),text('region'),text('building')],{values:u,key:`user/${id}/location`,save:values=>request('/users/'+encodeURIComponent(id),{method:'PATCH',body:{...values,revision:data.revision}})});
      else if(name==='invoices')node=panel('Invoices',recordTable(items(data.tabs.invoices),['number','plan_name','amount_cents','currency','status','created_at',{key:'actions',label:'Actions',render:r=>r.status==='pending'&&!actor.read_only?button('Record payment',()=>navigate('/billing?id='+encodeURIComponent(r.id)),{variant:'quiet'}):null}]));
      else if(name==='wallet')node=walletPanel(u,data.tabs.wallet);
      else if(name==='documents')node=await documentPanel(u,data.tabs.documents);
      else if(name==='logs')node=authenticationLogPanel(id,data.tabs.logs);
      else if(name==='quota'){
        const value=data.tabs.quota,content=el('div');let quotaTurn=0;const showQuota=async key=>{const sequence=++quotaTurn;try{if(key!=='hourly'){replace(content,details(value[key]));return;}replace(content,message('Loading hourly measurements…'));const hourly=await request(`/users/${encodeURIComponent(id)}/quota/hourly`);if(sequence===quotaTurn)replace(content,message(hourly.basis),recordTable(hourly.items,['hour_utc','chargeable_bytes','bypass_bytes'],{emptyText:'No hourly measurements recorded in the last31 days.'}));}catch(error){if(sequence===quotaTurn)replace(content,message(error.message,'error'));}};
        node=panel('Quota',tabs(['Daily','Monthly','Hourly'].map(label=>({label,value:label.toLowerCase()})),showQuota,{label:'Usage period'}),content);showQuota('daily');
      }else if(name==='live_graph'){const graph=liveGraphPanel(id);node=graph.node;if(turn===ticket){stopUserView=graph.dispose;graph.start();}}
      else {const value=data.tabs?.[name]??await request(`/users/${encodeURIComponent(id)}/${name}`);node=panel(human(name),details(value));}
      if(turn===ticket&&host.isConnected)replace(host,node);
    }catch(e){if(turn===ticket)replace(host,message(e.message,'error'));}};
    const names=['Overview','Info','Location','Documents','Quota','Live graph','Invoices','Wallet','Counters','Refills','Logs'];
    const selected=requestedTab||userTabs.get(id)||'overview',entries=names.map(label=>({label,value:label.toLowerCase().replace(' ','_')})),initial=entries.some(e=>e.value===selected)?selected:'overview';
    replace(main,heading(u.username,[button('Back to users',()=>navigate('/users')),!actor.read_only?button('Actions',()=>userActions(u)):null]),tabs(entries,show,{label:'User sections',value:initial}),host);await show(initial);
  }
  function liveGraphPanel(id) {
    const content=el('div'),state=el('p',{class:'rf-chart-status','aria-live':'polite'});let disposed=false,timer=null,busy=false;
    const load=async()=>{if(disposed||busy||document.hidden)return;busy=true;try{const value=await request(`/users/${encodeURIComponent(id)}/live-graph`);if(disposed)return;const chart=accountingChart(value.series),rate=v=>v==null?'Unknown':(v/1e6).toLocaleString(undefined,{maximumFractionDigits:3})+' Mbit/s';state.textContent=value.latest_observed_at?`${value.fresh?'Latest':'Stale'} observation: ${date(value.latest_observed_at)}`:'No accounting intervals have been recorded yet.';replace(content,message(value.basis),chart?el('div',{},el('div',{class:'rf-chart-legend'},el('span',{class:'is-download'},'Download'),el('span',{class:'is-upload'},'Upload')),chart):null,recordTable(value.series,[{key:'observed_at',label:'Observed',render:r=>date(r.observed_at)},{key:'download_bps',label:'Download',render:r=>rate(r.download_bps)},{key:'upload_bps',label:'Upload',render:r=>rate(r.upload_bps)},'input_bytes','output_bytes'],{caption:'Measured accounting intervals',emptyText:'Samples will appear after new RADIUS accounting updates.'}));}catch(error){if(!disposed)state.textContent=error.message;}finally{busy=false;}};
    return{node:panel({title:'Live graph',actions:[button('Refresh',()=>load())]},state,content),start(){load();timer=setInterval(load,10000);},dispose(){disposed=true;clearInterval(timer);}};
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
  async function userActions(row) {
    try {
      const data=await request('/users/'+encodeURIComponent(row.id)),user=data.user,base='/users/'+encodeURIComponent(user.id),entries=[];let d;
      const add=(label,fn,{disabled=false,reason=''}={})=>entries.push(button(label,()=>{d.close();Promise.resolve().then(fn).catch(error=>toast(error.message,true));},{variant:'quiet',disabled,title:reason||undefined}));
      const tab=name=>navigate('/users/edit/'+encodeURIComponent(user.id)+'?tab='+name);
      const execute=async(action,body={})=>{const result=await request(base+'/'+action,{method:'POST',body:{...body,request_id:crypto.randomUUID()}});toast(result.queued_sessions!=null?'Disconnect queued; check session delivery status':'Action recorded');refresh();return result;};
      const grant=(action,label,days=false)=>modalEditor(label,[...(days?[number('days','Days',{required:true,min:1,max:366})]:[]),text('reason','Reason',{required:true,type:'textarea'}),check('confirm_complimentary','Confirm this is a complimentary grant without a charge')],{save:values=>request(base+'/actions/'+action,{method:'POST',body:{...values,request_id:crypto.randomUUID()}})});
      add('Edit',()=>tab('info'));add('View User Sessions',()=>tab('live_graph'));add('Wallet',()=>tab('wallet'));add('Copy Details',async()=>{await navigator.clipboard.writeText(`${user.username}\n${user.name}\n${user.plan_name}\n${user.framed_ip||''}`);toast('User details copied');});
      if(!actor.read_only){
        add('Renew',async()=>{const quote=await request(base+'/renewal-quote');const invoice=await confirmPurchase(quote,()=>request(base+'/renew',{method:'POST',body:{request_id:crypto.randomUUID(),quote_token:quote.quote_token,expected_valid_until:quote.expected_valid_until??null}}),'renew');if(invoice.purchase?.payment_mode==='reseller_wallet'){toast('User renewed; reseller wallet debited');refresh();}else navigate('/billing?id='+encodeURIComponent(invoice.id));});
        add('Bind MAC',()=>modalEditor('Bind MAC',[text('mac_address','MAC address',{required:true,value:user.mac_address||'',help:'The NAS must include Calling-Station-Id in RADIUS requests. A changed binding reconnects active sessions.'})],{save:values=>request(base+'/actions/bind-mac',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})}));
        add('Reset Mac',()=>execute('actions/reset-mac'));
        add('In/active',async()=>{await request(base,{method:'PATCH',body:{revision:data.revision,status:user.status==='active'?'suspended':'active'}});refresh();});
        add('Disconnect',()=>execute('disconnect',{revision:data.revision}));
        add('Reset FUP',()=>grant('reset-fup','Reset daily FUP'),{disabled:actor.role!=='admin',reason:'Administrator approval is required for complimentary quota.'});
        add('Reset Monthly Quota',()=>grant('reset-monthly-quota','Reset monthly FUP'),{disabled:actor.role!=='admin',reason:'Administrator approval is required for complimentary quota.'});
        add('Change Service',()=>tab('info'));
        add('Refill',async()=>{const extra=await api('/plans/'+encodeURIComponent(user.plan_id)+'/extras'),packages=extra.settings.refills.filter(r=>r.enabled);if(!packages.length)throw Error('This service has no enabled refill packages');modalEditor('Refill',[select('refill_id','Refill package',packages.map(p=>option(p.id,`${p.name} · ${p.quota_mb} MB · ${money(p.price_cents,p.currency)}`)),{required:true})],{save:values=>request(base+'/refills',{method:'POST',body:{...values,request_id:crypto.randomUUID()}}),afterSave:invoice=>navigate('/billing?id='+encodeURIComponent(invoice.id))});});
        add('Add Days',()=>grant('add-days','Complimentary days',true),{disabled:actor.role!=='admin'});
        add('Add Overdue Days',()=>modalEditor('Add Overdue Days',[number('days','Additional days',{required:true,min:1,max:365}),text('current_deadline','Current invoice due after (days)',{readOnly:true,value:String(user.invoice_due_days),help:'Extends the payment deadline. Paid expiry and subscriber access remain unchanged.'})],{save:values=>{const due=Number(user.invoice_due_days||0)+values.days;if(due>365)throw Error('The total invoice due period cannot exceed365 days');return request(base,{method:'PATCH',body:{revision:data.revision,invoice_due_days:due}});}}));
        add('Rename',()=>modalEditor('Rename user',[text('username','Username',{required:true,value:user.username,help:'Disconnect the user first. Renaming requires an offline session.'})],{save:values=>request(base+'/actions/rename',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})}),{disabled:actor.role!=='admin'});
        add('Add On',()=>navigate('/addons/users?subscriber_id='+encodeURIComponent(user.id)));add('Rent Static',()=>navigate('/services/static-ip'));
        add('Stop Connection',async()=>{await request(base,{method:'PATCH',body:{revision:data.revision,status:'suspended'}});refresh();});
        add(user.archived_at?'Restore':'Delete',()=>user.archived_at?request(base+'/restore',{method:'POST',body:{revision:data.revision}}).then(refresh):modalEditor('Archive user',[text('reason','Reason',{required:true,help:'Billing history is kept. Restore the user from Archived Users.'})],{save:values=>request(base+'/archive',{method:'POST',body:{...values,revision:data.revision}}),afterSave:()=>navigate('/users/archived')}));
        if(canRunUserDiagnostics(actor)){add('Ping',()=>pingPanel(base,user));add('Torch',()=>torchPanel(user));}
        add('Punish',async()=>{const plans=await api('/plans');modalEditor('Restrict user speed',[select('profile_plan_id','Rate template',plans.map(p=>option(p.id,p.name)),{required:true,help:'Uses the selected service’s compatible rate profile. Billing, address assignment and measured usage are preserved.'}),text('reason','Reason',{required:true,type:'textarea',props:{minlength:3}})],{key:base+'/punish',save:values=>request(base+'/actions/punish',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})});},{disabled:actor.role!=='admin',reason:'An administrator must select a compatible rate template.'});
        add('Unpunish',()=>modalEditor('Restore normal speed',[text('reason','Reason',{required:true,type:'textarea',props:{minlength:3}})],{key:base+'/unpunish',save:values=>request(base+'/actions/unpunish',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})}),{disabled:actor.role!=='admin'||!data.punishment?.active,reason:data.punishment?.active?'Administrator access required.':'This user has no active speed restriction.'});
        add('Refund',()=>refundPanel(user,data),{disabled:actor.role!=='admin',reason:'Only an administrator can record a refund.'});
        add('Cancel Refill',()=>{const pending=items(data.tabs.refills).filter(i=>i.status==='pending');modalEditor('Cancel pending refill',[select('invoice_id','Pending refill',pending.map(i=>option(i.id,`${i.number} · ${money(i.amount_cents,i.currency)}`)),{required:true,help:'Cancels an unpaid refill invoice. Paid refills and granted quota cannot be cancelled here.'})],{key:base+'/cancel-refill',submitLabel:'Cancel refill',save:values=>request(base+'/actions/cancel-refill',{method:'POST',body:{...values,request_id:crypto.randomUUID()}})});},{disabled:!items(data.tabs.refills).some(i=>i.status==='pending'),reason:'There is no pending refill invoice.'});
      }
      d=dialog(user.username,el('div',{class:'rf-action-grid'},entries),{onClose:()=>d.remove()});document.body.append(d);d.showModal();
    }catch(error){toast(error.message,true);}
  }
  function confirmPurchase(quote,submit,action='add user') {
    return new Promise((resolve,reject)=>{
      let settled=false,inFlight=false,d;const paid=quote.payment_mode==='reseller_wallet',error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
      const review=el('div',{},details({price:money(quote.amount_cents,quote.currency),...(paid?{reseller:quote.reseller_name||quote.reseller_id,wallet_before:money(quote.wallet_before_cents,quote.currency),wallet_after:money(quote.wallet_after_cents,quote.currency)}:{}),billing_terms:quote.billing_terms}),message(paid?'Confirm this charge to the assigned reseller’s prepaid wallet.':'This direct account uses an unpaid invoice. Record a payment to activate its service.'),quote.can_purchase===false?message('The reseller wallet has insufficient funds. Add funds and request a new quote.','error'):null,error);
      const apply=button(paid?'Debit wallet & '+action:action==='renew'?'Create renewal invoice':'Add user',async()=>{
        inFlight=true;for(const control of d.querySelectorAll('button'))control.disabled=true;apply.setAttribute('aria-busy','true');error.hidden=true;
        try{const result=await submit();settled=true;d.close();resolve(result);}catch(e){error.textContent=e.message;if(e.pendingIntent&&intents.pending().some(p=>p.key===e.pendingIntent.key))error.append(button('Review recorded outcome',()=>reviewPending(e.pendingIntent),{variant:'quiet'}));error.hidden=false;}finally{inFlight=false;if(apply.isConnected){for(const control of d.querySelectorAll('button'))control.disabled=false;apply.disabled=quote.can_purchase===false;apply.removeAttribute('aria-busy');}}
      },{variant:'primary',disabled:quote.can_purchase===false});
      d=dialog('Confirm '+action,review,{actions:[button('Cancel',()=>d.close()),apply],onClose:()=>{d.remove();if(!settled)reject(Error('Purchase cancelled.'));}});d.addEventListener('cancel',event=>{if(inFlight)event.preventDefault();});document.body.append(d);d.showModal();
    });
  }
  function pingPanel(base,user) {
    const host=el('div',{},message('Probing the user’s current connection from the configured diagnostic source…'));let d;
    d=dialog('Ping '+user.username,host,{actions:[button('Close',()=>d.close())],onClose:()=>d.remove()});document.body.append(d);d.showModal();
    request(base+'/actions/ping',{method:'POST',body:{}}).then(value=>{if(!host.isConnected)return;replace(host,message(value.reachable===true?'Replies received':value.reachable===false?'No replies received':'Reachability could not be determined'),message(pingSourceHelp(value)),details({target:value.target,observed_at:value.observed_at,packets:value.packets,rtt_ms:value.rtt_ms}),value.source!=='nas_api'&&value.raw?el('pre',{class:'rf-probe-output'},value.raw):null);}).catch(error=>{if(host.isConnected)replace(host,message(error.message,'error'));});
  }
  function torchPanel(user) {
    const host=el('div'),result=el('div'),status=el('p',{class:'rf-chart-status',role:'status'});let d,controller;
    const run=button('Run Torch',()=>void controller.run(),{variant:'primary'});
    controller=createTorchController({request,subscriberId:user.id,allowed:canRunUserDiagnostics(actor),isActive:()=>host.isConnected,onChange:model=>{
      run.disabled=model.busy;run.textContent=model.busy?'Sampling…':'Run Torch';host.setAttribute('aria-busy',String(model.busy));
      status.textContent=model.busy?'Collecting one bounded sample from the NAS…':model.result?'Sample complete. Run Torch again only when you need another sample.':'Run Torch to collect one short sample. Nothing runs automatically.';
      const value=model.result;
      replace(result,model.error?message(model.error,'error'):null,value?el('p',{class:'rf-chart-status'},`NAS API · ${value.target} · ${date(value.at)}`):null,value?el('p',{class:'rf-chart-status'},`${value.packets.toLocaleString()} packets · ${value.sample_seconds.toLocaleString(undefined,{maximumFractionDigits:3})} seconds · ${value.packet_limit}-packet limit${value.limited?' reached':''}.`):null,value?recordTable(value.flows,[
        {key:'src',label:'Source',filter:false},{key:'dst',label:'Destination',filter:false},{key:'protocol',label:'Protocol',filter:false},
        {key:'ports',label:'Ports (src / dst)',filter:false,sortable:false,render:row=>`${row.src_port??'—'} / ${row.dst_port??'—'}`},
        {key:'upload_bps',label:'Upload',filter:false,align:'right',render:row=>formatTrafficRate(row.upload_bps)},
        {key:'download_bps',label:'Download',filter:false,align:'right',render:row=>formatTrafficRate(row.download_bps)},
        {key:'packets',label:'Packets',filter:false,align:'right'}
      ],{search:false,pagination:false,caption:'Sampled traffic flows',emptyText:'No packet headers were observed during this sample.'}):null);
    }});
    host.append(message(TORCH_HELP),status,result);status.textContent='Run Torch to collect one short sample. Nothing runs automatically.';
    d=dialog('Torch '+user.username,host,{actions:[button('Close',()=>d.close()),run],onClose:()=>{controller.destroy();d.remove();}});d.style.width='min(1100px, calc(100vw - 32px))';document.body.append(d);d.showModal();
  }
  function refundPanel(user,data) {
    const paid=items(data.tabs.invoices).filter(i=>i.status==='paid'&&i.amount_cents>0),base='/users/'+encodeURIComponent(user.id);
    if(!paid.length)throw Error('This user has no paid invoice to refund.');
    modalEditor('Choose payment to refund',[select('invoice_id','Paid invoice',paid.map(i=>option(i.id,`${i.number} · ${money(i.amount_cents,i.currency)}`)),{required:true})],{key:base+'/refund/choose',submitLabel:'Continue',success:null,save:async value=>paid.find(i=>i.id===value.invoice_id),afterSave:invoice=>{
      modalEditor('Record refund',[text('paid_total','Original payment',{value:money(invoice.amount_cents,invoice.currency),readOnly:true,help:'The server checks earlier returns before recording this receipt.'}),number('amount_cents',`Refund amount (${invoice.currency})`,{required:true,min:1,max:invoice.amount_cents}),number('confirm_amount_cents',`Confirm amount (${invoice.currency})`,{required:true,min:1,max:invoice.amount_cents}),select('method','Return method',[option('original_wallet','Credit the original paying wallet'),option('manual_cash','Record cash already returned outside this system')]),text('reference','Unique refund reference',{required:true,props:{minlength:3,maxlength:160}}),text('reason','Reason',{required:true,type:'textarea',props:{minlength:3,maxlength:1000}}),check('keep_service','Confirm service validity and quota grants will be retained')],{key:base+'/refund/'+invoice.id,submitLabel:'Record refund',success:'Refund receipt recorded',save:values=>{delete values.paid_total;return request(base+'/actions/refund',{method:'POST',body:{...values,invoice_id:invoice.id,request_id:crypto.randomUUID()}});}});
    }});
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
  async function bulkUsers(main,update=false) {
    let preview=null;const previewHost=el('div');
    const fields=[text('csv','CSV rows',{type:'textarea',rows:12,wide:true,required:true,help:update?'Header: id,revision,name,mobile,status. Only supplied supported fields change.':'Header: username,password,name,plan_id,reseller_id,mobile. Maximum100 rows.'})];
    replace(main,heading(update?'Update Bulk':'Add Bulk'),editor('Choose users',fields,{submitLabel:'Preview',save:async values=>{
      const rows=parseSubscriberCsv(values.csv);
      preview={mode:update?'update':'create',dry_run:true,rows};return request('/users/bulk',{method:'POST',body:preview});
    },afterSave:result=>{if(result.batch_quote_token)preview.batch_quote_token=result.batch_quote_token;replace(previewHost,panel('Preview',!update?message('Review every wallet charge below. Apply debits the assigned resellers’ wallets and creates the entire batch in one transaction.'):null,details(result),button(update?'Apply changes':'Confirm charges & add users',async e=>{await withBusy(e.currentTarget,async()=>{const result=await request('/users/bulk',{method:'POST',body:{...preview,dry_run:false,request_id:crypto.randomUUID()}});toast('Batch applied');replace(previewHost,panel('Result',details(result)));});},{variant:'primary'})));}}),previewHost);
  }
  async function report(main,path,title,query) {
    const [plans,resellers]=await Promise.all([api('/plans').catch(()=>[]),actor.role==='admin'?api('/resellers'):[]]);
    const fields=[text('from','Start date',{type:'date'}),text('to','End date',{type:'date'}),select('reseller_id','Reseller',[emptyOption('All resellers'),...resellers.map(r=>option(r.id,r.name))]),select('service_id','Service',[emptyOption('All services'),...plans.map(p=>option(p.id,p.name))]),...(path==='/reports/ip-audit'?[text('ip','IP address')]:[]),...(path==='/reports/heavy-users'?[number('above_percent','Above %')]:[])];
    const output=el('div');let lastRows=[];
    const load=async values=>{const params=new URLSearchParams(Object.entries(values).filter(([,v])=>v!==''&&v!=null));const value=await request(path+(params.size?'?'+params:''));lastRows=items(value);const cols=lastRows.length?Object.keys(lastRows[0]).filter(k=>!['secret','resource_snapshot','billing_terms','password_hash'].includes(k)).slice(0,16):['date','user','amount'];replace(output,value?.basis?message(value.basis):null,panel('',recordTable(lastRows,cols)));};
    replace(main,heading(title,[button('Download',()=>exportCsv(lastRows,title.toLowerCase().replace(/\W+/g,'-')))]),editor('Filters',fields,{values:Object.fromEntries(query),submitLabel:'Search',cancel:false,success:null,safeRead:true,save:load,afterSave:()=>{}}),output);await load(Object.fromEntries(query));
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
      if(path==='/'||path==='/overview'){const data=await request('/overview');if(token===generation)renderReferenceDashboard(main,data,{navigate,refresh});}
      else if(serviceRoutes[path]||/^\/services\/edit\//.test(path))await legacy(serviceRoutes[path]||'service-edit',main,/^\/services\/edit\//.test(path)?new URLSearchParams({id:decodeURIComponent(path.split('/').at(-1))}):query);
      else if(path==='/nases'){stopView=()=>nases.destroy();await nases.render(main,query);}
      else if(path==='/radius-logs'){stopView=()=>radiusLogs.destroy();await radiusLogs.render(main,query);}
      else if(path==='/updates')await legacy('updates',main,query);
      else if(path==='/billing')await legacy('invoices',main,query);
      else if(['/users','/users/archived'].includes(path))await userList(main,path,query);
      else if(path==='/users/add')replace(main,heading('Add User'),editor('New user',(await userFields()).filter(f=>actor.role==='admin'||!['own_price','own_price_cents'].includes(f.name)),{values:{line_type:'none'},submitLabel:'Review & add user',save:async values=>{const body={...values,reseller_id:actor.role==='admin'?values.reseller_id||null:actor.reseller_id},quote=await request('/user-purchase-quote',{method:'POST',body:{plan_id:body.plan_id,reseller_id:body.reseller_id,...(body.own_price?{own_price:true,own_price_cents:body.own_price_cents}:{})}});return confirmPurchase(quote,()=>request('/users',{method:'POST',body:{...body,quote_token:quote.quote_token,request_id:crypto.randomUUID()}}));},afterSave:value=>navigate('/users/edit/'+encodeURIComponent(value.user?.id||value.id))}));
      else if(/^\/users\/edit\//.test(path))await userDetail(main,decodeURIComponent(path.split('/').at(-1)),query.get('tab'));
      else if(path==='/users/add-bulk'||path==='/users/update-bulk')await bulkUsers(main,path.endsWith('update-bulk'));
      else if(path==='/users/locations'){const data=await request('/users/export');replace(main,heading('Users Locations'),panel('',recordTable(items(data).filter(u=>u.latitude!=null&&u.longitude!=null),['username','name','latitude','longitude','address','region','building'])));}
      else if(path==='/report')await generatedReports(main,query);
      else if(path.startsWith('/reports/')||path.startsWith('/transactions/')||path==='/audit/list'||/^\/users\/(fup-log|counter-fup-log|counter-statistics)$/.test(path)){
        const apiPath=path==='/audit/list'?'/audit':path==='/transactions/list'?'/transactions':path==='/transactions/admin-transfers'?'/money/transfers':path==='/reports/wallet-transactions'?'/reports/wallet':path;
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
      '/permissions/groups':{title:'Permission Groups',columns:['name','created_at'],description:'Supported view permissions are enforced for activated restricted accounts within one reseller. Write permissions do not grant a restricted account edit access.'},
      '/readonly-users/list':{title:'Readonly Users',columns:['name','username','phone','disabled','login_enabled'],description:'Activate each restricted account with a password and exactly one reseller scope. Account and permission changes are checked on every request.',actions:r=>button('Activate login',()=>modalEditor('Activate restricted login',[text('password','Password',{type:'password',required:true,autocomplete:'new-password',props:{minlength:12}}),select('reseller_id','Reseller scope',(r.reseller_ids||[]).map(id=>option(id,id)),{required:true})],{save:values=>request(`/readonly-users/${r.id}/activate`,{method:'POST',body:{...values,revision:r.revision}})}),{variant:'quiet'})},
      '/settings/domains':{title:'Domains',columns:['domain','reseller_id','logo_url'],description:'Domain and reseller branding records. DNS, TLS and virtual-host routing require server configuration.'}
    };
    if(resources[path])return resource(main,{path,fields:'schema',canDelete:true,...resources[path]});
    if(path==='/readonly-users/add'){const data=await request('/readonly-users/add');replace(main,heading('Add Readonly User'),message(data.reason),editor('Account definition',await schemaFields(data.schema),{save:values=>request('/readonly-users',{method:'POST',body:normalizeSchemaValues(values,data.schema)}),afterSave:()=>navigate('/readonly-users/list')}));return;}
    if(path==='/customers')return resource(main,{title:'Customers',path:'/customers',columns:['name','portal_login','mobile','landline','users','status','created_at'],fields:[text('name','Customer name',{required:true}),text('portal_login','Portal login'),text('password','Portal password',{type:'password',help:'Portal login becomes available when customer authentication is configured.'}),text('mobile'),text('landline'),select('status','Status',['active','disabled']),text('note','Note',{type:'textarea'})],canDelete:true});
    if(path.startsWith('/resellers/'))return resellerPage(main,path);
    if(path.startsWith('/money/'))return moneyPage(main,path);
    if(path==='/users/cancel-line')return cancellationPage(main);
    if(path.startsWith('/tickets/')||path.startsWith('/helpdesk/'))return ticketPage(main,path);
    if(path==='/notifications')return notificationPage(main);
    if(path==='/settings/preferences')return preferencePage(main,query);
    if(path==='/settings/two-factor-auth')return securityPage(main);
    if(path==='/settings/backups')return backupsPage(main);
    if(path==='/settings/network'){
      const data=await request(path),rows=data.interfaces.flatMap(n=>n.addresses.map(a=>({interface:n.name,...a})));
      replace(main,heading('Network'),panel('Current interfaces',data.interfaces_available===false?message('Interface details are unavailable under the server’s security restrictions.'):recordTable(rows,['interface','family','address','netmask','cidr','internal'])),panel('DNS',data.dns_available===false?message('DNS server details are temporarily unavailable.'):details({servers:data.dns_servers.join(', ')||'No DNS servers reported',observed:date(data.observed_at)})),message('Network configuration is read-only. Live address changes require a privileged network worker with timed rollback.'));
      return;
    }
    if(path==='/settings/change-bulk')return bulkUsers(main,true);
    if(path==='/settings/services') {stopView=renderReferenceSystemControls(main,{api,actor,toast,navigate});return;}
    if(path==='/account'||path==='/account/password')return accountPage(main,path.endsWith('/password'));
    if(path==='/load-balance/list-reports'){const data=await request('/load-balance/list-reports');replace(main,heading('LB Detection'),panel('Reports',message(data.reason),recordTable(items(data),['id','created_at','status','threshold','created_by','nas_ids'])));return;}
    if(path.startsWith('/settings/'))return systemPage(main,path);
    replace(main,heading('Page not found'),message('Choose a page from the navigation.'),button('Open dashboard',()=>navigate('/'),{variant:'primary'}));
  }

  function normalizeSchemaValues(values,schema) {
    const out={...values};for(const [key,spec]of Object.entries(schema)){if(!Object.hasOwn(out,key))continue;
      if((out[key]===''||out[key]===null)&&spec.nullable)out[key]=null;
      else if((out[key]===''||out[key]===null)&&['datetime','integer','number','id'].includes(spec.type))delete out[key];
      else if(['secret','sha256'].includes(spec.type)&&out[key]==='')delete out[key];
      else if(spec.type==='datetime'&&out[key])out[key]=new Date(out[key]).toISOString();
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
        if(spec.type==='permission_list')choices=(metadata.permission_keys||[]).map(v=>option(v,human(v)));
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
    const data=await request('/settings/preferences'),content=el('div');if(disposed||ticket!==generation)return;
    const canManageLive=actor.role==='admin'&&!actor.read_only;
    const show=async slug=>{const turn=++preferenceTurn;liveSettings?.destroy();liveSettings=null;try{
      if(slug==='live-traffic'&&canManageLive){liveSettings=createLiveTrafficSettings({request:api,element:el,button:(label,action)=>button(label,action,{variant:'quiet'}),panel,noteClass:'rf-chart-status',isActive:()=>!disposed&&turn===preferenceTurn&&ticket===generation&&main.isConnected});replace(content,liveSettings.element);await liveSettings.load();return;}
      const row=data.sections.find(s=>s.section===slug),schema=data.schema[slug],fields=await schemaFields(schema.fields);if(turn!==preferenceTurn)return;
      const activeCurrency=row.application==='billing_currency_only';
      const description=activeCurrency?'System currency applies to future billing. Existing invoices and payments retain their recorded currency. Exchange-rate and portal fields are saved configuration drafts.':row.application==='local_daily_snapshots'?'Records one daily observation at the configured local time. Missing days are not reconstructed. Retention is capped at366 days, including when0 is selected.':row.application==='local_ticket_cap_only'?'The open-ticket limit is enforced for local helpdesk tickets.':'These reference preferences are configuration drafts. They take effect only when their corresponding integration is available.';
      replace(content,message(description),editor(row.title,fields,{values:row.values,key:'preference/'+slug,submitLabel:activeCurrency||['local_ticket_cap_only','local_daily_snapshots'].includes(row.application)?'Save changes':'Save configuration draft',save:values=>request('/settings/preferences/'+slug,{method:'PATCH',body:{revision:row.revision,values:normalizeSchemaValues(values,schema.fields),...(activeCurrency?{billing_revision:row.billing_revision}:{})}})}));
      if(slug==='currency'||slug==='expiry'){
        const billing=await api('/billing-settings');if(turn!==preferenceTurn)return;
        const fields=slug==='currency'?[select('quota_bytes_per_mb','Quota unit',[option(1000000,'Decimal MB · 1,000,000 bytes'),option(1048576,'Binary MiB · 1,048,576 bytes')])]:[text('daily_reset_timezone','Daily reset timezone',{required:true,help:'Daily quotas reset at midnight in this IANA timezone.'})];
        content.append(editor(slug==='currency'?'Quota units':'Daily quota reset',fields,{values:billing,key:'global-billing/'+slug,save:values=>api('/billing-settings',{method:'PATCH',body:{revision:billing.revision,currency:billing.currency,quota_bytes_per_mb:values.quota_bytes_per_mb==null?billing.quota_bytes_per_mb:Number(values.quota_bytes_per_mb),daily_reset_timezone:values.daily_reset_timezone||billing.daily_reset_timezone}})}));
      }
    }catch(error){if(turn===preferenceTurn)replace(content,message(error.message,'error'));}};
    const initial=canManageLive&&query.get('tab')==='live-traffic'?'live-traffic':data.sections[0].section;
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
    const data=await request('/account');replace(main,heading(password?'Change password':'Edit profile'),editor(password?'Password':'Profile',password?[text('current_password','Current password',{type:'password',required:true,autocomplete:'current-password'}),text('new_password','New password',{type:'password',required:true,autocomplete:'new-password',props:{minlength:12}})]:[text('name','Name',{required:true}),text('email','Login',{required:true})],{values:password?{}:data,save:values=>request(password?'/account/password':'/account',{method:password?'POST':'PATCH',body:values}),afterSave:password?()=>location.reload():value=>{Object.assign(actor,value);refresh();}}));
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
    const [data,schedule]=await Promise.all([request('/settings/backups'),request('/settings/backups/schedule')]),content=el('div');
    const download=async row=>{const a=el('a',{href:`/api/reference/settings/backups/${row.id}/file`,download:row.filename});a.click();};
    const show=tab=>{
      if(tab==='Backups')replace(content,panel('Database snapshots',message(data.notice),recordTable(items(data),['created_at','application_version','state','size','schema_version','archived_at',{key:'actions',label:'Actions',render:r=>el('div',{class:'rf-row-actions'},button('Download',e=>withBusy(e.currentTarget,()=>download(r)),{disabled:!r.download_available}),r.state==='ready'?button(r.archived_at?'Restore to list':'Archive',e=>withBusy(e.currentTarget,async()=>{await request(`/settings/backups/${r.id}/${r.archived_at?'unarchive':'archive'}`,{method:'POST',body:{revision:r.revision}});refresh();}),{variant:'quiet'}):null)}])));
      else if(tab==='Settings')replace(content,panel('Backup runner',details({running:schedule.timer_installed,last_success:schedule.last_success_at?date(schedule.last_success_at):'No scheduled snapshot yet',last_error:schedule.last_error||'None'})),editor('Schedule',[check('enabled','Scheduled snapshots'),number('interval_hours','Interval (hours)',{min:1,max:24,required:true}),number('retention_days','Archive after (days)',{min:0,max:36500,help:'Zero keeps every snapshot in the active list. Archiving retains the physical backup file.'})],{values:schedule,save:values=>request('/settings/backups/schedule',{method:'PATCH',body:{...values,revision:schedule.revision}})}));
      else if(tab==='Import'){
        const output=el('div'),id='backup-upload-file',input=el('input',{id,type:'file',class:'rf-input',accept:'.sqlite,.sqlite3,.db',required:true});
        const submit=button('Validate upload',null,{variant:'primary',type:'submit',disabled:!data.capabilities.validate_upload});
        const f=el('form',{class:'rf-form'},el('div',{class:'rf-field rf-field--wide'},el('label',{for:id},'Database file'),input),el('div',{class:'rf-form-actions'},submit));
        f.addEventListener('submit',event=>{event.preventDefault();withBusy(submit,async()=>{const base64=await readFileBase64(input.files[0],data.capabilities.max_upload_bytes),result=await request('/settings/backups/validate-upload',{method:'POST',body:{base64}});replace(output,panel('Validation preview',details(result)));});});
        replace(content,panel('Import preview',message('Validate a standalone SQLite snapshot before an offline restore. Validation does not replace the live database.'),f),output);
      }else replace(content,panel(tab,message('This external backup destination has no connected adapter. Use local snapshots and verified downloads above.')));
    };
    const create=button('Create backup',e=>withBusy(e.currentTarget,async()=>{const result=await request('/settings/backups/create',{method:'POST',body:{request_id:crypto.randomUUID()}});toast(result.state==='ready'?'Database snapshot created and checked':`Database snapshot state: ${result.state}`,result.state==='failed');refresh();}),{variant:'primary',disabled:!data.capabilities.create});
    replace(main,heading('Database Backups',[create]),tabs(data.tabs,show,{label:'Backup sections'}),content);show('Backups');
  }
  async function resellerPage(main,path) {
    const data=await collection('/resellers'),rows=items(data),opts=[emptyOption('No parent'),...rows.map(r=>option(r.id,r.name))];
    const editing=path.startsWith('/resellers/edit/');
    const fields=[section('Login'),text('login','Username',{required:true}),text(editing?'new_password':'password','Password',{type:'password',required:!editing,autocomplete:'new-password',help:'Leave blank while editing to retain the current password.'}),section('Contact'),text('name','Name',{required:true}),text('phone'),text('contact_email','Email',{type:'email'}),text('address'),section('Account'),select('status','Status',['active','suspended']),select('parent_reseller_id','Parent reseller',opts)];
    if(path==='/resellers/add'){replace(main,heading('Add Reseller',[button('Back to resellers',()=>navigate('/resellers/list'))]),editor('Reseller',fields,{submitLabel:'Add Reseller',save:values=>request('/resellers',{method:'POST',body:values}),afterSave:()=>navigate('/resellers/list')}));return;}
    if(/^\/resellers\/edit\//.test(path)){const id=decodeURIComponent(path.split('/').at(-1)),row=await request('/resellers/'+encodeURIComponent(id));replace(main,heading('Edit Reseller'),editor('Account',fields,{values:row,save:values=>{if(!values.new_password)delete values.new_password;return request('/resellers/'+encodeURIComponent(id),{method:'PATCH',body:{...values,revision:row.revision}});} }));return;}
    replace(main,heading(path.endsWith('admin-list')?'List Admin Resellers':'List Resellers',[button('Download',()=>exportCsv(rows,'resellers')),button('Add Reseller',()=>navigate('/resellers/add'),{variant:'primary'})]),panel('',recordTable(rows.filter(r=>!path.endsWith('admin-list')||r.permission_group==='admin_reseller'),['name','login','parent_reseller_id','total_users','active_users','online_users','status',{key:'balance',label:'Balance',render:r=>shown(r.wallet)},{key:'actions',label:'Actions',render:r=>button('Edit',()=>navigate('/resellers/edit/'+encodeURIComponent(r.id)),{variant:'quiet'})}],{search:'Search resellers'})));
  }
  async function moneyPage(main,path) {
    if(path==='/money/pending') {
      const data=await collection('/money/transfers'),rows=items(data),host=el('div');
      const show=status=>replace(host,panel('',recordTable(rows.filter(r=>status==='all'||r.status===status),['requested_at','from_reseller_id','to_reseller_id','amount_cents','currency','method','payment_status','status','comment',{key:'actions',label:'Actions',render:r=>el('div',{class:'rf-row-actions'},...(r.status==='pending'&&actor.role==='admin'?['approve','reject'].map(action=>button(human(action),e=>withBusy(e.currentTarget,async()=>{await request(`/money/transfers/${r.id}/${action}`,{method:'POST',body:{revision:r.revision,request_id:crypto.randomUUID()}});refresh();}),{variant:action==='approve'?'primary':'quiet'})):[]),r.status==='approved'&&r.payment_status==='not_paid'&&actor.role==='admin'?button('Record paid',e=>withBusy(e.currentTarget,async()=>{await request(`/money/transfers/${r.id}/mark-paid`,{method:'POST',body:{revision:r.revision,request_id:crypto.randomUUID()}});refresh();})):null)}])));
      replace(main,heading('Pending Transfers'),message('Local reseller wallet ledger. A transfer credits the wallet after approval and payment are recorded.'),tabs(['All','Pending','Approved','Rejected'].map(x=>({label:x,value:x.toLowerCase()})),show,{label:'Transfer status'}),host);show('all');return;
    }
    const withdraw=path.endsWith('/withdraw'),resellers=actor.role==='admin'?items(await collection('/resellers')):[],fields=[...(actor.role==='admin'?[select('reseller_id','Reseller',[emptyOption('Choose reseller'),...resellers.map(r=>option(r.id,r.name))],{required:true})]:[]),number('amount_cents',`Amount (${settings.billing_currency} cents)`,{min:1,required:true}),number('confirm_amount_cents','Confirm amount (cents)',{min:1,required:true}),text('comment','Comment',{type:'textarea',wide:true}),...(!withdraw?[select('method','Money Transfer Method',['cash','western_union','whish','cheque','discount','maintenance'].map(v=>option(v,human(v)))),select('payment_status','Payment',[{value:'paid',label:'Paid',disabled:actor.role!=='admin'},option('not_paid','Not paid yet')])]:[])];
    replace(main,heading('Money Management'),message(withdraw?'Take money out of a reseller’s local balance.':'Add money to a reseller’s local balance. This records manual collection; it does not send money through an external provider.'),editor(withdraw?'Withdraw Money':'Transfer Money',fields,{values:{payment_status:actor.role==='admin'?'paid':'not_paid'},submitLabel:withdraw?'Withdraw money':'Add money',save:values=>{if(values.amount_cents!==values.confirm_amount_cents)throw Error('The amount and confirmation must match');const owner=values.reseller_id||actor.reseller_id;delete values.reseller_id;return request(withdraw?'/money/withdrawals':'/money/transfers',{method:'POST',body:{...values,[withdraw?'from_reseller_id':'to_reseller_id']:owner,currency:settings.billing_currency,request_id:crypto.randomUUID()}});},afterSave:()=>navigate('/money/pending')}));
  }
  async function cancellationPage(main) {
    const [data,users]=await Promise.all([request('/users/cancel-line'),request('/users?page_size=500')]);
    replace(main,heading('Cancel Line Requests',[button('New request',()=>modalEditor('Cancel line',[select('subscriber_id','User',items(users).map(u=>option(u.id,u.username)),{required:true}),text('reason','Reason',{type:'textarea',required:true})],{save:values=>{const {subscriber_id,...body}=values;return request(`/users/${encodeURIComponent(subscriber_id)}/line-requests`,{method:'POST',body});}}),{variant:'primary'})]),panel('',recordTable(items(data),['requested_at','username','reason','status','decided_at',{key:'actions',label:'Actions',render:r=>r.status==='pending'&&actor.role==='admin'?el('div',{class:'rf-row-actions'},...['approve','reject'].map(action=>button(human(action),e=>withBusy(e.currentTarget,async()=>{await request(`/line-requests/${r.id}/${action}`,{method:'POST',body:{revision:r.revision}});refresh();})))):null}])));
  }
  async function ticketPage(main,path) {
    const help=path.startsWith('/helpdesk/'),base=help?'/helpdesk/tickets':'/tickets',data=await request(path),rows=items(data),resellers=actor.role==='admin'?items(await collection('/resellers')):[];
    const fields=[text('title','Title',{required:true}),...(actor.role==='admin'?[select('reseller_id','Reseller',[emptyOption('Choose reseller'),...resellers.map(r=>option(r.id,r.name))])]:[]),select('priority','Priority',(data.priorities||['low','medium','high','critical']).map(v=>option(v,human(v)))),select('status','Status',(data.statuses||[]).map(v=>option(v,human(v)))),text('description','Description',{type:'textarea',wide:true,required:true})];
    const edit=row=>modalEditor(row?'Edit ticket':'New Ticket',fields.filter(f=>!row||f.name!=='reseller_id'),{values:{priority:'medium',status:'open',...row},save:values=>request(base+(row?'/'+row.id:''),{method:row?'PATCH':'POST',body:{...values,...(row?{revision:row.revision}:{})}})});
    const open=async row=>{const detail=await request(base+'/'+row.id);let d;
      const conversation=el('div',{},el('p',{},detail.description),details(detail.messages||[]),editor('Reply',[text('message','Message',{type:'textarea',required:true,wide:true})],{key:'reply/'+row.id,submitLabel:'Send reply',save:values=>request(base+'/'+row.id+'/messages',{method:'POST',body:{...values,revision:detail.revision}}),afterSave:()=>{d.close();refresh();}}));d=dialog(row.title,conversation,{onClose:()=>d.remove()});document.body.append(d);d.showModal();};
    const columns=['title','priority','status','reseller_id','assignee_id','created_at',{key:'actions',label:'Actions',render:r=>el('div',{class:'rf-row-actions'},button('Open',()=>open(r),{variant:'quiet'}),!actor.read_only?button('Edit',()=>edit(r),{variant:'quiet'}):null,help&&actor.role==='admin'&&!r.assignee_id?button('Claim',e=>withBusy(e.currentTarget,async()=>{await request(base+'/'+r.id+'/claim',{method:'POST',body:{revision:r.revision}});refresh();})):null)}];
    let body;
    if(path.endsWith('/board')) {
      const lanes=(data.statuses||[]).map(status=>{
        const cards=rows.filter(r=>r.status===status).map(r=>el('div',{class:'rf-ticket-card'},button(r.title,()=>open(r),{variant:'quiet'}),el('span',{class:'rf-status'},human(r.priority)),!actor.read_only?button('Edit',()=>edit(r),{variant:'quiet'}):null));
        return panel(human(status),cards);
      });
      body=el('div',{class:'rf-ticket-board'},lanes);
    } else body=panel('',recordTable(rows,columns,{search:'Search tickets'}));
    replace(main,heading(help?'Helpdesk':'Tickets',[!actor.read_only?button('New Ticket',()=>edit(),{variant:'primary'}):null]),path.endsWith('/dashboard')?details(data.counts):null,body);
  }
  async function notificationPage(main) {
    if(actor.role!=='admin'){
      const data=await request('/notifications/inbox');replace(main,heading('Notifications'),...items(data).map(row=>panel(row.name,el('p',{class:'rf-notification-body'},row.message),el('small',{},date(row.delivered_at)))));if(!items(data).length)main.append(panel('',message('There are no announcements in your inbox.')));return;
    }
    const data=await request('/notifications');
    await resource(main,{title:'Notifications',path:'/notifications',data,fields:'schema',columns:['name','status','expires_at','updated_at'],canDelete:true,description:'Deliver announcements to reseller inboxes in this dashboard. Email, SMS, WhatsApp and push require configured delivery providers.',actions:r=>el('div',{class:'rf-row-actions'},button('Preview',async()=>{const value=await request(`/notifications/${r.id}/preview`),d=dialog('Preview',details(value),{onClose:()=>d.remove()});document.body.append(d);d.showModal();},{variant:'quiet'}),button('Deliver in app',e=>withBusy(e.currentTarget,async()=>{const result=await request(`/notifications/${r.id}/deliver`,{method:'POST',body:{revision:r.revision,channel:'in_app'}});toast(`${result.delivered} local inbox deliveries recorded`);} ),{disabled:r.status!=='enabled'}))});
  }
  return {render,reviewPending,pendingActions:()=>intents.pending(),stopLiveView(){stopView?.();stopView=null;},dispose(){generation++;stopView?.();stopView=null;drafts.clear();userTabs.clear();intents.dispose();},get hasDrafts(){return drafts.size>0;}};
}
