import test from 'node:test';
import assert from 'node:assert/strict';
import {referenceForm} from '../public/reference-layout.js';
test('permission checkboxes retain saved values and submit only checked keys',t=>{
 class Element{
  children=[];events={};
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
 list.children[2].children[0].checked=true;
 form.events.submit({preventDefault(){}});
 assert.deepEqual(result.permissions,['view_users','view_graph']);
 form.setValues({permissions:[]});
 form.events.submit({preventDefault(){}});
 assert.deepEqual(result.permissions,[]);
});
