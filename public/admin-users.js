import {createAdminCells} from './admin-cells.js';
const field=(name,label,config={})=>({name,label,...config});
const numeric=(name,label,min,max,step='any')=>field(name,label,{type:'number',min,max,step});
const blank=value=>value.trim()||null;
const basic=[
  field('name','Customer',{required:true,props:{maxlength:120}}),
  field('username','PPP username',{required:true,props:{maxlength:64}}),
  field('status','Account access',{type:'select',options:[['active','Active'],['suspended','Stopped']]}),
  field('mobile','Mobile',{type:'tel'}),field('address','Street address'),field('building','Building'),
  field('switch_name','Switch'),field('device','Device'),field('line_id','Line ID'),
  field('line_type','Line type',{type:'select',options:['none','fiber','dsl']}),
  field('note','Notes',{type:'textarea',props:{maxlength:2000}}),field('mac_address','Device MAC')
];
export const additionalUserFields=[
  field('email','Email',{type:'email'}),field('nationality','Nationality'),field('region','Region'),
  field('landline','Landline'),field('tenant_name','Tenant name'),field('tenant_phone','Tenant phone'),
  field('collector_name','Collector'),field('cable_tag','Cable tag'),
  numeric('latitude','Latitude',-90,90),numeric('longitude','Longitude',-180,180),
  field('framed_pool','NAS pool',{parse:blank}),
  field('configured_framed_ip','Static IPv4',{parse:blank}),
  field('customer_id','Linked customer',{type:'select',parse:blank}),
  field('plan_id','Unpaid service',{type:'select',required:true,help:'For a paid period use Change Service.'}),
  field('own_price','Custom price',{type:'checkbox'}),
  {...numeric('own_price_cents','Custom amount',0,10000000,0.01),money:true},
  {...numeric('discount_percent','Discount (%)',0,100,0.01),required:true},
  {...numeric('invoice_due_days','Due after (days)',0,3650,1),required:true}
];
const byKey=new Map([...basic,...additionalUserFields].map(f=>[f.name,f]));
export function userCellPatch(row,changes) {
  const patch={revision:row.revision};
  for(const [key,value] of Object.entries(changes)){
    if(!byKey.has(key))throw Error('Unsupported profile field.');
    if(key==='username'){
      if(row.online||row.line_cancelled)throw Error('Rename only when offline and the line is available.');
      patch.original_username=row.username;
    }
    if(key==='plan_id'&&Date.parse(row.valid_until)>Date.now())throw Error('Use Change Service for a paid period.');
    patch[key==='configured_framed_ip'?'framed_ip':key]=value;
  }
  return patch;
}
export function userGrid({actor,request,toast,refresh,api,params}) {
  if(actor?.role!=='admin'||actor.read_only)return null;
  let details,plans,customers,loading;
  const load=async key=>{
    // Only load extended profile data when an admin chooses these columns.
    if(!details){
      loading??=request('/users/export?'+params).then(data=>new Map(data.items.map(u=>[u.id,u]))).finally(()=>{loading=null;});
      details=await loading;
    }
    if(key==='plan_id'&&!plans)plans=(await api('/plans')).map(p=>[p.id,p.name]);
    if(key==='customer_id'&&!customers){
      const fetched=new Map();
      for(let page=1;;page++){
        const data=await request('/customers?page_size=500&page='+page);
        for(const c of data.items){
          const k=c.reseller_id||'';
          if(!fetched.has(k))fetched.set(k,[]);
          fetched.get(k).push([c.id,c.name]);
        }
        if(!data.items.length||page*500>=data.total||!data.total)break;
      }
      customers=fetched;
    }
  };
  const grid=createAdminCells({actor,toast,refresh,save:async(row,patch)=>{
    const path='/users/'+encodeURIComponent(row.id);
    if(!Number.isInteger(row.revision)){
      // Clearline's compact list has no revision. Check the fields against
      // their original values before taking the current revision.
      const current=await request(path);
      if(Object.keys(patch).some(key=>(row[key]??'')!==(current.user[key]??'')))throw Error('Profile changed. Reload before saving.');
      row={...current.user,revision:current.revision};
    }
    await request(path,{method:'PATCH',body:userCellPatch(row,patch)});
  }});
  const extended=row=>{
    const full=details?.get(row.id);
    return full&&full.revision===row.revision?full:null;
  };
  function cell(row,key,display){
    let f=byKey.get(key);
    if(!f||row.archived||row.archived_at)return display;
    const full=extended(row);
    if(additionalUserFields.includes(f)&&!full)return display;
    const u=full?{...full,...row}:row;
    if(key==='username'&&(u.online||u.line_cancelled)||key==='status'&&u.line_cancelled||
      key==='mac_address'&&u.mac_binding_active||key==='discount_percent'&&!u.discount_supported||
      ['configured_framed_ip','framed_pool'].includes(key)&&u.leased_framed_ip||
      key==='plan_id'&&Date.parse(u.valid_until)>Date.now())return display;
    if(key==='plan_id')f={...f,options:plans};
    if(key==='customer_id')f={...f,options:[['','No customer'],...(customers?.get(u.reseller_id||'')||[])]};
    return grid.cell(u,f,display);
  }
  function columns(cols){
    return cols.map(c=>!byKey.has(c.key)?c:{...c,render:(u,v)=>{
      if(c.key==='username'){
        if(u.online)return c.render?c.render(u,v):v;
        const login=cell(u,c.key,u.username);
        if(!u.provisioning_required)return login;
        const block=document.createElement('span'),status=document.createElement('span');
        status.className='rf-status is-warning';status.textContent='PPP password needed';
        block.append(login,' ',status);return block;
      }
      return cell(u,c.key,c.render?c.render(u,v):v??'—');
    }});
  }
  function moreColumns() {
    return additionalUserFields.map(f=>({key:f.name,label:f.label,filter:true,value:row=>{
      const u=extended(row);
      if(!u)return '—';
      if(f.name==='customer_id')return u.customer_name||'—';
      if(f.name==='plan_id')return u.plan_name;
      if(f.money)return u[f.name]==null?'—':(u[f.name]/100).toFixed(2);
      if(f.type==='checkbox')return u[f.name]?'Yes':'No';
      return u[f.name]??'—';
    }}));
  }
  return {cell,columns,bar:grid.bar,load,moreColumns};
}
