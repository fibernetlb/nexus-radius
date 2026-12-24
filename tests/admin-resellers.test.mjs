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

test('an operator and the reseller company have separate names and sign-in switches',t=>{
  const {s,call,add,patch,password}=fixture(t);
  const row=add('partner-one',{name:'North region',operator_name:'Dispatch',login_status:'active'});
  assert.equal(row.password_configured,true);
  assert.equal(row.operator_name,'Dispatch');
  const session=s.login(row.login,password);
  const scoped=call('GET','/resellers/'+row.id,{},session.actor);
  const listed=call('GET','/resellers').items[0];
  for(const key of ['operator_name','login_status','password_configured','password_hash']){
    assert.ok(!(key in scoped));
    assert.ok(!(key in listed));
  }
  assert.throws(()=>patch(row,{login_status:'suspended'},session.actor),{status:403});
  const form=resellerForm({rows:[row],row,settings});
  assert.equal(form.values.login_status,'active');
  assert.equal(form.values.operator_name,'Dispatch');
  assert.deepEqual(form.body({...form.values,new_password:''}),{revision:0});
  const update=form.body({...form.values,name:'North branch',operator_name:'Desk',login_status:'suspended',new_password:''});
  assert.deepEqual(update,{revision:0,name:'North branch',operator_name:'Desk',login_status:'suspended'});
  const saved=patch(row,update);
  assert.equal(saved.name,'North branch');
  assert.equal(saved.status,'active');
  assert.equal(saved.login_status,'suspended');
  assert.equal(saved.operator_name,'Desk');
  assert.equal(s.authenticate(session.token),null);
  assert.throws(()=>s.login(row.login,password),{status:401});
  const suspended=patch(saved,{status:'suspended'});
  const resumed=patch(suspended,{status:'active'});
  assert.equal(resumed.login_status,'suspended');
  assert.throws(()=>s.login(row.login,password),{status:401});
  const allowed=patch(resumed,{login_status:'active'});
  assert.equal(s.login(row.login,password).actor.name,'Desk');
  for(const fields of [{operator_name:''},{login_status:'admin'},{password_configured:true},{operator_name:'a'.repeat(161)}])
    assert.throws(()=>patch(allowed,fields),{status:400});
  assert.throws(()=>patch(saved,{login_status:'active'}),{status:409});
});

test('a suspended imported login needs both an explicit enable and an actual password',t=>{
  const {s,call,add,patch}=fixture(t);
  const original=add('new-branch');
  const missing='unprovisioned:'+randomUUID();
  s.db.prepare("UPDATE operators SET status='suspended',password_hash=? WHERE reseller_id=?").run(missing,original.id);
  const row=call('GET','/resellers/'+original.id);
  assert.equal(row.password_configured,false);
  assert.equal(row.login_status,'suspended');
  assert.equal(JSON.stringify(row).includes(missing),false);
  const form=resellerForm({rows:[row],row,settings});
  const enabled={...form.values,login_status:'active',new_password:''};
  assert.throws(()=>form.body(enabled),/password/);
  assert.throws(()=>patch(row,{login_status:'active',new_password:''}),{status:400});
  assert.throws(()=>patch(row,{login_status:'active',new_password:'x'.repeat(1025)}),{status:400});
  assert.deepEqual(call('GET','/resellers/'+row.id),row);
  const password=randomUUID();
  const ready=patch(row,form.body({...enabled,new_password:password}));
  assert.equal(ready.password_configured,true);
  assert.equal(ready.login_status,'active');
  assert.equal(ready.status,'active');
  assert.equal(JSON.stringify(ready).includes(password),false);
  assert.equal(s.login(row.login,password).actor.reseller_id,row.id);
});

test('parent selector excludes descendants and inactive branches',()=>{
  const row={id:'p',name:'Root',status:'active'};
  const rows=[row,{id:'c',status:'active',parent_reseller_id:'p'},
    {id:'g',status:'active',parent_reseller_id:'c'},
    {id:'x',status:'suspended'},{id:'y',status:'active',parent_reseller_id:'x'},
    {id:'z',status:'active',name:'Valid'}];
  const form=resellerForm({rows,row,settings});
  assert.deepEqual(form.fields.find(f=>f.name==='parent_reseller_id').options,
    [{value:'',label:'No parent'},{value:'z',label:'Valid'}]);
});

function gridFixture(t) {
  class Control {
    constructor(tag){this.tag=tag;this.children=[];}
    setAttribute(key,value){this[key]=value;}
    append(...parts){this.children.push(...parts);}
    addEventListener(event,handler){this['on'+event]=handler;}
    get textContent(){return this.children.map(child=>child.textContent??child).join('');}
    showModal(){this.open=true;}
    close(){this.open=false;this.onclose?.();}
    remove(){this.removed=true;}
  }
  const previous=globalThis.document,previousNode=globalThis.Node;
  t.after(()=>{
    if(previous===undefined)delete globalThis.document;else globalThis.document=previous;
    if(previousNode===undefined)delete globalThis.Node;else globalThis.Node=previousNode;
  });
  const body=new Control('body');
  globalThis.document={
    body,documentElement:{dataset:{dashboardStyle:'reference'}},
    createElement:tag=>new Control(tag),createElementNS:(_ns,tag)=>new Control(tag),createTextNode:value=>String(value)
  };
  globalThis.Node=Control;
  const parent={id:'a',login:'parent-login',status:'active'};
  const branch={id:'b',name:'Branch',login:'branch-login',parent_reseller_id:'a',status:'active',revision:3,
    credit_limit_currency:'USD',credit_limit_cents:555,skip_transfer_approval:true,supported:{login_as:true}};
  const second={...branch,id:'c',name:'Second',login:'other-login',revision:7};
  const actor={role:'admin'},opened=[],switched=[];
  const {columns,bar,onRowClick}=resellerGrid({rows:[branch,second],allRows:[parent,branch,second],settings,actor,
    openAccount:row=>opened.push(row),loginAs:row=>switched.push(row)});
  const column=key=>columns.find(c=>c.key===key);
  function find(node,label){
    if(node.tag==='button'&&node.textContent===label)return node;
    for(const child of node.children??[]){
      const found=find(child,label);
      if(found)return found;
    }
  }
  function show(row){
    const trigger=column('actions').render(row);
    assert.equal(trigger['aria-haspopup'],'dialog');
    trigger.onclick();
    const panel=body.children.at(-1);
    assert.ok(panel.open);
    return {panel,entry:find(panel,'Login as'),profile:find(panel,'Profile')};
  }
  return {actor,column,columns,bar,branch,second,opened,switched,show,onRowClick,body};
}

test('reseller row opens only the chosen account actions and username edits directly',t=>{
  const {actor,column,branch,second,opened,switched,onRowClick,body}=gridFixture(t);
  onRowClick(second);
  const menu=body.children.at(-1);
  assert.ok(menu.open);
  assert.match(menu.textContent,/other-login/);
  assert.deepEqual([...opened,...switched],[]);
  menu.close();
  column('login').render(branch).onclick();
  assert.deepEqual(opened,[branch]);
  actor.read_only=true;
  const count=body.children.length;
  onRowClick(second);
  assert.equal(body.children.length,count);
  assert.deepEqual(switched,[]);
});

test('reseller cells are display only and the username opens the full profile',t=>{
  const {column,columns,bar,branch,opened,switched}=gridFixture(t);
  assert.equal(bar,null);
  assert.equal(columns[0].key,'login');
  assert.equal(columns.at(-1).key,'actions');
  assert.equal(column('actions').sortable,false);
  assert.equal(column('actions').filter,false);
  assert.equal(column('parent_reseller_id').value(branch),'parent-login');
  assert.equal(column('parent_reseller_id').render(branch),'parent-login');
  assert.equal(column('credit_limit_cents').value(branch),555);
  assert.equal(column('skip_transfer_approval').render(branch),'Yes');
  for(const col of columns){
    if(!col.render||['login','actions'].includes(col.key))continue;
    assert.equal(typeof col.render(branch),'string');
  }
  for(const key of ['password','new_password','password_configured'])assert.equal(column(key),undefined);
  const link=column('login').render(branch);
  assert.equal(link['aria-label'],'Edit reseller branch-login');
  link.onclick();
  assert.deepEqual(opened,[branch]);
  assert.deepEqual(switched,[]);
});

test('Actions opens a per-reseller menu and only an explicit Login as delegates the selected account',async t=>{
  const {column,branch,second,opened,switched,show}=gridFixture(t);
  assert.equal(column('actions').render(branch)['aria-label'],'Actions for branch-login');
  const view=show(branch);
  view.profile.onclick();
  assert.deepEqual(opened,[branch]);
  assert.ok(view.panel.removed);
  document.documentElement.dataset.dashboardStyle='clearline';
  assert.match(column('actions').render(second).className,/btn small/);
  const {panel,entry}=show(second);
  assert.match(panel.textContent,/other-login/);
  assert.deepEqual(switched,[]);
  assert.equal(entry.disabled,undefined);
  await Promise.all([entry.onclick(),entry.onclick()]);
  assert.deepEqual(switched,[second]);
  assert.ok(panel.removed);
});

test('inactive, deleted, unprovisioned and disallowed resellers cannot be used for Login as',async t=>{
  const {actor,branch,switched,show}=gridFixture(t);
  for(const patch of [{login:null},{login:'   '},{id:null},{status:'suspended'},{deleted_at:'2030-01-01'},
      {login_status:'suspended'},{password_configured:false},{supported:{login_as:false}}]){
    const {panel,entry}=show({...branch,...patch});
    assert.equal(entry.disabled,true);
    assert.ok(entry.title&&panel.textContent.includes(entry.title));
    await entry.onclick();
    panel.close();
  }
  const {entry}=show(branch);
  actor.read_only=true;
  await entry.onclick();
  assert.deepEqual(switched,[]);
});

test('parent reseller directory is permission gated and limited to direct non-archived children',t=>{
 const {s,call,add,patch,password,actor}=fixture(t);
 const parent=add('parent-demo'),child=add('child-demo',{parent_reseller_id:parent.id});
 const outside=add('outside-demo'),grandchild=add('grand-demo',{parent_reseller_id:child.id});
 const archived=add('archived-demo',{parent_reseller_id:parent.id});
 call('DELETE','/resellers/'+archived.id,{revision:archived.revision});
 const who=s.login(parent.login,password).actor;
 const list=()=>call('GET','/resellers',{},who).items;
 assert.deepEqual(list().map(r=>r.id),[parent.id]);
 const group=randomUUID(),at=new Date().toISOString();
 s.db.prepare("INSERT INTO reference_resources VALUES(?,'permission_group',NULL,?,1,?,?,?,NULL)").run(group,JSON.stringify({name:'Directory',permissions:['view_resellers']}),actor.id,at,at);
 patch(parent,{dashboard_group_id:group});
 const rows=list();
 assert.deepEqual(rows.map(r=>r.id).sort(),[child.id,parent.id].sort());
 const shown=rows.find(r=>r.id===child.id);
 assert.equal(shown.login,'child-demo');
 assert.equal(shown.parent_reseller_id,parent.id);
 for(const key of ['contact_email','address','password_hash','phone','dashboard_group_id','supported'])assert.ok(!(key in shown));
 assert.throws(()=>call('GET','/resellers/'+child.id,{},who),{status:404});
 assert.throws(()=>patch(child,{name:'Forbidden'},who),{status:403});
 s.db.prepare('UPDATE reference_resources SET deleted_at=? WHERE id=?').run(at,group);
 assert.deepEqual(list().map(r=>r.id),[parent.id]);
});

test('reseller login accepts short and mixed passwords without trimming or weakening admin rules',t=>{
  const {s,add,patch,call,password}=fixture(t);
  const row=add('single-character',{password:'4'});
  assert.equal(s.login(row.login,'4').actor.reseller_id,row.id);
  const next=' !ع🌍 ';
  patch(row,{new_password:next});
  assert.throws(()=>s.login(row.login,next.trim()),{status:401});
  const who=s.login(row.login,next).actor;
  const change=(current_password,new_password,actor)=>call('POST','/account/password',{current_password,new_password},actor);
  assert.throws(()=>change(password,'a'),{status:400});
  assert.throws(()=>change(next,'',who),{status:400});
  change(next,'x'.repeat(1024),who);
  const again=s.login(row.login,'x'.repeat(1024)).actor;
  change('x'.repeat(1024),'?',again);
  assert.equal(s.login(row.login,'?').actor.reseller_id,row.id);
});

test('balance corrections use the current balance, preserve entries and reject stale edits for parent and child',t=>{
 const {s,add,patch,password}=fixture(t);
 const parent=add('balance-parent'),child=add('balance-child',{parent_reseller_id:parent.id});
 const correction=(expected_cents,target_cents)=>({balance_correction:{currency:'USD',expected_cents,target_cents}});
 const operator=s.login('balance-parent',password).actor;
 for(const row of [parent,child]){
   assert.throws(()=>patch(row,correction(0,900),operator));
   const saved=patch(row,correction(0,12345));
   assert.equal(saved.wallet[0].balance_cents,12345);
   assert.throws(()=>patch(saved,correction(0,200)));
   assert.throws(()=>patch(saved,correction(12345,-1)));
   assert.equal(patch(saved,correction(12345,1000)).wallet[0].balance_cents,1000);
 }
 const entries=s.db.prepare("SELECT amount_cents FROM reference_wallet_entries WHERE type='balance_correction' ORDER BY rowid").all();
 assert.deepEqual(entries.map(e=>e.amount_cents),[12345,-11345,12345,-11345]);
 assert.equal(s.db.prepare('SELECT count(*) n FROM payments').get().n,0);
});

test('negative corrections respect each saved limit and global credit switch',t=>{
 const {s,add,patch,call}=fixture(t),path='/settings/preferences/billing-cycle';
 const enable=allow_reseller_credit=>call('PATCH',path,{revision:call('GET',path).revision,values:{allow_reseller_credit}});
 const set=(row,expected_cents,target_cents,extra={})=>patch(row,{...extra,balance_correction:{currency:'USD',expected_cents,target_cents}});
 enable(true);
 const parent=add('negative-parent'),child=add('negative-child',{parent_reseller_id:parent.id});
 for(const [row,limit] of [[parent,10000],[child,5000]]){
   const saved=set(row,0,-limit,{credit_limit_cents:limit});
   assert.equal(saved.wallet[0].balance_cents,-limit);
   assert.throws(()=>set(saved,-limit,-limit-1),/Minimum balance/);
   assert.throws(()=>set(saved,-limit,-limit-1,{credit_limit_cents:limit-1}));
   enable(false);
   const reduced=set(saved,-limit,-100);
   assert.equal(reduced.wallet[0].balance_cents,-100);
   assert.throws(()=>set(reduced,-100,-101),/Minimum balance/);
   enable(true);
 }
 assert.equal(s.db.prepare("SELECT count(*) n FROM reference_wallet_entries WHERE type='balance_correction'").get().n,4);
});

test('Admin Reseller is independently editable and assigned without changing roles',t=>{
 const {s,call,add,patch,password}=fixture(t);
 const path='/permissions/groups', groups=call('GET',path);
 const group=groups.items.find(g=>g.name==='Admin Reseller');
 assert.deepEqual(group.permissions,[]);
 assert.equal(groups.system_group.locked,true);
 assert.notEqual(group.id,groups.system_group.id);
 const row=add('assigned-reseller');
 const read=()=>call('GET','/resellers/'+row.id);
 assert.ok(!read().dashboard_group_id);
 assert.ok(read().dashboard_groups.some(g=>g.id===group.id));
 assert.ok(!read().dashboard_groups.some(g=>g.id===groups.system_group.id));
 assert.throws(()=>patch(row,{dashboard_group_id:groups.system_group.id}));
 call('PATCH',path+'/'+group.id,{revision:group.revision,permissions:['view_users']});
 patch(row,{dashboard_group_id:group.id});
 assert.equal(read().dashboard_group_id,group.id);
 assert.equal(s.login('assigned-reseller',password).actor.role,'reseller');
 assert.deepEqual(call('GET',path+'/'+group.id).permissions,['view_users']);
 assert.deepEqual(call('GET',path).system_group,groups.system_group);
});
