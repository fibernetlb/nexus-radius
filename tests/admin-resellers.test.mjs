import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {resellerForm,resellerGrid} from '../public/admin-resellers.js';

const settings = {billing_currency:'USD'};
function fixture(t) {
  const password=randomUUID(),adminEmail='reseller-editor-admin';
  const s=createService({encryptionKey:'fd'.repeat(32),adminEmail,adminPassword:password,timezone:'UTC'});
  t.after(()=>s.close());
  const actor=s.login(adminEmail,password).actor;
  const call=(method,path,body={},who=actor)=>s.referenceRequest({actor:who,method,path,body,query:{}}).data;
  const add=(login,extra={})=>call('POST','/resellers',{name:login,login,password,...extra});
  const patch=(row,fields,who)=>call('PATCH','/resellers/'+row.id,{revision:row.revision,...fields},who);
  return {s,actor,call,add,patch,password};
}

test('single-account forms retain inactive credit and approval data, including an independently suspended operator',t=>{
  const {s,call,add,patch,password}=fixture(t);
  const account=add('imported-account',{credit_limit_cents:8550});
  const db=s.db;
  db.prepare("UPDATE operators SET status='suspended',name='Branch operator' WHERE reseller_id=?").run(account.id);
  const getSettings=()=>JSON.parse(db.prepare('SELECT settings_json FROM reference_reseller_profiles WHERE reseller_id=?').get(account.id).settings_json);
  const stored={...getSettings(),credit_limit_currency:'EUR',skip_transfer_approval:true,skip_transfer_approval_confirmed:false};
  db.prepare('UPDATE reference_reseller_profiles SET settings_json=? WHERE reseller_id=?').run(JSON.stringify(stored),account.id);
  const row=call('GET','/resellers/'+account.id);
  const form=resellerForm({rows:[row],row,settings});
  assert.equal(form.values.credit_limit_cents,0);
  assert.equal(form.values.skip_transfer_approval,false);
  assert.ok(!('new_password' in form.values));
  const body=form.body({...form.values,new_password:'',phone:'+1 555 0100',balance:3000,services:[{}]});
  assert.deepEqual(body,{revision:row.revision,phone:'+1 555 0100'});
  const edited=patch(row,{...body,status:'active'});
  assert.deepEqual(getSettings(),{...stored,phone:'+1 555 0100'});
  assert.deepEqual(edited.wallet,row.wallet);
  assert.equal(edited.status,'active');
  const login=db.prepare('SELECT name,status FROM operators WHERE reseller_id=?').get(account.id);
  assert.equal(login.status,'suspended');
  assert.equal(login.name,'Branch operator');
  assert.throws(()=>s.login(account.login,password),{status:401});
  assert.throws(()=>patch(row,{address:'Stale contact'}),{status:409});
});

test('admin can update profile metadata, link and unlink a parent and copy service rules explicitly',t=>{
  const {s,actor,call,patch,add,password}=fixture(t);
  const parent=add('central-office'),child=add('branch-office');
  const plan=s.createPlan(actor,{name:'Test service',price_cents:1350,currency:'USD',cycle_days:30,
    daily_quota_bytes:1024,down_kbps:2000,up_kbps:1000,fup_down_kbps:200,fup_up_kbps:100});
  s.createResellerService(actor,{reseller_id:parent.id,plan_id:plan.id,price_cents:1150,limit_mode:'fixed',limit_value:25});
  const form=resellerForm({rows:[parent,child],row:child,settings});
  const options=form.fields.find(f=>f.name==='parent_reseller_id').options;
  assert.deepEqual(options.map(o=>o.label),['No parent','central-office']);
  assert.throws(()=>form.body({copy_services:true}),/parent/);
  assert.throws(()=>form.body({vlans:'1, 4095'}),/VLAN/);
  const changes=form.body({...form.values,copy_services:true,parent_reseller_id:parent.id,
    contact_email:'branch@example.test',address:'Test address',discount_percent:1.15,permission_group:'admin_reseller',
    vlans:'10, 100 10',nas_ips:'192.0.2.1, 192.0.2.2',monthly_account:true,no_paid_freetime:true,payment_agents:true});
  const updated=patch(child,changes);
  assert.equal(updated.parent_reseller_id,parent.id);
  assert.equal(updated.discount_percent,1.15);
  assert.deepEqual(updated.vlans,[10,100]);
  assert.deepEqual(updated.nas_ips,['192.0.2.1','192.0.2.2']);
  for(const k of ['monthly_account','payment_agents','no_paid_freetime','contact_email','address','permission_group'])
    assert.equal(updated[k],changes[k]);
  const assigned=s.listResellerServices(actor).find(r=>r.reseller_id===child.id);
  assert.equal(assigned.price_cents,1150);
  assert.equal(assigned.limit_value,25);
  const who=s.login(child.login,password).actor;
  assert.equal(who.role,'reseller');
  assert.throws(()=>patch(updated,{credit_limit_cents:100},who),{status:403});
  assert.throws(()=>patch(parent,{parent_reseller_id:child.id}),{status:400});
  for(const data of [{discount_percent:1.001},{nas_ips:['invalid']},{vlans:[4095]},{wallet:[]}])
    assert.throws(()=>patch(updated,data),{status:400});
  assert.deepEqual(call('GET','/resellers/'+child.id),updated);
  const form2=resellerForm({rows:[parent,updated],row:updated,settings});
  const unlink=form2.body({...form2.values,parent_reseller_id:'',vlans:'',nas_ips:''});
  assert.deepEqual(unlink,{revision:updated.revision,parent_reseller_id:null,vlans:[],nas_ips:[]});
  assert.equal(patch(updated,unlink).parent_reseller_id,null);
});

test('a password replacement is explicit and account suspension still revokes access',t=>{
  const {s,add,patch,password}=fixture(t);
  const row=add('account-test'),login=s.login(row.login,password);
  const form=resellerForm({rows:[row],row,settings});
  const saved=patch(row,form.body({...form.values,name:'Updated name',new_password:''}));
  assert.ok(s.authenticate(login.token));
  const replacement=randomUUID();
  const change=resellerForm({rows:[saved],row:saved,settings}).body({new_password:replacement});
  assert.deepEqual(Object.keys(change),['revision','new_password']);
  const updated=patch(saved,change);
  assert.equal(s.authenticate(login.token),null);
  assert.ok(!JSON.stringify(updated).includes(replacement));
  const session=s.login(row.login,replacement);
  const stopped=patch(updated,{status:'suspended'});
  assert.equal(s.authenticate(session.token),null);
  assert.throws(()=>s.login(row.login,replacement),{status:401});
  patch(stopped,{status:'active'});
  assert.equal(s.login(row.login,replacement).actor.role,'reseller');
});

test('only writable administrators get a reseller grid',()=>{
  for(const actor of [null,{role:'reseller'},{role:'admin',read_only:true}])
    assert.equal(resellerGrid({rows:[],actor}),null);
});

test('the grid resolves parent names outside the filter and posts one versioned PATCH per changed row',async t=>{
  const elements=[];
  class Control {
    children=[]; isConnected=true;
    classList={toggle(){},add(){},remove(){},contains(){return false;}};
    setAttribute(key,value){this[key]=value;}
    removeAttribute(key){delete this[key];}
    append(...parts){this.children.push(...parts);}
    replaceChildren(...parts){this.children=parts;}
    focus(){}
  }
  const previous=globalThis.document;
  t.after(()=>{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;});
  globalThis.document={
    createElement(){const node=new Control();elements.push(node);return node;},
    querySelectorAll(){return elements.filter(node=>node.className==='ae-cell');}
  };
  const parent={id:'a',login:'parent-login',status:'active'};
  const branch={id:'b',name:'Branch',login:'branch-login',parent_reseller_id:'a',status:'active',revision:3,
    credit_limit_currency:'USD',credit_limit_cents:555,skip_transfer_approval:true};
  const second={...branch,id:'c',name:'Second',login:'other-login',revision:7};
  const calls=[];let refreshes=0;
  const {columns,bar}=resellerGrid({rows:[branch,second],allRows:[parent,branch,second],settings,actor:{role:'admin'},
    request:(path,opts)=>calls.push({path,...opts}),refresh:()=>refreshes++});
  const column=key=>columns.find(c=>c.key===key);
  assert.equal(column('parent_reseller_id').value(branch),'parent-login');
  assert.equal(column('balance').render,undefined);
  assert.equal(column('new_password'),undefined);
  assert.equal(column('password'),undefined);
  function change(row,key,value) {
    const cell=column(key).render(row);
    cell.onclick({target:cell,stopPropagation(){}});
    const input=cell.children[0];
    input.value=value;input.oninput();input.onblur();
    return input;
  }
  const selector=change(branch,'parent_reseller_id','');
  assert.deepEqual(selector.children.map(o=>o.textContent),['No parent','parent-login','other-login']);
  change(branch,'credit_limit_cents','12.35');
  change(branch,'nas_ips','192.0.2.1, 192.0.2.3');
  change(second,'vlans','10, 20');
  assert.equal(calls.length,0);
  await bar.children.find(node=>node.textContent==='Save all changes').onclick();
  assert.deepEqual(calls,[
    {path:'/resellers/b',method:'PATCH',body:{revision:3,parent_reseller_id:null,credit_limit_cents:1235,nas_ips:['192.0.2.1','192.0.2.3']}},
    {path:'/resellers/c',method:'PATCH',body:{revision:7,vlans:[10,20]}}
  ]);
  assert.equal(refreshes,1);
});
