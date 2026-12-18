import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServicePolicies, SERVICE_POLICY_SCHEMA } from '../src/service-policies.mjs';
import { directionSchema } from '../src/flow-directions.mjs';
import { protectConnection } from '../src/sql-policy.mjs';

const admin = {role:'admin'};
const nets = ['203.0.113.0/24','203.0.113.64/26','2001:db8::/32'];
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE subscribers(id TEXT PRIMARY KEY);
    CREATE TABLE plans(id TEXT PRIMARY KEY);
    CREATE TABLE daily_usage(subscriber_id TEXT,day TEXT,chargeable_bytes INTEGER);
    CREATE TABLE reference_settings(section TEXT PRIMARY KEY,payload_json TEXT NOT NULL);
    INSERT INTO plans VALUES('one'),('two');
    INSERT INTO subscribers VALUES('subscriber');
    ${SERVICE_POLICY_SCHEMA}
    ${directionSchema('policy_monthly_usage')}
    ALTER TABLE service_counter_usage ADD COLUMN peak_quota_bytes INTEGER CHECK(peak_quota_bytes BETWEEN 0 AND chargeable_bytes);`);
  protectConnection(db);
  const policies = createServicePolicies({db,check:()=>{}});
  const group = policies.createCounter(admin,{name:'Quota group',subnets:nets,plan_ids:['one'],action:'bypass',free_percent:50});
  const queue = policies.createTrafficQueue(admin,{name:'Traffic group',subnets:nets});
  const flow = (extra={}) => policies.onFlow({sub:{id:'subscriber'},plan:{id:'one'},direction:'download',
    bytes:101,remote_ip:'203.0.113.65',time:Date.parse('2030-01-12T14:00:00Z'),split_usage:true,...extra});
  const read = () => [
    db.prepare('SELECT * FROM service_counter_usage').get(),
    db.prepare('SELECT * FROM traffic_queue_usage').get(),
    db.prepare('SELECT * FROM policy_monthly_usage').get()
  ];
  return {db,policies,flow,read,queue,group};
}

test('one subnet lookup preserves nested prefixes, distinct queues, plan scope and live edits',t=>{
  const {policies,flow,read,group,queue}=fixture(t);
  assert.equal(flow().chargeable_bytes,51);
  assert.equal(flow({plan:{id:'two'}}).chargeable_bytes,101);
  assert.equal(flow({remote_ip:'2001:db8::1',counters_enabled:false}).chargeable_bytes,0);
  assert.deepEqual(read().map(row=>row.download_bytes??row.chargeable_bytes),[101,303,152]);
  policies.updateTrafficQueue(admin,queue.id,{subnets:['192.0.2.0/24']});
  policies.updateCounter(admin,group.id,{free_percent:100});
  assert.equal(flow({remote_ip:'2001:db8::1'}).network_bypass_bytes,101);
  assert.deepEqual(read().map(row=>row.download_bytes??row.chargeable_bytes),[202,303,152]);
  policies.updateCounter(admin,group.id,{enabled:false});
  assert.equal(flow().chargeable_bytes,101);
  assert.deepEqual(read().map(row=>row.download_bytes??row.chargeable_bytes),[202,303,253]);
});

test('stored usage guards accept the exact ceiling, reject overflow and roll back earlier deltas',t=>{
  const {db,flow,read}=fixture(t);
  flow();
  const max=Number.MAX_SAFE_INTEGER;
  db.prepare('UPDATE service_counter_usage SET download_bytes=?').run(max-101);
  db.prepare('UPDATE policy_monthly_usage SET chargeable_bytes=?').run(max-51);
  flow();
  const before=read();
  assert.equal(before[0].download_bytes,max);
  assert.equal(before[2].chargeable_bytes,max);
  assert.throws(()=>flow(),/Usage exceeds safe integer capacity/);
  assert.deepEqual(read(),before);
  assert.throws(()=>flow({direction:'upload'}),/Monthly usage exceeds safe integer capacity/);
  assert.deepEqual(read(),before);
  db.exec('UPDATE policy_monthly_usage SET chargeable_bytes=0.5');
  const malformed=read();
  assert.throws(()=>flow({direction:'upload'}),/Monthly usage exceeds safe integer capacity/);
  assert.deepEqual(read(),malformed);
});

test('fractional bypass still rounds up once per flow beyond the exact product limit',t=>{
  const {policies,group,flow}=fixture(t);
  policies.updateCounter(admin,group.id,{free_percent:27});
  const result=flow({bytes:999999999999937});
  const charged=Number((999999999999937n*73n+99n)/100n);
  assert.equal(result.chargeable_bytes,charged);
  assert.equal(result.network_bypass_bytes,999999999999937-charged);
});
