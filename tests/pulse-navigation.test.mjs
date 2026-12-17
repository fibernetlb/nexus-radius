import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createReferenceShell, REFERENCE_NAVIGATION} from '../public/reference-layout.js';

// Exercise both shells with the same small DOM, including focus and bubbling.
class Element {
  constructor(tag) {
    this.tag=tag;this.children=[];this.events={};this.style={};this.dataset={};this.className='';
    this.classList={
      contains:name=>this.className.split(/\s+/).includes(name),
      toggle:(name,force=!this.classList.contains(name))=>{
        const classes=new Set(this.className.split(/\s+/).filter(Boolean));
        if(force)classes.add(name);else classes.delete(name);
        this.className=[...classes].join(' ');return force;
      },
      add:name=>this.classList.toggle(name,true),remove:name=>this.classList.toggle(name,false)
    };
  }
  insertBefore(node,before) {
    if(node instanceof Element){node.remove();node.parentElement=this;}
    this.children.splice(before?this.children.indexOf(before):this.children.length,0,node);
  }
  append(...nodes){for(const node of nodes)this.insertBefore(node,null);}
  prepend(node){this.insertBefore(node,this.children[0]);}
  remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(n=>n!==this);this.parentElement=null;}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  get lastElementChild(){return this.children.findLast(n=>n instanceof Element);}
  get textContent(){return this.children.map(n=>n.textContent??n).join('');}
  set textContent(value){this.replaceChildren(value);}
  setAttribute(k,v){this[k]=k==='hidden'||String(v);}
  getAttribute(k){return this[k]??null;}
  removeAttribute(k){delete this[k];}
  addEventListener(type,fn){(this.events[type]??=new Set()).add(fn);}
  removeEventListener(type,fn){this.events[type]?.delete(fn);}
  emit(type,props={}){
    const event={target:this,preventDefault(){this.defaultPrevented=true;},...props};
    for(let node=this;node;node=node.parentElement){
      event.currentTarget=node;
      for(const fn of node.events[type]??[])fn(event);
    }
    return event;
  }
  focus(){document.activeElement=this;this.emit('focusin');}
  *tree(){yield this;for(const child of this.children)if(child instanceof Element)yield* child.tree();}
  contains(node){return [...this.tree()].includes(node);}
  querySelectorAll(s){return [...this.tree()].filter(n=>s.startsWith('.')?n.classList.contains(s.slice(1)):n.tag===s);}
  querySelector(s){return this.querySelectorAll(s)[0];}
}

function shell(t,options={}) {
  const doc=Object.assign(new Element('document'),{
    documentElement:new Element('html'),createElement:tag=>new Element(tag),
    createElementNS:(_,tag)=>new Element(tag),createTextNode:String
  });
  const win=Object.assign(new Element('window'),{matchMedia:()=>Object.assign(new Element('media'),{matches:false})});
  const previous=new Map();
  const visited=[];
  let view;
  t.after(()=>{
    view?.destroy();
    for(const [name,descriptor] of previous)if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];
  });
  for(const [name,value] of Object.entries({document:doc,window:win,Node:Element})){
    previous.set(name,Object.getOwnPropertyDescriptor(globalThis,name));
    Object.defineProperty(globalThis,name,{value,configurable:true});
  }
  view=createReferenceShell({pulse:true,actor:{role:'admin'},route:'#ref/users',onNavigate:path=>visited.push(path),...options});
  doc.append(view.element);
  const sidebar=view.element.querySelector('aside');
  const menus=view.element.querySelector('.rf-workspace').querySelector('.pl-menus');
  return {sidebar,menus,view,visited};
}
const panel=(root,button)=>[...root.tree()].find(n=>n.id&&n.id===button['aria-controls']);
const link=(root,path)=>root.querySelectorAll('a').find(a=>a.href==='#ref'+path);
const groups=REFERENCE_NAVIGATION.flatMap(s=>s.items.filter(item=>item.children));

test('Pulse brand controls, menu text and chart colors have contrast in both modes',()=>{
  const css=readFileSync(new URL('../public/pulse.css',import.meta.url),'utf8');
  const tokens=selector=>Object.fromEntries([...css.split(selector+'{')[1].split('}')[0].matchAll(/--([\w-]+):#([0-9a-f]{3,6})\b/gi)]
    .map(([,name,hex])=>[name,hex.length===3?[...hex].map(c=>c+c).join(''):hex]));
  const light=tokens('html[data-dashboard-style="reference"][data-pulse]');
  const dark={...light,...tokens('html[data-dashboard-style="reference"][data-pulse][data-reference-theme="dark"]')};
  function luminance(hex){
    const [r,g,b]=hex.match(/../g).map(part=>parseInt(part,16)/255)
      .map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    return r*.2126+g*.7152+b*.0722;
  }
  for(const palette of [light,dark]){
    for(const [fg,bg,minimum=4.5] of [['pl-on-brand','pl-brand'],['pl-on-brand','pl-brand-hover'],
      ['pl-link','pl-nav'],['pl-dim','pl-nav'],['rf-purple-ink','rf-purple-soft'],
      ['rf-muted','rf-surface'],['pl-chart-primary','rf-surface',3],['pl-chart-secondary','rf-surface',3]]){
      const a=luminance(palette[fg]),b=luminance(palette[bg]);
      assert.ok((Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=minimum,fg+' against '+bg);
    }
  }
});

test('Pulse keeps direct sidebar links and moves every group into dashboard navigation',t=>{
  const {sidebar,menus,view}=shell(t);
  assert.equal(sidebar.querySelector('.rf-navigation').querySelectorAll('button').length,0);
  assert.equal(sidebar.querySelectorAll('.rf-nav-children').length,0);
  for(const path of ['/users','/services','/resellers/list','/users?status=online'])assert.ok(link(sidebar,path),path);
  assert.equal(menus.tag,'nav');
  const buttons=menus.querySelectorAll('.pl-menu-toggle');
  assert.equal(buttons.length,groups.length);
  const expected=groups.map(g=>g.children.map(c=>'#ref'+c.path).sort().join('|')).sort();
  const actual=buttons.map(button=>{
    assert.equal(button.tag,'button');
    assert.equal(button['aria-expanded'],'false');
    const list=panel(menus,button);
    assert.ok(list.hidden);
    return list.querySelectorAll('a').map(a=>a.href).sort().join('|');
  }).sort();
  assert.deepEqual(actual,expected);
  assert.equal(link(menus,'/users')['aria-current'],'page');
  view.setRoute('/services/add');
  assert.equal(link(menus,'/users')['aria-current'],undefined);
  assert.equal(link(menus,'/services/add')['aria-current'],'page');
});

test('Pulse opens one group at a time, handles Escape and follows ordinary links',t=>{
  const {menus,sidebar,visited}=shell(t);
  const toggleFor=path=>menus.querySelectorAll('.pl-menu-toggle').find(b=>link(panel(menus,b),path));
  const users=toggleFor('/users'),services=toggleFor('/services');
  users.emit('click');
  assert.equal(users['aria-expanded'],'true');
  assert.equal(panel(menus,users).hidden,false);
  services.emit('click');
  assert.equal(users['aria-expanded'],'false');
  assert.equal(services['aria-expanded'],'true');
  const add=link(menus,'/services/add');
  add.focus();add.emit('keydown',{key:'Escape'});
  assert.equal(services['aria-expanded'],'false');
  assert.ok(document.activeElement===services);
  services.emit('click');
  sidebar.emit('pointerdown');
  assert.equal(services['aria-expanded'],'false');
  services.emit('click');
  assert.equal(add.emit('click',{ctrlKey:true}).defaultPrevented,undefined);
  assert.deepEqual(visited,[]);
  services.emit('click');
  add.emit('click');
  assert.deepEqual(visited,['/services/add']);
  assert.equal(services['aria-expanded'],'false');
});

test('Pulse compact controls support keyboard navigation, dismissal and route changes',t=>{
  const {menus,view}=shell(t);
  const compact=menus.querySelector('.pl-menu-compact');
  const users=menus.querySelectorAll('.pl-menu-toggle').find(b=>link(panel(menus,b),'/users'));
  const links=panel(menus,users).querySelectorAll('a');
  const key=key=>document.activeElement.emit('keydown',{key});
  compact.emit('click');
  assert.equal(compact['aria-expanded'],'true');
  users.focus();key('ArrowDown');
  assert.ok(document.activeElement===links[0]);
  key('ArrowUp');
  assert.ok(document.activeElement===links.at(-1));
  key('Home');
  assert.ok(document.activeElement===links[0]);
  key('End');
  assert.ok(document.activeElement===links.at(-1));
  key('Escape');
  assert.ok(document.activeElement===users);
  key('Escape');
  assert.ok(document.activeElement===compact);
  assert.equal(compact['aria-expanded'],'false');
  compact.emit('click');users.emit('click');
  view.setRoute('/users?status=online');
  assert.equal(compact['aria-expanded'],'false');
  assert.equal(users['aria-expanded'],'false');
  assert.equal(link(view.element,'/users?status=online')['aria-current'],'page');
});

test('Pulse hides restricted destinations for read-only operators',t=>{
  const {view}=shell(t,{actor:{role:'admin',read_only:true}});
  for(const path of ['/pppoe-clients','/radius-logs','/updates'])assert.equal(link(view.element,path),undefined);
});

test('Reference keeps its original sidebar groups and active submenu',t=>{
  const {sidebar,menus}=shell(t,{pulse:false});
  assert.equal(menus,undefined);
  const buttons=sidebar.querySelectorAll('.rf-nav-group');
  assert.equal(buttons.length,groups.length);
  const users=buttons.find(b=>b.textContent==='Users');
  assert.equal(users['aria-expanded'],'true');
  assert.equal(link(panel(sidebar,users),'/users')['aria-current'],'page');
  const services=buttons.find(b=>b.textContent==='Services');
  services.emit('click');
  assert.equal(services['aria-expanded'],'true');
  assert.ok(link(panel(sidebar,services),'/services/add'));
});
