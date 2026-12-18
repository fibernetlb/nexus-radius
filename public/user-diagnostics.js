export const TORCH_HELP='One short NAS sample for the user’s verified current PPP session. Rates are sampled estimates. Packet payloads are not displayed.';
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
export function createTorchController({request,subscriberId,onChange=()=>{},isActive=()=>true,allowed=true}={}){
 if(typeof request!=='function'||typeof subscriberId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(subscriberId))throw new TypeError('Choose a subscriber diagnostic');
 let busy=false,result=null,error='',disposed=false,turn=0;
 const active=ticket=>!disposed&&isActive()&&(ticket===undefined||ticket===turn);
 const emit=()=>{if(active())onChange({busy,result,error});};
 return{async run(){
  if(!allowed||!active()||busy)return;const ticket=++turn;busy=true;result=null;error='';emit();
  try{const value=validateTorchResult(await request('/users/'+encodeURIComponent(subscriberId)+'/actions/torch',{method:'POST',body:{},timeoutMs:12000}),subscriberId);if(active(ticket))result=value;}
  catch(failure){if(active(ticket))error=failure?.status===409?'No verified live NAS session is available. Check the user’s connection and NAS API, then run a new sample.':failure?.status===403?'Your account cannot run this diagnostic.':failure?.status===429?'A diagnostic is already running or was requested too recently. Wait a few seconds before running another sample.':'The traffic sample could not be confirmed. Check the NAS API and run a new sample when ready.';}
  finally{if(!disposed&&ticket===turn){busy=false;emit();}}
 },destroy(){disposed=true;++turn;result=null;},get state(){return{busy,result,error};}};
}
