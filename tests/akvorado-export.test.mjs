import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {snapshot,send,run} from '../scripts/akvorado-export.mjs';

const start=1700000000,end=start+180,nas='192.0.2.1';
const window={start,end,nas,coverageVerified:true,addressHistoryVerified:true};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'nexus-report-')),path=join(dir,'test.db');
 const db=new DatabaseSync(path);
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 db.exec(`CREATE TABLE nas(id,ip);
 CREATE TABLE sessions(id,subscriber_id,nas_id,acct_session_id,framed_ip,started_at,last_seen);
 CREATE TABLE accounting_admissions(session_id,reply_id);
 CREATE TABLE reference_auth_reply_events(id,nas_id,subscriber_id,reply_code,username,nas_ip);
 CREATE TABLE reference_accounting_samples(session_id,subscriber_id,observed_at,counter_reset);
 INSERT INTO nas VALUES(1,'192.0.2.1');
 INSERT INTO accounting_admissions VALUES(1,2);
 INSERT INTO reference_auth_reply_events VALUES(2,1,3,'Access-Accept','Example','192.0.2.1');`);
 const stamp=ms=>new Date(start*1000+ms).toISOString();
 db.prepare("INSERT INTO sessions VALUES(1,3,1,'abc','192.0.2.5',?,?)").run(stamp(-1000),stamp(179555));
 for(const ms of [-1000,90000,179555])db.prepare('INSERT INTO reference_accounting_samples VALUES(1,3,?,0)').run(stamp(ms));
 return {db,path};
}
test('default activation is inert',async()=>assert.equal(await run([]),'Exporter disabled'));
test('read-only, precise, minimal NAS snapshot',t=>{
 const {path}=fixture(t),before=readFileSync(path);
 assert.deepEqual(snapshot(path,window),{schema:2,complete:true,coverage_start_us:start*1e6,coverage_end_us:end*1e6,
 sessions:[{username:'Example',ip:'192.0.2.5',nas,sid:'abc',verified:true,start_us:start*1e6,end_us:start*1e6+179555000}]});
 assert.deepEqual(readFileSync(path),before);
 for(const patch of [{coverageVerified:false},{addressHistoryVerified:false},{end:start},{end:start+3601}])assert.throws(()=>snapshot(path,{...window,...patch}));
 assert.throws(()=>snapshot(path,window,end*1000));
});
for(const sql of ['DELETE FROM accounting_admissions','DELETE FROM reference_auth_reply_events',
 "UPDATE reference_auth_reply_events SET reply_code='Access-Reject'",
 'UPDATE reference_accounting_samples SET counter_reset=1',
 'DELETE FROM reference_accounting_samples WHERE rowid=2',
 "INSERT INTO sessions SELECT id,subscriber_id,nas_id,'other',framed_ip,started_at,last_seen FROM sessions",
 "UPDATE sessions SET framed_ip=NULL"]){
 test('blocks unsafe snapshot '+sql.slice(0,48),t=>{
  const {db,path}=fixture(t);db.exec(sql);assert.throws(()=>snapshot(path,window));
 });
}
test('mutual TLS, create-only upload and no redirects',async()=>{
 const tls={ca:'ca',cert:'cert',key:'key'};
 const mock=statusCode=>(opts,callback)=>{
  assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.headers['If-None-Match'],'*');
  assert.equal(opts.method,'PUT');assert.match(opts.path,/^\/nexus-sessions\/[a-f0-9]{64}\.json$/);
  const req=new EventEmitter();
  req.end=()=>{const res=Object.assign(new EventEmitter(),{statusCode,resume(){}});
    callback(res);res.emit('end');req.emit('close');};
  return req;
 };
 await send({},'192.168.1.30',tls,mock(201));
 await assert.rejects(send({},'192.168.1.30',tls,mock(302)));
 assert.throws(()=>send({},'example.com',tls,mock(201)));
});
