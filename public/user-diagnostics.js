export const TORCH_HELP='Rates are estimates. A slow NAS can delay the next sample. Hiding this tab or closing Torch stops live updates.';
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
function diagnosticError(status){
 switch(status){
  case 409:return 'No verified live NAS session is available. Check the user’s connection and NAS API, then run a new sample.';
  case 401:case 403:case 404:return 'Your account cannot run this diagnostic.';
  case 429:return 'The NAS is busy. Wait a few seconds before starting Torch again.';
  default:return 'The traffic sample could not be confirmed. Check the NAS API and start Torch again.';
 }
}
export function createTorchController({request,subscriberId,operatorId,onChange=()=>{},isActive=()=>true,allowed=true,
 page=globalThis.document,view=globalThis.window}={}){
 if(typeof request!=='function'||typeof subscriberId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(subscriberId))throw new TypeError('Choose a subscriber diagnostic');
 let live=false,busy=false,result=null,error='',status='',disposed=false,turn=0;
 let timer=null,session=null,retrying=false,startedAt=0,intervalSeconds=1;
 const preference=operatorId?'nexus.torch.interval.'+operatorId:null;
 try{
  const saved=preference&&Number(view?.localStorage?.getItem(preference));
  if(validInterval(saved))intervalSeconds=saved;
 }catch{} // Storage may be unavailable in a private browser.
 const active=()=>!disposed&&isActive();
 const state=()=>({live,busy,result,error,status,intervalSeconds});
 const emit=()=>{if(active())onChange(state());};
 const onHide=()=>{if(page?.hidden)stop();};
 function cancel(){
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
  if(live&&!busy&&!retrying){schedule(turn);emit();}
  return true;
 }
 async function sample(ticket){
  if(disposed||ticket!==turn||busy)return;
  if(!active()||page?.hidden){stop();return;}
  busy=true;startedAt=Date.now();status=live?'Live · Sampling…':'Sampling…';emit();
  try{
   const body=session?{expected_session_id:session}:{};
   const raw=await request('/users/'+encodeURIComponent(subscriberId)+'/actions/torch',{method:'POST',body,timeoutMs:12000});
   if(disposed||ticket!==turn)return;
   const value=validateTorchResult(raw,subscriberId);
   if(live){
    if(typeof raw.session_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(raw.session_id))throw Error('Missing session');
    if(session&&(raw.session_id!==session||value.target!==result.target))
     throw Object.assign(Error('Session changed'),{status:409});
    if(result&&Date.parse(value.at)<=Date.parse(result.at))throw Error('Outdated sample');
    session=raw.session_id;
   }
   result=value;retrying=false;status='Sample complete';
  }catch(failure){
   if(disposed||ticket!==turn)return;
   if(live&&failure?.status===429&&!retrying){
    retrying=true;
   }else{
    cancel();result=null;status='Stopped';error=diagnosticError(failure?.status);
   }
  }finally{
   busy=false;
   if(!disposed){
    if(!active()||page?.hidden){cancel();result=null;status='Stopped';}
    if(live&&ticket===turn)schedule(ticket);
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
