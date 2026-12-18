import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from '../src/service.mjs';
import {transaction} from '../src/db.mjs';
import {generateTotpCode} from '../src/reference-auth.mjs';

const password='IntegrationPassword!2026';
function fixture(t){const s=createService({encryptionKey:'ab'.repeat(32),adminEmail:'integration-admin',adminPassword:password,timezone:'UTC'});t.after(()=>s.close());const admin=s.login('integration-admin',password).actor;return{s,admin,request:(actor,method,path,body={},query={})=>s.referenceRequest({actor,method,path,body,query})};}
function setup(t){const f=fixture(t),{s,admin}=f;const plan=s.createPlan(admin,{name:'Integration plan',price_cents:2500,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:20000,up_kbps:5000,fup_down_kbps:2000,fup_up_kbps:1000});const r1=s.createReseller(admin,{name:'Partner A',email:'partner-a@example.test',password}),r2=s.createReseller(admin,{name:'Partner B',email:'partner-b@example.test',password});const a=s.createSubscriber(admin,{name:'User A',username:'user-a',password,plan_id:plan.id,reseller_id:r1.id}),b=s.createSubscriber(admin,{name:'User B',username:'user-b',password,plan_id:plan.id,reseller_id:r2.id});return{...f,plan,r1,r2,a,b};}

test('nested existing service operations roll back when an outer reference operation fails',t=>{
 const {s,admin}=fixture(t),before=s.db.prepare('SELECT COUNT(*) n FROM resellers').get().n;
 assert.throws(()=>transaction(s.db,()=>{s.createReseller(admin,{name:'Rolled back partner',email:'rollback-partner@example.test',password});throw Error('late failure');}),/late failure/);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM resellers').get().n,before);
 assert.equal(s.db.prepare("SELECT COUNT(*) n FROM operators WHERE email='rollback-partner@example.test'").get().n,0);
 assert.equal(s.db.prepare("SELECT COUNT(*) n FROM audit WHERE detail LIKE '%Rolled back partner%'").get().n,0);
});
test('reference reports and overview derive scoped facts without creating data',async t=>{
 const {s,admin,request,r1,a,b}=setup(t),actor=s.login('partner-a@example.test',password).actor;
 const before=s.db.prepare('SELECT COUNT(*) n FROM audit').get().n;
 const overview=await request(actor,'GET','/overview');assert.equal(overview.data.metrics.subscribers,1);assert.equal(overview.data.server.uptime_seconds,undefined);
 const txs=await request(actor,'GET','/transactions');assert.equal(txs.data.items.length,1);assert.equal(txs.data.items[0].subscriber_id,a.id);assert.ok(!JSON.stringify(txs).includes(b.id));
 const growth=await request(actor,'GET','/reports/new-vs-expired');assert.equal(growth.data.items[0].reseller_id,r1.id);assert.equal(growth.data.items[0].new,1);
 const plans=await request(admin,'GET','/reports/plan-analysis');assert.equal(plans.data.items[0].total,2);assert.match(plans.data.basis,/Current snapshot/);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM audit').get().n,before);
});
test('activated readonly login enforces live single-reseller scope through the authenticated dispatcher and direct core methods',async t=>{
 const {s,admin,request,r1,a,b}=setup(t);
 const group=(await request(admin,'POST','/permissions/groups',{name:'Scoped readers',permissions:['view_users','list_services','view_dashboard_active','generate_reports']})).data;
 const profile=(await request(admin,'POST','/readonly-users',{name:'Observer',phone:'',username:'scoped-observer',reseller_ids:[r1.id],permission_group_ids:[group.id],disabled:false})).data;
 const activation=(await request(admin,'POST',`/readonly-users/${profile.id}/activate`,{revision:profile.revision,password,reseller_id:r1.id})).data;assert.equal(activation.login_enabled,true);
 const login=s.login('scoped-observer',password),reader=login.actor;assert.equal(reader.read_only,true);assert.equal(reader.reseller_id,r1.id);
 assert.deepEqual(s.listSubscribers(reader).map(u=>u.id),[a.id]);
 assert.throws(()=>s.updateSubscriber(reader,a.id,{name:'Denied edit'}),{status:403});
 assert.throws(()=>s.updateSubscriber({...reader,read_only:false},a.id,{name:'Stale bypass'}),{status:403});
 await assert.rejects(async()=>request(reader,'PATCH',`/users/${a.id}`,{revision:0,name:'Denied edit'}),{status:403});
 await assert.rejects(async()=>request(reader,'GET',`/users/${b.id}`),{status:404});
 assert.throws(()=>s.updateUiPreferences(reader,{dashboard_style:'reference'}),{status:400});
 const prefs=s.updateUiPreferences(reader,{dashboard_style:'pulse'});assert.equal(prefs.dashboard_style,'pulse');
 const changed=(await request(admin,'PATCH',`/readonly-users/${profile.id}`,{revision:activation.revision,disabled:true})).data;
 assert.equal(changed.disabled,true);assert.equal(s.authenticate(login.token),null);assert.throws(()=>s.login('scoped-observer',password),{status:401});
 assert.equal(s.listSubscribers(admin).find(u=>u.id===a.id).name,'User A');
});
test('integrated login requires a fresh TOTP or one-use recovery proof after enrollment invalidates sessions',async t=>{
 const {s,admin,request}=fixture(t),original=s.login('integration-admin',password);
 const enrollment=(await request(admin,'POST','/settings/two-factor-auth/enroll',{current_password:password})).data;
 const enabled=(await request(admin,'POST','/settings/two-factor-auth/confirm',{code:generateTotpCode(enrollment.secret)})).data;
 assert.equal(enabled.recovery_codes.length,10);assert.equal(s.authenticate(original.token),null);
 assert.throws(()=>s.login('integration-admin',password),{status:401,code:'TOTP_REQUIRED'});
 assert.throws(()=>s.login('integration-admin',password,{code:generateTotpCode(enrollment.secret)}),{status:401});
 const next=s.login('integration-admin',password,{recovery_code:enabled.recovery_codes[0]});assert.equal(next.actor.id,admin.id);
 assert.throws(()=>s.login('integration-admin',password,{recovery_code:enabled.recovery_codes[0]}),{status:401});
 assert.equal((await request(next.actor,'GET','/settings/two-factor-auth')).data.recovery_codes_remaining,9);
});
