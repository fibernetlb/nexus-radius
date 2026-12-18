import test from 'node:test';
import assert from 'node:assert/strict';
import {referenceElement as el,referenceTable} from '../public/reference-layout.js';

// Exercise the real table handlers with bubbling events and a focused live control.
class Element {
  constructor(tag){
    this.tag=tag;this.children=[];this.events={};this.className='';this.style={};
    this.classList={
      contains:name=>this.className.split(' ').includes(name),
      add:name=>this.classList.toggle(name,true),
      toggle:(name,value)=>{
        const names=new Set(this.className.split(' ').filter(Boolean));
        if(value)names.add(name);else names.delete(name);
        this.className=[...names].join(' ');
      }
    };
  }
  setAttribute(name,value){this[name]=value;}
  addEventListener(type,fn){this.events[type]=fn;}
  insertBefore(node,before){
    if(node instanceof Element){node.remove();node.parentNode=this;}
    this.children.splice(before?this.children.indexOf(before):this.children.length,0,node);
  }
  append(...nodes){for(const node of nodes)this.insertBefore(node,null);}
  remove(){
    if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(c=>c!==this);
    this.parentNode=null;
  }
  replaceChildren(...nodes){for(const child of this.children)if(child instanceof Element)child.parentNode=null;this.children=[];this.append(...nodes);}
  get firstElementChild(){return this.children[0];}
  get nextElementSibling(){const siblings=this.parentNode.children;return siblings[siblings.indexOf(this)+1];}
  get isConnected(){return !!this.parentNode;}
  get textContent(){return this.children.map(c=>c.textContent??c).join('');}
  set textContent(value){this.replaceChildren(value);}
  *tree(){yield this;for(const child of this.children)if(child instanceof Element)yield* child.tree();}
  contains(child){return [...this.tree()].includes(child);}
  find(tag,label){return [...this.tree()].find(n=>n.tag===tag&&(!label||n.textContent===label));}
  closest(selector){
    for(const target of selector.split(',')){
      if(target===this.tag||target.startsWith('.')&&this.classList.contains(target.slice(1)))return this;
      const attr=target.match(/^\[([-\w]+)(?:="([^"]+)")?\]$/);
      if(attr&&this[attr[1]]!=null&&(!attr[2]||this[attr[1]]===attr[2]))return this;
    }
    return this.parentNode?.closest(selector);
  }
  focus(){document.activeElement=this;}
  emit(type,extra={}){
    const event={target:this,defaultPrevented:false,preventDefault(){this.defaultPrevented=true;},...extra};
    for(let n=this;n;n=n.parentNode){event.currentTarget=n;n.events[type]?.(event);}
    return event;
  }
}

const rows=[{id:1,username:'alpha'},{id:2,username:'beta'},{id:3,username:'gamma'}];
function fixture(t,options={}){
  const document={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:String};
  for(const [name,value] of Object.entries({Node:Element,document})){
    const old=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name]);
  }
  const changes=[],opened=[];
  const table=referenceTable({rows,selectable:true,selectOnRowClick:true,pageSize:2,search:true,
    onSelectionChange:ids=>changes.push(ids),
    columns:[
      {key:'id',label:'ID'},
      {key:'username',label:'User',render:r=>el('a',{onclick:()=>opened.push(r.id)},el('span',{},r.username))},
      {key:'live',label:'Live',liveRate:true,render:()=>el('label',{},el('span',{},'Watch'),el('input',{type:'checkbox'}))},
      {key:'tools',label:'Tools',render:()=>el('div',{},el('button',{},el('span',{},'Actions')),el('span',{role:'button'},'Inline'))}
    ],...options
  });
  return {table,changes,opened,body:table.find('tbody'),all:table.find('thead').find('input')};
}

test('live data keeps the list position while paging, sorting and searching return to the first row',t=>{
  const {table}=fixture(t,{liveRows:true});
  const viewport=table.find('table').parentNode;
  viewport.scrollLeft=45;viewport.scrollTop=270;
  table.setRows(rows.map(row=>({...row})));
  assert.equal(viewport.scrollTop,270);
  table.find('button','Next').emit('click');
  assert.equal(viewport.scrollTop,0);
  viewport.scrollTop=150;
  table.find('thead').find('button').emit('click');
  assert.equal(viewport.scrollTop,0);
  viewport.scrollTop=150;
  const search=[...table.tree()].find(node=>node.type==='search');
  search.value='beta';search.emit('input');
  assert.equal(viewport.scrollTop,0);
  assert.equal(viewport.scrollLeft,45);
});

test('mouse and keyboard toggle independent selections in place and keep the page checkbox in sync',t=>{
  const {table,body,changes,all}=fixture(t);
  const [first,second]=body.children,live=first.find('label').find('input');
  assert.equal(first.tabIndex,0);
  assert.equal(first['aria-selected'],'false');
  first.children[1].emit('click');
  assert.equal(document.activeElement,first);
  assert.equal(first['aria-selected'],'true');
  assert.ok(first.classList.contains('is-selected'));
  assert.equal(first.find('input').checked,true);
  assert.equal(all.indeterminate,true);
  second.focus();
  assert.equal(second.emit('keydown',{key:' '}).defaultPrevented,true);
  second.emit('keydown',{key:' ',repeat:true});
  assert.equal(all.checked,true);assert.equal(all.indeterminate,false);
  assert.equal(document.activeElement,second);
  assert.equal(first.emit('keydown',{key:'Enter'}).defaultPrevented,true);
  assert.equal(all.indeterminate,true);
  assert.deepEqual(changes,[[1],[1,2],[2]]);
  const box=second.find('input');
  box.checked=false;box.emit('click');box.emit('change');
  assert.deepEqual(table.getSelected(),[]);
  assert.equal(changes.length,4);
  all.checked=true;all.emit('change');
  assert.deepEqual(table.getSelected(),[1,2]);
  table.clearSelection();
  assert.equal(all.checked,false);assert.equal(all.indeterminate,false);
  assert.equal(first.find('label').find('input'),live);
  assert.equal(body.children[0],first);
  assert.equal(body.children[1],second);
});

test('username links, action buttons, Live checkboxes, labels and inline controls never select the row',t=>{
  const {body,changes,opened}=fixture(t);
  const first=body.children[0];
  for(const target of [first.find('span','alpha'),first.find('span','Watch'),first.find('label').find('input'),first.find('span','Actions'),first.find('span','Inline')]){
    target.emit('click');
    assert.equal(target.emit('keydown',{key:' '}).defaultPrevented,false);
  }
  assert.deepEqual(opened,[1]);
  assert.deepEqual(changes,[]);
});

test('selection follows visible page controls, survives filtering and restores only available IDs after a column redraw',t=>{
  const {table,body,all}=fixture(t);
  body.children[0].emit('click');
  table.find('button','Next').emit('click');
  assert.equal(all.checked,false);assert.equal(all.indeterminate,false);
  all.checked=true;all.emit('change');
  assert.deepEqual(table.getSelected(),[1,3]);
  const search=[...table.tree()].find(n=>n['aria-label']==='Search records');
  search.value='beta';search.emit('input');
  all.checked=true;all.emit('change');
  assert.deepEqual(table.getSelected(),[1,3,2]);
  all.checked=false;all.emit('change');
  assert.deepEqual(table.getSelected(),[1,3]);
  search.value='none';search.emit('input');
  assert.equal(all.disabled,true);
  const next=fixture(t,{columns:[{key:'username',label:'Login'}]});
  next.table.setSelected([...table.getSelected(),3,999]);
  assert.deepEqual(next.changes,[[1,3]]);
  assert.equal(next.all.indeterminate,true);
  assert.equal(next.body.children[0]['aria-selected'],'true');
});

test('live refresh retains selected rows, rate controls and focus and removes departed IDs',t=>{
  const {table,body,all,changes}=fixture(t,{liveRows:true});
  const first=body.children[0],live=first.find('label').find('input');
  live.checked=true;live.focus();
  table.setSelected([1,2]);
  table.setRows([{...rows[0],username:'renamed'},rows[2]]);
  assert.equal(body.children[0],first);
  assert.equal(first.find('input')['aria-label'],'Select renamed');
  assert.equal(first.find('label').find('input'),live);
  assert.equal(document.activeElement,live);assert.equal(live.checked,true);
  assert.deepEqual(changes,[[1,2],[1]]);
  assert.equal(all.indeterminate,true);
  all.checked=false;all.emit('change');
  assert.equal(first['aria-selected'],'false');
  assert.equal(live.checked,true);
});

test('select all matching replaces hidden IDs with every search and column match across pages',t=>{
  const users=Array.from({length:3000},(_,i)=>({id:i+1,username:(i%2?'north-':'south-')+i,plan:i%3?'basic':'pro'}));
  const {table,body,all,changes}=fixture(t,{rows:users,selectMatching:true,pageSize:15,
    columns:[{key:'username',label:'Login',filter:true},{key:'plan',label:'Service',filter:true}]});
  const button=table.find('button','Select all matching ('+(3000).toLocaleString()+')');
  button.emit('click');
  assert.equal(changes.length,1);
  assert.equal(changes[0].length,3000);
  assert.equal(body.children.length,15);
  assert.equal(all.checked,true);
  all.checked=false;all.emit('change');
  assert.equal(table.getSelected().length,2985);
  assert.equal(table.getSelected()[0],16);

  table.setSelected([1]);
  const search=[...table.tree()].find(n=>n['aria-label']==='Search records');
  const plan=[...table.tree()].find(n=>n['aria-label']==='Filter Service');
  search.value='north-';search.emit('input');
  plan.value='pro';plan.emit('input');
  assert.equal(button.textContent,'Select all matching (500)');
  assert.deepEqual(table.getSelected(),[1]);
  table.find('button','Next').emit('click');
  button.emit('click');
  assert.equal(all.checked,true);
  assert.deepEqual(table.getSelected(),users.filter(u=>u.username.startsWith('north-')&&u.plan==='pro').map(u=>u.id));
  search.value='no-match';search.emit('input');
  assert.equal(button.disabled,true);
  button.emit('click');
  assert.equal(table.getSelected().length,500);
});

test('select all matching keeps a snapshot and uses the latest live rows even when the count stays the same',t=>{
  const {table,body,changes}=fixture(t,{liveRows:true,selectMatching:true});
  const button=table.find('button','Select all matching (3)');
  const live=body.children[0].find('label').find('input');
  live.checked=true;live.focus();
  button.emit('click');
  table.setRows([rows[0],rows[2],{id:4,username:'delta'}]);
  assert.deepEqual(changes,[[1,2,3],[1,3]]);
  button.emit('click');
  assert.deepEqual(table.getSelected(),[1,3,4]);
  table.setRows([...rows,{id:4,username:'delta'}]);
  assert.equal(button.textContent,'Select all matching (4)');
  assert.deepEqual(table.getSelected(),[1,3,4]);
  assert.equal(document.activeElement,live);
  assert.equal(live.checked,true);
});

test('select all matching explains the limit and allows exactly 10,000 after filtering',t=>{
  const users=Array.from({length:10001},(_,i)=>({id:i+1,username:(i<10000?'inside':'outside')+i}));
  const {table,all}=fixture(t,{rows:users,selectMatching:true});
  const button=table.find('button','Select all matching ('+(10001).toLocaleString()+')');
  const note=table.find('span','Narrow the filters to '+(10000).toLocaleString()+' users or fewer.');
  assert.equal(note.hidden,false);
  assert.equal(button.disabled,true);
  all.checked=true;all.emit('change');
  button.emit('click');
  assert.deepEqual(table.getSelected(),[1,2]);
  const search=[...table.tree()].find(n=>n['aria-label']==='Search records');
  search.value='inside';search.emit('input');
  assert.equal(button.disabled,false);
  assert.equal(note.hidden,true);
  button.emit('click');
  assert.equal(table.getSelected().length,10000);
  assert.equal(table.getSelected().includes(10001),false);
});

test('row selection requires both opt-ins and does not replace navigation on other tables',t=>{
  const opened=[];
  const label='Select all matching (3)';
  assert.equal(fixture(t).table.find('button',label),undefined);
  const link=fixture(t,{selectOnRowClick:false,selectMatching:true,onRowClick:r=>opened.push(r.id)});
  assert.equal(link.table.find('button',label),undefined);
  link.body.children[0].emit('click');
  assert.deepEqual(opened,[1]);assert.deepEqual(link.changes,[]);
  const restricted=fixture(t,{selectable:false,selectMatching:true});
  assert.equal(restricted.table.find('button',label),undefined);
  restricted.body.children[0].emit('click');
  restricted.table.setSelected([1,2]);
  assert.deepEqual(restricted.table.getSelected(),[]);
  assert.equal(restricted.body.children[0].tabIndex,undefined);
});
