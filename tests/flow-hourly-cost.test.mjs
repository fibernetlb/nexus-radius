import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createReferenceTelemetry, REFERENCE_TELEMETRY_SCHEMA } from '../src/reference-telemetry.mjs';
import { directionSchema } from '../src/flow-directions.mjs';

const HOUR = 3600000;
const now = Date.parse('2026-12-18T23:59:00Z');
const iso = value => new Date(value).toISOString();

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE subscribers(id TEXT PRIMARY KEY,plan_id TEXT);
    INSERT INTO subscribers VALUES('user1','plan1');
    ${REFERENCE_TELEMETRY_SCHEMA}
    ${directionSchema('reference_hourly_usage')}`);
  const api = createReferenceTelemetry({db, now: () => now});
  const flow = {subscriber_id:'user1', plan_id:'plan1', policy_day:'2026-12-18', timestamp:now,
    chargeable_bytes:10, bypass_bytes:5, direction:'download'};
  function ingest(...records) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const pending = api.createFlowWrites();
      const result = records.map(r => api.recordFlow({...flow, ...r}, pending));
      pending.flush();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  const rows = () => db.prepare('SELECT * FROM reference_hourly_usage ORDER BY hour_utc').all();
  return {db,ingest,rows};
}

test('hourly totals promote to separate policy days in order and validate each subsequent record', t => {
  const {db,ingest,rows} = fixture(t);
  ingest({});
  ingest({direction:'upload'}, {policy_day:'2026-12-19'}, {});
  const [row] = rows();
  assert.deepEqual(JSON.parse(row.dimensions_json), [
    {plan_id:'plan1',policy_day:'2026-12-18',chargeable_bytes:30,bypass_bytes:15},
    {plan_id:'plan1',policy_day:'2026-12-19',chargeable_bytes:10,bypass_bytes:5}
  ]);
  assert.deepEqual([row.chargeable_download_bytes,row.chargeable_upload_bytes,row.bypass_download_bytes,row.bypass_upload_bytes],[30,10,15,5]);
  for (const bad of [{policy_day:null}, {policy_day:'2026-02-29'}, {plan_id:'plan2'}, {direction:'other'},
    {bypass_bytes:-1}, {timestamp:now+300001}, {chargeable_bytes:Number.MAX_SAFE_INTEGER}]) {
    assert.throws(() => ingest({},bad), {status:400});
    assert.deepEqual(rows(),[row]);
  }
  db.exec("UPDATE subscribers SET plan_id='plan2'");
  ingest({plan_id:'plan2'});
  assert.deepEqual(JSON.parse(rows()[0].dimensions_json).at(-1),
    {plan_id:'plan2',policy_day:'2026-12-18',chargeable_bytes:10,bypass_bytes:5});
});

test('hourly legacy row with partial attribution retains null directions and independent dimension totals', t => {
  const {db,ingest,rows} = fixture(t);
  ingest({});
  db.exec('UPDATE reference_hourly_usage SET chargeable_bytes=100,bypass_bytes=50,chargeable_download_bytes=NULL,bypass_upload_bytes=NULL');
  ingest({direction:'upload'});
  const [row] = rows();
  assert.deepEqual([row.chargeable_bytes,row.bypass_bytes,row.chargeable_download_bytes,row.bypass_upload_bytes],[110,55,null,null]);
  assert.deepEqual(JSON.parse(row.dimensions_json),[
    {plan_id:'plan1',policy_day:'2026-12-18',chargeable_bytes:20,bypass_bytes:10}
  ]);
  const update = db.prepare('UPDATE reference_hourly_usage SET dimensions_json=?');
  const full = Array.from({length:32},(_,i)=>({plan_id:'other-'+i,policy_day:'2026-12-18',chargeable_bytes:1,bypass_bytes:0}));
  update.run(JSON.stringify(full));
  assert.throws(() => ingest({}),{status:429});
  update.run('{}');
  assert.throws(() => ingest({}),{status:500});
});

test('retention advances across pending hours, even if the first hour was skipped or no row previously existed', t => {
  const {ingest,rows} = fixture(t);
  const old = {timestamp:now-743*HOUR};
  const next = {timestamp:now+60000};
  const skip = {timestamp:now-744*HOUR};
  const results = ingest(skip,old,{},next,old);
  assert.deepEqual(results.map(r=>r.recorded),[false,true,true,true,false]);
  const hours = () => rows().map(row=>row.hour_utc);
  const expected = [iso(Math.floor(now/HOUR)*HOUR),iso(now+60000)];
  assert.deepEqual(hours(),expected);
  assert.deepEqual(ingest(old,{},next).map(r=>r.recorded),[false,true,true]);
  assert.deepEqual(hours(),expected);
  assert.deepEqual(rows().map(row=>row.chargeable_bytes),[20,20]);
});
