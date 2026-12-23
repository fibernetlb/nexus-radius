import {quotaAmounts,quotaCandles,trafficDateHint} from './quota-candles.js';
import {priceRate} from './lb-cost.js';
import {referenceElement as el, referenceIcon, referenceHeading as heading, referenceButton as button,
  referencePanel as panel, referenceTable as table,
  referenceForm as form, referenceDialog as dialog} from './reference-layout.js';

const endpoint='/load-balance/abuse';
const casePath=row=>endpoint+'/'+encodeURIComponent(row.id);
const percent=value=>value==null?'—':Number(value).toLocaleString(undefined,{maximumFractionDigits:2})+'%';
const duration=n=>n+(n===1?' day':' days');
const statusNames={active:'Abuse',expired:'Expired',reset:'Reset'};
const right={align:'right',filter:false};

function usage(value,showBytes=true){
  if(value==null)return '—';
  const [factor,unit]=value>=1e9?[1e9,'GB']:value>=1e6?[1e6,'MB']:value>=1e3?[1e3,'KB']:[1,'B'];
  return el('span',{title:showBytes?value.toLocaleString()+' bytes':null},(value/factor).toLocaleString(undefined,{maximumFractionDigits:3})+' '+unit);
}

export function trafficSheet(row,rows,parts,summary){
  const gb=n=>n==null?null:n/1e9;
  const identity=[['Username',row.username],['Customer name',row.customer_name||'-'],
    ['Service',row.service_name||'-'],['Reseller name',row.reseller_name||'Unassigned']];
  const peak=row.peak_hours;
  const hours=peak?peak.start+' - '+peak.end+' ('+peak.timezone+')'+(peak.enabled?'':' - Disabled'):'Not configured';
  const rule=[['FUP level','FUP '+row.fup_level],['Threshold',row.threshold_percent+'%'],
    ['Consecutive days',String(row.consecutive_days)],['Current peak hours',hours]];
  return {name:'Daily traffic',identity,rule,trafficDays:rows.length,amounts:true,fullPrecision:true,percentages:[parts.length+2],
    widths:[22,...parts.map(([,label])=>Math.max(18,label.length+10)),20,18,32],
    rows:[['Day',...parts.map(([,label])=>label+' (GB)'),'FUP '+row.fup_level+' (GB)','Case %','Username'],
      ...[...rows].sort((a,b)=>a.day.localeCompare(b.day)).map(r=>[r.day,...parts.map(([key])=>gb(r[key])),gb(r.quota_bytes),r.percent==null?null:r.percent/100,row.username]),
      ...summary.map(([label,...values])=>[label,...values.map(gb)])]};
}

export function trafficDatesSheet(matches){
  return {name:'Maximum and minimum dates',amounts:true,fullPrecision:true,widths:[30,20,22,22],
    rows:[['Traffic category','Statistic','Value (GB)','Date'],
      ...matches.flatMap(({label,name,value,dates})=>dates.map(day=>[label,name,value/1e9,day]))]};
}

// Render the configured PNG and Unicode name locally for both document formats.
async function reportBrand(){
  const {dashboardLogo:logo,dashboardName}=document.documentElement.dataset;
  const name=dashboardName?.trim()||'Nexus RADIUS';
  const canvas=document.createElement('canvas');
  canvas.width=1440;canvas.height=192;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#fff';ctx.fillRect(0,0,1440,192);
  let x=12;
  if(logo?.startsWith('data:image/png;base64,')){
    const image=new Image();
    image.src=logo;
    await image.decode();
    const scale=Math.min(420/image.naturalWidth,168/image.naturalHeight);
    const w=image.naturalWidth*scale,h=image.naturalHeight*scale;
    ctx.drawImage(image,x,(192-h)/2,w,h);
    x+=w+32;
  }
  ctx.font='bold 62px Arial, sans-serif';
  ctx.textBaseline='middle';ctx.textAlign='left';ctx.fillStyle='#182330';
  ctx.fillText(name,x,96,1428-x);
  const bytes=Uint8Array.from(atob(canvas.toDataURL('image/jpeg',0.96).split(',')[1]),c=>c.charCodeAt(0));
  return {name,bytes};
}

function dailyUsage(main,request,row,qualifying=false){
  const host=el('div',{'aria-live':'polite'});
  const popup=dialog('Daily usage · '+row.username,host,{className:'rf-dialog--wide',onClose:()=>popup.remove()});
  main.append(popup);
  popup.showModal();
  async function load(){
    host.textContent='Loading daily usage…';
    try{
      const {items,recent=[],subscriber,peak_hours}=await request(casePath(row)+'/days');
      if(!popup.open)return;
      const days=new Map(recent.map(r=>[r.day,r]));
      for(const item of items)days.set(item.day,{...days.get(item.day),...item});
      const dates=[...days.keys()].sort();
      const start=el('input',{type:'date',class:'rf-input',value:qualifying?row.first_day:dates[0],onchange:render});
      const end=el('input',{type:'date',class:'rf-input',value:qualifying?row.last_day:dates.at(-1),onchange:render});
      const results=el('div'),error=el('div',{role:'alert',class:'rf-form-error'});
      let report,busy=false;
      const download=button('Export Excel',async()=>{
        if(!report||busy)return;
        const {sheet,matches,filename}=report;
        busy=download.disabled=true;error.textContent='';
        try{
          const {downloadWorkbook}=await import('./accounting-xlsx.js');
          const brand=await reportBrand();
          const identity=[...sheet.identity,...sheet.rule];
          await downloadWorkbook([{...sheet,brand,identity},{...trafficDatesSheet(matches),brand,identity}],filename);
        }catch{error.textContent='Excel export failed. Please try again.';}
        finally{busy=false;download.disabled=!report;}
      },{variant:'primary',icon:'download'});
      const pdf=button('Export PDF',async()=>{
        if(!report||pdf.disabled)return;
        const {sheet,matches,filename}=report;
        pdf.disabled=true;error.textContent='';
        try{
          const {trafficPdf}=await import('./lb-traffic-pdf.js');
          const url=URL.createObjectURL(new Blob([trafficPdf(sheet,matches,await reportBrand())],{type:'application/pdf'}));
          const link=el('a',{href:url,download:filename.replace(/xlsx$/,'pdf')});
          document.body.append(link);
          try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);}
        }catch{error.textContent='PDF export failed. Please try again.';}
        finally{pdf.disabled=!report;}
      },{icon:'download'});
      host.replaceChildren(el('div',{class:'lb-day-range'},el('label',{},'From',start),el('label',{},'Through',end),
        button('Qualifying days',()=>{start.value=row.first_day;end.value=row.last_day;render();}),download,pdf),error,
        el('p',{class:'rf-message'},'Traffic covers each full recorded day. FUP % uses the saved case reading. A dash means the breakdown is unavailable.'),results);
      function render(){
        report=null;pdf.disabled=download.disabled=true;error.textContent='';
        const a=Date.parse(start.value),b=Date.parse(end.value);
        if(!(a<=b)||b-a>365*86400000){results.textContent='Select a valid range of up to 366 days.';return;}
        const rows=[];
        for(let time=b;time>=a;time-=86400000){
          const day=new Date(time).toISOString().slice(0,10);
          const reading=days.get(day)||{day};
          const record={...reading,chargeable_bytes:reading.chargeable_bytes??reading.used_bytes};
          rows.push({...record,...quotaAmounts(record)});
        }
        const graph=quotaCandles(rows,'daily');
        const parts=[['total','Total'],['free','Free'],['charged','Counted'],['bypass','Bypass']];
        if(rows.some(r=>r.legacy>0))parts.push(['legacy','Unsplit free + bypass']);
        const coverage=[],averages=[],maxima=[],minima=[],matches=[];
        const summary=[['Total'],['Daily average'],['Maximum'],['Minimum']];
        const totals=parts.map(([key,label])=>{
          const known=rows.filter(r=>r[key]!=null);
          if(known.length<rows.length)coverage.push(label+' '+known.length+'/'+rows.length);
          const sum=known.reduce((n,r)=>n+r[key],0);
          function extreme(name,value){
            if(!known.length)return el('td',{},'\u2014');
            const dates=known.filter(r=>r[key]===value).map(r=>r.day).sort();
            matches.push({label,name,value,dates});
            const heading=name+' '+label.toLowerCase();
            const link=el('button',{type:'button',class:'lb-traffic-date',onclick:()=>{
              if(dates.length<=4)return;
              const all=dialog(heading+' - '+row.username,el('div',{},usage(value),el('ul',{},dates.map(day=>el('li',{},day)))),
                {onClose:()=>all.remove()});
              popup.append(all);all.showModal();
            }},usage(value,false));
            return el('td',{},trafficDateHint(link,heading,dates));
          }
          const values=known.map(r=>r[key]);
          const minimum=values.length?Math.min(...values):null,maximum=values.length?Math.max(...values):null;
          const average=values.length?sum/values.length:null;
          [values.length?sum:null,average,maximum,minimum].forEach((value,i)=>summary[i].push(value));
          minima.push(extreme('Minimum',minimum));
          maxima.push(extreme('Maximum',maximum));
          averages.push(el('td',{},known.length?usage(average):'\u2014'));
          return el('td',{},known.length?usage(sum):'\u2014');
        });
        const name=String(subscriber?.username||row.username).replace(/[^a-zA-Z0-9_.-]/g,'_').slice(0,64);
        report={matches,sheet:trafficSheet({...row,...subscriber,peak_hours},rows,parts,summary),filename:'Traffic-'+name+'-'+start.value+'-to-'+end.value+'.xlsx'};
        download.disabled=busy;pdf.disabled=false;
        const footer=el('tfoot',{class:'lb-range-total'},el('tr',{},
          el('th',{scope:'row'},'Total'),...totals,el('td',{colspan:2},rows.length===1?'1 day':rows.length+' days')),
          el('tr',{},el('th',{scope:'row'},'Daily average'),...averages,el('td',{colspan:2})),
          el('tr',{},el('th',{scope:'row'},'Maximum'),...maxima,el('td',{colspan:2})),
          el('tr',{},el('th',{scope:'row'},'Minimum'),...minima,el('td',{colspan:2})));
        results.replaceChildren(...(graph?[graph]:[]),...(coverage.length?[el('p',{class:'rf-message'},
          'All summaries use only recorded days for each column. Days with data: '+coverage.join(', ')+'.')]:[]),table({caption:'Daily traffic',footer,rows,rowKey:r=>r.day,
        emptyText:'No daily records for this case.',columns:[
          {key:'day',label:'Day'}, ...parts.map(([key,label])=>({...right,key,label,
            render:r=>key==='charged'&&r.charged==null?'No record':usage(r[key])})),
          {...right,key:'quota_bytes',label:'FUP '+row.fup_level,render:r=>usage(r.quota_bytes)},
          {...right,key:'percent',label:'Case %',render:r=>percent(r.percent)}
        ]}));
      }
      render();
    }catch{
      if(popup.open)host.replaceChildren(el('p',{role:'alert',class:'rf-form-error'},'Unable to load daily usage.'),button('Retry',load));
    }
  }
  void load();
}

function settingsForm(submit,perService){
  const integer=(name,label,min,max)=>({name,label,type:'number',min,max,step:1,required:true});
  const save=button('Save settings',null,{type:'submit',variant:'primary'});
  const zone=el('span',{class:'rf-field-help'});
  let levels=[],serviceRows=[],costs=new Map();
  const fields=[
    {type:'checkbox',name:'enabled',label:'Enable abuse detection and peak limits',
      help:'Saving an enabled rule immediately checks completed days through yesterday, including earlier usage. Only counted traffic qualifies. Turning this off suspends peak limits.'},
    {type:'select',name:'fup_level',label:'Daily FUP level',required:true,
      help:'Plans without this level are excluded.'},
    integer('threshold_percent','Daily FUP threshold (%)',1,10000),
    integer('consecutive_days','Consecutive days',1,365),
    {type:'section',label:'Peak hours'},
    {type:'time',name:'peak_start',label:'Start',step:60},
    {type:'time',name:'peak_end',label:'End (inclusive)',step:60},
  ];
  const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
  const node=form(perService?[]:fields,{actions:[zone,save],onSubmit:values=>{
    const level=Number(values.fup_level);
    if(values.enabled&&!levels.includes(level)){
      error.textContent='Select a FUP level available on at least one plan to enable detection.';
      error.hidden=false;
      return;
    }
    const services={};
    for(const row of serviceRows){
      if(!row.custom.checked)continue;
      if(!row.service.available_levels.length){
        error.textContent='No daily FUP level is configured for '+row.service.name+'. Add a level to that service.';
        error.hidden=false;row.custom.focus();return;
      }
      services[row.service.id]={fup_level:Number(row.level.value),threshold_percent:Number(row.threshold.value),
        consecutive_days:Number(row.days.value),peak_start:row.start.value,peak_end:row.end.value};
    }
    error.hidden=true;
    const group_costs=Object.fromEntries([...costs].filter(([,input])=>input.value!=='').map(([id,input])=>[id,Math.round(Number(input.value)*10000)]));
    const group_limits=Object.fromEntries(serviceRows.map(row=>[row.service.id,
      Object.fromEntries([...row.groupSpeeds].filter(([,field])=>field.value!=='').map(([id,field])=>[id,Number(field.value)]))]));
    if(perService)return submit({service_only:true,services,group_costs,group_limits});
    return submit({...values,fup_level:level,group_costs,group_limits,services});
  }});
  node.append(error);
  const serviceSection=el('section',{class:'lb-service-limits'},
    el('div',{class:'lb-service-limits-heading'},el('div',{},el('p',{},'Only checked services use detection and peak limits. Enter USD per Mbps to divide each service price by that cost. Leave cost blank for manual Kbit/s or leave a speed blank for no extra limit. Saving replaces previous abuse caps. The lower of the active service or FUP total and the abuse rate wins for each group. Item and per-flow speeds stay unchanged.'))));
  const serviceScroll=el('div',{class:'lb-service-scroll'}),serviceTable=el('table',{class:'rf-table lb-service-table'}),serviceHead=el('thead'),serviceBody=el('tbody');
  serviceTable.append(serviceHead,serviceBody);
  serviceScroll.append(serviceTable);serviceSection.append(serviceScroll);node.append(serviceSection);
  const input=(type,props={})=>el('input',{type,class:'rf-input lb-service-input',...props});
  const quantity=(unit,...values)=>el('span',{class:'lb-quantity'},...values,el('small',{class:'lb-unit'},unit));
  function preview(row){
    for(const [id,field] of row.groupSpeeds){
      const rate=priceRate(row.service,Math.round(Number(costs.get(id).value)*10000));
      const output=row.outputs.get(id);
      field.hidden=rate!==null;
      field.disabled=rate!==null;
      field.required=false;
      output.hidden=rate===null;
      output.textContent=rate===null?'':String(rate);
    }
  }
  const refreshRates=()=>serviceRows.forEach(preview);
  const updateRow=row=>{
    const custom=row.custom.checked;
    for(const field of [row.level,row.threshold,row.days,row.start,row.end]){
      field.disabled=!custom;field.required=custom;
    }
    preview(row);
  };
  function services(settings){
    serviceRows=[];serviceBody.replaceChildren();
    const configured=settings.services||{},catalog=[...(settings.service_catalog||[])].sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true,sensitivity:'base'}));
    let ascending=true;
    const sortService=el('button',{type:'button',class:'pl-more',onclick:()=>{
      ascending=!ascending;
      sortService.textContent=ascending?'Service ↑':'Service ↓';
      sortService.parentElement.setAttribute('aria-sort',ascending?'ascending':'descending');
      serviceBody.replaceChildren(...Array.from(serviceBody.children).reverse());
    }},'Service ↑');
    const groups=[...new Map(catalog.flatMap(service=>service.traffic_groups||[]).map(group=>[group.id,group])).values()].sort((a,b)=>Number(!!a.pending)-Number(!!b.pending)||a.name.localeCompare(b.name));
    costs=new Map(groups.map(group=>{
      const field=input('number',{min:0.0001,max:1000000,step:0.0001,placeholder:'Cost','aria-label':group.name+' cost in USD per Mbps'});
      field.value=settings.group_costs?.[group.id]?String(settings.group_costs[group.id]/10000):'';
      field.addEventListener('input',refreshRates);
      return [group.id,field];
    }));
    serviceTable.classList.toggle('has-group-limits',groups.length>0);
    serviceHead.replaceChildren(el('tr',{},...[
      ...['Service','Enable','Daily FUP','Threshold %','Consecutive days','Peak start','Peak end']
        .map(label=>label==='Service'?el('th',{scope:'col','aria-sort':'ascending'},sortService):el('th',{scope:'col'},label)),
      ...groups.map(group=>el('th',{scope:'col',title:group.name+' group abuse speed'},group.name,group.pending?el('small',{style:{display:'block'}},'Pending NAS support'):null,quantity('USD/Mbps',costs.get(group.id))))
    ]));
    for(const service of catalog){
      const saved=configured[service.id],levelsForService=service.available_levels||[];
      const availableGroups=new Set((service.traffic_groups||[]).map(group=>group.id)),groupSpeeds=new Map();
      const level=el('select',{class:'rf-input lb-service-input lb-service-level',required:false},
        ...(levelsForService.length?levelsForService.map(value=>el('option',{value},'FUP '+value)):[el('option',{value:''},'No FUP levels configured')]));
      const custom=input('checkbox',{'aria-label':'Enable detection and peak limits for '+service.name});
      const threshold=input('number',{min:1,max:10000,step:1,'aria-label':'Threshold percent for '+service.name});
      const days=input('number',{min:1,max:365,step:1,'aria-label':'Consecutive days for '+service.name});
      const start=input('time',{step:60,'aria-label':'Peak start for '+service.name});
      const end=input('time',{step:60,'aria-label':'Peak end for '+service.name});
      const row={outputs:new Map(),service,custom,level,threshold,days,start,end,groupSpeeds};
      const fallback=settings;
      level.value=String(saved?.fup_level??(levelsForService.includes(fallback.fup_level)?fallback.fup_level:levelsForService[0]??''));
      threshold.value=String(saved?.threshold_percent??fallback.threshold_percent??150);
      days.value=String(saved?.consecutive_days??fallback.consecutive_days??5);
      start.value=saved?.peak_start??fallback.peak_start??'';end.value=saved?.peak_end??fallback.peak_end??'';
      const savedGroups=settings.group_limits?.[service.id]??{};
      const oldCap=settings.group_limits?null:saved?.download_kbps??fallback.download_kbps;
      for(const group of groups){
        if(!availableGroups.has(group.id))continue;
        const groupSpeed=input('number',{min:64,max:1000000,step:1,class:'rf-input lb-service-input lb-service-group-speed',
          'aria-label':group.name+' abuse speed in Kbit/s for '+service.name});
        const manual=savedGroups[group.id];
        groupSpeed.placeholder='No cap';
        groupSpeed.value=String(!group.pending&&oldCap?oldCap:manual??'');
        groupSpeeds.set(group.id,groupSpeed);
        row.outputs.set(group.id,el('span',{class:'lb-derived-rate','aria-label':group.name+' calculated Kbit/s for '+service.name}));
      }
      custom.checked=!!settings.enabled&&(saved?levelsForService.includes(saved.fup_level):!settings.service_only&&levelsForService.includes(settings.fup_level));

      custom.addEventListener('change',()=>updateRow(row));
      serviceRows.push(row);
      serviceBody.append(el('tr',{},
        el('td',{class:'lb-service-name'},service.name,service.price_cents!=null?el('small',{class:'lb-plan-price'},(service.price_cents/100).toFixed(2),el('span',{class:'lb-unit'},service.currency)):null),
        el('td',{class:'lb-service-toggle'},custom),
        el('td',{},level),el('td',{},threshold),el('td',{},days),el('td',{},start),el('td',{},end),
        ...groups.map(group=>groupSpeeds.has(group.id)?el('td',{},quantity('Kbit/s',groupSpeeds.get(group.id),row.outputs.get(group.id))):el('td',{class:'lb-service-group-unavailable','aria-label':'Not available for this service'},'—'))));
      updateRow(row);
    }
    serviceTable.style.minWidth=(690+groups.length*174)+'px';
    if(!catalog.length)serviceBody.append(el('tr',{},el('td',{colspan:String(7+groups.length),class:'lb-service-empty'},'No services are available.')));
  }
  function required(){
    const enabled=node.controls.get('enabled').checked;
    for(const key of ['peak_start','peak_end'])node.controls.get(key).required=enabled;
  }
  node.controls.get('enabled')?.addEventListener('change',()=>{required();error.hidden=true;});
  node.controls.get('fup_level')?.addEventListener('change',()=>{error.hidden=true;});
  return {
    node,
    set(settings){
      if(perService){services(settings);zone.textContent=settings.timezone;error.hidden=true;return;}
      const selected=settings.fup_level??1;
      levels=settings.available_levels;
      const choices=[...new Set([...levels,selected])].sort((a,b)=>a-b);
      node.controls.get('fup_level').replaceChildren(...choices.map(value=>
        el('option',{value},'FUP '+value+(levels.includes(value)?'':' · No matching plan'))));
      node.setValues({...settings,fup_level:String(selected)});
      services(settings);
      error.hidden=true;
      zone.textContent='Time zone · '+settings.timezone;
      required();
    },
    lock(busy){
      save.disabled=busy;
      for(const input of node.controls.values())input.disabled=busy;
      for(const field of costs.values())field.disabled=busy;
      for(const row of serviceRows){row.custom.disabled=busy;updateRow(row);if(busy)for(const field of [row.level,row.threshold,row.days,row.start,row.end,...row.groupSpeeds.values()])field.disabled=true;}
    }
  };
}

function lbTabs(onChange){
  const entries=[['cases','Abuse cases','users'],['settings','Settings','settings']];
  const track=el('div',{class:'pl-tab-track'}),bar=el('nav',{class:'pl-section-tabs pl-users-tabs rf-lb-tabs',role:'tablist','aria-label':'LB Detection'});
  bar.append(track);
  const links=[];
  function select(value,notify=true){
    links.forEach(([key,link])=>{if(key===value){link.setAttribute('aria-current','page');link.setAttribute('aria-selected','true');link.tabIndex=0;}else{link.removeAttribute?.('aria-current');link.setAttribute('aria-selected','false');link.tabIndex=-1;}});
    if(notify)onChange(value);
  }
  for(const [value,label,icon] of entries){
    const link=el('button',{type:'button',class:'pl-section-tab',role:'tab','aria-selected':'false',tabindex:'-1',onclick:()=>select(value)},referenceIcon(icon),label);
    link.addEventListener('keydown',event=>{if(!['ArrowRight','ArrowLeft','Home','End'].includes(event.key))return;event.preventDefault();const index=links.findIndex(item=>item[1]===link),next=event.key==='Home'?0:event.key==='End'?links.length-1:(index+(event.key==='ArrowLeft'?-1:1)+links.length)%links.length;links[next]?.[1].focus();links[next]?.[1].click();});
    links.push([value,link]);track.append(link);
  }
  select('cases',false);return{bar,select};
}

export async function showLbAbuse({main,actor,request,toast,onUser}){
  const userLink=(r,id)=>onUser&&id?el('button',{class:'lb-user-link',type:'button','aria-haspopup':'dialog',title:'View subscriber information',
    onclick:e=>{e.stopPropagation?.();onUser({id,username:r.username});}},r.username):el('strong',{},r.username);
  if((actor?.role!=='admin'&&!actor?.navigation_permissions?.includes('manage_lb_detection'))||actor.read_only||actor.admin_view){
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
  const editor=settingsForm(values=>reload({path:endpoint+'/settings',body:{...values,revision},notice:'Abuse settings saved.'}),Array.isArray(data.settings.service_catalog));
  editor.node.addEventListener('input',()=>{dirty=true;});
  const list=table({caption:'Abuse cases',search:'Search abuse cases',emptyText:'No matching abuse cases.',columns:[
    {key:'username',label:'User',render:r=>userLink(r,r.subscriber_id)},
    {key:'service_name',label:'Service',render:r=>r.service_name||''},
    {key:'status',label:'Status',value:r=>statusNames[r.status],
      render:(r,label)=>el('span',{class:'rf-status'+(r.status==='active'?' is-warning':'')},label)},
    {key:'fup_level',label:'FUP level',render:r=>'FUP '+r.fup_level},
    {key:'threshold_percent',label:'Rule',render:r=>el('button',{type:'button',class:'lb-user-link','aria-haspopup':'dialog',title:'View daily counted traffic',onclick:()=>dailyUsage(main,request,r,true)},percent(r.threshold_percent)+' \u00b7 '+duration(r.consecutive_days))},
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
    const customCount=Object.keys(s.services||{}).length;
    summary.textContent=s.service_only?customCount+' enabled services · '+s.timezone:s.enabled
      ? percent(s.threshold_percent)+' of daily FUP '+s.fup_level+' for '+duration(s.consecutive_days)+' · '+(s.group_limits?'Group limits from ':s.download_kbps.toLocaleString()+' Kbit/s from ')+s.peak_start+' to '+s.peak_end+' · '+s.timezone+(customCount?' · '+customCount+' service overrides':'')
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
        const response=await request(path,{method:'POST',body});
        if(path===endpoint+'/rebuild')notice=response.active+' active, '+response.added+' added, '+response.removed+' removed. Peak schedules apply.';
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
  const collect=button('Collect matching users',async()=>{
    if(busy)return;
    if(dirty){error.hidden=false;error.textContent='Save or reload the rule before collecting users.';return;}
    busy=true;collect.disabled=refresh.disabled=restore.disabled=true;error.hidden=true;
    editor.lock(true);
    try{
      const {items,day,last,timezone,revision:version,enabled}=await request(endpoint+'/matches');
      let ids=[],sending=false;
      const notice=el('p',{role:'status',class:'rf-message'});
      const selectable=new Set(items.filter(r=>!r.active).map(r=>r.id));
      const submit=button('Add to abuse cases',async()=>{
        if(sending||!ids.length||!enabled)return;
        sending=true;submit.disabled=true;
        try{
          const result=await request(endpoint+'/matches',{method:'POST',body:{ids,revision:version,day}});
          popup.close();
          toast?.(result.added+' added · '+result.skipped+' skipped');
          picker.value='active';nav.select('cases');await reload();
        }catch(e){notice.textContent=e.message;sending=false;submit.disabled=!ids.length;}
      },{variant:'primary',disabled:true});
      const selection=keys=>{
        ids=keys.filter(id=>selectable.has(id));
        notice.textContent=enabled?ids.length+' selected · Saved limits apply during peak hours.':'Enable and save the rule to add cases.';
        submit.disabled=sending||!enabled||!ids.length;
      };
      selection([]);
      const content=el('div',{},el('p',{class:'rf-message'},
        'Completed days through '+last+' · '+timezone),
        table({caption:'Matching subscribers',rows:items,selectable:true,selectOnRowClick:true,selectMatching:true,onSelectionChange:selection,
          search:'Search matching users',emptyText:'No users reached the saved threshold for every required day ending yesterday.',columns:[
          {key:'username',label:'User',render:r=>userLink(r,r.id)},{key:'service_name',label:'Service'},
          {key:'fup_level',label:'FUP',render:r=>'FUP '+r.fup_level},
          {key:'threshold_percent',label:'Threshold',render:r=>percent(r.threshold_percent)},
          {key:'first',label:'Qualifying dates',render:r=>r.first===r.day?r.day:r.first+' – '+r.day},{key:'consecutive_days',label:'Days'},
          {key:'minimum_percent',label:'Lowest daily %',render:r=>percent(r.minimum_percent)},
          {key:'used',label:'Counted yesterday',render:r=>usage(r.used)}
        ]}));
      const popup=dialog('Matching users · '+items.length,content,{className:'lb-match-results',actions:el('div',{class:'rf-row-actions'},notice,submit),onClose:()=>popup.remove()});
      main.append(popup);popup.showModal();
    }catch(e){error.hidden=false;error.textContent=e.message||'Unable to collect users.';}
    finally{busy=false;collect.disabled=refresh.disabled=restore.disabled=false;editor.lock(false);}
  });
  const rebuild=button('Rebuild list & apply speeds',()=>{
    if(busy)return;
    if(dirty){error.hidden=false;error.textContent='Save or reload your settings first.';return;}
    if(!window.confirm('Rebuild from saved rules through yesterday? Nonmatches will be reset and can start a new streak tomorrow. Matching users will receive peak limits during their scheduled hours.'))return;
    return reload({path:endpoint+'/rebuild',body:{revision}});
  },{variant:'primary'});
  const settings=panel({title:'Service-specific limits',actions:[collect,restore,rebuild]},editor.node,
    el('p',{class:'rf-message',style:{marginTop:'12px'}},'Only counted traffic qualifies. Peak hours can cross midnight. The limit repeats until expiry or reset. After a reset, a new streak can start tomorrow.'));
  settings.hidden=true;
  const nav=lbTabs(key=>{cases.hidden=refresh.hidden=key!=='cases';settings.hidden=key!=='settings';});
  main.replaceChildren(heading('LB Detection',[refresh]),nav.bar,error,cases,settings);
  paint();
}
