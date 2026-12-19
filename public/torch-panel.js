import {referenceButton as button, referenceDialog as dialog, referenceElement as el} from './reference-layout.js';
import {canRunUserDiagnostics, createTorchController, TORCH_HELP, TORCH_MAX_SECONDS} from './user-diagnostics.js';
import {formatTrafficRate} from './online-traffic.js';

const columns=[
  ['Source','src'],['Destination','dst'],['Protocol','protocol'],
  ['Download','download_bps'],['Upload','upload_bps'],['Packets','packets'],['Last seen','seen']
];
const STALE_MS=3000,RETAIN_MS=6000,MAX_ROWS=100;
const flowKey=f=>JSON.stringify([f.src,f.src_port,f.dst,f.dst_port,f.protocol]);
const byAddress=new Intl.Collator(undefined,{numeric:true});
const time=new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function endpoint(address,port){
  if(port==null)return address;
  return (address.includes(':')?'['+address+']':address)+':'+port;
}

function flowTable(){
  let entries=[],sort=3,order=-1,timer;
  const rows=[],body=el('tbody');
  const headers=columns.map(([label],i)=>el('th',{scope:'col'},
    el('button',{type:'button',onclick:()=>{
      order=sort===i?-order:i>=3?-1:1;
      sort=i;paint(Date.now());
    }},label)));
  const table=el('table',{class:'torch-flows','aria-label':'Sampled traffic flows'},el('thead',{},el('tr',{},headers)),body);
  const empty=el('p',{class:'pl-torch-empty'});
  const scroll=el('div',{class:'pl-torch-scroll',tabindex:0,role:'region','aria-label':'Traffic flows'},table,empty);
  function paint(now){
    headers.forEach((th,i)=>th.setAttribute('aria-sort',i!==sort?'none':order>0?'ascending':'descending'));
    const key=columns[sort][1];
    // Keep the newest sample first, even when an older flow had a higher rate.
    const sorted=entries.slice().sort((a,b)=>Number(b.current)-Number(a.current)||
      order*(key==='seen'?a.seen-b.seen:sort>=3?a.flow[key]-b.flow[key]:byAddress.compare(a.flow[key],b.flow[key])));
    // Keep the scroller, sort buttons and existing row slots mounted between readings.
    while(rows.length>sorted.length)rows.pop().node.remove();
    for(const [i,entry] of sorted.entries()){
      const {flow}=entry;
      if(!rows[i]){
        const cells=columns.map(()=>el('td')),node=el('tr',{},cells),age=el('span',{class:'pl-flow-age'});
        cells.at(-1).append(age);
        rows.push({cells,node,age});body.append(node);
      }
      rows[i].entry=entry;
      const values=[endpoint(flow.src,flow.src_port),endpoint(flow.dst,flow.dst_port),flow.protocol,
        formatTrafficRate(flow.download_bps),formatTrafficRate(flow.upload_bps),String(flow.packets)];
      values.forEach((text,c)=>{
        const cell=rows[i].cells[c];
        if(cell.textContent!==text)cell.textContent=text;
        if(c<2)cell.title=text;
      });
    }
    empty.hidden=sorted.length>0;
    refreshAges(now);
  }
  // The display clock never asks the NAS for data. Between samples only age
  // labels and expired slots change. Use receipt time to avoid browser/NAS skew.
  function refreshAges(now){
    clearTimeout(timer);
    if(!rows.length)return;
    let delay=1000;
    for(const {entry,node,age} of rows){
      const ms=Math.max(0,now-entry.seen),seconds=Math.floor(ms/1000);
      const stale=!entry.current||ms>=STALE_MS;
      const label=stale?'Stale · '+(seconds||'<1')+'s':seconds?seconds+'s ago':'Now';
      if(age.textContent!==label)age.textContent=label;
      if(node.classList.contains('is-stale')!==stale)node.classList.toggle('is-stale',stale);
      delay=Math.min(delay,1000-ms%1000,(stale?RETAIN_MS:STALE_MS)-ms);
    }
    timer=setTimeout(tick,Math.max(1,delay));
  }
  function tick(){
    if(!scroll.isConnected){clear();return;}
    const now=Date.now(),kept=entries.filter(e=>now-e.seen<RETAIN_MS);
    if(kept.length===entries.length){refreshAges(now);return;}
    entries=kept;
    if(!entries.length)empty.textContent='Waiting for fresh flows.';
    paint(now);
  }
  function clear(){
    clearTimeout(timer);entries=[];rows.length=0;body.replaceChildren();empty.hidden=false;
  }
  return {scroll,clear,update(value,note){
    empty.textContent=note||'No flows in this sample. Interface rates are measured separately.';
    if(!value){clear();return;}
    const now=Date.now();
    const latest=value.flows.map(flow=>({key:flowKey(flow),flow,seen:now,current:true}));
    const present=new Set(latest.map(e=>e.key));
    const previous=entries.filter(e=>now-e.seen<RETAIN_MS&&!present.has(e.key));
    for(const entry of previous)entry.current=false;
    entries=latest.concat(previous).slice(0,MAX_ROWS);
    paint(now);
  }};
}

// Interface counters are independent of the capped flow sample below.
function rateSummary(direction){
  const total=el('strong',{},'—'),history=[];
  const trend=el('span',{class:'pl-torch-trend','aria-hidden':'true'});
  const unavailable='No fresh PPP interface reading.';
  const node=el('div',{class:'pl-torch-rate '+direction,title:unavailable},
    el('div',{},el('span',{},'Interface '+direction),total),trend);
  let observed;
  function update(rates){
    if(observed===rates?.observed_at)return;
    observed=rates?.observed_at;
    if(!rates){history.length=0;total.textContent='—';trend.replaceChildren();node.title=unavailable;return;}
    const rate=rates[direction+'_bps'];
    node.title='PPP interface at '+time.format(new Date(observed))+' · Last 32 readings';
    total.textContent=formatTrafficRate(rate);
    history.push(rate);if(history.length>32)history.shift();
    const max=Math.max(1,...history);
    trend.replaceChildren(...history.map(n=>el('i',{style:{height:Math.max(2,n/max*100)+'%'}})));
  }
  return {node,update};
}

export function openTorchPanel({actor,user,request}){
  if(!canRunUserDiagnostics(actor))return;
  const {id,username}=user;
  let d,controller,shown;
  const down=rateSummary('download'),up=rateSummary('upload'),table=flowTable();
  const live=el('span',{class:'pl-torch-state',role:'status'}),ip=el('span',{class:'pl-torch-ip'});
  const run=button('Stop Torch',()=>void controller.toggle(),{variant:'primary'});
  const meta=el('div',{class:'pl-torch-meta'}),warning=el('p',{class:'pl-torch-warning',role:'alert',hidden:true});
  const host=el('div',{class:'pl-torch-view'});
  controller=createTorchController({request,subscriberId:id,operatorId:actor.id,
    isActive:()=>d?.open&&host.isConnected&&user.id===id&&user.username===username&&canRunUserDiagnostics(actor),
    onChange(model){
      const value=model.result;
      run.disabled=model.busy&&!model.live;
      run.textContent=model.live?'Stop Torch':'Run Torch';
      const state=model.paused?'Paused':!model.live?'Stopped':model.retrying?'Waiting':value||model.rates?'Live':'Starting';
      if(live.textContent!==state){live.textContent=state;live.setAttribute('data-state',state);}
      down.update(model.rates);up.update(model.rates);
      if(shown===value&&value)return;
      shown=value;
      ip.textContent=value?.target??'';
      if(value){
        const count=value.flows.length+' flow'+(value.flows.length===1?'':'s');
        const packets=value.packets+' packet'+(value.packets===1?'':'s')+(value.limited?' · limit reached':'');
        meta.replaceChildren(el('span',{},'Flow sample · '+time.format(new Date(value.at))+' · '+value.sample_seconds.toLocaleString(undefined,{maximumFractionDigits:3})+' s'),
          el('span',{},count+' · '+packets));
      }else meta.replaceChildren();
      const note=model.paused?'Torch paused while the tab is hidden.':!model.live?'Torch stopped.':
        !value&&model.rates?'Waiting for a new flow sample.':!value?model.status:'';
      table.update(value,model.error||note);
    }});
  const interval=el('input',{class:'rf-input',type:'number',min:1,max:TORCH_MAX_SECONDS,step:1,required:true,
    'aria-label':'Torch refresh interval in seconds',value:String(controller.state.intervalSeconds),
    onkeydown:event=>{if(event.key==='Enter'){event.preventDefault();interval.blur();}},
    oninput:()=>{warning.hidden=true;},
    onchange:()=>{
      warning.hidden=controller.setIntervalSeconds(Number(interval.value));
      if(!warning.hidden)warning.textContent='Enter a whole number from 1 to '+TORCH_MAX_SECONDS+' seconds. Your previous interval is still active.';
      interval.value=String(controller.state.intervalSeconds);
    }});
  const controls=el('div',{class:'pl-torch-controls'},el('div',{class:'pl-torch-session'},live,ip),
    el('label',{},'Refresh every',interval,'s'),run);
  const summary=el('div',{class:'pl-torch-summary'},down.node,up.node,meta);
  host.append(controls,warning,summary,table.scroll,el('p',{class:'pl-torch-note'},
    'Last seen updates every second. Stale rows show the last sampled values and disappear after 6 seconds. ',TORCH_HELP));
  d=dialog('Torch '+username,host,{className:'pl-torch-dialog',onClose:()=>{controller.destroy();table.clear();shown=null;d.remove();}});
  document.body.append(d);
  d.showModal();
  void controller.start();
}
