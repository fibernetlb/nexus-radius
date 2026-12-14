import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {transaction} from '../src/db.mjs';
import {createReferenceAccess,REFERENCE_ACCESS_SCHEMA} from '../src/reference-access.mjs';
import {createReferenceAuthLog,REFERENCE_AUTH_LOG_SCHEMA} from '../src/reference-auth-log.mjs';

const operationKey='ec'.repeat(32),randomId=()=>randomBytes(16).toString('hex');
function fixture(t,{key=operationKey}={}){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE resellers(id TEXT PRIMARY KEY,name TEXT,status TEXT);INSERT INTO resellers VALUES('r1','First reseller','active'),('r2','Second reseller','active');
 CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT,reseller_id TEXT REFERENCES resellers(id),email TEXT,name TEXT,status TEXT);
 INSERT INTO operators VALUES('admin','admin',NULL,'admin','Admin','active'),('op1','reseller','r1','partner1','First partner','active'),('op2','reseller','r2','partner2','Second partner','active'),('readonly','reseller','r1','readonly','Readonly','active');
 CREATE TABLE login_sessions(token_hash TEXT PRIMARY KEY,operator_id TEXT);
 CREATE TABLE subscribers(id TEXT PRIMARY KEY,username TEXT UNIQUE,reseller_id TEXT REFERENCES resellers(id));INSERT INTO subscribers VALUES('s1','known-one','r1'),('s2','known-two','r2');
 CREATE TABLE nas(id TEXT PRIMARY KEY,name TEXT,ip TEXT UNIQUE);INSERT INTO nas VALUES('n1','First NAS','192.0.2.1'),('n2','Second NAS','192.0.2.2'),('n6','IPv6 NAS','2001:db8::1');
 CREATE TABLE reference_resources(id TEXT PRIMARY KEY,kind TEXT,reseller_id TEXT,payload_json TEXT,revision INTEGER,created_by TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT);`);
 db.exec(REFERENCE_ACCESS_SCHEMA);db.exec(REFERENCE_AUTH_LOG_SCHEMA);
 const get=(sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;},all=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>db.prepare(sql).run(...args);
 const check=actor=>{if(!actor||!['admin','reseller'].includes(actor.role))throw Object.assign(new Error('Sign in'),{status:401});},clock={value:Date.parse('2031-05-10T12:00:00.000Z')},service={};
 const access=createReferenceAccess({db,get,run,check,tx:work=>transaction(db,work),randomId});
 service.authorizeApi=(actor,method,path)=>{assert.equal(method,'GET');assert.match(path,/^\/api\/reference\/users\/[A-Za-z0-9_-]+\/logs\/authentication-replies$/);return access.assertView(access.assertView(actor,'view_users'),'view_logs');};
 const ctx={db,get,all,run,check,service,tx:work=>transaction(db,work),randomId,operationKey:key,now:()=>clock.value},api=createReferenceAuthLog(ctx),admin={id:'admin',role:'admin',reseller_id:null},op1={id:'op1',role:'reseller',reseller_id:'r1'},op2={id:'op2',role:'reseller',reseller_id:'r2'},readonly={id:'readonly',role:'reseller',reseller_id:'r1'};
 const time=new Date(clock.value).toISOString();run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,?,?,NULL)','permission','permission_group','r1',JSON.stringify({name:'Log viewers',permissions:['view_users','view_logs']}),1,'admin',time,time);run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,?,?,NULL)','readonly-resource','readonly_user','r1',JSON.stringify({name:'Readonly',username:'readonly',reseller_ids:['r1'],permission_group_ids:['permission'],disabled:false}),1,'admin',time,time);run('INSERT INTO reference_operator_access VALUES(?,?,?,?,?,?)','readonly','readonly-resource','r1','admin',time,time);
 const record=(patch={})=>api.recordReply({nas_ip:'192.0.2.1',username:'known-one',reply_code:'Access-Accept',...patch});
 return{db,get,all,run,api,ctx,access,clock,admin,op1,op2,readonly,record};
}
const rows=f=>f.all('SELECT * FROM reference_auth_reply_events ORDER BY seq');

test('records only reported final replies with authoritative identity and server UTC timestamp',t=>{
 const f=fixture(t);for(const reply_code of['Access-Accept','Access-Reject','Access-Challenge']){const result=f.record({reply_code});assert.equal(result.recorded,true);assert.equal(result.event_at,'2031-05-10T12:00:00.000Z');assert.equal(result.subscriber_id,'s1');}
 const result=f.api.list(f.op1,'s1');assert.equal(result.total,3);assert.deepEqual(result.items.map(row=>row.reply_code),['Access-Challenge','Access-Reject','Access-Accept']);assert.equal(result.evidence,'freeradius_post_auth');assert.equal(result.historical_backfill,false);assert.equal(result.items.every(row=>row.username==='known-one'&&row.nas_id==='n1'),true);
 const before=rows(f);for(const reply_code of['Access-Request','Accounting-Response','Status-Server',2,'accept',null,{},['Access-Accept']])assert.throws(()=>f.record({reply_code}),{status:400});assert.deepEqual(rows(f),before);
 assert.equal(f.api.list(f.op2,'s2').total,0,'A PPP/session-independent empty history stays empty');
});

test('strict payload allowlist excludes passwords, secrets, packets, failure messages and client timestamps',t=>{
 const f=fixture(t);for(const patch of[{password:'SyntheticPPPSecret'},{'User-Password':'SyntheticPPPSecret'},{nas_secret:'SyntheticNASSecret'},{raw_packet:'00ff'},{'Module-Failure-Message':'secret-bearing failure'},{event_at:'1999-01-01T00:00:00Z'},{timestamp:1},{subscriber_id:'s2'}, {role:'admin'}])assert.throws(()=>f.record(patch),{status:400});
 for(const value of[null,[],true,'string'])assert.throws(()=>f.api.recordReply(value),{status:400});
 for(const username of['','x'.repeat(254),'\u0000name','name\nline','\ud800',null,[],{}])assert.throws(()=>f.record({username}),{status:400});
 for(const nas_ip of['localhost','192.0.2.01',' 192.0.2.1','fe80::1%eth0',null,{},'x'.repeat(65)])assert.throws(()=>f.record({nas_ip}),{status:400});assert.throws(()=>f.record({nas_ip:'198.51.100.1'}),{status:403});assert.deepEqual(rows(f),[]);
});

test('unknown usernames persist only domain-separated HMAC fingerprints, with no unkeyed offline oracle',t=>{
 const f=fixture(t),unknown='unknown"\\%{User-Password}',result=f.record({username:unknown,reply_code:'Access-Reject'}),row=rows(f)[0];assert.equal(result.subscriber_id,null);assert.equal(row.username,null);assert.equal(row.subscriber_id,null);const expected=createHmac('sha256',Buffer.from(operationKey,'hex')).update('nexus-reference-auth-reply-unknown-user-v1\0').update(JSON.stringify(unknown)).digest('hex');assert.equal(row.username_fingerprint,expected);assert.notEqual(row.username_fingerprint,createHash('sha256').update(unknown).digest('hex'));assert.equal(JSON.stringify(rows(f)).includes(unknown),false);assert.equal(JSON.stringify(result).includes(row.username_fingerprint),false);assert.equal(f.api.list(f.admin,'s1').total,0);
 f.record({username:unknown});assert.equal(rows(f)[1].username_fingerprint,expected);const other=fixture(t,{key:'ed'.repeat(32)});other.record({username:unknown});assert.notEqual(rows(other)[0].username_fingerprint,expected);
});

test('hex post-auth transport strictly decodes UTF-8 without leaking or expanding username contents',t=>{
 const f=fixture(t),encoded=Buffer.from('known-one').toString('hex');assert.equal(f.api.recordPostAuth({nas_ip:'192.0.2.1',username_hex:encoded.toUpperCase(),reply_code:'Access-Accept'}).subscriber_id,'s1');
 const unknown='"\\%{User-Password}é';f.api.recordPostAuth({nas_ip:'192.0.2.1',username_hex:Buffer.from(unknown).toString('hex'),reply_code:'Access-Reject'});assert.equal(rows(f)[1].username,null);assert.equal(JSON.stringify(rows(f)).includes(unknown),false);
 const before=rows(f);for(const username_hex of['','1','gg','ff','c0af','61'.repeat(254),null,42])assert.throws(()=>f.api.recordPostAuth({nas_ip:'192.0.2.1',username_hex,reply_code:'Access-Reject'}),{status:400});assert.throws(()=>f.api.recordPostAuth({nas_ip:'192.0.2.1',username_hex:encoded,username:'known-two',reply_code:'Access-Reject'}),{status:400});assert.throws(()=>f.api.recordPostAuth({nas_ip:'192.0.2.1',username_hex:'610062',reply_code:'Access-Reject'}),{status:400});assert.deepEqual(rows(f),before);
});

test('source NAS registration is numeric and normalized, including canonical IPv6 identities',t=>{
 const f=fixture(t);f.record({nas_ip:'2001:0db8:0000:0:0::1'});const row=rows(f)[0];assert.equal(row.nas_id,'n6');assert.equal(row.nas_ip,'2001:db8::1');f.run('UPDATE nas SET ip=\'2001:db8::2\' WHERE id=\'n6\'');assert.throws(()=>f.record({nas_ip:'2001:db8::1'}),{status:403});assert.equal(f.api.list(f.admin,'s1').items[0].nas_ip,'2001:db8::1','The observed peer IP remains a historical snapshot');
});

test('optional event IDs deduplicate by NAS and bind full event payload using separate keyed domains',t=>{
 const f=fixture(t),event_id='synthetic-request:1',first=f.record({event_id}),before=rows(f);f.clock.value+=1000;const retry=f.record({event_id});assert.equal(retry.recorded,false);assert.equal(retry.deduplicated,true);assert.equal(retry.id,first.id);assert.equal(retry.event_at,first.event_at);assert.deepEqual(rows(f),before);
 for(const patch of[{username:'known-two'},{username:'unknown-one'},{reply_code:'Access-Reject'}])assert.throws(()=>f.record({event_id,...patch}),{status:409});assert.equal(f.record({event_id,nas_ip:'192.0.2.2'}).recorded,true);assert.equal(rows(f).length,2);assert.equal(rows(f).every(row=>row.dedup_key!==event_id&&/^[a-f0-9]{64}$/.test(row.dedup_key)&&/^[a-f0-9]{64}$/.test(row.payload_hmac)),true);assert.notEqual(rows(f)[0].dedup_key,rows(f)[0].payload_hmac);
 for(const value of['',{},'x'.repeat(129),'bad\nkey','bad/key'])assert.throws(()=>f.record({event_id:value}),{status:400});f.record();f.record();assert.equal(rows(f).length,4,'No event ID means two independent reported replies, not inferred duplicate suppression');
});

test('scoped reads recheck stored actors and cannot expose another reseller or elevate a forged role',t=>{
 const f=fixture(t);f.record();f.record({username:'known-two'});assert.equal(f.api.list(f.op1,'s1').total,1);assert.equal(f.api.list(f.admin,'s2').total,1);assert.throws(()=>f.api.list(f.op1,'s2'),{status:404});assert.throws(()=>f.api.list({...f.op1,role:'admin'},'s2'),{status:401});assert.throws(()=>f.api.list({...f.op1,reseller_id:'r2'},'s2'),{status:401});assert.throws(()=>f.api.list(null,'s1'),{status:401});
 f.run('UPDATE operators SET status=\'suspended\' WHERE id=\'op1\'');assert.throws(()=>f.api.list(f.op1,'s1'),{status:401});f.run('UPDATE resellers SET status=\'suspended\' WHERE id=\'r2\'');assert.throws(()=>f.api.list(f.op2,'s2'),{status:401});
 const projected=f.api.list(f.admin,'s1').items[0];assert.deepEqual(Object.keys(projected).sort(),['event_at','id','nas_id','nas_ip','nas_name','reply_code','subscriber_id','username'].sort());
});

test('readonly linked operators require current central view_users and view_logs grants, even without read_only flag',t=>{
 const f=fixture(t);f.record();assert.equal(f.api.list(f.readonly,'s1').total,1);assert.throws(()=>f.api.list(f.readonly,'s2'),{status:404});
 const replace=permissions=>f.run('UPDATE reference_resources SET payload_json=? WHERE id=\'permission\'',JSON.stringify({permissions}));replace(['view_users']);assert.throws(()=>f.api.list({...f.readonly,permissions:['view_users','view_logs']},'s1'),{status:403});replace(['view_logs']);assert.throws(()=>f.api.list(f.readonly,'s1'),{status:403});replace(['view_users','view_logs']);assert.equal(f.api.list(f.readonly,'s1').total,1);
 const missingCentral=createReferenceAuthLog({...f.ctx,service:{}});assert.throws(()=>missingCentral.list(f.readonly,'s1'),{status:403});f.run('UPDATE reference_resources SET deleted_at=? WHERE id=\'readonly-resource\'',new Date().toISOString());assert.throws(()=>f.api.list(f.readonly,'s1'),{status:401});
});

test('inclusive UTC filters, stable ties and bounded pages expose only requested recorded events',t=>{
 const f=fixture(t);const a=f.record();f.clock.value=Date.parse('2031-05-11T00:00:00.000Z');const b=f.record({reply_code:'Access-Reject'}),c=f.record({reply_code:'Access-Challenge'});f.clock.value=Date.parse('2031-05-11T23:59:59.999Z');const d=f.record();
 const exact=f.api.list(f.admin,'s1',{from:'2031-05-11T00:00:00Z',to:'2031-05-11T00:00:00.000Z'});assert.deepEqual(exact.items.map(row=>row.id),[c.id,b.id]);assert.deepEqual(f.api.list(f.admin,'s1',{from:'2031-05-11',to:'2031-05-11'}).items.map(row=>row.id),[d.id,c.id,b.id]);assert.deepEqual(f.api.list(f.admin,'s1',{page:'2',page_size:'2'}).items.map(row=>row.id),[b.id,a.id]);assert.equal(f.api.list(f.admin,'s1',{page_size:100}).total,4);
 for(const query of[{page_size:101},{page:0},{page:1.5},{search:'known'},{from:'2031-02-30'},{to:'2031-05-11T00:00:00+00:00'},{from:'2031-05-12',to:'2031-05-11'},new URLSearchParams('page=1&page=2')])assert.throws(()=>f.api.list(f.admin,'s1',query),{status:400});
 assert.equal(f.api.handle({actor:f.admin,method:'GET',path:'/unrelated'}),undefined);assert.throws(()=>f.api.handle({actor:f.admin,method:'POST',path:'/users/s1/logs/authentication-replies'}),{status:405});assert.throws(()=>f.api.handle({actor:f.admin,method:'GET',path:'/users/%ZZ/logs/authentication-replies'}),{status:400});assert.equal(f.api.handle({actor:f.admin,method:'GET',path:'/users/s1/logs/authentication-replies',query:new URLSearchParams('page_size=1')}).data.items[0].id,d.id);
});

test('rolling retention keeps 1000 replies per known subscriber and a separate global 1000 unknown replies',t=>{
 const f=fixture(t);for(let n=0;n<1003;n++)f.record({event_id:`known-${n}`});for(let n=0;n<1002;n++)f.record({username:'unknown-'+n,event_id:`unknown-${n}`});f.record({username:'known-two'});
 assert.equal(f.get('SELECT COUNT(*) n FROM reference_auth_reply_events WHERE subscriber_id=\'s1\'').n,1000);assert.equal(f.get('SELECT COUNT(*) n FROM reference_auth_reply_events WHERE subscriber_id IS NULL').n,1000);assert.equal(f.get('SELECT COUNT(*) n FROM reference_auth_reply_events WHERE subscriber_id=\'s2\'').n,1);assert.equal(f.api.list(f.admin,'s1').total,1000);assert.equal(f.api.list(f.admin,'s2').total,1);assert.equal(rows(f).some(row=>row.username==='unknown-1'),false);assert.equal(f.record({event_id:'known-0'}).recorded,true,'Deduplication is bounded by retained history');
});

test('insert and retention are one transaction and immutable facts reject updates',t=>{
 const f=fixture(t);f.record();const before=rows(f);assert.throws(()=>f.run('UPDATE reference_auth_reply_events SET reply_code=\'Access-Reject\''),/immutable/);f.db.exec("CREATE TRIGGER synthetic_auth_retention_failure BEFORE DELETE ON reference_auth_reply_events BEGIN SELECT RAISE(ABORT,'Synthetic retention failure'); END;");
 for(let n=1;n<1000;n++)f.record();const full=rows(f);assert.throws(()=>f.record(),/Synthetic retention failure/);assert.deepEqual(rows(f),full);assert.equal(rows(f).length,1000);assert.deepEqual(rows(f)[0],before[0]);
});

test('factory requires an actual secret key and stores no preference or role mutations',t=>{
 const f=fixture(t);for(const operationKey of[undefined,'','00','not-a-secret',{},'g'.repeat(64)])assert.throws(()=>createReferenceAuthLog({...f.ctx,operationKey}),/operation key/);const before=f.all('SELECT * FROM operators ORDER BY id');f.record();f.api.list(f.admin,'s1');assert.deepEqual(f.all('SELECT * FROM operators ORDER BY id'),before);
});

test('30-day reads exclude expired facts immediately and retain the exact inclusive cutoff without rewriting recent history',t=>{
 const f=fixture(t),start=f.clock.value,old=f.record({event_id:'old-known'});f.clock.value++;const boundary=f.record({event_id:'boundary-known'});f.clock.value++;const recent=f.record({event_id:'recent-known'}),untouched=rows(f).filter(row=>row.id!==old.id);f.clock.value=start+30*86400000+1;
 const data=f.api.list(f.admin,'s1',{from:'2000-01-01',to:'2099-01-01'});assert.deepEqual(data.items.map(row=>row.id),[recent.id,boundary.id]);assert.equal(data.retention_days,30);assert.equal(data.retention_basis,'server_received_at');assert.equal(data.from,new Date(start+1).toISOString());assert.equal(data.to,new Date(f.clock.value).toISOString());assert.equal(data.retention_window.from,data.from);assert.equal(rows(f).length,3,'Visibility does not depend on cleanup completing');
 const ancient=f.api.list(f.admin,'s1',{from:'2000-01-01',to:'2000-01-02'});assert.equal(ancient.total,0);assert.equal(ancient.range_empty,true);assert.equal(ancient.from,data.from);const pruned=f.api.prune();assert.equal(pruned.deleted,1);assert.equal(pruned.has_more,false);assert.deepEqual(rows(f),untouched);assert.throws(()=>f.run('UPDATE reference_auth_reply_events SET event_at=? WHERE id=?',new Date(f.clock.value).toISOString(),recent.id),/immutable/);
});

test('recording prunes expired target and unknown pools, and expired event IDs may be reused as new facts',t=>{
 const f=fixture(t),known=f.record({event_id:'expired-id'});f.record({username:'known-two'});f.record({username:'unknown-old'});f.clock.value+=30*86400000+1;
 const fresh=f.record({event_id:'expired-id',reply_code:'Access-Reject'});assert.equal(fresh.recorded,true);assert.notEqual(fresh.id,known.id);assert.equal(f.get('SELECT COUNT(*) n FROM reference_auth_reply_events WHERE subscriber_id=\'s1\'').n,1);assert.equal(f.get('SELECT COUNT(*) n FROM reference_auth_reply_events WHERE subscriber_id=\'s2\'').n,1,'Other users are left to bounded maintenance');assert.equal(f.api.list(f.op2,'s2').total,0);f.record({username:'unknown-new'});assert.equal(f.get('SELECT COUNT(*) n FROM reference_auth_reply_events WHERE subscriber_id IS NULL').n,1);assert.equal(f.api.prune(1).deleted,1);
});

test('global age cleanup is indexed, bounded to 10,000 rows, and safe to repeat in later maintenance ticks',t=>{
 const f=fixture(t),start=f.clock.value,insert=f.db.prepare('INSERT INTO reference_auth_reply_events(id,subscriber_id,nas_id,nas_ip,username,username_fingerprint,reply_code,event_at,dedup_key,payload_hmac) VALUES(?,?,\'n1\',\'192.0.2.1\',?,NULL,\'Access-Reject\',?,NULL,?)');
 transaction(f.db,()=>{for(let user=0;user<12;user++){const id='aged-'+user,name='aged-user-'+user;f.run('INSERT INTO subscribers VALUES(?,?,\'r1\')',id,name);for(let n=0;n<900;n++)insert.run(randomId(),id,name,new Date(start).toISOString(),'a'.repeat(64));}});
 f.clock.value+=30*86400000+1;const recent=f.record(),before=f.get('SELECT COUNT(*) n FROM reference_auth_reply_events').n;assert.equal(before,10801);const first=f.api.prune(10000);assert.equal(first.deleted,10000);assert.equal(first.has_more,true);assert.equal(f.get('SELECT COUNT(*) n FROM reference_auth_reply_events').n,801);const second=f.api.prune(10000);assert.equal(second.deleted,800);assert.equal(second.has_more,false);assert.equal(f.api.prune(10000).deleted,0);assert.equal(rows(f)[0].id,recent.id);assert.ok(f.all('PRAGMA index_list(reference_auth_reply_events)').some(row=>row.name==='reference_auth_reply_age'));
 for(const value of[0,10001,1.5,'100',null,{}])assert.throws(()=>f.api.prune(value),{status:400});assert.equal(rows(f).length,1);
});

test('bounded prune failures roll back the whole cleanup batch',t=>{
 const f=fixture(t);const first=f.record();f.record({username:'known-two'});const before=rows(f);f.clock.value+=30*86400000+1;
 f.db.exec(`CREATE TRIGGER synthetic_auth_age_failure BEFORE DELETE ON reference_auth_reply_events WHEN OLD.id<>'${first.id}' BEGIN SELECT RAISE(ABORT,'Synthetic age prune failure'); END;`);assert.throws(()=>f.api.prune(2),/Synthetic age prune failure/);assert.deepEqual(rows(f),before);f.db.exec('DROP TRIGGER synthetic_auth_age_failure');assert.equal(f.api.prune(1).deleted,1);assert.equal(f.api.prune(1).deleted,1);
});
