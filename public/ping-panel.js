import {referenceElement as el,referenceDialog as dialog,referenceButton as button} from './reference-layout.js';
import {canRunUserDiagnostics,createPingController,TORCH_MAX_SECONDS,pingSourceHelp} from './user-diagnostics.js';

const limit=60;
const stamp=new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const decimals=new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
const ms=n=>n==null?'—':decimals.format(n)+' ms';

export function pingStats(samples){
  const replies=samples.filter(r=>r.received===1);
  const known=samples.filter(r=>r.received!==null).length;
  const delays=replies.map(r=>r.delay).filter(Number.isFinite);
  return {
    received:replies.length,known,
    loss:known?100*(known-replies.length)/known:null,
    average:delays.length?delays.reduce((n,d)=>n+d,0)/delays.length:null,
    peak:delays.length?Math.max(...delays):null
  };
}

export function openPingPanel({actor,user,request}){
  if(!canRunUserDiagnostics(actor))return;
  const {id,username}=user;
  const history=[];
  let panel,controller,last,seq=0;
  const live=el('span',{class:'pl-torch-state',role:'status'});
  const source=el('span',{class:'pl-ping-source'});
  const action=button('Stop Ping',()=>void controller.toggle(),{variant:'primary'});
  const warning=el('p',{class:'pl-torch-warning',role:'alert',hidden:true});
  const labels=['Latest','Average','Replies','Packet loss'];
  const numbers=labels.map(()=>el('strong',{},'—'));
  const summary=el('div',{class:'pl-ping-summary'},labels.map((label,i)=>el('div',{},el('span',{},label),numbers[i])));
  const chart=el('div',{class:'pl-ping-chart','aria-hidden':'true'});
  const chartNote=el('span',{},'Last 60 samples');
  const scale=el('span');
  const body=el('tbody'),empty=el('p',{class:'pl-torch-empty',role:'status'});
  const table=el('table',{class:'pl-ping-table','aria-label':'Ping history'},
    el('thead',{},el('tr',{},['#','Time','Result','Latency','TTL'].map(label=>el('th',{scope:'col'},label)))),body);
  const scroller=el('div',{class:'pl-torch-scroll',tabindex:0,role:'region','aria-label':'Recent ping samples'},table,empty);

  function paint(value){
    const stats=pingStats(history);
    numbers[0].textContent=value.delay==null?value.outcome:ms(value.delay);
    numbers[1].textContent=ms(stats.average);
    numbers[2].textContent=stats.known?stats.received+' / '+stats.known:'—';
    numbers[3].textContent=stats.loss===null?'—':decimals.format(stats.loss)+'%';
    numbers[3].classList.toggle('is-loss',stats.loss>0);
    const unknown=history.length-stats.known;
    chartNote.textContent='Last '+history.length+(history.length===1?' sample':' samples')+(unknown?' · '+unknown+' incomplete':'');
    scale.textContent='Peak '+ms(stats.peak);
    const max=Math.max(1,stats.peak??0);
    chart.replaceChildren(...history.map(row=>el('i',{
      class:row.received===null?'is-unknown':row.received?'':'is-loss',
      title:row.clock+' · '+(row.delay===null?row.outcome:ms(row.delay)),
      style:{height:(row.delay===null?100:Math.max(4,row.delay/max*100))+'%'}
    })));
    const tr=el('tr',{},
      el('td',{},++seq),el('td',{},value.clock),
      el('td',{class:value.received===null?'':value.received?'is-reply':'is-loss'},value.outcome),
      el('td',{},ms(value.delay)),el('td',{},value.ttl??'—'));
    const top=scroller.scrollTop;
    body.insertBefore(tr,body.firstElementChild);
    if(body.children.length>limit)body.children[limit].remove();
    if(top>0)scroller.scrollTop=top+tr.offsetHeight;
  }

  function reset(){
    history.length=0;seq=0;last=null;source.textContent='';source.title='';
    body.replaceChildren();chart.replaceChildren();scale.textContent='';
    chartNote.textContent='Last 60 samples';
    numbers.forEach(n=>{n.textContent='—';n.classList.toggle('is-loss',false);});
  }

  controller=createPingController({request,subscriberId:id,operatorId:actor.id,
    isActive:()=>panel?.open&&host.isConnected&&user.id===id&&user.username===username&&canRunUserDiagnostics(actor),
    onChange(model){
      action.disabled=model.busy&&!model.live;
      const label=model.live?'Stop Ping':'Run Ping';
      if(action.textContent!==label)action.textContent=label;
      const state=!model.live?'Stopped':model.retrying?'Waiting':model.result?'Live':'Starting';
      if(live.textContent!==state){live.textContent=state;live.setAttribute('data-state',state);}
      const value=model.result;
      if(!value){
        if(last)reset();
        empty.hidden=false;
        empty.textContent=model.error||(!model.live?'Ping stopped.':model.retrying?'Diagnostic busy. Retrying…':'Waiting for the first reply…');
        return;
      }
      if(value===last)return;
      last=value;empty.hidden=true;empty.textContent='';
      source.textContent=value.target+' · '+(value.source==='nas_api'?'NAS API':'RADIUS');
      source.title=pingSourceHelp(value);
      const row={...value,clock:stamp.format(new Date(value.at))};
      history.push(row);if(history.length>limit)history.shift();
      paint(row);
    }
  });
  const interval=el('input',{class:'rf-input',type:'number',min:1,max:TORCH_MAX_SECONDS,step:1,required:true,
    'aria-label':'Ping refresh interval in seconds',value:String(controller.state.intervalSeconds),
    onkeydown:event=>{if(event.key==='Enter'){event.preventDefault();interval.blur();}},
    oninput:()=>{warning.hidden=true;},
    onchange:()=>{
      warning.hidden=controller.setIntervalSeconds(Number(interval.value));
      if(!warning.hidden)warning.textContent='Choose a whole number from 1 to '+TORCH_MAX_SECONDS+' seconds.';
      interval.value=String(controller.state.intervalSeconds);
    }});
  const controls=el('div',{class:'pl-torch-controls'},el('div',{class:'pl-torch-session'},live,source),
    el('label',{},'Refresh every',interval,'s'),action);
  const host=el('div',{class:'pl-torch-view'},controls,warning,summary,
    el('div',{class:'pl-ping-trace'},el('div',{},chartNote,scale),chart),scroller,
    el('p',{class:'pl-torch-note'},'Loss excludes incomplete measurements. Hiding this tab or closing Ping stops updates.'));
  panel=dialog('Ping '+username,host,{className:'pl-torch-dialog pl-ping-dialog',
    onClose:()=>{controller.destroy();history.length=0;panel.remove();}});
  document.body.append(panel);panel.showModal();
  void controller.start();
}
