import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {additionalUserFields,userCellPatch,userGrid} from '../public/admin-users.js';

const actor={role:'admin'};
const sample={id:'a',revision:2,username:'branch.one',name:'Example',online:false,status:'active',mobile:'0100'};

// Drive the public cell API and its real change/save callbacks without a browser.
function mount(t,options={}) {
  const nodes=[],calls=[],messages=[];
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  class Control {
    children=[];isConnected=true;
    classList={toggle(){},add(){},remove(){},contains(){return false;}};
    append(...parts){this.children.push(...parts);}
    replaceChildren(...parts){this.children=parts;}
    setAttribute(k,v){this[k]=v;}
    removeAttribute(k){delete this[k];}
    focus(){}
    blur(){this.onblur();}
    click(){this.checked=!this.checked;this.onchange();}
  }
  const document={
    createElement(){const el=new Control();nodes.push(el);return el;},
    querySelectorAll(){return nodes.filter(el=>el.className==='ae-cell');}
  };
  Object.defineProperty(globalThis,'document',{configurable:true,value:document});
  t.after(()=>previous?Object.defineProperty(globalThis,'document',previous):delete globalThis.document);
  const grid=userGrid({actor,params:new URLSearchParams({status:'all',line_type:'all'}),
    api:async()=>[],toast:message=>messages.push(message),...options,
    async request(path,opts={}) {
      calls.push({path,...opts});
      return options.request?.(path,opts);
    }
  });
  const bar=grid.bar();
  const save=()=>bar.children.find(node=>node.textContent==='Save all changes').onclick();
  function edit(row,key,value) {
    const cell=grid.cell(row,key,'Visible value');
    assert.equal(cell.className,'ae-cell',key);
    cell.onclick({target:cell,stopPropagation(){}});
    const input=cell.children[0];
    if(input.type!=='checkbox'){input.value=value;input.oninput();}
    input.blur();
    return input;
  }
  return {grid,calls,messages,save,edit};
}

test('only full administrators can open the grid, and profile changes use an explicit allowlist',()=>{
  for(const a of [null,{role:'admin',read_only:true},{role:'reseller'},{role:'viewer'}])
    assert.equal(userGrid({actor:a}),null);
  for(const key of ['id','reseller_id','password','secret','original_username','revision','valid_until',
    'wallet','price_cents','framed_ip','leased_framed_ip','accounting_session','constructor','__proto__']) {
    assert.throws(()=>userCellPatch(sample,{[key]:'unexpected'}),/unsupported/i,key);
    assert.ok(!additionalUserFields.some(f=>f.name===key),key);
  }
  assert.deepEqual(userCellPatch({...sample,framed_ip:'192.0.2.12'},{mobile:'0200'}),{mobile:'0200',revision:2});
  assert.deepEqual(userCellPatch(sample,{configured_framed_ip:null,framed_pool:'office'}),
    {revision:2,framed_ip:null,framed_pool:'office'});
});

test('only renames send the original login, and paid service and identity changes retain guards',()=>{
  assert.deepEqual(userCellPatch(sample,{username:'branch.two',address:'Central'}),
    {revision:2,original_username:'branch.one',username:'branch.two',address:'Central'});
  for(const state of [{online:true},{line_cancelled:true}])
    assert.throws(()=>userCellPatch({...sample,...state},{username:'blocked'}),/offline|line/i);
  assert.throws(()=>userCellPatch({...sample,valid_until:'2099-01-01'},{plan_id:'new'}),/change service/i);
  assert.deepEqual(userCellPatch({...sample,online:true},{name:'Name only'}),{revision:2,name:'Name only'});
});

test('unavailable or mismatched profile values stay read-only, including leases, paid plans and bound MACs',async t=>{
  const full={...sample,leased_framed_ip:'192.0.2.10',valid_until:'2099-01-01',discount_supported:false};
  const {grid,calls}=mount(t,{request:()=>({items:[full]})});
  const locked=(row,key)=>assert.equal(grid.cell(row,key,'display'),'display',key);
  locked(sample,'email');
  locked({...sample,online:true},'username');
  locked({...sample,line_cancelled:true},'status');
  locked({...sample,mac_binding_active:true},'mac_address');
  locked({...sample,archived_at:'2020-01-01'},'mobile');
  locked({...sample,archived:true},'name');
  locked(sample,'password');
  assert.equal(calls.length,0);
  await grid.load('email');
  locked({...sample,revision:3},'email');
  for(const key of ['configured_framed_ip','framed_pool','plan_id','discount_percent'])locked(sample,key);
});

test('the username column preserves the setup warning and uses the existing link for online users',t=>{
  const {grid}=mount(t);
  const [username]=grid.columns([{key:'username',render:()=> 'Profile link'}]);
  const offline=username.render({...sample,provisioning_required:true},sample.username);
  assert.equal(offline.children[0].className,'ae-cell');
  assert.match(offline.children.at(-1).textContent,/PPP password needed/);
  assert.equal(username.render({...sample,online:true},sample.username),'Profile link');
});

test('customer choices honor reseller ownership, and custom prices use cents',async t=>{
  const full={...sample,reseller_id:'r',customer_id:null,own_price_cents:150};
  const {grid,calls,edit,save}=mount(t,{request:path=>{
    if(path.startsWith('/users/export?'))return {items:[full]};
    if(path.startsWith('/customers?'))return {items:[
      {id:'one',name:'Branch customer',reseller_id:'r'},
      {id:'two',name:'Other branch',reseller_id:'s'},
      {id:'three',name:'Direct account',reseller_id:null}
    ],total:3};
  }});
  await grid.load('customer_id');
  const dropdown=edit(sample,'customer_id','one');
  assert.deepEqual(dropdown.children.map(c=>c.textContent),['No customer','Branch customer']);
  edit(sample,'own_price_cents','12.35');
  await save();
  assert.deepEqual(calls.at(-1),{path:'/users/a',method:'PATCH',body:{revision:2,customer_id:'one',own_price_cents:1235}});
});

test('a compact draft and later extra fields save together, including explicitly clearing existing values',async t=>{
  const password=randomUUID(),adminEmail='admin-users-test';
  const s=createService({dbPath:':memory:',adminEmail,adminPassword:password,timezone:'UTC',encryptionKey:'91'.repeat(32)});
  t.after(()=>s.close());
  const who=s.login(adminEmail,password).actor;
  const plan=s.createPlan(who,{name:'Directory service',price_cents:1300,currency:'USD',cycle_days:30,
    daily_quota_bytes:1024,down_kbps:2000,up_kbps:1000,fup_down_kbps:200,fup_up_kbps:100});
  const account=s.createSubscriber(who,{name:'Primary user',username:'line.one',email:'old@example.test',plan_id:plan.id});
  function request(path,{method='GET',body={}}={}) {
    const url=new URL(path,'http://local.test');
    return s.referenceRequest({actor:who,method,path:url.pathname,body,query:Object.fromEntries(url.searchParams)}).data;
  }
  const path='/users/'+account.id;
  const customer=request('/customers',{method:'POST',body:{name:'Household'}});
  request(path,{method:'PATCH',body:{revision:0,customer_id:customer.id,own_price:true,own_price_cents:475}});
  const row=request('/users/directory').items[0];
  assert.ok(!Object.hasOwn(row,'email'));
  const {grid,calls,edit,save}=mount(t,{actor:who,request});
  edit(row,'name','Renamed customer');
  await grid.load('email');
  await grid.load('customer_id');
  edit(row,'email','');
  edit(row,'customer_id','');
  edit(row,'own_price',false);
  edit(row,'own_price_cents','');
  edit(row,'invoice_due_days','14');
  edit(row,'username','line.two');
  assert.equal(calls.filter(c=>c.method==='PATCH').length,0);
  await save();
  assert.deepEqual(calls.filter(c=>c.method==='PATCH'),[{path,method:'PATCH',body:{
    revision:row.revision,name:'Renamed customer',email:'',customer_id:null,own_price:false,own_price_cents:null,
    invoice_due_days:14,original_username:'line.one',username:'line.two'
  }}]);
  const updated=request(path).user;
  assert.equal(updated.username,'line.two');
  assert.equal(updated.email,null);
  assert.equal(updated.customer_id,null);
  assert.equal(updated.own_price,false);
  assert.equal(updated.own_price_cents,null);
  assert.equal(updated.invoice_due_days,14);
  assert.equal(updated.revision,row.revision+1);
  assert.equal(updated.provisioning_required,row.provisioning_required);
});

test('revisionless views recheck the username before sending a partial rename',async t=>{
  const {revision,...compact}=sample;
  let current={...sample,username:'changed.elsewhere'};
  const {edit,save,calls,messages}=mount(t,{request:()=>({user:current,revision})});
  edit(compact,'username','new.login');
  await save();
  assert.deepEqual(calls,[{path:'/users/a'}]);
  assert.match(messages.at(-1),/changed|reload/i);
  current=sample;
  await save();
  assert.deepEqual(calls.at(-1),{path:'/users/a',method:'PATCH',body:{
    revision,original_username:'branch.one',username:'new.login'
  }});
});
