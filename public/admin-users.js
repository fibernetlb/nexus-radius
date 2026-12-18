// Additional display columns are loaded on demand for full administrators.
export const additionalUserFields=[
  ['email','Email'],['nationality','Nationality'],['region','Region'],['landline','Landline'],
  ['tenant_name','Tenant name'],['tenant_phone','Tenant phone'],['collector_name','Collector'],
  ['cable_tag','Cable tag'],['latitude','Latitude'],['longitude','Longitude'],['framed_pool','NAS pool'],
  ['configured_framed_ip','Static IPv4'],['customer_id','Linked customer'],['plan_id','Service plan'],
  ['own_price','Custom price'],['own_price_cents','Custom amount'],['discount_percent','Discount (%)'],
  ['invoice_due_days','Due after (days)']
].map(([name,label])=>({name,label}));

export function userGrid({actor,request,params}) {
  if(actor?.role!=='admin'||actor.read_only)return null;
  let details,loading;
  async function load(){
    if(details)return;
    loading??=request('/users/export?'+params)
      .then(data=>new Map(data.items.map(row=>[row.id,row])))
      .finally(()=>{loading=null;});
    details=await loading;
  }
  function moreColumns(){
    return additionalUserFields.map(({name:key,label})=>({key,label,filter:true,value:row=>{
      const full=details?.get(row.id);
      if(!full||full.revision!==row.revision)return '—';
      if(key==='customer_id')return full.customer_name||'—';
      if(key==='plan_id')return full.plan_name||'—';
      if(key==='own_price_cents')return full[key]==null?'—':(full[key]/100).toFixed(2);
      if(key==='own_price')return full[key]?'Yes':'No';
      return full[key]??'—';
    }}));
  }
  return {load,moreColumns};
}
