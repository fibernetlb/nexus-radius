import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

const key='b7'.repeat(32),password='SyntheticRadiusLogAdmin!123';
function fixture(t,options={}){
 let time=Date.parse('2033-03-15T12:00:00.000Z');t.mock.method(Date,'now',()=>time);
 const s=createService({encryptionKey:key,timezone:'UTC',adminEmail:'radius-log-admin',adminPassword:password,radiusLogging:true,...options});t.after(()=>s.close());const actor=s.login('radius-log-admin',password).actor;
 const plan=s.createPlan(actor,{name:'Synthetic log plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const nas=s.createNas(actor,{name:'Synthetic recorded NAS',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:'SyntheticRadiusSharedSecret!'}),user=s.createSubscriber(actor,{name:'Synthetic log subscriber',username:'synthetic-radius-user',password:'SyntheticPPPSecret!',plan_id:plan.id});
 const invoice=s.listInvoices(actor)[0];s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:'SYNTHETIC-RADIUS-LOGS'});
 const attributes={'NAS-IP-Address':nas.ip,'User-Name':user.username,'User-Password':'SyntheticPPPSecret!'};
 const read=(query={},who=actor,path='/radius-logs')=>s.referenceRequest({actor:who,method:'GET',path,query,body:{}}).data;
 const account=(extra={})=>s.accounting({...attributes,'Acct-Status-Type':'Start','Acct-Session-Id':'synthetic-radius-session','Framed-IP-Address':'100.64.242.2','Event-Timestamp':new Date(time).toISOString(),...extra});
 const flush=()=>s.flushRadiusLogs();return{s,actor,plan,nas,user,attributes,read,account,flush,advance:ms=>time+=ms};
}

test('actual policy lookups and validated terminal replies are distinct facts and expose no credentials or raw attributes',t=>{
 const f=fixture(t);assert.ok(f.s.authorize(f.attributes)['control:Cleartext-Password']);
 f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:Buffer.from(f.user.username).toString('hex'),reply_code:'Access-Reject'});
 assert.throws(()=>f.s.authorize({...f.attributes,'User-Name':'SyntheticUnknownNeverPublic'}),{status:404});f.flush();
 const rows=f.read().items;assert.equal(rows.filter(row=>row.code==='AUTH_POLICY_ALLOWED').length,1);assert.equal(rows.filter(row=>row.code==='AUTH_ACCESS_REJECT').length,1);assert.equal(rows.filter(row=>row.code==='AUTH_ACCESS_ACCEPT').length,0);
 assert.equal(rows.find(row=>row.code==='AUTH_POLICY_REJECTED').details.reason,'subscriber_unknown');assert.equal(rows.find(row=>row.code==='AUTH_POLICY_ALLOWED').details.auth_method,'PAP');
 const publicJson=JSON.stringify(f.read());assert.equal(rows.find(row=>row.code==='AUTH_POLICY_REJECTED').username,'SyntheticUnknownNeverPublic');for(const value of['SyntheticPPPSecret!','SyntheticRadiusSharedSecret!',key,'Cleartext-Password','User-Password','username_fingerprint'])assert.equal(publicJson.includes(value),false);
});

test('actual attempted names and NAS-supplied MACs survive REST and hex post-auth without subscriber-device fallback',t=>{
 const f=fixture(t),unknown='محاولة_%! '+('x'.repeat(130)),hex=value=>Buffer.from(value).toString('hex');
 assert.throws(()=>f.s.authorize({'NAS-IP-Address':f.nas.ip,'User-Name':{value:[unknown]},'User-Password':{value:['SensitiveAttemptCredential!']},'Calling-Station-Id':{value:['aabb.ccdd.eeff']}}),{status:404});
 f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:hex(unknown),reply_code:'Access-Reject',calling_station_id_hex:hex('aa-bb-cc-dd-ee-ff')});
 for(const value of['','not a MAC','aa:bb:cc:dd:ee','\ufffd'])f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:hex(f.user.username),reply_code:'Access-Reject',calling_station_id_hex:hex(value)});
 f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:hex(f.user.username),reply_code:'Access-Reject',calling_station_id_hex:'ff'});
 f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:hex(f.user.username),reply_code:'Access-Reject'});
 f.s.authorize({...f.attributes,'Calling-Station-Id':'aabbccddeeff'});f.s.authorize(f.attributes);
 f.s.referenceRequest({actor:f.actor,method:'POST',path:`/users/${f.user.id}/actions/bind-mac`,body:{request_id:randomUUID(),mac_address:'12:34:56:78:9A:BC'}});
 f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:hex(f.user.username),reply_code:'Access-Reject'});f.flush();
 const attempted=f.read({user:unknown});assert.equal(attempted.total,2);assert.ok(attempted.items.every(row=>row.user_id===null&&row.username===unknown&&row.mac_address==='AA:BB:CC:DD:EE:FF'));
 assert.equal(attempted.items.find(row=>row.type==='policy').details.auth_method,'PAP');assert.equal(f.read({q:'AA:BB:CC:DD:EE:FF'}).total,3);
 const known=f.read({user:f.user.username}).items;assert.equal(known.filter(row=>row.mac_address===null).length,8);assert.ok(known.filter(row=>row.mac_address===null).every(row=>row.details.mac_address===undefined));assert.equal(JSON.stringify(known).includes('12:34:56:78:9A:BC'),false);
 const exported=f.read({user:unknown},f.actor,'/radius-logs/export');assert.deepEqual(exported.items,attempted.items);for(const secret of['SensitiveAttemptCredential!','SyntheticPPPSecret!','SyntheticRadiusSharedSecret!',key,'username_fingerprint','calling_station_id_hex'])assert.equal(JSON.stringify(exported).includes(secret),false);
});

test('malformed MAC transport and forbidden post-auth fields cannot invent terminal facts',t=>{
 const f=fixture(t),base={nas_ip:f.nas.ip,username_hex:Buffer.from(f.user.username).toString('hex'),reply_code:'Access-Accept'};
 for(const calling_station_id_hex of['z1','a','00'.repeat(254),null,123])assert.throws(()=>f.s.recordRadiusPostAuth({...base,calling_station_id_hex}),{status:400});
 for(const field of['password','User-Password','raw','attributes'])assert.throws(()=>f.s.recordRadiusPostAuth({...base,calling_station_id_hex:'', [field]:'SensitiveForbiddenCallback!'}),{status:400});
 assert.throws(()=>f.s.recordRadiusPostAuth(Object.assign(Object.create({}),base,{calling_station_id_hex:''})),{status:400});
 f.flush();assert.equal(f.read().items.filter(row=>row.type==='reply').length,0);assert.equal(f.read().items.filter(row=>row.code==='POST_AUTH_CAPTURE_FAILED').length,10);assert.equal(JSON.stringify(f.read()).includes('SensitiveForbiddenCallback!'),false);
});

test('only an explicit confirmed reject classification gets the fixed password-verification result',t=>{
 const f=fixture(t),base={nas_ip:f.nas.ip,username_hex:Buffer.from(f.user.username).toString('hex'),reply_code:'Access-Reject'};
 f.s.recordRadiusPostAuth(base);f.s.recordRadiusPostAuth({...base,auth_failure:'unclassified'});
 const confirmed={...base,auth_failure:'credential_mismatch',event_id:'confirmed-password-result'};f.s.recordRadiusPostAuth(confirmed);f.s.recordRadiusPostAuth(confirmed);
 for(const reply_code of['Access-Accept','Access-Challenge'])f.s.recordRadiusPostAuth({...base,reply_code,auth_failure:'unclassified'});
 f.flush();const rows=f.read({category:'authentication'}).items;
 const failures=rows.filter(row=>row.code==='AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH');assert.equal(failures.length,1);assert.equal(failures[0].message,'Authentication rejected: password verification failed.');assert.equal(failures[0].outcome,'rejected');assert.equal(failures[0].details.reason,'credential_mismatch');
 const generic=rows.filter(row=>row.code==='AUTH_ACCESS_REJECT');assert.equal(generic.length,2);assert.ok(generic.every(row=>row.details.reason===undefined));assert.equal(rows.length,5);assert.equal(f.read({q:'password verification failed'}).total,1);
 assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM reference_auth_reply_events').get().n,5);assert.equal(JSON.stringify(rows).includes('Module-Failure-Message'),false);
});

test('failure enums, contradictory replies and non-plain original callback objects fail before metadata stripping',t=>{
 const f=fixture(t),base={nas_ip:f.nas.ip,username_hex:Buffer.from(f.user.username).toString('hex'),reply_code:'Access-Reject',calling_station_id_hex:''};
 for(const auth_failure of['password','CREDENTIAL_MISMATCH','',null,undefined,123,true,{}])assert.throws(()=>f.s.recordRadiusPostAuth({...base,auth_failure}),{status:400});
 for(const reply_code of['Access-Accept','Access-Challenge','invented'])assert.throws(()=>f.s.recordRadiusPostAuth({...base,reply_code,auth_failure:'credential_mismatch'}),{status:400});
 const array=Object.assign([],base),instance=Object.assign(new class Callback {},base);let accessed=false;
 for(const value of[array,instance]){Object.defineProperty(value,'auth_failure',{enumerable:true,get(){accessed=true;throw new Error('Sensitive callback getter must not run');}});assert.throws(()=>f.s.recordRadiusPostAuth(value),{status:400});}
 assert.equal(accessed,false);f.flush();assert.equal(f.read().items.filter(row=>row.type==='reply').length,0);assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM reference_auth_reply_events').get().n,0);assert.equal(JSON.stringify(f.read()).includes('Sensitive callback getter'),false);
 const valid=Object.assign(Object.create(null),base,{auth_failure:'unclassified'});assert.doesNotThrow(()=>f.s.recordRadiusPostAuth(valid));
});

test('legacy-valid nondisplay usernames still produce global terminal facts with no reconstructed name',t=>{
 const f=fixture(t),name='legacy\u0085subscriber';
 const result=f.s.recordRadiusPostAuth({nas_ip:f.nas.ip,username_hex:Buffer.from(name).toString('hex'),reply_code:'Access-Reject',auth_failure:'unclassified',calling_station_id_hex:Buffer.from('aa-bb-cc-dd-ee-ff').toString('hex')});assert.equal(result.recorded,true);f.flush();
 const rows=f.read({category:'authentication'}).items;assert.equal(rows.length,1);assert.equal(rows[0].code,'AUTH_ACCESS_REJECT');assert.equal(rows[0].username,null);assert.equal(rows[0].user_id,null);assert.equal(rows[0].mac_address,'AA:BB:CC:DD:EE:FF');assert.equal(rows[0].nas_id,f.nas.id);assert.equal(JSON.stringify(rows).includes(name),false);
 const legacy=f.s.db.prepare('SELECT username,username_fingerprint FROM reference_auth_reply_events').get();assert.equal(legacy.username,null);assert.match(legacy.username_fingerprint,/^[a-f0-9]{64}$/);
});

test('invalid or conflicting post-auth callbacks never invent terminal facts; valid explicit event replay deduplicates',t=>{
 const f=fixture(t),payload={nas_ip:f.nas.ip,username_hex:Buffer.from(f.user.username).toString('hex'),reply_code:'Access-Accept',event_id:'synthetic-callback-1'};
 f.s.recordRadiusPostAuth(payload);f.s.recordRadiusPostAuth(payload);
 for(const value of[{...payload,event_id:'bad id with spaces'},{...payload,reply_code:'Access-Reject'},{...payload,nas_ip:'127.0.0.99',event_id:'unknown-nas'},{...payload,event_id:'new-id',password:'NeverAccepted'},{...payload,event_id:'bad-code',reply_code:'invented'},{...payload,event_id:'bad-hex',username_hex:'not-hex'}])assert.throws(()=>f.s.recordRadiusPostAuth(value));
 f.flush();const rows=f.read().items;assert.equal(rows.filter(row=>row.code==='AUTH_ACCESS_ACCEPT').length,1);assert.equal(rows.filter(row=>row.code==='AUTH_ACCESS_REJECT').length,0);assert.equal(rows.filter(row=>row.code==='POST_AUTH_CAPTURE_FAILED').length,6);
});

test('accounting lifecycle and actual ignored/rejected outcomes are retained without replacing measured native state',t=>{
 const f=fixture(t);f.account();f.advance(10000);f.account({'Acct-Status-Type':'Interim-Update','Acct-Session-Time':10,'Acct-Input-Octets':100,'Acct-Output-Octets':200});
 f.account({'Acct-Status-Type':'Interim-Update','Acct-Session-Time':1,'Event-Timestamp':new Date(Date.now()-5000).toISOString()});
 f.account({'Acct-Status-Type':'Stop','Acct-Session-Time':10});
 f.s.accounting({'NAS-IP-Address':f.nas.ip,'Acct-Status-Type':'Accounting-On'});f.s.accounting({'NAS-IP-Address':f.nas.ip,'Acct-Status-Type':'Accounting-Off'});
 assert.throws(()=>f.account({'NAS-IP-Address':'127.0.0.99'}),{status:403});f.flush();
 const rows=f.read({category:'accounting'}).items;for(const code of['ACCT_START_ACCEPTED','ACCT_INTERIM_ACCEPTED','ACCT_STOP_ACCEPTED','ACCT_ON_ACCEPTED','ACCT_OFF_ACCEPTED','ACCT_REPLAY_IGNORED','ACCT_REJECTED'])assert.equal(rows.filter(row=>row.code===code).length,1,code);
 assert.equal(rows.find(row=>row.code==='ACCT_REPLAY_IGNORED').outcome,'ignored');assert.equal(rows.find(row=>row.code==='ACCT_REJECTED').details.reason,'nas_unregistered');
 const session=f.s.listSessions(f.actor)[0];assert.equal(session.input_bytes,100);assert.equal(session.output_bytes,200);assert.ok(session.ended_at);assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM daily_usage').get().n,0);
});

test('actual queued action identities support safe CoA attempt/result evidence without persisting packet secrets or arbitrary errors',t=>{
 const f=fixture(t);f.account();const action=f.s.pendingActions()[0];assert.ok(action);
 f.s.logRadiusAction(action.id,'COA_ATTEMPT');f.s.logRadiusAction(action.id,'COA_NAK',{error_cause:503});f.s.logRadiusAction(action.id,'COA_TIMEOUT');f.flush();
 const rows=f.read({category:'coa'}).items;assert.equal(rows.length,3);assert.ok(rows.every(row=>row.user_id===f.user.id&&row.nas_id===f.nas.id&&row.details.action_id===action.id));assert.equal(rows.find(row=>row.code==='COA_NAK').details.error_cause,503);assert.equal(rows.find(row=>row.code==='COA_ATTEMPT').message.includes('was sent'),false);
 assert.equal(JSON.stringify(rows).includes(action.secret),false);assert.equal(JSON.stringify(rows).includes('radius_attributes'),false);
});

test('all log sources require the current stored administrator and support strict bounded literal filters',t=>{
 const f=fixture(t),partner=f.s.createReseller(f.actor,{name:'Log reader denied',email:'radius-logs-reseller@example.test',password:'SyntheticReseller!123'}),scoped=f.s.login(partner.email,'SyntheticReseller!123').actor;
 for(const who of[scoped,{...scoped,role:'admin',reseller_id:null}])assert.throws(()=>f.read({},who),{status:403});
 for(const query of[{path:'/etc/passwd'},{category:'debug'},{severity:'trace'},{outcome:'anything'},{q:'x'.repeat(121)},{q:'\n'},{user:'x'.repeat(254)},{user:'é'.repeat(127)},{user:'bad\ud800name'},{page:0},{page_size:101},{snapshot:-1},{from:'2033-02-30'},{from:'2033-03-20',to:'2033-03-01'}])assert.throws(()=>f.read(query),{status:400});
 f.s.authorize(f.attributes);f.flush();assert.equal(f.read({q:'policy lookup allowed'}).total,1);assert.equal(f.read({q:'policy'}).total,1);assert.equal(f.read({q:'%'}).total,0);assert.equal(f.read({q:'_'}).total,1,'Literal underscore matches the fixed event code');assert.equal(f.read({user:f.user.id,nas_id:f.nas.id,severity:'info'}).total,1);
 f.s.db.prepare("UPDATE operators SET status='suspended' WHERE id=?").run(f.actor.id);assert.throws(()=>f.read(),{status:401});
});

test('page snapshots are stable across live insertions and bounded export applies the exact same filters',t=>{
 const f=fixture(t);for(let index=0;index<5;index++){f.s.logRadiusOperationalEvent(index%2?'SERVICE_STOPPING':'SERVICE_STARTED',{source:'node_service'});f.advance(1);}f.flush();
 const first=f.read({page_size:2}),oldIds=f.read({page_size:100}).items.map(row=>row.id);f.s.logRadiusOperationalEvent('LISTENER_FAILED',{source:'node_service'});f.flush();
 const second=f.read({page:2,page_size:2,snapshot:first.snapshot,from:first.from,to:first.to});assert.deepEqual(second.items.map(row=>row.id),oldIds.slice(2,4));assert.equal(second.total,5);assert.equal(f.read().total,6);
 const exported=f.read({snapshot:first.snapshot,from:first.from,to:first.to},f.actor,'/radius-logs/export');assert.deepEqual(exported.items.map(row=>row.id),oldIds);assert.equal(exported.truncated,false);assert.equal(exported.limit,10000);
});

test('sidecar outage and non-Error failures do not replace authentication/accounting behavior or leak filesystem diagnostics',t=>{
 const f=fixture(t,{radiusLogPath:join(tmpdir(),'nonexistent-radius-log-directory-'+randomUUID(),'radius-events.sqlite')});
 assert.ok(f.s.authorize(f.attributes)['control:Cleartext-Password']);assert.doesNotThrow(()=>f.account());assert.equal(f.read().coverage.available,false);assert.ok(f.read().coverage.dropped_events>=2);
 const original=f.s.db.prepare;f.s.db.prepare=()=>{throw null;};let caught=false;try{f.s.authorize(f.attributes);}catch(error){caught=true;assert.equal(error,null);}finally{f.s.db.prepare=original;}assert.equal(caught,true);
 const result=JSON.stringify(f.read());assert.equal(result.includes('nonexistent-radius-log-directory'),false);assert.equal(result.includes('ENOENT'),false);
});

test('default createService and renderer-style probes do not create a persistent operational sidecar or alter the business schema',t=>{
 const parent=realpathSync(tmpdir()),directory=mkdtempSync(join(parent,'radius-log-default-')),file=join(directory,'application.sqlite');let s;
 t.after(()=>{s?.close();const checked=realpathSync(directory);assert.equal(dirname(checked),parent);assert.ok(basename(checked).startsWith('radius-log-default-'));rmSync(checked,{recursive:true,force:true,maxRetries:3});});
 s=createService({dbPath:file,encryptionKey:key,adminEmail:'default-log-probe',adminPassword:password});assert.equal(existsSync(join(directory,'radius-events.sqlite')),false);assert.equal(s.db.prepare('PRAGMA user_version').get().user_version,26);
 const tables=s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name);
 assert.equal(tables.length,99);assert.ok(tables.includes('recharge_schedule'));
 assert.ok(tables.includes('subreseller_markups'));
 assert.ok(tables.includes('subreseller_service_markups'));
 assert.ok(tables.includes('company_debt_details')&&tables.includes('company_bill_wallets')&&tables.includes('company_share_entries')&&tables.includes('company_share_rules'));
 assert.ok(tables.includes('company_categories')&&tables.includes('company_directory')&&tables.includes('company_bandwidth_rates'));
 assert.deepEqual(tables.filter(t=>t.startsWith('lb_abuse_')).sort(),
   ['lb_abuse_baseline','lb_abuse_cases','lb_abuse_days','lb_abuse_settings']);
 assert.equal(s.db.prepare('SELECT count(*) n FROM lb_abuse_settings').get().n,0);
 assert.ok(tables.includes('flow_address_revisions'));
});
