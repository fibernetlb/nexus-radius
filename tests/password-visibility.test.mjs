import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { referenceForm } from '../public/reference-layout.js';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.events = {}; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this[name] = value; }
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

test('visibility is opt-in for newly typed account passwords and excluded from drafts', async () => {
  const source = name => readFile(new URL('../public/' + name, import.meta.url), 'utf8');
  const classic = await source('app.js'), reference = await source('reference-pages.js'),shared = await source('subscriber-editor.js');
  const enabled = text => text.split('\n').filter(line => /revealPassword:\s*true/.test(line));
  const classicFields = enabled(classic), referenceFields = enabled(reference);
  assert.equal(classicFields.length, 2);
  assert.match(classicFields[0], /PPP password/);
  assert.match(classicFields[0], /revealPassword: true, minlength: 1,/);
  assert.match(classicFields[0], /Optional\. PPP login stays off/);
  assert.match(classic, /if \(!data\.password\) delete data\.password/);
  assert.doesNotMatch(classicFields[0], /8 characters/);
  assert.match(classicFields[1], /editReseller/);
  assert.match(classicFields[1], /minlength: 12,/);
  assert.equal(referenceFields.length, 4);
  const portal=referenceFields.filter(line=>/portal password/i.test(line));
  assert.equal(portal.length,2);
  for(const line of portal)assert.match(line,/revealPassword:true,autocomplete:'new-password'/);
  const subscriber=referenceFields.find(line=>/text\('username'/.test(line));
  const reseller=referenceFields.find(line=>/editing\?'new_password'/.test(line));
  assert.ok(subscriber&&reseller);
  assert.equal(enabled(shared).length,1);
  for(const source of [reference,classic])assert.match(source,/await subscriberEditor\(\{/);
  assert.match(shared,/New PPP password.*value:'',revealPassword:true,props:\{minlength:1\}/);
  assert.match(subscriber, /minlength:1\},help:'Optional\. PPP login stays off/);
  assert.match(reference, /if\(!body\.password\)delete body\.password/);
  assert.match(shared,/if\(v\.password\)patch\.password=v\.password/);
  assert.doesNotMatch(reseller, /revealPassword:true,props:\{minlength:1\}/);
  assert.match(reference, /drafts\.set\(key,.*filter\(\(\[k\]\)=>!newPasswords\.has\(k\)\)/);
});
