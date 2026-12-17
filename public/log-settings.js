import {referenceElement as el,referenceIcon as icon} from './reference-layout.js';

const endpoint='/security/log-settings';
const receiverStates={disabled:'Disabled',starting:'Starting',listening:'Listening',error:'Receiver error',demo:'Demo'};
const receiverIssues={
  port_in_use:'Another service is using this UDP port. Choose an available port.',
  bind_failed:'The receiver could not open this UDP port. Check permissions or choose another port.',
  storage_unavailable:'The receiver is waiting for log storage.'
};
const driveIssues={
  not_mounted:'Mount a dedicated local filesystem at the log path.',
  unsupported:'Use a separate local ext4, XFS or Btrfs volume.',
  unsafe_permissions:'The service account must own the directory with mode 0700 and have read and write access.',
  low_space:'Collection pauses until more than 2 GiB is free.',
  unavailable:'Unable to verify the dedicated log drive.'
};
const bounded=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const count=n=>bounded(n,0,Number.MAX_SAFE_INTEGER)?n.toLocaleString():'—';
const period=(n,unit)=>count(n)+' '+unit+(n===1?'':'s');
const utc=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?
  new Date(value).toISOString().slice(0,19).replace('T',' ')+' UTC':'—';
const badge=(text,tone='')=>el('span',{class:'rl-badge'+(tone?' rl-badge--'+tone:'')},text);
const button=(label,action,symbol)=>el('button',{type:'button',class:'rl-button',onclick:action},symbol?icon(symbol):null,label);
const line=(...items)=>el('div',{class:'ls-line'},items.map(item=>typeof item==='string'?el('span',{},item):item));
const field=(label,input,help)=>el('label',{class:'rl-field'},el('span',{},label),input,el('small',{},help));
const toggle=(label,input)=>el('label',{class:'ls-toggle'},input,label);
const statusTitle=(label,status)=>line(el('h2',{},label),status);
const section=(title,status,copy,controls,...extra)=>el('section',{class:'ls-section','aria-label':title},
  el('div',{class:'ls-copy'},statusTitle(title,status),copy),controls,extra);

function readSettings({syslog:s,destinations:d,radius:r}){
  if(!s||!d||!r||!Object.hasOwn(receiverStates,s.state)||typeof s.enabled!=='boolean'||
      !bounded(s.port,1,65535)||!bounded(s.revision,0,Number.MAX_SAFE_INTEGER)||!bounded(s.retention_days,1,365)||
      typeof d.enabled!=='boolean'||!bounded(d.retention_hours,1,168)||!bounded(d.port,1,65535))
    throw Error('Invalid log settings');
  return {enabled:s.enabled,port:s.port,retention_days:s.retention_days,
    destinations_enabled:d.enabled,destinations_hours:d.retention_hours,revision:s.revision};
}

function driveStatus(volume){
  const ready=volume?.ready===true;
  const path=value=>typeof value==='string'&&value.startsWith('/')&&value.length<=512&&!/[\p{Cc}\p{Cf}]/u.test(value);
  const capacity=bounded(volume?.total_bytes,1,Number.MAX_SAFE_INTEGER)&&bounded(volume.free_bytes,0,volume.total_bytes);
  const gib=n=>(n/2**30).toFixed(1)+' GiB';
  const reason=Object.hasOwn(driveIssues,volume?.reason)?driveIssues[volume.reason]:driveIssues.unavailable;
  return el('div',{class:'ls-drive'},
    line(icon('disk'),el('strong',{},'Dedicated log drive'),ready?badge('Ready','success'):badge('Not ready','warning'),
      path(volume?.path)?el('code',{},volume.path):null,path(volume?.device)?el('code',{},volume.device):null),
    capacity?line(el('meter',{min:0,max:volume.total_bytes,value:volume.free_bytes,'aria-label':'Free space'}),
      gib(volume.free_bytes)+' free of '+gib(volume.total_bytes)):null,
    ready?null:el('p',{class:'ls-warning'},reason,' PPPoE logs stay off the system disk.'));
}

export async function renderLogSettings(main,{api,actor,openLogs}){
  if(actor?.role!=='admin'||actor.read_only){
    main.replaceChildren(el('p',{role:'alert'},'Log settings require administrator access.'));
    return;
  }
  let saved=null,flowPort=null,busy=false,demo=false,blocked=false;
  const checkbox=name=>el('input',{type:'checkbox',name,onchange:edited});
  const numeric=(name,min,max)=>el('input',{class:'rl-input',type:'number',inputmode:'numeric',name,
    required:true,min,max,step:1,oninput:edited});
  const inputs={
    enabled:checkbox('enabled'),port:numeric('port',514,65535),retention_days:numeric('retention_days',1,365),
    destinations_enabled:checkbox('destinations_enabled'),destinations_hours:numeric('destinations_hours',1,168)
  };
  const receiver=el('span'),traffic=el('span'),radius=el('span');
  const receiverInfo=el('div',{class:'ls-info'}),trafficInfo=el('div',{class:'ls-info'}),radiusInfo=el('div',{class:'ls-info'});
  const drive=el('div',{class:'ls-storage'});
  const refresh=button('Refresh',()=>request(),'refresh');
  const logs=button('RADIUS Logs',()=>{
    if(!dirty()||window.confirm('Leave Log Settings and discard your unsaved changes?'))return openLogs();
  },'activity');
  const save=el('button',{type:'submit',class:'rl-button rl-button--primary'},'Save settings');
  const message=el('span',{role:'status'});
  const issue=el('div',{class:'rl-alert rl-alert--error',role:'alert',hidden:true});
  const conflict=el('div',{class:'rl-alert',role:'alert',hidden:true});
  const reload=button('Reload settings',()=>request());
  const discard=button('Use saved settings',()=>{write(saved);resolve();});
  const keep=button('Keep my edits',resolve);
  const sections=el('div',{class:'ls-body',hidden:true},
      section('PPPoE syslog',receiver,
        [el('p',{},'Forward connection events from each NAS to this server. Restrict UDP access to trusted NAS addresses.'),receiverInfo],
        el('div',{class:'ls-fields'},toggle('Enable receiver',inputs.enabled),
          field('UDP port',inputs.port,'514 or 1024–65535'),field('Retention (days)',inputs.retention_days,'1–365 days')),drive),
      section('NetFlow destinations',traffic,
        [el('p',{},'Store hourly totals per subscriber and destination IP in separate application storage (16 GiB limit). ',
          'This setting does not affect billing or quotas.'),trafficInfo],
        el('div',{class:'ls-fields'},toggle('Collect hourly totals',inputs.destinations_enabled),
          field('Retention (hours)',inputs.destinations_hours,'1–168 hours · default 24'))),
      section('RADIUS operational logs',radius,
        [el('p',{},'Authentication, accounting and service events. Retention is read-only.'),radiusInfo],
        logs));
  const form=el('form',{class:'rl-workarea',novalidate:true,'aria-label':'Log settings',onsubmit:submit},
    sections,issue,conflict,el('div',{class:'ls-footer'},message,save));
  const page=el('section',{class:'radius-logs log-settings','aria-label':'Log Settings'},
    el('div',{class:'rl-heading'},el('h1',{},'Log Settings'),refresh),form);
  main.replaceChildren(page);

  function read(){
    return Object.fromEntries(Object.entries(inputs).map(([name,input])=>
      [name,input.type==='checkbox'?input.checked:Number(input.value)]));
  }
  function dirty(){
    return saved&&Object.entries(read()).some(([name,value])=>saved[name]!==value);
  }
  function write(values,preserve={}){
    for(const [name,input] of Object.entries(inputs)){
      if(preserve[name])continue;
      if(input.type==='checkbox')input.checked=values[name];
      else input.value=String(values[name]);
      input.removeAttribute('aria-invalid');
    }
  }
  function paint(){
    form.setAttribute('aria-busy',String(busy));
    refresh.disabled=reload.disabled=discard.disabled=keep.disabled=logs.disabled=busy;
    for(const input of Object.values(inputs))input.disabled=busy||!saved||demo;
    save.disabled=busy||!!blocked||demo||!dirty();
  }
  function edited(event){
    event.target.removeAttribute('aria-invalid');
    issue.hidden=true;
    message.textContent=dirty()?'Unsaved changes':'';
    paint();
  }
  function resolve(){
    blocked=false;conflict.hidden=true;
    message.textContent=dirty()?'Unsaved changes':'';
    paint();
  }
  function showServerChange(){
    blocked='review';conflict.hidden=false;
    conflict.replaceChildren('Settings changed on the server. Your edits are still in the form.',
      el('p',{},'Saved PPPoE syslog '+(saved.enabled?'on':'off')+' · UDP '+saved.port+' · '+period(saved.retention_days,'day')+'. '+
        'Saved destination totals '+(saved.destinations_enabled?'on':'off')+' · '+period(saved.destinations_hours,'hour')+'.'),
      line(keep,discard));
  }
  function showStatus({syslog:s,destinations:d,radius:r}){
    const receiverError=s.state==='error';
    receiver.replaceChildren(badge(receiverStates[s.state],receiverError?'error':s.state==='listening'?'success':''));
    receiverInfo.replaceChildren(
      line('UDP '+s.port+' · Up to '+count(s.max_rows)+' events', 'Last received '+utc(s.last_received_at)),
      el('p',{},['received','accepted','rejected','dropped'].map(key=>count(s[key])+' '+key).join(' · ')+' since restart'),
      receiverError?el('p',{class:'ls-warning'},Object.hasOwn(receiverIssues,s.error_code)?
        receiverIssues[s.error_code]:'Check the receiver and refresh its status.'):'');
    drive.hidden=demo&&!s.volume;
    drive.replaceChildren(driveStatus(s.volume));
    traffic.replaceChildren(!d.enabled?badge('Disabled'):!d.available?badge('Unavailable','warning'):
      d.partial?badge('Partial coverage','warning'):badge('Enabled','success'));
    trafficInfo.replaceChildren(line('UDP '+d.port+' (read-only here)','Last valid flow batch '+utc(d.last_packet_at)),
      el('p',{},'Last write '+utc(d.last_flush_at)));
    radius.replaceChildren(r.available?badge('Available','success'):badge('Unavailable','warning'));
    radiusInfo.replaceChildren(line('Up to '+count(r.retention_days)+' days · Interim updates '+count(r.interim_retention_hours)+' hours',
      count(r.stored_events)+' stored · '+count(r.dropped_events)+' dropped'));
  }
  async function request(body,verifyStart=false){
    if(busy||page.isConnected===false)return;
    busy=true;paint();issue.hidden=true;
    message.textContent=body?'Saving…':saved?'Refreshing…':'Loading log settings…';
    try{
      const result=await api(endpoint,body?{method:'POST',body,timeoutMs:15000}:{timeoutMs:15000});
      if(page.isConnected===false)return;
      const next=readSettings(result);
      if(body&&(next.revision!==body.revision+1||Object.keys(inputs).some(key=>next[key]!==body[key])))
        throw Error('Unconfirmed log settings');
      const preserve=!body&&dirty()&&result.syslog.state!=='demo';
      // Refresh runtime status without rebasing a stale edit onto a new revision silently.
      const changed=preserve&&(blocked==='review'||Object.keys(next).some(key=>saved[key]!==next[key]));
      const draft=read();
      const touched=preserve?Object.fromEntries(Object.keys(draft).map(key=>[key,draft[key]!==saved[key]])):{};
      write(next,touched);
      saved=next;flowPort=result.destinations.port;demo=result.syslog.state==='demo';
      showStatus(result);sections.hidden=false;
      resolve();
      if(changed&&dirty())showServerChange();
      if(demo)message.textContent='Demo workspace · read only';
      else if(body||verifyStart)message.textContent='Settings saved.';
      // UDP binding completes after the save. Check once without polling or interrupting another draft.
      if(body&&result.syslog.state==='starting')setTimeout(()=>{
        if(saved===next&&!dirty())void request(null,true);
      },750);
    }catch(error){
      if(page.isConnected===false)return;
      message.textContent=dirty()?'Unsaved changes':'';
      if(body&&error.status!==400){
        blocked='reload';conflict.hidden=false;
        conflict.replaceChildren(error.status===409?'Settings changed on the server. Reload to compare with your edits.':
          'Save could not be confirmed. Reload to check the saved settings. Your edits will be kept.',reload);
      }else{
        issue.hidden=false;
        issue.textContent=body?'Check both retention periods and choose an available port outside RADIUS and NetFlow.':
          saved?'Refresh failed. The displayed status may be out of date.':'Could not load log settings. Select Refresh to try again.';
      }
    }finally{
      busy=false;paint();
    }
  }
  function invalid(input,text){
    input.setAttribute('aria-invalid','true');
    issue.hidden=false;issue.textContent=text;input.focus();
  }
  function submit(event){
    event.preventDefault();
    if(save.disabled||page.isConnected===false)return;
    const body={...read(),revision:saved.revision};
    if((body.port!==514&&!bounded(body.port,1024,65535))||[1645,1646,1812,1813,3799,flowPort].includes(body.port))
      return invalid(inputs.port,'Use UDP 514 or an available port from 1024 to 65535 outside RADIUS and NetFlow (UDP '+flowPort+').');
    if(!bounded(body.retention_days,1,365))
      return invalid(inputs.retention_days,'Enter a whole number from 1 to 365 days for PPPoE syslog.');
    if(!bounded(body.destinations_hours,1,168))
      return invalid(inputs.destinations_hours,'Enter a whole number from 1 to 168 hours for NetFlow destinations.');
    const reductions=[];
    if(body.retention_days<saved.retention_days)reductions.push('PPPoE syslog from '+period(saved.retention_days,'day')+' to '+period(body.retention_days,'day'));
    if(body.destinations_hours<saved.destinations_hours)reductions.push('NetFlow destinations from '+period(saved.destinations_hours,'hour')+' to '+period(body.destinations_hours,'hour'));
    if(reductions.length){
      if(!window.confirm('Reduce retention for '+reductions.join(' and ')+'?\n\nSaving may permanently delete older logs. This cannot be undone.'))return;
      body.confirm_retention_reduction=true;
    }
    return request(body);
  }
  await request();
}
