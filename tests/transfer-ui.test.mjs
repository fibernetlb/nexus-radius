import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createReferencePages} from '../public/reference-pages.js';

// Exercise the actual reference page, form, tabs, and intent handler with
// only the DOM operations used by these pages.
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.events={};this.value='';this.isConnected=true;}
  append(...children){for(const child of children){if(child instanceof Element)child.parent=this;this.children.push(child);}}
  prepend(child){this.children.unshift(child);}
  replaceChildren(...children){this.children=[];this.append(...children);}
  remove(){this.isConnected=false;if(this.parent)this.parent.children=this.parent.children.filter(c=>c!==this);}
  get textContent(){return this.children.map(c=>c?.textContent??String(c)).join('');}
  set textContent(value){this.replaceChildren(value);}
  get options(){return this.children;}
  get form(){return this.tag==='form'?this:this.parent?.form;}
  addEventListener(name,callback){this.events[name]=callback;}
  setAttribute(name,value){this[name]=value;}
  removeAttribute(name){delete this[name];}
  emit(name){return this.events[name]?.({target:this,currentTarget:this,preventDefault(){}});}
  showModal(){this.open=true;}
  close(){this.open=false;this.emit('close');}
  reportValidity(){return true;}
  focus(){}
  all(tag){return this.children.filter(c=>c instanceof Element).flatMap(c=>[...(c.tag===tag?[c]:[]),...c.all(tag)]);}
  querySelector(tag){return this.all(tag)[0];}
  button(name){return this.all('button').find(b=>b.textContent===name);}
}

function ui(t,actor={role:'admin'}) {
  const main=new Element('main'),body=new Element('body'),calls=[],storage=new Map();
  const globals={Element,Node:Element,document:{body,createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),createTextNode:s=>s},
    sessionStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}};
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const row={id:'topup',status:'approved',kind:'transfer',requested_at:'2031-02-01T12:00:00Z',to_reseller:'Company',method:'cash',
    amount_cents:1310,currency:'EUR',payment_status:'partial',paid_cents:210,remaining_cents:1100,funding_mode:'on_approval',
    posted_at:'2031-02-01T12:00:00Z',revision:1,can_record_payment:true};
  async function api(path,options={}){
    calls.push({path,...options});
    if(path==='/plans'||path==='/resellers')return [];
    if(path.startsWith('/reference/transactions'))return {items:[]};
    if(path.startsWith('/reference/report?'))return {items:[],columns:['commission_cents']};
    if(path.startsWith('/reference/money/preview?'))return {currency:'USD',balance_cents:12550,credit_limit_currency:'USD',credit_limit_cents:50000,credit_enabled:true};
    if(path.startsWith('/reference/money/targets?'))return {items:[{id:'self',login:'parent',name:'Parent'},{id:'child',login:'branch',name:'Branch'}]};
    if(path==='/reference/resellers')return {items:[{id:'r1',name:'Company'}]};
    if(path==='/reference/money/transfers/topup/payments'){
      if(options.method==='POST'){
        row.paid_cents+=options.body.amount_cents;row.remaining_cents-=options.body.amount_cents;row.revision++;
        return {...row};
      }
      return {transfer:row,history_available:row.funding_mode==='on_approval',items:[{amount_cents:210,currency:'EUR',method:'cash',reference:'Original receipt'}]};
    }
    if(path.endsWith('/mark-paid'))return {...row,payment_status:'paid'};
    if(path.startsWith('/reference/money/transfers'))return {items:[{...row}]};
    throw Error('Unexpected URL '+path);
  }
  const pages=createReferencePages({actor:{id:'admin',...actor},settings:{billing_currency:'USD'},api,toast:()=>{}});
  t.after(()=>pages.dispose());
  return {main,body,row,calls,render:path=>pages.render(path,main)};
}

test('admin transfers filter, show receipts, and record a partial amount in the transfer currency',async t=>{
  const {main,body,calls,render}=ui(t);
  await render('/transactions/admin-transfers?from=2031-02-01&reseller_id=r1');
  assert.match(main.textContent,/Admin Transfers/);
  assert.match(calls.at(-1).path,/from=2031-02-01&reseller_id=r1&kind=transfer&status=approved/);
  assert.match(main.textContent,/Admin → Company/);
  assert.match(main.textContent,/Paid \/ Left/);
  for(const [tab,shown] of [['Paid',false],['All',true],['Unpaid',false],['Partial',true]]){
    main.button(tab).emit('click');assert.equal(!!main.button('Pay'),shown);
  }
  await main.button('Payment history').emit('click');
  assert.match(body.textContent,/Original receipt/);
  body.querySelector('dialog').close();
  main.button('Pay').emit('click');
  const form=body.querySelector('form');
  assert.match(form.textContent,/Payment \(EUR\)/);
  assert.equal(form.controls.get('amount_cents').value,11);
  form.controls.get('amount_cents').value='0.21';
  form.controls.get('confirm_amount_cents').value='0.22';
  form.emit('submit');await setImmediate();
  assert.match(form.textContent,/confirmation must match/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0);
  form.controls.get('confirm_amount_cents').value='0.21';
  form.emit('submit');await setImmediate();
  const writes=calls.filter(c=>c.method==='POST');
  assert.equal(writes.length,1);
  const [{path,body:{request_id,...sent}}]=writes;
  assert.equal(path,'/reference/money/transfers/topup/payments');
  assert.ok(request_id);
  assert.deepEqual(sent,{amount_cents:21,confirm_amount_cents:21,currency:'EUR',method:'cash',reference:'',comment:'',revision:1});
  assert.equal(body.querySelector('dialog'),undefined);
  assert.equal(main.button('Partial')['aria-selected'],'true');
  assert.match(calls.at(-1).path,/from=2031-02-01&reseller_id=r1/);
});

test('pending transfers keep approval tabs, legacy full payments and historical status without invented receipts',async t=>{
  const {main,row,calls,body,render}=ui(t);
  Object.assign(row,{funding_mode:'prepaid',payment_status:'not_paid',paid_cents:0,remaining_cents:1310,can_record_payment:false,posted_at:null});
  await render('/money/pending');
  for(const name of ['All','Pending','Approved','Rejected'])assert.ok(main.button(name));
  main.button('Approved').emit('click');
  await main.button('Payment history').emit('click');
  assert.match(body.textContent,/No individual receipts/);
  body.querySelector('dialog').close();
  main.button('Pay').emit('click');
  const form=body.querySelector('form');
  assert.equal(form.controls.has('amount_cents'),false);
  form.controls.get('confirm_amount_cents').value='13.10';
  form.emit('submit');await setImmediate();
  const update=calls.find(c=>c.method==='POST');
  assert.equal(update.path,'/reference/money/transfers/topup/mark-paid');
  assert.deepEqual(Object.keys(update.body).sort(),['request_id','revision']);
  Object.assign(row,{status:'pending'});
  await render('/money/pending');
  assert.ok(main.button('Approve'));assert.ok(main.button('Reject'));assert.equal(main.button('Pay'),undefined);
});

test('resellers see history without payment or approval actions',async t=>{
  const {main,render}=ui(t,{role:'reseller',navigation_permissions:['view_transactions']});
  await render('/money/pending');
  assert.ok(main.button('Payment history'));
  for(const action of ['Approve','Reject','Pay'])assert.equal(main.button(action),undefined);
});

test('transaction type Transfers reuses collection actions with the report dates and reseller',async t=>{
  const {main,calls,render,body}=ui(t);
  await render('/transactions/list?category=transfers&from=2031-02-01&reseller_id=r1&service_id=plan');
  const form=main.querySelector('form'),category=form.controls.get('category');
  assert.equal(form.controls.get('service_id').disabled,true);
  assert.equal(calls.at(-1).path,'/reference/money/transfers?from=2031-02-01&reseller_id=r1&kind=transfer&status=approved');
  assert.ok(main.button('Pay'));assert.ok(main.button('Partial'));
  await main.button('Payment history').emit('click');
  assert.match(body.textContent,/Original receipt/);
  body.querySelector('dialog').close();
  category.value='commissions';category.emit('change');form.emit('submit');await setImmediate();
  assert.equal(form.controls.get('service_id').disabled,false);
  assert.match(calls.at(-1).path,/^\/reference\/report\?.*type=comisson/);
  category.value='invoices';category.emit('change');form.emit('submit');await setImmediate();
  assert.match(calls.at(-1).path,/^\/reference\/transactions\?.*service_id=plan/);
  category.value='transfers';category.emit('change');form.emit('submit');await setImmediate();
  assert.equal(calls.at(-1).path,'/reference/money/transfers?from=2031-02-01&reseller_id=r1&kind=transfer&status=approved');
  assert.ok(main.button('Pay'));
});

for(const action of ['transfer','withdraw'])test('reseller chooses a named account for '+action,async t=>{
 const {main,render}=ui(t,{role:'reseller',reseller_id:'self',navigation_permissions:['add_money','withdraw_money']});
 await render('/money/'+action);
 const selector=main.all('select').find(s=>s.name==='reseller_id');
 assert.deepEqual(selector.options.map(o=>o.textContent),['Choose reseller','branch · Branch','parent · Parent (my account)']);
 selector.value='child';await selector.emit('change');
 const amount=main.all('input').find(e=>e.name==='amount_cents');
 amount.value='25.25';await amount.emit('input');
 for(const text of ['125.50','500.00',action==='transfer'?'150.75':'100.25'])assert.ok(main.textContent.includes(text),text);
 amount.value='625.50';await amount.emit('input');
 assert.ok(!main.textContent.includes('Insufficient wallet funds'));
 if(action==='withdraw')assert.ok(main.textContent.includes('Available after withdrawal: $0.00'));
 amount.value='625.51';await amount.emit('input');
 assert.equal(main.textContent.includes('Insufficient wallet funds'),action==='withdraw');
 selector.value='';await selector.emit('change');
 assert.ok(!main.textContent.includes('125.50'));
});
