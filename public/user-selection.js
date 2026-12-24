import {referenceElement as el,referenceButton as button,referenceDialog as dialog} from './reference-layout.js';
import {userActionButton} from './user-action-icons.js';

const actions=new Map([
  ['activate',['Activate','Active status still requires valid service and normal login checks.']],
  ['suspend',['Suspend','Stops access and can disconnect active sessions.']],
  ['disconnect',['Disconnect','Requests disconnection of current sessions. Users with valid service can reconnect.']],
  ['reset-mac',['Reset MAC','Clears the saved Device MAC and login restriction. Removing an active binding can reconnect users.']],
  ['reset-fup',['Reset daily FUP','Grants complimentary daily quota. Paid resets require the individual account form.']],
  ['reset-monthly-quota',['Reset monthly FUP','Grants a complimentary monthly quota reset.']],
  ['add-days',['Add days','Extends service without charging customers or resellers.']]
]);
const grants=new Set(['reset-fup','reset-monthly-quota','add-days']);
const permitted=(actor,action)=>!!actor&&!actor.read_only&&actions.has(action)&&
  (actor.role==='admin'||actor.role==='reseller'&&(!grants.has(action)||actor.navigation_permissions?.includes({'add-days':'add_days_users','reset-fup':'resetfup_users','reset-monthly-quota':'reset_monthly_quota_users'}[action])));
const endpoint=id=>'/users/'+encodeURIComponent(id);
function validateSelection(rows){
  if(!Array.isArray(rows)||!rows.length||rows.length>10000)throw Error('Choose 1 to 10,000 users for this action.');
  if(rows.some(r=>!r?.id||!r.username)||new Set(rows.map(r=>r.id)).size!==rows.length)
    throw Error('Select distinct users and try again.');
}


// Keep workbook downloads and previews tied to the same reviewed accounts.
// A missing, replaced or stale selection must never fall back to the full list.
export function selectedDirectory(items,selection){
  if(!selection?.length)return items;
  validateSelection(selection);
  const byId=new Map(items.map(item=>[item.id,item]));
  if(byId.size!==items.length)throw Error('The user list contains duplicate rows. Reload and select again.');
  return selection.map(row=>{
    const item=byId.get(row.id);
    if(!item||item.username!==row.username||!Number.isSafeInteger(item.revision)||
      row.revision!=null&&row.revision!==item.revision||row.status!=null&&item.status!=null&&row.status!==item.status)
      throw Error(row.username+' changed or is unavailable. Reload and select again.');
    return item;
  });
}

const groupSize=100;
async function prepareGroups({actor,request,rows,action,reason,days,onProgress,active}){
  const check=()=>{
    if(!permitted(actor,action)||!active())throw Error('The page or your access changed. Reload and select again.');
  };
  const progress=(phase,done)=>onProgress({phase,done,total:rows.length});
  const identity=({id,username,revision,status})=>({id,username,revision,status});
  let snapshot=rows.map(identity);
  check();
  if(snapshot.some(row=>row.revision==null||row.status==null)){
    const data=await request('/users/directory?status=all&line_type=all');
    snapshot=selectedDirectory(data.items,snapshot).map(identity);
  }
  const extra=grants.has(action)?{reason:reason.trim(),confirm_complimentary:true,...(action==='add-days'?{days}:{})}:{};
  const target=action==='activate'?'active':action==='suspend'?'suspended':null;
  const groups=[];
  async function submit(group,dry_run){
    const body={action,dry_run,rows:group.rows,...extra,...(dry_run?{}:{request_id:crypto.randomUUID()})};
    const result=await request('/users/selection',{method:'POST',body});
    if(!result?.atomic||result.action!==action||result.dry_run!==dry_run||result.total!==group.rows.length||
      result.unchanged!==group.unchanged||result.completed!==group.rows.length-group.unchanged||
      !Number.isSafeInteger(result.queued)||result.queued<0)throw Error('The server did not confirm this group.');
    return result;
  }
  for(let start=0;start<snapshot.length;start+=groupSize){
    check();
    const batch=snapshot.slice(start,start+groupSize);
    const group={rows:batch,unchanged:target?batch.filter(row=>row.status===target).length:0,start};
    await submit(group,true);
    groups.push(group);
    progress('Checking',start+batch.length);
  }
  async function post(){
    const result={completed:0,unchanged:0,queued:0,unprocessed:0,uncertain:0,failures:[]};
    for(const group of groups){
      const count=group.rows.length;
      let submitted=false;
      try{
        check();
        if(count===group.unchanged)result.unchanged+=count;
        else{
          submitted=true;
          const reply=await submit(group,false);
          result.completed+=reply.completed;
          result.unchanged+=reply.unchanged;
          result.queued+=reply.queued;
        }
      }catch(error){
        const uncertain=submitted&&(error.pendingIntent||!(error.status>=400&&error.status<500));
        result.uncertain=uncertain?count:0;
        result.unprocessed=snapshot.length-group.start-result.uncertain;
        const label='Users '+(group.start+1)+'–'+(group.start+count)+' ('+group.rows[0].username+' to '+group.rows.at(-1).username+')';
        result.failures.push({username:label,message:error.message+(uncertain?' Verify this group before trying again.':'')});
        break;
      }
      progress('Processed',group.start+count);
    }
    return result;
  }
  let once;
  return {execute:()=>once??=post()};
}

function selectionNames(snapshot){
  const names=el('div',{class:'us-names'});
  let offset=0;
  const draw=()=>names.replaceChildren(...snapshot.slice(offset,offset+groupSize).map(u=>el('span',{},u.username)));
  draw();
  if(snapshot.length<=groupSize)return names;
  const label=el('span',{'aria-live':'polite'});
  const move=delta=>{
    offset=Math.max(0,Math.min(Math.floor((snapshot.length-1)/groupSize)*groupSize,offset+delta));
    label.textContent=(offset+1)+'–'+Math.min(offset+groupSize,snapshot.length)+' of '+snapshot.length;
    draw();names.scrollTop=0;
  };
  const prev=button('Previous',()=>move(-groupSize),{variant:'quiet'});
  const next=button('Next',()=>move(groupSize),{variant:'quiet'});
  move(0);
  return el('div',{},names,el('div',{class:'us-actions'},prev,label,next));
}

// Confirm the same identities and versions the operator selected. Do not
// construct batch bodies from complete profile objects.
export async function prepareSelection({actor,request,rows,action,reason='',days,onProgress=()=>{},active=()=>true}){
  if(!permitted(actor,action))throw Error('This action is unavailable for your account.');
  validateSelection(rows);
  if(grants.has(action)&&(reason.trim().length<3||reason.length>1000))throw Error('Enter a reason of 3 to 1000 characters.');
  if(action==='add-days'&&(!Number.isInteger(days)||days<1||days>366))throw Error('Choose 1 to 366 days.');
  if(rows.length>groupSize)return prepareGroups({actor,request,rows,action,reason,days,onProgress,active});
  const checked=[];
  for(let index=0;index<rows.length;index+=4){
    const batch=await Promise.all(rows.slice(index,index+4).map(async row=>{
      const {user,revision,controls}=await request(endpoint(row.id));
      if(!user||user.id!==row.id||user.username!==row.username||!Number.isInteger(revision)||
         row.revision!=null&&row.revision!==revision||row.status!=null&&row.status!==user.status)
        throw Error(row.username+' changed. Reload the list and select again.');
      if(user.archived_at||user.archived)throw Error(row.username+' is archived.');
      if(action==='reset-fup'&&controls?.daily_reset_charge)throw Error(row.username+' requires a paid reset. Review the charge under individual Actions.');
      return {id:user.id,username:user.username,revision,status:user.status};
    }));
    checked.push(...batch);
  }
  const target=action==='activate'?'active':action==='suspend'?'suspended':null;
  const changes=target?checked.filter(r=>r.status!==target).map(({id,revision})=>({id,revision,status:target})):null;
  if(changes?.length)await request('/users/bulk',{method:'POST',body:{mode:'update',dry_run:true,rows:changes}});
  const post=async()=>{
    if(!permitted(actor,action))throw Error('Your access has changed. Reload the page.');
    if(changes){
      if(changes.length)await request('/users/bulk',{method:'POST',body:{mode:'update',dry_run:false,rows:changes,request_id:crypto.randomUUID()}});
      return {completed:changes.length,unchanged:checked.length-changes.length,failures:[]};
    }
    let completed=0,queued=0;
    const failures=[];
    for(const row of checked){
      const disconnect=action==='disconnect',path=endpoint(row.id)+(disconnect?'/disconnect':'/actions/'+action);
      const body={request_id:crypto.randomUUID()};
      if(disconnect)body.revision=row.revision;
      if(grants.has(action))Object.assign(body,{reason:reason.trim(),confirm_complimentary:true,...(action==='add-days'?{days}:{})});
      try {
        const result=await request(path,{method:'POST',body});
        completed++;queued+=result?.queued_sessions||0;
      }catch(error){
        failures.push({id:row.id,username:row.username,message:error.message});
        if(error.pendingIntent||error.status===401||error.status===403)break;
      }
    }
    return{completed,queued,failures,unprocessed:checked.length-completed-failures.length};
  };
  let once;
  return {execute:()=>once??=post()};
}

export function createUserSelection({actor,request,toast,refresh,clear,openBulk,openSingle}){
  let selected=[];
  const count=el('span',{'aria-live':'polite'}),reset=button('Clear selection',()=>clear(),{variant:'quiet'});
  const open=button('Actions',()=>show(),{variant:'primary',disabled:true});
  const element=el('div',{class:'us-selection'},count,reset,open);
  const update=rows=>{
    selected=rows;
    count.textContent=rows.length===0?'Select users by clicking rows':rows.length+' '+(rows.length===1?'user':'users')+' selected';
    reset.hidden=!rows.length;open.disabled=!rows.length||!!actor.read_only;
  };
  function show(){
    if(actor.read_only||!selected.length)return;
    const snapshot=selected.map(({id,username,status,revision})=>({id,username,status,revision}));
    if(snapshot.length===1&&openSingle)return openSingle(snapshot[0]);
    try{validateSelection(snapshot);}catch(error){toast(error.message,true);return;}
    const box=el('div',{class:'us-content'}),heading='Actions · '+snapshot.length+(snapshot.length===1?' user':' users');
    const targets=selectionNames(snapshot);
    let busy=false,changed=false;
    const panel=dialog(heading,el('div',{},targets,box),{className:'us-dialog',onClose:()=>{
      panel.remove();
      if(changed&&element.isConnected){clear();refresh();}
    }});
    const cancel=e=>{if(busy)e.preventDefault();};
    panel.addEventListener('cancel',cancel);
    panel.addEventListener('click',e=>{if(busy&&e.target===panel)e.stopImmediatePropagation();},true);
    function menu(){
      box.replaceChildren(el('div',{class:'us-menu'},
        [...actions].filter(([id])=>permitted(actor,id)).map(([id,[label]])=>userActionButton(label,()=>review(id))),
        openBulk?userActionButton('Change Bulk',()=>{panel.close();openBulk(snapshot.map(u=>u.id),snapshot);}):null));
    }
    function review(action){
      const [label,description]=actions.get(action);
      const reason=grants.has(action)?el('textarea',{'aria-label':'Reason',required:true,maxlength:1000,rows:2}):null;
      const days=action==='add-days'?el('input',{type:'number',min:1,max:366,step:1,value:1,'aria-label':'Days'}):null;
      const status=el('p',{role:'status',class:'us-status'});
      const apply=button('Confirm '+label.toLowerCase(),async()=>{
        if(busy||!element.isConnected)return;
        busy=true;status.textContent='Checking selected users…';
        for(const c of panel.querySelectorAll('button,input,textarea'))c.disabled=true;
        try{
          const prepared=await prepareSelection({actor,request,rows:snapshot,action,reason:reason?.value,days:days?Number(days.value):undefined,
            active:()=>panel.isConnected&&element.isConnected,onProgress:({phase,done,total})=>{status.textContent=phase+' '+done.toLocaleString()+' of '+total.toLocaleString()+'…';}});
          if(!panel.isConnected||!element.isConnected)return;
          status.textContent='Applying '+label.toLowerCase()+'…';
          const result=await prepared.execute();
          changed=result.completed>0||result.uncertain>0;
          const summary=[result.completed+' completed',result.unchanged?result.unchanged+' already in that state':'',
            (action==='disconnect'||action==='reset-mac')?result.queued+' sessions queued':'',result.uncertain?result.uncertain+' unconfirmed':'',result.unprocessed?result.unprocessed+' unprocessed':''].filter(Boolean).join(' · ');
          if(!result.failures.length){
            toast(summary);panel.close();
          }else{
            box.replaceChildren(el('p',{role:'status'},summary),el('ul',{},result.failures.map(f=>el('li',{},f.username+' · '+f.message))),button('Close results',()=>panel.close()));
          }
        }catch(error){
          status.setAttribute('role','alert');status.textContent=error.message;
          if(error.pendingIntent){status.textContent+=' Review the pending action before trying again.';apply.hidden=true;}
        }finally{
          busy=false;for(const c of panel.querySelectorAll('button,input,textarea'))c.disabled=false;
        }
      },{variant:['disconnect','suspend','reset-mac'].includes(action)?'danger':'primary'});
      box.replaceChildren(el('h3',{},label),el('p',{},description),
        ...(snapshot.length>groupSize?[el('p',{},'All users are checked first. Changes are saved in groups of up to 100. If a group fails, earlier groups stay saved. Keep this page open.')]:[]),
        ...(days?[el('label',{},'Days',days)]:[]),...(reason?[el('label',{},'Reason',reason)]:[]),
        status,el('div',{class:'us-actions'},button('Back',menu),apply));
      (reason||days||apply).focus();
    }
    menu();document.body.append(panel);panel.showModal();
  }
  update([]);
  return {element,update,show};
}
