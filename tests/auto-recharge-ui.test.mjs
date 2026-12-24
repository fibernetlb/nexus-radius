import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {openRecharge} from '../public/auto-recharge.js';

// Exercise the actual dialog and buttons without a network or a browser.
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.events={};}
  append(...children){for(const child of children){if(child instanceof Element)child.parent=this;this.children.push(child);}}
  remove(){this.parent.children=this.parent.children.filter(c=>c!==this);}
  get textContent(){return this.children.map(c=>c?.textContent??String(c)).join('');}
  set textContent(value){this.children=[value];}
  addEventListener(key,fn){this.events[key]=fn;}
  setAttribute(key,value){this[key]=value;}
  querySelectorAll(tag){return this.children.filter(c=>c instanceof Element)
    .flatMap(c=>[...(c.tag===tag?[c]:[]),...c.querySelectorAll(tag)]);}
  button(name){return this.querySelectorAll('button').find(c=>c.textContent===name);}
  showModal(){this.open=true;}
  close(){this.open=false;this.events.close();}
}

async function ui(t,changes={},reject=false) {
  const body=new Element('body'),calls=[],toasts=[],routes=[];
  const globals={Node:Element,document:{body,createElement:tag=>new Element(tag),
    createElementNS:(_,tag)=>new Element(tag),createTextNode:s=>s}};
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const base='/users/sub',valid_until='2027-01-05T10:00:00.000Z';
  const state={revision:4,eligible:true,enabled:false,valid_until,amount_cents:1300,currency:'USD',
    plan_id:'p',reseller_id:'r',reseller_name:'Partner',terms_hash:'reviewed',
    wallet_before_cents:100,wallet_after_cents:-1200,credit_limit_cents:1200,credit_draw_cents:1200,
    can_purchase:true,billing_terms:{period_end:'2027-02-05T10:00:00.000Z'},
    customer_invoice:{total_cents:1500,due_days:2,currency:'USD'},...changes};
  async function request(path,{method='GET',body}={}){
    calls.push({path,method,body});
    if(path===base+'/auto-recharge'){
      if(method==='PUT'&&reject) throw Error('Terms changed');
      return state;
    }
    if(path===base+'/renewal-quote')return {quote_token:'reviewed-now',expected_valid_until:valid_until};
    if(path===base+'/renew')return {id:'new-invoice',purchase:{payment_mode:changes.payment_mode||'reseller_wallet'}};
    throw Error('Unexpected request');
  }
  await openRecharge({base,user:{username:'Subscriber'},request,details:data=>JSON.stringify(data),
    message:text=>text,money:(cents,currency)=>currency+' '+(cents/100).toFixed(2),date:value=>value,
    confirmPurchase:(quote,submit,action)=>{
      assert.equal(action,'renew');
      assert.equal(quote.quote_token,'reviewed-now');
      return submit();
    },toast:value=>toasts.push(value),refresh:()=>routes.push('refresh'),navigate:path=>routes.push(path)});
  return {body,calls,toasts,routes,state};
}

test('active account reviews one future debit, its credit use and customer invoice before consenting', async t=>{
  const {body,calls,routes,state}=await ui(t);
  assert.match(body.button('Schedule Renew').className,/primary/);
  assert.ok(body.button('Review immediate renewal'));
  assert.match(body.textContent,/USD 13.00/);
  assert.match(body.textContent,/USD 12.00/);
  assert.match(body.textContent,/USD 15.00/);
  assert.ok(!body.textContent.includes(state.terms_hash));
  assert.equal(calls.length,1);
  const click=body.button('Schedule Renew').events.click;
  await Promise.all([click(),click()]);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],{path:'/users/sub/auto-recharge',method:'PUT',body:{revision:4,mode:'once',enabled:true,
    confirm_amount_cents:1300,currency:'USD',reseller_id:'r',plan_id:'p',expected_valid_until:state.valid_until,terms_hash:'reviewed'}});
  assert.deepEqual(routes,['refresh']);
  assert.equal(body.children.length,0);
});

test('an existing approval can be cancelled with no renewal request',async t=>{
  const {body,calls}=await ui(t,{enabled:true,approved_amount_cents:1300,approved_currency:'USD',next_at:'Expiry',terms_changed:true});
  assert.ok(!body.button('Schedule Renew'));
 assert.match(body.textContent,/New projected expiry2027-01-05T10:00:00/);
  assert.match(body.textContent,/Expiry/);
  assert.match(body.textContent,/approved terms have changed/);
  await body.button('Cancel scheduled renewal').events.click();
  assert.deepEqual(calls[1],{path:'/users/sub/auto-recharge',method:'PUT',body:{revision:4,enabled:false}});
});

test('a failed schedule displays the reason and offers a reviewed immediate payment',async t=>{
  const {body,calls,routes,state}=await ui(t,{eligible:false,last_status:'failed_balance'});
  assert.match(body.textContent,/available credit did not cover/);
  assert.ok(!body.button('Schedule Renew'));
  body.button('Review immediate renewal').events.click();
  await setImmediate();
  assert.equal(calls[2].method,'POST');
  assert.equal(calls[2].path,'/users/sub/renew');
  assert.equal(calls[2].body.quote_token,'reviewed-now');
  assert.equal(calls[2].body.expected_valid_until,state.valid_until);
  assert.deepEqual(routes,['refresh']);
});

test('manual invoice users proceed directly to their ordinary purchase confirmation',async t=>{
  const {body,routes}=await ui(t,{eligible:false,payment_mode:'unpaid_invoice'});
  assert.equal(body.children.length,0);
  assert.deepEqual(routes,['/billing?id=new-invoice']);
});

test('a failed revision check keeps the dialog open without retry or false success',async t=>{
  const {body,toasts,calls,routes}=await ui(t,{can_purchase:false},true);
  assert.match(body.textContent,/add funds before expiry/);
  await body.button('Schedule Renew').events.click();
  assert.match(body.textContent,/Terms changed/);
  assert.equal(body.button('Schedule Renew').disabled,false);
  assert.equal(calls.length,2);
  assert.equal(toasts.length+routes.length,0);
});

test('new schedule previews the selected expiry before submitting the count',async t=>{
 const a=await ui(t,{billing_terms:{unit:'month',count:1,period_end:'February'},schedule_dates:['February','March','April']});
 assert.match(a.body.textContent,/New projected expiryFebruary/);
 const count=a.body.querySelectorAll('input')[0];
 count.value='3';count.events.input();
 assert.match(a.body.textContent,/New projected expiryApril/);
 assert.doesNotMatch(a.body.textContent,/February/);
 assert.equal(a.calls.length,1);
 await a.body.button('Schedule Renew').events.click();
 assert.equal(a.calls[1].body.months,3);
});
test('partial cancellation submits count',async t=>{
 const a=await ui(t,{enabled:true,remaining:3,scheduled_dates:['A','B','C'],approved_amount_cents:1300,approved_currency:'USD'});
 const count=a.body.querySelectorAll('input')[0];
 assert.match(a.body.textContent,/New projected expiryB/);
 count.value='2';count.events.input();
 assert.match(a.body.textContent,/New projected expiryA/);
 assert.equal(a.calls.length,1);
 await a.body.button('Cancel scheduled renewal').events.click();
 assert.equal(a.calls[1].body.cancel_months,2);
});

test('existing monthly renewal opens add without cancellation',async t=>{
 const a=await ui(t,{enabled:true,can_extend:true,extension_dates:['May expiry','June expiry'],remaining:3,scheduled_dates:['A','B','C'],approved_amount_cents:1300,approved_currency:'USD'});
 const count=a.body.querySelectorAll('input')[0];
 assert.match(a.body.textContent,/May expiry/);
 count.value='2';count.events.input();
 assert.match(a.body.textContent,/June expiry/);
 assert.doesNotMatch(a.body.textContent,/May expiry/);
 assert.match(a.body.textContent,/5 scheduled renewals/);
 await a.body.button('Add months').events.click();
 assert.equal(a.calls[1].body.add_months,2);
 assert.equal(a.calls[1].body.enabled,true);
 assert.equal(a.calls.length,2);
});
test('switching to cancel removes only selected months',async t=>{
 const a=await ui(t,{enabled:true,can_extend:true,remaining:3,scheduled_dates:['A','B','C'],approved_amount_cents:1300,approved_currency:'USD'});
 const op=a.body.querySelectorAll('select')[0];
 op.value='cancel';op.events.change();
 const count=a.body.querySelectorAll('input')[0];
 assert.match(a.body.textContent,/New projected expiryB/);
 count.value='3';count.events.input();
 assert.match(a.body.textContent,/New projected expiry2027-01-05T10:00:00/);
 count.value='4';count.events.input();
 assert.doesNotMatch(a.body.textContent,/New projected expiry/);
 count.value='1';count.events.input();
 assert.equal(a.calls.length,1);
 await a.body.button('Cancel scheduled renewal').events.click();
 assert.equal(a.calls[1].body.cancel_months,1);
 assert.equal(a.calls[1].body.enabled,false);
});
