import test from 'node:test';
import assert from 'node:assert/strict';
import {createReferenceShell,REFERENCE_NAVIGATION,resellerViewBanner} from '../public/reference-layout.js';

class Element {
  constructor(tag){
    this.tag=tag;this.children=[];this.events=new Map();this.dataset={};this.style={};this.className='';this.value='';
    this.classList={
      contains:name=>this.className.split(/\s+/).includes(name),
      add:name=>{this.className+=' '+name;},
      toggle:(name,enable)=>{
        const words=new Set(this.className.split(/\s+/));
        if(enable)words.add(name);else words.delete(name);
        this.className=[...words].join(' ');
      }
    };
  }
  insertBefore(node,next){
    if(node instanceof Element){node.remove();node.parent=this;}
    this.children.splice(next?this.children.indexOf(next):this.children.length,0,node);
  }
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);this.parent=null;}
  append(...nodes){for(const n of nodes)this.insertBefore(n);}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  get lastElementChild(){return this.children.at(-1);}
  get textContent(){return this.children.map(child=>child.textContent??child).join('');}
  set textContent(text){this.replaceChildren(text);}
  setAttribute(name,value){this[name]=name==='hidden'||value;}
  removeAttribute(name){delete this[name];}
  addEventListener(type,callback){this.events.set(type,callback);}
  removeEventListener(type){this.events.delete(type);}
  click(){return this.events.get('click')?.({currentTarget:this,target:this});}
  focus(){}
  showModal(){this.open=true;}
  close(){this.open=false;}
  *tree(){yield this;for(const child of this.children)if(child instanceof Element)yield* child.tree();}
  querySelectorAll(selector){return [...this.tree()].filter(n=>selector.startsWith('.')?n.classList.contains(selector.slice(1)):n.tag===selector);}
  querySelector(selector){return this.querySelectorAll(selector)[0];}
}

function dom(t){
  const document=Object.assign(new Element('document'),{
    documentElement:new Element('html'),createElement:tag=>new Element(tag),
    createElementNS:(_,tag)=>new Element(tag),createTextNode:String
  });
  const window=Object.assign(new Element('window'),{matchMedia:()=>Object.assign(new Element('media'),{matches:false})});
  for(const [name,value] of Object.entries({document,window,Node:Element})){
    const saved=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>saved?Object.defineProperty(globalThis,name,saved):delete globalThis[name]);
  }
}

const view={id:'context-id',admin_login:'operator',login:'partner'};
const actor={role:'reseller',name:'Partner',navigation_permissions:['view_users','view_transactions'],admin_view:view};

test('the shared banner is scoped, uses text for identities and allows one return at a time',async t=>{
  dom(t);
  assert.equal(resellerViewBanner(null),null);
  assert.equal(resellerViewBanner({role:'admin'}),null);
  assert.equal(resellerViewBanner({role:'reseller'}),null);
  let release,calls=0;
  const login='<strong>example</strong>'+'x'.repeat(90);
  const banner=resellerViewBanner({...actor,admin_view:{...view,login}},()=>{
    calls++;return new Promise(resolve=>{release=resolve;});
  });
  assert.deepEqual(banner.querySelectorAll('bdi').map(n=>n.textContent),[view.admin_login,login]);
  assert.equal(banner.querySelector('strong'),undefined);
  assert.equal(banner.querySelectorAll('bdi')[1].title,login);
  assert.doesNotMatch(banner.textContent,/context-id/);
  const button=banner.querySelector('button');
  assert.equal(button.textContent,'Return to admin');
  const pending=button.click();
  assert.equal(button.disabled,true);
  await button.click();assert.equal(calls,1);
  release();await pending;assert.equal(button.disabled,false);
});

test('a failed return keeps the reseller view visible and offers a retry',async t=>{
  dom(t);
  const banner=resellerViewBanner(actor,async()=>{throw Error('untrusted error detail');});
  const button=banner.querySelector('button');
  await button.click();
  assert.equal(button.disabled,false);
  assert.equal(banner.querySelector('.rv-error').hidden,false);
  assert.doesNotMatch(banner.textContent,/untrusted error detail/);
  assert.equal(resellerViewBanner(actor).querySelector('button').disabled,true);
});

for(const pulse of [false,true])test('Pulse shows both identities and hides security and appearance controls in the reseller view (legacy flag '+pulse+')',async t=>{
  dom(t);
  const original=structuredClone(REFERENCE_NAVIGATION);
  let returns=0;
  const shell=createReferenceShell({actor,pulse,route:'/users',onReturnToAdmin:()=>{returns++;}});
  t.after(()=>shell.destroy());
  const root=shell.element,bar=root.querySelector('.rv-header'),banner=bar.querySelector('.rv-banner');
  assert.ok(bar.querySelector('.rf-header'));
  assert.match(banner.textContent,/Signed in as operator/);
  assert.match(banner.textContent,/Reseller partner/);
  await banner.querySelector('button').click();
  assert.equal(returns,1);
  assert.equal(root.querySelector('.rf-style-select'),undefined);
  assert.equal(root.querySelectorAll('button').some(b=>b['aria-label']==='Dark mode'),false);
  const menu=root.querySelector('.rf-account-menu');
  assert.doesNotMatch(menu.textContent,/Edit profile|Change password/);
  assert.match(menu.textContent,/Log out/);
  shell.setRoute('/settings/two-factor-auth');
  shell.setRoute('/money/pending');
  assert.equal(root.querySelector('.rv-banner'),banner);
  root.querySelector('.rf-jump').click();
  const links=root.querySelectorAll('a').map(a=>a.href);
  for(const path of ['/users','/money/pending','/retail-invoices'])assert.ok(links.includes('#ref'+path));
  assert.ok(!links.some(href=>/^#ref\/(settings|permissions|readonly-users|nases|account|updates)\b/.test(href)));
  assert.deepEqual(REFERENCE_NAVIGATION,original);
  const ordinary=createReferenceShell({pulse,actor:{role:'reseller'}});
  t.after(()=>ordinary.destroy());
  assert.equal(ordinary.element.querySelector('.rv-banner'),undefined);
  assert.equal(ordinary.element.querySelector('.rf-style-select'),undefined);
  assert.ok(ordinary.element.classList.contains('pl-shell'));
  assert.match(ordinary.element.querySelector('.rf-account-menu').textContent,/Change password/);
  ordinary.element.querySelector('.rf-jump').click();
  assert.ok(ordinary.element.querySelectorAll('a').some(a=>a.href==='#ref/settings/two-factor-auth'));
});

for(const allowed of [true,false])test('Login as respects Subreseller Services permission '+allowed,t=>{
  dom(t);
  const permissions=['view_resellers',...(allowed?['manage_subreseller_services']:[])];
  const shell=createReferenceShell({actor:{...actor,navigation_permissions:permissions},route:'/resellers/list'});
  t.after(()=>shell.destroy());
  const tabs=shell.element.querySelector('.pl-section-tabs');
  assert.equal(tabs.textContent.includes('Subreseller Services'),allowed);
  shell.element.querySelector('.rf-jump').click();
  assert.equal(shell.element.querySelectorAll('a').some(a=>a.href==='#ref/resellers/subservices'),allowed);
});

test('one bulk tab keeps old editor links active and honours independent grants',async t=>{
  dom(t);
  const {groupAllows,groupNavigation}=await import('../public/reference-layout.js');
  for(const permissions of [[],['admin_add_bulk'],['change_bulk_users'],['admin_add_bulk','change_bulk_users']]){
    const reseller={role:'reseller',navigation_permissions:['view_users',...permissions]};
    const links=groupNavigation(reseller).flatMap(s=>s.items).find(i=>i.label==='Users').children;
    assert.equal(links.filter(i=>i.label==='Add and edit bulk users').length,Number(permissions.length>0));
    assert.equal(groupAllows(reseller,'/users/add-bulk'),permissions.includes('admin_add_bulk'));
    assert.equal(groupAllows(reseller,'/users/update-bulk'),permissions.includes('change_bulk_users'));
    assert.equal(groupAllows({...reseller,read_only:true,permissions},'/users/bulk'),false);
  }
  const shell=createReferenceShell({actor:{role:'admin'},route:'/users/bulk'});
  t.after(()=>shell.destroy());
  for(const path of ['/users/bulk','/users/add-bulk','/users/update-bulk?format=listusers']){
    shell.setRoute(path);
    const links=shell.element.querySelector('.pl-section-tabs').querySelectorAll('a');
    assert.deepEqual(links.filter(a=>a['aria-current']==='page').map(a=>a.href),['#ref/users/bulk']);
    assert.ok(!links.some(a=>['Add Bulk','Update Bulk'].includes(a.textContent)));
  }
});
