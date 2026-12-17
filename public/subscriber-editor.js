import {referenceElement as el, referenceForm} from './reference-layout.js';
import {personalCopy} from './personal-copy.js';

const paid=user=>Date.parse(user.valid_until)>Date.now();
const locked=(user,actor)=>actor?.role!=='admin'||actor.read_only||user.online||user.archived_at||user.line_cancelled;
const plainFields=['name','email','mobile','nationality','landline','address','region','building','cable_tag',
  'line_type','line_id','tenant_name','tenant_phone','note','switch_name','collector_name','device','mac_address'];
const item=(value,label)=>({value,label});
const has=(obj,name)=>Object.hasOwn(obj,name);
const stored=(user,key)=>key==='framed_ip'?user.configured_framed_ip:
  key==='mac_address'?(user.profile_mac_address??user.mac_address):user[key];
const prices=(user,actor)=>user.own_price_editable??(actor.role==='admin');
const canCorrect=(u,actor,allowed)=>allowed&&actor.role==='admin'&&!actor.read_only&&!u.archived_at;
const dateLabel=value=>value?new Date(value).toLocaleString():'No paid period';
// datetime-local omits a zero seconds component. Preserve the original instant
// (including milliseconds or a repeated DST hour) when its display is unchanged.
const normalTime=value=>value.replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'').replace(/(T\d\d:\d\d):00$/,'$1');
function localExpiry(value){
  const time=Date.parse(value);
  if(!Number.isFinite(time))return '';
  const local=new Date(time-new Date(time).getTimezoneOffset()*60000).toISOString().slice(0,-1);
  return normalTime(local);
}
function expiryInstant(value){
  if(value==='')return null;
  const time=new Date(value);
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?$/.test(value)||!Number.isFinite(time.getTime())||
    time.getUTCFullYear()<1900||time.getUTCFullYear()>9998)
    throw Error('Choose a valid expiry date and time.');
  const result=time.toISOString();
  if(normalTime(value)!==localExpiry(result))throw Error('That date or time does not exist in your local timezone.');
  return result;
}
const sameOwner=(a,b)=>(a||null)===(b||null);
const corrections=(u,v)=>{
  const changes={};
  if(has(v,'reseller_id')&&!sameOwner(u.reseller_id,v.reseller_id))changes.reseller_id=v.reseller_id||null;
  if(has(v,'valid_until')&&normalTime(v.valid_until)!==localExpiry(u.valid_until))changes.valid_until=expiryInstant(v.valid_until);
  if(u.line_cancelled&&v.restore_line)changes.restore_line=true;
  return changes;
};
const currentChoice=(rows,value,label)=>{
  const options=rows.map(r=>item(r.id,r.name));
  if(value&&!options.some(o=>o.value===value))options.unshift(item(value,label||'Current selection'));
  return options;
};

export function subscriberFields({user:u,actor,plans,customers,currency='USD',resellers,allowCorrections=false}){
  const fields=[];
  const group=label=>fields.push({type:'section',label});
  function add(name,label,config={}){
    fields.push({name,label,value:stored(u,name)??'',...config,
      disabled:Boolean(actor.read_only||config.disabled)});
  }
  const select=(name,label,options,config={})=>add(name,label,{type:'select',options,...config});
  const canPrice=prices(u,actor);
  group('Account');
  add('username','PPP username',{required:true,disabled:locked(u,actor),autocomplete:'off',props:{maxlength:64},
    help:u.online?'Rename when offline.':actor.role!=='admin'?'Only an administrator can rename a login.':undefined});
  add('password','PPP password',{type:'password',value:'',revealPassword:true,props:{minlength:1},autocomplete:'new-password',
    savedPassword:!u.provisioning_required,disabled:u.archived_at||u.line_cancelled,
    help:u.provisioning_required?'PPP login is off until a password is set.':undefined});
  add('name','Full name',{required:true,props:{maxlength:120}});
  select('status','Account access',[item('active','Active'),item('suspended','Stopped')],{disabled:u.archived_at||u.line_cancelled});
  group('Service & billing');
  select('plan_id','Service plan',currentChoice(plans||[],u.plan_id,u.plan_name),{required:true,disabled:paid(u)||!plans,
    help:paid(u)?'Use Change Service for a paid period.':!plans?'Plans unavailable. Reopen to retry.':undefined});
  const owner=u.reseller_username||u.reseller_name||(u.reseller_id?'Assigned reseller':'Direct account');
  if(canCorrect(u,actor,allowCorrections)){
    const active=(resellers||[]).filter(r=>r.status==='active'&&!r.deleted_at)
      .map(r=>({id:r.id,name:[r.login||r.email,r.name].filter(Boolean).join(' · ')}))
      .sort((a,b)=>a.name.localeCompare(b.name));
    select('reseller_id','Reseller',[item('','Direct account'),...currentChoice(active,u.reseller_id,owner)],{
      disabled:!resellers,help:resellers?undefined:'Resellers unavailable. Reopen to retry.'});
    add('valid_until','Expiry date',{type:'datetime-local',step:'any',value:localExpiry(u.valid_until),
      help:'Local time · '+Intl.DateTimeFormat().resolvedOptions().timeZone});
  }else{
    add('owner','Reseller',{value:owner,disabled:true});
    add('expiry','Expiry date',{value:dateLabel(u.valid_until),disabled:true,help:'Use Renew or Add Days in Actions.'});
  }
  add('collector_name','Collector');
  add('own_price','Custom price',{type:'checkbox',value:!!u.own_price,disabled:!canPrice});
  add('own_price_cents','Price ('+currency+')',{type:'number',value:u.own_price_cents==null?'':u.own_price_cents/100,min:0,max:10000000,step:.01,disabled:!canPrice});
  add('discount_percent','Customer discount (%)',{type:'number',min:0,max:100,step:.01,value:u.discount_percent??0,disabled:!u.discount_supported,
    help:!u.discount_supported?'Requires separate customer billing.':undefined});
  add('invoice_due_days','Invoice due after (days)',{type:'number',min:0,max:3650,step:1,required:true,value:u.invoice_due_days??1});
  if(canCorrect(u,actor,allowCorrections)){
    if(u.line_cancelled)add('restore_line','Restore cancelled line',{type:'checkbox',value:false,help:'The account stays stopped until you activate it.'});
    add('correction_reason','Reason for correction',{value:'',wide:true,props:{minlength:3,maxlength:300},placeholder:'Explain the change for the audit trail'});
  }
  group('Customer & contact');
  const matching=(customers||[]).filter(c=>(c.reseller_id??null)===(u.reseller_id??null));
  select('customer_id','Linked customer',[item('','No customer'),...currentChoice(matching,u.customer_id,u.customer_name)],{
    disabled:!customers,help:!customers?'Customers unavailable. Current link retained.':undefined});
  add('mobile','Mobile',{type:'tel'});
  add('landline','Landline',{type:'tel'});
  add('email','Email',{props:{inputmode:'email',maxlength:254}});
  add('nationality','Nationality');
  add('tenant_name','Tenant name');
  add('tenant_phone','Tenant phone',{type:'tel'});
  add('note','Notes',{type:'textarea',rows:2,wide:true,props:{maxlength:2000}});
  group('Location');
  add('address','Street address',{props:{maxlength:500}});
  add('region','Region');
  add('building','Building');
  add('latitude','Latitude',{type:'number',min:-90,max:90,step:'any'});
  add('longitude','Longitude',{type:'number',min:-180,max:180,step:'any'});
  group('Line & network');
  select('line_type','Line type',[item('none','None'),item('fiber','Fiber'),item('dsl','DSL')],{value:u.line_type||'none'});
  add('line_id','Line ID');
  add('cable_tag','Cable tag');
  add('switch_name','Switch');
  add('device','Device');
  add('mac_address','Device MAC',{disabled:u.mac_binding_active,help:u.mac_binding_active?'Bound to '+u.mac_address+'. Use Bind MAC or Reset MAC in Actions.':'Inventory only. Use Bind MAC to restrict access.'});
  add('framed_ip','Static IPv4',{disabled:!!u.leased_framed_ip,autocomplete:'off',help:u.leased_framed_ip?'Leased address '+u.leased_framed_ip:'Leave both address fields blank for NAS defaults.'});
  add('framed_pool','NAS address pool',{disabled:!!u.leased_framed_ip,autocomplete:'off',props:{maxlength:64}});
  return fields;
}

// Compare typed values to the exact record loaded. Never post a computed IP,
// an unrelated field, a stored password or a disabled financial setting.
export function subscriberPatch({user:u,actor,revision,values:v,allowCorrections=false}){
  if(actor.read_only)throw Error('This account is read-only.');
  const patch={revision};
  const changed=(key,initial=stored(u,key),value=v[key])=>{
    if(has(v,key)&&(value??'')!==(initial??''))patch[key]=value;
  };
  for(const key of plainFields){
    if(key==='mac_address'&&u.mac_binding_active)continue;
    if(key==='line_id'&&(v.line_type??u.line_type)==='none')continue;
    if(key==='line_type'&&!u.line_type&&v.line_type==='none')continue;
    changed(key);
  }
  if(!locked(u,actor)&&has(v,'username')&&v.username!==u.username){
    patch.username=v.username;
    patch.original_username=u.username;
  }
  if(!u.archived_at&&!u.line_cancelled){
    if(v.password)patch.password=v.password;
    changed('status');
  }
  if(!paid(u)&&v.plan_id)changed('plan_id');
  changed('customer_id',u.customer_id,v.customer_id||null);
  for(const key of ['latitude','longitude'])changed(key,u[key],v[key]===''?null:v[key]);
  if(has(patch,'latitude')||has(patch,'longitude')){
    const coords=['latitude','longitude'].map(k=>has(patch,k)?patch[k]:u[k]);
    if((coords[0]==null)!==(coords[1]==null))throw Error('Set both latitude and longitude or clear both.');
  }
  if(!u.leased_framed_ip){
    for(const key of ['framed_ip','framed_pool'])changed(key,stored(u,key),v[key]?.trim()||null);
    if((has(patch,'framed_ip')?patch.framed_ip:u.configured_framed_ip)&&
       (has(patch,'framed_pool')?patch.framed_pool:u.framed_pool))throw Error('Choose a static IP or an address pool. Clear the other field to continue.');
  }
  if(prices(u,actor)){
    changed('own_price',!!u.own_price);
    if((v.own_price??u.own_price)&&has(v,'own_price_cents')){
      const raw=v.own_price_cents*100,cents=Math.round(raw);
      if(v.own_price_cents==null||v.own_price_cents===''||!Number.isSafeInteger(cents)||cents<0||cents>1000000000||Math.abs(raw-cents)>0.00001)
        throw Error('Enter a custom price with up to two decimal places.');
      changed('own_price_cents',u.own_price_cents,cents);
    }
  }
  if(u.discount_supported)changed('discount_percent',u.discount_percent??0);
  changed('invoice_due_days',u.invoice_due_days??1);
  if(canCorrect(u,actor,allowCorrections)){
    const changes=corrections(u,v);
    if(Object.keys(changes).length){
      if(has(patch,'plan_id'))throw Error('Save the plan change separately before making a correction.');
      patch.admin_correction={expected_reseller_id:u.reseller_id??null,expected_valid_until:u.valid_until??null,
        expected_plan_id:u.plan_id,...changes,reason:v.correction_reason?.trim()||'',preview:true};
    }
  }
  return patch;
}

// Customer lists may be paginated. Keep the existing link intact if a page
// cannot be read, and let the rest of the profile remain editable.
async function customerChoices(api){
  const page=n=>api('/reference/customers?page_size=500&page='+n);
  const first=await page(1);
  if(Array.isArray(first))return first;
  if(!Array.isArray(first?.items)||first.total>10000)return null;
  const rows=first.items.slice();
  if(rows.length<first.total){
    if(!Number.isInteger(first.page_size)||first.page_size<1)return null;
    for(let i=2;i<=Math.ceil(first.total/first.page_size);i++)rows.push(...(await page(i)).items);
    if(rows.length!==first.total)return null;
  }
  return rows;
}

export async function subscriberEditor({api,data,actor,currency,onSaved,onCancel,onActions,onChangeService}){
  const {user,revision}=data;
  const allowCorrections=canCorrect(user,actor,data.capabilities?.admin_correction);
  const [plans,customers,resellers]=await Promise.all([
    paid(user)?null:api('/plans').catch(()=>null),customerChoices(api).catch(()=>null),
    allowCorrections?api('/resellers').catch(()=>null):null
  ]);
  const fields=subscriberFields({user,actor,plans,customers,currency,resellers,allowCorrections});
  const note=el('p',{role:'alert',class:'se-error',hidden:true,tabindex:-1});
  const live=el('span',{class:'se-state',role:'status'},'');
  const save=el('button',{type:'submit',class:'se-save'},'Save changes');
  const discard=el('button',{type:'button',class:'se-button',onclick:onCancel},'Discard changes');
  const approve=el('input',{type:'checkbox'});
  const warning=el('label',{class:'se-warning',hidden:true},approve,
    'I understand that this change can interrupt service or change the next bill.');
  const more=onActions?el('button',{type:'button',class:'se-button',onclick:onActions},'Service actions'):null;
  const changePlan=paid(user)&&onChangeService&&!actor.read_only?
    el('button',{type:'button',class:'se-button',onclick:()=>onChangeService()},'Change Service'):null;
  const impact=el('div',{class:'se-review',hidden:true,role:'status'});
  let saving=false,review=null;
  const form=referenceForm(fields,{className:'se-grid',actions:[impact,warning,note,live,discard,save],onSubmit:submit});
  const controls=form.controls;
  const control=name=>controls.get(name);
  const afterPassword=personalCopy(control('password'),{actor,api,kind:'subscriber',id:user.id});
  const values=()=>Object.fromEntries([...controls].filter(([,c])=>!c.disabled).map(([key,c])=>
    [key,c.type==='checkbox'?c.checked:c.type==='number'?(c.value===''?null:Number(c.value)):c.value]));
  const patch=()=>subscriberPatch({user,actor,revision,values:values(),allowCorrections});
  const reason=control('correction_reason');
  const assignment=control('reseller_id'),linked=control('customer_id');
  const choices=new Map([[user.reseller_id||'',user.customer_id||'']]);
  let currentOwner=user.reseller_id||'';
  function updateOwner(){
    if(!assignment||assignment.value===currentOwner||!customers)return;
    choices.set(currentOwner,linked.value);
    currentOwner=assignment.value;
    const matching=customers.filter(c=>sameOwner(c.reseller_id,currentOwner));
    const initial=sameOwner(user.reseller_id,currentOwner)?user.customer_id:null;
    const options=currentChoice(matching,initial,user.customer_name);
    linked.replaceChildren(el('option',{value:''},'No customer'),...options.map(o=>el('option',{value:o.value},o.label)));
    linked.value=choices.get(currentOwner)||'';
  }
  function showReview(body,summary){
    const lines=[],change=body.admin_correction;
    if(has(change,'reseller_id')){
      lines.push('The subscriber record and access will move to '+assignment.selectedOptions[0].textContent+'.');
      if(user.customer_id)lines.push('The old customer link will be removed.');
    }
    if(has(change,'valid_until'))lines.push('Expiry changes from '+dateLabel(user.valid_until)+' to '+dateLabel(summary.valid_until)+'.');
    if(summary.restore_line)lines.push('The restored line will stay stopped until activated.');
    if(summary.invoice){
      const i=summary.invoice,price=(value,code)=>code+' '+(value/100).toFixed(2);
      lines.push('Pending invoice '+i.number+' will be updated from '+price(i.previous_cents,i.previous_currency)+' to '+price(i.amount_cents,i.currency)+'.');
      if(i.customer_total_cents!=null)lines.push('Customer total on payment will be '+price(i.customer_total_cents,i.currency)+'.');
      if(i.period_end)lines.push('The invoiced period ends on '+dateLabel(i.period_end)+'.');
    }
    lines.push('This correction makes no payment, refund or wallet entry.');
    impact.textContent=lines.join(' ');
    impact.hidden=false;
    review=summary;
  }
  function refresh(){
    if(saving)return;
    updateOwner();
    control('line_id').disabled=actor.read_only||control('line_type').value==='none';
    control('own_price_cents').disabled=actor.read_only||!prices(user,actor)||!control('own_price').checked;
    control('own_price_cents').required=!control('own_price_cents').disabled;
    const impactful=['username','status','plan_id','framed_ip','framed_pool'].some(k=>{
      const input=control(k);
      return !input.disabled&&input.value!==(stored(user,k)??'');
    });
    let count=0,invalid=false,correcting=false;
    try{
      const edits=patch();
      correcting=!!edits.admin_correction;
      count=Object.keys(edits).filter(k=>!['revision','original_username','admin_correction'].includes(k)).length;
      if(correcting)count+=Object.keys(edits.admin_correction).filter(k=>['reseller_id','valid_until','restore_line'].includes(k)).length;
    }
    catch{invalid=true;}
    if(reason){
      reason.closest('.rf-field').hidden=!correcting;
      reason.disabled=!correcting;
      reason.required=correcting;
    }
    warning.hidden=correcting?!review:!impactful;
    if(warning.hidden)approve.checked=false;
    save.textContent=correcting?(review?'Confirm and save':'Review changes'):'Save changes';
    live.textContent=invalid?'Review changes':count?count+(count===1?' change':' changes'):'No changes';
    save.disabled=actor.read_only||(!count&&!invalid);
    if(more)more.disabled=!!count||invalid;
    if(changePlan)changePlan.disabled=!!count||invalid;
  }
  function changed(event){
    note.hidden=true;
    if(event.target!==approve){
      approve.checked=false;
      review=null;
      impact.hidden=true;
    }
    refresh();
  }
  function error(message){
    note.textContent=message;
    note.hidden=false;
    note.focus();
  }
  async function submit(){
    if(saving||actor.read_only)return;
    refresh();
    if(save.disabled)return;
    if(!warning.hidden&&!approve.checked){error('Confirm the service change before saving.');approve.focus();return;}
    let body;
    try{body=patch();}catch(e){error(e.message);return;}
    saving=true;
    const preview=body.admin_correction&&!review;
    if(preview)delete body.password;
    else if(body.admin_correction)Object.assign(body.admin_correction,{preview:false,review_token:review.review_token});
    const enabled=[...controls.values(),save,discard,approve,more,changePlan].filter(c=>c&&!c.disabled);
    for(const field of enabled)field.disabled=true;
    save.textContent=preview?'Reviewing…':'Saving…';
    form.setAttribute('aria-busy','true');
    note.hidden=true;
    let result;
    try{
      result=await api('/reference/users/'+encodeURIComponent(user.id),{method:'PATCH',body});
      if(preview){
        if(!result.correction_preview?.review_token)throw Error('Review unavailable. Reload the subscriber and try again.');
        showReview(body,result.correction_preview);
        for(const field of enabled)field.disabled=false;
        saving=false;
        form.removeAttribute('aria-busy');
        refresh();
        approve.focus();
        return;
      }
    }catch(e){
      for(const field of enabled)field.disabled=false;
      saving=false;
      review=null;
      impact.hidden=true;
      approve.checked=false;
      form.removeAttribute('aria-busy');
      save.textContent='Save changes';
      refresh();
      error(e.message);
      return;
    }
    control('password').value='';
    if(body.password)await afterPassword?.(result.user?.id,body.password);
    save.textContent='Saved';
    form.removeAttribute('aria-busy');
    onSaved(result);
  }
  form.addEventListener('input',changed);
  form.addEventListener('change',changed);
  refresh();
  const header=el('header',{class:'se-head'},el('h2',{},'Edit subscriber'),el('bdi',{},user.username),
    el('span',{class:'se-indicator'+(user.online?' is-live':'')},user.online?'Online':'Offline'),changePlan,more);
  return el('section',{class:'subscriber-editor','aria-label':'Edit subscriber'},header,form);
}
