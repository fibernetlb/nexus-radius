import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mountProradiusImport} from '../public/proradius-import.js';
import {confirmDelete} from '../public/backup-delete.js';

class El {
  constructor(tag){this.tag=tag;this.children=[];this.events={};this.attributes={};}
  setAttribute(name,value){this.attributes[name]=value;}
  getAttribute(name){return this.attributes[name];}
  addEventListener(name,fn){(this.events[name]??=[]).push(fn);}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
  set value(text){this.data=text;if(this.type==='file'&&!text)this.files=[];}
  get value(){return this.data;}
  set textContent(text){this.children=[text];}
  get textContent(){return this.children.map(item=>item instanceof El?item.textContent:item).join('');}
  get childElementCount(){return this.children.filter(item=>item instanceof El).length;}
  *tree(){yield this;for(const item of this.children)if(item instanceof El)yield* item.tree();}
  find(tag,filter=()=>true){return [...this.tree()].find(item=>item.tag===tag&&filter(item));}
  button(name){return this.find('button',item=>item.textContent===name);}
  querySelector(selector){if(selector==='.rf-dialog-heading button')return this.find('button',e=>e.getAttribute('aria-label')==='Close dialog');}
  fire(type){for(const fn of this.events[type]||[])fn({target:this});}
  click(){assert.ok(!this.disabled&&!this.hidden);this.fire('click');}
  check(value){this.checked=value;this.fire('change');}
  focus(){}
  showModal(){this.open=true;}
  close(){this.open=false;this.fire('close');}
  remove(){this.removed=true;}
}

function environment(t,globalValues) {
  for(const [name,value] of Object.entries(globalValues)){
    const previous=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,writable:true,value});
    t.after(()=>previous?Object.defineProperty(globalThis,name,previous):delete globalThis[name]);
  }
}
const keys=['resellers','subscribers','invoices','transactions','receipts'];
const counts={total:6,add:1,existing:2,conflicts:2,ignored:1};
const previewToken=crypto.randomUUID();
const summary={...Object.fromEntries(keys.map(key=>[key,counts])),issues:[{section:'subscribers',ref:'A12',reason:'<sample> mismatch'}]};
const pass=(data={},status=200)=>({
  ok:status===200,headers:new Headers(),json:async()=>status===200?
    {data:{applied:false,token:previewToken,expires_at:new Date(Date.now()+60000).toISOString(),summary,...data}}:data
});
const sample=()=>new File(['mock bytes'],'fixture.sql.gz',{type:'application/gzip'});
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function ui(t,respond=(path)=>pass({applied:path.endsWith('/apply')}),actor={role:'admin'}){
  const calls=[],notices=[];
  environment(t,{document:{createElement:tag=>new El(tag)},fetch:(path,opts)=>{
    calls.push({path,...opts});
    return respond(path,opts);
  }});
  const root=new El('main');
  const dispose=mountProradiusImport(root,{actor,toast:text=>notices.push(text)});
  t.after(dispose);
  const picker=root.find('input',i=>i.type==='file');
  const choose=file=>{picker.files=[file];picker.fire('change');};
  const section=name=>root.find('input',i=>i.value===name);
  const accept=root.find('label',el=>el.textContent.startsWith('I reviewed'))?.find('input');
  return {root,dispose,calls,picker,choose,section,accept,notices,preview:root.button('Preview import'),apply:root.button('Apply import')};
}

test('the PROradius import panel is unavailable to non-admin and read-only actors',t=>{
  for(const actor of [{role:'reseller'},{role:'admin',read_only:true},null]){
    const f=ui(t,undefined,actor);
    assert.equal(f.root.childElementCount,0);
    assert.equal(f.calls.length,0);
  }
});

test('preview and apply send only the selected sections and the same raw file, with one confirmation',async t=>{
  const f=ui(t),file=sample();
  f.choose(file);
  assert.equal(f.calls.length,0);
  f.preview.click();await settle();
  const first=f.calls[0];
  assert.equal(first.path,'/api/security/proradius/preview');
  assert.equal(first.method,'POST');assert.equal(first.body,file);
  assert.equal(first.redirect,'error');assert.equal(first.credentials,'same-origin');
  assert.deepEqual(first.headers,{'X-Requested-With':'accel-radius','Content-Type':'application/gzip','X-Import-Sections':keys.join(',')});
  assert.match(f.root.textContent,/Review skipped records \(1 of 10\)/);
  assert.match(f.root.textContent,/<sample> mismatch/);
  assert.ok(!f.root.textContent.includes(previewToken));
  assert.ok(f.apply.disabled);
  f.accept.check(true);assert.ok(!f.apply.disabled);
  f.section('receipts').check(false);
  assert.ok(f.apply.disabled);assert.ok(!f.accept.checked);assert.equal(f.calls.length,1);
  assert.equal(f.root.find('table'),undefined);
  f.preview.click();await settle();
  f.accept.check(true);f.apply.click();f.apply.fire('click');
  assert.equal(f.calls.length,3);assert.ok(f.apply.disabled);
  const last=f.calls[2];
  assert.equal(last.path,'/api/security/proradius/apply');assert.equal(last.body,file);
  assert.equal(last.headers['X-Import-Sections'],keys.slice(0,4).join(','));
  assert.equal(last.headers['X-Import-Preview'],previewToken);
  await settle();
  assert.ok(f.apply.disabled);assert.equal(f.picker.files.length,0);
  assert.match(f.root.textContent,/4 new records added/);assert.equal(f.notices.length,1);
});

test('file selection rejects empty, oversize and incompatible backups before transfer',t=>{
  const f=ui(t);
  for(const file of [{size:0,name:'empty.sql.gz'},{size:67108865,name:'large.sql.gz'},{size:67,name:'other.db'}]){
    f.choose(file);
    assert.ok(f.preview.disabled);
  }
  assert.equal(f.calls.length,0);
  f.choose({size:67108864,name:'limit.SQL.GZ'});assert.ok(!f.preview.disabled);
  const all=f.root.find('label',e=>e.textContent==='Select all').find('input');
  all.check(false);assert.ok(f.preview.disabled);
  f.section('receipts').check(true);assert.ok(!f.preview.disabled);assert.ok(all.indeterminate);
});

test('even a replacement file with the same name requires a new preview',async t=>{
  const f=ui(t);f.choose(sample());f.preview.click();await settle();f.accept.check(true);
  f.picker.files=[sample()];f.apply.click();
  assert.equal(f.calls.length,1);assert.ok(f.apply.disabled);
  assert.match(f.root.textContent,/Preview again/);
});

test('cancel aborts preview and ignores a delayed response',async t=>{
  const delayed=Promise.withResolvers();
  const f=ui(t,()=>delayed.promise);f.choose(sample());f.preview.click();
  f.root.button('Cancel preview').click();
  assert.ok(f.calls[0].signal.aborted);assert.equal(f.picker.files.length,0);
  delayed.resolve(pass());await settle();
  assert.equal(f.root.find('table'),undefined);assert.ok(f.apply.disabled);
});

test('expired and incomplete previews, rejected uploads and zero additions never authorize apply',async t=>{
  const replies=[
    pass({expires_at:'2024-01-01T00:00:00.000Z'}),pass({summary:{}}),pass({error:'Import unavailable.'},409),
    pass({summary:Object.fromEntries(keys.map(key=>[key,{...counts,total:5,add:0}]))})
  ];
  const f=ui(t,()=>replies.shift());f.choose(sample());
  for(const expected of [/expired/,/Could not verify/,/Import unavailable/,/No new records/]){
    f.preview.click();await settle();
    assert.ok(f.apply.disabled);
    assert.match(f.root.textContent,expected);
  }
});

test('uncertain completion consumes the preview and requires explicit review before retrying',async t=>{
  const f=ui(t,path=>{if(path.endsWith('/apply'))throw Error('Connection lost');return pass();});
  f.choose(sample());f.preview.click();await settle();f.accept.check(true);
  f.apply.click();await settle();
  assert.match(f.root.textContent,/Could not verify whether the import completed/);
  assert.equal(f.calls.length,2);
  assert.ok(f.apply.disabled);assert.ok(!f.accept.checked);assert.ok(!f.preview.disabled);
});

test('delete only requests the reviewed revision, with cancel, busy, failure and completion states',async t=>{
  const body=new El('body'),make=tag=>new El(tag);
  environment(t,{Node:El,document:{body,createElement:make,createElementNS:(_,tag)=>make(tag),createTextNode:text=>text}});
  const row={id:'backup 1',revision:3,size:2457,filename:'sample.bin',encrypted:true,created_at:'2026-12-01T00:00:00Z'};
  const calls=[],events=[];
  const open=()=>{
    confirmDelete(row,{request:async(...args)=>{calls.push(args);if(calls.length===1)throw Error('Revision changed.');},
      refresh:()=>events.push('refresh'),toast:text=>events.push(text)});
    return body.children.at(-1);
  };
  let dialog=open();
  assert.match(dialog.textContent,/Encrypted daily backup/);assert.match(dialog.textContent,/sample.bin/);
  dialog.button('Cancel').click();assert.equal(calls.length,0);assert.ok(dialog.removed);
  dialog=open();dialog.button('Delete permanently').click();await settle();
  assert.match(dialog.textContent,/Revision changed/);assert.equal(events.length,0);
  dialog.button('Cancel').click();
  dialog=open();const submit=dialog.button('Delete permanently');submit.click();submit.fire('click');
  await settle();
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],['/settings/backups/backup%201/delete',{method:'POST',body:{revision:3,confirm:true}}]);
  assert.ok(dialog.removed);assert.deepEqual(events,['Backup deleted.','refresh']);
});
