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

async function render(t,{count=3,actor={role:'admin'},selectedIds=[],selectedRows,rejectPreview=false,patch,onBatch,
  active=()=>true,onBusy,reviewPending}={}) {
  const createElement=tag=>new Element(tag);
  const document={createElement,createElementNS:(_,tag)=>createElement(tag),createTextNode:s=>s};
  for(const [key,value] of Object.entries({Node:Element,Element,document})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const records=Array.from({length:count},(_,i)=>account(i+1)),calls=[],alerts=[];
  const byId=new Map(records.map(r=>[r.id,r]));
  records[0].provisioning_required=true;
  if(records[2])records[2].line_cancelled=true;
  async function request(path,options={}){
    if(options.method==='PATCH')return patch(path,options.body);
    calls.push(structuredClone({path,...options}));
    if(!options.body)return {items:records};
    if(rejectPreview)throw Object.assign(new Error('Concurrent edit'),{row_index:0});
    const {rows,dry_run}=options.body;
    const items=rows.map(({id,original_username,revision,...patch})=>{
      const old=byId.get(id);
      const changes=Object.entries(patch).map(([field,after])=>({field,before:old[field]??'',after}));
      return {id,username:patch.username??original_username,revision:revision+1,changes};
    });
    const result={atomic:true,mode:'profile',dry_run,total:rows.length,items};
    onBatch?.(result,options.body);
    return result;
  }
  const main=createElement('main');
  await showBulkProfiles(main,{request,actor,active,onBusy,reviewPending,toast:msg=>alerts.push(msg),selectedIds,selectedRows});
  return {main,calls,alerts,click:text=>main.button(text).fire('click')};
}

test('draft uses immutable IDs, rejects unsupported fields and duplicate logins, and rolls back an oversized shared edit',()=>{
  const records=Array.from({length:10001},(_,i)=>account(i+1));
  const draft=profileDraft([...records,{...account(10002),archived:true}],{admin:true});
  assert.equal(draft.source.has('sub-10002'),false);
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

const ids=count=>Array.from({length:count},(_,i)=>'sub-'+(i+1));
async function fillSwitch({main,click}){
  main.field('Shared Switch').value='New switch';
  await click('Fill selected');
  await click('Review changes');
}

test('10,000 selected users get one full preflight, a paged review and one ordered save without truncation',async t=>{
  const selectedIds=ids(10000),selectedRows=selectedIds.map((_,i)=>account(i+1)),busy=[];
  const ui=await render(t,{count:selectedIds.length,selectedIds,selectedRows,onBusy:value=>busy.push(value)});
  const {main,click,calls,alerts}=ui;
  main.field('Search users').input('line10000');
  assert.equal(main.field('Select line10000').checked,true);
  await fillSwitch(ui);
  assert.match(main.textContent,/10000 changes across 10000 users/);
  assert.equal(calls.length,101);
  assert.ok(calls.slice(1).every(c=>c.body.dry_run&&c.body.rows.length===100));
  assert.deepEqual(calls.slice(1).flatMap(c=>c.body.rows.map(r=>r.id)),selectedIds);
  assert.match(main.field('Review subscriber changes').textContent,/line100Switch/);
  assert.doesNotMatch(main.field('Review subscriber changes').textContent,/line101Switch/);
  for(let i=1;i<100;i++)await click('Next group');
  assert.match(main.field('Review subscriber changes').textContent,/line10000Switch/);
  assert.equal(main.button('Next group').disabled,true);
  const apply=main.button('Save all changes');
  await Promise.all([apply.fire('click'),apply.fire('click')]);
  assert.equal(calls.length,201);
  const writes=calls.slice(101).map(c=>c.body);
  assert.equal(new Set(writes.map(b=>b.request_id)).size,100);
  writes.forEach((body,i)=>{
    assert.equal(body.dry_run,false);
    assert.deepEqual(body.rows,calls[i+1].body.rows);
  });
  assert.deepEqual(alerts,['Saved changes for 10000 users.']);
  assert.deepEqual(busy,[true,false,true,false]);
});

test('select all matching spans pages and splits large UTF-8 values below the request limit',async t=>{
  const {main,click,calls}=await render(t,{count:102});
  main.field('Show users').input('offline');
  await click('Select all matching');
  main.field('Field to fill').input('note');
  main.field('Shared Note').value='界'.repeat(2000);
  await click('Fill selected');
  await click('Review changes');
  const checks=calls.slice(1);
  assert.equal(checks.length,2);
  assert.ok(checks[0].body.rows.length<100);
  assert.ok(checks.every(c=>Buffer.byteLength(JSON.stringify(c.body))<1024*1024));
  assert.deepEqual(checks.flatMap(c=>c.body.rows.map(r=>r.id)),ids(102).filter(id=>id!=='sub-2'));
});

test('stale, missing, duplicate or oversized selection never silently opens a partial editor',async t=>{
  for(const selection of [
    {selectedIds:['sub-1','sub-2'],selectedRows:[account(1),{...account(2),revision:99}]},
    {selectedIds:['sub-1','sub-2'],selectedRows:[account(1),{...account(2),status:'disabled'}]},
    {selectedIds:['sub-1','sub-2'],selectedRows:[account(1),{...account(2),username:'renamed'}]},
    {selectedIds:['sub-1','sub-4']},
    {selectedIds:['sub-1','sub-1']},
    {selectedIds:ids(10001),count:10001}
  ]){
    const {main,calls}=await render(t,selection);
    assert.ok(main.find(n=>n.role==='alert'));
    assert.equal(main.button('Review changes'),undefined);
    assert.equal(calls.length,1);
  }
});

test('a later dry run conflict or incomplete preview blocks the entire save and keeps edits',async t=>{
  for(const fail of [
    ()=>{throw Object.assign(Error('Concurrent edit'),{row_index:1,status:409});},
    result=>result.items.pop(),
    result=>{result.items[0].changes[0].after='Unexpected change';}
  ]){
    const ui=await render(t,{count:205,selectedIds:ids(205),onBatch:result=>{
      if(result.items[0].id==='sub-101')fail(result);
    }});
    await fillSwitch(ui);
    assert.equal(ui.calls.length,3);
    assert.ok(ui.calls.slice(1).every(c=>c.body.dry_run));
    assert.match(ui.main.find(n=>n.role==='alert').textContent,/No changes saved/);
    assert.equal(ui.main.button('Save all changes'),undefined);
    assert.equal(ui.main.field('Switch for line1').value,'New switch');
  }
});

test('a rejected middle group stops writes and leaves only the unsaved users to review again',async t=>{
  let reject=true;
  const ui=await render(t,{count:205,selectedIds:ids(205),onBatch:result=>{
    if(!result.dry_run&&result.items[0].id==='sub-101'&&reject){
      reject=false;throw Object.assign(Error('Changed'),{status:409,row_index:3});
    }
  }});
  const {main,calls,click,alerts}=ui;
  await fillSwitch(ui);
  const oldSave=main.button('Save all changes');
  await oldSave.fire('click');
  assert.equal(calls.length,6);
  assert.match(main.find(n=>n.role==='alert').textContent,/100 confirmed saved .* 105 unprocessed.*line104/);
  assert.equal(main.field('Select line1'),undefined);
  assert.equal(main.field('Select line101').checked,true);
  assert.equal(main.button('Save all changes'),undefined);
  await click('Review changes');
  assert.deepEqual(calls.slice(6).flatMap(c=>c.body.rows.map(r=>r.id)),ids(205).slice(100));
  await oldSave.fire('click');
  assert.equal(calls.length,8);
  await click('Save all changes');
  assert.deepEqual(calls.slice(8).flatMap(c=>c.body.rows.map(r=>r.id)),ids(205).slice(100));
  assert.deepEqual(alerts,['Saved changes for 105 users.']);
});

test('unconfirmed groups cannot be replayed and later groups stay untouched',async t=>{
  const pending=[];
  for(const fail of [
    result=>{result.items[0].id='wrong-id';},
    result=>{result.items[0].changes[0].before='Different';},
    result=>{result.items[0].revision++;},
    ()=>{throw Object.assign(Error('Connection lost'),{pendingIntent:{id:'pending'}});}
  ]){
    const ui=await render(t,{count:205,selectedIds:ids(205),reviewPending:value=>pending.push(value),onBatch:result=>{
      if(!result.dry_run&&result.items[0].id==='sub-101')fail(result);
    }});
    await fillSwitch(ui);
    const save=ui.main.button('Save all changes');
    await save.fire('click');await save.fire('click');
    assert.equal(ui.calls.length,6);
    assert.match(ui.main.find(n=>n.role==='alert').textContent,/100 confirmed saved .* 100 unconfirmed .* 5 unprocessed/);
    assert.equal(ui.main.button('Save all changes'),undefined);
    assert.ok(ui.main.button('Return to user list'));
    assert.deepEqual(ui.alerts,[]);
  }
  assert.deepEqual(pending,[{id:'pending'}]);
});

test('navigating away stops the next group during preflight and during commit',async t=>{
  for(const dryRun of [true,false]){
    let active=true,locked=false;
    const ui=await render(t,{count:205,selectedIds:ids(205),active:()=>active,onBusy:value=>{locked=value;},onBatch:result=>{
      if(result.dry_run===dryRun)active=false;
    }});
    await fillSwitch(ui);
    if(!dryRun)await ui.click('Save all changes');
    assert.equal(ui.calls.length,dryRun?2:5);
    assert.equal(locked,false);
    assert.deepEqual(ui.alerts,[]);
  }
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
