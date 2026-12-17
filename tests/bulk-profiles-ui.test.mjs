import test from 'node:test';
import assert from 'node:assert/strict';
import {profileDraft, showBulkProfiles} from '../public/bulk-profiles.js';

const account=n=>({id:'sub-'+n,username:'line'+n,name:'Fixture '+n,revision:n,mobile:'00'+n,online:n===2,
  plan_name:'Test service',reseller_name:'Test partner',private_fixture:'must not be submitted'});

// Minimal DOM for the real controls. Only the directory and HTTP transport are stubbed.
class Element {
  constructor(tag) {
    this.tag=tag;this.children=[];this.events={};this.value='';this.disabled=false;
    this.classList={toggle(){}};
  }
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  setAttribute(key,value){this[key]=value;}
  removeAttribute(key){delete this[key];}
  addEventListener(type,action){this.events[type]=action;}
  focus(){}
  reportValidity(){return true;}
  showModal(){this.open=true;}
  close(){this.open=false;this.fire('close');}
  remove(){this.replaceChildren();}
  get textContent(){return this.children.map(n=>n instanceof Element?n.textContent:String(n)).join('');}
  set textContent(text){this.replaceChildren(text);}
  find(test){
    if(test(this))return this;
    for(const child of this.children)if(child instanceof Element){
      const found=child.find(test);if(found)return found;
    }
  }
  field(label){return this.find(n=>n['aria-label']===label);}
  button(text){return this.find(n=>n.tag==='button'&&n.textContent===text);}
  fire(type){assert.ok(!this.disabled);return this.events[type]({target:this,currentTarget:this,preventDefault(){}});}
  input(value){
    if(this.type==='checkbox')this.checked=value;else this.value=value;
    return this.fire(this.type==='checkbox'||this.tag==='select'?'change':'input');
  }
}

async function render(t,{count=3,actor={role:'admin'},selectedIds=[],rejectPreview=false,patch}={}) {
  const createElement=tag=>new Element(tag);
  const document={createElement,createElementNS:(_,tag)=>createElement(tag),createTextNode:s=>s};
  for(const [key,value] of Object.entries({Node:Element,Element,document})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const records=Array.from({length:count},(_,i)=>account(i+1)),calls=[],alerts=[];
  records[0].provisioning_required=true;
  if(records[2])records[2].line_cancelled=true;
  async function request(path,options={}){
    if(options.method==='PATCH')return patch(path,options.body);
    calls.push(structuredClone({path,...options}));
    if(!options.body)return {items:records};
    if(rejectPreview)throw Object.assign(new Error('Concurrent edit'),{row_index:0});
    const {rows,dry_run}=options.body;
    const items=rows.map(({id,original_username,revision,...patch})=>{
      const old=records.find(r=>r.id===id);
      const changes=Object.entries(patch).map(([field,after])=>({field,before:old[field]??'',after}));
      return {id,username:patch.username??original_username,revision:revision+1,changes};
    });
    return {atomic:true,mode:'profile',dry_run,total:rows.length,items};
  }
  const main=createElement('main');
  await showBulkProfiles(main,{request,actor,active:()=>true,toast:msg=>alerts.push(msg),selectedIds});
  return {main,calls,alerts,click:text=>main.button(text).fire('click')};
}

test('draft uses immutable IDs, rejects unsupported fields and duplicate logins, and rolls back an oversized shared edit',()=>{
  const records=Array.from({length:101},(_,i)=>account(i+1));
  const draft=profileDraft([...records,{...account(102),archived:true}],{admin:true});
  assert.equal(draft.source.has('sub-102'),false);
  for(const key of ['password','status','plan_id','reseller_id','secret','__proto__'])
    assert.throws(()=>draft.set('sub-1',key,'invalid'));
  assert.throws(()=>draft.set('sub-2','username','different'));
  assert.throws(()=>draft.fill(['sub-1'],'username','same'));
  draft.set('sub-1','name','  New name  ');
  assert.throws(()=>draft.fill(records.map(u=>u.id),'address','Shared address'));
  assert.deepEqual(draft.rows(),[{id:'sub-1',revision:1,original_username:'line1',name:'New name'}]);
  draft.set('sub-1','username','line2');
  assert.throws(()=>draft.rows(),/already in use/);
  draft.set('sub-1','username','line1');
  draft.set('sub-1','name','Fixture 1');
  assert.deepEqual(draft.rows(),[]);
});

test('Change Bulk previews only changed fields and saves the exact reviewed data once, refreshing login and revision',async t=>{
  const {main,calls,click,alerts}=await render(t);
  assert.equal(main.field('New PPP username for line2').disabled,true);
  assert.equal(main.button('Review changes').disabled,true);
  main.field('New PPP username for line1').input('new-line');
  main.field('Customer name for line2').input('ليلى حسن');
  await click('Review changes');
  const rows=[{id:'sub-1',revision:1,original_username:'line1',username:'new-line'},
    {id:'sub-2',revision:2,original_username:'line2',name:'ليلى حسن'}];
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],{path:'/users/bulk',method:'POST',body:{mode:'profile',dry_run:true,rows}});
  const table=main.field('Review subscriber changes').textContent;
  assert.match(table,/line1New PPP usernameline1new-line/);
  assert.match(table,/line2Customer nameFixture 2ليلى حسن/);
  await click('Back to editing');
  assert.equal(main.field('New PPP username for line1').value,'new-line');
  main.field('Mobile for line2').input('00120');
  rows[1].mobile='00120';
  await click('Review changes');
  assert.deepEqual(calls[2].body.rows,rows);
  const save=main.button('Save all changes');
  await Promise.all([save.fire('click'),save.fire('click')]);
  assert.equal(calls.length,4);
  assert.equal(calls[3].path,'/users/bulk');
  const {request_id,...payload}=calls[3].body;
  assert.match(request_id,/^[a-f0-9-]{36}$/);
  assert.deepEqual(payload,{mode:'profile',dry_run:false,rows});
  assert.equal(alerts.length,1);
  assert.equal(main.button('Review changes').disabled,true);
  main.field('Mobile for new-line').input('');
  await click('Review changes');
  assert.deepEqual(calls.at(-1).body.rows,[{id:'sub-1',revision:2,original_username:'new-line',mobile:''}]);
});

test('selection, filters and shared fill keep edits across pages, with independent row undo',async t=>{
  const {main,calls,click}=await render(t,{count:26,selectedIds:['sub-1','sub-2']});
  assert.equal(main.field('Show users').value,'selected');
  assert.equal(main.field('Select line3'),undefined);
  main.field('Show users').input('all');
  await click('Next');
  main.field('Select line26').input(true);
  main.field('Show users').input('online');
  assert.equal(main.field('Select line1'),undefined);
  assert.equal(main.field('Select line2').checked,true);
  main.field('Shared Switch').value='Core A';
  await click('Fill selected');
  for(const login of ['line1','line2','line26'])assert.equal(main.field('Switch for '+login).value,'Core A');
  await click('Clear selection');
  main.field('Search users').input('line26');
  assert.equal(main.field('Switch for line1'),undefined);
  main.field('Undo edits for line26').fire('click');
  main.field('Search users').input('');
  main.field('Show users').input('dirty');
  assert.equal(main.field('Switch for line26'),undefined);
  await click('Review changes');
  assert.deepEqual(calls.at(-1).body.rows,[1,2].map(n=>({id:'sub-'+n,revision:n,original_username:'line'+n,switch_name:'Core A'})));
});

test('reseller cannot rename, preview conflicts retain edits, and no save is offered after failure',async t=>{
  const {main,click,calls}=await render(t,{actor:{role:'reseller'},rejectPreview:true});
  assert.equal(main.field('New PPP username for line1'),undefined);
  assert.throws(()=>profileDraft([account(1)]).set('sub-1','username','replacement'));
  main.field('Customer name for line1').input('Updated');
  await click('Review changes');
  assert.match(main.find(n=>n.role==='alert').textContent,/line1.*Concurrent edit/);
  assert.equal(main.field('Customer name for line1').value,'Updated');
  assert.equal(main.button('Save all changes'),undefined);
  assert.equal(calls.length,2);
});

test('read-only viewer gets no editor and no directory request',async t=>{
  const {main,calls}=await render(t,{actor:{role:'reseller',read_only:true}});
  assert.match(main.textContent,/Read-only access/);
  assert.equal(main.button('Review changes'),undefined);
  assert.deepEqual(calls,[]);
});

test('an individual PPP change is independent of selection, fill, review and other pending edits',async t=>{
  let submitted=0;
  const sample=crypto.randomUUID();
  const {main,calls,alerts,click}=await render(t,{selectedIds:['sub-1','sub-2'],patch:(path,body)=>{
    submitted++;
    assert.equal(path,'/users/sub-1');
    assert.deepEqual(body,{expected_username:'line1',revision:1,password:sample});
    return {user:{id:'sub-1',username:'line1'},revision:2};
  }});
  assert.doesNotMatch(main.field('Field to fill').textContent,/password/i);
  assert.equal(main.find(n=>n.type==='password'),undefined);
  main.field('Customer name for line1').input('Profile edit');
  main.field('Set PPP password for line1').fire('click');
  const form=main.find(n=>n.tag==='form'),first=form.controls.get('password'),second=form.controls.get('confirm');
  assert.equal(first.type,'password');assert.equal(first.value,'');
  first.value=sample;second.value='different';
  form.fire('submit');
  assert.equal(submitted,0);assert.match(main.textContent,/same new password/);
  first.value=sample;second.value=sample;
  form.fire('submit');form.fire('submit');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(submitted,1);assert.equal(first.value,'');assert.equal(second.value,'');
  assert.ok(main.field('Change PPP password for line1'));
  assert.equal(main.field('Select line2').checked,true);
  assert.equal(alerts.length,1);
  await click('Review changes');
  assert.deepEqual(calls.at(-1).body.rows,[{id:'sub-1',revision:2,original_username:'line1',name:'Profile edit'}]);
  assert.ok(!JSON.stringify([calls,alerts,main.textContent]).includes(sample));
});

test('PPP form blocks pending renames and cancelled lines, clears on cancel, and handles stale records safely',async t=>{
  let submitted=0;
  const {main,alerts,click}=await render(t,{patch:()=>{submitted++;throw Object.assign(Error('untrusted detail'),{status:409});}});
  assert.equal(main.field('Change PPP password for line3'),undefined);
  const open=()=>main.field('Set PPP password for line1').fire('click');
  main.field('New PPP username for line1').input('draft');
  open();assert.match(main.textContent,/Save or undo/);assert.equal(main.find(n=>n.tag==='dialog'),undefined);
  main.field('New PPP username for line1').input('line1');
  open();
  const first=main.find(n=>n.name==='password');
  first.value=crypto.randomUUID();await click('Cancel');assert.equal(first.value,'');assert.equal(submitted,0);
  open();
  const form=main.find(n=>n.tag==='form');
  for(const field of form.controls.values())field.value='a';
  form.fire('submit');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(submitted,1);assert.equal(alerts.length,0);
  assert.match(main.textContent,/account changed/);assert.doesNotMatch(main.textContent,/untrusted detail/);
  assert.ok(main.field('Set PPP password for line1'));
});
