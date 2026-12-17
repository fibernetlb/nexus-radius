import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { secretBox, hashPassword, verifyPassword } from '../src/security.mjs';
import { REFERENCE_AUTH_SCHEMA, createReferenceAuth, encodeBase32, decodeBase32, generateTotpCode } from '../src/reference-auth.mjs';

const PASSWORD='Auth Password!123';
const RFC_SECRET='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
function fixture(t,{injected=false}={}) {
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT NOT NULL,status TEXT NOT NULL,password_hash TEXT NOT NULL,email TEXT NOT NULL,name TEXT NOT NULL);
 CREATE TABLE login_sessions(token_hash TEXT PRIMARY KEY,operator_id TEXT NOT NULL REFERENCES operators(id),expires_at TEXT NOT NULL);
 CREATE TABLE auth_audit(operator_id TEXT,action TEXT,detail TEXT);
 ${REFERENCE_AUTH_SCHEMA}`);
 const hash=hashPassword(PASSWORD);
 db.prepare('INSERT INTO operators VALUES(?,?,?,?,?,?)').run('admin','admin','active',hash,'admin@example.test','Admin');
 db.prepare('INSERT INTO operators VALUES(?,?,?,?,?,?)').run('reseller','reseller','active',hash,'reseller@example.test','Reseller');
 const clock={now:Date.parse('2026-12-14T12:00:00Z')},state={failAudit:false,passwordCalls:0};
 const admin={id:'admin',role:'admin'},reseller={id:'reseller',role:'reseller',reseller_id:'r1'};
 const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
 const ctx={db,get:(sql,...args)=>db.prepare(sql).get(...args),all:(sql,...args)=>db.prepare(sql).all(...args),run:(sql,...args)=>db.prepare(sql).run(...args),tx:fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}},box:secretBox('c2'.repeat(32)),audit:(actor,action,detail)=>{if(state.failAudit)throw new Error('Audit unavailable');db.prepare('INSERT INTO auth_audit VALUES(?,?,?)').run(actor.id,action,detail);},iso:()=>new Date(clock.now).toISOString(),randomId:()=>crypto.randomUUID(),fail,check:actor=>{if(!actor||!['admin','reseller'].includes(actor.role))fail(401,'Sign in');}};
 if(injected)ctx.verifyPassword=(password,encoded)=>{state.passwordCalls++;return verifyPassword(password,encoded);};
 let auth=createReferenceAuth(ctx);
 const request=(method,suffix='',body={},actor=admin)=>auth.handle({actor,method,path:'/settings/two-factor-auth'+suffix,body});
 const call=(...args)=>{const response=request(...args);assert.ok(response,'Route must be handled');return response.data;};
 const login=(data={},actor=admin)=>auth.verifyLogin({operator:actor,...data});
 const seedSessions=prefix=>{for(const [token,owner]of [[prefix+'1','admin'],[prefix+'2','admin'],[prefix+'3','reseller']])db.prepare('INSERT INTO login_sessions VALUES(?,?,?)').run(token,owner,'2099-01-01T00:00:00Z');};
 const enroll=(actor=admin)=>call('POST','/enroll',{current_password:PASSWORD},actor);
 const enable=(actor=admin)=>{const pending=enroll(actor),code=generateTotpCode(pending.secret,clock.now),confirmed=call('POST','/confirm',{code},actor);return {pending,confirmed,code};};
 return {db,clock,state,ctx,admin,reseller,request,call,login,seedSessions,enroll,enable,recreate:()=>{auth=createReferenceAuth(ctx);return auth;}};
}

test('RFC6238 SHA1 vectors and canonical base32 are cryptographically correct',()=>{
 assert.equal(encodeBase32(Buffer.from('12345678901234567890')),RFC_SECRET);
 assert.equal(decodeBase32(RFC_SECRET).toString(),'12345678901234567890');
 for(const [seconds,expected]of [[59,'94287082'],[1111111109,'07081804'],[1111111111,'14050471'],[1234567890,'89005924'],[2000000000,'69279037'],[20000000000,'65353130']]){
  assert.equal(generateTotpCode(RFC_SECRET,seconds*1000,8),expected);
  assert.equal(generateTotpCode(RFC_SECRET,seconds*1000),expected.slice(-6));
 }
 assert.throws(()=>decodeBase32(RFC_SECRET.toLowerCase()),TypeError);
 assert.throws(()=>decodeBase32(RFC_SECRET+'='),TypeError);
 assert.throws(()=>generateTotpCode(RFC_SECRET,-1),TypeError);
});

test('enrollment requires current password, encrypts its pending secret and expires in ten minutes',t=>{
 const {call,enroll,db,clock,ctx}=fixture(t);
 assert.deepEqual(call('GET'),{enabled:false,pending_enrollment:false,pending_expires_at:null,recovery_codes_remaining:0});
 assert.throws(()=>call('POST','/enroll',{current_password:'incorrect'}),{status:401,code:'TOTP_PASSWORD_INVALID'});
 const pending=enroll();assert.match(pending.secret,/^[A-Z2-7]{32}$/);
 assert.equal(Date.parse(pending.expires_at)-clock.now,600000);
 const uri=new URL(pending.otpauth_uri);assert.equal(uri.protocol,'otpauth:');assert.equal(uri.searchParams.get('secret'),pending.secret);assert.equal(uri.searchParams.get('algorithm'),'SHA1');assert.equal(uri.searchParams.get('digits'),'6');assert.equal(uri.searchParams.get('period'),'30');
 const row=db.prepare('SELECT * FROM reference_totp WHERE operator_id=?').get('admin');
 assert.notEqual(row.pending_secret,pending.secret);assert.equal(ctx.box.decrypt(row.pending_secret),pending.secret);
 assert.equal(JSON.stringify(row).includes(pending.secret),false);assert.equal(row.secret,null);
 const status=call('GET');assert.equal(status.pending_enrollment,true);assert.equal(Object.hasOwn(status,'secret'),false);
 clock.now+=600000;assert.equal(call('GET').pending_enrollment,false);
 assert.throws(()=>call('POST','/confirm',{code:generateTotpCode(pending.secret,clock.now)}),{status:400,code:'TOTP_ENROLLMENT_EXPIRED'});
 assert.equal(db.prepare('SELECT pending_secret FROM reference_totp WHERE operator_id=?').get('admin').pending_secret,null,'Expired secret cleanup commits despite the response error');
});

test('confirm verifies before enabling, returns recovery codes once and revokes every existing own session',t=>{
 const {call,enroll,clock,db,ctx,seedSessions}=fixture(t);seedSessions('before');const pending=enroll();
 assert.throws(()=>call('POST','/confirm',{code:'bad'}),{status:401,code:'TOTP_INVALID'});
 assert.equal(call('GET').enabled,false);assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions WHERE operator_id=?').get('admin').n,2);
 const response=call('POST','/confirm',{code:generateTotpCode(pending.secret,clock.now)});
 assert.equal(response.enabled,true);assert.equal(response.invalidated_sessions,2);assert.equal(response.reauthenticate,true);
 assert.equal(response.recovery_codes.length,10);assert.equal(new Set(response.recovery_codes).size,10);
 for(const code of response.recovery_codes)assert.match(code,/^[A-F0-9]{6}(?:-[A-F0-9]{6}){3}$/);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions WHERE operator_id=?').get('admin').n,0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions WHERE operator_id=?').get('reseller').n,1);
 const raw=db.prepare('SELECT * FROM reference_totp WHERE operator_id=?').get('admin');
 assert.equal(ctx.box.decrypt(raw.secret),pending.secret);assert.equal(raw.pending_secret,null);assert.equal(JSON.parse(raw.recovery_hashes_json).length,10);
 const persisted=JSON.stringify(raw)+JSON.stringify(db.prepare('SELECT * FROM auth_audit').all());
 assert.equal(persisted.includes(pending.secret),false);for(const code of response.recovery_codes)assert.equal(persisted.includes(code),false);
 const status=call('GET');assert.equal(status.recovery_codes_remaining,10);assert.equal(Object.hasOwn(status,'recovery_codes'),false);
 assert.throws(()=>call('POST','/confirm',{code:generateTotpCode(pending.secret,clock.now)}),{status:409,code:'TOTP_ALREADY_ENABLED'});
});

test('login requires a factor, accepts the one-step window and rejects monotonic replays',t=>{
 const {enable,login,clock,db,recreate}=fixture(t),{pending,code}=enable();
 assert.throws(()=>login(),{status:401,code:'TOTP_REQUIRED'});
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_auth_attempts').get().n,0,'Missing factor is a normal challenge, not a failed guess');
 assert.throws(()=>login({code}),{status:401,code:'TOTP_INVALID'},'Enrollment code is already consumed');
 clock.now+=30000;
 assert.deepEqual(login({code:generateTotpCode(pending.secret,clock.now)}),{verified:true,enabled:true});
 recreate();
 assert.throws(()=>login({code:generateTotpCode(pending.secret,clock.now)}),{status:401,code:'TOTP_INVALID'});
 const future=generateTotpCode(pending.secret,clock.now+30000);
 assert.equal(login({code:future}).verified,true);
 clock.now+=30000;
 assert.throws(()=>login({code:future}),{status:401,code:'TOTP_INVALID'},'A future-window proof cannot be replayed when its time arrives');
 clock.now+=30000;
 assert.equal(login({code:generateTotpCode(pending.secret,clock.now)}).verified,true);
});

test('previous step is accepted once but values outside the allowed window are rejected',t=>{
 const {enable,login,clock}=fixture(t),{pending}=enable();clock.now+=90000;
 assert.throws(()=>login({code:generateTotpCode(pending.secret,clock.now-60000)}),{status:401,code:'TOTP_INVALID'});
 assert.throws(()=>login({code:generateTotpCode(pending.secret,clock.now+60000)}),{status:401,code:'TOTP_INVALID'});
 assert.equal(login({code:generateTotpCode(pending.secret,clock.now-30000)}).verified,true);
 assert.throws(()=>login({code:generateTotpCode(pending.secret,clock.now-30000)}),{status:401,code:'TOTP_INVALID'});
});

test('attempt throttles survive transaction errors and module reconstruction and have a bounded cooldown',t=>{
 const {enable,login,clock,db,recreate}=fixture(t),{pending}=enable();
 for(let i=0;i<5;i++)assert.throws(()=>login({code:'wrong'}),{status:401,code:'TOTP_INVALID'});
 const row=db.prepare('SELECT * FROM reference_auth_attempts WHERE operator_id=?').get('admin');assert.equal(row.failures,5);assert.equal(row.blocked_until_ms-clock.now,300000);
 recreate();assert.throws(()=>login({code:generateTotpCode(pending.secret,clock.now+30000)}),{status:429,code:'TOTP_RATE_LIMITED',retry_after:300});
 assert.equal(db.prepare('SELECT failures FROM reference_auth_attempts WHERE operator_id=?').get('admin').failures,5);
 clock.now+=300000;assert.equal(login({code:generateTotpCode(pending.secret,clock.now)}).verified,true);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_auth_attempts').get().n,0);
});

test('correct enrollment passwords do not reset the shared OTP failure budget',t=>{
 const {enroll,call,db}=fixture(t);enroll();
 for(let i=0;i<4;i++)assert.throws(()=>call('POST','/confirm',{code:'wrong'}),{status:401});
 enroll();assert.equal(db.prepare('SELECT failures FROM reference_auth_attempts WHERE operator_id=?').get('admin').failures,4);
 assert.throws(()=>call('POST','/confirm',{code:'wrong'}),{status:401});
 assert.throws(()=>enroll(),{status:429,code:'TOTP_RATE_LIMITED'});
});

test('recovery codes are one-use hashes tied to their own account',t=>{
 const {enable,login,call,reseller,db}=fixture(t),{confirmed}=enable(),other=enable(reseller);
 const first=confirmed.recovery_codes[0];
 assert.throws(()=>login({recovery_code:first},reseller),{status:401,code:'TOTP_INVALID'});
 assert.equal(login({recovery_code:first.toLowerCase().replaceAll('-','')}).verified,true);
 assert.equal(call('GET').recovery_codes_remaining,9);
 assert.throws(()=>login({recovery_code:first}),{status:401,code:'TOTP_INVALID'});
 assert.equal(login({recovery_code:other.confirmed.recovery_codes[0]},reseller).verified,true);
 const hashes=JSON.parse(db.prepare('SELECT recovery_hashes_json FROM reference_totp WHERE operator_id=?').get('admin').recovery_hashes_json);
 assert.equal(hashes.length,9);assert.ok(hashes.every(value=>/^[a-f0-9]{64}$/.test(value)));
});

test('recovery regeneration requires both proofs, rotates every code and invalidates sessions',t=>{
 const {enable,call,login,seedSessions,db}=fixture(t),{confirmed}=enable();seedSessions('rotate');
 assert.throws(()=>call('POST','/recovery-codes',{current_password:'wrong',recovery_code:confirmed.recovery_codes[0]}),{status:401,code:'TOTP_PASSWORD_INVALID'});
 assert.equal(call('GET').recovery_codes_remaining,10,'Failed password does not consume a recovery code');
 assert.throws(()=>call('POST','/recovery-codes',{current_password:PASSWORD}),{status:401,code:'TOTP_REQUIRED'});
 const rotated=call('POST','/recovery-codes',{current_password:PASSWORD,recovery_code:confirmed.recovery_codes[0]});
 assert.equal(rotated.recovery_codes.length,10);assert.equal(rotated.invalidated_sessions,2);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions WHERE operator_id=?').get('admin').n,0);
 assert.throws(()=>login({recovery_code:confirmed.recovery_codes[1]}),{status:401,code:'TOTP_INVALID'});
 assert.equal(login({recovery_code:rotated.recovery_codes[0]}).verified,true);
});

test('disable needs current password and a valid factor, erases secrets and revokes own sessions',t=>{
 const {enable,call,clock,seedSessions,db,login}=fixture(t),{pending,confirmed}=enable();seedSessions('disable');
 assert.throws(()=>call('POST','/disable',{current_password:PASSWORD,code:'wrong'}),{status:401,code:'TOTP_INVALID'});
 assert.equal(call('GET').enabled,true);
 clock.now+=30000;
 assert.throws(()=>call('POST','/disable',{current_password:PASSWORD,code:generateTotpCode(pending.secret,clock.now),recovery_code:confirmed.recovery_codes[0]}),{status:400,code:'TOTP_AMBIGUOUS'});
 const disabled=call('POST','/disable',{current_password:PASSWORD,code:generateTotpCode(pending.secret,clock.now)});
 assert.equal(disabled.enabled,false);assert.equal(disabled.invalidated_sessions,2);
 const row=db.prepare('SELECT * FROM reference_totp WHERE operator_id=?').get('admin');assert.equal(row.secret,null);assert.equal(row.pending_secret,null);assert.equal(row.recovery_hashes_json,'[]');assert.equal(row.last_step,-1);
 assert.deepEqual(login(),{verified:true,enabled:false});
 assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions WHERE operator_id=?').get('reseller').n,1);
});

test('own-account APIs reject spoofing, inactive operators and unknown fields and honor the verifier hook',t=>{
 const {call,enroll,state,db,request,login,reseller}=fixture(t,{injected:true});
 assert.throws(()=>call('POST','/enroll',{current_password:PASSWORD,operator_id:'reseller'}),{status:400});
 enroll();assert.equal(state.passwordCalls,1);
 assert.equal(call('GET','',{},reseller).pending_enrollment,false);
 assert.throws(()=>call('GET','',{},null),{status:401});
 db.prepare('UPDATE operators SET status=? WHERE id=?').run('disabled','reseller');
 assert.throws(()=>login({},reseller),{status:401});
 assert.throws(()=>call('GET','',{},reseller),{status:401});
 assert.equal(request('PATCH','/enroll',{}),undefined);
});

test('an audit failure rolls back enablement, recovery storage and session invalidation together',t=>{
 const {enroll,call,clock,state,db,seedSessions}=fixture(t);seedSessions('atomic');const pending=enroll(),code=generateTotpCode(pending.secret,clock.now);
 state.failAudit=true;assert.throws(()=>call('POST','/confirm',{code}),/Audit unavailable/);
 assert.equal(call('GET').enabled,false);assert.equal(call('GET').pending_enrollment,true);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions WHERE operator_id=?').get('admin').n,2);
 assert.equal(db.prepare('SELECT recovery_hashes_json FROM reference_totp WHERE operator_id=?').get('admin').recovery_hashes_json,'[]');
 state.failAudit=false;assert.equal(call('POST','/confirm',{code}).enabled,true);
});

test('PPP confirmation requires a currently active full admin and leaves login sessions untouched',t=>{
 const {admin,reseller,db,ctx,state,recreate,seedSessions}=fixture(t,{injected:true});
 const auth=recreate(),confirm=actor=>auth.verifyPppAdmin(actor,{current_password:PASSWORD});
 seedSessions('confirm');
 for(const actor of [reseller,{...reseller,role:'admin'},{...admin,role:'reseller'},{...admin,read_only:true}]){
  assert.throws(()=>confirm(actor),{status:403});
 }
 assert.throws(()=>confirm(null),{status:401});
 assert.throws(()=>auth.verifyPppAdmin(admin,{current_password:PASSWORD,operator_id:admin.id}),{status:400});
 assert.throws(()=>ctx.tx(()=>confirm(admin)),{status:500});
 assert.equal(state.passwordCalls,0);
 assert.deepEqual(confirm(admin),{verified:true});
 assert.equal(state.passwordCalls,1);
 db.prepare('UPDATE operators SET status=? WHERE id=?').run('disabled',admin.id);
 assert.throws(()=>confirm(admin),{status:401});
 assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions').get().n,3);
});

test('PPP confirmation uses persistent shared throttling and a fresh authenticator code without recovery',t=>{
 const {admin,db,call,clock,recreate,enable,login,seedSessions}=fixture(t);
 const {pending,confirmed}=enable();seedSessions('step');
 const verify=body=>recreate().verifyPppAdmin(admin,{current_password:PASSWORD,...body});
 assert.throws(()=>verify({recovery_code:confirmed.recovery_codes[0]}),{status:400});
 assert.throws(()=>verify({}),{status:403,code:'TOTP_REQUIRED'});
 const wrong={current_password:PASSWORD.slice(1)};
 assert.throws(()=>verify(wrong),{status:403,code:'TOTP_PASSWORD_INVALID'});
 for(let i=0;i<4;i++)assert.throws(()=>verify({code:'invalid'}),{status:403,code:'TOTP_INVALID'});
 assert.throws(()=>verify({}),{status:429,code:'TOTP_RATE_LIMITED',retry_after:300});
 assert.throws(()=>login(),{status:429,code:'TOTP_RATE_LIMITED'});
 clock.now+=300000;
 const code=generateTotpCode(pending.secret,clock.now);
 assert.deepEqual(verify({code}),{verified:true});
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_auth_attempts').get().n,0);
 assert.throws(()=>verify({code}),{status:403,code:'TOTP_INVALID'});
 assert.throws(()=>login({code}),{status:401,code:'TOTP_INVALID'});
 assert.equal(call('GET').recovery_codes_remaining,10);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions').get().n,3);
});
