import test from 'node:test';
import assert from 'node:assert/strict';
import {mountHostGuard,managementAddresses} from '../public/host-guard.js';

class Element {
  constructor(tag){this.tag=tag;this.children=[];this.events={};}
  addEventListener(name,handler){this.events[name]=handler;}
  setAttribute(k,v){this[k]=v;}
  append(...children){this.children.push(...children);}
  prepend(...children){this.children.unshift(...children);}
  replaceChildren(...children){this.children=children;}
  get textContent(){return this.children.map(c=>typeof c==='string'?c:c.textContent).join(' ');}
  set textContent(value){this.replaceChildren(value);}
  get firstElementChild(){return this.children.find(c=>typeof c!=='string');}
  *tree(){yield this;for(const c of this.children)if(c instanceof Element)yield* c.tree();}
}
const base={supported:true,peer:'192.0.2.8',nas:['198.51.100.1'],exporters:['198.51.100.2'],management:[],firewall:false,updates:false,pending:null,stale:false};
const pending={id:'preview',management:['192.0.2.0/24'],seconds_remaining:90,can_confirm:true};
const settle=()=>new Promise(resolve=>setImmediate(resolve));

async function ui(t,start={},reply=()=>{}){
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={createElement:tag=>new Element(tag)};
  const host=new Element('main'),calls=[];
  let state={...base,...start};
  const cleanup=mountHostGuard(host,{api:async(path,params={})=>{
    calls.push({path,...params});
    state=reply(params.body,state,calls.length)??state;
    return state;
  }});
  t.after(()=>{cleanup();if(prior)Object.defineProperty(globalThis,'document',prior);else delete globalThis.document;});
  await settle();
  const get=(tag,text)=>[...host.tree()].find(n=>n.tag===tag&&(!text||n.textContent===text));
  const click=async text=>{const target=get('button',text);assert.ok(target&&!target.disabled,'Enabled action '+text);target.events.click();await settle();};
  const agree=()=>{const box=get('input');box.checked=true;box.events.change();};
  return {host,calls,get,click,agree};
}

test('host editor accepts distinct management IPs and bounded IPv4 or IPv6 networks',()=>{
  assert.deepEqual(managementAddresses('192.0.2.8,  2001:db8::/48\n192.0.2.8'),['192.0.2.8','2001:db8::/48']);
  for(const value of ['', '192.0.2.0/33','198.51.100.0/7','0.0.0.0/0','::/0','bad:addr','2001:db8::/14', 'invalid',Array.from({length:33},(_,i)=>'192.0.2.'+(i+1)).join(',')]){
    assert.throws(()=>managementAddresses(value));
  }
});

test('host setup reads before confirmation, keeps trusted sources server-side and sends only explicit changes',async t=>{
  const {calls,click,get,agree,host}=await ui(t,{},(body,state)=>{
    if(body?.action==='stage')return {...state,pending};
    if(body?.action==='confirm')return {...state,pending:null,management:pending.management,firewall:true};
  });
  assert.deepEqual(calls,[{path:'/security/host'}]);
  await click('Review restrictions');
  const field=get('textarea');
  assert.equal(field.value,base.peer);
  assert.ok(get('button','Preview HTTPS for 90 seconds').disabled);
  agree();field.value=pending.management[0];field.events.input();
  assert.ok(get('button','Preview HTTPS for 90 seconds').disabled);
  agree();
  await click('Preview HTTPS for 90 seconds');
  assert.deepEqual(calls[1],{path:'/security/host',method:'POST',body:{action:'stage',confirm:true,management:pending.management}});
  assert.deepEqual(calls[2],{path:'/security/host'});
  assert.ok(get('button','Confirm restrictions').disabled);
  assert.match(host.textContent,/Auto-revert/);
  assert.ok(host.textContent.includes(base.nas[0])&&host.textContent.includes(base.exporters[0]));
  agree();await click('Confirm restrictions');
  assert.deepEqual(calls[3].body,{action:'confirm',confirm:true,id:pending.id});
  assert.match(host.textContent,/Network restrictions applied/);
  await click('Review restrictions');await click('Remove restrictions');
  assert.equal(calls.length,4);
  await click('Remove all Nexus restrictions');
  assert.deepEqual(calls[4].body,{action:'disable',confirm:true});
});

test('a preview from another browser can be reverted but never confirmed',async t=>{
  const {get,calls,click}=await ui(t,{pending:{...pending,can_confirm:false}});
  assert.equal(get('button','Confirm restrictions'),undefined);
  await click('Revert preview');
  assert.deepEqual(calls[1].body,{action:'cancel',id:pending.id,confirm:true});
});

test('expired, unsupported and missing NAS states never offer an unsafe action',async t=>{
  await t.test('expired',async t=>{
    const {get}=await ui(t,{pending:{...pending,seconds_remaining:0}});
    assert.equal(get('button','Confirm restrictions'),undefined);
  });
  await t.test('unsupported',async t=>{
    const {get}=await ui(t,{supported:false});
    assert.equal(get('button','Review restrictions'),undefined);
    assert.equal(get('button','Review updates'),undefined);
  });
  await t.test('no NAS',async t=>{
    const {get,click}=await ui(t,{nas:[]});
    await click('Review restrictions');
    assert.equal(get('button','Preview HTTPS for 90 seconds'),undefined);
  });
});

test('stale NAS rules are labeled and Ubuntu update enablement is a separate manual step',async t=>{
  const {get,calls,click,host}=await ui(t,{firewall:true,stale:true},(body,state)=>body?.action==='updates'?{...state,updates:true}:state);
  assert.match(host.textContent,/Needs review/);
  await click('Review updates');assert.equal(calls.length,1);
  assert.match(host.textContent,/Automatic reboots are disabled/);
  await click('Enable Ubuntu updates');
  assert.deepEqual(calls[1].body,{action:'updates',confirm:true});
  assert.equal(get('button','Review updates'),undefined);
});

test('a failed preview verification requires a fresh read and never repeats the write',async t=>{
  const {get,calls,click,agree,host}=await ui(t,{},(body,state,count)=>{
    if(body)return {...state,pending};
    if(count===3)throw Error('Status temporarily unavailable');
  });
  await click('Review restrictions');agree();await click('Preview HTTPS for 90 seconds');
  assert.equal(get('button','Confirm restrictions'),undefined);
  assert.match(host.textContent,/expire after 90 seconds/);
  await click('Refresh');
  assert.equal(calls.filter(c=>c.method==='POST').length,1);
  assert.ok(get('button','Confirm restrictions').disabled);
});
