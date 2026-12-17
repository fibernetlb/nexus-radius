import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase,transaction} from '../src/db.mjs';
import {createSecurityAlerts} from '../src/security-alerts.mjs';
import {protectConnection,sqlChoice} from '../src/sql-policy.mjs';
import {directionSchema} from '../src/flow-directions.mjs';

function setup(t){
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  let now=Date.UTC(2026,0,1,0,0,0);
  const alerts=createSecurityAlerts(db,{clock:()=>now});
  const policy=protectConnection(db);
  return {db,alerts,policy,advance:ms=>now+=ms};
}

test('database runtime policy permits bound values, nested writes and indexed JSON filters',t=>{
  const {db,policy}=setup(t);
  assert.equal(policy.trusted_schema,false);
  assert.equal(policy.authorizer,typeof db.setAuthorizer==='function');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  const name="D'Angelo, [East] · منزل";
  transaction(db,()=>transaction(db,()=>db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?)').run('one',null,null,'test',name,new Date().toISOString())));
  const row=db.prepare('SELECT * FROM audit WHERE id IN (SELECT value FROM json_each(?))').get(JSON.stringify(['one']));
  assert(Object.values(row).includes(name));
  if(policy.authorizer){
    assert.throws(()=>db.exec('CREATE TABLE extra_table(id INTEGER)'),/authorized|prohibited/i);
    assert.throws(()=>db.exec('PRAGMA user_version=25'),/authorized|prohibited/i);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,25);
  }
  assert.equal(sqlChoice('plans',['plans']),'plans');
  assert.throws(()=>sqlChoice('other',['plans']),TypeError);
  assert.throws(()=>directionSchema('unrecognized'),TypeError);
});
test('sign-in notices retain only event metadata and acknowledge up to the viewed event',t=>{
  const {alerts,advance}=setup(t),ip='192.0.2.8';
  function deny(){throw Object.assign(Error('private login context'),{status:401});}
  for(let i=0;i<5;i++)assert.throws(()=>alerts.signIn(ip,deny),{status:401});
  const first=alerts.list();
  assert.equal(first.unread_count,1);assert.equal(first.items[0].event,'repeated');
  assert.doesNotMatch(JSON.stringify(first),/private login/);
  assert.equal(alerts.signIn(ip,()=>1,true),1);
  const next=alerts.acknowledge({through:first.items[0].seq});
  assert.equal(next.unread_count,2);assert.deepEqual(next.items.map(r=>r.event),['recovery','after_failures','repeated']);
  assert.throws(()=>alerts.acknowledge({through:0}),{status:400});
  assert.equal(alerts.acknowledge({through:next.items[0].seq}).unread_count,0);
  advance(31*86400000);assert.deepEqual(alerts.list().items,[]);
});
test('rate limiting expires, does not count MFA prompts as failures and emits one alert per block',t=>{
  const {alerts,advance}=setup(t),ip='192.0.2.10';
  const deny=()=>{throw Object.assign(Error(),{status:401});};
  const prompt=()=>{throw Object.assign(Error(),{status:401,code:'TOTP_REQUIRED'});};
  for(let n=0;n<5;n++)assert.throws(()=>alerts.signIn(ip,prompt),{status:401});
  assert.equal(alerts.list().unread_count,0);
  for(let n=0;n<7;n++)assert.throws(()=>alerts.signIn(ip,deny),{status:401});
  for(let n=0;n<2;n++)assert.throws(()=>alerts.signIn(ip,()=>true),{status:429});
  assert.deepEqual(alerts.list().items.map(e=>e.event),['blocked','repeated']);
  advance(900000);assert.equal(alerts.signIn(ip,()=>true),true);
});
