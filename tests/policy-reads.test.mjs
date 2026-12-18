import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from '../src/db.mjs';
import { protectConnection } from '../src/sql-policy.mjs';
import { createServiceCommerce } from '../src/service-commerce.mjs';
import { createReferenceSubscribers } from '../src/reference-subscribers.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE reference_subscriber_profiles(subscriber_id TEXT PRIMARY KEY,archived_at TEXT,settings_json TEXT NOT NULL);
    CREATE TABLE subscribers(id TEXT PRIMARY KEY,static_ip TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,subscriber_id TEXT,ended_at TEXT,force_disconnect INTEGER DEFAULT 0);
    CREATE TABLE static_ips(id TEXT PRIMARY KEY,ip TEXT);
    CREATE TABLE static_ip_leases(id TEXT PRIMARY KEY,static_ip_id TEXT,subscriber_id TEXT,price_id TEXT,
      valid_until TEXT,auto_renew INTEGER DEFAULT 0,released_at TEXT);
    CREATE UNIQUE INDEX one_subscriber_static_lease ON static_ip_leases(subscriber_id) WHERE released_at IS NULL;
    INSERT INTO subscribers VALUES ('a','192.0.2.1'),('b','192.0.2.2');
    INSERT INTO static_ips VALUES ('ip-a','192.0.2.1'),('ip-b','192.0.2.2');
    INSERT INTO sessions(id,subscriber_id,ended_at) VALUES ('sa','a',NULL),('sb','b',NULL),('old','a','2026-01-01');
    INSERT INTO static_ip_leases(id,static_ip_id,subscriber_id,valid_until)
      VALUES ('la','ip-a','a','2030-01-01T00:01:00.000Z'),('lb','ip-b','b',NULL);
  `);
  protectConnection(db);
  const prepared = [];
  const prepare = db.prepare.bind(db);
  t.mock.method(db,'prepare',sql => { prepared.push(sql); return prepare(sql); });
  const commerce = createServiceCommerce({db,tx:fn=>transaction(db,fn)});
  const users = createReferenceSubscribers({db,operationKey:randomBytes(32).toString('hex'),service:{}});
  return {commerce,users,prepare,prepared};
}

test('access projections preserve cancellation and archive checks without additional profile reads', t=>{
  const {users,prepare,prepared}=fixture(t),sub={id:'a'};
  const access=row=>users.referenceAccessAllowed(sub,row);
  assert.equal(access(),true);
  const put=prepare('INSERT OR REPLACE INTO reference_subscriber_profiles VALUES(?,?,?)');
  for(const [archived_at,settings_json,allowed] of [
    [null,'{}',true],[null,'{"line_cancelled":false}',true],[null,'{"line_cancelled":true}',false],
    [null,'{"line_cancelled":1}',false],[null,'{"line_cancelled":"0"}',false],
    ['2026-01-02','{}',false],[null,'{"line_cancelled":false}',true]
  ]){
    put.run(sub.id,archived_at,settings_json);
    assert.equal(access(),allowed);
    const before=prepared.length;
    assert.equal(access({archived_at,settings_json}),allowed);
    assert.equal(prepared.length,before);
  }
  assert.throws(()=>access({archived_at:null,settings_json:'invalid'}),SyntaxError);
  assert.equal(access({archived_at:null,settings_json:null}),true);
});

test('joined static leases and lookup fallback agree at expiry, on release and with missing IPs', t=>{
  const {commerce,prepare,prepared}=fixture(t),sub={id:'a'},ip='192.0.2.1';
  const valid_until='2030-01-01T00:01:00.000Z';
  let clock=Date.parse(valid_until)-1000;
  t.mock.method(Date,'now',()=>clock);
  const check=(address,lease,expected)=>assert.equal(commerce.sessionMustReconnect(sub,{framed_ip:address},lease),expected);
  const lease={ip,valid_until};
  check(ip,lease,false);
  check('192.0.2.9',lease,true);
  check(null,lease,false);
  check('192.0.2.9',null,false);
  assert.equal(prepared.length,0);
  check('192.0.2.9',undefined,true);
  clock+=1000;
  for(const projected of [lease,undefined]){
    check(ip,projected,true);
    check('192.0.2.9',projected,false);
  }
  prepare('UPDATE static_ip_leases SET released_at=? WHERE subscriber_id=?').run(valid_until,sub.id);
  check(ip,undefined,false);
  assert.equal(prepared.length,1);
});

test('targeted and full lease sweeps reuse statements but reread targets, releases and expiry each time', t=>{
  const {commerce,prepare,prepared}=fixture(t);
  let clock=Date.parse('2030-01-01T00:00:00.000Z');
  t.mock.method(Date,'now',()=>clock);
  const flagged=()=>prepare('SELECT id FROM sessions WHERE force_disconnect=1 ORDER BY id').all().map(r=>r.id);
  commerce.reconcile(['a']);
  commerce.reconcile([]);
  assert.deepEqual(flagged(),[]);
  commerce.reconcile(['b']);
  assert.deepEqual(flagged(),['sb']);
  commerce.reconcile();
  assert.deepEqual(flagged(),['sb']);
  clock+=60000;
  prepare("UPDATE static_ip_leases SET released_at=? WHERE subscriber_id='a'").run(new Date(clock).toISOString());
  commerce.reconcile();
  assert.deepEqual(flagged(),['sb']);
  prepare("UPDATE static_ip_leases SET released_at=NULL WHERE subscriber_id='a'").run();
  commerce.reconcile();
  assert.deepEqual(flagged(),['sa','sb']);
  assert.equal(prepared.filter(sql=>sql.includes('FROM static_ip_leases')).length,2);
});
