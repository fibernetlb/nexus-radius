import {referenceElement as el, referenceForm} from './reference-layout.js';

const paid=user=>Date.parse(user.valid_until)>Date.now();
const locked=(user,actor)=>actor?.role!=='admin'||actor.read_only||user.online||user.archived_at||user.line_cancelled;
const plainFields=['name','email','mobile','nationality','landline','address','region','building','cable_tag',
  'line_type','line_id','tenant_name','tenant_phone','note','switch_name','collector_name','device','mac_address'];
const item=(value,label)=>({value,label});
const has=(obj,name)=>Object.hasOwn(obj,name);
const stored=(user,key)=>key==='framed_ip'?user.configured_framed_ip:
  key==='mac_address'?(user.profile_mac_address??user.mac_address):user[key];
const prices=(user,actor)=>user.own_price_editable??(actor.role==='admin');
const currentChoice=(rows,value,label)=>{
  const options=rows.map(r=>item(r.id,r.name));
  if(value&&!options.some(o=>o.value===value))options.unshift(item(value,label||'Current selection'));
  return options;
};

export function subscriberFields({user:u,actor,plans,customers,currency='USD'}){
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
  add('password','New PPP password',{type:'password',value:'',revealPassword:true,props:{minlength:1},autocomplete:'new-password',
    disabled:u.archived_at||u.line_cancelled,help:u.provisioning_required?'PPP login is off until a password is set.':'Leave blank to keep the current password.'});
  add('name','Full name',{required:true,props:{maxlength:120}});
  select('status','Account access',[item('active','Active'),item('suspended','Stopped')],{disabled:u.archived_at||u.line_cancelled});
  group('Service & billing');
  select('plan_id','Service plan',currentChoice(plans||[],u.plan_id,u.plan_name),{required:true,disabled:paid(u)||!plans,
    help:paid(u)?'Use Change Service for a paid period.':!plans?'Plans unavailable. Reopen to retry.':undefined});
  add('owner','Reseller',{value:u.reseller_username||u.reseller_name||(u.reseller_id?'Assigned reseller':'Direct account'),disabled:true});
  add('expiry','Expiry date',{value:u.valid_until?new Date(u.valid_until).toLocaleString():'No paid period',disabled:true,
    help:'Use Renew or Add Days in Actions.'});
  add('collector_name','Collector');
  add('own_price','Custom price',{type:'checkbox',value:!!u.own_price,disabled:!canPrice});
  add('own_price_cents','Price ('+currency+')',{type:'number',value:u.own_price_cents==null?'':u.own_price_cents/100,min:0,max:10000000,step:.01,disabled:!canPrice});
  add('discount_percent','Customer discount (%)',{type:'number',min:0,max:100,step:.01,value:u.discount_percent??0,disabled:!u.discount_supported,
    help:!u.discount_supported?'Requires separate customer billing.':undefined});
  add('invoice_due_days','Invoice due after (days)',{type:'number',min:0,max:3650,step:1,required:true,value:u.invoice_due_days??1});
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
export function subscriberPatch({user:u,actor,revision,values:v}){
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

export async function subscriberEditor({api,data,actor,currency,onSaved,onCancel,onActions}){
  const {user,revision}=data;
  const [plans,customers]=await Promise.all([
    paid(user)?null:api('/plans').catch(()=>null),customerChoices(api).catch(()=>null)
  ]);
  const fields=subscriberFields({user,actor,plans,customers,currency});
  const note=el('p',{role:'alert',class:'se-error',hidden:true,tabindex:-1});
  const live=el('span',{class:'se-state',role:'status'},'');
  const save=el('button',{type:'submit',class:'se-save'},'Save changes');
  const discard=el('button',{type:'button',class:'se-button',onclick:onCancel},'Discard changes');
  const approve=el('input',{type:'checkbox'});
  const warning=el('label',{class:'se-warning',hidden:true},approve,
    'I understand that this change can interrupt service or change the next bill.');
  const more=onActions?el('button',{type:'button',class:'se-button',onclick:onActions},'Service actions'):null;
  let saving=false;
  const form=referenceForm(fields,{className:'se-grid',actions:[warning,note,live,discard,save],onSubmit:submit});
  const controls=form.controls;
  const control=name=>controls.get(name);
  const values=()=>Object.fromEntries([...controls].filter(([,c])=>!c.disabled).map(([key,c])=>
    [key,c.type==='checkbox'?c.checked:c.type==='number'?(c.value===''?null:Number(c.value)):c.value]));
  const patch=()=>subscriberPatch({user,actor,revision,values:values()});
  function refresh(){
    if(saving)return;
    control('line_id').disabled=actor.read_only||control('line_type').value==='none';
    control('own_price_cents').disabled=actor.read_only||!prices(user,actor)||!control('own_price').checked;
    control('own_price_cents').required=!control('own_price_cents').disabled;
    const impactful=['username','status','plan_id','framed_ip','framed_pool'].some(k=>{
      const input=control(k);
      return !input.disabled&&input.value!==(stored(user,k)??'');
    });
    warning.hidden=!impactful;
    if(!impactful)approve.checked=false;
    let count=0,invalid=false;
    try{count=Object.keys(patch()).filter(k=>!['revision','original_username'].includes(k)).length;}
    catch{invalid=true;}
    live.textContent=invalid?'Review changes':count?count+(count===1?' change':' changes'):'No changes';
    save.disabled=actor.read_only||(!count&&!invalid);
    if(more)more.disabled=!!count||invalid;
  }
  function changed(event){
    note.hidden=true;
    if(event.target!==approve)approve.checked=false;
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
    const enabled=[...controls.values(),save,discard,approve,more].filter(c=>c&&!c.disabled);
    for(const field of enabled)field.disabled=true;
    save.textContent='Saving…';
    form.setAttribute('aria-busy','true');
    note.hidden=true;
    let result;
    try{
      result=await api('/reference/users/'+encodeURIComponent(user.id),{method:'PATCH',body});
    }catch(e){
      for(const field of enabled)field.disabled=false;
      saving=false;
      approve.checked=false;
      form.removeAttribute('aria-busy');
      save.textContent='Save changes';
      refresh();
      error(e.message);
      return;
    }
    control('password').value='';
    save.textContent='Saved';
    form.removeAttribute('aria-busy');
    onSaved(result);
  }
  form.addEventListener('input',changed);
  form.addEventListener('change',changed);
  refresh();
  const header=el('header',{class:'se-head'},el('h2',{},'Edit subscriber'),el('bdi',{},user.username),
    el('span',{class:'se-indicator'+(user.online?' is-live':'')},user.online?'Online':'Offline'),more);
  return el('section',{class:'subscriber-editor','aria-label':'Edit subscriber'},header,form);
}
