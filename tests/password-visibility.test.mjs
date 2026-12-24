import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { referenceForm } from '../public/reference-layout.js';
import { resellerProfile } from '../public/reseller-editor.js';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.events = {}; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name]; }
  dispatchEvent(event) { this.fire(event.type); }
  focus() { this.focused=true; }
  addEventListener(name, handler) { (this.events[name] ??= []).push(handler); }
  fire(name) { for (const handler of this.events[name] ?? []) handler({ preventDefault() {} }); }
  reportValidity() { return true; }
}

test('new password control begins empty, never submits on reveal and remasks at submission and reset', t => {
  const globals = { Node: Element, document: {
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: text => text
  } };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
    globalThis[name] = value;
  }
  for (const name of ['password', 'new_password']) {
    let submitted;
    const form = referenceForm([
      { name, type: 'password', revealPassword: true, value: 'discarded', autocomplete: 'new-password' },
      { name: 'secret', type: 'password' },
      { name: 'current_password', type: 'password', autocomplete: 'current-password' }
    ], { onSubmit: data => { submitted = data; } });
    const [input, eye] = form.children[0].children[1].children;
    assert.equal(input, form.controls.get(name));
    assert.equal(input.value, '');
    assert.equal(input.type, 'password');
    assert.equal(eye.tag, 'button');
    assert.equal(eye.type, 'button');
    assert.equal(eye['aria-controls'], input.id);
    assert.equal(eye['aria-label'], 'Show password');
    input.value = 'synthetic entry';
    eye.fire('click');
    assert.equal(input.type, 'text');
    assert.equal(input.value, 'synthetic entry');
    assert.equal(eye['aria-label'], 'Hide password');
    eye.fire('click');
    assert.equal(input.type, 'password');
    eye.fire('click');
    form.fire('reset');
    assert.equal(input.type, 'password');
    assert.equal(submitted, undefined);
    eye.fire('click');
    form.fire('submit');
    assert.equal(input.type, 'password');
    assert.equal(submitted[name], 'synthetic entry');
    assert.equal(form.children[1].children[1], form.controls.get('secret'));
    assert.equal(form.children[2].children[1], form.controls.get('current_password'));
  }
  let result;
  const subscriber = referenceForm([
    { name: 'password', type: 'password', revealPassword: true, props: { minlength: 1 } }
  ], { onSubmit: data => { result = data.password; } });
  const ppp = subscriber.controls.get('password');
  assert.equal(ppp.minlength, '1');
  assert.equal(ppp.pattern, undefined);
  assert.equal(ppp.events.paste, undefined);
  for (const entry of ['', '0', '#', 'ش', '😃', '  a ب  ']) {
    ppp.value = entry;
    subscriber.fire('submit');
    assert.equal(result, entry);
  }
});

test('saved password controls initially show status only and remask on cancel, submit and re-entry', t=>{
  const globals={Node:Element,document:{createElement:tag=>new Element(tag),
    createElementNS:(_,tag)=>new Element(tag),createTextNode:t=>t}};
  for(const [key,value] of Object.entries(globals)){
    const previous=Object.getOwnPropertyDescriptor(globalThis,key);
    t.after(()=>previous?Object.defineProperty(globalThis,key,previous):delete globalThis[key]);
    globalThis[key]=value;
  }
  for(const name of ['password','new_password'])for(const savedPassword of [true,false]){
    const make=()=>referenceForm([{type:'password',name,revealPassword:true,savedPassword}]);
    const form=make(),[status,wrapper,change]=form.children[0].children[1].children;
    const [input,eye]=wrapper.children;
    assert.equal(status.children.at(-1),savedPassword?'Password set':'Not set');
    assert.equal(change.textContent,savedPassword?'Change password':'Set password');
    assert.equal(input.disabled,true);
    assert.equal(input.value,'');
    assert.equal(wrapper.hidden,true);
    input.value='autofill';
    change.fire('click');
    assert.equal(input.disabled,false);
    assert.equal(input.value,'');
    assert.equal(input.type,'password');
    input.value='typed entry';
    eye.fire('click');
    assert.equal(input.type,'text');
    assert.equal(input.value,'typed entry');
    change.fire('click');
    assert.equal(input.disabled,true);
    assert.equal(input.type,'password');
    assert.equal(input.value,'');
    assert.equal(status.hidden,false);
    change.fire('click');
    input.value='new entry';
    eye.fire('click');
    form.fire('submit');
    assert.equal(input.type,'password');
    assert.equal(make().controls.get(name).value,'');
    form.fire('reset');
    assert.equal(input.value,'');
    assert.equal(input.disabled,true);
  }
});

test('reseller profile preserves password and money when editing contact details and requires a writable admin',()=>{
  const row={id:'sample',name:'Sample',login:'sample',login_status:'active',status:'active',operator_name:'Operator',
    revision:7,password_configured:true,credit_limit_currency:'USD',credit_limit_cents:12345};
  const args={rows:[row],row,settings:{billing_currency:'USD'},actor:{role:'admin'}};
  for(const actor of [{role:'admin',read_only:true},{role:'reseller'},null])
    assert.throws(()=>resellerProfile({...args,actor}),/administrator/);
  const profile=resellerProfile(args);
  const field=name=>profile.fields.find(f=>f.name===name);
  assert.equal(field('credit_limit_cents').value,123.45);
  assert.equal(field('new_password').savedPassword,true);
  assert.equal(field('new_password').value,undefined);
  assert.equal(field('new_password').props.minlength,1);
  assert.deepEqual(profile.patch({new_password:'',phone:'020',credit_limit_cents:123.45}),{revision:7,phone:'020'});
  assert.deepEqual(profile.patch({credit_limit_cents:19.25}),{revision:7,credit_limit_cents:1925});
  assert.throws(()=>profile.patch({credit_limit_cents:1.234}),/decimal/);
  const create=resellerProfile({...args,row:null}).fields.find(f=>f.name==='password');
  assert.equal(create.savedPassword,undefined);
  assert.ok(create.required&&create.revealPassword);
});

test('visibility is opt-in for newly typed account passwords and excluded from drafts', async () => {
  const source = name => readFile(new URL('../public/' + name, import.meta.url), 'utf8');
  const classic = await source('app.js'), reference = await source('reference-pages.js'),shared = await source('subscriber-editor.js');
  const enabled = text => text.split('\n').filter(line => /revealPassword:\s*true/.test(line));
  const classicFields = enabled(classic), referenceFields = enabled(reference);
  assert.equal(classicFields.length, 1);
  assert.match(classicFields[0], /PPP password/);
  assert.match(classicFields[0], /revealPassword: true, minlength: 1,/);
  assert.match(classicFields[0], /Optional\. PPP login stays off/);
  assert.match(classic, /if \(!data\.password\) delete data\.password/);
  assert.doesNotMatch(classicFields[0], /8 characters/);
  assert.equal(referenceFields.length, 4);
  assert.equal(referenceFields.filter(line=>line.includes('New dashboard password')).length,1);
  const portal=referenceFields.filter(line=>/portal password/i.test(line));
  assert.equal(portal.length,2);
  for(const line of portal)assert.match(line,/revealPassword:true,autocomplete:'new-password'/);
  const subscriber=referenceFields.find(line=>/text\('username'/.test(line));
  const reseller=await source('reseller-editor.js');
  assert.ok(subscriber);
  assert.equal(enabled(reseller).length,1);
  for(const view of [classic,reference])assert.match(view,/resellerEditor\(\{/);
  assert.equal(enabled(shared).length,1);
  for(const source of [reference,classic])assert.match(source,/await subscriberEditor\(\{/);
  assert.match(shared,/PPP password.*value:'',revealPassword:true,props:\{minlength:1\}/);
  assert.doesNotMatch(shared,/savedPassword:/);
  assert.match(shared,/inlineEye:true/);
  assert.match(subscriber, /minlength:1\},help:'Optional\. PPP login stays off/);
  assert.match(reference, /if\(!body\.password\)delete body\.password/);
  assert.match(shared,/if\(v\.password\)patch\.password=v\.password/);
  assert.doesNotMatch(reseller, /revealPassword:true,props:\{minlength:1\}/);
  assert.match(reference, /drafts\.set\(key,.*filter\(\(\[k\]\)=>!newPasswords\.has\(k\)\)/);
});
