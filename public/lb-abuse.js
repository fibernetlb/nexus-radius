import {referenceElement as el, referenceHeading as heading, referenceButton as button,
  referenceTabs as tabs, referencePanel as panel, referenceTable as table,
  referenceForm as form, referenceDialog as dialog} from './reference-layout.js';

const endpoint='/load-balance/abuse';
const casePath=row=>endpoint+'/'+encodeURIComponent(row.id);
const percent=value=>value==null?'—':Number(value).toLocaleString(undefined,{maximumFractionDigits:2})+'%';
const duration=n=>n+(n===1?' day':' days');
const statusNames={active:'Abuse',expired:'Expired',reset:'Reset'};
const right={align:'right',filter:false};

function usage(value){
  if(value==null)return '—';
  const [factor,unit]=value>=1e9?[1e9,'GB']:value>=1e6?[1e6,'MB']:value>=1e3?[1e3,'KB']:[1,'B'];
  return el('span',{title:value.toLocaleString()+' bytes'},(value/factor).toLocaleString(undefined,{maximumFractionDigits:3})+' '+unit);
}

function dailyUsage(main,request,row){
  const host=el('div',{'aria-live':'polite'});
  const popup=dialog('Daily usage · '+row.username,host,{onClose:()=>popup.remove()});
  main.append(popup);
  popup.showModal();
  async function load(){
    host.textContent='Loading daily usage…';
    try{
      const {items}=await request(casePath(row)+'/days');
      if(!popup.open)return;
      host.replaceChildren(table({caption:'Daily counted usage',rows:items,rowKey:r=>r.day,
        emptyText:'No daily records for this case.',columns:[
          {key:'day',label:'Day'}, {...right,key:'used_bytes',label:'Counted',render:r=>usage(r.used_bytes)},
          {...right,key:'quota_bytes',label:'FUP '+row.fup_level,render:r=>usage(r.quota_bytes)},
          {...right,key:'percent',label:'Used',render:r=>percent(r.percent)}
        ]}));
    }catch{
      if(popup.open)host.replaceChildren(el('p',{role:'alert',class:'rf-form-error'},'Unable to load daily usage.'),button('Retry',load));
    }
  }
  void load();
}

function settingsForm(submit){
  const integer=(name,label,min,max)=>({name,label,type:'number',min,max,step:1,required:true});
  const save=button('Save settings',null,{type:'submit',variant:'primary'});
  const zone=el('span',{class:'rf-field-help'});
  let levels=[];
  const fields=[
    {type:'checkbox',name:'enabled',label:'Enable abuse detection and peak limits',
      help:'Only counted traffic after activation qualifies. Turning this off suspends peak limits.'},
    {type:'select',name:'fup_level',label:'Daily FUP level',required:true,
      help:'Plans without this level are excluded.'},
    integer('threshold_percent','Daily FUP threshold (%)',1,10000),
    integer('consecutive_days','Consecutive days',1,365),
    {type:'section',label:'Peak hours'},
    {type:'time',name:'peak_start',label:'Start',step:60},
    {type:'time',name:'peak_end',label:'End (inclusive)',step:60},
    {...integer('download_kbps','Abuse download limit (Kbit/s)',64,1000000),required:false,wide:true,
      help:'Caps each download group during peak hours. Lower limits still apply.'}
  ];
  const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
  const node=form(fields,{actions:[zone,save],onSubmit:values=>{
    const level=Number(values.fup_level);
    if(values.enabled&&!levels.includes(level)){
      error.textContent='Select a FUP level available on at least one plan to enable detection.';
      error.hidden=false;
      return;
    }
    error.hidden=true;
    return submit({...values,fup_level:level});
  }});
  node.append(error);
  function required(){
    const enabled=node.controls.get('enabled').checked;
    for(const key of ['peak_start','peak_end','download_kbps'])node.controls.get(key).required=enabled;
  }
  node.controls.get('enabled').addEventListener('change',()=>{required();error.hidden=true;});
  node.controls.get('fup_level').addEventListener('change',()=>{error.hidden=true;});
  return {
    node,
    set(settings){
      const selected=settings.fup_level??1;
      levels=settings.available_levels;
      const choices=[...new Set([...levels,selected])].sort((a,b)=>a-b);
      node.controls.get('fup_level').replaceChildren(...choices.map(value=>
        el('option',{value},'FUP '+value+(levels.includes(value)?'':' · No matching plan'))));
      node.setValues({...settings,fup_level:String(selected)});
      error.hidden=true;
      zone.textContent='Time zone · '+settings.timezone;
      required();
    },
    lock(busy){
      save.disabled=busy;
      for(const input of node.controls.values())input.disabled=busy;
    }
  };
}

export async function showLbAbuse({main,actor,request,toast}){
  if(actor?.role!=='admin'||actor.read_only||actor.admin_view){
    main.replaceChildren(heading('LB Detection'),el('p',{class:'rf-message'},'Only full administrators can manage abuse detection.'));
    return;
  }
  let data=await request(endpoint);
  const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
  const summary=el('p',{class:'rf-message',style:{marginBottom:'14px'}});
  const picker=el('select',{class:'rf-input','aria-label':'Case status',onchange:updateRows},
    ...[['active','Active'],['reset','Reset'],['expired','Expired'],['all','All cases']].map(([value,label])=>el('option',{value},label)));
  picker.value='active';
  const refresh=button('Refresh',()=>reload(),{icon:'refresh'});
  const restore=button('Reload saved',()=>reload({replaceDraft:true}),
    {variant:'quiet',title:'Discard unsaved changes and load the latest rule'});
  let fmt;
  const date=value=>value?fmt.format(new Date(value)):'—';
  let revision,dirty=false,busy=false;
  const editor=settingsForm(values=>reload({path:endpoint+'/settings',body:{...values,revision},notice:'Abuse settings saved.'}));
  editor.node.addEventListener('input',()=>{dirty=true;});
  const list=table({caption:'Abuse cases',search:'Search abuse cases',emptyText:'No matching abuse cases.',columns:[
    {key:'username',label:'User',render:r=>el('strong',{},r.username)},
    {key:'status',label:'Status',value:r=>statusNames[r.status],
      render:(r,label)=>el('span',{class:'rf-status'+(r.status==='active'?' is-warning':'')},label)},
    {key:'fup_level',label:'FUP level',render:r=>'FUP '+r.fup_level},
    {key:'threshold_percent',label:'Rule',render:r=>percent(r.threshold_percent)+' · '+duration(r.consecutive_days)},
    {key:'first_day',label:'Qualifying days',render:r=>r.first_day===r.last_day?r.first_day:r.first_day+' – '+r.last_day},
    {key:'detected_at',label:'Detected',render:r=>date(r.detected_at)},
    {key:'valid_until',label:'Expiry',render:r=>date(r.valid_until)},
    {key:'peak_active',label:'Peak limit',render:r=>r.status==='active'&&r.peak_active?'Scheduled now':'—'},
    {key:'actions',label:'Actions',sortable:false,render:r=>el('div',{class:'rf-row-actions'},
      button('Daily usage',()=>dailyUsage(main,request,r),{variant:'quiet'}),
      r.status==='active'?button('Reset abuse',e=>reload({path:casePath(r)+'/reset',notice:'Abuse reset for '+r.username+'.',action:e.currentTarget}),
        {title:'Restore normal policy. A new streak can start tomorrow.'}):null)}
  ]});
  function updateRows(){
    list.setRows(data.items.filter(row=>picker.value==='all'||row.status===picker.value));
  }
  function paint(replaceDraft=false){
    const s=data.settings;
    fmt=new Intl.DateTimeFormat(undefined,{timeZone:s.timezone,dateStyle:'medium',timeStyle:'short',hourCycle:'h23'});
    summary.textContent=s.enabled
      ? percent(s.threshold_percent)+' of daily FUP '+s.fup_level+' for '+duration(s.consecutive_days)+' · '+s.download_kbps.toLocaleString()+' Kbit/s from '+s.peak_start+' to '+s.peak_end+' · '+s.timezone
      : 'Detection and peak limits are off. Configure the rule in Settings.';
    if(replaceDraft||!dirty){dirty=false;revision=s.revision;editor.set(s);}
    updateRows();
  }
  async function reload({path,body={},notice,action,replaceDraft=false}={}){
    if(busy)return;
    busy=true;refresh.disabled=restore.disabled=true;error.hidden=true;
    if(action)action.disabled=true;
    editor.lock(true);
    let committed=false;
    try{
      if(path){
        await request(path,{method:'POST',body});
        committed=true;
        if(path===endpoint+'/settings')dirty=false;
        toast?.(notice);
      }
      data=await request(endpoint);
      paint(replaceDraft);
    }catch(e){
      error.hidden=false;
      error.textContent=committed?'Change saved. Refresh the cases to see the latest status.':e.message||'Unable to update abuse detection.';
    }finally{
      busy=false;refresh.disabled=restore.disabled=false;
      if(action)action.disabled=committed;
      editor.lock(false);
    }
  }
  const cases=panel({title:'Subscribers',actions:[picker]},summary,list);
  const settings=panel({title:'Daily FUP rule',actions:[restore]},editor.node,
    el('p',{class:'rf-message',style:{marginTop:'12px'}},'Only counted traffic qualifies. Peak hours can cross midnight. The limit repeats until expiry or reset. After a reset, a new streak can start tomorrow.'));
  settings.hidden=true;
  const nav=tabs([{value:'cases',label:'Abuse cases',icon:'users'},{value:'settings',label:'Settings',icon:'settings'}],
    key=>{cases.hidden=refresh.hidden=key!=='cases';settings.hidden=key!=='settings';},{label:'LB Detection'});
  main.replaceChildren(heading('LB Detection',[refresh]),nav,error,cases,settings);
  paint();
}
