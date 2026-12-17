import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {subscriberEditor} from '../public/subscriber-editor.js';
import {resellerEditor} from '../public/reseller-editor.js';

// Run the real form and its submit handlers with a pending network request.
class Element extends EventTarget {
  children=[];
  value='';
  checked=false;
  disabled=false;
  constructor(tag){super();this.tag=tag;}
  setAttribute(key,value){this[key]=value;}
  removeAttribute(key){delete this[key];}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
  get options(){return this.children;}
  get textContent(){return this.children.map(c=>c.textContent??c).join('');}
  set textContent(value){this.replaceChildren(value);}
  reportValidity(){return true;}
  focus(){}
}

function fixture(t){
  const document={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:String};
  for(const [key,value] of Object.entries({Node:Element,document})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const rows=[{id:'branch',login:'west',name:'West',operator_name:'Office',login_status:'active',status:'active',
    permission_group:'reseller',credit_limit_currency:'USD',credit_limit_cents:2000,password_configured:true,revision:7},
    {id:'parent',login:'east',name:'East',status:'active'}];
  const writes=[],pending=[],saved=[];
  async function request(path,options){
    if(!options&&path==='/plans')return [{id:'basic',name:'Basic'},{id:'plus',name:'Plus'}];
    if(!options&&path==='/resellers')return rows;
    if(!options&&path.startsWith('/reference/customers?'))return [];
    writes.push({path,...options});
    const response=Promise.withResolvers();
    pending.push(response);
    return response.promise;
  }
  const common={actor:{role:'admin'},api:request,onSaved:result=>saved.push(result),onCancel(){}};
  async function subscriber(overrides={}){
    const user={id:'line',username:'sample',name:'Sample',status:'active',plan_id:'basic',reseller_id:null,
      line_type:'none',valid_until:null,invoice_due_days:1,...overrides};
    return controls(await subscriberEditor({...common,data:{user,revision:4,capabilities:{admin_correction:true}}}));
  }
  function reseller(){
    return controls(resellerEditor({...common,request,rows,row:rows[0],settings:{billing_currency:'USD'}}));
  }
  return {subscriber,reseller,writes,pending,saved};
}

function controls(view){
  const form=view.children.find(el=>el.tag==='form');
  const actions=form.children.at(-1);
  const submit=actions.children.find(el=>el.type==='submit');
  const error=actions.children.find(el=>el.role==='alert');
  assert.ok(submit.disabled);
  assert.equal(form.controls.has('correction_reason'),false);
  assert.doesNotMatch(actions.textContent,/I understand|Confirm and save|Review changes/i);
  function edit(name,value){
    const input=form.controls.get(name);
    assert.ok(input&&!input.disabled,name);
    if(input.type==='checkbox')input.checked=value;
    else input.value=value;
    form.dispatchEvent(new Event('input'));
  }
  function save(){
    assert.equal(submit.textContent,'Save changes');
    assert.ok(!submit.disabled);
    form.dispatchEvent(new Event('submit'));
    assert.ok(submit.disabled);
    // An extra submit event during the request must not trigger a second write.
    form.dispatchEvent(new Event('submit'));
  }
  return {edit,save,error,form};
}

test('one subscriber save applies expiry, owner and ordinary edits together without a reason or preview',async t=>{
  const f=fixture(t),ui=await f.subscriber();
  const date='2031-01-05T12:00';
  ui.edit('valid_until',date);
  ui.edit('reseller_id','branch');
  ui.edit('mobile','00123');
  assert.equal(f.writes.length,0);
  ui.save();
  assert.deepEqual(f.writes,[{path:'/reference/users/line',method:'PATCH',body:{
    revision:4,mobile:'00123',admin_correction:{expected_reseller_id:null,expected_plan_id:'basic',
      expected_valid_until:null,reseller_id:'branch',valid_until:new Date(date).toISOString()}
  }}]);
  const result={user:{id:'line'},revision:5};
  f.pending[0].resolve(result);
  await setImmediate();
  assert.deepEqual(f.saved,[result]);
  assert.equal(f.writes.length,1);
});

test('a paid online subscriber gets a direct plan selector and a disconnect notice only while the plan differs',async t=>{
  const f=fixture(t),expiry='2099-01-05T10:00:00.000Z';
  const ui=await f.subscriber({valid_until:expiry,online:true});
  const actions=ui.form.children.at(-1);
  assert.ok(ui.form.controls.get('plan_id').options.some(o=>o.value==='plus'));
  ui.edit('plan_id','plus');
  assert.match(actions.textContent,/1 change · Saving disconnects this user.*scheduled renewal.*price at renewal/i);
  ui.edit('plan_id','basic');
  assert.doesNotMatch(actions.textContent,/disconnects/);
  assert.equal(f.writes.length,0);
  ui.edit('plan_id','plus');
  ui.edit('mobile','00123');
  ui.save();
  assert.deepEqual(f.writes,[{path:'/reference/users/line',method:'PATCH',body:{
    revision:4,plan_id:'plus',mobile:'00123',profile_plan:{expected_reseller_id:null,expected_plan_id:'basic',
      expected_valid_until:expiry}
  }}]);
  f.pending[0].resolve({user:{id:'line'},revision:5});
  await setImmediate();
  assert.equal(f.saved.length,1);
});

test('subscriber access changes retry directly after an error and retain unsaved data',async t=>{
  const f=fixture(t),ui=await f.subscriber();
  ui.edit('status','suspended');
  ui.edit('framed_ip','192.0.2.1');
  ui.save();
  assert.equal(f.writes.length,1);
  f.pending[0].reject(Error('Address unavailable'));
  await setImmediate();
  assert.equal(ui.error.textContent,'Address unavailable');
  assert.equal(ui.form.controls.get('status').value,'suspended');
  assert.equal(f.saved.length,0);
  ui.edit('framed_ip','192.0.2.2');
  ui.save();
  assert.equal(f.writes.length,2);
  assert.deepEqual(f.writes[1].body,{revision:4,status:'suspended',framed_ip:'192.0.2.2'});
  f.pending[1].resolve({user:{id:'line'},revision:5});
  await setImmediate();
  assert.equal(f.saved.length,1);
});

test('one reseller save applies sign-in, account and parent service changes without a confirmation checkbox',async t=>{
  const f=fixture(t),ui=f.reseller();
  ui.edit('login_status','suspended');
  ui.edit('status','suspended');
  ui.edit('parent_reseller_id','parent');
  ui.edit('copy_services',true);
  assert.equal(f.writes.length,0);
  ui.save();
  assert.deepEqual(f.writes,[{path:'/resellers/branch',method:'PATCH',body:{
    revision:7,login_status:'suspended',status:'suspended',parent_reseller_id:'parent',service_mode:'parent'
  }}]);
  const result={id:'branch',revision:8};
  f.pending[0].resolve(result);
  await setImmediate();
  assert.deepEqual(f.saved,[result]);
  assert.equal(f.writes.length,1);
});
