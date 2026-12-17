import test from 'node:test';
import assert from 'node:assert/strict';
import {subscriberFields,subscriberPatch} from '../public/subscriber-editor.js';

const plans=[{id:'basic',name:'Basic'},{id:'plus',name:'Plus'}];
const customers=[
  {id:'one',name:'First',reseller_id:'branch'},
  {id:'two',name:'Second',reseller_id:'branch'},
  {id:'other',name:'Different branch',reseller_id:'remote'},
  {id:'direct',name:'Direct',reseller_id:null}
];
const admin={role:'admin'},reseller={role:'reseller',reseller_id:'branch'};

// referenceForm returns all controls on submit, including disabled fields.
function editor(changes={},actor=admin,options=customers){
  const user={
    id:'sub',username:'line.a',name:'Subscriber A',email:null,mobile:'0012',
    plan_id:'basic',plan_name:'Basic',reseller_id:'branch',reseller_username:'north',
    customer_id:'one',customer_name:'First',status:'active',online:false,valid_until:null,
    configured_framed_ip:null,framed_pool:null,framed_ip:null,leased_framed_ip:null,
    address:'Site',line_type:'fiber',line_id:'F-3',switch_name:'Root',latitude:0,longitude:12,
    mac_address:'02:00:00:00:00:01',mac_binding_active:false,
    own_price:false,own_price_cents:null,own_price_editable:true,discount_supported:true,
    discount_percent:0,invoice_due_days:1,revision:8,...changes
  };
  const fields=subscriberFields({user,actor,plans,customers:options,currency:'USD'}).filter(f=>f.name);
  const field=name=>fields.find(f=>f.name===name);
  const enabled=name=>!!field(name)&&!field(name).disabled&&!field(name).readOnly;
  const initial=Object.fromEntries(fields.map(f=>[f.name,
    f.type==='checkbox'?!!f.value:f.type==='number'?f.value==null||f.value===''?null:Number(f.value):String(f.value??'')
  ]));
  const patch=edits=>subscriberPatch({user,actor,revision:user.revision,values:{...initial,...edits}});
  return {field,enabled,initial,patch};
}

test('full profile form posts only edits and leaves the current login and service alone',()=>{
  const {enabled,field,initial,patch}=editor({online:true,framed_ip:'192.0.2.18'});
  for(const key of ['name','email','mobile','nationality','address','region','building','cable_tag',
    'landline','line_type','line_id','tenant_name','tenant_phone','note','switch_name','collector_name',
    'device','mac_address','latitude','longitude','invoice_due_days','status','customer_id'])assert.ok(enabled(key),key);
  assert.equal(field('password').type,'password');
  assert.equal(initial.password,'');
  assert.equal(initial.framed_ip,'');
  assert.deepEqual(patch({}),{revision:8});
  assert.deepEqual(patch({mobile:'0021',note:'New instructions',password:''}),{revision:8,mobile:'0021',note:'New instructions'});
  assert.deepEqual(patch({latitude:null,longitude:null}),{revision:8,latitude:null,longitude:null});
});

test('PPP rename keeps the original identity and is restricted to an administrator',()=>{
  const {enabled,patch}=editor();
  assert.ok(enabled('username'));
  assert.deepEqual(patch({username:'line.b'}),{revision:8,original_username:'line.a',username:'line.b'});
  for(const locked of [editor({},reseller),editor({online:true}),editor({line_cancelled:true}),editor({archived_at:'2025-01-01'})]){
    assert.equal(locked.enabled('username'),false);
    assert.deepEqual(locked.patch({username:'line.b'}),{revision:8});
  }
  const readOnly=editor({},{...admin,read_only:true});
  assert.equal(readOnly.enabled('name'),false);
  assert.throws(()=>readOnly.patch({name:'Other'}),/read.only/i);
});

test('only configured IPv4 is editable and switching to a pool clears the static address',()=>{
  const {initial,patch}=editor({configured_framed_ip:'192.0.2.10',framed_ip:'192.0.2.17'});
  assert.equal(initial.framed_ip,'192.0.2.10');
  assert.throws(()=>patch({framed_pool:'pool-a'}),/address|pool|IP/i);
  assert.deepEqual(patch({framed_ip:'',framed_pool:'pool-a'}),{revision:8,framed_ip:null,framed_pool:'pool-a'});
  const rental=editor({framed_ip:'192.0.2.44',leased_framed_ip:'192.0.2.44'});
  assert.notEqual(rental.initial.framed_ip,'192.0.2.44');
  assert.equal(rental.enabled('framed_ip'),false);
  assert.equal(rental.enabled('framed_pool'),false);
  assert.deepEqual(rental.patch({building:'North',framed_pool:'other',framed_ip:'192.0.2.11'}),{revision:8,building:'North'});
});

test('inventory MAC edits do not populate the form with an active authorization binding',()=>{
  const account={mac_binding_active:true,mac_address:'02:00:00:00:00:02'};
  assert.equal(editor(account).enabled('mac_address'),false);
  const {initial,patch,enabled}=editor({...account,profile_mac_address:'02:00:00:00:00:03'});
  assert.equal(initial.mac_address,'02:00:00:00:00:03');
  assert.equal(enabled('mac_address'),false);
  assert.deepEqual(patch({name:'Site A',mac_address:''}),{revision:8,name:'Site A'});
});

test('invoice settings use decimal prices in the editor and integer cents on save',()=>{
  const {patch}=editor();
  assert.deepEqual(patch({own_price:true,own_price_cents:12.34,discount_percent:5.5}),
    {revision:8,own_price:true,own_price_cents:1234,discount_percent:5.5});
  const current=editor({own_price:true,own_price_cents:1205,invoice_due_days:0});
  assert.equal(current.initial.own_price_cents,12.05);
  assert.throws(()=>current.patch({own_price_cents:1.234}),/price/i);
  assert.throws(()=>current.patch({own_price_cents:null}),/price/i);
  assert.deepEqual(current.patch({own_price_cents:0}),{revision:8,own_price_cents:0});
  assert.deepEqual(current.patch({invoice_due_days:3650}),{revision:8,invoice_due_days:3650});
  const limited=editor({own_price_editable:false,discount_supported:false},reseller);
  for(const name of ['own_price','own_price_cents','discount_percent'])assert.equal(limited.enabled(name),false,name);
  assert.deepEqual(limited.patch({own_price:true,own_price_cents:6,discount_percent:1}),{revision:8});
});

test('customer selector scopes links to the current owner and tolerates unavailable choices',()=>{
  const {field,patch}=editor();
  const customerIds=field('customer_id').options.map(o=>o.value).filter(Boolean);
  assert.deepEqual(customerIds.sort(),['one','two']);
  assert.deepEqual(patch({customer_id:'two'}),{revision:8,customer_id:'two'});
  assert.deepEqual(patch({customer_id:''}),{revision:8,customer_id:null});
  const direct=editor({reseller_id:null,customer_id:null,customer_name:null});
  assert.deepEqual(direct.field('customer_id').options.map(o=>o.value).filter(Boolean),['direct']);
  const unavailable=editor({},admin,null);
  assert.equal(unavailable.enabled('customer_id'),false);
  assert.ok(unavailable.field('customer_id').options.some(o=>o.value==='one'));
  assert.deepEqual(unavailable.patch({email:'new@example.test'}),{revision:8,email:'new@example.test'});
});

test('paid plan, expiry and ownership stay out of an ordinary profile save',()=>{
  const {enabled,patch}=editor({active:true,valid_until:'2099-01-01T00:00:00Z'});
  for(const key of ['plan_id','owner','expiry'])assert.equal(enabled(key),false,key);
  assert.deepEqual(patch({device:'Router',plan_id:'plus',reseller_id:'remote',valid_until:null}),{revision:8,device:'Router'});
  const expired=editor({valid_until:'2000-01-01T00:00:00Z'});
  assert.ok(expired.enabled('plan_id'));
  assert.deepEqual(expired.patch({plan_id:'plus'}),{revision:8,plan_id:'plus'});
});

test('a sparse form update validates coordinate pairs and retains zero coordinates',()=>{
  const {patch}=editor();
  assert.throws(()=>patch({latitude:null}),/latitude/i);
  assert.deepEqual(patch({longitude:0}),{revision:8,longitude:0});
  assert.deepEqual(patch({line_type:'none',line_id:'stale'}),{revision:8,line_type:'none'});
});
