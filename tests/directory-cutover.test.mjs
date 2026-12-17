import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import {createDirectoryCutover} from '../src/directory-cutover.mjs';

const host='192.0.2.1',other='192.0.2.2',local='198.51.100.18',remote='198.51.100.10';
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE nas(id TEXT PRIMARY KEY,ip TEXT,deleted_at TEXT);
    INSERT INTO nas VALUES('nas1','${host}',NULL),('nas2','${other}',NULL),('nas3','192.0.2.3','retired');
    CREATE TABLE sessions(nas_id TEXT,subscriber_id TEXT,ended_at TEXT);
    CREATE TABLE source_identity(kind TEXT NOT NULL,source_id TEXT NOT NULL,native_id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,details_json TEXT NOT NULL CHECK(json_valid(details_json)),PRIMARY KEY(kind,source_id)) STRICT;
    INSERT INTO source_identity VALUES('subscriber','1','new-id','synthetic','{}'),('reseller','1','reseller-id','synthetic','{}');`);
  const snap={host,status:'live',configured:true,radius_enabled:true,nas_reachable:true,nas_enabled:true};
  const state={calls:0,result:async()=>[{target:remote}]};
  const client={snapshot:()=>snap,sources(){state.calls++;return state.result();}};
  const cutover=createDirectoryCutover({db,liveTrafficClient:client,resolveLocalAddresses:async()=>new Set([local])});
  return {db,snap,state,cutover};
}

test('registered NAS without local proof allows matching, while missing schema or retired NAS fails closed',async t=>{
  const {db,cutover,state}=fixture(t);
  assert.equal(cutover(host,0),false);
  assert.equal(cutover('192.0.2.3',0),true);
  assert.equal(cutover('192.0.2.99',0),true);
  await setImmediate();
  assert.equal(state.calls,1);
  assert.equal(cutover(host,100),false);
  db.exec('DROP TABLE source_identity');
  assert.equal(cutover(host,101),true);
  assert.equal(createDirectoryCutover({db})(host,102),true);
});

test('retained accounting only counts imported subscriber identities on the matching host and survives restart',t=>{
  const {db}=fixture(t);
  const check=createDirectoryCutover({db});
  db.exec("INSERT INTO sessions VALUES('nas1','unrelated',NULL),('nas1','reseller-id',NULL),('nas2','new-id',NULL)");
  assert.equal(check(host),false);
  assert.equal(check(other),true);
  db.exec("INSERT INTO sessions VALUES('nas1','new-id','closed')");
  assert.equal(check(host),true);
  assert.equal(createDirectoryCutover({db})(host),true);
  db.exec("DELETE FROM sessions");
  assert.equal(check(host),true);
});

test('background proof is nonblocking, single-flight, rate limited and sticky for this host only',async t=>{
  const {db,cutover,snap,state}=fixture(t);
  db.exec('PRAGMA query_only=ON');
  snap.status='stale';
  assert.equal(cutover(host,0),false);
  await setImmediate();
  assert.equal(state.calls,0);
  snap.status='live';
  state.result=async()=>{throw Error('synthetic unavailable');};
  assert.equal(cutover(host,100),false);
  await setImmediate();
  assert.equal(cutover(host,10099),false);
  assert.equal(state.calls,1);
  let finish;
  state.result=()=>new Promise(resolve=>{finish=resolve;});
  assert.equal(cutover(host,10100),false);
  await setImmediate();
  assert.equal(cutover(host,25100),false);
  assert.equal(state.calls,2);
  finish([{target:null},{target:remote},{target:local}]);
  await setImmediate();
  assert.equal(cutover(host,25200),true);
  assert.equal(cutover(host,40000),true);
  assert.equal(cutover(other,40000),false);
  await setImmediate();
  assert.equal(state.calls,2);
});

test('ignore a callback from a different configured NAS',async t=>{
  const {snap,state,cutover}=fixture(t);
  state.result=async()=>{snap.host=other;return [{target:local}];};
  assert.equal(cutover(host,0),false);
  await setImmediate();
  snap.host=host;
  assert.equal(cutover(host,1000),false);
});
