import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {createReferenceNases} from '../public/reference-nases.js';

// Run the NAS form with the DOM operations it uses and a synthetic NAS API.
class Element extends EventTarget {
  constructor(tag) {
    super();
    this.tag=tag;
    this.children=[];
    this.style={};
    this.value='';
    this.classList={
      contains:name=>(this.className||'').split(' ').includes(name),
      add:name=>this.classList.toggle(name,true),
      toggle:(name,force)=>{
        const list=new Set((this.className||'').split(' ').filter(Boolean));
        if(force)list.add(name);else list.delete(name);
        this.className=[...list].join(' ');
      }
    };
  }
  get isConnected(){return true;}
  get textContent(){return this.children.map(child=>child.textContent??child).join('');}
  set textContent(value){this.replaceChildren(value);}
  setAttribute(name,value){this[name]=value;}
  removeAttribute(name){delete this[name];}
  append(...children){
    for(const child of children)if(child instanceof Element)child.parentElement=this;
    this.children.push(...children);
  }
  prepend(child){this.append(child);this.children.unshift(this.children.pop());}
  replaceChildren(...children){this.children=[];this.append(...children);}
  replaceWith(next){next.parentElement=this.parentElement;this.parentElement.children.splice(this.parentElement.children.indexOf(this),1,next);}
  remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(child=>child!==this);}
  querySelectorAll(selector){
    const property=/^([a-z]*)\[([^=]+)="([^"]+)"\]$/.exec(selector);
    const matches=node=>property?(!property[1]||node.tag===property[1])&&node[property[2]]===property[3]:
      selector.startsWith('.')?node.className?.split(' ').includes(selector.slice(1)):node.tag===selector;
    return this.children.filter(child=>child instanceof Element)
      .flatMap(child=>[...(matches(child)?[child]:[]),...child.querySelectorAll(selector)]);
  }
  querySelector(selector){return this.querySelectorAll(selector)[0];}
  reportValidity(){return true;}
  showModal(){this.open=true;}
  close(){this.open=false;this.dispatchEvent(new Event('close'));}
  focus(){}
}

function nasUI(t){
  const main=new Element('main'),body=new Element('body'),writes=[];
  const document=Object.assign(new EventTarget(),{body,createElement:tag=>new Element(tag),
    createElementNS:(_,tag)=>new Element(tag),createTextNode:String});
  const window=Object.assign(new EventTarget(),{localStorage:{getItem:()=>null}});
  const globals={Node:Element,document,window,location:{hostname:'192.0.2.1'}};
  for(const [key,value] of Object.entries(globals)){
    const original=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>original?Object.defineProperty(globalThis,key,original):delete globalThis[key]);
  }

  const row={id:'synthetic-nas',name:'Test NAS',ip:'192.0.2.10',type:'linux',
    revision:'a'.repeat(64),metadata_revision:1,expired_pool_cidr:'198.51.100.0/24'};
  const status={supported:true,busy:false,can_sync:true,pending:false,job:null,
    current_revision:row.revision,applied_revision:row.revision,last_applied_at:null};
  const view=createReferenceNases({actor:{role:'admin',id:'test-admin'},api:async (path,options)=>{
    if(path==='/reference/nases'&&!options?.method)return {items:[{...row}],summary:{nases:1}};
    if(path==='/nas/status')return status;
    if(path==='/reference/nases'&&options.method==='POST'){
      writes.push({expired_pool_cidr:options.body.expired_pool_cidr});return {sync_required:false};
    }
    assert.equal(path,'/reference/nases/synthetic-nas');
    assert.equal(options.method,'PATCH');
    const body={...options.body};
    writes.push(body);
    assert.equal(body.revision,row.revision);
    if(body.metadata_revision!==row.metadata_revision)throw Object.assign(Error('Stale NAS'),{status:409});
    if(Object.hasOwn(body,'expired_pool_cidr'))row.expired_pool_cidr=body.expired_pool_cidr;
    row.metadata_revision++;
    return {sync_required:false};
  }});
  t.after(()=>{body.querySelector('dialog')?.close();view.destroy();});
  const render=()=>view.render(main);
  const edit=()=>{
    main.querySelectorAll('button').find(b=>b.textContent==='Connection settings').dispatchEvent(new Event('click'));
    return body.querySelector('input[name="expired_pool_cidr"]');
  };
  const setSubnet=async (field,value)=>{
    field.value=value;
    body.querySelector('form').dispatchEvent(new Event('submit',{cancelable:true}));
    await setImmediate();
  };
  return {render,main,body,row,writes,edit,setSubnet};
}

test('the NAS editor loads, updates, preserves and explicitly clears the expired pool subnet',async t=>{
  const {render,body,row,writes,edit,setSubnet}=nasUI(t);
  await render();
  const saved=edit();
  assert.equal(saved.value,'198.51.100.0/24');
  assert.match(body.textContent,/Framed-Pool = expired/);
  assert.match(body.textContent,/NAS must already have a pool named expired and routing rules/);
  await setSubnet(saved,' 203.0.113.0/24 ');
  const updated=edit();
  assert.equal(updated.value,'203.0.113.0/24');
  await setSubnet(updated,updated.value);
  assert.ok(!Object.hasOwn(writes[1],'expired_pool_cidr'));
  assert.equal(row.expired_pool_cidr,'203.0.113.0/24');
  await setSubnet(edit(),'');
  assert.deepEqual(writes.map(({expired_pool_cidr})=>expired_pool_cidr),['203.0.113.0/24',undefined,'']);
  assert.equal(edit().value,'');
});

test('the Add NAS dialog starts disabled and submits a dedicated IPv4 subnet',async t=>{
  const {render,main,body,writes,setSubnet}=nasUI(t);
  await render();
  main.querySelectorAll('button').find(b=>b.textContent==='Add NAS').dispatchEvent(new Event('click'));
  body.querySelectorAll('button').find(b=>b.textContent==='Linux').dispatchEvent(new Event('click'));
  const field=body.querySelector('input[name="expired_pool_cidr"]');
  assert.equal(field.value,'');
  await setSubnet(field,'192.0.2.0/24');
  assert.deepEqual(writes,[{expired_pool_cidr:'192.0.2.0/24'}]);
});

test('invalid input stays local and a stale NAS revision keeps the subnet draft for review',async t=>{
  const {render,body,row,writes,edit,setSubnet}=nasUI(t);
  await render();
  const field=edit();
  for(const value of ['192.0.2.1','192.0.2.0/0','192.0.2.0/33','256.0.0.0/24','2001:db8::/48']){
    await setSubnet(field,value);
    assert.equal(writes.length,0);
    assert.match(body.textContent,/Enter an IPv4 subnet/);
  }
  row.metadata_revision++;
  await setSubnet(field,'203.0.113.0/24');
  assert.equal(writes.length,1);
  assert.equal(writes[0].metadata_revision,1);
  assert.equal(row.expired_pool_cidr,'198.51.100.0/24');
  assert.equal(field.value,'203.0.113.0/24');
  assert.match(body.textContent,/NAS changed/);
});
