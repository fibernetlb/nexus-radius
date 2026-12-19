import test from 'node:test';
import assert from 'node:assert/strict';
import {createUsernameColumn,usernameStatus} from '../public/username-status.js';

const day=86400000,week=7*day,server=Date.parse('2031-03-11T12:00:00Z');
const iso=ms=>new Date(ms).toISOString();

test('validity colors respect the seven-day boundary and do not infer inactivity from offline',()=>{
  const row={status:'active',online:false,valid_until:iso(server+week)};
  assert.deepEqual(usernameStatus(row,server-1).states,['offline']);
  assert.deepEqual(usernameStatus(row,server).states,['expiring']);
  assert.deepEqual(usernameStatus({...row,inactive:true},server).states,['inactive']);
  assert.deepEqual(usernameStatus({...row,online:true},server).states,['online','expiring']);
  assert.deepEqual(usernameStatus({...row,online:true,inactive:true},server+week).states,['online','expired']);
  assert.deepEqual(usernameStatus({...row,valid_until:null},server).states,['expired']);
  assert.deepEqual(usernameStatus({...row,status:'suspended'},server).states,['inactive']);
  assert.deepEqual(usernameStatus({...row,online:true,abuse:true},server).states,['online','abuse']);
  assert.deepEqual(usernameStatus({...row,abuse:true},server-1).states,['offline','abuse']);
  assert.deepEqual(usernameStatus({...row,abuse:false},server).states,['expiring']);
});

test('one local timer follows the server clock through warning and expiry and stops on navigation',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:server-3*day});
  const row={username:'test-a',online:true,valid_until:iso(server+week+20)};
  const later={username:'test-b',valid_until:iso(server+week+100)};
  const changes=[];
  const {column,stop}=createUsernameColumn({observedAt:iso(server),refresh:()=>{
    changes.push(column.liveKey(row));
    column.liveKey(later);
  }});
  column.liveKey(later);
  assert.doesNotMatch(column.liveKey(row),/expiring/);
  t.mock.timers.tick(19);
  assert.equal(changes.length,0);
  t.mock.timers.tick(1);
  assert.match(changes[0],/online.*expiring/);
  t.mock.timers.tick(80);
  assert.equal(changes.length,2);
  t.mock.timers.tick(week-80);
  assert.match(changes[2],/online.*expired/);
  stop();
  t.mock.timers.tick(100);
  assert.equal(changes.length,3);
});

test('dates beyond the maximum browser timer delay do not cause an immediate refresh loop',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:server});
  const row={username:'test-c',valid_until:iso(server+45*day)};
  let refreshed=0;
  const {column,stop}=createUsernameColumn({observedAt:iso(server),refresh:()=>refreshed++});
  column.liveKey(row);
  t.mock.timers.tick(25*day);
  assert.equal(refreshed,0);
  t.mock.timers.tick(13*day);
  assert.equal(refreshed,1);
  stop();
});
