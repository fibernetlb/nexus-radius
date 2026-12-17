import {trafficIntervalField} from './online-traffic.js';
export function validateLiveTrafficSettings(value){
 if(!value||typeof value.configured!=='boolean'||typeof value.radius_enabled!=='boolean'||typeof value.nas_reachable!=='boolean'||!(typeof value.nas_enabled==='boolean'||value.nas_enabled===null&&!value.nas_reachable)||value.interval_seconds!==1)throw Error('Invalid live traffic settings');
 return{configured:value.configured,radius_enabled:value.radius_enabled,nas_enabled:value.nas_enabled,nas_reachable:value.nas_reachable,interval_seconds:1};
}

export function createLiveTrafficSettingsController({request,onChange=()=>{},isActive=()=>true}={}){
 let settings=null,busy=false,error='',notice='',uncertain=false,stopped=false,turn=0;
 const active=ticket=>!stopped&&isActive()&&(ticket===undefined||ticket===turn);
 const emit=()=>{if(active())onChange({settings,busy,error,notice,uncertain});};
 async function load(){
  if(!active()||busy)return;busy=true;error='';notice='';const ticket=++turn;emit();
  try{const value=validateLiveTrafficSettings(await request('/reference/settings/live-traffic',{timeoutMs:3000}));if(active(ticket)){settings=value;uncertain=false;}}
  catch{if(active(ticket)){uncertain=true;error='Live traffic status is unavailable. Refresh status to try again.';}}
  finally{if(!stopped&&ticket===turn){busy=false;emit();}}
 }
 async function set(field,value){
  if(!['radius_enabled','nas_enabled'].includes(field)||typeof value!=='boolean')throw new TypeError('Choose a supported monitoring setting');
  if(!active()||busy||!settings?.configured||uncertain||field==='nas_enabled'&&!settings.nas_reachable)return;
  busy=true;error='';notice='';const ticket=++turn;emit();
  try{
   const current=validateLiveTrafficSettings(await request('/reference/settings/live-traffic',{method:'PATCH',body:{[field]:value},timeoutMs:3000}));
   if(!active(ticket))return;if(current[field]!==value)throw Error('Setting not confirmed');settings=current;uncertain=false;notice='Monitoring setting applied.';
  }catch{
   if(!active(ticket))return;uncertain=true;error='The monitoring change could not be confirmed. Refresh status before trying again.';
   try{const current=validateLiveTrafficSettings(await request('/reference/settings/live-traffic',{timeoutMs:3000}));if(active(ticket)){settings=current;uncertain=false;error='The request could not be confirmed. Current status has been refreshed.';}}catch{}
  }finally{if(!stopped&&ticket===turn){busy=false;emit();}}
 }
 return{load,set,destroy(){stopped=true;++turn;},get state(){return{settings,busy,error,notice,uncertain};}};
}

/** Shared controls use each dashboard's existing element, button and panel styles. */
export function createLiveTrafficSettings({request,element,button,panel,isActive=()=>true,noteClass='',actorId}={}){
 const host=element('div',{}),status=element('p',{class:noteClass}),error=element('p',{role:'alert',hidden:true}),notice=element('p',{role:'status',hidden:true}),inputs={};
 let controller;
 const fields=[['radius_enabled','RADIUS collector','Receive live interface-counter rates on the RADIUS server.'],['nas_enabled','NAS reader','Provide live PPP interface-counter measurements from the NAS.']].map(([key,label,help])=>{
  const input=element('input',{type:'checkbox','aria-label':label,onchange:()=>void controller.set(key,input.checked)});inputs[key]=input;
  const caption=element('label',{},input,element('span',{},label));Object.assign(caption.style,{display:'flex',alignItems:'center',gap:'10px',minHeight:'32px'});
  const detail=element('small',{class:noteClass},help);detail.style.display='block';return element('div',{},caption,detail);
 });
 const refresh=button('Refresh status',()=>void controller.load(),{});
 const paint=model=>{
  const value=model.settings;host.setAttribute('aria-busy',String(model.busy));
  for(const key of Object.keys(inputs)){const unknown=model.uncertain||!value||key==='nas_enabled'&&value.nas_enabled===null;inputs[key].checked=!unknown&&value[key]===true;inputs[key].indeterminate=unknown;inputs[key].disabled=model.busy||unknown||!value?.configured||key==='nas_enabled'&&!value.nas_reachable;}
  refresh.disabled=model.busy;
  status.textContent=model.busy?'Checking live traffic status…':model.uncertain?'Monitoring state is unknown.':!value?'Live traffic status has not been read.':!value.configured?'Live traffic is not configured on this installation.':`RADIUS collector: ${value.radius_enabled?'On':'Off'} · NAS reader: ${value.nas_enabled===null?'Unknown':value.nas_enabled?'On':'Off'} · NAS ${value.nas_reachable?'reachable':'unreachable'}.`;
  error.hidden=!model.error;error.textContent=model.error;notice.hidden=!model.notice;notice.textContent=model.notice;
 };
 controller=createLiveTrafficSettingsController({request,isActive,onChange:paint});
 const grid=element('div',{},...fields);Object.assign(grid.style,{display:'grid',gap:'12px'});const actions=element('div',{},refresh);actions.style.marginTop='12px';
 status.style.marginBottom='12px';
 const interval=element('div',{},trafficIntervalField(element,actorId),element('div',{class:noteClass},'Applies to your dashboard in this browser. The default is 2 seconds.'));
 grid.prepend(interval);
 host.append(panel('Live Traffic',element('p',{class:noteClass},'Select Live beside a user to watch download and upload. Changing monitoring settings keeps PPPoE sessions connected.'),status,grid,error,notice,actions));
 paint(controller.state);return{element:host,load:controller.load,destroy:controller.destroy};
}
