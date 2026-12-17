import {referenceElement as el,referenceIcon as icon} from './reference-layout.js';

const endpoint='/security/pppoe-syslog';
const kinds={
  connect:'Connected',disconnect:'Disconnected',auth_success:'Authentication passed',
  auth_failure:'Authentication failed',address:'IP address',accounting:'Accounting',
  policy:'Policy',warning:'Warning',other:'Other'
};
const reasons={
  credential_mismatch:'Password verification failed',unknown_user:'Unknown user',account_expired:'Account expired',
  duplicate_session:'Duplicate session',idle_timeout:'Idle timeout',session_timeout:'Session timeout',
  radius_timeout:'RADIUS timeout',peer_timeout:'Peer timeout',user_request:'User request',
  admin_reset:'Administrator reset',lost_carrier:'Lost carrier',peer_terminated:'Peer ended session',
  ip_pool_exhausted:'IP pool exhausted',access_rejected:'Access rejected',auth_failed:'Login failed',
  accounting_start:'Start',accounting_stop:'Stop',accounting_interim:'Interim update',
  fup:'Fair usage policy',coa:'Change of authorization',rate_limit:'Rate limit'
};
const severities=['Emergency','Alert','Critical','Error','Warning','Notice','Info','Debug'];
const states={listening:'Listening',disabled:'Disabled',starting:'Starting',demo:'Demo · read only',error:'Receiver error'};
const receiverErrors={
  port_in_use:'Another service is using this UDP port. Choose an available port.',
  bind_failed:'The receiver could not open this UDP port. Check permissions or choose another port.',
  storage_unavailable:'Event storage is unavailable. Check server storage before retrying.'
};
const portHelp='Use UDP 514 or an available port from 1024 to 65535 outside RADIUS and NetFlow.';
const driveMessages={
  not_mounted:'Waiting for a dedicated filesystem',
  unsupported:'Use a separate local ext4, XFS or Btrfs volume',
  unsafe_permissions:'The service needs private read and write access with mode 0700',
  low_space:'Collection paused. More than 2 GiB of free space is required',
  unavailable:'Unable to verify the log drive'
};
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const number=n=>integer(n)?n.toLocaleString():'—';
const text=value=>typeof value==='string'&&value.length<=256&&!/[\p{Cc}\p{Cf}]/u.test(value)?value:'';
const utc=value=>text(value)&&Number.isFinite(Date.parse(value))?new Date(value).toISOString().slice(0,19).replace('T',' '):'—';
const badge=(name,tone)=>el('span',{class:'rl-badge'+(tone?' rl-badge--'+tone:'')},name);
const field=(name,input)=>el('label',{class:'rl-field'},el('span',{},name),input);
const option=(value,name)=>el('option',{value},name);
function checkStatus(status){
  if(!status||!Object.hasOwn(states,status.state)||typeof status.enabled!=='boolean'||
    !integer(status.revision)||!integer(status.port)||status.port<1||status.port>65535||
    !Array.isArray(status.nases))throw Error('Invalid receiver status');
  return status;
}

// The API returns parsed metadata. Display only named fields and recognized
// codes, even if a future server adds message bodies or diagnostic details.
function eventRows(row,id,filterByUsername){
  if(!Object.hasOwn(kinds,row?.kind)||utc(row.received_at)==='—')throw Error('Invalid syslog event');
  const name=text(row.username),event=kinds[row.kind],time=utc(row.received_at);
  const tone=row.kind==='auth_failure'?'error':row.kind==='warning'?'warning':
    row.kind==='auth_success'||row.kind==='connect'?'success':'';
  const reason=Object.hasOwn(reasons,row.reason)?reasons[row.reason]:null;
  const severity=integer(row.severity)?severities[row.severity]:null;
  const details=[
    ['Reported by NAS (UTC)',utc(row.reported_at)],['Hostname',text(row.hostname)],
    ['Application',text(row.app)],['Facility',number(row.facility)],
    ['Session ID',text(row.session_id)],['Duration (seconds)',number(row.duration_seconds)],
    ['Subscriber download (bytes)',number(row.download_bytes)],['Subscriber upload (bytes)',number(row.upload_bytes)]
  ];
  const detail=el('tr',{class:'rl-detail-row',hidden:true,id},el('td',{colspan:7},
    el('dl',{class:'rl-detail-grid'},details.map(([label,value])=>el('div',{},el('dt',{},label),el('dd',{},value||'—'))))));
  const toggle=el('button',{type:'button',class:'rl-button rl-button--quiet rl-button--icon rl-row-toggle',
    'aria-controls':id,'aria-label':'Details for '+event+' at '+time+' UTC','aria-expanded':'false',
    onclick:()=>{detail.hidden=!detail.hidden;toggle.setAttribute('aria-expanded',String(!detail.hidden));}},icon('chevron'));
  const user=name?el('button',{type:'button',class:'ps-user','aria-label':'Filter by username '+name,
    onclick:()=>filterByUsername(name)},el('bdi',{dir:'auto'},name)):'—';
  return [el('tr',{},
    el('td',{class:'rl-toggle-column'},toggle),
    el('td',{class:'rl-time-column'},el('time',{datetime:row.received_at},time)),
    el('td',{},badge(event,tone),reason?el('small',{},reason):null),
    el('td',{class:'rl-person-column'},user,el('small',{class:'rl-client-mac'},text(row.mac_address))),
    el('td',{class:'rl-person-column'},text(row.framed_ip)||'—',el('small',{},text(row.interface))),
    el('td',{class:'rl-person-column'},el('strong',{},text(row.nas_name)||'—'),el('small',{},text(row.source_ip))),
    el('td',{},severity?severity+' ('+row.severity+')':'—')),detail];
}

export function createPppoeSyslog({api,active,control,id,tabId,query}){
  let status=null,loading=false,saving=false,conflict=false,timer=null;
  let filters=new URLSearchParams(),page=1,pages=1,loaded=false;
  for(const key of ['username','kind','nas_id','day']){
    const value=query.get(key);
    if(value)filters.set(key,value);
  }
  const refresh=control('Refresh',()=>load(),{symbol:'refresh','aria-label':'Refresh PPPoE syslog'});
  const enabled=el('input',{type:'checkbox',name:'enabled',onchange:edited});
  const port=el('input',{type:'number',name:'port',class:'rl-input',min:514,max:65535,required:true,
    inputmode:'numeric',oninput:edited});
  const save=control('Save settings',null,{type:'submit'});
  const settings=el('form',{class:'ps-settings','aria-label':'PPPoE syslog receiver',onsubmit:configure},
    el('label',{class:'ps-enable'},enabled,'Enable receiver'),field('UDP port',port),save);
  const state=el('div',{class:'ps-state',role:'status'});
  const stats=el('div',{class:'ps-stats'});
  const retention=el('span');
  const drive=el('span',{hidden:true});
  const receiverIssue=el('p',{class:'rl-alert rl-alert--error',role:'alert',hidden:true});
  const settingsIssue=el('div',{class:'rl-alert',role:'alert',hidden:true});
  const saved=el('span',{class:'rl-updated',role:'status'});
  const receiver=el('section',{class:'ps-receiver','aria-label':'Receiver status'},
    el('div',{class:'ps-summary'},state,stats),settings,
    el('div',{class:'ps-guide'},
      drive,
      el('span',{},'Forward PPPoE syslog from each NAS to this server. Restrict UDP to a trusted network. Only the source IP is matched to a configured NAS.'),
      el('span',{},'PPPoE logs show connection events. NetFlow measures traffic usage. ',retention),saved));

  const inputs={
    username:el('input',{class:'rl-input',name:'username',type:'search',placeholder:'Exact username',autocomplete:'off',maxlength:96}),
    nas_id:el('select',{class:'rl-input',name:'nas_id'},option('','All NASes')),
    kind:el('select',{class:'rl-input',name:'kind'},option('','All events'),Object.entries(kinds).map(([k,v])=>option(k,v))),
    day:el('input',{class:'rl-input',name:'day',type:'date'})
  };
  if(filters.has('nas_id'))inputs.nas_id.append(option(filters.get('nas_id'),'Selected NAS'));
  for(const [name,input]of Object.entries(inputs))input.value=filters.get(name)||'';
  const apply=control('Apply filters',null,{type:'submit',primary:true});
  const clear=control('Clear',()=>{
    for(const input of Object.values(inputs))input.value='';
    return load(1,new URLSearchParams());
  },{quiet:true});
  const filterForm=el('form',{class:'ps-filters','aria-label':'Filter PPPoE syslog',onsubmit:event=>{
    event.preventDefault();return applyFilters();
  }},field('Username',inputs.username),field('NAS',inputs.nas_id),field('Event',inputs.kind),
    field('Received on (UTC)',inputs.day),el('div',{class:'rl-actions'},apply,clear));
  function applyFilters(){
    const params=new URLSearchParams();
    for(const [name,input]of Object.entries(inputs))if(input.value)params.set(name,input.value);
    return load(1,params);
  }
  function filterByUsername(name){
    if(loading||saving)return;
    inputs.username.value=name;
    inputs.username.focus();
    return applyFilters();
  }
  const loadIssue=el('div',{class:'rl-alert rl-alert--error',role:'alert',hidden:true});
  const empty=el('div',{class:'rl-empty',role:'status'},el('strong',{},'Loading PPPoE syslog…'));
  const tbody=el('tbody');
  const table=el('div',{class:'rl-table-scroll',tabindex:0,hidden:true,'aria-label':'PPPoE events, scroll horizontally for all columns'},
    el('table',{class:'rl-table'},el('caption',{class:'rl-sr-only'},'PPPoE connection events'),
      el('thead',{},el('tr',{},['Details','Received (UTC)','Event','Username / MAC','IP / Interface','NAS / Source IP','Severity']
        .map((heading,index)=>el('th',{scope:'col'},index?heading:el('span',{class:'rl-sr-only'},heading))))),tbody));
  const previous=control('Previous',()=>load(page-1)),next=control('Next',()=>load(page+1));
  const total=el('span',{role:'status'}),pageLabel=el('span');
  const footer=el('div',{class:'rl-table-footer',hidden:true},total,
    el('nav',{class:'rl-pages','aria-label':'PPPoE event pages'},previous,pageLabel,next));
  const panel=el('div',{class:'pppoe-syslog',id,role:'tabpanel','aria-labelledby':tabId},
    receiver,receiverIssue,settingsIssue,filterForm,loadIssue,empty,table,footer);

  function dirty(){
    return status&&(status.enabled!==enabled.checked||status.port!==Number(port.value));
  }
  function edited(){
    saved.textContent='';
    if(!conflict)settingsIssue.hidden=true;
    paintControls();
  }
  function paintControls(){
    const busy=loading||saving;
    panel.setAttribute('aria-busy',String(busy));
    refresh.disabled=clear.disabled=apply.disabled=busy;
    enabled.disabled=port.disabled=busy||!status||status.state==='demo';
    save.disabled=port.disabled||conflict||(!dirty()&&status.state!=='error');
    previous.disabled=busy||page<=1;
    next.disabled=busy||page>=pages;
  }
  function showConflict(){
    conflict=true;
    settingsIssue.hidden=false;
    settingsIssue.replaceChildren('Receiver settings changed. Reload to discard your draft and review the current settings.',
      control('Reload settings',()=>load(page,filters,true),{quiet:true}));
  }
  function showStatus(value,resetDraft){
    const preserve=!resetDraft&&dirty();
    if(preserve&&value.revision!==status.revision)showConflict();
    status=value;
    if(!preserve){
      enabled.checked=value.enabled;port.value=String(value.port);
      settingsIssue.hidden=true;conflict=false;
    }
    const tone=value.state==='listening'?'success':value.state==='error'?'error':'';
    state.replaceChildren(badge(states[value.state],tone),el('span',{},'UDP '+value.port),
      value.last_received_at?'Last received '+utc(value.last_received_at)+' UTC':'');
    stats.textContent=['received','accepted','rejected','dropped'].map(key=>number(value[key])+' '+key).join(' · ')+' since restart';
    retention.textContent='Up to '+number(value.retention_days)+' days or '+number(value.max_rows)+' events.';
    const volume=value.volume;
    drive.hidden=!volume;
    if(volume){
      const label=volume.ready?'Ready':Object.hasOwn(driveMessages,volume.reason)?driveMessages[volume.reason]:driveMessages.unavailable;
      const free=integer(volume.free_bytes)?(volume.free_bytes/1073741824).toFixed(1)+' GiB free':'';
      drive.textContent=['Log drive',label,text(volume.device),text(volume.path),free].filter(Boolean).join(' · ');
    }
    receiverIssue.hidden=value.state!=='error';
    receiverIssue.textContent=Object.hasOwn(receiverErrors,value.error_code)?receiverErrors[value.error_code]:'The receiver is unavailable. Check its settings and try again.';
    const selected=inputs.nas_id.value;
    const options=value.nases.filter(n=>text(n?.id)).map(n=>option(n.id,text(n.name)+' · '+text(n.ip)));
    if(selected&&!options.some(n=>n.value===selected))options.push(option(selected,'Selected NAS'));
    inputs.nas_id.replaceChildren(option('','All NASes'),...options);
    inputs.nas_id.value=selected;
  }
  function showEmpty(){
    let title='Waiting for PPPoE events',guide='Check forwarding from the NAS, then select Refresh.';
    if(status.volume&&!status.volume.ready&&status.enabled){title='Waiting for log storage';guide='Logs will stay off the system disk. Collection starts when the dedicated volume is ready.';}
    else if(status.state==='error'){title='Receiver unavailable';guide='Check the receiver status above.';}
    else if(filters.size){title='No matching PPPoE events';guide='Clear the filters or try another UTC date.';}
    else if(status.state==='demo'){title='Demo workspace';guide='The demo does not receive UDP messages.';}
    else if(status.state==='disabled'){title='Receiver disabled';guide='Enable the receiver and save settings to collect new events.';}
    else if(status.state==='starting'){title='Receiver starting';guide='Select Refresh to check its status.';}
    else if(!status.nases.length)guide='Configure a NAS with its sending IP address before forwarding logs.';
    else if(status.rejected)guide='Check the NAS source IP and PPPoE log format, then select Refresh.';
    empty.replaceChildren(el('strong',{},title),guide);
  }
  async function load(target=page,params=filters,resetDraft=false){
    if(!active()||loading||saving||panel.hidden)return;
    clearTimeout(timer);loading=true;paintControls();
    const query=new URLSearchParams(params);query.set('page',String(target));
    try{
      const result=await api(endpoint+'?'+query,{timeoutMs:15000});
      if(!active())return;
      const {items,page_size:size,total:count}=result;
      if(!integer(result.page)||result.page<1||!integer(size)||size<1||size>100||!integer(count)||
         !Array.isArray(items)||items.length>size)throw Error('Invalid syslog page');
      const rows=items.flatMap((row,i)=>eventRows(row,id+'-detail-'+i,filterByUsername));
      showStatus(checkStatus(result.status),resetDraft);
      pages=Math.max(1,Math.ceil(count/size));
      if(result.page>pages&&pages<target){
        // Retention may have removed the last page since the previous read.
        loading=false;return await load(pages,params,resetDraft);
      }
      filters=params;page=result.page;
      tbody.replaceChildren(...rows);
      table.hidden=!items.length;empty.hidden=!!items.length;
      if(!items.length)showEmpty();
      footer.hidden=false;
      total.textContent=items.length?number((page-1)*size+1)+'–'+number((page-1)*size+items.length)+' of '+number(count):'0 events';
      pageLabel.textContent='Page '+page+' of '+pages;
      loadIssue.hidden=true;loaded=true;
    }catch(error){
      if(!active())return;
      if(!loaded)empty.hidden=true;
      loadIssue.hidden=false;
      loadIssue.replaceChildren(error.status===400?'Check the username, NAS, event and UTC date.':
        loaded?'Refresh failed. The previous results and receiver status may be out of date.':'PPPoE syslog could not be loaded.',
        control('Try again',()=>load(target,params,resetDraft),{quiet:true}));
    }finally{
      loading=false;if(active())paintControls();
    }
  }
  async function configure(event){
    event.preventDefault();
    if(!active()||panel.hidden||save.disabled)return;
    const value=Number(port.value);
    if(!Number.isInteger(value)||(value!==514&&(value<1024||value>65535))||[1645,1646,1812,1813,3799].includes(value)){
      settingsIssue.textContent=portHelp;settingsIssue.hidden=false;port.focus();return;
    }
    clearTimeout(timer);saving=true;paintControls();settingsIssue.hidden=true;saved.textContent='Saving…';
    try{
      const result=await api(endpoint,{method:'POST',body:{enabled:enabled.checked,port:value,revision:status.revision},timeoutMs:15000});
      if(!active())return;
      showStatus(checkStatus(result.status),true);
      if(!empty.hidden)showEmpty();
      saved.textContent='Settings saved.';
      if(status.state==='starting')timer=setTimeout(()=>void load(),750);
    }catch(error){
      if(!active())return;
      saved.textContent='';
      if(error.status===409)showConflict();
      else{
        settingsIssue.hidden=false;
        settingsIssue.textContent=error.status===400?portHelp:'Save could not be confirmed. Refresh to check the receiver before trying again.';
      }
    }finally{
      saving=false;if(active())paintControls();
    }
  }
  paintControls();
  return {panel,refresh,load,destroy:()=>clearTimeout(timer)};
}
