import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {resolveObjectURL} from 'node:buffer';
import {setImmediate} from 'node:timers/promises';
import {createReferencePages} from '../public/reference-pages.js';
import {BILLING_HISTORY_SCHEMA,createBillingHistory} from '../src/billing-history.mjs';

// Render the actual report and user tab with synthetic records. The historical
// handler runs against a query-only database and all HTTP-like calls are reads.
class Element {
  classList={
    contains:name=>(this.className||'').split(/\s+/).includes(name),
    toggle:(name,on)=>{
      const names=new Set((this.className||'').split(/\s+/).filter(Boolean));
      if(on??!names.has(name))names.add(name);else names.delete(name);
      this.className=[...names].join(' ');
      return names.has(name);
    }
  };
  constructor(tag){this.tag=tag;this.children=[];this.events={};this.value='';this.style={};this.isConnected=true;}
  append(...nodes){for(const n of nodes){if(n instanceof Element)n.parent=this;this.children.push(n);}}
  insertBefore(node,before){node.parent=this;this.children.splice(before?this.children.indexOf(before):this.children.length,0,node);}
  prepend(node){this.children.unshift(node);}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  remove(){this.isConnected=false;this.parent.children=this.parent.children.filter(n=>n!==this);}
  get textContent(){return this.children.map(c=>c?.textContent??String(c)).join('');}
  set textContent(value){this.replaceChildren(value);}
  get options(){return this.children;}
  get firstElementChild(){return this.children[0]??null;}
  get nextElementSibling(){const siblings=this.parent?.children??[];return siblings[siblings.indexOf(this)+1]??null;}
  get form(){return this.tag==='form'?this:this.parent?.form;}
  addEventListener(key,fn){
    // The chart has independent keyboard handlers for navigation and dismissal.
    const existing=this.events[key];
    this.events[key]=existing?event=>{existing(event);return fn(event);}:fn;
  }
  setAttribute(key,value){this[key]=value;}
  removeAttribute(key){delete this[key];}
  emit(key){return this.events[key]?.({target:this,currentTarget:this,preventDefault(){}});}
  click(){if(this.tag==='a'&&this.download)document.downloads.push({name:this.download,blob:resolveObjectURL(this.href)});else this.emit('click');}
  showModal(){this.open=true;}
  close(){this.open=false;this.emit('close');}
  reportValidity(){return true;}
  requestSubmit(){this.emit('submit');}
  focus(){}
  closest(selector){return selector==='.'+this.className?.trim()?this:this.parent?.closest(selector);}
  all(tag){return this.children.filter(v=>v instanceof Element).flatMap(c=>[...(c.tag===tag?[c]:[]),...c.all(tag)]);}
  querySelector(tag){return tag.startsWith('.')?this.all('div').find(el=>el.className===tag.slice(1)):this.all(tag)[0];}
  button(label){return this.all('button').find(b=>b.textContent===label);}
}

function quotaFrame(items=[],collector){
  return {day:'2030-01-10',observed_at:'2030-01-10T18:00:00.000Z',total:items.length,
    complete:true,truncated:false,items,...(collector?{collector}:{})};
}

function fixture(t,{actor={role:'admin'},available=true,beforeRead,provisioning=false,userData,quotaData=quotaFrame,profileData,torch,torchRates,ping,preferences,localStore=new Map()}={}) {
  const main=new Element('main'),body=new Element('body'),calls=[],routes=[],storage=new Map();
  const downloads=[],alerts=[];
  const globals={Element,Node:Element,document:Object.assign(new EventTarget(),{body,downloads,createElement:tag=>new Element(tag),
    createElementNS:(_,tag)=>new Element(tag),createTextNode:s=>s}),
    sessionStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}};
  if(torch||ping)globals.window={localStorage:{getItem:k=>localStore.get(k)??null,setItem:(k,v)=>localStore.set(k,String(v)),removeItem:k=>localStore.delete(k)}};
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const db=new DatabaseSync(':memory:');
  const get=(sql,...args)=>db.prepare(sql).get(...args);
  const all=(sql,...args)=>db.prepare(sql).all(...args);
  const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
  const apiHistory=createBillingHistory({db,get,all,check:()=>{},fail});
  if (available) {
    db.exec(`CREATE TABLE resellers(id TEXT PRIMARY KEY);
      CREATE TABLE subscribers(id TEXT PRIMARY KEY,reseller_id TEXT);
      CREATE TABLE plans(id TEXT PRIMARY KEY);
      INSERT INTO resellers VALUES ('r1'),('r2');
      INSERT INTO subscribers VALUES ('sub1','r1'),('sub2','r2');
      INSERT INTO plans VALUES ('plan');
      ${BILLING_HISTORY_SCHEMA}`);
    const insert=db.prepare(`INSERT INTO billing_history(source,history,source_id,occurred_at,category,status,currency,
      amount,paid,debt,reseller_id,subscriber_id,service_id,reseller_name,username,subscriber_name,product,
      invoice_ref,transaction_ref,receipt_ref,details_json)
      VALUES('synthetic',?,?,?,'Monthly','paid',?,?,?,NULL,?,?,'plan','Synthetic partner',?,'Synthetic subscriber','Service',
        'INV-ABC','TX-123','RECEIPT-456',?)`);
    const details=JSON.stringify({method:'Voucher',secret:'never-show',raw:'never-show'});
    for (let i=1;i<=31;i++)insert.run('invoices','source-'+i,'2030-01-10T10:00:00.000Z','USD',
      i===31?'9007199254740993.2500':'1.00',i===1?null:'1.00','r1','sub1','subscriber-'+i,details);
    insert.run('invoices','second','2030-01-12T10:00:00.000Z','EUR','-4.290',null,'r2','sub2','other-owner',details);
    insert.run('transactions','tx1','2030-01-10T12:22:33.000Z','USD','-123.45',null,'r1','sub1','subscriber',details);
    insert.run('receipts','receipt1',null,'UNKNOWN',null,null,'r1','sub1','subscriber',details);
  }
  db.exec('PRAGMA query_only=ON');
  const writes=get('SELECT total_changes() n').n;
  const api=async(path,options={})=>{
    const url=new URL(path,'http://local.invalid');
    const query=Object.fromEntries(url.searchParams);
    const method=options.method||'GET';
    // The opt-in diagnostic stub is independent of the read-only history API.
    if(torch&&url.pathname.endsWith('/actions/torch'))return torch({path:url.pathname,query,method,body:options.body});
    if(torchRates&&url.pathname.endsWith('/torch-rates'))return torchRates({path:url.pathname,query,method,body:options.body});
    if(ping&&url.pathname.endsWith('/actions/ping'))return ping({path:url.pathname,query,method,body:options.body});
    if(preferences&&url.pathname.startsWith('/reference/settings/preferences'))return preferences(url.pathname,method,options.body);
    calls.push({path:url.pathname,query,method,body:options.body});
    if (method!=='GET'||options.body) throw Error('Unexpected write');
    if(userData&&/^\/reference\/users\/session\d+$/.test(url.pathname)){
      const user=userData('/reference/users/directory',query).items.find(row=>row.id===url.pathname.split('/').at(-1));
      assert.ok(user,'Actions must request a user from the fixture directory');
      return {user:{...user},tabs:{invoices:{items:[]},refills:[]},controls:{},revision:1};
    }
    switch(url.pathname) {
      case '/plans':return [{id:'plan',name:'Service'}];
      case '/resellers':return [{id:'r1',name:'Test partner'}];
      case '/reference/users/directory':
      case '/reference/users/online-traffic':
      case '/reference/users/export':
        return userData?userData(url.pathname,query):{items:[{id:'sub1',username:'restorable',status:'archived'}]};
      case '/reference/users/quota-usage':return quotaData();
      case '/reference/users/sub1/overview':{
        const profile=profileData();
        return {...profile.tabs.overview,user:profile.user};
      }
      case '/reference/users/sub1/quota':return profileData().tabs.quota;
      case '/reference/users/sub1':return profileData?profileData():{user:{id:'sub1',username:'test-user',provisioning_required:provisioning},tabs:{
        invoices:{items:[{id:'local',number:'LIVE-1',plan_name:'Native',amount_cents:1200,currency:'USD',status:'pending'}]}}};
      case '/reference/users/sub1/retail-invoices':return {items:[]};
      case '/reference/transactions': {
        if (!query.history) return {items:[{number:'LIVE-1',status:'paid'}],total:1};
        await beforeRead?.(query);
        if(query.history==='archives') {
          const total=query.search==='repeat'?2:22957,page=Number(query.page),page_size=Number(query.page_size);
          const start=(page-1)*page_size;
          const items=Array.from({length:Math.min(total-start,page_size)},(_,i)=>({
            source_id:'snapshot-'+(start+i+1),username:start+i<2?'repeat':'old-'+(start+i+1),
            shortname:'Archived',mobile:'070000000',reseller:'Test partner',service:'Former service',
            address:'Sample road',service_expiry:'2020-01-05',date_created:'2019-01-05',deleted_date:'2021-01-05',
            price:'107.250',private_field:'never-show'
          }));
          return {items,total,page,page_size};
        }
        return apiHistory.handle({path:'/transactions',actor,method,query}).data;
      }
      default:throw Error('Unknown endpoint '+path);
    }
  };
  const pages=createReferencePages({actor:{id:'actor',...actor},api,navigate:path=>routes.push(path),settings:{billing_currency:'USD'},toast:msg=>alerts.push(msg)});
  t.after(()=>{
    pages.dispose();
    assert.equal(get('SELECT total_changes() n').n,writes);
    assert.ok(calls.every(c=>c.method==='GET'&&!c.body));
    db.close();
  });
  return {main,body,calls,routes,downloads,alerts,history:()=>calls.filter(c=>c.query.history),render:async path=>{await pages.render(path,main);await setImmediate();}};
}

test('report filters, scoped totals, paging and detail view use exact original amounts without export',async t=>{
  const {main,body,render,history}=fixture(t);
  await render('/transactions/list?category=imported-invoices&service_id=plan&reseller_id=r1&from=2030-01-10&to=2030-01-10');
  assert.equal(history().length,1);
  assert.deepEqual(history()[0].query,{history:'invoices',page:'1',page_size:'30',from:'2030-01-10',to:'2030-01-10',service_id:'plan',reseller_id:'r1'});
  assert.match(main.textContent,/Page 1 of 2/);
  assert.match(main.textContent,/9,007,199,254,741,023.2500/);
  assert.match(main.textContent,/30 of 31 recorded/);
  assert.match(main.textContent,/9,007,199,254,740,993.2500/);
  assert.doesNotMatch(main.textContent,/other-owner/);
  assert.equal(main.button('Download').disabled,true);
  main.button('View').emit('click');
  for(const value of ['source-31','TX-123','INV-ABC','RECEIPT-456','Voucher'])assert.ok(body.textContent.includes(value));
  assert.doesNotMatch(body.textContent,/never-show|Pay invoice|Refund/);
  body.querySelector('dialog').close();
  await main.button('Next').emit('click');
  assert.equal(history().length,2);
  assert.equal(history()[1].query.page,'2');
  assert.match(main.textContent,/Page 2 of 2/);
  assert.equal(main.button('Next').disabled,true);
  const f=main.querySelector('form');
  f.setValues({search:'subscriber-31',status:'PAID'});
  f.emit('submit');await setImmediate();
  assert.equal(history().at(-1).query.page,'1');
  assert.match(main.textContent,/1–1 of 1/);
});

test('switching report categories preserves native invoices and excludes all history filters from native reads',async t=>{
  const {main,render,calls}=fixture(t);
  await render('/transactions/list');
  const f=main.querySelector('form'),category=f.controls.get('category');
  assert.equal(f.controls.get('search').disabled,true);
  assert.match(main.textContent,/LIVE-1/);
  for(const key of ['invoices','transactions','receipts']){
    category.value='imported-'+key;category.emit('change');await setImmediate();
    assert.equal(calls.at(-1).query.history,key);
    assert.equal(main.button('Download').hidden,true);
    assert.equal(f.controls.get('search').disabled,false);
    if(key==='invoices')assert.match(main.textContent,/EUR · Amount -4.290/);
    if(key==='transactions')assert.match(main.textContent,/10\/01\/2030\u00a014:22/);
    if(key==='receipts')assert.match(main.textContent,/Unknown currency/);
  }
  f.setValues({status:'legacy',search:'old'});
  category.value='invoices';category.emit('change');await setImmediate();
  assert.equal(main.button('Download').disabled,false);
  assert.deepEqual(calls.at(-1).query,{});
  assert.match(main.textContent,/LIVE-1/);
});

test('the user history tabs pin one subscriber and only native invoices retain the payment action',async t=>{
  const {main,render,history}=fixture(t);
  await render('/users/edit/sub1?tab=invoices');
  assert.equal(main.all('button').filter(b=>b.textContent==='Record payment').length,1);
  assert.match(main.textContent,/LIVE-1/);
  assert.doesNotMatch(main.textContent,/other-owner/);
  main.button('Imported receipts').emit('click');await setImmediate();
  assert.match(main.textContent,/RECEIPT-456/);
  const form=main.querySelector('form');
  form.setValues({from:'2030-01-10',to:'2030-01-10'});form.emit('submit');await setImmediate();
  assert.match(main.textContent,/No imported records/);
  main.button('Imported transactions').emit('click');await setImmediate();
  assert.match(main.textContent,/TX-123/);
  assert.ok(history().every(c=>c.query.subscriber_id==='sub1'));
});

test('authorized read-only reseller sees only owned history and no payment controls',async t=>{
  const actor={role:'reseller',reseller_id:'r1',read_only:true,permissions:['view_users','view_transactions']};
  const {main,render,history}=fixture(t,{actor});
  await render('/users/edit/sub1?tab=invoices');
  assert.match(main.textContent,/INV-ABC/);
  assert.equal(main.button('Record payment'),undefined);
  await render('/transactions/list?category=imported-invoices');
  assert.doesNotMatch(main.textContent,/other-owner|EUR/);
  await render('/transactions/list?category=imported-invoices&reseller_id=r2');
  assert.match(main.textContent,/own reseller account/);
  assert.equal(history().length,2);
});

test('read-only users without transaction permission never request or expose history',async t=>{
  const actor={role:'reseller',reseller_id:'r1',read_only:true,permissions:['view_users']};
  const {main,render,history}=fixture(t,{actor});
  await render('/users/edit/sub1?tab=invoices');
  assert.doesNotMatch(main.textContent,/LIVE-1/);
  assert.equal(main.button('Invoices'),undefined);
  assert.doesNotMatch(main.textContent,/Imported invoices/);
  await render('/transactions/list?category=imported-invoices');
  assert.match(main.textContent,/unavailable for your permission group/);
  await render('/transactions/list?history=receipts');
  assert.equal(history().length,0);
});

test('when the archive is absent the original user purchases and native actions are still available',async t=>{
  const {main,render}=fixture(t,{available:false});
  await render('/users/edit/sub1?tab=invoices');
  assert.ok(main.button('Record payment'));
  assert.match(main.textContent,/LIVE-1/);
  assert.ok(main.all('section').some(s=>s.hidden&&s.textContent.includes('Billing history')));
});

test('a late tab response cannot replace a newer history page',async t=>{
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const {main,render}=fixture(t,{beforeRead:query=>query.history==='invoices'?wait:null});
  await render('/users/edit/sub1?tab=invoices');
  main.button('Imported transactions').emit('click');await setImmediate();
  release();await setImmediate();
  assert.match(main.textContent,/TX-123/);
  assert.doesNotMatch(main.textContent,/INV-ABC/);
});

test('admin archive keeps duplicate usernames separate and never offers actions on imported snapshots',async t=>{
  const {main,render,calls,routes,history}=fixture(t);
  await render('/users/archived');
  assert.match(main.textContent,/restorable/);
  assert.equal(history().length,0);
  main.button('Imported snapshots').emit('click');
  assert.equal(routes.at(-1),'/users/archived?tab=imported');
  await render(routes.at(-1));
  assert.deepEqual(history()[0].query,{history:'archives',page:'1',page_size:'30',search:''});
  assert.equal(main.button('Imported snapshots')['aria-selected'],'true');
  assert.equal(main.all('td').filter(cell=>cell.textContent==='repeat').length,2);
  for(const v of ['snapshot-1','snapshot-2','Archived','070000000','Test partner','Former service',
    'Sample road','2020-01-05','2019-01-05','2021-01-05','107.250'])assert.ok(main.all('td').some(c=>c.textContent===v));
  assert.doesNotMatch(main.textContent,/USD|\$|never-show|restorable/);
  for(const action of ['Add User','Restore','Download','Edit selected','Actions'])assert.equal(main.button(action),undefined);
  assert.equal(main.all('a').length,0);
  await main.button('Next').emit('click');
  assert.equal(history()[1].query.page,'2');
  assert.match(main.textContent,/snapshot-31/);
  const search=main.querySelector('form');
  search.setValues({search:'repeat'});search.emit('submit');await setImmediate();
  assert.equal(history().at(-1).query.search,'repeat');
  assert.equal(history().at(-1).query.page,'1');
  assert.equal(main.all('tbody')[0].children.length,2);
  assert.equal(main.button('Next').disabled,true);
  await main.button('Clear').emit('click');
  assert.equal(history().at(-1).query.search,'');
  assert.equal(calls.filter(c=>c.path==='/reference/users/directory').length,1);
  assert.equal(calls.filter(c=>c.path==='/reference/users/export').length,0);
  main.button('Restorable users').emit('click');
  assert.equal(routes.at(-1),'/users/archived');
});

test('resellers cannot access imported snapshots by tab or direct route',async t=>{
  const {main,render,history}=fixture(t,{actor:{role:'reseller',reseller_id:'r1',navigation_permissions:['view_users']}});
  await render('/users/archived');
  assert.match(main.textContent,/restorable/);
  assert.equal(main.button('Imported snapshots'),undefined);
  await render('/users/archived?tab=imported');
  assert.match(main.textContent,/Only administrators/);
  assert.equal(history().length,0);
});

test('a pending login is identified in user details while invoices stay accessible',async t=>{
  const {main,render}=fixture(t,{provisioning:true});
  await render('/users/edit/sub1?tab=invoices');
  assert.match(main.textContent,/PPP login is off\. Set a password in Info/);
  assert.match(main.textContent,/LIVE-1/);
});

test('the user list marks only accounts that still need a PPP password',async t=>{
  const rows=[{id:'new',username:'pending',provisioning_required:true},{id:'existing',username:'active'}];
  const {main,render}=fixture(t,{userData:()=>({items:rows})});
  await render('/users');
  const users=main.all('tbody')[0].children;
  assert.match(users.find(row=>row.textContent.includes('pending')).textContent,/PPP password needed/);
  assert.doesNotMatch(users.find(row=>row.textContent.includes('active')).textContent,/PPP password needed/);
});

test('user list searches all directory pages, preserves clicked selection and exports full masked records on demand',async t=>{
  const rows=Array.from({length:22},(_,i)=>({id:'sub'+i,username:'subscriber-'+i,status:'active',line_type:'fiber',online:true,revision:1}));
  const full=rows.map((row,i)=>({...row,extra_field:'extra-'+i,download_bps:1234567,upload_bps:9876543,traffic:{status:'measured'}}));
  const loading=Promise.withResolvers(),exporting=Promise.withResolvers();
  const {main,render,calls,downloads}=fixture(t,{userData:path=>path.endsWith('/directory')?loading.promise:exporting.promise});
  const pending=render('/users?status=3&line_type=fiber');
  assert.match(main.textContent,/Loading users/);
  loading.resolve({items:rows});
  await pending;
  assert.equal(main.all('tbody')[0].children.length,15);
  const select=name=>{
    const box=main.all('input').find(i=>i['aria-label']==='Select '+name);
    box.checked=!box.checked;box.emit('change');
  };
  select('subscriber-0');
  const search=main.all('input').find(i=>i.placeholder==='Search users');
  search.value='subscriber-21';search.emit('input');
  assert.equal(main.all('tbody')[0].children.length,1);
  select('subscriber-21');
  assert.deepEqual(calls.map(c=>c.path),['/reference/users/directory','/reference/users/quota-usage']);
  assert.deepEqual(calls[0].query,{status:'active',line_type:'fiber'});
  const selected=main.button('Download selected').emit('click');
  assert.equal(main.button('Download').disabled,true);
  select('subscriber-21');
  exporting.resolve({items:full});
  await selected;
  assert.equal(calls[2].path,'/reference/users/export');
  assert.deepEqual(calls[2].query,calls[0].query);
  assert.equal(downloads[0].name,'nexus-selected-users.csv');
  const csv=await downloads[0].blob.text();
  assert.equal(csv.split('\r\n').length,3);
  assert.match(csv,/extra-0/);assert.match(csv,/extra-21/);
  assert.doesNotMatch(csv,/1234567|9876543/);
  await main.button('Download').emit('click');
  assert.equal(downloads[1].name,'nexus-users.csv');
  assert.equal((await downloads[1].blob.text()).split('\r\n').length,23);
});

test('read-only list retains permission checks and discards late exports after navigation',async t=>{
  const late=Promise.withResolvers();
  let attempts=0;
  const {main,render,alerts,downloads}=fixture(t,{actor:{role:'reseller',read_only:true,permissions:['view_users']},userData:async path=>{
    if(path.endsWith('/directory'))return {items:[{id:'sub1',username:'user'}]};
    if(!attempts++)throw Error('Export denied');
    return late.promise;
  }});
  await render('/users');
  assert.equal(main.button('Edit selected'),undefined);
  assert.equal(main.button('Download selected'),undefined);
  assert.equal(main.button('Add User'),undefined);
  await main.button('Download').emit('click');
  assert.deepEqual(alerts,['Export denied']);
  assert.equal(main.button('Download').disabled,false);
  const pending=main.button('Download').emit('click');
  await render('/users/archived');
  late.resolve({items:[{id:'sub1',username:'user'}]});
  await pending;
  assert.equal(downloads.length,0);
});

test('a new online member reloads the compact directory with the same filters',async t=>{
  const online={id:'sub2',username:'new-user',online:true,archived:false,line_type:'fiber',download_bps:null,upload_bps:null,
    traffic:{source:'radius_accounting_interval',status:'unavailable'}};
  let loads=0;
  const {main,render,calls}=fixture(t,{userData:path=>{
    if(path.endsWith('/directory'))return {items:loads++?[online]:[]};
    return {items:[online],complete:true,total:1,truncated:false,observed_at:new Date().toISOString()};
  }});
  await render('/users?status=online&line_type=fiber');
  assert.deepEqual(calls.map(c=>c.path),['/reference/users/directory','/reference/users/online-traffic','/reference/users/quota-usage','/reference/users/directory']);
  assert.deepEqual(calls[3].query,{status:'online',line_type:'fiber'});
  assert.match(main.textContent,/new-user/);
});

function directoryPresence(){
  const ordinary={id:'session1',username:'synthetic-user',online:true,line_type:'fiber',archived:false,
    download_bps:null,upload_bps:null,traffic:{source:'radius_accounting_interval',status:'unavailable'}};
  const pppoe={...ordinary,id:'session2',username:'external-user',presence_source:'pppoe_only',presence_observed_at:new Date().toISOString(),
    last_accounting_at:null,accounting_fresh:false,traffic:{source:'nas_interface_counters',status:'unavailable'}};
  const stale={...pppoe,id:'session3',username:'stale-user',presence_source:'nas_api',
    last_accounting_at:new Date(Date.now()-240000).toISOString()};
  const frame=(...items)=>({items,total:items.length,complete:true,truncated:false,observed_at:new Date().toISOString(),
    reader_status:'live',poll_min_interval_seconds:1});
  return {ordinary,pppoe,stale,frame};
}

function usernameSignals(link){
  assert.equal(link.all('span').length,0,'the username itself contains no status box');
  const captions=link.nextElementSibling;
  assert.ok(captions.classList.contains('rf-user-signals'));
  const signals=captions.all('span').filter(node=>node.classList.contains('rf-user-signal'));
  assert.equal(signals.map(node=>node.textContent).join(' · '),link['aria-description']);
  return signals.map(node=>{
    assert.ok(node.textContent);
    return node.className.split(' ').filter(name=>name.startsWith('is-')).join(' ');
  });
}

test('Users shows one or two colored status labels below the profile link and retains provisioning warnings',async t=>{
  const {ordinary}=directoryPresence();
  const cases=[
    [{},['is-offline']],
    [{online:true},['is-online']],
    [{inactive:true,expiring_soon:true},['is-inactive']],
    [{expiring_soon:true},['is-expiring']],
    [{online:true,expiring_soon:true},['is-online','is-expiring']],
    [{online:true,inactive:true},['is-online','is-inactive']],
    [{online:true,inactive:true,expired:true},['is-online','is-expired']],
    [{online:true,expiring_soon:true,abuse:true},['is-online','is-abuse']],
    [{abuse:true},['is-offline','is-abuse']],
    [{expired:true,provisioning_required:true},['is-expired']]
  ];
  const items=cases.map(([flags],i)=>({...ordinary,id:'session'+i,username:'customer-'+i,
    online:false,inactive:false,expired:false,expiring_soon:false,...flags}));
  const {main,render,calls}=fixture(t,{userData:()=>({items})});
  await render('/users');
  const rows=main.all('tbody')[0].children;
  for(const [i,user] of items.entries()){
    const link=rows[i].all('a').find(a=>a.textContent===user.username);
    assert.equal(link.href,'#ref/users/edit/'+user.id+'?tab=info');
    assert.deepEqual(usernameSignals(link),cases[i][1],user.username);
    if(user.online&&user.expired)assert.match(link.title,/Online · Expired/);
    if(user.abuse)assert.match(link.title,/ · Abuse$/);
    assert.equal(rows[i].textContent.includes('PPP password needed'),!!user.provisioning_required);
  }
  assert.deepEqual(calls.map(c=>c.path),['/reference/users/directory','/reference/users/quota-usage']);
});

test('Users refreshes username statuses from live presence without reloading the row or clearing selection',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {ordinary,frame}=directoryPresence();
  const user={...ordinary,inactive:true,expired:true,expiring_soon:false};
  let online=true;
  const {main,render,calls}=fixture(t,{userData:path=>path.endsWith('/online-traffic')&&!online?frame():frame(user)});
  await render('/users');
  const columns=main.querySelector('.rf-column-options-list');
  const rate=columns.all('label').find(n=>n.textContent==='Download').all('input')[0];
  rate.checked=true;await rate.emit('change');await setImmediate();
  const row=main.all('tbody')[0].children[0];
  const selected=row.all('input').find(input=>input['aria-label']==='Select synthetic-user');
  selected.checked=true;selected.emit('change');
  const signals=()=>usernameSignals(row.all('a').find(a=>a.textContent===ordinary.username));
  assert.deepEqual(signals(),['is-online','is-expired']);
  online=false;t.mock.timers.tick(5000);await setImmediate();
  assert.deepEqual(signals(),['is-expired']);
  online=true;t.mock.timers.tick(5000);await setImmediate();
  assert.deepEqual(signals(),['is-online','is-expired']);
  assert.equal(main.all('tbody')[0].children[0],row);
  assert.ok(row.all('input').includes(selected)&&selected.checked);
  assert.equal(calls.filter(c=>c.path.endsWith('/directory')).length,1);
});

test('Used Bytes updates in place and retains measured NetFlow usage through watch and rate changes',async t=>{
  const {ordinary,frame}=directoryPresence(),quota=Promise.withResolvers();
  const initial={...ordinary,used_bytes:1200};
  const {main,render,calls}=fixture(t,{userData:()=>frame(initial),quotaData:()=>quota.promise});
  await render('/users?status=online');
  const row=main.all('tbody')[0].children[0];
  assert.ok(row.all('td').some(cell=>cell.textContent===(1.2).toLocaleString()+' KB'));
  const selected=row.all('input').find(input=>input['aria-label']==='Select synthetic-user');
  const watch=row.all('input').find(input=>input['aria-label']==='Watch traffic for synthetic-user');
  selected.checked=true;selected.emit('change');
  quota.resolve(quotaFrame([{id:ordinary.id,used_bytes:1500000,bypass_bytes:430}]));
  await setImmediate();
  const cell=row.all('span').find(node=>node.textContent===(1.5).toLocaleString()+' MB');
  assert.ok(cell);
  assert.equal(cell.title,(1500000).toLocaleString()+' chargeable bytes today · 430 free bytes');
  watch.checked=true;watch.emit('change');await setImmediate();
  assert.equal(main.all('tbody')[0].children[0],row);
  assert.ok(row.all('span').includes(cell));
  assert.ok(row.all('input').includes(selected)&&selected.checked);
  assert.ok(row.all('input').includes(watch)&&watch.checked);
  assert.equal(calls.filter(c=>c.path.endsWith('/directory')).length,1);
  assert.equal(calls.filter(c=>c.path.endsWith('/quota-usage')).length,1);
  assert.equal(calls.filter(c=>c.path.endsWith('/online-traffic')).length,2);
});

test('Preferences saves the selected FUP target, restores base, and renames the dashboard in place',async t=>{
  const quota='daily-quota-fup',brand='dashboard-name',writes=[];
  const sections=[{section:quota,title:'Daily quota FUP calculation',revision:3,values:{level:0},available_levels:[1,2,7]},
    {section:brand,title:'Dashboard name & logo',revision:0,values:{name:'Nexus RADIUS'}}];
  const schema={[quota]:{fields:{level:{type:'integer'}}},[brand]:{fields:{name:{type:'string',max:64}}}};
  const {main,render,alerts}=fixture(t,{preferences:(path,method,body)=>{
    if(method==='GET')return {sections,schema};
    writes.push({path,method,body});
    return {...sections.find(s=>path.endsWith('/'+s.section)),values:body.values,revision:body.revision+1};
  }});
  document.documentElement={dataset:{}};
  await render('/settings/preferences?tab='+quota);
  assert.deepEqual(main.all('option').map(n=>n.textContent),['Base quota (default)','FUP 1','FUP 2','FUP 7']);
  for(const value of ['2','0']){
    main.all('select')[0].value=value;
    main.all('form')[0].requestSubmit();await setImmediate();
    assert.equal(String(main.all('select')[0].value),value);
  }
  main.button('Dashboard name & logo').click();await setImmediate();
  assert.equal(main.all('input')[0].value,'Nexus RADIUS');
  main.all('input')[0].value='Fiber & City';
  main.all('form')[0].requestSubmit();await setImmediate();
  assert.equal(document.title,'Fiber & City · Network operations');
  assert.equal(document.documentElement.dataset.dashboardName,'Fiber & City');
  assert.deepEqual(writes,[[quota,3,{level:2}],[quota,4,{level:0}],[brand,0,{name:'Fiber & City'}]].map(
    ([slug,revision,values])=>({path:'/reference/settings/preferences/'+slug,method:'PATCH',body:{revision,values}})));
  assert.equal(alerts.length,3);
});

test('Company logo preview is local until Save, preserves aspect ratio, and can be removed',async t=>{
  const route='/settings/preferences/dashboard-name',writes=[],draws=[];
  const section={section:'dashboard-name',title:'Dashboard name & logo',revision:0,values:{name:'Fiber'}};
  const image='data:image/png;base64,iVBORw0KGgoAAA==';
  const {main,render}=fixture(t,{preferences:(path,method,body)=>{
    if(method==='GET')return {sections:[section],schema:{'dashboard-name':{fields:{name:{type:'string'},logo:{type:'dashboard_logo'}}}}};
    writes.push({path,method,body});
    return {...section,revision:body.revision+1,values:{name:body.values.name,...(body.values.logo?{logo:image}:{})}};
  }});
  const previous=Object.getOwnPropertyDescriptor(globalThis,'createImageBitmap');
  let closed=0;
  Object.defineProperty(globalThis,'createImageBitmap',{configurable:true,value:async()=>({width:480,height:120,close(){closed++;}})});
  t.after(()=>previous?Object.defineProperty(globalThis,'createImageBitmap',previous):delete globalThis.createImageBitmap);
  document.documentElement={dataset:{}};
  const original=document.createElement;
  document.createElement=tag=>tag!=='canvas'?original(tag):{
    getContext:()=>({drawImage:(_,x,y,w,h)=>draws.push([x,y,w,h]),getImageData:(x,y,w,h)=>({data:new Uint8ClampedArray(w*h*4).fill(126)})}),
    toDataURL:()=>image
  };
  await render('/settings/preferences?tab=dashboard-name');
  const choose=async file=>{
    const field=main.all('input').find(c=>c.type==='file');
    field.files=[file];await field.emit('change');
  };
  await choose(new Blob(['<svg/>'],{type:'image/png'}));assert.match(main.textContent,/Choose a PNG/);
  await choose({size:5*1024*1024+1});assert.match(main.textContent,/up to 5 MB/);
  assert.equal(main.all('img').length,0);
  await choose(new Blob([new Uint8Array([137,80,78,71,13,10,26,10])]));
  assert.deepEqual(draws,[[0,0,192,48]]);
  assert.equal(closed,1);
  assert.equal(main.all('img')[0].src,image);
  assert.equal(writes.length,0);
  main.all('input')[0].value='New Fiber';
  main.all('form')[0].requestSubmit();await setImmediate();
  assert.deepEqual(writes,[{path:'/reference'+route,method:'PATCH',body:{revision:0,values:{name:'New Fiber',
    logo:{width:192,height:48,rgba:Buffer.alloc(192*48*4,126).toString('base64')}}}}]);
  assert.equal(document.documentElement.dataset.dashboardLogo,image);
  main.button('Remove logo').click();
  assert.equal(main.all('img').length,0);
  assert.equal(document.documentElement.dataset.dashboardLogo,image);
  main.all('form')[0].requestSubmit();await setImmediate();
  assert.deepEqual(writes[1].body,{revision:1,values:{name:'New Fiber',logo:null}});
  assert.equal(document.documentElement.dataset.dashboardLogo,'');
});

test('The Users percentage refreshes for a changed FUP level even if usage never changes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {ordinary}=directoryPresence();
  const row={...ordinary,used_bytes:9000000000,quota_bytes:6000000000,bypass_bytes:0};
  const target={display_fup_level:2,display_quota_bytes:12000000000};
  let display=target;
  const {main,render}=fixture(t,{userData:()=>({items:[{...row}]}),quotaData:()=>quotaFrame([{...row,...display}])});
  await render('/users');
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{innerWidth:920,innerHeight:600,addEventListener(){},removeEventListener(){}}});
  t.after(()=>descriptor?Object.defineProperty(globalThis,'window',descriptor):delete globalThis.window);
  const box=()=>({left:350,right:400,top:60,bottom:200,width:50,height:140});
  Object.defineProperty(Element.prototype,'getBoundingClientRect',{configurable:true,value:box});
  t.after(()=>delete Element.prototype.getBoundingClientRect);
  function check(percent,allowance){
    const meter=main.all('a').find(a=>a.className==='qc-link');
    assert.ok(meter.textContent.includes(percent));
    assert.deepEqual(meter.children.map(c=>c.className.split(' ')[0]),['qc-value','qc-percent','qc-meter']);
    assert.deepEqual(meter.children.slice(0,2).map(c=>c.textContent),['9 GB',percent]);
    assert.equal(meter.all('i')[0].style.width,percent==='75%'?'75%':'100%');
    assert.equal(meter.all('small').length,0);
    assert.ok(meter['aria-label'].includes('Daily quota · '+percent+' · '+allowance));
    meter.emit('pointerenter');
    const tip=meter.all('span').find(node=>node.role==='tooltip');
    assert.ok(tip.textContent.includes('Daily quota'+percent+allowance));
    assert.match(tip.textContent,/Total.*Free.*Counted.*Bypass/);
    assert.doesNotMatch(meter.textContent+' '+meter['aria-label'],/FUP|→|base|target/i);
    meter.emit('pointerleave');
  }
  check('75%','9 GB of 12 GB counted');
  display={...target,display_quota_bytes:null};
  t.mock.timers.tick(20000);await setImmediate();
  check('150%','9 GB of 6 GB counted');
  display={};
  t.mock.timers.tick(20000);await setImmediate();
  check('150%','9 GB of 6 GB counted');
});

test('Used Bytes refreshes without rates, respects a reset, shows missing NetFlow and stops when hidden',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {ordinary}=directoryPresence();
  const collector={last_seen:null,accepted_batches:0,rejected_batches:0,unmapped_records:0,ambiguous_records:0,rejected_records:0};
  let reads=0;
  const {main,render,calls}=fixture(t,{userData:()=>({items:[{...ordinary,used_bytes:10}]}),quotaData:()=>
    quotaFrame([{id:ordinary.id,used_bytes:reads++?0:325,bypass_bytes:20}],reads===1?collector:undefined)});
  await render('/users');
  const row=main.all('tbody')[0].children[0];
  assert.ok(row.all('td').some(cell=>cell.textContent==='325 B'));
  assert.match(main.textContent,/NetFlow/);
  t.mock.timers.tick(20000);await setImmediate();
  assert.equal(reads,2);
  assert.ok(row.all('td').some(cell=>cell.textContent==='0 B'));
  assert.doesNotMatch(main.textContent,/NetFlow/);
  const input=main.querySelector('.rf-column-options-list').all('label').find(n=>n.textContent==='Used Bytes').all('input')[0];
  input.checked=false;await input.emit('change');
  t.mock.timers.tick(40000);await setImmediate();
  assert.equal(reads,2);
  input.checked=true;await input.emit('change');await setImmediate();
  assert.equal(reads,3);
  await render('/users/archived');
  t.mock.timers.tick(40000);await setImmediate();
  assert.equal(reads,3);
  assert.ok(!calls.some(c=>c.path.endsWith('/online-traffic')));
});

test('Used Bytes links to four vertical quota candles per daily reading, navigable by date',async t=>{
  const {ordinary}=directoryPresence();
  const item={id:'sub1',used_bytes:1350,bypass_bytes:650,quota_bytes:3000,free_time_bytes:500,network_bypass_bytes:150};
  const daily=Array.from({length:15},(_,i)=>({day:'2030-01-'+String(i+1).padStart(2,'0'),
    quota_bytes:i===14?3000:undefined,
    chargeable_bytes:1350,bypass_bytes:650,free_time_bytes:500,network_bypass_bytes:150}));
  const {main,render}=fixture(t,{userData:()=>({items:[{...ordinary,...item}]}),quotaData:()=>quotaFrame([item]),
    profileData:()=>({user:{id:'sub1',username:'test-user'},tabs:{quota:{daily,monthly:[]}}})});
  await render('/users');await setImmediate();
  const meter=main.all('a').find(a=>a.className==='qc-link');
  assert.equal(meter.href,'#ref/users/edit/sub1?tab=quota');
  assert.match(meter.textContent,/45%/);
  assert.match(meter['aria-label'],/Free 500 bytes.*Counted.*Bypass 150 bytes/);
  assert.equal(meter.all('i')[0].style.width,'45%');
  await render('/users/edit/sub1?tab=quota');await setImmediate();
  const bars=()=>main.all('button').filter(btn=>btn.className==='qc-bar');
  assert.equal(bars().length,14);
  assert.deepEqual(bars()[0].all('i').map(c=>c.className),['qc-stick qc-total','qc-stick qc-free','qc-stick qc-charged','qc-stick qc-bypass']);
  assert.deepEqual(bars()[0].all('i').map(c=>c.style.height),['100%','25%','67.5%','7.5%']);
  assert.equal(bars().at(-1)['aria-pressed'],'true');
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{innerWidth:920,innerHeight:600,addEventListener(){},removeEventListener(){}}});
  t.after(()=>descriptor?Object.defineProperty(globalThis,'window',descriptor):delete globalThis.window);
  const box=()=>({left:350,right:400,top:60,bottom:200,width:50,height:140});
  Object.defineProperty(Element.prototype,'getBoundingClientRect',{configurable:true,value:box});
  t.after(()=>delete Element.prototype.getBoundingClientRect);
  const tip=()=>main.all('span').find(node=>node.role==='tooltip');
  bars().at(-1).emit('pointerenter');
  assert.match(tip().textContent,/15\/01\/2030.*45%.*Total.*Free500 B.*Counted.*Bypass150 B/);
  bars()[0].emit('focus');assert.equal(bars()[0]['aria-pressed'],'true');
  assert.match(tip().textContent,/02\/01\/2030/);assert.doesNotMatch(tip().textContent,/%/);
  bars()[0].events.keydown({key:'Escape'});assert.equal(tip(),undefined);
  const totalCell=main.all('span').find(el=>el.classList.contains('qc-hint'));
  totalCell.emit('pointerenter');assert.match(tip().textContent,/Total.*Free500 B.*Counted.*Bypass150 B/);
  totalCell.emit('pointerleave');assert.equal(tip(),undefined);
  main.button('‹').click();assert.equal(bars().length,1);
  main.button('Latest').click();assert.equal(bars().length,14);
  main.button('Monthly').click();await setImmediate();assert.equal(bars().length,0);
});

test('subscriber Overview displays small measurements and Quota rereads daily and monthly totals on entry',async t=>{
  let value=220;
  const {main,render,calls}=fixture(t,{profileData:()=>({
    user:{id:'sub1',username:'test-user',used_bytes:value,bypass_bytes:4000,quota_bytes:1e9},
    tabs:{overview:{sessions:[],invoices:{pending:0,paid:0}},quota:{
      daily:[{day:'2030-01-10',chargeable_bytes:value}],monthly:[{month:'2030-01',chargeable_bytes:value}]}}
  })});
  await render('/users/edit/sub1?tab=overview');
  assert.ok(main.all('dd').some(node=>node.textContent==='220 B'));
  assert.ok(main.all('dd').some(node=>node.textContent==='4 KB'));
  value=321;main.button('Quota').click();await setImmediate();
  assert.ok(main.all('td').some(cell=>cell.textContent==='321 B'));
  value=678;main.button('Monthly').click();await setImmediate();
  assert.ok(main.all('td').some(cell=>cell.textContent==='678 B'));
  assert.equal(calls.filter(c=>c.path.endsWith('/sub1/quota')).length,2);
  value=964;main.button('Overview').click();await setImmediate();
  assert.ok(main.all('dd').some(node=>node.textContent==='964 B'));
  assert.equal(calls.filter(c=>c.path.endsWith('/sub1/overview')).length,1);
});

test('Uptime ticks in place on List Users without rate columns or extra requests and stops when hidden',async t=>{
  const {ordinary,frame}=directoryPresence();
  const user={...ordinary,uptime_seconds:3599,uptime_valid_for_ms:180000};
  const {main,render,calls}=fixture(t,{userData:()=>frame(user)});
  let time=100,start=0;
  t.mock.method(performance,'now',()=>time);
  const timers=new Map();
  t.mock.method(globalThis,'setInterval',(fn,ms)=>{assert.equal(ms,1000);timers.set(++start,fn);return start;});
  t.mock.method(globalThis,'clearInterval',id=>timers.delete(id));
  await render('/users');
  const columns=main.querySelector('.rf-column-options-list');
  const input=columns.all('label').find(n=>n.textContent==='Uptime').all('input')[0];
  input.checked=true;await input.emit('change');await setImmediate();
  const node=main.all('span').find(n=>n.textContent==='00:59:59');
  assert.ok(node);
  assert.equal(timers.size,1);
  assert.equal(calls.at(-1).query.watch,'');
  const count=calls.length;
  time+=1000;
  for(const fn of timers.values())fn();
  assert.equal(node.textContent,'01:00:00');
  assert.ok(main.all('span').includes(node));
  assert.equal(calls.length,count);
  input.checked=false;await input.emit('change');
  assert.equal(timers.size,0);
});

test('the compact subscriber toolbar keeps filters, row selection, downloads and traffic controls together',async t=>{
  const {ordinary,frame}=directoryPresence();
  const {main,render,routes}=fixture(t,{userData:()=>frame(ordinary)});
  await render('/users?status=online&line_type=fiber');
  const tools=main.querySelector('.rf-user-tools'),filters=tools.all('form')[0];
  const columns=tools.button('Columns'),selection=tools.querySelector('.us-selection');
  const download=tools.button('Download selected'),watch=tools.querySelector('.rf-user-watch');
  const searchHost=tools.querySelector('.rf-user-search'),search=searchHost.querySelector('input');
  assert.deepEqual(tools.children,[searchHost,filters,columns,selection,download,watch]);
  assert.equal(search.placeholder,'Search users');
  assert.equal(main.querySelector('.rf-user-list').querySelector('.rf-table-toolbar'),undefined);
  search.value='no such username';search.emit('input');
  assert.equal(searchHost.button('Select all matching (0)').disabled,true);
  search.value='Synthetic-User';search.emit('input');
  assert.ok(searchHost.button('Select all matching (1)'));
  assert.deepEqual(filters.all('select').map(c=>[c.name,c.value]),[['status','online'],['line_type','fiber']]);
  assert.equal(main.querySelector('.rf-user-list').all('tbody').length,1);
  assert.equal(watch.hidden,false);
  assert.equal(watch.style.flexWrap,'nowrap');
  const interval=watch.all('select')[0];
  assert.equal(interval['aria-label'],'Live traffic refresh interval');
  assert.deepEqual(interval.options.map(o=>o.value),['1','2','3']);
  const check=label=>main.all('input').find(c=>c['aria-label']===label);
  const select=check('Select synthetic-user'),live=check('Watch traffic for synthetic-user');
  select.checked=true;select.emit('change');
  assert.equal(selection.button('Actions').disabled,false);
  assert.equal(download.disabled,false);
  assert.match(watch.textContent,/0 watching/);
  live.checked=true;live.emit('change');await setImmediate();
  assert.match(watch.textContent,/1 watching/);
  watch.button('Clear').click();await setImmediate();
  assert.match(watch.textContent,/0 watching/);
  assert.equal(select.checked,true);
  assert.deepEqual(routes,[]);
  const choices=main.querySelector('.rf-column-options-list');
  assert.ok(main.all('th').some(cell=>cell.textContent.includes('Actions')));
  assert.ok(main.all('button').some(b=>b['aria-label']==='Actions for synthetic-user'));
  assert.ok(main.all('button').some(b=>b['aria-label']==='Renew synthetic-user'));
  assert.equal(columns['aria-controls'],choices.id);
  assert.equal(choices.hidden,true);
  columns.click();
  assert.equal(columns['aria-expanded'],'true');
  const toggle=async(label,enabled)=>{
    const input=choices.all('label').find(n=>n.textContent===label).all('input')[0];
    input.checked=enabled;await input.emit('change');
  };
  await toggle('Download',false);await toggle('Upload',false);
  assert.equal(watch.hidden,true);
  assert.equal(searchHost.querySelector('input').value,'Synthetic-User');
  assert.equal(main.all('input').filter(e=>e.placeholder==='Search users').length,1);
  await toggle('Download',true);
  assert.equal(main.querySelector('.rf-user-watch'),watch);
  assert.equal(watch.hidden,false);
  assert.equal(check('Select synthetic-user').checked,true);
  columns.click();
  assert.equal(choices.hidden,true);
  filters.controls.get('status').value='offline';filters.emit('change');
  assert.deepEqual(routes,['/users?status=offline&line_type=fiber']);
});

test('Users combines both network identifiers in one searchable column and handles missing addresses',async t=>{
  const {ordinary,frame}=directoryPresence();
  const first={...ordinary,framed_ip:'192.0.2.6',mac_address:'00:01:12:AA:BB:CF'};
  const second={...ordinary,id:'session2',username:'next-user',framed_ip:null,mac_address:'00:01:12:AA:BB:CD'};
  const {main,render}=fixture(t,{userData:()=>frame(first,second)});
  await render('/users');
  const labels=main.all('thead')[0].children[0].children.map(th=>th.textContent);
  assert.deepEqual(labels.filter(label=>/IP|MAC/i.test(label)),['IP / MAC']);
  const addresses=()=>main.all('tbody')[0].children.map(row=>row.children[labels.indexOf('IP / MAC')].all('span').slice(1).map(el=>el.textContent));
  assert.deepEqual(addresses(),[['—',second.mac_address],[first.framed_ip,first.mac_address]]);
  const field=label=>main.all('input').find(i=>i['aria-label']===label);
  const filter=field('Filter IP / MAC'),search=field('Search users');
  filter.value='bb:cd';filter.emit('input');
  assert.deepEqual(addresses(),[['—',second.mac_address]]);
  filter.value='192.0.2.6';filter.emit('input');
  assert.deepEqual(addresses(),[[first.framed_ip,first.mac_address]]);
  filter.value='';filter.emit('input');
  search.value='12:aa:bb:cf';search.emit('input');
  assert.deepEqual(addresses(),[[first.framed_ip,first.mac_address]]);
});

test('Users keeps chosen columns, restores admin details and moves Live with the first visible rate',async t=>{
  const {ordinary}=directoryPresence();
  const local=new Map(),old=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{localStorage:{
    getItem:key=>local.get(key)??null,setItem:(key,value)=>local.set(key,value),removeItem:key=>local.delete(key)
  }}});
  t.after(()=>old?Object.defineProperty(globalThis,'window',old):delete globalThis.window);
  const {main,render,calls}=fixture(t,{userData:path=>({items:[{...ordinary,revision:1,name:'Example',
    ...(path.endsWith('/export')?{email:'demo@example.test'}:{})}]})});
  const headers=()=>main.all('thead')[0].children[0].children;
  const names=()=>headers().map(h=>h.textContent);
  const choice=label=>main.querySelector('.rf-column-options-list').all('label').find(c=>c.textContent===label).all('input')[0];
  const toggle=async(label,on)=>{const c=choice(label);c.checked=on;await c.emit('change');await setImmediate();};
  const details=()=>calls.filter(c=>c.path==='/reference/users/export').length;
  await render('/users');
  const original=names();
  assert.equal(details(),0);
  main.button('Columns').click();
  assert.equal(choice('User').disabled,true);
  assert.equal(choice('Actions').disabled,true);
  await toggle('Mobile',false);
  await toggle('Email',true);
  assert.equal(details(),1);
  const move=key=>main.all('button').find(b=>b['aria-label']==='Move '+key).click();
  const table=main.all('table')[0];
  const selected=main.all('input').find(input=>input['aria-label']==='Select synthetic-user');
  selected.checked=true;selected.emit('change');
  move('User right');
  assert.deepEqual(names().slice(1,3),['Customer','User']);
  const actions=headers().find(h=>h.textContent==='Actions');
  assert.ok(headers().every(h=>!h.draggable&&!h.events.dragstart&&!h.events.drop));
  assert.doesNotMatch(main.textContent,/Drag table headings/);
  const arranged=names();
  actions.emit('dragstart');
  headers().find(h=>h.textContent==='Customer').emit('drop');
  assert.deepEqual(names(),arranged);
  assert.equal(main.all('table')[0],table);
  assert.equal(selected.checked,true);
  assert.deepEqual(names().slice(1,4),['Customer','User','Service']);
  const expected=names();
  assert.equal(expected.includes('Mobile'),false);
  assert.ok(![...local.values()].join('').includes('demo@example.test'));
  await render('/users');
  assert.deepEqual(names(),expected);
  assert.equal(details(),2);
  assert.equal(main.all('tbody')[0].children[0].children[names().indexOf('Email')].textContent,'demo@example.test');
  assert.equal(choice('Email').checked,true);
  assert.equal(choice('Mobile').checked,false);
  await render('/users?status=online');
  main.button('Columns').click();
  move('Download left');
  assert.deepEqual(names().slice(5,10),['Reseller','Live','Download','Online','Upload']);
  await render('/users?status=online');
  assert.deepEqual(names().slice(5,10),['Reseller','Live','Download','Online','Upload']);
  await render('/users');
  assert.deepEqual(names(),expected);
  main.button('Columns').click();
  main.button('Reset layout').click();
  assert.deepEqual(names(),original);
  await render('/users');
  assert.deepEqual(names(),original);
  assert.equal(details(),3);
});

function pingReading(sequence,source='nas_api',latency=10,changes={}){
  const ok=latency!==null;
  return {subscriber_id:'session1',session_id:'connection1',source,target:'192.0.2.17',address_family:'IPv4',
    observed_at:new Date(Date.UTC(2030,0,10,18,0,sequence)).toISOString(),completed:true,timed_out:false,
    output_truncated:false,reachable:ok,packets:{transmitted:1,received:Number(ok),loss_percent:ok?0:100},
    rtt_ms:ok?{avg:latency,min:latency,max:latency,mdev:0}:null,raw:'private-ping-output',...changes};
}

async function subscriberActions(main,body,user){
  for(const name of ['Ping','Torch']){
    assert.equal(main.button(name),undefined,name+' belongs only in the Actions popup');
    assert.ok(!main.all('button').some(b=>b['aria-label']?.startsWith(name+' for ')));
  }
  const actions=main.all('button').find(b=>b['aria-label']==='Actions for '+user.username);
  assert.ok(actions);
  actions.click();await setImmediate();
  const menu=body.querySelector('dialog');
  assert.ok(menu?.open&&menu.textContent.includes(user.username));
  return menu;
}

function actionArtwork(grid){
  const icons=new Map();
  const tones=new Set();
  for(const control of grid.all('button')){
    const label=control.textContent,icon=control.firstElementChild;
    assert.equal(control.all('svg').length,1,label);
    assert.equal(icon.tag,'svg',label);
    assert.equal(icon['aria-hidden'],'true');
    assert.equal(icon.focusable,'false');
    assert.equal(icon.stroke,'currentColor');
    const tone=icon['data-tone'];
    assert.match(tone,/^(blue|teal|green|violet|orange|pink|red)$/);
    if(['Disconnect','Suspend','Delete','Stop Connection'].includes(label))assert.equal(tone,'red');
    if(['Renew','Activate','Restore'].includes(label))assert.equal(tone,'green');
    tones.add(tone);
    assert.equal(control.all('span')[0].textContent,label);
    const path=icon.querySelector('path').d;
    assert.match(path,/^M[0-9]/);
    icons.set(label,path);
  }
  assert.equal(new Set(icons.values()).size,grid.all('button').length);
  assert.ok(tones.size>=4);
  return icons;
}

for(const role of ['admin','reseller']){
  test('Users Actions keeps distinct, decorative icons and scoped shared controls for '+role,async t=>{
    const {ordinary,frame}=directoryPresence(),other={...ordinary,id:'session4',username:'another-user'};
    const {main,body,render}=fixture(t,{actor:{role,navigation_permissions:['view_users','view_sessions_users','view_transactions']},userData:()=>frame(ordinary,other)});
    await render('/users?status=online');
    const single=await subscriberActions(main,body,ordinary);
    const icons=actionArtwork(single.querySelector('.rf-action-grid'));
    for(const name of ['Edit','Wallet','Ping','Torch','Change Service','Delete'])assert.ok(icons.has(name));
    assert.equal(Boolean(single.button('Reset FUP').disabled),role!=='admin');
    assert.ok(single.button('Cancel Refill').disabled);
    single.close();
    for(const user of [ordinary,other]){
      const select=main.all('input').find(input=>input['aria-label']==='Select '+user.username);
      select.checked=true;select.emit('change');
    }
    main.querySelector('.us-selection').button('Actions').click();
    const shared=body.querySelector('dialog');
    const group=actionArtwork(shared.querySelector('.us-menu'));
    assert.deepEqual([...group.keys()],['Activate','Suspend','Disconnect','Reset MAC',
      ...(role==='admin'?['Reset daily FUP','Reset monthly FUP','Add days']:[]),'Change Bulk']);
    assert.equal(group.get('Reset MAC'),icons.get('Reset Mac'));
    if(role==='admin')assert.equal(group.get('Reset daily FUP'),icons.get('Reset FUP'));
    shared.button('Activate').click();
    assert.ok(shared.button('Confirm activate'));
    shared.button('Back').click();
    assert.deepEqual(actionArtwork(shared.querySelector('.us-menu')),group);
    shared.close();
  });
}

test('priced quota resets and Restore retain their action artwork',async t=>{
  const user={id:'sub1',username:'archived-user',status:'suspended',archived_at:'2030-01-01T00:00:00Z'};
  const {main,body,render}=fixture(t,{userData:()=>({items:[user]}),profileData:()=>({user,tabs:{refills:[]},
    controls:{daily_reset_charge:{amount_cents:150,currency:'USD',can_reset:true}}})});
  await render('/users/archived');
  const menu=await subscriberActions(main,body,user);
  const icons=actionArtwork(menu.querySelector('.rf-action-grid'));
  assert.ok(icons.has('Restore'));
  assert.ok([...icons.keys()].some(label=>label.startsWith('Reset FUP · ')&&label.includes('1.50')));
  menu.close();
});

async function diagnosticThroughActions(main,body,user,name,beforeStart=()=>{}){
  const menu=await subscriberActions(main,body,user);
  const choices=menu.querySelector('.rf-action-grid').all('button').map(b=>b.textContent);
  assert.deepEqual(choices.slice(0,2),['Ping','Torch']);
  assert.deepEqual(choices.filter(label=>label==='Ping'||label==='Torch'),['Ping','Torch']);
  beforeStart();
  menu.button(name).click();await setImmediate();
  assert.equal(menu.open,false);
  const panel=body.querySelector('dialog');
  assert.ok(panel?.open&&panel.textContent.includes(name+' '+user.username));
  return panel;
}

async function pingDirectory(t,ping,actor={role:'admin'}){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-10T18:00:00Z')});
  const {ordinary,frame}=directoryPresence(),second={...ordinary,id:'session4',username:'another-user'};
  const third={...ordinary,id:'session5',username:'third-user'};
  const requests=[];
  const {main,body,render}=fixture(t,{actor,userData:()=>frame(ordinary,second,third),ping:request=>{
    requests.push(request);
    return ping(requests.length);
  }});
  const advance=async ms=>{t.mock.timers.tick(ms);await setImmediate();};
  await render('/users?status=online');
  const open=()=>diagnosticThroughActions(main,body,ordinary,'Ping',()=>{
    assert.deepEqual(requests,[],'opening the Actions popup must not start Ping');
  });
  return {main,requests,advance,open};
}

for(const source of ['nas_api','radius']){
  test('Actions → Ping starts one live Ping for the chosen subscriber and pins '+source+' across updates',async t=>{
    const {main,requests,advance,open}=await pingDirectory(t,i=>pingReading(i,source,[10,null,30][i-1]));
    const selection=name=>main.all('input').find(n=>n['aria-label']==='Select '+name);
    for(const name of ['another-user','third-user']){
      const box=selection(name);
      box.checked=true;box.emit('change');
    }
    await advance(3000);
    assert.deepEqual(requests,[],'loading or selecting subscribers must not run a diagnostic');
    const panel=await open();
    const initial={path:'/reference/users/session1/actions/ping',method:'POST',body:{live:true},query:{}};
    const repeat={...initial,body:{live:true,expected_session_id:'connection1',expected_source:source}};
    assert.deepEqual(requests,[initial]);
    const interval=panel.all('input').find(n=>n['aria-label']==='Ping refresh interval in seconds');
    assert.equal(interval.value,'1');
    assert.ok(!panel.button('Stop Ping').disabled);
    await setImmediate();
    assert.match(panel.textContent,/192\.0\.2\.17/);
    await advance(999);assert.equal(requests.length,1);
    await advance(1);assert.deepEqual(requests,[initial,repeat]);
    assert.match(panel.textContent,/No reply/i);
    assert.match(panel.textContent,/50(?:\.0+)?\s*%/);
    interval.value='3';interval.emit('change');
    await advance(2999);assert.equal(requests.length,2);
    await advance(1);assert.deepEqual(requests,[initial,repeat,repeat]);
    assert.match(panel.textContent,/20(?:\.0+)?\s*ms/);
    assert.doesNotMatch(panel.textContent,/private-ping-output/);
    panel.close();await advance(7000);
    assert.equal(requests.length,3);
    assert.match(main.querySelector('.us-selection').textContent,/2 users selected/);
    assert.ok(selection('another-user').checked&&selection('third-user').checked);
    assert.ok(!selection('synthetic-user').checked);
  });
}

test('Stop Ping cancels refresh, discards a late sample and restarts with a fresh scope',async t=>{
  const pending=Promise.withResolvers();
  const {requests,advance,open}=await pingDirectory(t,i=>i===1?pending.promise:pingReading(i));
  const panel=await open();
  await advance(6000);
  assert.equal(requests.length,1);
  assert.ok(!panel.button('Stop Ping').disabled);
  panel.button('Stop Ping').click();
  pending.resolve(pingReading(1));await setImmediate();
  await advance(6000);
  assert.equal(requests.length,1);
  assert.doesNotMatch(panel.textContent,/192\.0\.2\.17|private-ping-output/);
  assert.ok(!panel.button('Run Ping').disabled);
  panel.button('Run Ping').click();await setImmediate();
  assert.deepEqual(requests.map(r=>r.body),[{live:true},{live:true}]);
  assert.match(panel.textContent,/192\.0\.2\.17/);
  panel.close();
});

test('An unverified first Ping waits for manual retry and hides the transport error',async t=>{
  const {requests,advance,open}=await pingDirectory(t,i=>{
    if(i===1)throw Object.assign(Error('private-transport-output'),{status:409});
    return pingReading(i);
  });
  const panel=await open();
  await advance(7000);
  assert.equal(requests.length,1);
  assert.doesNotMatch(panel.textContent,/private-transport-output/);
  assert.ok(!panel.button('Run Ping').disabled);
  panel.button('Run Ping').click();await setImmediate();
  assert.deepEqual(requests.map(r=>r.body),[{live:true},{live:true}]);
  assert.ok(!panel.button('Stop Ping').disabled);
  panel.close();
});

test('A changed session stops Ping and requires a manual restart, without showing the other session',async t=>{
  const {requests,advance,open}=await pingDirectory(t,i=>i===2
    ?pingReading(i,'radius',18,{session_id:'other',target:'192.0.2.80'}):pingReading(i,'radius'),{role:'reseller',navigation_permissions:['view_users','view_sessions_users']});
  const panel=await open();
  await advance(1000);await advance(5000);
  assert.equal(requests.length,2);
  assert.doesNotMatch(panel.textContent,/192\.0\.2\.80|private-ping-output/);
  assert.ok(!panel.button('Run Ping').disabled);
  panel.button('Run Ping').click();await setImmediate();
  assert.deepEqual(requests[2].body,{live:true});
  assert.ok(!panel.button('Stop Ping').disabled);
  panel.close();
});

function torchSample(subscriber_id,session_id,target,sequence=1){
  return {subscriber_id,session_id,target,source:'nas_api',at:new Date(Date.UTC(2030,0,10,18,0,6*sequence)).toISOString(),
    flows:[{src:target,dst:'198.51.100.'+sequence,protocol:'TCP',src_port:1234,dst_port:443,upload_bps:4000,download_bps:0,packets:1}],
    packets:1,sample_seconds:1,packet_limit:512,limited:false};
}

async function openTorchInterval(t,{id='operator-a',localStore,torch,torchRates}){
  const {ordinary,frame}=directoryPresence();
  const {main,body,render}=fixture(t,{actor:{id,role:'admin'},localStore,userData:()=>frame(ordinary),torch,torchRates});
  await render('/users?status=online');
  const panel=await diagnosticThroughActions(main,body,ordinary,'Torch');
  const interval=panel.all('input').find(i=>i['aria-label']==='Torch refresh interval in seconds');
  assert.ok(interval,'Torch offers a refresh interval in seconds');
  return {panel,interval};
}

test('Pulse Torch samples one second apart from the start and applies a new interval while live',async t=>{
  const epoch=Date.parse('2030-01-10T18:00:00Z'),starts=[],first=Promise.withResolvers();
  t.mock.timers.enable({apis:['Date','setTimeout'],now:epoch});
  const advance=async ms=>{t.mock.timers.tick(ms);await setImmediate();};
  const {panel,interval}=await openTorchInterval(t,{torch:async ()=>{
    starts.push(Date.now()-epoch);
    if(starts.length===1)await first.promise;
    return torchSample('session1','current','192.0.2.17',starts.length);
  }});
  assert.deepEqual([interval.type,interval.min,interval.max,interval.step,interval.value],['number','1','60','1','1']);
  assert.deepEqual(starts,[0]);
  assert.ok(!panel.button('Stop Torch').disabled);
  await advance(350);
  first.resolve();await setImmediate();
  await advance(649);
  assert.deepEqual(starts,[0]);
  await advance(1);
  assert.deepEqual(starts,[0,1000]);
  assert.ok(!interval.disabled);
  interval.value='3';interval.emit('change');
  await advance(2999);
  assert.deepEqual(starts,[0,1000]);
  await advance(1);
  assert.deepEqual(starts,[0,1000,4000]);
  panel.button('Stop Torch').click();await advance(6000);
  assert.deepEqual(starts,[0,1000,4000]);
  panel.close();
});

test('Pulse Torch remembers the interval in the browser separately for each operator',async t=>{
  const localStore=new Map();
  for(const [id,expected,change] of [['operator-a','1','4'],['operator-b','1'],['operator-a','4']]){
    await t.test(id+' opens with a '+expected+' s interval',async t=>{
      const requests=[];
      const {panel,interval}=await openTorchInterval(t,{id,localStore,torch:request=>{
        requests.push(request);
        return torchSample('session1','current','192.0.2.17');
      }});
      assert.equal(interval.value,expected);
      if(change){interval.value=change;interval.emit('change');}
      assert.equal(requests.length,1);
      panel.close();
    });
  }
});

test('Pulse Torch keeps sampled flow totals out of interface rates and preserves sort and scroll on legacy responses',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-10T18:00:00Z')});
  const frames=[[[12,2],[3,10],[4,3]],[[4,20],[9,5],[3,9]]];
  let samples=0;
  const {panel}=await openTorchInterval(t,{torch:()=>{
    const rates=frames[samples],sample=torchSample('session1','current','192.0.2.17',++samples);
    const flows=rates.map(([down,up],index)=>({...sample.flows[0],dst:'198.51.100.'+(10*samples+index),
      download_bps:down*1e6,upload_bps:up*1e6}));
    return {...sample,flows,packets:flows.length};
  }});
  await setImmediate();
  const scroll=panel.querySelector('.pl-torch-scroll'),table=scroll.querySelector('table'),body=table.querySelector('tbody');
  assert.ok(table.classList.contains('torch-flows'));
  const totals=()=>panel.all('strong').map(node=>node.textContent);
  const destinations=()=>body.all('tr').map(row=>row.all('td')[1].textContent);
  const addresses=(...ids)=>ids.map(id=>'198.51.100.'+id+':443');
  assert.deepEqual(totals(),['—','—']);
  assert.match(panel.textContent,/12 Mbit\/s/);
  assert.deepEqual(destinations(),addresses(10,12,11));
  table.button('Upload').click();
  assert.deepEqual(destinations(),addresses(11,12,10));
  scroll.scrollTop=27;scroll.scrollLeft=18;
  t.mock.timers.tick(1000);await setImmediate();
  assert.equal(samples,2);
  assert.ok(panel.querySelector('.pl-torch-scroll')===scroll);
  assert.ok(scroll.querySelector('table')===table&&table.querySelector('tbody')===body);
  assert.deepEqual([scroll.scrollTop,scroll.scrollLeft],[27,18]);
  assert.deepEqual(totals(),['—','—']);
  assert.match(panel.textContent,/20 Mbit\/s/);
  assert.deepEqual(destinations(),addresses(20,22,21,11,12,10));
  assert.deepEqual(body.all('tr').map(row=>row.classList.contains('is-stale')),[false,false,false,true,true,true]);
  assert.deepEqual(body.all('tr').map(row=>row.all('td').at(-1).textContent),
    ['Now','Now','Now','Stale · 1s','Stale · 1s','Stale · 1s']);
  panel.close();
  assert.equal(body.all('tr').length,0);
});

test('Torch ticks once per second without extra captures, ages out stalled flows and immediately paints fresh data',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-10T18:00:00Z')});
  const advance=async ms=>{t.mock.timers.tick(ms);await setImmediate();};
  const slow=Promise.withResolvers(),sample=i=>torchSample('session1','current','192.0.2.17',i);
  let calls=0;
  const {panel}=await openTorchInterval(t,{torch:()=>++calls===1?sample(1):slow.promise});
  const body=panel.querySelector('tbody'),first=body.querySelector('tr');
  const age=()=>body.querySelector('tr').all('td').at(-1).textContent;
  assert.equal(age(),'Now');
  await advance(999);assert.equal(age(),'Now');
  panel.button('Last seen').click();
  await advance(1);assert.equal(age(),'1s ago');
  await advance(1000);assert.equal(age(),'2s ago');
  assert.equal(first.classList.contains('is-stale'),false);
  await advance(1000);assert.equal(age(),'Stale · 3s');
  assert.equal(first.classList.contains('is-stale'),true);
  assert.equal(body.querySelector('tr'),first);
  await advance(2999);assert.equal(age(),'Stale · 5s');
  await advance(1);assert.equal(body.all('tr').length,0);
  assert.match(panel.textContent,/Waiting for fresh flows/);
  assert.equal(calls,2);
  slow.resolve(sample(2));await setImmediate();
  assert.equal(age(),'Now');
  assert.equal(body.querySelector('tr').all('td')[1].textContent,'198.51.100.2:443');
  panel.close();
  await advance(10000);
  assert.equal(calls,2);
  assert.equal(body.all('tr').length,0);
});

test('Torch replaces a returning flow by endpoint pair and protocol and keeps at most 100 rows',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-10T18:00:00Z')});
  const sample=torchSample('session1','current','192.0.2.17');
  const flow=(src_port,protocol='TCP',packets=1)=>({...sample.flows[0],src_port,protocol,packets});
  const frames=[Array.from({length:100},(_,i)=>flow(100+i)),[flow(100,'TCP',3),flow(100,'UDP'),flow(200)],[flow(101,'TCP',4)]];
  const {panel}=await openTorchInterval(t,{torch:()=>{
    const flows=frames.shift();
    return {...sample,at:new Date().toISOString(),flows,packets:flows.reduce((sum,f)=>sum+f.packets,0)};
  }});
  const body=panel.querySelector('tbody'),rows=()=>body.all('tr').map(r=>r.all('td').map(td=>td.textContent));
  assert.equal(rows().length,100);
  t.mock.timers.tick(1000);await setImmediate();
  assert.equal(rows().length,100);
  assert.deepEqual(rows().filter(r=>r[0]==='192.0.2.17:100').map(r=>[r[2],r[5],r[6]]),
    [['TCP','3','Now'],['UDP','1','Now']]);
  assert.equal(rows()[2][0],'192.0.2.17:200');
  t.mock.timers.tick(1000);await setImmediate();
  panel.button('Last seen').click();
  assert.equal(rows().length,100);
  assert.deepEqual(rows().filter(r=>r[0]==='192.0.2.17:101').map(r=>[r[5],r[6]]),[['4','Now']]);
  assert.equal(rows()[1][6],'Stale · 1s');
  assert.equal(rows().at(-1)[6],'Stale · 2s');
  panel.close();
});

test('Pulse Torch refreshes interface rates while a slower flow sample is pending and counts each reading once',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-10T18:00:00Z')});
  const advance=async ms=>{t.mock.timers.tick(ms);await setImmediate();};
  const posts=[],reads=[],slow=Promise.withResolvers();
  const identity={subscriber_id:'session1',session_id:'current',target:'192.0.2.17'};
  const rates=(down,up)=>({download_bps:down,upload_bps:up,observed_at:new Date().toISOString(),valid_for_ms:3000});
  const initial=rates(17e6,0);
  const {panel}=await openTorchInterval(t,{
    torch:request=>{
      posts.push(request);
      if(posts.length>1)return slow.promise;
      return {...torchSample('session1','current',identity.target),interface_rates:initial};
    },
    torchRates:request=>{
      reads.push(request);
      return {...identity,interface_rates:reads.length===1?{...initial,valid_for_ms:2000}:rates(0,5e6)};
    }
  });
  const totals=()=>panel.all('strong').map(node=>node.textContent);
  const points=()=>panel.all('span').filter(node=>node.classList.contains('pl-torch-trend')).map(node=>node.all('i').length);
  const table=panel.querySelector('.pl-torch-scroll').querySelector('table');
  const originalRow=table.querySelector('tbody').querySelector('tr');
  assert.match(panel.textContent,/Interface download/);
  assert.match(panel.textContent,/Interface upload/);
  assert.match(panel.textContent,/Flow sample · \d\d:\d\d ·/);
  assert.match(panel.textContent,/1 flow · 1 packet/);
  assert.deepEqual(totals(),['17 Mbit/s','0 bit/s']);
  assert.deepEqual(points(),[1,1]);
  await advance(999);
  assert.equal(reads.length,0);
  await advance(1);
  assert.equal(posts.length,2);
  assert.deepEqual(reads,[{path:'/reference/users/session1/torch-rates',method:'GET',query:{session_id:'current'},body:undefined}]);
  assert.deepEqual(points(),[1,1],'a repeated counter timestamp does not add a trend point');
  await advance(1000);
  assert.equal(posts.length,2,'only one flow request can be in progress');
  assert.equal(reads.length,2);
  assert.deepEqual(totals(),['0 bit/s','5 Mbit/s']);
  assert.deepEqual(points(),[2,2]);
  assert.equal(table.querySelector('tbody').querySelector('tr'),originalRow);
  assert.match(originalRow.textContent,/198\.51\.100\.1/);
  slow.resolve({...torchSample('session1','current',identity.target,2),interface_rates:rates(0,5e6),flows:[],packets:0});
  await setImmediate();
  assert.deepEqual(points(),[2,2]);
  assert.deepEqual(totals(),['0 bit/s','5 Mbit/s']);
  assert.match(panel.textContent,/0 flows · 0 packets/);
  assert.doesNotMatch(panel.textContent,/No traffic in this sample/);
  assert.equal(table.querySelector('tbody').querySelector('tr'),originalRow);
  assert.ok(originalRow.classList.contains('is-stale'));
  assert.equal(originalRow.all('td').at(-1).textContent,'Stale · 2s');
  panel.button('Stop Torch').click();
  assert.equal(table.querySelector('tbody').all('tr').length,0);
  await advance(3000);
  assert.deepEqual(totals(),['—','—']);
  assert.deepEqual(points(),[0,0]);
  assert.equal(reads.length,2);
  panel.close();
});

test('Pulse Torch pauses cleanly and can show fresh interface rates before the first new flow sample',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-10T18:00:00Z')});
  const requests=[],sample=torchSample('session1','current','192.0.2.17');
  const {panel}=await openTorchInterval(t,{
    torch:request=>{requests.push(request);return {...sample,interface_rates:null};},
    torchRates:request=>{
      requests.push(request);
      return {subscriber_id:sample.subscriber_id,session_id:sample.session_id,target:sample.target,
        interface_rates:{download_bps:7e6,upload_bps:0,observed_at:new Date().toISOString(),valid_for_ms:3000}};
    }
  });
  const totals=()=>panel.all('strong').map(node=>node.textContent);
  assert.deepEqual(totals(),['—','—']);
  assert.match(panel.textContent,/198\.51\.100\.1/);
  document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(5000);await setImmediate();
  assert.equal(requests.length,1);
  assert.match(panel.textContent,/Paused/);
  assert.doesNotMatch(panel.textContent,/198\.51\.100\.1|Torch stopped|Run Torch/);
  document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));await setImmediate();
  assert.equal(requests.length,2);
  assert.equal(requests[1].method,'GET');
  assert.deepEqual(totals(),['7 Mbit/s','0 bit/s']);
  assert.match(panel.textContent,/Waiting for a new flow sample/);
  assert.doesNotMatch(panel.textContent,/198\.51\.100\.1|Torch stopped|Run Torch/);
  panel.close();
});

test('Pulse Torch offers Run Torch after a failed first sample and waits for a manual retry',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const requests=[];
  const {panel}=await openTorchInterval(t,{torch:request=>{
    requests.push(request);
    if(requests.length===1)throw Object.assign(Error('No session'),{status:409});
    return torchSample('session1','current','192.0.2.17');
  }});
  await setImmediate();
  assert.ok(!panel.button('Run Torch').disabled);
  t.mock.timers.tick(6000);await setImmediate();
  assert.equal(requests.length,1);
  panel.button('Run Torch').click();await setImmediate();
  assert.deepEqual(requests.map(request=>request.body),[{},{}]);
  assert.ok(!panel.button('Stop Torch').disabled);
  assert.match(panel.textContent,/192\.0\.2\.17/);
  panel.close();
});

test('Actions → Torch starts sampling only the chosen user, keeping other selected rows intact',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2030-01-10T18:00:00Z')});
  const advance=async()=>{t.mock.timers.tick(6000);await setImmediate();};
  const {ordinary,frame}=directoryPresence(),requests=[];
  const second={...ordinary,id:'session4',username:'second-user'};
  const third={...ordinary,id:'session5',username:'third-user'};
  const first=Promise.withResolvers();
  const {main,body,render,routes}=fixture(t,{
    userData:()=>frame(ordinary,second,third),
    torch:async request=>{
      requests.push(request);
      if(requests.length===1)await first.promise;
      return torchSample(second.id,'current','192.0.2.17',requests.length);
    }
  });
  await render('/users?status=online');
  await advance();
  assert.deepEqual(requests,[],'opening the list must not start Torch');
  for(const user of [ordinary,third]){
    const input=main.all('input').find(i=>i['aria-label']==='Select '+user.username);
    input.checked=true;input.emit('change');
  }
  await advance();
  assert.deepEqual(requests,[],'selecting rows must not start Torch');
  const panel=await diagnosticThroughActions(main,body,second,'Torch',()=>{
    assert.deepEqual(requests,[],'opening the Actions popup must not start Torch');
  });
  const initial={path:'/reference/users/session4/actions/torch',query:{},method:'POST',body:{}};
  assert.deepEqual(requests,[initial],'one click must start exactly one sample');
  assert.equal(panel.button('Run Torch'),undefined);
  assert.ok(!panel.button('Stop Torch').disabled);
  await advance();
  assert.deepEqual(requests,[initial],'a pending sample must not overlap another request');
  first.resolve();await setImmediate();
  assert.match(panel.textContent,/192\.0\.2\.17/);
  assert.match(panel.textContent,/198\.51\.100\.1/);
  await advance();
  const repeat={...initial,body:{expected_session_id:'current'}};
  assert.deepEqual(requests,[initial,repeat]);
  assert.match(panel.textContent,/198\.51\.100\.2/);
  assert.doesNotMatch(panel.textContent,/198\.51\.100\.1/);
  panel.button('Stop Torch').click();await advance();
  assert.deepEqual(requests,[initial,repeat]);
  panel.button('Run Torch').click();await setImmediate();
  assert.deepEqual(requests,[initial,repeat,initial]);
  panel.close();await advance();
  assert.deepEqual(requests,[initial,repeat,initial]);
  assert.deepEqual(routes,[]);
  assert.match(main.querySelector('.us-selection').textContent,/2 users selected/);
});

test('Online Users discards an unfinished Torch sample after Stop and starts cleanly for another subscriber',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {ordinary,frame}=directoryPresence(),requests=[],pending=Promise.withResolvers();
  const second={...ordinary,id:'session4',username:'second-user'};
  const {main,body,render}=fixture(t,{
    userData:()=>frame(ordinary,second),
    torch:async request=>{
      requests.push(request);
      const first=requests.length===1;
      if(first)await pending.promise;
      return first?torchSample(ordinary.id,'previous','192.0.2.11'):torchSample(second.id,'current','192.0.2.17');
    }
  });
  await render('/users?status=online');
  const start=user=>diagnosticThroughActions(main,body,user,'Torch');
  const old=await start(ordinary);
  assert.ok(!old.button('Stop Torch').disabled);
  old.button('Stop Torch').click();
  assert.ok(old.button('Run Torch'));
  pending.resolve();await setImmediate();
  t.mock.timers.tick(6000);await setImmediate();
  assert.doesNotMatch(old.textContent,/192\.0\.2\.11/);
  assert.equal(requests.length,1);
  old.close();
  const current=await start(second);
  assert.match(current.textContent,/192\.0\.2\.17/);
  assert.deepEqual(requests.map(r=>[r.path,r.body]),[
    ['/reference/users/session1/actions/torch',{}],
    ['/reference/users/session4/actions/torch',{}]
  ]);
  current.close();
});

test('offline and NAS-only rows offer no direct Ping or Torch shortcut',async t=>{
  const {ordinary,pppoe,stale,frame}=directoryPresence();
  const {main,render}=fixture(t,{userData:()=>frame({...ordinary,online:false},pppoe,stale)});
  await render('/users?status=offline');
  assert.match(main.textContent,/synthetic-user/);
  assert.match(main.textContent,/external-user/);
  assert.ok(!main.all('button').some(b=>b['aria-label']?.startsWith('Ping for ')));
  assert.ok(!main.all('button').some(b=>b['aria-label']?.startsWith('Torch for ')));
});

test('read-only operators have no Ping or Torch in Online Users or the Actions popup',async t=>{
  const {ordinary,frame}=directoryPresence();
  const {main,body,render}=fixture(t,{actor:{role:'admin',read_only:true,permissions:['view_users','view_sessions_users','view_user_graph']},userData:()=>frame(ordinary)});
  await render('/users?status=online');
  assert.match(main.textContent,/synthetic-user/);
  const menu=await subscriberActions(main,body,ordinary);
  assert.equal(menu.button('Ping'),undefined);
  assert.equal(menu.button('Torch'),undefined);
  menu.close();
});

test('Online excludes legacy PPPoE matches and stale NAS rows on load, refresh and download, preserving the local watch',async t=>{
  const {ordinary,pppoe,stale,frame}=directoryPresence();
  const first=Promise.withResolvers();
  const {main,render,calls,downloads}=fixture(t,{userData:(path,q)=>path.endsWith('/online-traffic')&&!q.watch
    ?first.promise:frame(ordinary,pppoe,stale)});
  await render('/users?status=online');
  assert.ok(main.all('a').some(n=>n.textContent==='All PPPoE clients'&&n.href==='#ref/pppoe-clients'));
  assert.doesNotMatch(main.textContent,/external-user|stale-user|PPPoE only/);
  assert.match(main.textContent,/synthetic-user/);
  const check=main.all('input').find(i=>i['aria-label']==='Watch traffic for synthetic-user');
  assert.equal(check.disabled,false);
  first.resolve(frame(ordinary,pppoe,stale));
  await setImmediate();
  check.checked=true;check.emit('change');await setImmediate();
  assert.equal(calls.at(-1).query.watch,'session1');
  assert.equal(calls.filter(call=>call.path.endsWith('/directory')).length,1);
  assert.doesNotMatch(main.textContent,/external-user|stale-user|PPPoE only/);
  assert.ok(main.all('td').some(td=>td.textContent==='Online'));
  assert.equal(main.all('input').find(i=>i['aria-label']==='Watch traffic for synthetic-user'),check);
  assert.equal(check.checked,true);
  await main.button('Download').emit('click');
  const csv=await downloads[0].blob.text();
  assert.match(csv,/synthetic-user/);
  assert.doesNotMatch(csv,/external-user|stale-user/);
});

test('legacy NAS-only accounts appear offline on All and Offline without warming up PPPoE monitoring',async t=>{
  const {ordinary,pppoe,stale}=directoryPresence();
  const {main,render,calls}=fixture(t,{userData:()=>({items:[ordinary,pppoe,stale],pppoe_pending:true})});
  await render('/users');
  assert.equal(main.all('td').filter(td=>td.textContent==='Offline').length,2);
  assert.equal(main.all('td').filter(td=>td.textContent==='Online').length,1);
  assert.deepEqual(calls.map(c=>c.path),['/reference/users/directory','/reference/users/quota-usage']);
  assert.ok(!main.all('input').some(i=>i['aria-label']==='Watch traffic for synthetic-user'));
  await render('/users?status=offline');
  assert.match(main.textContent,/external-user/);
  assert.match(main.textContent,/stale-user/);
  assert.doesNotMatch(main.textContent,/synthetic-user|PPPoE only/);
  assert.deepEqual(calls.map(c=>c.path),['/reference/users/directory','/reference/users/quota-usage','/reference/users/directory','/reference/users/quota-usage']);
});

test('a restricted directory never starts an admin presence poll or displays a username-only match',async t=>{
  const {ordinary,pppoe}=directoryPresence();
  const {main,render,calls}=fixture(t,{actor:{role:'reseller',read_only:true,permissions:['view_users']},
    userData:()=>({items:[ordinary,{...pppoe,id:'extra',username:'hidden'}],pppoe_pending:true})});
  await render('/users');
  assert.match(main.textContent,/synthetic-user/);
  assert.doesNotMatch(main.textContent,/hidden|PPPoE only/);
  assert.deepEqual(calls.map(c=>c.path),['/reference/users/directory','/reference/users/quota-usage']);
});
