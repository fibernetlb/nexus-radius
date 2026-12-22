import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword, verifyPassword, randomId } from '../src/security.mjs';
import { REFERENCE_ACCESS_SCHEMA, createReferenceAccess, assertMutation } from '../src/reference-access.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE resellers(id TEXT PRIMARY KEY,name TEXT,status TEXT NOT NULL,created_at TEXT);
    CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT NOT NULL CHECK(role IN ('admin','reseller')),reseller_id TEXT REFERENCES resellers(id),email TEXT NOT NULL UNIQUE COLLATE NOCASE,name TEXT NOT NULL,password_hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL);
    CREATE TABLE login_sessions(token_hash TEXT PRIMARY KEY,operator_id TEXT NOT NULL REFERENCES operators(id),expires_at TEXT NOT NULL);
    CREATE TABLE reference_reseller_profiles(reseller_id TEXT PRIMARY KEY,settings_json TEXT NOT NULL,deleted_at TEXT);
    CREATE TABLE reference_resources(id TEXT PRIMARY KEY,kind TEXT NOT NULL,reseller_id TEXT REFERENCES resellers(id),payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),revision INTEGER NOT NULL,created_by TEXT NOT NULL REFERENCES operators(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
    INSERT INTO resellers VALUES('r1','One','active','2026-01-01'),('r2','Two','active','2026-01-01');
    INSERT INTO operators VALUES('admin','admin',NULL,'admin','Administrator','unused','active','2026-01-01'),('owner','reseller','r1','owner','Owner','unused','active','2026-01-01');
    ${REFERENCE_ACCESS_SCHEMA}`);
  const get = (sql,...args) => db.prepare(sql).get(...args), run = (sql,...args) => db.prepare(sql).run(...args), auditEvents = [], state = { auditFailure:false };
  const ctx = { db, get, run, randomId, iso: () => new Date().toISOString(), tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const result=fn();db.exec('COMMIT');return result; } catch(e) { db.exec('ROLLBACK');throw e; } }, audit(...args) { if(state.auditFailure)throw new Error('Audit unavailable');auditEvents.push(args); }, fail(status,message) { throw Object.assign(new Error(message),{status}); }, check(actor,admin) { if(!actor)throw Object.assign(new Error('Sign in'),{status:401});if(admin&&actor.role!=='admin')throw Object.assign(new Error('Admin required'),{status:403}); } };
  const access=createReferenceAccess(ctx), admin={id:'admin',role:'admin',reseller_id:null}, owner={id:'owner',role:'reseller',reseller_id:'r1'};
  function resource(id,kind,payload) { run('INSERT INTO reference_resources VALUES(?,?,NULL,?,1,?,?,?,NULL)',id,kind,JSON.stringify(payload),admin.id,'2026-01-01','2026-01-01');return id; }
  const group = resource('g1','permission_group',{name:'View users',permissions:['view_users']});
  const profile = resource('p1','readonly_user',{name:'Readonly staff',username:'readonly.staff',disabled:false,reseller_ids:['r1'],permission_group_ids:[group],renew_users:false,edit_users:false});
  const password = 'Readonly!Fixture2026';
  const activate=(body={},actor=admin,id=profile)=>access.activate(actor,id,{revision:1,password,reseller_id:'r1',...body});
  const updateProfile=patch=>{const row=get('SELECT payload_json FROM reference_resources WHERE id=?',profile);run('UPDATE reference_resources SET payload_json=?,revision=revision+1 WHERE id=?',JSON.stringify({...JSON.parse(row.payload_json),...patch}),profile);};
  const session=operatorId=>run('INSERT INTO login_sessions VALUES(?,?,?)',randomId(),operatorId,'2099-01-01');
  return { db,get,run,access,admin,owner,activate,profile,group,password,updateProfile,session,resource,auditEvents,state };
}

test('readonly activation creates a password-hashed, scoped reseller operator without changing ordinary roles',t=>{
  const f=fixture(t),before=f.get("SELECT * FROM operators WHERE id='admin'"), result=f.activate();
  assert.equal(result.read_only,true);assert.equal(result.login_enabled,true);assert.equal(result.revision,2);assert.equal(result.reseller_id,'r1');assert.equal(result.global_access,false);
  const operator=f.get('SELECT * FROM operators WHERE id=?',result.operator_id);assert.equal(operator.role,'reseller');assert.equal(operator.reseller_id,'r1');assert.notEqual(operator.password_hash,f.password);assert.ok(verifyPassword(f.password,operator.password_hash));
  const actor=f.access.projectActor(operator);assert.equal(actor.read_only,true);assert.deepEqual(actor.permissions,['view_users']);assert.deepEqual(actor.permission_scope,{reseller_ids:['r1'],global:false});assert.equal('password_hash' in actor,false);assert.deepEqual(f.get("SELECT * FROM operators WHERE id='admin'"),before);
  assert.equal(f.auditEvents.length,1);assert.equal(f.access.projectActor(f.admin).read_only,undefined);assert.equal(f.access.projectActor(f.owner).reseller_id,'r1');
});

test('activation is administrator-only, strict, revision checked, and cannot reuse an existing admin login',t=>{
  const f=fixture(t);
  assert.throws(()=>f.activate({},f.owner),{status:403});assert.throws(()=>f.activate({role:'admin'}),{status:400});assert.throws(()=>f.activate({revision:0}),{status:428});assert.throws(()=>f.activate({revision:2}),{status:409});assert.throws(()=>f.activate({password:'short'}),{status:400});
  f.updateProfile({username:'ADMIN'});assert.throws(()=>f.activate({revision:2}),{status:409});assert.equal(f.get('SELECT COUNT(*) n FROM reference_operator_access').n,0);assert.equal(f.get("SELECT role FROM operators WHERE id='admin'").role,'admin');
});

test('global, multiple, mismatched, inactive and mutating readonly profiles fail before writing an operator',t=>{
  for(const patch of [{reseller_ids:[]},{reseller_ids:['r1','r2']},{reseller_ids:['r2']},{edit_users:true},{renew_users:true},{inactivate_users:true},{disconnect_users:true},{reset_mac:true},{ping_users:true},{view_sub_users:true},{edit_users:'true'}]){
    const f=fixture(t);f.updateProfile(patch);assert.throws(()=>f.activate({revision:2}),{status:409});assert.equal(f.get('SELECT COUNT(*) n FROM reference_operator_access').n,0);
  }
  const f=fixture(t);f.run("UPDATE resellers SET status='suspended' WHERE id='r1'");assert.throws(()=>f.activate(),{status:409});
});

test('disabled profiles create suspended logins and never project an authenticated actor',t=>{
  const f=fixture(t);f.updateProfile({disabled:true});const result=f.activate({revision:2});assert.equal(result.status,'suspended');assert.equal(result.login_enabled,false);assert.equal(f.access.projectActor({id:result.operator_id}),null);
});

test('disabling, archiving or changing the live scope invalidates every existing login session',t=>{
  for(const mode of ['disabled','deleted','scope','username','toggle','reseller']){
    const f=fixture(t),result=f.activate(),actor=f.access.projectActor({id:result.operator_id});f.session(result.operator_id);f.session(result.operator_id);
    if(mode==='disabled')f.updateProfile({disabled:true});if(mode==='deleted')f.run('UPDATE reference_resources SET deleted_at=? WHERE id=?','2026-12-14',f.profile);if(mode==='scope')f.updateProfile({reseller_ids:['r2']});if(mode==='username')f.updateProfile({username:'renamed'});if(mode==='toggle')f.updateProfile({edit_users:true});if(mode==='reseller')f.run("UPDATE resellers SET status='suspended' WHERE id='r1'");
    assert.equal(f.access.projectActor(actor),null,mode);assert.equal(f.get('SELECT COUNT(*) n FROM login_sessions WHERE operator_id=?',result.operator_id).n,0,mode);assert.throws(()=>f.access.authorize({actor,method:'GET',path:'/api/subscribers'}),{status:401});
  }
});

test('permission edits are read live, write grants are ignored, deleted groups revoke sessions',t=>{
  const f=fixture(t),result=f.activate(),actor=f.access.projectActor({id:result.operator_id});
  f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify({name:'Changed',permissions:['view_transactions','edit_users','add_all_money','view_all_users']}),f.group);
  const current=f.access.projectActor(actor);assert.deepEqual(current.permissions,['view_transactions']);assert.deepEqual(current.ignored_permissions,['add_all_money','edit_users','view_all_users']);assert.throws(()=>f.access.authorize({actor,method:'GET',path:'/api/subscribers'}),{status:403});assert.equal(f.access.authorize({actor,method:'GET',path:'/api/reference/money/transfers'}).read_only,true);
  f.session(result.operator_id);f.run('UPDATE reference_resources SET deleted_at=? WHERE id=?','2026-12-14',f.group);assert.equal(f.access.projectActor(actor),null);assert.equal(f.get('SELECT COUNT(*) n FROM login_sessions').n,0);
});

test('default user-view grant exposes only scoped user/invoice/session reads and own bootstrap',t=>{
  const f=fixture(t),result=f.activate(),actor=f.access.projectActor({id:result.operator_id});
  for(const path of ['/api/auth/me','/api/ui-preferences','/api/settings','/api/subscribers','/api/invoices','/api/sessions','/api/reference/users','/api/reference/users/locations','/api/reference/users/abc','/api/reference/users/abc/invoices','/api/reference/account'])assert.equal(f.access.authorize({actor,method:'GET',path}).reseller_id,'r1',path);
  for(const path of ['/api/nas','/api/plans','/api/resellers','/api/reference/users/fup-log','/api/reference/reports/ip-audit','/api/reference/overview','/api/reference/settings/preferences','/api/reference/permissions/groups','/api/reference/readonly-users','/api/reference/notifications/inbox'])assert.throws(()=>f.access.authorize({actor,method:'GET',path}),{status:403},path);
  assert.throws(()=>f.access.authorize({actor,method:'GET',path:'/api/reference/users/%2e%2e/settings'}),{status:400});assert.throws(()=>f.access.authorize({actor,method:'GET',path:'/api/reference/users/../settings'}),{status:400});
});

test('all network, billing and reference writes are blocked including stale actors; own password and appearance remain allowed',t=>{
  const f=fixture(t),result=f.activate(),actor=f.access.projectActor({id:result.operator_id}),stale={id:actor.id,role:'reseller',reseller_id:'r1'};
  assert.throws(()=>assertMutation(actor),{status:403});assert.throws(()=>f.access.assertMutation(stale),{status:403});
  for(const method of ['POST','PATCH','DELETE','PUT'])for(const path of ['/api/subscribers','/api/invoices/abc/payments','/api/reference/users/abc/renew','/api/reference/money/wallet','/api/nas/sync','/api/updates/apply','/api/reference/account'])assert.throws(()=>f.access.authorize({actor:stale,method,path}),{status:403});
  for(const [method,path] of [['POST','/api/auth/logout'],['PATCH','/api/ui-preferences'],['POST','/api/reference/account/password'],['GET','/api/reference/settings/two-factor-auth'],['POST','/api/reference/settings/two-factor-auth/enroll'],['POST','/api/reference/settings/two-factor-auth/confirm'],['POST','/api/reference/settings/two-factor-auth/disable'],['POST','/api/reference/settings/two-factor-auth/recovery-codes']])assert.equal(f.access.authorize({actor,method,path}).read_only,true);
  assert.throws(()=>f.access.authorize({actor,method:'POST',path:'/api/reference/account/password/other'}),{status:403});assert.throws(()=>f.access.authorize({actor,method:'POST',path:'/api/reference/settings/two-factor-auth/reset-other'}),{status:403});assert.throws(()=>f.access.authorize({actor,method:'PATCH',path:'/api/reference/settings/preferences'}),{status:403});assert.equal(f.access.assertMutation(f.admin).role,'admin');assert.equal(f.access.assertMutation(f.owner).role,'reseller');
});

test('explicit supported view grants allow corresponding modules while unrelated reads remain denied',t=>{
  const f=fixture(t);f.run('UPDATE reference_resources SET payload_json=? WHERE id=?',JSON.stringify({name:'Views',permissions:['view_users','view_fup_log','view_ip_audit','view_dashboard_active','list_services','view_all_tickets','edit_service']}),f.group);const result=f.activate(),actor=f.access.projectActor({id:result.operator_id});
  for(const path of ['/api/reference/users/fup-log','/api/reference/reports/ip-audit','/api/reference/overview','/api/services','/api/reference/tickets/board'])assert.equal(f.access.authorize({actor,method:'GET',path}).read_only,true);
  assert.throws(()=>f.access.authorize({actor,method:'GET',path:'/api/reference/audit'}),{status:403});assert.throws(()=>f.access.assertView(actor,'view_transactions'),{status:403});assert.equal(f.access.assertView(actor,'view_users').reseller_id,'r1');
});

test('reactivation rotates credentials and revokes sessions atomically; stale revision and audit failure roll back',t=>{
  const f=fixture(t),first=f.activate(),actor=f.access.projectActor({id:first.operator_id});f.session(first.operator_id);const second=f.activate({revision:2,password:'Replacement!Fixture2026'});assert.equal(second.operator_id,first.operator_id);assert.equal(second.revision,3);assert.equal(f.get('SELECT COUNT(*) n FROM login_sessions').n,0);assert.ok(verifyPassword('Replacement!Fixture2026',f.get('SELECT password_hash FROM operators WHERE id=?',first.operator_id).password_hash));assert.throws(()=>f.activate({revision:2}),{status:409});
  f.session(first.operator_id);const before=f.get('SELECT * FROM operators WHERE id=?',first.operator_id);f.state.auditFailure=true;assert.throws(()=>f.activate({revision:3,password:'Another!Fixture2026'}),/Audit unavailable/);assert.deepEqual(f.get('SELECT * FROM operators WHERE id=?',first.operator_id),before);assert.equal(f.get('SELECT COUNT(*) n FROM login_sessions').n,1);assert.equal(f.access.projectActor(actor).read_only,true);
});

test('database guards reject linking an administrator or elevating/changing a linked readonly operator',t=>{
  const f=fixture(t),result=f.activate();assert.throws(()=>f.run("UPDATE operators SET role='admin' WHERE id=?",result.operator_id),/Readonly operator scope/);assert.throws(()=>f.run("UPDATE operators SET reseller_id='r2' WHERE id=?",result.operator_id),/Readonly operator scope/);
  f.resource('p2','readonly_user',{name:'Other',username:'other',disabled:false,reseller_ids:['r1'],permission_group_ids:[]});assert.throws(()=>f.run('INSERT INTO reference_operator_access VALUES(?,?,?,?,?,?)','admin','p2','r1','admin','2026-01-01','2026-01-01'),/single reseller scope/);
  assert.equal(f.get("SELECT role FROM operators WHERE id='admin'").role,'admin');
});

test('route handler exposes activation only, checks method, and returns no plaintext password',t=>{
  const f=fixture(t);assert.equal(f.access.handle({actor:f.admin,method:'GET',path:'/users'}),undefined);assert.throws(()=>f.access.handle({actor:f.admin,method:'GET',path:'/readonly-users/p1/activate'}),{status:405});const result=f.access.handle({actor:f.admin,method:'POST',path:'/api/reference/readonly-users/p1/activate',body:{revision:1,password:f.password,reseller_id:'r1'}});assert.equal(result.status,201);assert.equal(result.data.login_enabled,true);assert.equal(JSON.stringify(result).includes(f.password),false);assert.equal(JSON.stringify(result).includes('scrypt:'),false);
});
