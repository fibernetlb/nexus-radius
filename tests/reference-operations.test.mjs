import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { secretBox, randomId } from '../src/security.mjs';
import { createReferenceOperations, REFERENCE_OPERATIONS_SCHEMA } from '../src/reference-operations.mjs';

function fixture(t) {
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE resellers(id TEXT PRIMARY KEY,status TEXT NOT NULL);
 CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT NOT NULL,reseller_id TEXT REFERENCES resellers(id),status TEXT NOT NULL);
 CREATE TABLE subscribers(id TEXT PRIMARY KEY,reseller_id TEXT REFERENCES resellers(id));
 INSERT INTO resellers VALUES('r1','active'),('r2','active');
 INSERT INTO operators VALUES('a1','admin',NULL,'active'),('a2','admin',NULL,'active'),('o1','reseller','r1','active'),('o2','reseller','r2','active');
 INSERT INTO subscribers VALUES('s1','r1'),('s2','r2');
 ${REFERENCE_OPERATIONS_SCHEMA}`);
 const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
 const auditEvents=[],state={auditFailure:false};
 const ctx={db,get:(sql,...args)=>db.prepare(sql).get(...args),all:(sql,...args)=>db.prepare(sql).all(...args),run:(sql,...args)=>db.prepare(sql).run(...args),tx:fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');if(/UNIQUE constraint/.test(error.message))fail(409,'Duplicate local resource');throw error;}},check:(actor,admin=false)=>{if(!actor||!['admin','reseller'].includes(actor.role))fail(401,'Sign in');if(admin&&actor.role!=='admin')fail(403,'Admin required');},audit:(...args)=>{if(state.auditFailure)throw new Error('Audit unavailable');auditEvents.push(args);},box:secretBox('a1'.repeat(32)),iso:()=>new Date().toISOString(),randomId,fail};
 const operations=createReferenceOperations(ctx);
 const admin={id:'a1',role:'admin',reseller_id:null},staff={id:'a2',role:'admin',reseller_id:null},owner={id:'o1',role:'reseller',reseller_id:'r1'},other={id:'o2',role:'reseller',reseller_id:'r2'};
 const request=(method,path,body={},actor=admin,query={})=>operations.handle({method,path,body,actor,query});
 const call=(...args)=>{const result=request(...args);assert.ok(result,'Route must be handled');return result.data;};
 const createAddon=()=>call('POST','/addons',{name:'Extra pool',period_days:30,price_cents:1000,currency:'USD',pool_name:'extra_pool',address_list:'extra',primary_dns:'192.0.2.53'});
 const iptv=()=>{const duration=call('POST','/iptv/durations',{name:'Month',provider_duration_id:'duration-1',mode:'period',period_days:30});const pack=call('POST','/iptv/packages',{name:'Channels',provider_package_id:'package-1'});return {duration,pack};};
 return {db,ctx,request,call,admin,staff,owner,other,createAddon,iptv,auditEvents,state};
}

test('tickets persist with reseller scope, strict fields, revision conflicts and explicit reopening',t=>{
 const {call,owner,other,db}=fixture(t);
 const ticket=call('POST','/tickets',{title:'Connection issue',subscriber_id:'s1',description:'Please investigate'},owner);
 assert.equal(ticket.reseller_id,'r1');assert.equal(ticket.revision,1);assert.equal(ticket.status,'open');
 assert.equal(call('GET','/tickets',{},other).items.length,0);
 assert.throws(()=>call('GET',`/tickets/${ticket.id}`,{},other),{status:404});
 assert.throws(()=>call('POST','/tickets',{title:'Foreign',subscriber_id:'s2'},owner),{status:404});
 assert.throws(()=>call('POST','/tickets',{title:'Injected',role:'admin'},owner),{status:400});
 const changed=call('PATCH',`/tickets/${ticket.id}`,{revision:1,status:'closed'},owner);
 assert.equal(changed.revision,2);
 assert.throws(()=>call('PATCH',`/tickets/${ticket.id}`,{revision:1,title:'Stale'},owner),{status:409});
 assert.throws(()=>call('PATCH',`/tickets/${ticket.id}`,{revision:2,status:'in_progress'},owner),{status:409});
 const reopened=call('PATCH',`/tickets/${ticket.id}`,{revision:2,status:'open'},owner);
 assert.equal(reopened.revision,3);
 const board=call('GET','/tickets/board',{},owner);
 assert.equal(board.counts.open,1);assert.equal(board.total,1);
 assert.equal(db.prepare('SELECT COUNT(*) total FROM reference_resources').get().total,1);
});

test('helpdesk claim and response ownership is enforced atomically',t=>{
 const {call,owner,other,admin,staff}=fixture(t);
 const ticket=call('POST','/helpdesk/tickets',{title:'Support needed'},owner);
 assert.equal(call('GET','/helpdesk/queue').items.length,1);
 assert.throws(()=>call('GET','/helpdesk/queue',{},owner),{status:403});
 assert.throws(()=>call('POST',`/helpdesk/tickets/${ticket.id}/messages`,{revision:1,message:'Unclaimed reply'}),{status:409});
 const claimed=call('POST',`/helpdesk/tickets/${ticket.id}/claim`,{revision:1});
 assert.equal(claimed.assignee_id,admin.id);assert.equal(claimed.status,'in_progress');
 assert.throws(()=>call('POST',`/helpdesk/tickets/${ticket.id}/claim`,{revision:2},staff),{status:409});
 assert.throws(()=>call('PATCH',`/helpdesk/tickets/${ticket.id}`,{revision:2,status:'pending'},staff),{status:409});
 const reply=call('POST',`/helpdesk/tickets/${ticket.id}/messages`,{revision:2,message:'Checking the line'});
 assert.equal(reply.ticket_revision,3);
 assert.throws(()=>call('POST',`/helpdesk/tickets/${ticket.id}/messages`,{revision:3,message:'Foreign'},other),{status:404});
 const customerReply=call('POST',`/helpdesk/tickets/${ticket.id}/messages`,{revision:3,message:'Thank you'},owner);
 assert.equal(customerReply.ticket_revision,4);
 assert.equal(call('GET',`/helpdesk/tickets/${ticket.id}`,{},owner).messages.length,2);
 assert.equal(call('GET','/helpdesk/my-tickets').items.length,1);
});

test('helpdesk local cap applies to creation and reopening while unsupported attachments fail',t=>{
 const {call,owner}=fixture(t);
 call('PATCH','/settings/preferences/helpdesk',{revision:0,values:{max_open_tickets_per_reseller:1}});
 const first=call('POST','/helpdesk/tickets',{title:'First'},owner);
 assert.throws(()=>call('POST','/helpdesk/tickets',{title:'Over cap'},owner),{status:409});
 call('PATCH',`/helpdesk/tickets/${first.id}`,{revision:1,status:'closed'},owner);
 call('POST','/helpdesk/tickets',{title:'Second'},owner);
 assert.throws(()=>call('PATCH',`/helpdesk/tickets/${first.id}`,{revision:2,status:'open'},owner),{status:409});
 assert.throws(()=>call('POST',`/helpdesk/tickets/${first.id}/messages`,{revision:2,message:'Attachment',attachments:['/etc/passwd']},owner),{status:400});
});

test('notification delivery writes a real scoped local inbox and never reports external sends',t=>{
 const {call,owner,other,db}=fixture(t);
 const draft=call('POST','/notifications',{name:'Maintenance',message:'Service window',reseller_ids:['r1']});
 assert.equal(call('GET',`/notifications/${draft.id}/preview`).delivered,false);
 assert.throws(()=>call('POST',`/notifications/${draft.id}/deliver`,{revision:1}),{status:409});
 const enabled=call('PATCH',`/notifications/${draft.id}`,{revision:1,status:'enabled'});
 assert.throws(()=>call('POST',`/notifications/${draft.id}/deliver`,{revision:2,channel:'whatsapp'}),{status:503});
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_notification_deliveries').get().n,0);
 assert.equal(call('POST',`/notifications/${draft.id}/deliver`,{revision:enabled.revision}).delivered,1);
 assert.equal(call('POST',`/notifications/${draft.id}/deliver`,{revision:enabled.revision}).delivered,0);
 const inbox=call('GET','/notifications/inbox',{},owner);assert.equal(inbox.items.length,1);assert.equal(inbox.items[0].message,'Service window');
 assert.equal(call('GET','/notifications/inbox',{},other).items.length,0);
 assert.throws(()=>call('GET','/notifications',{},owner),{status:403});
 call('PATCH',`/notifications/${draft.id}`,{revision:2,status:'disabled'});
 assert.equal(call('GET','/notifications/inbox',{},owner).items.length,0);
 call('PATCH',`/notifications/${draft.id}`,{revision:3,status:'enabled',reseller_ids:[]});
 assert.equal(call('GET','/notifications/inbox',{},owner).items.length,0,'Removing recipients also hides a previously delivered local notification');
 assert.throws(()=>call('POST','/notifications',{name:'Unknown hierarchy',include_subresellers:true}),{status:409});
});

test('settings store only known typed values and encrypt write-only secrets',t=>{
 const {call,db,owner,ctx}=fixture(t);
 const initial=call('GET','/settings/preferences');assert.equal(initial.sections.length,16);
 assert.equal(initial.sections.find(s=>s.section==='daily-quota-fup').values.level,0);
 assert.equal(initial.sections.find(s=>s.section==='dashboard-name').values.name,'Nexus RADIUS');
 assert.deepEqual(Object.keys(initial.schema.tr069.fields),['enabled']);
 const key=' private-provider-key ';
 const saved=call('PATCH','/settings/preferences/ai-assistant',{revision:0,values:{enabled:true,anthropic_api_key:key,model:'haiku-4.5'}});
 assert.equal(saved.secrets_configured.anthropic_api_key,true);assert.equal(saved.external_execution,false);
 assert.equal(JSON.stringify(saved).includes(key),false);assert.equal(Object.hasOwn(saved.values,'anthropic_api_key'),false);
 const raw=db.prepare('SELECT * FROM reference_settings WHERE section=?').get('ai-assistant');assert.equal(JSON.stringify(raw).includes(key),false);
 assert.equal(ctx.box.decrypt(JSON.parse(raw.secrets_json).anthropic_api_key),key);
 assert.throws(()=>call('PATCH','/settings/preferences/ai-assistant',{revision:0,values:{enabled:false}}),{status:409});
 assert.throws(()=>call('PATCH','/settings/preferences/tr069',{revision:0,values:{acs_url:'https://example.com'}}),{status:400});
 assert.throws(()=>call('PATCH','/settings/preferences/tr069',{revision:0,values:{enabled:'true'}}),{status:400});
 assert.throws(()=>call('GET','/settings/preferences',{},owner),{status:403});
 assert.throws(()=>call('PATCH','/settings/preferences/expiry',{revision:0,values:{partial_cycle_min_days:20,partial_cycle_max_days:5}}),{status:400});
 const cleared=call('PATCH','/settings/preferences/ai-assistant',{revision:1,values:{anthropic_api_key:''}});assert.equal(cleared.secrets_configured.anthropic_api_key,false);
 const recreated=createReferenceOperations(ctx);
 assert.equal(recreated.handle({actor:{id:'a1',role:'admin'},method:'GET',path:'/settings/preferences/ai-assistant'}).data.revision,2,'State belongs to SQLite, not the module instance');
});

test('IPTV catalog pricing and entitlements remain local and subscriber scoped',t=>{
 const {call,iptv,owner,other}=fixture(t);const {duration,pack}=iptv();
 const price=call('POST','/iptv/prices',{package_id:pack.id,duration_id:duration.id,price_cents:1400});assert.equal(price.currency,'USD');
 assert.throws(()=>call('POST','/iptv/prices',{package_id:pack.id,duration_id:duration.id,price_cents:1500}),{status:409});
 assert.throws(()=>call('POST','/iptv/durations',{name:'No permission',provider_duration_id:'x',period_days:2},owner),{status:403});
 const entitlement=call('POST','/iptv/users',{subscriber_id:'s1',package_id:pack.id,duration_id:duration.id},owner);
 assert.equal(entitlement.reseller_id,'r1');assert.equal(entitlement.capability.provider_activation,false);assert.equal(entitlement.capability.billing,false);
 assert.equal(call('GET','/iptv/users',{},other).items.length,0);
 assert.throws(()=>call('PATCH',`/iptv/users/${entitlement.id}`,{revision:1,subscriber_id:'s2'},owner),{status:404});
 assert.throws(()=>call('POST',`/iptv/users/${entitlement.id}/activate`,{},owner),{status:503});
 assert.throws(()=>call('DELETE',`/iptv/packages/${pack.id}`,{revision:1}),{status:409});
 assert.throws(()=>call('POST','/iptv/durations',{name:'Invalid date',provider_duration_id:'bad',mode:'fixed',end_date:'2026-02-30T00:00:00Z'}),{status:400});
});

test('addons validate RADIUS metadata, enforce subscriber scope and protect referenced packages',t=>{
 const {call,owner,other,createAddon}=fixture(t),addon=createAddon();
 const assignment=call('POST','/addons/users',{subscriber_id:'s1',addon_id:addon.id},owner);
 assert.equal(assignment.radius_application,'not_integrated');assert.equal(assignment.capability.billing,false);
 assert.throws(()=>call('POST','/addons/users',{subscriber_id:'s2',addon_id:addon.id},owner),{status:404});
 assert.throws(()=>call('DELETE',`/addons/users/${assignment.id}`,{revision:1},other),{status:404});
 assert.throws(()=>call('DELETE',`/addons/${addon.id}`,{revision:1}),{status:409});
 assert.throws(()=>call('POST','/addons',{name:'Bad RADIUS',period_days:1,price_cents:1,pool_name:'line\nbreak'}),{status:400});
 call('DELETE',`/addons/users/${assignment.id}`,{revision:1},owner);
 assert.equal(call('DELETE',`/addons/${addon.id}`,{revision:1}).deleted,true);
});

test('firmware metadata rejects unsafe URLs and CPE commands require a real adapter',t=>{
 const {call,owner}=fixture(t);
 const firmware={name:'Stable image',manufacturer:'Vendor',model:'Router',version:'1.0',url:'https://downloads.example.com/router.bin',sha256:'ab'.repeat(32)};
 const saved=call('POST','/cpe/firmware',firmware);assert.equal(saved.downloaded,false);assert.equal(saved.remote_execution,false);
 for(const unsafe of ['http://downloads.example.com/router.bin','https://127.0.0.1/file','https://user:password@example.com/file','https://localhost/file','https://router.local/file','https://example.com:8080/file'])assert.throws(()=>call('POST','/cpe/firmware',{...firmware,url:unsafe}),{status:400});
 assert.throws(()=>call('GET','/cpe/firmware',{},owner),{status:403});
 const device=call('POST','/cpe/devices',{name:'Observed router',serial_number:'router-1',subscriber_id:'s1',observed_at:new Date().toISOString()});
 assert.equal(device.source,'manual_observation');assert.equal(device.remote_execution,false);
 assert.throws(()=>call('POST',`/cpe/devices/${device.id}/reboot`,{}),{status:501});
 assert.throws(()=>call('POST','/cpe/devices',{name:'Future observation',serial_number:'router-2',observed_at:'2999-01-01T00:00:00Z'}),{status:400});
});

test('permission and readonly records are metadata and cannot create an admin login',t=>{
 const {call,db,owner}=fixture(t);
 const group=call('POST','/permissions/groups',{name:'Support metadata',permissions:['view_users','issue_tickets']});assert.equal(group.enforcement,'metadata_only');
 const groups=call('GET','/permissions/groups');
 assert.equal(groups.permission_keys.length,222);
 assert.ok(groups.permission_keys.includes('change_subreseller_passwords'));
 assert.ok(groups.permission_keys.includes('manage_subreseller_services'));
 assert.ok(groups.permission_keys.includes('edit_invoice_due_days'));
 assert.equal(new Set(groups.permission_keys).size,222);
 assert.equal(groups.system_group.locked,true);
 assert.deepEqual(groups.system_group.permissions,groups.permission_keys);
 const readonly=call('POST','/readonly-users',{name:'Viewer',username:'viewer',reseller_ids:['r1'],permission_group_ids:[group.id],disabled:false});
 assert.equal(readonly.login_enabled,false);assert.equal(db.prepare('SELECT COUNT(*) n FROM operators').get().n,4);
 assert.throws(()=>call('POST','/readonly-users',{name:'Unsafe login',username:'unsafe',password:'password'}),{status:400});
 assert.throws(()=>call('POST','/permissions/groups',{name:'Arbitrary permission',permissions:['become_admin']}),{status:400});
 assert.throws(()=>call('GET','/permissions/groups',{},owner),{status:403});
 assert.equal(call('GET','/readonly-users/add').login_enabled,false);
});

test('system and load-balance operations fail truthfully without side effects',t=>{
 const {call,db}=fixture(t);
 for(const path of ['/settings/network/test','/settings/ssl/request','/settings/services/reboot','/settings/backups/import','/settings/two-factor-auth/enable'])assert.throws(()=>call('POST',path,{arbitrary_path:'/etc/passwd'}),{status:501});
 assert.equal(call('GET','/settings/network').applied,false);
 const before=db.prepare('SELECT COUNT(*) n FROM reference_resources').get().n;
 assert.equal(call('GET','/load-balance/list-reports').available,false);
 assert.throws(()=>call('POST','/load-balance/jobs',{nas_ids:[],threshold:10,unit:'Mbps',window_seconds:60}),{status:409});
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_resources').get().n,before);
});

test('failed audit rolls back operational mutations and cross-scope spoofing is rejected',t=>{
 const {call,state,db,owner,request}=fixture(t);
 state.auditFailure=true;
 assert.throws(()=>call('POST','/tickets',{title:'Must roll back'},owner),/Audit unavailable/);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM reference_resources').get().n,0);
 state.auditFailure=false;
 assert.throws(()=>call('POST','/tickets',{title:'Spoofed owner',reseller_id:'r2'},owner),{status:403});
 assert.throws(()=>call('GET','/tickets',{},null),{status:401});
 assert.equal(request('GET','/unrelated'),undefined);
 assert.throws(()=>request('GET','/tickets',{},owner,{search:123}),{status:400});
 assert.throws(()=>request('GET','/tickets',{},owner,{arbitrary:'query'}),{status:400});
 const domain=call('POST','/settings/domains',{domain:'console.example.com',reseller_id:'r1'});
 const updated=call('PATCH',`/settings/domains/${domain.id}`,{revision:1,logo_url:'https://assets.example.com/logo.png'});
 assert.equal(updated.reseller_id,'r1');assert.equal(updated.application,'stored_configuration_only');
});
