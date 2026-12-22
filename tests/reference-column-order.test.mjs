import test from 'node:test';
import assert from 'node:assert/strict';
import {referenceTable,referenceElement as el} from '../public/reference-layout.js';

// Minimal DOM with bubbling, insertion of existing nodes, and focus loss when detached.
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.events={};this.className='';this.style={};}
  classList={
    contains:key=>this.className.split(' ').includes(key),
    toggle:(key,on)=>{
      const list=new Set(this.className.split(' ').filter(Boolean));
      if(on)list.add(key);else list.delete(key);
      this.className=[...list].join(' ');
    }
  };
  setAttribute(key,value){this[key]=value;}
  addEventListener(type,fn){this.events[type]=fn;}
  insertBefore(node,before){
    if(node instanceof Element){node.remove();node.parentNode=this;}
    this.children.splice(before?this.children.indexOf(before):this.children.length,0,node);
  }
  append(...nodes){for(const node of nodes)this.insertBefore(node,null);}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  remove(){
    if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(c=>c!==this);
    if(this.contains(document.activeElement))document.activeElement=null;
    this.parentNode=null;
  }
  get firstElementChild(){return this.children[0];}
  get nextElementSibling(){const items=this.parentNode.children;return items[items.indexOf(this)+1];}
  get textContent(){return this.children.map(c=>c.textContent??c).join('');}
  set textContent(value){this.replaceChildren(value);}
  *tree(){yield this;for(const child of this.children)if(child instanceof Element)yield* child.tree();}
  contains(node){return [...this.tree()].includes(node);}
  find(tag,label){return [...this.tree()].find(n=>n.tag===tag&&(!label||n.textContent===label));}
  focus(){document.activeElement=this;}
  emit(type,props={}){
    const e={target:this,preventDefault(){this.defaultPrevented=true;},...props};
    for(let n=this;n;n=n.parentNode)n.events[type]?.(e);
    return e;
  }
}
const rows=['bob','aba','bex','cliff'].map((username,id)=>({id,username,group:id===2?'west':'east'}));
function fixture(t,options={}){
  const document={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:String};
  for(const [key,value] of Object.entries({Node:Element,document})){
    const prev=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>prev?Object.defineProperty(globalThis,key,prev):delete globalThis[key]);
  }
  const columns=[
    {key:'username',label:'User',movable:true,filter:true},
    {key:'live',label:'Live',movable:true,liveRate:true,sortable:false,filter:false,render:()=>el('input',{type:'checkbox'})},
    {key:'group',label:'Group',movable:true,filter:true},
    {key:'actions',label:'Actions',movable:true,sortable:false,filter:false,liveKey:r=>r.id,render:()=>el('button',{},'Open')}
  ];
  const moves=[],keys=columns.map(c=>c.key);
  const table=referenceTable({rows,columns,pageSize:1,search:true,selectable:true,selectOnRowClick:true,selectMatching:true,liveRows:true,
    onColumnMove(from,to){
      moves.push([from,to]);
      const index=keys.indexOf(to);
      keys.splice(index,0,...keys.splice(keys.indexOf(from),1));
      assert.ok(table.reorderColumns(keys));
    },...options});
  const [header,filters]=table.find('thead').children;
  return {table,header,filters,body:table.find('tbody'),moves};
}
const labels=row=>row.children.map(c=>c.textContent);

test('dragging moves to the target index and Alt+Arrow skips the fixed live column while preserving sort clicks',t=>{
  const {header,body,moves}=fixture(t);
  const [check,user,live,group,actions]=header.children;
  assert.equal(check.draggable,undefined);
  assert.equal(live.draggable,undefined);
  assert.equal(actions.draggable,'true');
  assert.equal(actions.tabIndex,0);
  assert.ok(user.classList.contains('rf-movable-column'));
  assert.match(user.title,/Alt/);
  const button=user.find('button');
  assert.equal(button.emit('keydown',{key:'ArrowRight'}).defaultPrevented,undefined);
  button.focus();
  assert.ok(button.emit('keydown',{altKey:true,key:'ArrowRight'}).defaultPrevented);
  assert.deepEqual(moves,[['username','group']]);
  assert.equal(document.activeElement,button);
  actions.emit('keydown',{altKey:true,key:'ArrowLeft'});
  assert.deepEqual(labels(header),['','Live','Group','Actions','User']);
  user.emit('dragstart',{dataTransfer:{}});
  assert.ok(user.classList.contains('is-column-dragging'));
  assert.ok(group.emit('dragover').defaultPrevented);
  assert.ok(group.classList.contains('is-column-before'));
  group.emit('drop');
  assert.deepEqual(labels(header),['','Live','User','Group','Actions']);
  assert.ok(!user.classList.contains('is-column-dragging'));
  assert.ok(!group.classList.contains('is-column-before'));
  user.emit('dragstart');actions.emit('dragover');
  assert.ok(actions.classList.contains('is-column-after'));
  actions.emit('drop');
  assert.deepEqual(labels(header),['','Live','Group','Actions','User']);
  assert.equal(body.textContent,'eastOpenbob');
  button.emit('click');
  assert.equal(body.textContent,'eastOpenaba');
  assert.equal(user['aria-sort'],'ascending');
  group.emit('dragstart');actions.emit('dragover');group.emit('dragend');
  actions.emit('drop');
  assert.ok(!actions.classList.contains('is-column-after'));
  assert.equal(moves.length,4);
});

test('a permutation keeps current results, selection, inputs, controls and live cache matched to their columns',t=>{
  const {table,header,filters,body}=fixture(t);
  const search=table.find('input'),filter=filters.children[3].find('input');
  search.value='b';search.emit('input');
  filter.value='east';filter.emit('input');
  header.children[1].find('button').emit('click');
  table.find('button','Next').emit('click');
  table.find('button','Select all matching (2)').emit('click');
  const tr=body.firstElementChild,[check,user,live,group,actions]=tr.children;
  const watch=live.find('input'),open=actions.find('button');
  watch.checked=true;filter.focus();
  assert.ok(table.reorderColumns(['actions','group','username','live']));
  assert.equal(document.activeElement,filter);
  assert.equal(filters.children[2].find('input'),filter);
  assert.equal(filter.value,'east');assert.equal(search.value,'b');
  assert.equal(header.children[3]['aria-sort'],'ascending');
  assert.ok([check,actions,group,user,live].every((td,i)=>tr.children[i]===td));
  table.setRows(rows.map(r=>r.username==='bob'?{...r,username:'bobby'}:r));
  assert.equal(body.firstElementChild,tr);
  assert.deepEqual(labels(tr),['','Open','east','bobby','']);
  assert.equal(actions.find('button'),open);
  assert.equal(live.find('input'),watch);assert.ok(watch.checked);
  assert.deepEqual(table.getSelected(),[1,0]);
  assert.ok(check.find('input').checked);
  assert.ok(table.find('span','2 / 2'));
});

test('opt-out, invalid permutations, and empty results keep fixed or spanning cells intact',t=>{
  const {table,header,body}=fixture(t,{onColumnMove:undefined,rows:[],selectable:false,liveRows:false});
  const original=labels(header),empty=body.firstElementChild;
  assert.equal(header.firstElementChild.draggable,undefined);
  for(const order of [null,['username'],['username','username','live','actions'],['username','bad','live','actions']]){
    assert.equal(table.reorderColumns(order),false);
    assert.deepEqual(labels(header),original);
  }
  assert.ok(table.reorderColumns(['actions','group','live','username']));
  assert.equal(body.firstElementChild,empty);
  assert.equal(empty.children.length,1);
  table.setRows(rows);
  assert.deepEqual(labels(body.firstElementChild),['Open','east','','bob']);
  assert.ok(table.reorderColumns(['username','group','actions','live']));
  assert.deepEqual(labels(body.firstElementChild),['bob','east','Open','']);
});

test('username defaults to ascending before pagination and manual reversal survives refresh',t=>{
  const {table,header,body}=fixture(t,{initialSort:'username'});
  const user=header.children[1];
  assert.equal(user['aria-sort'],'ascending');
  assert.match(body.textContent,/aba/);
  user.find('button').emit('click');
  assert.equal(user['aria-sort'],'descending');
  table.setRows([...rows].reverse());
  assert.match(body.textContent,/cliff/);
});
