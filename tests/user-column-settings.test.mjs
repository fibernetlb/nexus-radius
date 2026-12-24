import test from 'node:test';
import assert from 'node:assert/strict';
import {createUserColumns} from '../public/user-column-settings.js';

const actor = {id:'operator-1',role:'reseller',email:'private@example.test'};
const definitions = ['username','name','note','mobile','actions'].map(key=>({key,label:'Label '+key,render:()=>key}));
const defaults = ['name','mobile'];
const initial = ['username','name','mobile','actions'];
const keys = model => model.visible().map(c=>c.key);
function fixture(){
  const rows = new Map();
  const storage = {getItem:key=>rows.get(key)??null,setItem:(key,value)=>rows.set(key,value),removeItem:key=>rows.delete(key)};
  const open = options => createUserColumns({actor,definitions,defaults,storage,...options});
  return {rows,storage,open};
}

test('moves use the target index in both directions and preserve hidden slots and original objects',()=>{
  const {open,rows}=fixture(), model=open(), chosen=model.chosen;
  assert.deepEqual(keys(model),initial);
  assert.equal(model.move('username','mobile'),true);
  assert.deepEqual(keys(model),['name','mobile','username','actions']);
  assert.equal(model.move('actions','name'),true);
  assert.deepEqual(keys(open()),['actions','name','mobile','username']);
  assert.equal(model.setVisible('note',true),true);
  assert.deepEqual(keys(model),['actions','name','note','mobile','username']);
  assert.equal(model.setVisible('mobile',false),true);
  const restored=open();
  assert.deepEqual(keys(restored),['actions','name','note','username']);
  assert.strictEqual(restored.visible()[0],definitions.at(-1));
  restored.visible().splice(0,1);
  assert.deepEqual(keys(restored),keys(model));
  assert.strictEqual(model.chosen,chosen);
  model.reset();
  assert.strictEqual(model.chosen,chosen);
  assert.deepEqual([...chosen],initial);
  assert.deepEqual(keys(open()),initial);
  assert.equal(rows.size,0);
});

test('operator, permission, delegated view and list contexts are isolated and only column keys are saved',()=>{
  const {open,rows}=fixture();
  open().setVisible('name',false);
  const view=id=>({...actor,admin_view:{id,admin_login:'admin@example.test'}});
  for(const options of [{actor:{...actor,id:'operator-2'}},{actor:{...actor,role:'admin'}},
    {actor:{...actor,read_only:true}},{actor:view('a')},{actor:view('b')},{online:true},{archived:true}]) {
    assert.deepEqual(keys(open(options)),initial);
    open(options).setVisible('note',true);
    assert.ok(open(options).chosen.has('note'));
  }
  assert.equal(rows.size,8);
  assert.equal(open().chosen.has('name'),false);
  assert.equal(open().chosen.has('note'),false);
  assert.doesNotMatch(JSON.stringify([...rows]),/example\.test|Label|render/);
  const [raw]=rows.values();
  assert.deepEqual(JSON.parse(raw),{order:definitions.map(c=>c.key),visible:['username','mobile','actions']});
  open({actor:null}).setVisible('mobile',false);
  assert.equal(rows.size,8);
});

test('IP / MAC follows the first visible legacy address column and respects hidden choices',()=>{
  const {open,rows}=fixture();
  const legacy=['username','framed_ip','name','mac_address','actions'];
  const fresh=['username','name','ip_mac','actions'];
  const options={definitions:fresh.map(key=>({key})),defaults:fresh};
  open().setVisible('name',false);
  const [scope]=rows.keys();
  for(const [visible,expected] of [
    [[],['username','name','actions']],
    [['framed_ip'],['username','ip_mac','name','actions']],
    [['mac_address'],['username','name','ip_mac','actions']],
    [['framed_ip','mac_address'],['username','ip_mac','name','actions']]
  ]){
    rows.set(scope,JSON.stringify({order:legacy,visible:['username','name',...visible,'actions']}));
    const model=open(options);
    assert.deepEqual(keys(model),expected);
    model.setVisible('name',false);
    assert.doesNotMatch(rows.get(scope),/mac_address|framed_ip/);
    assert.deepEqual(keys(open(options)),expected.filter(k=>k!=='name'));
  }
});

test('saved data is constrained to current definitions and mandatory columns cannot be hidden',()=>{
  const {open,rows}=fixture(),model=open();
  for(const key of ['username','actions','unknown','live','selection'])assert.equal(model.setVisible(key,false),false);
  for(const key of ['note','unknown','live','selection','username'])assert.equal(model.move(key,'username'),false);
  assert.equal(model.setVisible('unknown',true),false);
  assert.equal(rows.size,0);
  model.setVisible('note',true);
  const [scope]=rows.keys();
  const reduced=definitions.filter(c=>c.key!=='note');
  assert.deepEqual(keys(open({definitions:reduced})),initial);
  for(const junk of ['{','null','2','{}','{"order":"name","visible":[]}','{"order":["old"],"visible":["old"]}']){
    rows.set(scope,junk);
    assert.deepEqual(keys(open()),initial);
  }
  const order=['actions','mobile','note','note','unknown','name','username',null,'__proto__'];
  rows.set(scope,JSON.stringify({order,visible:['note','note','mobile','unknown',null,'live','selection']}));
  const restored=open({definitions:[...definitions,definitions[2],{key:'live'},{key:'selection'}]});
  assert.deepEqual(keys(restored),['actions','mobile','note','username']);
  assert.equal(restored.setVisible('mobile',true),false);
  assert.equal(restored.setVisible('name',true),true);
  assert.deepEqual(keys(open()),['actions','mobile','note','name','username']);
  assert.doesNotMatch(rows.get(scope),/unknown|__proto__|live|selection/);
});

test('unavailable browser storage and quota failures keep edits in memory and warn once per model',t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'window');
  t.after(()=>prior?Object.defineProperty(globalThis,'window',prior):delete globalThis.window);
  const blocked=()=>{throw new Error('Storage unavailable');};
  Object.defineProperty(globalThis,'window',{configurable:true,value:{get localStorage(){return blocked();}}});
  for(const storage of [undefined,{getItem:()=>null,setItem:blocked,removeItem:blocked}]){
    let warnings=0;
    const model=createUserColumns({actor,definitions,defaults,storage,onError:()=>warnings++});
    assert.equal(warnings,0);
    model.move('actions','username');
    model.setVisible('mobile',false);
    assert.deepEqual(keys(model),['actions','username','name']);
    model.reset();
    assert.deepEqual(keys(model),initial);
    assert.equal(warnings,1);
  }
});

test('width settings follow the key across order, hide, reload and reset',()=>{
 const {open}=fixture(),model=open();
 assert.equal(model.width('name'),50);
 assert.ok(model.setWidth('name',12));
 assert.ok(model.setWidth('mobile',65));
 for(const n of [0,5,201,7.1,Infinity,'99'])assert.equal(model.setWidth('name',n),false);
 assert.equal(model.setWidth('unknown',20),false);
 model.move('name','username');
 model.setVisible('name',false);
 const restored=open();
 restored.setVisible('name',true);
 assert.equal(restored.width('name'),12);
 assert.equal(restored.width('mobile'),65);
 assert.equal(open({online:true}).width('name'),50);
 restored.reset();
 assert.equal(open().width('name'),50);
});

test('dragged widths keep their size across refresh and revert to automatic on reset',()=>{
 const {open}=fixture(),model=open();
 assert.equal(model.setWidth('name',50,true),true);
 assert.equal(open().fixed('name'),true);
 model.setWidth('mobile',18,true);
 model.move('mobile','username');
 assert.equal(open().width('mobile'),18);
 assert.equal(open().fixed('mobile'),true);
 model.setWidth('mobile',20);
 assert.equal(open().fixed('mobile'),false);
 model.reset();
 assert.equal(open().fixed('name'),false);
});
