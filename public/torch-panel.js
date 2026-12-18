import {referenceButton as button, referenceDialog as dialog, referenceElement as el} from './reference-layout.js';
import {canRunUserDiagnostics, createTorchController, TORCH_HELP, TORCH_MAX_SECONDS} from './user-diagnostics.js';
import {formatTrafficRate} from './online-traffic.js';

const columns=[
  ['Source','src'],['Destination','dst'],['Protocol','protocol'],
  ['Download','download_bps'],['Upload','upload_bps'],['Packets','packets']
];
const byAddress=new Intl.Collator(undefined,{numeric:true});
const time=new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function endpoint(address,port){
  if(port==null)return address;
  return (address.includes(':')?'['+address+']':address)+':'+port;
}

function flowTable(){
  let flows=[],sort=3,order=-1;
  const rows=[],body=el('tbody');
  const headers=columns.map(([label],i)=>el('th',{scope:'col'},
    el('button',{type:'button',onclick:()=>{
      order=sort===i?-order:i>=3?-1:1;
      sort=i;paint();
    }},label)));
  const table=el('table',{class:'torch-flows','aria-label':'Sampled traffic flows'},el('thead',{},el('tr',{},headers)),body);
  const empty=el('p',{class:'pl-torch-empty'});
  const scroll=el('div',{class:'pl-torch-scroll',tabindex:0,role:'region','aria-label':'Traffic flows'},table,empty);
  function paint(){
    headers.forEach((th,i)=>th.setAttribute('aria-sort',i!==sort?'none':order>0?'ascending':'descending'));
    const key=columns[sort][1];
    const sorted=flows.slice().sort((a,b)=>order*(sort>=3?a[key]-b[key]:byAddress.compare(a[key],b[key])));
    // Keep the scroller, sort buttons and existing row slots mounted between readings.
    while(rows.length>sorted.length)rows.pop().node.remove();
    for(const [i,flow] of sorted.entries()){
      if(!rows[i]){
        const cells=columns.map(()=>el('td')),node=el('tr',{},cells);
        rows.push({cells,node});body.append(node);
      }
      const values=[endpoint(flow.src,flow.src_port),endpoint(flow.dst,flow.dst_port),flow.protocol,
        formatTrafficRate(flow.download_bps),formatTrafficRate(flow.upload_bps),String(flow.packets)];
      rows[i].cells.forEach((cell,c)=>{
        if(cell.textContent!==values[c])cell.textContent=values[c];
        if(c<2)cell.title=values[c];
      });
    }
  }
  return {scroll,update(value,note){
    flows=value?.flows??[];
    empty.hidden=flows.length>0;
    empty.textContent=note||'No traffic in this sample.';
    paint();
  }};
}

// Display a short trend for each direction. Never retain a history of endpoints.
function rateSummary(name,direction){
  const total=el('strong',{},'—'),history=[];
  const trend=el('span',{class:'pl-torch-trend','aria-hidden':'true'});
  const node=el('div',{class:'pl-torch-rate '+direction,title:'Estimated rate across the flows shown. Last 32 samples.'},
    el('div',{},el('span',{},name),total),trend);
  function update(value){
    if(!value){history.length=0;total.textContent='—';trend.replaceChildren();return;}
    const rate=value.flows.reduce((sum,row)=>sum+row[direction+'_bps'],0);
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
  const down=rateSummary('Download','download'),up=rateSummary('Upload','upload'),table=flowTable();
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
      const state=!model.live?'Stopped':model.status.startsWith('NAS busy')?'Waiting':value?'Live':'Starting';
      if(live.textContent!==state){live.textContent=state;live.setAttribute('data-state',state);}
      if(shown===value&&value)return;
      shown=value;
      ip.textContent=value?.target??'';
      down.update(value);up.update(value);
      if(value){
        const packets=value.packets+' packets'+(value.limited?' · limit reached':'');
        meta.replaceChildren(el('span',{},value.flows.length+' flows · '+packets),
          el('span',{},'Sampled '+time.format(new Date(value.at))+' · '+value.sample_seconds.toLocaleString(undefined,{maximumFractionDigits:3})+' s'));
      }else meta.replaceChildren();
      table.update(value,model.error||(!model.live?'Torch stopped.':!value?model.status:''));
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
  host.append(controls,warning,summary,table.scroll,el('p',{class:'pl-torch-note'},TORCH_HELP));
  d=dialog('Torch '+username,host,{className:'pl-torch-dialog',onClose:()=>{controller.destroy();d.remove();}});
  document.body.append(d);
  d.showModal();
  void controller.start();
}
