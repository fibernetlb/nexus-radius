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
 const csv=radiusLogCsv([event({username:'  =SUM(1,2)',nas_name:'+cmd',message:'He said "hello", safely.'})]);
 assert.ok(csv.includes('"\'  =SUM(1,2)"'));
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

test('attempted usernames and NAS-reported MACs have separate fixed CSV columns',()=>{
 const csv=radiusLogCsv([event({user_id:null,username:'unknown-subscriber',mac_address:'AA:BB:CC:DD:EE:FF',details:{source:'policy_backend',mac_address:'AA:BB:CC:DD:EE:FF'}})]);
 assert.ok(csv.includes('"username","mac_address","nas_name"'));
 assert.ok(csv.includes('"unknown-subscriber","AA:BB:CC:DD:EE:FF","Core NAS"'));
 assert.equal(csv.split('\r\n').length,2);
});

test('full 253-byte attempted usernames are preserved without the former 160-character truncation',()=>{
 for(const username of['u'.repeat(253),'漢'.repeat(84)+'a']){
  assert.equal(new TextEncoder().encode(username).length,253);
  assert.ok(radiusLogCsv([event({user_id:null,username,mac_address:null})]).includes('"'+username+'",""'));
 }
 assert.throws(()=>radiusLogCsv([event({username:'u'.repeat(254)})]));
 assert.throws(()=>radiusLogCsv([event({username:'漢'.repeat(85)})]));
 assert.throws(()=>radiusLogCsv([event({username:String.fromCharCode(0xd800)})]));
});

test('legacy unknown usernames and missing MACs remain empty instead of inventing identity',()=>{
 const legacy=radiusLogCsv([event({username:null,mac_address:undefined,user_id:null})]);
 assert.ok(legacy.includes('"accepted","","","Core NAS"'));
 assert.ok(!legacy.includes('Not recorded'));
 assert.ok(!legacy.includes('Not reported'));
});

test('unknown attempted username formulas stay neutralized and arbitrary MAC strings cannot be exported',()=>{
 const csv=radiusLogCsv([event({user_id:null,username:'=1+1',mac_address:'00:11:22:33:44:55'})]);
 assert.ok(csv.includes('"\'=1+1","00:11:22:33:44:55"'));
 for(const mac_address of['not-a-mac','=1+1','aa:bb:cc:dd:ee:ff','AA-BB-CC-DD-EE-FF','AA:BB:CC:DD:EE:FF extra',{'Calling-Station-Id':'AA:BB:CC:DD:EE:FF'}]){
  assert.throws(()=>radiusLogCsv([event({mac_address})]));
 }
});


test('attempted username control characters fail closed without silently changing identity',()=>{
 for(const username of['','user\nname','user\tname','user'+String.fromCharCode(0x85)+'name'])assert.throws(()=>radiusLogCsv([event({username})]));
});

test('confirmed credential mismatch keeps its fixed diagnostic message in CSV',()=>{
 const csv=radiusLogCsv([event({type:'reply',code:'AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH',severity:'warning',outcome:'rejected',message:'Authentication rejected: password verification failed.',details:{source:'freeradius_post_auth',reason:'credential_mismatch'}})]);
 assert.ok(csv.includes('Authentication rejected: password verification failed.'));
 assert.ok(csv.includes('AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH'));
});
