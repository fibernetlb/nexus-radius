import {referenceButton as button,referenceDialog as dialog,referenceElement as el} from './reference-layout.js';

const label = r => r?.login?.trim() || r?.username?.trim() || r?.name?.trim() || 'Unavailable';
const amount = (value, currency) => new Intl.NumberFormat(undefined,{style:'currency',currency}).format(value/100);
const list = values => (values || []).join(', ');
const parseList = text => String(text).split(/[,\s]+/).filter(Boolean);
function parseVlans(text) {
  const tokens = parseList(text);
  if (tokens.some(t=>!/^\d+$/.test(t) || Number(t)<1 || Number(t)>4094))
    throw Error('Enter VLAN IDs from 1 to 4094, separated by commas.');
  return tokens.map(Number);
}
const typeOptions = [
  {value:'reseller',label:'Reseller'},
  {value:'admin_reseller',label:'Admin reseller'}
];

function parentOptions(rows, row) {
  const options = [{value:'',label:'No parent'}];
  const accounts = new Map(rows.map(r=>[r.id,r]));
  function eligible(r) {
    const seen=new Set(row?[row.id]:[]);
    for(let depth=0;r;depth++) {
      if(depth>=64 || seen.has(r.id) || r.deleted_at || r.status!=='active')return false;
      seen.add(r.id);
      if(!r.parent_reseller_id)return true;
      r=accounts.get(r.parent_reseller_id);
    }
    return false;
  }
  for (const r of rows) {
    if (r.id === row?.id || r.deleted_at || (r.id !== row?.parent_reseller_id && !eligible(r))) continue;
    options.push({value:r.id,label:label(r)});
  }
  if (row?.parent_reseller_id && !options.some(o => o.value === row.parent_reseller_id))
    options.push({value:row.parent_reseller_id,label:'Unavailable'});
  return options;
}

// Shared by the single-account form and the grid. Money is in cents here.
function profileFields(currency) {
  return [
    {name:'name',label:'Name',required:true,props:{maxlength:160}},
    {name:'login',label:'Username',required:true,autocomplete:'off',props:{maxlength:254}},
    {name:'parent_reseller_id',label:'Parent',type:'select',read:r=>r.parent_reseller_id || ''},
    {name:'status',label:'Status',type:'select',options:['active','suspended']},
    {name:'permission_group',label:'List category',type:'select',options:typeOptions,
      help:'Used for list filters only. This grants no permissions.'},
    {name:'phone',label:'Phone',props:{maxlength:80}},
    {name:'contact_email',label:'Email',type:'email',props:{maxlength:254}},
    {name:'address',label:'Address',props:{maxlength:500}},
    {name:'credit_limit_cents',label:'Credit limit ('+currency+')',type:'number',money:true,min:0,max:10000000,
      step:0.01,required:true,value:0,read:r=>r.credit_limit_currency===currency?r.credit_limit_cents:0,
      help:'Zero requires prepayment. A new limit replaces the saved limit in its original currency.'},
    {name:'skip_transfer_approval',label:'Skip approval',type:'checkbox',
      help:'Applies to administrator top-ups when funding on approval is enabled.'},
    {name:'discount_percent',label:'Discount (%)',type:'number',step:0.01,min:0,max:100,required:true,value:0,profileOnly:true},
    {name:'monthly_account',label:'Monthly account',type:'checkbox',profileOnly:true},
    {name:'payment_agents',label:'Payment agents',type:'checkbox',profileOnly:true},
    {name:'no_paid_freetime',label:'No paid free time',type:'checkbox',profileOnly:true},
    {name:'vlans',label:'VLANs',read:r=>list(r.vlans),parse:parseVlans,placeholder:'100, 200',profileOnly:true},
    {name:'nas_ips',label:'NAS IPs',read:r=>list(r.nas_ips),parse:parseList,placeholder:'192.0.2.1, 192.0.2.2',profileOnly:true}
  ];
}

function read(field, row) {
  if (field.read) return field.read(row);
  return row[field.name] ?? (field.type==='checkbox' ? false : field.value ?? '');
}

function profileChanges(fields, row, values) {
  const result = row ? {revision:row.revision} : {};
  for (const field of fields) {
    const key = field.name;
    if (!key || !Object.hasOwn(values,key)) continue;
    const value = values[key];
    if (row && value === read(field,row)) continue;
    if (field.parse && typeof value==='string') result[key] = field.parse(value);
    else if (key==='parent_reseller_id') result[key] = value || null;
    else result[key] = value;
  }
  return result;
}

export function resellerForm({rows,row=null,settings,passwordField}) {
  const fields = profileFields(settings.billing_currency);
  fields.push(
    {name:'operator_name',label:'Operator name',required:!!row,props:{maxlength:160},
      placeholder:'Defaults to the reseller name',read:r=>r.operator_name??r.name},
    {name:'login_status',label:'Dashboard login',type:'select',required:true,value:'active',
      options:[{value:'active',label:'Enabled'},{value:'suspended',label:'Disabled'}],
      help:row?.password_configured===false?'Set a password before enabling this login.':'The reseller account must also be active to sign in.'}
  );
  if(row&&Array.isArray(row.dashboard_groups)){
    const options=[{value:'',label:'No group — hide all tabs'},...row.dashboard_groups.map(g=>({value:g.id,label:g.name}))];
    if(row.dashboard_group_id&&!options.some(o=>o.value===row.dashboard_group_id))options.push({value:row.dashboard_group_id,label:'Unavailable group — no tabs'});
    fields.push({name:'dashboard_group_id',type:'select',label:'Permission group',options,help:'Admin Reseller grants only selected permissions. Global permissions apply across the server.'});
  }
  const byName = Object.fromEntries(fields.map(f=>[f.name,f]));
  byName.parent_reseller_id.options = parentOptions(rows,row);
  byName.status.label='Reseller status';
  byName.status.help='Suspending this account affects its subscribers and all linked logins.';
  const values = row ? Object.fromEntries(fields.map(f=>[f.name,read(f,row)])) : {};
  const section = label => ({type:'section',label});
  return {
    values,
    fields:[
      section('Dashboard access'),byName.login,byName.operator_name,byName.login_status,...(byName.dashboard_group_id?[byName.dashboard_group_id]:[]),...(passwordField?[passwordField]:[]),
      section('Contact'),byName.name,byName.phone,byName.contact_email,byName.address,
      section('Account'),byName.status,byName.parent_reseller_id,byName.permission_group,
      byName.credit_limit_cents,byName.skip_transfer_approval,
      {name:'copy_services',type:'checkbox',label:'Copy parent services once',
        help:'Replaces matching service prices and limits. Other assignments stay unchanged.'},
      section('Profile only · Does not change billing or network policy'),...fields.filter(f=>f.profileOnly)
    ],
    body(data) {
      const changes = profileChanges(fields,row,data);
      if (!row) {
        if (!changes.operator_name?.trim()) delete changes.operator_name;
        changes.password = data.password;
      }
      else if (data.new_password) changes.new_password = data.new_password;
      if (row?.password_configured===false && changes.login_status==='active' && !changes.new_password)
        throw Error('Set a password before enabling dashboard login.');
      if (data.copy_services) {
        if (!data.parent_reseller_id) throw Error('Choose a parent before copying services.');
        changes.service_mode = 'parent';
      }
      return changes;
    }
  };
}

export function resellerGrid({rows,allRows=rows,actor,toast,settings,openAccount,loginAs}) {
  const allowed=()=>(actor?.role==='admin'||actor?.navigation_permissions?.some(k=>['manage_resellers','login_as_reseller_accounts'].includes(k)))&&!actor.read_only;
  if (!allowed()) return null;
  const currency = settings.billing_currency;
  const fields = profileFields(currency);
  const parents = new Map(allRows.map(r=>[r.id,label(r)]));
  function loginUnavailable(row){
    if(!allowed()||!loginAs||actor.role!=='admin'&&!actor.navigation_permissions?.includes('login_as_reseller_accounts'))return 'Full administrator access is required.';
    if(!row.id||row.deleted_at||row.status!=='active')return 'This reseller account is inactive.';
    if(!row.login?.trim())return 'This reseller has no dashboard login.';
    if(row.supported?.login_as===false||row.password_configured===false||
      (row.login_status!=null&&row.login_status!=='active'))return 'This dashboard login is disabled or unavailable.';
    return '';
  }
  function actions(row){
    if(!allowed())return;
    const reason=loginUnavailable(row);
    const entry=button('Login as',async()=>{
      if(entry.disabled||loginUnavailable(row))return;
      entry.disabled=true;
      panel.close();
      try{await loginAs(row);}catch(error){toast?.(error.message,true);}
    },{variant:'primary',disabled:!!reason,title:reason||undefined});
    const profile=openAccount?button('Profile',()=>{
      panel.close();
      if(allowed())openAccount(row);
    }):null;
    const panel=dialog('Actions · '+label(row),el('div',{},
      el('div',{class:'us-menu'},entry,profile),
      reason?el('p',{class:'rf-message',role:'status'},reason):null
    ),{className:'us-dialog',onClose:()=>panel.remove()});
    document.body.append(panel);
    panel.showModal();
  }
  const profile = fields.map(field=>{
    const key = field.name;
    const value = r=>{
      if (key==='parent_reseller_id') return r.parent_reseller_id ? parents.get(r.parent_reseller_id) || 'Unavailable' : '—';
      if (key==='permission_group') return typeOptions.find(o=>o.value===r[key])?.label || 'Reseller';
      if (field.type==='checkbox') return r[key]?'Yes':'No';
      return read(field,r);
    };
    return {key,label:field.label,filter:true,value,render:r=>{
      if(key==='login' && openAccount)return button(label(r),()=>{if(allowed())openAccount(r);},{
        variant:'quiet',className:'subscriber-login','aria-label':'Edit reseller '+label(r)
      });
      const display = key==='credit_limit_cents' ? amount(value(r),currency) : value(r);
      return display===''?'—':String(display);
    }};
  });
  const columns = [
    profile[1],profile[0],profile[2],
    {key:'total_users',label:'Users',filter:true},
    {key:'active_users',label:'Active',filter:true},
    {key:'online_users',label:'Online',filter:true},
    profile[3],
    {key:'balance',label:'Balance',value:r=>r.wallet?.length?r.wallet.map(w=>amount(w.balance_cents,w.currency)).join(' · '):amount(0,currency)},
    profile.find(c=>c.key==='credit_limit_cents'),
    {key:'outstanding_by_currency',label:'Unpaid purchases',value:r=>r.outstanding_by_currency?.length?r.outstanding_by_currency.map(w=>amount(w.amount_cents,w.currency)).join(' · '):'—'},
    ...profile.slice(4).filter(c=>c.key!=='credit_limit_cents'),
    {key:'actions',label:'Actions',sortable:false,filter:false,render:r=>
      button('Actions',()=>actions(r),{variant:'quiet',className:document.documentElement?.dataset?.dashboardStyle==='clearline'?'btn small':'',
        'aria-label':'Actions for '+label(r),'aria-haspopup':'dialog'})}
  ];
  return {columns,bar:null,onRowClick:actions};
}
