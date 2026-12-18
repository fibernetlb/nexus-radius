export const TORCH_HELP='Speeds use live interface counters. A dash means no fresh reading. Flow samples can take longer. Switching tabs pauses Torch until you return to the same session.';
export const canRunUserDiagnostics=actor=>['admin','reseller'].includes(actor?.role)&&actor.read_only!==true;
export const canShowOnlineTorch=(actor,row)=>canRunUserDiagnostics(actor)&&row?.online===true&&
 !row.archived&&!row.archived_at&&row.presence_source!=='pppoe_only'&&row.accounting_fresh!==false&&
 row.traffic?.status!=='restricted'&&!!row.id&&!!row.username;
export const pingSourceHelp=value=>value?.source==='nas_api'?'Probe source: NAS API, through the user’s verified current PPP interface.':'Probe source: RADIUS server, to the user’s current accounting address.';
const rate=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER;
const address=value=>typeof value==='string'&&value.length>0&&value.length<=45&&/^[0-9a-f:.]+$/i.test(value);
const port=value=>value===null||Number.isInteger(value)&&value>=0&&value<=65535;
export function validateTorchResult(value,subscriberId){
 if(!value||value.source!=='nas_api'||value.subscriber_id!==subscriberId||!address(value.target)||typeof value.at!=='string'||!Number.isFinite(Date.parse(value.at))||!Array.isArray(value.flows)||value.flows.length>100||!Number.isSafeInteger(value.packets)||value.packets<0||value.packets>512||typeof value.sample_seconds!=='number'||!Number.isFinite(value.sample_seconds)||value.sample_seconds<=0||value.sample_seconds>5||value.packet_limit!==512||typeof value.limited!=='boolean')throw Error('Invalid traffic sample');
 const flows=value.flows.map(row=>{
  if(!row||!address(row.src)||!address(row.dst)||typeof row.protocol!=='string'||!/^(TCP|UDP|ICMP|OTHER|IP (?:[0-9]{1,3}))$/i.test(row.protocol)||!port(row.src_port)||!port(row.dst_port)||!rate(row.upload_bps)||!rate(row.download_bps)||!Number.isSafeInteger(row.packets)||row.packets<1||row.packets>512)throw Error('Invalid traffic sample');
  return{src:row.src,dst:row.dst,protocol:row.protocol.toUpperCase(),src_port:row.src_port,dst_port:row.dst_port,upload_bps:row.upload_bps,download_bps:row.download_bps,packets:row.packets};
 });
 return{target:value.target,at:value.at,flows,packets:value.packets,sample_seconds:value.sample_seconds,packet_limit:512,limited:value.limited};
}
export const TORCH_MAX_SECONDS=60;
const validInterval=n=>Number.isInteger(n)&&n>=1&&n<=TORCH_MAX_SECONDS;
const BUSY_RETRY_MS=5000;
function diagnosticError(status,ping){
 if(ping){
  if(status===409)return 'The connection changed or is no longer verified. Check the subscriber and start Ping again.';
  if(status===429)return 'The diagnostic service is busy. Try again in a few seconds.';
  if(![401,403,404].includes(status))return 'The ping result could not be confirmed. Check the configured source and try again.';
 }
 switch(status){
  case 409:return 'No verified live NAS session is available. Check the user’s connection and NAS API, then run a new sample.';
  case 401:case 403:case 404:return 'Your account cannot run this diagnostic.';
  case 429:return 'The NAS is busy. Wait a few seconds before starting Torch again.';
  default:return 'The traffic sample could not be confirmed. Check the NAS API and start Torch again.';
 }
}
export function validatePingResult(value,subscriberId){
 if(!value||!['nas_api','radius'].includes(value.source)||value.subscriber_id!==subscriberId||!address(value.target)||
    typeof value.observed_at!=='string'||!Number.isFinite(Date.parse(value.observed_at))||
    ![true,false,null].includes(value.reachable)||typeof value.completed!=='boolean'||typeof value.timed_out!=='boolean'||
    typeof value.output_truncated!=='boolean')throw Error('Invalid ping sample');
 const p=value.packets,rtt=value.rtt_ms?.avg??null;
 if(p!=null&&(p.transmitted!==1||![0,1].includes(p.received)||p.loss_percent!==(1-p.received)*100||
    value.reachable!==(p.received===1)))throw Error('Invalid packet count');
 if(value.completed&&!p||rtt!=null&&(!rate(rtt)||rtt>60000||p?.received!==1))throw Error('Invalid latency');
 const measured=value.completed&&!value.output_truncated&&!value.timed_out;
 return {source:value.source,target:value.target,at:value.observed_at,
  delay:measured?rtt:null,received:measured?p.received:null,
  outcome:!measured?(value.timed_out?'Timed out':'Incomplete'):p.received?'Reply':'No reply',
  ttl:measured&&p.received&&Number.isInteger(value.ttl)&&value.ttl>0&&value.ttl<=255?value.ttl:null};
}
export const createTorchController=options=>createDiagnostic('torch',options);
export const createPingController=options=>createDiagnostic('ping',options);
function createDiagnostic(action,{request,subscriberId,operatorId,onChange=()=>{},isActive=()=>true,allowed=true,
 page=globalThis.document,view=globalThis.window}={}){
 if(typeof request!=='function'||typeof subscriberId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(subscriberId))throw new TypeError('Choose a subscriber diagnostic');
 let live=false,busy=false,result=null,error='',status='',disposed=false,turn=0;
 let timer=null,session=null,retrying=false,startedAt=0,intervalSeconds=1;
 let paused=false,visibility=0,rateTimer,expiryTimer,reading=false,readAt=0,rates=null;
 const ping=action==='ping';
 const preference=operatorId?'nexus.'+action+'.interval.'+operatorId:null;
 try{
  const saved=preference&&Number(view?.localStorage?.getItem(preference));
  if(validInterval(saved))intervalSeconds=saved;
 }catch{} // Storage may be unavailable in a private browser.
 const active=()=>!disposed&&isActive();
 const state=()=>({live,busy,result,error,status,intervalSeconds,retrying,paused,rates});
 const emit=()=>{if(active())onChange(state());};
 // A capture may take multiple seconds. Read the shared interface snapshot
 // independently, with at most one read and one capture in flight.
 const measured=()=>!ping&&live&&session?.counters&&!paused&&!disposed;
 function clearRates(){
  clearTimeout(expiryTimer);rates=null;
 }
 function showRates(value,elapsed=0){
  if(value===null){clearRates();return;}
  const {observed_at,valid_for_ms,download_bps,upload_bps}=value??{};
  const stamp=Date.parse(observed_at);
  if(typeof observed_at!=='string'||!Number.isFinite(stamp)||!Number.isInteger(valid_for_ms)||
     valid_for_ms<1||valid_for_ms>4000||!rate(download_bps)||!rate(upload_bps))throw Error('Invalid interface sample');
  if(stamp<=session.lastReading)return;
  session.lastReading=stamp;
  clearRates();
  if(elapsed>=valid_for_ms)return;
  rates={observed_at,valid_for_ms,download_bps,upload_bps};
  expiryTimer=setTimeout(()=>{rates=null;emit();},valid_for_ms-elapsed);
 }
 function scheduleRead(){
  clearTimeout(rateTimer);
  if(!measured()||reading)return;
  rateTimer=setTimeout(readRates,Math.max(0,intervalSeconds*1000-Math.max(0,Date.now()-readAt)));
 }
 async function readRates(){
  if(!measured()||reading||page?.hidden)return;
  if(!active()){stop();return;}
  const ticket=turn,epoch=visibility;
  reading=true;readAt=Date.now();
  try{
   const frame=await request('/users/'+encodeURIComponent(subscriberId)+'/torch-rates?session_id='+encodeURIComponent(session.id),
    {method:'GET',timeoutMs:3000});
   if(ticket!==turn||epoch!==visibility||!measured()||page?.hidden)return;
   if(frame?.subscriber_id!==subscriberId||frame.session_id!==session.id||frame.target!==session.target)
    throw Object.assign(Error('Session changed'),{status:409});
   showRates(frame.interface_rates,Math.max(0,Date.now()-readAt));
  }catch(failure){
   if(ticket!==turn||epoch!==visibility||!measured())return;
   if([401,403,404,409].includes(failure?.status)){
    ++turn;cancel();result=null;status='Stopped';error=diagnosticError(failure.status,false);
   }else clearRates();
  }finally{
   reading=false;
   if(!disposed){scheduleRead();emit();}
  }
 }
 function onHide(){
  if(!live||disposed)return;
  if(!active()||ping&&page?.hidden){stop();return;}
  if(ping)return;
  if(page.hidden===paused)return;
  ++visibility;paused=page.hidden;
  if(paused){
   clearTimeout(timer);clearTimeout(rateTimer);clearRates();
   result=null;status='Paused';emit();
  }else{
   status='Resuming…';emit();
   if(measured()){readAt=0;void readRates();}
   if(!busy)schedule(turn);
  }
 }
 function cancel(){
  clearTimeout(rateTimer);clearRates();paused=false;
  clearTimeout(timer);timer=null;live=false;session=null;retrying=false;
  page?.removeEventListener?.('visibilitychange',onHide);
  view?.removeEventListener?.('pagehide',stop);
  view?.removeEventListener?.('hashchange',stop);
 }
 function stop(){
  if(disposed||!live)return;
  ++turn;cancel();result=null;error='';status='Stopped';emit();
 }
 function schedule(ticket){
  clearTimeout(timer);
  // Pace request starts. A slow NAS cannot create overlapping or queued samples.
  const period=intervalSeconds*1000;
  const delay=retrying?Math.max(BUSY_RETRY_MS,period):Math.max(0,period-Math.max(0,Date.now()-startedAt));
  status=retrying?'NAS busy · Retrying in '+delay/1000+' s':'Live · '+intervalSeconds+' s refresh';
  timer=setTimeout(()=>void sample(ticket),delay);
 }
 function setIntervalSeconds(seconds){
  if(disposed||!validInterval(seconds))return false;
  intervalSeconds=seconds;
  try{if(preference)view?.localStorage?.setItem(preference,String(seconds));}catch{}
  if(live&&!paused){
   if(!busy&&!retrying)schedule(turn);
   scheduleRead();emit();
  }
  return true;
 }
 async function sample(ticket){
  if(disposed||ticket!==turn||busy||paused)return;
  if(!active()){stop();return;}
  if(page?.hidden){onHide();return;}
  const epoch=visibility;
  busy=true;startedAt=Date.now();status=live?'Live · Sampling…':'Sampling…';emit();
  try{
   const body=session?{expected_session_id:session.id}:{};
   if(ping){body.live=true;if(session)body.expected_source=result.source;}
   const raw=await request('/users/'+encodeURIComponent(subscriberId)+'/actions/'+action,{method:'POST',body,timeoutMs:ping?15000:12000});
   if(disposed||ticket!==turn)return;
   const value=ping?validatePingResult(raw,subscriberId):validateTorchResult(raw,subscriberId);
   if(live){
    if(typeof raw.session_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(raw.session_id))throw Error('Missing session');
    if(session&&(raw.session_id!==session.id||value.target!==session.target||value.source!==session.source))
     throw Object.assign(Error('Session changed'),{status:409});
    const at=Date.parse(value.at),first=!session;
    if(session&&at<=session.at)throw Error('Outdated sample');
    session??={id:raw.session_id,target:value.target,source:value.source,
      counters:!ping&&Object.hasOwn(raw,'interface_rates'),lastReading:-Infinity};
    session.at=at;
    // Preserve only the verified binding when a tab was hidden mid-capture.
    // Never paint old flows after returning or switch to another connection.
    if(epoch!==visibility||paused){
     if(first&&measured())void readRates();
     return;
    }
    if(measured()){
     // A long refresh interval can leave the shared reader idle. The capture
     // may return a fresh interface reading before the next scheduled GET.
     if(!rates&&raw.interface_rates!=null)showRates(raw.interface_rates);
     if(first){readAt=Date.now();scheduleRead();}
    }
   }
   result=value;retrying=false;status='Sample complete';
  }catch(failure){
   if(disposed||ticket!==turn)return;
   if(live&&failure?.status===429&&!retrying){
    retrying=true;
   }else{
    cancel();result=null;status='Stopped';error=diagnosticError(failure?.status,ping);
   }
  }finally{
   busy=false;
   if(!disposed){
    if(!active()||page?.hidden&&ping){cancel();result=null;status='Stopped';}
    if(live&&ticket===turn&&!paused)schedule(ticket);
    emit();
   }
  }
 }
 function begin(continuous){
  if(!allowed||!active()||busy||live||page?.hidden)return;
  live=continuous;result=null;error='';
  if(live){
   page?.addEventListener?.('visibilitychange',onHide);
   view?.addEventListener?.('pagehide',stop);
   view?.addEventListener?.('hashchange',stop);
  }
  return sample(++turn);
 }
 return{
  run:()=>begin(false),start:()=>begin(true),stop,toggle:()=>live?stop():begin(true),setIntervalSeconds,
  destroy(){disposed=true;++turn;cancel();result=null;},
  get state(){return state();}
 };
}
