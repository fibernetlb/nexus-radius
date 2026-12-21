import test from 'node:test';
import assert from 'node:assert/strict';
import {referenceForm} from '../public/reference-layout.js';
test('permission checkboxes retain saved values and submit only checked keys',t=>{
 class Element{
  children=[];events={};
  replaceChildren(...items){this.children=items;}
  focus(){}
  dispatchEvent(e){this.events[e.type](e);}
  append(...items){this.children.push(...items);}
  setAttribute(k,v){this[k]=v;}
  addEventListener(k,v){this.events[k]=v;}
  reportValidity(){return true;}
 }
 for(const [key,value] of Object.entries({Node:Element,document:{createElement:()=>new Element(),createTextNode:String}})){
   const old=globalThis[key];t.after(()=>{globalThis[key]=old;});globalThis[key]=value;
 }
 let result;
 const form=referenceForm([{type:'checklist',label:'Permissions',name:'permissions',value:['view_users'],
   options:[{value:'view_users',label:'Users'},{value:'view_graph',label:'Graph'}]}],{onSubmit:v=>result=v});
 const list=form.controls.get('permissions');
 assert.deepEqual(list.value,['view_users']);
 const panes=list.children[1].children;
 const tables=panes.map(pane=>pane.children[1].children[0]);
 const [[left,add],[right,remove]]=panes.map(pane=>pane.children[0].children);
 const first=i=>tables[i].children[1].children[0].children[0].children[0];
 const graph=first(0).children[0],users=first(1).children[0];
 assert.equal(graph.value,'view_graph');
 assert.equal(users.value,'view_users');
 users.checked=false;
 list.events.change({target:users});
 assert.equal(first(1),'None');
 assert.equal(first(0).children[0],users);
 users.checked=true;
 list.events.change({target:users});
 graph.checked=true;
 list.events.change({target:graph});
 assert.equal(first(0),'None');
 assert.equal(tables[1].children[1].children.length,2);
 form.events.submit({preventDefault(){}});
 assert.deepEqual(result.permissions,['view_users','view_graph']);
 form.setValues({permissions:[]});
 form.events.submit({preventDefault(){}});
 assert.deepEqual(result.permissions,[]);
 const filter=(search,value)=>{search.value=value;search.events.input();};
 filter(left,'USERS');
 add.events.click();
 assert.deepEqual(list.value,['view_users']);
 assert.equal(add.disabled,true);
 filter(left,'');
 add.events.click();
 filter(right,'graph');
 remove.events.click();
 assert.deepEqual(list.value,['view_users']);
 assert.equal(first(1),'No matches');
 filter(right,'');
 remove.events.click();
 assert.deepEqual(list.value,[]);
});
