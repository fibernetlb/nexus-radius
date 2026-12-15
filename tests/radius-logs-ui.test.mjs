import test from 'node:test';
import assert from 'node:assert/strict';
import {radiusLogCsv} from '../public/radius-logs.js';

const event=extra=>({id:'event-1',event_at:'2026-12-15T12:00:00.000Z',received_at:'2026-12-15T12:00:01.000Z',category:'authentication',type:'policy',code:'ACCESS_ACCEPT',severity:'info',outcome:'accepted',username:'subscriber',nas_name:'Core NAS',nas_ip:'192.0.2.10',message:'Access policy accepted.',details:{source:'policy_backend',auth_method:'PAP'},...extra});

test('RADIUS log CSV exports fixed safe columns and excludes credentials and packet attributes',()=>{
 const csv=radiusLogCsv([event({password:'NEVER_EXPORT_PASSWORD',secret:'NEVER_EXPORT_SECRET',request_packet:'NEVER_EXPORT_PACKET',details:{source:'policy_backend',password:'NEVER_EXPORT_DETAIL',attributes:{'User-Password':'NEVER_EXPORT_ATTRIBUTE'}}})]);
 assert.ok(csv.startsWith('\uFEFF"event_at","received_at","category"'));
 assert.ok(csv.includes('"Access policy accepted."'));
 assert.ok(!csv.includes('NEVER_EXPORT'));
 assert.ok(!csv.includes('auth_method'));
 assert.equal(csv.split('\r\n').length,2);
});

test('CSV spreadsheet formulas are neutralized even after whitespace and quoting is preserved',()=>{
 const csv=radiusLogCsv([event({username:' \t=SUM(1,2)',nas_name:'+cmd',message:'He said "hello", safely.'})]);
 assert.ok(csv.includes('"\' \t=SUM(1,2)"'));
 assert.ok(csv.includes('"\'+cmd"'));
 assert.ok(csv.includes('"He said ""hello"", safely."'));
});

test('Accounting uncertainty exports as unconfirmed without losing the complete page',()=>{
 const csv=radiusLogCsv([event(),event({id:'event-2',category:'accounting',type:'interim',code:'ACCT_ERROR',severity:'error',outcome:'unconfirmed',message:'Accounting outcome could not be confirmed.'})]);
 assert.equal(csv.split('\r\n').length,3);
 assert.ok(csv.includes('"unconfirmed"'));
 assert.ok(csv.includes('"ACCT_ERROR"'));
});

test('Unknown event envelopes fail closed instead of exporting unreviewed fields',()=>{
 assert.throws(()=>radiusLogCsv([event({category:'raw_packet'})]));
 assert.throws(()=>radiusLogCsv([event({severity:'debug'})]));
 assert.throws(()=>radiusLogCsv([event({event_at:'not-a-timestamp'})]));
});
