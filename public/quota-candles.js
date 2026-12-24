import {beirutStamp,beirutTime} from './beirut-date.js';
import {referenceElement as el} from './reference-layout.js';

const valid=n=>Number.isSafeInteger(n)&&n>=0;
const exact=n=>valid(n)?n.toLocaleString()+' bytes':'Unavailable';
const stamp=(date,key)=>date.toISOString().slice(0,key==='yearly'?4:key==='monthly'?7:key==='daily'?10:13);
const dateLabel=(value,options)=>new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',...options}).format(value);
const units={daily:'day',weekly:'day',monthly:'month',yearly:'year',hourly:'hour_utc'};
const pageSize={daily:14,weekly:12,monthly:12,yearly:10,hourly:24};
const number=new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format;
export function quotaSize(n){
  if(!valid(n))return '—';
  const i=n>=1e12?4:n>=1e9?3:n>=1e6?2:n>=1000?1:0;
  return number(n/1000**i)+' '+['B','KB','MB','GB','TB'][i];
}

const metrics=[['total','Total'],['free','Free'],['charged','Counted'],['bypass','Bypass']];
// The original bypass_bytes is the entire excluded amount. Overlapping
// policy exemptions are already resolved by the collector, never added twice.
export function quotaAmounts({chargeable_bytes:charged,bypass_bytes:excluded,free_time_bytes:free,network_bypass_bytes:bypass}){
  const hasSplit=valid(excluded)&&valid(free)&&valid(bypass)&&free+bypass<=excluded;
  const total=valid(charged)&&valid(excluded)&&valid(charged+excluded)?charged+excluded:null;
  const unknown=excluded===0?0:null;
  return {total,charged:valid(charged)?charged:null,free:hasSplit?free:unknown,bypass:hasSplit?bypass:unknown,
    legacy:valid(excluded)?excluded-(hasSplit?free+bypass:0):null};
}

const historyFields=['chargeable_bytes','bypass_bytes','free_time_bytes','network_bypass_bytes','download_bytes','upload_bytes',
  'chargeable_download_bytes','chargeable_upload_bytes','bypass_download_bytes','bypass_upload_bytes'];
function rollup(rows,period){
  const groups=new Map();
  for(const row of rows){
    let key;
    if(period==='weekly'){
      if(typeof row.day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(row.day))continue;
      const at=Date.parse(row.day+'T00:00:00Z');if(!Number.isFinite(at))continue;
      const start=at-((new Date(at).getUTCDay()+6)%7)*86400000;
      key=new Date(start).toISOString().slice(0,10);
    }else{
      if(typeof row.month!=='string'||!/^\d{4}-\d\d$/.test(row.month))continue;
      key=row.month.slice(0,4);
    }
    let group=groups.get(key);
    if(!group){group={...(period==='weekly'?{week:key,day:key}:{year:key,month:key+'-01'}),_count:0};groups.set(key,group);}
    group._count++;
    for(const field of historyFields){
      if(!Object.hasOwn(row,field))continue;
      if(!Object.hasOwn(group,field))group[field]=Number.isSafeInteger(row[field])&&row[field]>=0?row[field]:null;
      else if(group[field]!==null){
        const next=row[field];group[field]=Number.isSafeInteger(next)&&next>=0&&Number.isSafeInteger(group[field]+next)?group[field]+next:null;
      }
    }
  }
  return [...groups.values()].map(({_count,...row})=>row).sort((a,b)=>{
    const left=period==='weekly'?a.week:a.year,right=period==='weekly'?b.week:b.year;
    return right.localeCompare(left);
  });
}
export function quotaHistoryPeriod(history,period){
  if(period==='daily')return{rows:history.daily??[],tablePeriod:'day',chartPeriod:'daily'};
  if(period==='weekly')return{rows:rollup(history.daily??[],'weekly'),tablePeriod:'week',chartPeriod:'daily'};
  if(period==='monthly')return{rows:history.monthly??[],tablePeriod:'month',chartPeriod:'monthly'};
  if(period==='yearly')return{rows:rollup(history.monthly??[],'yearly').map(({month,...row})=>row),tablePeriod:'year',chartPeriod:'yearly'};
  throw new TypeError('Invalid quota history period');
}

// A refill or a reset can change FUP independently of the base allowance.
export function quotaDetails({used,limit,free,time,bypass}){
  const limited=valid(limit)&&limit>0&&valid(used),pct=limited?used/limit*100:null;
  const label=limited?(pct>0&&pct<1?'<1%':Math.floor(used*100/limit)+'%'):limit===0?'∞':'';
  const parts=quotaAmounts({chargeable_bytes:used,bypass_bytes:free,free_time_bytes:time,network_bypass_bytes:bypass});
  const entries=quotaEntries(parts);
  return {pct,label,entries};
}
function quotaEntries(parts){
  const entries=metrics.map(([key,name])=>[name,parts[key],key]);
  if(parts.legacy)entries.push(['Earlier free + bypass',parts.legacy,'legacy']);
  return entries;
}
function countedAllowance(used,limit,label){
  return limit===0?'Unlimited allowance':label?quotaSize(used)+' of '+quotaSize(limit)+' counted':null;
}
// Only the directory gauge uses a selected threshold. The profile and history
// always describe the actual allowance recorded for each day.
export function quotaGaugeDetails({used,limit:base,free,time,bypass,display_fup_level:level,display_quota_bytes:threshold}){
  const selected=Number.isInteger(level)&&level>=1&&level<=1000;
  const matched=selected&&valid(threshold)&&threshold>0;
  const limit=matched?threshold:base;
  const {pct,label,entries}=quotaDetails({used,limit,free,time,bypass});
  const heading='Daily quota',subtitle=countedAllowance(used,limit,label);
  const summary=[heading,pct===null?null:label,subtitle??'Unavailable'].filter(Boolean).join(' · ');
  return {limit,pct,label,entries,heading,subtitle,summary};
}
let dismissGauge;
export function quotaGauge(data){
  const {id,used,free,display=quotaSize(used)}=data;
  const {pct,label,entries,heading,subtitle,summary}=quotaGaugeDetails(data);
  const base=valid(used)?used.toLocaleString()+' chargeable bytes today'+(valid(free)?' · '+free.toLocaleString()+' free bytes':''):'No usage available';
  const detail=entries.map(([name,n])=>name+' '+exact(n)).join(' · ');
  const meter=pct!==null?el('span',{class:'qc-meter'+(pct>=100?' is-full':pct>=75?' is-near':''),'aria-hidden':'true'},
    el('i',{style:{width:Math.min(100,pct)+'%'}})):null;
  const link=el('a',{class:'qc-link',href:'#ref/users/edit/'+encodeURIComponent(id)+'?tab=quota',
    'aria-label':'View quota history · '+summary+' · '+detail},
    el('span',{class:'qc-value',title:label?null:base},display),
    label?el('span',{class:'qc-percent'},label):null,meter);
  return attachBreakdown(link,heading,entries,subtitle,label);
}

// Keep one popup open at a time, whether the operator uses the directory,
// the profile summary, a chart, or the measurements immediately below it.
export function quotaHint(target,row,heading='Daily quota'){
  const {quota_bytes:limit,chargeable_bytes:used}=row;
  const {label}=quotaDetails({used,limit});
  const entries=quotaEntries(quotaAmounts(row));
  target.tabIndex=0;
  target.setAttribute('aria-label',heading+' · '+entries.map(([k,n])=>k+' '+exact(n)).join(' · '));
  target.classList.toggle('qc-hint',true);
  return attachBreakdown(target,heading,entries,countedAllowance(used,limit,label),label);
}
export function trafficDateHint(target,heading,dates){
  target.classList.toggle('qc-hint',true);
  const summary=dates.slice(0,4).join(', ')+(dates.length>4?' and '+(dates.length-4)+' more. Open for all dates.':'');
  target.setAttribute('aria-label',heading+', '+target.textContent+', '+summary);
  return attachBreakdown(target,heading,[],summary);
}
function attachBreakdown(link,heading,entries,subtitle,label,activate){
  let tip;
  function hide(){
    if(!tip)return;
    tip.remove();tip=null;dismissGauge=null;
    window.removeEventListener('scroll',hide,true);
    window.removeEventListener('resize',position);
    window.removeEventListener('hashchange',hide);
  }
  function position(){
    if(!tip||!link.isConnected)return hide();
    const bounds=link.getBoundingClientRect();
    const box=tip.getBoundingClientRect();
    let left=bounds.left+(bounds.width-box.width)/2;
    let top=bounds.bottom+box.height+12<window.innerHeight?bounds.bottom+5:bounds.top-box.height-5;
    if(link.classList.contains('qc-bar')){
      // Keep the selected group unobstructed while moving between periods.
      left=bounds.right+box.width+16<window.innerWidth?bounds.right+8:bounds.left-box.width-8;
      top=bounds.top+(bounds.height-box.height)/2;
    }
    tip.style.left=Math.max(6,Math.min(window.innerWidth-box.width-8,left))+'px';
    tip.style.top=Math.max(6,Math.min(window.innerHeight-box.height-8,top))+'px';
  }
  function show(){
    activate?.();
    if(tip||!link.isConnected||!link.getBoundingClientRect)return;
    dismissGauge?.();
    dismissGauge=hide;
    tip=el('span',{class:'qc-tooltip',role:'tooltip','aria-hidden':'true'},
      el('span',{class:'qc-tooltip-head'},el('strong',{},heading),label?el('b',{},label):null),
      subtitle?el('span',{class:'qc-base'},subtitle):null,
      entries.map(([key,value,theme])=>el('span',{class:'qc-line qc-'+theme},
        el('i'),key,el('b',{},quotaSize(value)))));
    link.append(tip);
    if(typeof tip.showPopover==='function'){
      tip.setAttribute('popover','manual');tip.showPopover();
    }
    position();
    window.addEventListener('scroll',hide,true);window.addEventListener('resize',position);
    window.addEventListener('hashchange',hide);
  }
  link.addEventListener('pointerenter',show);
  link.addEventListener('pointerleave',hide);
  link.addEventListener('focus',show);
  link.addEventListener('blur',hide);
  link.addEventListener('click',link.classList.contains('qc-link')?hide:show);
  link.addEventListener('keydown',event=>{if(event.key==='Escape')hide();});
  return link;
}

function periodDate(key,value){
  if(typeof value!=='string')return;
  if(key==='hourly'&&!/^\d{4}-\d\d-\d\dT\d\d:00:00(?:\.000)?Z$/.test(value))return;
  if(key==='yearly'&&!/^\d{4}$/.test(value))return;
  const d=new Date(value+(key==='yearly'?'-01-01T00:00:00Z':key==='monthly'?'-01T00:00:00Z':key==='daily'||key==='weekly'?'T00:00:00Z':''));
  if(!Number.isFinite(+d)||stamp(d,key)!==value.slice(0,stamp(d,key).length))return;
  return d;
}
function shift(d,key,offset){
  const next=new Date(d);
  if(key==='yearly')next.setUTCFullYear(next.getUTCFullYear()+offset);
  else if(key==='monthly')next.setUTCMonth(next.getUTCMonth()+offset);
  else next.setUTCHours(next.getUTCHours()+offset*(key==='daily'?24:1));
  return next;
}
function name(d,key,short=false){
  if(key==='yearly')return dateLabel(d,{year:'numeric'});
  if(key==='monthly')return dateLabel(d,{month:'short',...(short?{}:{year:'numeric'})});
  const day=dateLabel(d,{day:'numeric',month:'short',...(short?{}:{year:'numeric'})});
  if(key!=='hourly')return short?day:beirutStamp(d.toISOString().slice(0,10));
  const hour=beirutTime(d);
  return short?hour:beirutStamp(d);
}

// Display real calendar gaps. Only construct one window at a time, including
// for old subscriptions whose first and last measurements are years apart.
export function quotaSeries(rows,key){
  const records=new Map(),field=units[key],size=pageSize[key];
  if(!Object.hasOwn(units,key))throw Error('Invalid quota period');
  for(const row of rows){
    const date=periodDate(key,row?.[field]);
    if(!date||!valid(row.chargeable_bytes))continue;
    records.set(stamp(date,key),{date,...quotaAmounts(row),limit:key==='daily'?row.quota_bytes:null});
  }
  const observations=[...records.values()].sort((a,b)=>a.date-b.date);
  const last=observations.length-1;
  return {last,window(end=last){
    if(!observations[end])return null;
    const finish=observations[end].date,begin=shift(finish,key,1-size);
    const start=begin<observations[0].date?observations[0].date:begin;
    const points=[];
    for(let d=start;d<=finish&&points.length<size;d=shift(d,key,1)){
      points.push(records.get(stamp(d,key))??{date:d,missing:true});
    }
    const prior=observations.findLastIndex(row=>row.date<start);
    const max=Math.max(1,...points.map(p=>p.total??p.charged??0));
    const power=10**Math.floor(Math.log10(max));
    const top=Math.ceil([1,1.25,1.5,2,2.5,3,4,5,6,8,10].find(n=>n*power>=max)*power);
    return {points,prior,top};
  }};
}

export function quotaCandles(rows,key){
  const series=quotaSeries(rows,key);
  if(series.last<0)return null;
  const section=el('section',{class:'qc-chart','aria-label':'Quota candles'});
  const info=el('div',{class:'qc-info'}),plot=el('div',{class:'qc-plot'}),range=el('span',{class:'qc-range'});
  const stack=[];
  let end=series.last;
  function nav(label,mark,action){
    return el('button',{class:'qc-nav',type:'button','aria-label':label,title:label,onclick:action},mark);
  }
  const older=nav('Earlier measurements','‹',()=>{if(older.disabled)return;stack.push(end);end=series.window(end).prior;draw();});
  const newer=nav('Later measurements','›',()=>{if(!stack.length)return;end=stack.pop();draw();});
  const latest=nav('Latest measurements','Latest',()=>{stack.length=0;end=series.last;draw();});
  const toolbar=el('div',{class:'qc-top'},el('div',{class:'qc-title'},el('strong',{},'Quota candles'),range),
    el('div',{class:'qc-tools'},older,latest,newer));
  section.append(toolbar,info,plot);
  function draw(){
    const {points,prior,top}=series.window(end);
    older.disabled=prior<0;newer.disabled=latest.disabled=!stack.length;
    const start=points[0].date,finish=points.at(-1).date;
    range.textContent=+start===+finish?name(finish,key):name(start,key)+' – '+name(finish,key);
    const grid=el('div',{class:'qc-grid','aria-hidden':'true'});
    for(const fraction of [1,.75,.5,.25,0])grid.append(el('div',{class:'qc-gridline',style:{bottom:fraction*100+'%'}},
      el('span',{},quotaSize(Math.round(top*fraction)))));
    const track=el('div',{class:'qc-track',role:'group','aria-label':'Select a measurement'});
    const controls=[];
    let selected=null;
    function readout(p){
      const stat=(label,n,theme)=>el('span',{class:'qc-stat '+theme,title:exact(n)},el('i',{'aria-hidden':'true'}),label,el('b',{},quotaSize(n)));
      const stats=metrics.map(([key,label])=>stat(label,p[key],'qc-'+key));
      if(p.legacy)stats.push(stat('Earlier free + bypass',p.legacy,'qc-legacy'));
      info.replaceChildren(el('strong',{},name(p.date,key)),...stats);
    }
    function activate(control,p){
      if(selected===control)return;
      if(selected){selected.setAttribute('aria-pressed','false');selected.tabIndex=-1;}
      selected=control;control.setAttribute('aria-pressed','true');control.tabIndex=0;readout(p);
    }
    const percent=value=>100*value/top+'%';
    points.forEach((p,i)=>{
      const date=name(p.date,key),label=el('span',{class:'qc-label','aria-hidden':'true'},name(p.date,key,true));
      const slot=el('div',{class:'qc-slot'+(i%2?' qc-odd':'')+(i%4?'':' qc-four')});
      track.append(slot);
      if(p.missing){
        const title=date+' · No recorded measurement';
        slot.append(el('span',{class:'qc-gap',title,'aria-label':title},'·'),label);return;
      }
      const candles=metrics.map(([key])=>el('i',{'aria-hidden':'true',
        class:'qc-stick qc-'+key+(p[key]===null?' qc-unknown':!p[key]?' qc-zero':''),
        style:{height:percent(p[key]??0)}}));
      const title=[date,...metrics.map(([key,label])=>label+' '+exact(p[key])),
        ...(p.legacy?['Earlier free + bypass '+exact(p.legacy)]:[])].join(' · ');
      const button=el('button',{class:'qc-bar',type:'button','aria-label':title,'aria-pressed':'false',tabindex:'-1'},
        candles);
      const select=()=>activate(button,p);
      const usage=quotaDetails({used:p.charged,limit:p.limit});
      attachBreakdown(button,date,quotaEntries(p),countedAllowance(p.charged,p.limit,usage.label),usage.label,select);
      button.addEventListener('keydown',event=>{
        const index=controls.indexOf(button);
        const at=({ArrowLeft:index-1,ArrowRight:index+1,Home:0,End:controls.length-1})[event.key];
        if(Number.isInteger(at)){event.preventDefault();controls[at]?.focus();}
      });
      controls.push(button);slot.append(button,label);
      if(i===points.length-1)select();
    });
    track.classList.toggle('qc-dense',points.length>16);
    plot.replaceChildren(grid,track);
  }
  draw();
  return section;
}
