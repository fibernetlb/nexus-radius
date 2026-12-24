import {resellerCaption} from './reseller-caption.js';
// These are the only fields permitted on the editable sheet. Never serialize whole API records.
const fields = {
  username:'Username',name:'Customer name',mobile:'Mobile',email:'Email',
  plan_name:'Service',reseller_name:'Reseller',landline:'Landline',nationality:'Nationality',
  region:'Region',address:'Address',building:'Building',latitude:'Latitude',longitude:'Longitude',
  tenant_name:'Tenant name',tenant_phone:'Tenant phone',line_type:'Line type',line_id:'Line ID',
  switch_name:'Switch',cable_tag:'Cable tag',device:'Device',mac_address:'MAC address',
  collector_name:'Collector',note:'Note'
};
const ids={id:'Client ID',revision:'Revision',snapshot:'Row check'};
const service={
  username:'Username',name:'Customer name',plan_name:'Service',reseller_name:'Reseller',status:'Status',
  active:'Active',stopped:'Stopped',expired:'Expired',expiring_soon:'Expiring soon',line_cancelled:'Line cancelled',
  valid_until:'Valid until',created_at:'Created',metadata_updated_at:'Profile updated',customer_name:'Linked customer',
  price_cents:'Price',currency:'Currency',own_price:'Custom price',own_price_cents:'Custom amount',
  discount_percent:'Discount %',invoice_due_days:'Invoice due days',unpaid_customer_invoices:'Unpaid customer invoices',
  customer_outstanding_by_currency:'Customer balance due',outstanding_by_currency:'Pending invoices',
  wallet:'Wallet balance',overdue_days:'Days overdue',pending_refill:'Pending refill',customer_id:'Linked customer ID',id:'Client ID'
};
const network={
  username:'Username',online:'Online',last_activity:'Last activity',uptime_seconds:'Session seconds',
  framed_ip:'IP address',configured_framed_ip:'Configured IP',leased_framed_ip:'Leased IP',framed_pool:'IP pool',
  mac_address:'MAC address',mac_binding_active:'MAC binding',down_kbps:'Download Kbit/s',up_kbps:'Upload Kbit/s',
  quota_bytes:'Daily quota bytes',used_bytes:'Daily usage bytes',bypass_bytes:'Bypass bytes',
  monthly_recorded_bytes:'Monthly usage bytes',effective_used_bytes:'Effective usage bytes',total_quota_credit_bytes:'Quota credit bytes',
  fup:'FUP active',fup_level:'FUP level',monthly_fup:'Monthly FUP',fup_down_kbps:'FUP down Kbit/s',fup_up_kbps:'FUP up Kbit/s',
  download_bps:'Live download bit/s',upload_bps:'Live upload bit/s',punished:'Speed restricted',
  provisioning_required:'PPP setup needed',id:'Client ID'
};
const login={
  username:'PPP username',name:'Customer name',provisioning_required:'PPP setup needed',status:'Account status',
  active:'Active',line_cancelled:'Line cancelled',valid_until:'Valid until',plan_name:'Service',reseller_name:'Reseller',
  reseller_status:'Reseller status',mac_binding_active:'MAC binding',mac_address:'MAC address',
  configured_framed_ip:'Configured IP',leased_framed_ip:'Leased IP',framed_pool:'IP pool',framed_ip:'IP address',
  customer_login:'Linked customer login',plan_id:'Service ID',reseller_id:'Reseller ID',id:'Client ID'
};
const plan={name:'Service',id:'Service ID',price_cents:'Price',currency:'Currency',down_kbps:'Download Kbit/s',up_kbps:'Upload Kbit/s',daily_quota_bytes:'Daily quota bytes'};
const reseller={name:'Reseller',id:'Reseller ID',status:'Status'};
const guide=[
  ['Workbook guide','Editing a client list'],
  ['Blue headers','Edit these fields in Clients. An empty optional cell clears the saved value.'],
  ['Teal headers','Service and Reseller are for new clients only. Use an exact name or ID from the reference sheets.'],
  ['Gray headers','Keep Client ID, Revision and Row check unchanged. Other sheets are for reference only.'],
  ['Update clients','Use Change Bulk or Update Bulk. Removing rows never deletes clients. Sort whole rows together.'],
  ['Usernames','Only administrators can rename offline users. Update their routers before reconnecting.'],
  ['Add clients','Use Add Bulk. Append a row with Username, Customer name and Service. Leave the last three columns blank.'],
  ['Billing','For an administrator, a blank Reseller means a direct invoice. Reseller purchases debit the assigned wallet.'],
  ['Line details','Use none, dsl or fiber for Line type. Set both coordinates or leave both blank. Bound MAC addresses are protected.'],
  ['File format','Save as .xlsx. Use plain text without formulas or extra columns. Keep this file private.'],
  ['Sign-in','After adding clients, set passwords individually or use Add and edit bulk users. Login is disabled until setup.'],
  ['Review','Upload one workbook and review the changes before saving. Download a fresh copy after changes.']
];
const keys=Object.keys(fields),all={...fields,...ids};
const lookups=['plan_name','reseller_name'];
const string=value=>String(value??'').replace(/\r\n?/g,'\n').trim();
const value=(record,key)=>string(record[key]??(key==='line_type'?'none':''));
const money=n=>(n/100).toFixed(2);
const visible=users=>users.filter(u=>!u.archived&&!u.archived_at);
const refs=['Service and billing','Network and usage','Plans','Resellers','Guide','Login parameters'];
function display(row,k){
  const v=row[k];
  if(k==='provisioning_required')return v?'Yes':'No';
  if(v==null)return '';
  if(typeof v==='boolean')return v?'Yes':'No';
  if(k.endsWith('_cents'))return money(v);
  if(['wallet','outstanding_by_currency','customer_outstanding_by_currency'].includes(k))
    return v.map(x=>money(x.amount_cents??x.balance_cents)+' '+x.currency).join(', ');
  return string(v);
}
const width=key=>({note:48,address:42,name:30,username:24,id:40,customer_id:40,snapshot:21,email:32,plan_name:24,reseller_name:25,mac_address:24})[key]||21;
function info(name,columns,records){
  const names=Object.keys(columns);
  return {name,widths:names.map((k,i)=>Math.max(width(k),columns[k].length+5)),readOnly:names.map((_,i)=>i),
    rows:[Object.values(columns),...records.map(r=>names.map(k=>display(r,k)))]};
}
// A change detector for round trips and stale files. The server separately enforces
// account ownership, original username, revision and all allowed fields on every write.
async function fingerprint(row){
  const bytes=new TextEncoder().encode(JSON.stringify([row.id,String(row.revision),...keys.map(k=>value(row,k))]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)).slice(0,16),b=>b.toString(16).padStart(2,'0')).join('');
}
const ownerText=r=>resellerCaption(r.login||r.username||r.email,r.name);
function labelledUsers(users,resellers){
  const labels=new Map(resellers.map(r=>[r.id,ownerText(r)]));
  return visible(users).map(u=>u.reseller_id?{...u,reseller_name:labels.get(u.reseller_id)??(u.reseller_username?resellerCaption(u.reseller_username,u.reseller_name):u.reseller_name)}:u);
}
export async function clientSheets({actor,users,plans=[],resellers=[]}){
  if(actor.read_only)throw Error('Edit access is required.');
  const records=labelledUsers(users,resellers);
  if(records.length>10000)throw Error('The workbook supports up to 10,000 clients.');
  const rows=[Object.values(all)];
  for(let i=0;i<records.length;i+=128){
    rows.push(...await Promise.all(records.slice(i,i+128).map(async u=>
      [...keys.map(k=>value(u,k)),u.id,String(u.revision),await fingerprint(u)])));
  }
  return [{name:'Clients',rows,widths:Object.keys(all).map(width),readOnly:Object.keys(ids).map((_,i)=>keys.length+i),addOnly:lookups.map(k=>keys.indexOf(k))},
    info(refs[5],login,records),info(refs[0],service,records),info(refs[1],network,records),info(refs[2],plan,plans),
    info(refs[3],reseller,(actor.role==='admin'?resellers:resellers.filter(r=>r.id===actor.reseller_id)).map(r=>({...r,name:ownerText(r)}))),
    {name:refs[4],widths:[26,120],readOnly:[0,1],rows:guide.map(r=>[...r])}];
}
export const fieldTitle=k=>fields[k]||k;
function match(input,list,label){
  const found=list.filter(item=>item.id===input||item.name===input||(label==='reseller'&&ownerText(item)===input));
  if(found.length!==1)throw Error('Use an exact '+label+' name or ID from the workbook.');
  return found[0].id;
}
const unavailableMac=v=>/^n\/a$/i.test(v);
function ignoreMac(v,row,user,ignored){
  if(!v)return false;
  if(unavailableMac(v))return true;
  if(/^[a-f0-9]{12}$/i.test(v.replace(/[:-]/g,'')))return false;
  ignored.push({row,user});
  return true;
}
function validate(k,v){
  if(k==='mac_address'&&v){
    const compact=v.replace(/[:-]/g,'');
    if(!/^[a-f0-9]{12}$/i.test(compact))throw Error('Invalid MAC address. Use AA:BB:CC:DD:EE:FF or leave it blank.');
    return compact.toUpperCase().match(/../g).join(':');
  }
  if(k==='name'&&!v)throw Error('Enter the customer name.');
  if(k==='username'&&!/^[A-Za-z0-9._@!:-]{1,64}$/.test(v))throw Error('Use a valid PPP username.');
  if(k==='latitude'||k==='longitude'){
    if(!v)return null;
    if(!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(v)||Math.abs(Number(v))>(k==='latitude'?90:180))throw Error('Check '+fields[k]+'.');
    return Number(v);
  }
  if(k==='line_type'){
    const type=v.toLowerCase()||'none';
    if(!['none','fiber','dsl'].includes(type))throw Error('Choose none, fiber or dsl for Line type.');
    return type;
  }
  if(v.length>({note:2000,address:500,email:254}[k]||160))throw Error(fields[k]+' is too long.');
  return v;
}
export function groupRows(entries){
  const batches=[];
  let size=0;
  for(const item of entries){
    const length=new TextEncoder().encode(JSON.stringify(item.data)).length+1;
    if(!batches.length||batches.at(-1).length===100||size+length>960000){batches.push([]);size=0;}
    batches.at(-1).push(item);size+=length;
  }
  return batches;
}

export async function readClients(sheets,{actor,users,plans=[],resellers=[]},mode){
  if(actor.read_only||!['create','profile'].includes(mode))throw Error('Edit access is required.');
  const clients=sheets.filter(s=>s.name==='Clients');
  if(clients.length!==1||sheets.some(s=>s.name!=='Clients'&&!refs.includes(s.name)))throw Error('Upload the downloaded workbook with its Clients sheet.');
  const [headers,...rows]=clients[0].rows;
  const expected=Object.values(all);
  if(!headers||headers.length!==expected.length||!expected.every(label=>headers.includes(label)))
    throw Error('Keep the original Clients headers. Extra fields and passwords are not accepted.');
  if(rows.length>10000)throw Error('Upload up to 10,000 client rows.');
  const map=Object.entries(all).map(([k,title])=>[k,headers.indexOf(title)]);
  const source=new Map(labelledUsers(users,resellers).map(u=>[u.id,u])),used=new Set(),entries=[],ignored=[];
  const names=new Set(users.map(u=>u.username));
  let unchanged=0;
  for(let i=0;i<rows.length;i++){
    const cells=rows[i],row=i+2;
    if(!cells||!cells.some(v=>string(v)))continue;
    try{
      if(cells.length>headers.length)throw Error('Remove extra columns.');
      const item=Object.fromEntries(map.map(([k,j])=>[k,string(cells[j])]));
      const old=source.get(item.id);
      if(ignoreMac(item.mac_address,row,item.username,ignored))item.mac_address=old?value(old,'mac_address'):'';
      let data;
      if(item.id){
        if(used.has(item.id))throw Error('Duplicate Client ID.');
        used.add(item.id);
        if(!old)throw Error('This client is unavailable. Download a fresh list.');
        // Unedited rows can be skipped even when another operator changed that client.
        const edits=keys.filter(k=>item[k]!==value(old,k));
        if(!edits.length||await fingerprint(item)===item.snapshot){unchanged++;continue;}
        if(item.revision!==String(old.revision)||item.snapshot!==await fingerprint(old))
          throw Error('This record changed or its gray columns were edited. Download a fresh list.');
        if(mode==='create')throw Error('Use Update Bulk for existing clients. In Add Bulk, only append new rows.');
        if(edits.some(k=>lookups.includes(k)))throw Error('Service and Reseller can only be assigned to new clients here.');
        if(edits.includes('username')&&(actor.role!=='admin'||old.online))throw Error('Only administrators can rename offline clients.');
        if(edits.includes('mac_address')&&old.mac_binding_active)throw Error('Use the individual client page for bound MAC addresses.');
        data={id:old.id,revision:old.revision,original_username:old.username};
        for(const k of edits)data[k]=validate(k,item[k]);
      }else{
        if(item.revision||item.snapshot)throw Error('Keep the original Client ID for existing clients.');
        if(mode!=='create')throw Error('Use Add Bulk for new clients. Keep Client ID on existing rows.');
        data={username:validate('username',item.username),name:validate('name',item.name),
          plan_id:match(item.plan_name,plans,'service')};
        if(actor.role==='admin')data.reseller_id=item.reseller_name?match(item.reseller_name,resellers,'reseller'):null;
        else{
          if(!actor.reseller_id||item.reseller_name&&![actor.reseller_id,...resellers.filter(r=>r.id===actor.reseller_id).flatMap(r=>[r.name,ownerText(r)])].includes(item.reseller_name))
            throw Error('Leave Reseller blank to use your own account.');
          data.reseller_id=actor.reseller_id;
        }
        for(const k of keys)if(item[k]&&!lookups.includes(k)&&!Object.hasOwn(data,k))data[k]=validate(k,item[k]);
      }
      if(data.username){
        if(names.has(data.username))throw Error('Username already exists or appears twice.');
        names.add(data.username);
      }
      if((Object.hasOwn(data,'latitude')||Object.hasOwn(data,'longitude'))&&Boolean(item.latitude)!==Boolean(item.longitude))
        throw Error('Set or clear both coordinates together.');
      if(data.line_id&&(data.line_type||old?.line_type||'none')==='none')throw Error('Choose fiber or dsl before entering a Line ID.');
      entries.push({row,data});
    }catch(error){throw Error('Clients row '+row+' · '+error.message);}
  }
  return {entries,unchanged,ignored};
}

// Vendor ListUsers rows have no Nexus IDs. Only use an exact username inside the current directory.
export function listUsersRows(sheet,{actor,users,plans,resellers},adding){
  if(actor.role!=='admin'||actor.read_only)throw Error('Administrator access required.');
  const [headers,...rows]=sheet.rows;
  const labels=headers.map(string);
  if(!['Username','Name','Service','Reseller','Expiry','Blocked'].every(h=>labels.includes(h))||
      new Set(labels).size!==labels.length||rows.length>10000)throw Error('Choose an original ListUsers workbook with unique headers.');
  const directory=new Map(users.map(u=>[u.username,u])),entries=[],skipped=[],missing=[],ignored=[],seen=new Set();
  const columns={Name:'name',Address:'address',Mobile:'mobile',Note:'note',Switch:'switch_name',Region:'region',Building:'building',
    Nationality:'nationality','Mac Address':'mac_address',Collector:'collector_name','Cable tag':'cable_tag','Tenant name':'tenant_name','Tenant phone':'tenant_phone'};
  let unchanged=0;
  for(const [i,cells] of rows.entries()){
    if(!cells.some(v=>string(v)))continue;
    const read=h=>string(cells[labels.indexOf(h)]);
    const username=read('Username'),row=i+2;
    if(username&&seen.has(username))throw Error('Duplicate username at row '+row+'. Resolve duplicate rows before uploading.');
    seen.add(username);
    const old=directory.get(username);
    try{
      if(!username||username!==String(cells[labels.indexOf('Username')]))throw Error('Missing username or extra spaces.');
      if(adding&&old){unchanged++;continue}
      const patch={};
      for(const [label,key] of Object.entries(columns)){
        const v=read(label);
        if(!v||old&&value(old,key)===v)continue;
        if(key==='mac_address'&&(old?.mac_binding_active||ignoreMac(v,row,username,ignored)))continue;
        patch[key]=validate(key,v);
      }
      const plan=read('Service'),owner=read('Reseller');
      if(plan){
        const id=match(plan,plans,'service');
        if(id!==old?.plan_id)patch.plan_id=id;
      }
      if(owner){
        const found=resellers.filter(r=>[r.name,r.email,r.login,r.username,ownerText(r)].includes(owner));
        if(found.length!==1)throw Error('Unknown or ambiguous reseller. Check the name or login.');
        if(found[0].id!==old?.reseller_id)patch.reseller_id=found[0].id;
      }
      if(!old){
        if(!patch.name||!patch.plan_id)throw Error('New users require a name and service.');
        const data={username:validate('username',username),reseller_id:null,...patch};
        missing.push({row,expiry:read('Expiry'),blocked:read('Blocked'),create:data,user:username,name:patch.name,service:plan,reseller:owner||'Direct',
          details:Object.entries(patch).filter(([k])=>!['name','plan_id','reseller_id'].includes(k)).map(([k,v])=>fieldTitle(k)+' '+v).join(' · ')});
        if(adding)entries.push({row,data});
        continue;
      }
      const blocked=read('Blocked'),expiry=read('Expiry');
      if(blocked){
        if(!['0','1'].includes(blocked))throw Error('Blocked must be 0 or 1.');
        const status=blocked==='1'?'suspended':'active';
        if(status!==old.status)patch.status=status;
      }
      if(expiry){
        if(!Number.isFinite(Number(expiry)))throw Error('Use an Excel date and time for expiry.');
        patch.expiry_serial=Number(expiry);
      }
      if(!Object.keys(patch).length){unchanged++;continue}
      const {plan_id,reseller_id,valid_until,status}=old;
      entries.push({row,data:{id:old.id,revision:old.revision,original_username:username,expected:{plan_id,reseller_id,valid_until,status},patch}});
    }catch(e){skipped.push({row,user:username,reason:e.message})}
  }
  return {entries,unchanged,missing,skipped,ignored};
}
