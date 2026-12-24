import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { transaction } from '../src/db.mjs';
import { randomId, hashPassword, verifyPassword } from '../src/security.mjs';
import { createReferenceSubscribers, REFERENCE_SUBSCRIBERS_SCHEMA } from '../src/reference-subscribers.mjs';

const adminPassword='ReferenceAdminPassword!123',pppPassword='SyntheticPPPPassword!123';
function fixture(t){
  const s=createService({encryptionKey:'f7'.repeat(32),adminEmail:'reference-admin',adminPassword,timezone:'UTC'});t.after(()=>s.close());
  if(!s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_subscriber_profiles'").get())s.db.exec(REFERENCE_SUBSCRIBERS_SCHEMA);
  const actor=s.login('reference-admin',adminPassword).actor;
  const plan=s.createPlan(actor,{name:'Reference fixture service',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  const partners=[];for(let n=1;n<=2;n++){const row=s.createReseller(actor,{name:`Reference partner ${n}`,email:`reference-partner-${n}@example.test`,password:`ReferencePartnerPassword${n}!`});partners.push(s.login(row.email,`ReferencePartnerPassword${n}!`).actor);}
  const db=s.db,get=(sql,...args)=>{const row=db.prepare(sql).get(...args);return row?{...row}:null;},all=(sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})),run=(sql,...args)=>db.prepare(sql).run(...args);
  const check=(who,admin=false)=>{if(!who||!['admin','reseller'].includes(who.role))throw Object.assign(new Error('Sign in'),{status:401});if(admin&&who.role!=='admin')throw Object.assign(new Error('Admin required'),{status:403});};
  const api=createReferenceSubscribers({db,get,all,run,check,tx:work=>transaction(db,work),service:s,iso:(time=Date.now())=>new Date(time).toISOString(),randomId,timezone:'UTC',operationKey:'f7'.repeat(32),audit:(who,action,detail,resellerId=null)=>run('INSERT INTO audit VALUES(?,?,?,?,?,?)',randomId(),who?.id??null,resellerId??who?.reseller_id??null,action,detail,new Date().toISOString())});
  const user=(who=partners[0],extra={})=>api.createUser(who,{name:'Reference user',username:'reference-'+randomId().slice(0,12),password:pppPassword,plan_id:plan.id,...extra});
  return{s,api,actor,partners,plan,user,get,all,run};
}
function snapshot(f){return Object.fromEntries(['subscribers','invoices','payments','audit','coa_actions','reference_subscriber_profiles','reference_user_events','reference_wallet_accounts','reference_wallet_entries','reference_money_transfers','reference_operations'].map(name=>[name,f.all(`SELECT * FROM ${name} ORDER BY rowid`)]));}
const topup=(f,resellerId,amount,requestId,extra={})=>f.api.createTransfer(f.actor,{to_reseller_id:resellerId,amount_cents:amount,confirm_amount_cents:amount,payment_status:'paid',method:'cash',request_id:requestId,...extra});
const wallet=(f,who,kind,ownerId)=>f.api.getWallet(who,{owner_kind:kind,owner_id:ownerId});
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;

test('subscriber contact/location/line metadata and own price are persisted without returning credentials or rewriting issued invoices',t=>{
  const f=fixture(t),who=f.partners[0],created=f.user(f.actor,{reseller_id:who.reseller_id,mobile:'+96100000000',address:'Synthetic address',region:'Test region',building:'Test building',line_type:'fiber',line_id:'FTEST',tenant_name:'Fixture tenant',note:'Synthetic note',latitude:33.8,longitude:35.5,own_price:true,own_price_cents:750,invoice_due_days:5});
  assert.equal(created.user.mobile,'+96100000000');assert.equal(created.user.own_price_cents,750);assert.equal(created.user.revision,1);assert.deepEqual(Object.keys(created.tabs),['overview','info','location','documents','quota','live_graph','invoices','wallet','counters','refills','logs']);
  const invoice=f.s.listInvoices(who)[0];assert.equal(invoice.amount_cents,750);f.s.recordPayment(who,invoice.id,{amount_cents:750,reference:'REFERENCE-INITIAL-PAID'});
  const paidBefore=f.get('SELECT * FROM invoices WHERE id=?',invoice.id),expiry=f.get('SELECT valid_until FROM subscribers WHERE id=?',created.user.id).valid_until;
  const saved=f.api.updateUser(f.actor,created.user.id,{revision:created.revision,own_price_cents:600,note:'Changed note',password:''});assert.equal(saved.user.note,'Changed note');assert.equal(saved.user.own_price_cents,600);
  const future=f.s.createInvoice(who,{subscriber_id:created.user.id});assert.equal(future.amount_cents,600,'The shared core future-invoice hook uses the persisted own price');
  f.api.updateUser(f.actor,created.user.id,{revision:saved.revision,own_price_cents:500});assert.equal(f.s.createInvoice(who,{subscriber_id:created.user.id}).amount_cents,600,'Already issued pending terms are retained');
  assert.deepEqual(f.get('SELECT * FROM invoices WHERE id=?',invoice.id),paidBefore);assert.equal(f.get('SELECT valid_until FROM subscribers WHERE id=?',created.user.id).valid_until,expiry);
  const encoded=JSON.stringify(f.api.getUser(who,created.user.id));assert.ok(!encoded.includes(pppPassword));assert.ok(!encoded.includes('password_hash'));assert.equal(created.user.secret,undefined);assert.equal(created.capabilities.mac_binding,false);
});

test('stale/invalid metadata and late core failures roll back the complete user update including contacts, invoices and logs',t=>{
  const f=fixture(t),who=f.partners[0],created=f.user(who),invoice=f.s.listInvoices(who)[0];f.s.recordPayment(who,invoice.id,{amount_cents:invoice.amount_cents,reference:'REFERENCE-ACTIVE-PAID'});
  const other=f.s.createPlan(f.actor,{name:'Second fixture plan',price_cents:2000,currency:'USD',cycle_days:30,daily_quota_bytes:2000,down_kbps:40000,up_kbps:10000,fup_down_kbps:5000,fup_up_kbps:2000});
  const before=snapshot(f);
  assert.throws(()=>f.api.updateUser({...who,navigation_permissions:['edit_invoice_due_days']},created.user.id,{revision:created.revision,invoice_due_days:7}),{status:403});
  assert.throws(()=>f.api.updateUser(f.actor,created.user.id,{revision:created.revision,own_price:true,own_price_cents:500,note:'Must roll back',plan_id:other.id}),{status:409});assert.deepEqual(snapshot(f),before);
  assert.throws(()=>f.api.updateUser(who,created.user.id,{revision:0,note:'Stale'}),{status:409});
  for(const patch of[{latitude:91,longitude:35},{latitude:33},{own_price:true,own_price_cents:null},{invoice_due_days:-1},{mac_address:'not-a-mac'},{reseller_id:f.partners[1].reseller_id},{valid_until:'2040-01-01'},{discount_percent:5},{secret:'injection'}])assert.throws(()=>f.api.updateUser(who,created.user.id,{revision:created.revision,...patch}),{status:400});
  assert.deepEqual(snapshot(f),before);assert.throws(()=>f.api.getUser(f.partners[1],created.user.id),{status:404});
});

test('a reseller cannot create or bulk-update a free own-price override to bypass assigned service pricing',t=>{
  const f=fixture(t),who=f.partners[0];f.s.createResellerService(f.actor,{reseller_id:who.reseller_id,plan_id:f.plan.id,price_cents:1500});
  const before=snapshot(f),row={name:'No free bypass',username:'no-free-price-bypass',password:pppPassword,plan_id:f.plan.id,own_price:true,own_price_cents:0};
  assert.throws(()=>f.api.createUser(who,row),{status:403});assert.throws(()=>f.api.bulkUsers(who,{mode:'create',dry_run:false,request_id:'forbidden-bulk-free-price',rows:[row]}),{status:403});assert.deepEqual(snapshot(f),before);
  const created=f.user(who);assert.equal(f.s.listInvoices(who)[0].amount_cents,1500);const current=snapshot(f);
  assert.throws(()=>f.api.updateUser(who,created.user.id,{revision:created.revision,own_price:true,own_price_cents:0}),{status:403});assert.throws(()=>f.api.bulkUsers(who,{mode:'update',dry_run:false,request_id:'forbidden-update-price',rows:[{id:created.user.id,revision:created.revision,own_price:true,own_price_cents:0}]}),{status:403});assert.deepEqual(snapshot(f),current);
  const admin=f.api.updateUser(f.actor,created.user.id,{revision:created.revision,own_price:true,own_price_cents:900});const contact=f.api.updateUser(who,created.user.id,{revision:admin.revision,own_price:true,own_price_cents:900,note:'Same administrator-set price preserved'});assert.equal(contact.user.own_price_cents,900);assert.equal(contact.user.own_price_editable,false);assert.equal(contact.capabilities.own_price,false);
  assert.throws(()=>f.api.updateUser(who,created.user.id,{revision:contact.revision,own_price:false}),{status:403});
});

test('customer grouping and document metadata enforce owner scope and retain no file content or plaintext portal password',t=>{
  const f=fixture(t),who=f.partners[0],customer=f.api.createCustomer(who,{name:'Fixture household',portal_login:'fixture-household',password:'SyntheticPortalPassword!123',mobile:'12345'}),other=f.api.createCustomer(f.partners[1],{name:'Other household'});
  const created=f.user(who,{customer_id:customer.id});assert.equal(f.api.getCustomer(who,customer.id).users[0].id,created.user.id);
  assert.equal(customer.portal_authentication_supported,false);assert.equal(customer.password_hash,undefined);assert.ok(verifyPassword('SyntheticPortalPassword!123',f.get('SELECT password_hash FROM reference_customers WHERE id=?',customer.id).password_hash));
  assert.throws(()=>f.api.getCustomer(f.partners[1],customer.id),{status:404});assert.throws(()=>f.api.updateUser(who,created.user.id,{revision:created.revision,customer_id:other.id}),{status:404});assert.throws(()=>f.api.deleteCustomer(who,customer.id,{revision:customer.revision}),{status:409});
  const doc=f.api.createUserDocument(who,created.user.id,{kind:'id_front',filename:'fixture.pdf',media_type:'application/pdf',size_bytes:120,sha256:'a'.repeat(64),note:'Metadata only'});assert.equal(f.api.userDocuments(who,created.user.id).content_storage_supported,false);
  for(const patch of[{filename:'../../secret.pdf'},{filename:'C:\\private.pdf'},{data:'base64payload'},{path:'/etc/passwd'},{url:'https://example.test/file'}])assert.throws(()=>f.api.createUserDocument(who,created.user.id,{kind:'id_front',filename:'fixture.pdf',media_type:'application/pdf',size_bytes:120,...patch}),{status:400});
  assert.throws(()=>f.api.deleteUserDocument(f.partners[1],created.user.id,doc.id,{revision:doc.revision}),{status:404});f.api.deleteUserDocument(who,created.user.id,doc.id,{revision:doc.revision});assert.equal(f.api.userDocuments(who,created.user.id).items.length,0);assert.equal(f.get('SELECT COUNT(*) n FROM reference_user_documents WHERE id=?',doc.id).n,1);
});

test('archive/restore and cancellation decisions preserve expiry/history and stop access through the shared guard',t=>{
  const f=fixture(t),who=f.partners[0],created=f.user(who),invoice=f.s.listInvoices(who)[0];f.s.recordPayment(who,invoice.id,{amount_cents:invoice.amount_cents,reference:'REFERENCE-ARCHIVE-PAID'});const before=f.get('SELECT valid_until FROM subscribers WHERE id=?',created.user.id).valid_until;
  const archived=f.api.archiveUser(who,created.user.id,{revision:created.revision,reason:'Synthetic archive'});assert.ok(archived.user.archived_at);assert.equal(f.api.referenceAccessAllowed({id:created.user.id}),false);assert.equal(f.api.listUsers(who).total,0);assert.equal(f.api.listUsers(who,{status:'archived'}).total,1);
  assert.throws(()=>f.api.updateUser(who,created.user.id,{revision:archived.revision,status:'active'}),{status:409});const restored=f.api.restoreUser(who,created.user.id,{revision:archived.revision});assert.equal(f.api.referenceAccessAllowed({id:created.user.id}),true);assert.equal(restored.user.status,'active');assert.equal(restored.user.valid_until,before);
  const request=f.api.createLineRequest(who,created.user.id,{reason:'Fixture line request'});assert.throws(()=>f.api.decideLineRequest(who,request.id,'approve',{revision:request.revision}),{status:403});
  const decided=f.api.decideLineRequest(f.actor,request.id,'approve',{revision:request.revision});assert.equal(decided.status,'approved');assert.equal(f.api.getUser(who,created.user.id).user.line_cancelled,true);assert.equal(f.api.referenceAccessAllowed({id:created.user.id}),false);assert.equal(f.get('SELECT valid_until FROM subscribers WHERE id=?',created.user.id).valid_until,before);assert.equal(f.s.listInvoices(who).find(row=>row.id===invoice.id).status,'paid');
});

test('subscriber passwords can be deferred or one printable character, with blank edits preserving the previous credential',t=>{
  const f=fixture(t),s=f.s,admin=f.actor;
  const nas=s.createNas(admin,{name:'Test gate',ip:'192.0.2.41',exporter_ip:'192.0.2.41',secret:randomId()});
  const details={name:'Subscriber awaiting setup',username:'no-credential',plan_id:f.plan.id};
  const pending=s.createSubscriber(admin,details);
  assert.equal(pending.provisioning_required,true);
  const second=f.api.createUser(admin,{...details,username:'setup-later',password:''});
  assert.equal(s.listSubscribers(admin).filter(x=>x.provisioning_required).length,2);
  const invoice=s.listInvoices(admin).find(r=>r.subscriber_id===second.user.id);
  s.recordPayment(admin,invoice.id,{amount_cents:invoice.amount_cents,reference:randomId()});
  const attributes={'User-Name':'setup-later','NAS-IP-Address':nas.ip};
  assert.throws(()=>s.authorize(attributes),{status:403});
  let revision=second.revision;
  for(const password of ['0','#','أ','👋',' test ']){
    const update=f.api.updateUser(admin,second.user.id,{revision,password});
    assert.equal(update.user.secret,undefined);
    const saved=f.api.updateUser(admin,second.user.id,{revision:update.revision,password:''});
    revision=saved.revision;
    s.updateSubscriber(admin,second.user.id,{password:''});
    assert.equal(s.authorize(attributes)['control:Cleartext-Password'].value[0],password);
  }
  for(const password of ['\0','\n','   ',false,1,null,'x'.repeat(257)])assert.throws(()=>s.updateSubscriber(admin,second.user.id,{password}),{status:400});
  assert.throws(()=>s.createReseller(admin,{name:'Operator',email:'example@test.test',password:'\n'}),{status:400});
  assert.equal(s.listSubscribers(admin).filter(x=>x.provisioning_required).length,1);
});

test('single PPP edit changes one login for the next authorization and leaves live policy and billing alone',t=>{
  const f=fixture(t),{s,actor,api}=f;
  const nas=s.createNas(actor,{name:'Fixture gateway',ip:'192.0.2.42',exporter_ip:'192.0.2.42',secret:randomId()});
  const {user,revision}=f.user(),other=f.user().user;
  const invoice=s.listInvoices(actor).find(row=>row.subscriber_id===user.id);
  s.recordPayment(actor,invoice.id,{amount_cents:invoice.amount_cents,reference:randomId()});
  const attrs={'NAS-IP-Address':nas.ip,'User-Name':user.username};
  s.accounting({...attrs,'Acct-Status-Type':'Start','Acct-Session-Id':randomId(),'Framed-IP-Address':'192.0.2.43'});
  const sessions=()=>f.all('SELECT * FROM sessions WHERE ended_at IS NULL');
  const policy=reply=>Object.fromEntries(Object.entries(reply).filter(([key])=>key.startsWith('reply:')&&key!=='reply:Session-Timeout'));
  const before=snapshot(f),live=sessions(),rates=policy(s.authorize(attrs));
  assert.equal(live.length,1);
  const reconcile=t.mock.method(s,'reconcile'),password=randomId();
  const saved=api.updateUser(actor,user.id,{revision,expected_username:user.username,password});
  assert.equal(reconcile.mock.callCount(),0);
  assert.deepEqual(Object.keys(saved.user).sort(),['id','provisioning_required','revision','username']);
  assert.deepEqual(saved,{user:{id:user.id,username:user.username,revision:revision+1,provisioning_required:false},revision:revision+1});
  const reply=s.authorize(attrs),after=snapshot(f);
  assert.ok(reply['control:Cleartext-Password'].value[0]===password);
  assert.deepEqual(policy(reply),rates);
  assert.deepEqual(sessions(),live);
  for(const table of ['invoices','payments','coa_actions','reference_wallet_accounts','reference_wallet_entries','reference_money_transfers','reference_operations']){
    assert.deepEqual(after[table],before[table],table);
  }
  const account=(state,id)=>state.subscribers.find(row=>row.id===id);
  const old=account(before,user.id),current=account(after,user.id);
  assert.ok(current.secret!==old.secret&&!current.secret.includes(password));
  assert.deepEqual({...current,secret:undefined},{...old,secret:undefined});
  assert.deepEqual(account(after,other.id),account(before,other.id));
  assert.equal(after.reference_user_events.length,before.reference_user_events.length+1);
  assert.ok(after.audit.length>before.audit.length);
  const output=JSON.stringify([saved,after.audit,after.reference_user_events]);
  for(const value of [password,pppPassword,current.secret,old.secret])assert.ok(!output.includes(value));
  assert.throws(()=>api.updateUser(actor,user.id,{revision,expected_username:user.username,password:randomId()}),{status:409});
  assert.deepEqual(snapshot(f),after);
});

test('single PPP edit rejects stale identity, stale revision, invalid passwords and mixed changes atomically',t=>{
  const f=fixture(t),{user,revision}=f.user(),before=snapshot(f);
  const body={expected_username:user.username,password:randomId()};
  const save=data=>f.api.updateUser(f.actor,user.id,data);
  assert.throws(()=>save(body),{status:428});
  assert.throws(()=>save({...body,revision:revision-1}),{status:409});
  assert.throws(()=>save({...body,revision,expected_username:user.username.toUpperCase()}),{status:409});
  for(const patch of [{expected_username:''},{expected_username:42},{password:''},{password:null},{password:'\n'},{status:'suspended'},{note:'Other edit'}]){
    assert.throws(()=>save({...body,revision,...patch}),{status:400});
  }
  assert.deepEqual(snapshot(f),before);
});

test('single PPP edit enforces reseller scope, read-only access, archive and cancellation guards',t=>{
  const f=fixture(t),[owner,other]=f.partners,{user,revision}=f.user(owner,{password:''});
  assert.equal(user.provisioning_required,true);
  const save=(actor,record,version)=>f.api.updateUser(actor,record.id,{revision:version,expected_username:record.username,password:randomId()});
  const before=snapshot(f);
  assert.throws(()=>save(other,user,revision),{status:404});
  assert.throws(()=>save({...owner,read_only:true},user,revision),{status:403});
  assert.deepEqual(snapshot(f),before);
  const saved=save(owner,user,revision);
  assert.equal(saved.revision,revision+1);
  assert.ok(!f.api.getUser(owner,user.id).user.provisioning_required);
  const archived=f.api.archiveUser(owner,user.id,{revision:saved.revision,reason:'Fixture archive'});
  const second=f.user(owner).user,request=f.api.createLineRequest(owner,second.id,{reason:'Fixture cancellation'});
  f.api.decideLineRequest(f.actor,request.id,'approve',{revision:request.revision});
  const cancelled=f.api.getUser(owner,second.id),blocked=snapshot(f);
  assert.throws(()=>save(f.actor,user,archived.revision),{status:409});
  assert.throws(()=>save(f.actor,second,cancelled.revision),{status:409});
  assert.deepEqual(snapshot(f),blocked);
});

test('bulk dry-run, invalid/stale later rows and idempotent apply remain atomic across nested core transactions',t=>{
  const f=fixture(t),who=f.partners[0],row=n=>({name:`Bulk ${n}`,username:`reference-bulk-${n}`,password:pppPassword,plan_id:f.plan.id,note:'Synthetic bulk'}),before=snapshot(f);
  const dry=f.api.bulkUsers(who,{mode:'create',dry_run:true,rows:[row(1),row(2)]});assert.equal(dry.total,2);assert.equal(dry.dry_run,true);assert.deepEqual(snapshot(f),before);
  assert.throws(()=>f.api.bulkUsers(who,{mode:'create',dry_run:false,request_id:'bulk-invalid-rows',rows:[row(1),{...row(2),password:'bad\u0000value'}]}),{status:400});assert.deepEqual(snapshot(f),before);
  const payload={mode:'create',dry_run:false,request_id:'bulk-valid-rows',rows:[row(1),row(2)]},saved=f.api.bulkUsers(who,payload),replay=f.api.bulkUsers(who,payload);assert.deepEqual(replay,saved);assert.equal(f.api.listUsers(who).total,2);
  const after=snapshot(f),updates=[{id:saved.items[0].id,revision:saved.items[0].revision,note:'First update'},{id:saved.items[1].id,revision:0,note:'Stale second'}];assert.throws(()=>f.api.bulkUsers(who,{mode:'update',dry_run:false,request_id:'bulk-stale-update',rows:updates}),{status:409});assert.deepEqual(snapshot(f),after);
  assert.throws(()=>f.api.bulkUsers(who,{...payload,rows:[{...row(1),name:'Changed operation'}]}),{status:409});assert.ok(!JSON.stringify(f.all('SELECT * FROM reference_operations')).includes(pppPassword));
});

test('password-bearing operation replay uses a required domain-separated server HMAC rather than a fast unkeyed password oracle',t=>{
  const f=fixture(t),who=f.partners[0],payload={mode:'create',dry_run:false,request_id:'hmac-protected-bulk',rows:[{name:'HMAC fixture',username:'hmac-operation-fixture',password:pppPassword,plan_id:f.plan.id}]};
  const result=f.api.bulkUsers(who,payload),row=f.get('SELECT * FROM reference_operations WHERE operator_id=? AND request_id=?',who.id,payload.request_id);
  const expected=createHmac('sha256',Buffer.from('f7'.repeat(32),'hex')).update('nexus-reference-operations-v1\0').update(JSON.stringify(canonical({operator_id:who.id,action:'bulk-users',body:payload}))).digest('hex');
  assert.equal(row.payload_hash,expected);assert.notEqual(row.payload_hash,createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex'));assert.ok(!JSON.stringify(row).includes(pppPassword));assert.ok(!JSON.stringify(row).includes('f7'.repeat(32)));
  assert.deepEqual(f.api.bulkUsers(who,payload),result);assert.throws(()=>f.api.bulkUsers(who,{...payload,rows:[{...payload.rows[0],password:'ChangedPPPPassword!123'}]}),{status:409});
  assert.throws(()=>createReferenceSubscribers({db:f.s.db}),/operation key is missing or invalid/);assert.throws(()=>createReferenceSubscribers({db:f.s.db,operationKey:'short'}),/operation key is missing or invalid/);
});

test('reseller editing supports typed hierarchy/contact/status with proper password hashing and revokes prior sessions',t=>{
  const f=fixture(t),created=f.api.createReferenceReseller(f.actor,{name:'New typed reseller',login:'reference-new-login',password:'InitialReferencePassword!123',parent_reseller_id:f.partners[0].reseller_id,phone:'555',permission_group:'admin_reseller',vlans:[100,100],nas_ips:['192.0.2.2']});
  assert.equal(created.parent_reseller_id,f.partners[0].reseller_id);assert.deepEqual(created.vlans,[100]);assert.equal(created.supported.monthly_account,false);assert.equal(created.password_hash,undefined);
  const login=f.s.login('reference-new-login','InitialReferencePassword!123'),opBefore=f.get('SELECT * FROM operators WHERE reseller_id=?',created.id),saved=f.api.updateReferenceReseller(f.actor,created.id,{revision:created.revision,name:'Renamed typed reseller',new_password:''});assert.equal(f.get('SELECT password_hash FROM operators WHERE reseller_id=?',created.id).password_hash,opBefore.password_hash);
  assert.throws(()=>f.api.updateReferenceReseller(f.actor,f.partners[0].reseller_id,{revision:0,parent_reseller_id:created.id}),{status:400});assert.throws(()=>f.api.updateReferenceReseller(f.partners[0],created.id,{revision:saved.revision,name:'No'}),{status:403});
  const changed=f.api.updateReferenceReseller(f.actor,created.id,{revision:saved.revision,new_password:'ChangedReferencePassword!123',login:'reference-renamed-login'});assert.equal(f.s.authenticate(login.token),null);assert.ok(verifyPassword('ChangedReferencePassword!123',f.get('SELECT password_hash FROM operators WHERE reseller_id=?',created.id).password_hash));assert.throws(()=>f.s.login('reference-new-login','InitialReferencePassword!123'),{status:401});
  const token=f.s.login(changed.login,'ChangedReferencePassword!123').token;f.api.updateReferenceReseller(f.actor,created.id,{revision:changed.revision,status:'suspended'});assert.equal(f.s.authenticate(token),null);
});

test('older and equal-created readonly operators cannot replace the primary reseller directory login or receive its password reset',t=>{
  const f=fixture(t),who=f.partners[0],primary=f.get('SELECT * FROM operators WHERE id=?',who.id),before=[];
  assert.ok(f.get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'"),'The integrated readonly access schema is present');
  for(let n=1;n<=2;n++){
    const operatorId='0'.repeat(30)+String(n).padStart(2,'0'),resourceId=randomId(),createdAt=n===1?'2000-01-01T00:00:00.000Z':primary.created_at;
    f.run('INSERT INTO operators VALUES(?,?,?,?,?,?,?,?)',operatorId,'reseller',who.reseller_id,`linked-readonly-${n}`,'Linked readonly fixture',hashPassword(`ReadonlyOriginalPassword${n}!`),'active',createdAt);
    f.run('INSERT INTO reference_resources VALUES(?,?,?,?,?,?,?,?,NULL)',resourceId,'readonly_user',who.reseller_id,JSON.stringify({name:'Linked readonly fixture',username:`linked-readonly-${n}`,reseller_ids:[who.reseller_id],permission_group_ids:[],disabled:false}),1,f.actor.id,createdAt,createdAt);
    f.run('INSERT INTO reference_operator_access VALUES(?,?,?,?,?,?)',operatorId,resourceId,who.reseller_id,f.actor.id,createdAt,createdAt);before.push(f.get('SELECT * FROM operators WHERE id=?',operatorId));
  }
  const row=f.api.getReferenceReseller(f.actor,who.reseller_id);assert.equal(row.login,primary.email);
  const saved=f.api.updateReferenceReseller(f.actor,who.reseller_id,{revision:row.revision,login:'primary-renamed-fixture',new_password:'PrimaryChangedPassword!123'});assert.equal(saved.login,'primary-renamed-fixture');assert.ok(verifyPassword('PrimaryChangedPassword!123',f.get('SELECT password_hash FROM operators WHERE id=?',primary.id).password_hash));
  for(const original of before)assert.deepEqual(f.get('SELECT * FROM operators WHERE id=?',original.id),original);
});

test('paid/unpaid local transfer states are explicit, immutable, exact-once and never grant another reseller wallet access',t=>{
  const f=fixture(t),first=f.partners[0],second=f.partners[1],id=first.reseller_id;
  const credit=topup(f,id,5000,'paid-credit-first');assert.ok(credit.posted_at);assert.equal(credit.external_delivery,false);assert.equal(wallet(f,first,'reseller',id).balance_cents,5000);
  const replay=topup(f,id,5000,'paid-credit-first');assert.deepEqual(replay,credit);assert.equal(wallet(f,first,'reseller',id).balance_cents,5000);assert.throws(()=>topup(f,id,5001,'paid-credit-first'),{status:409});
  assert.throws(()=>wallet(f,second,'reseller',id),{status:404});assert.throws(()=>f.api.adjustWallet(first,{owner_kind:'reseller',owner_id:id,direction:'add',amount_cents:1,confirm_amount_cents:1,request_id:'forbidden-self-credit'}),{status:403});
  const request=f.api.createTransfer(first,{to_reseller_id:id,amount_cents:2000,confirm_amount_cents:2000,payment_status:'not_paid',method:'whish',request_id:'unpaid-topup-request'});assert.equal(request.status,'pending');assert.equal(request.posted_at,null);assert.equal(wallet(f,first,'reseller',id).balance_cents,5000);
  const approved=f.api.decideTransfer(f.actor,request.id,'approve',{revision:request.revision,request_id:'approve-topup-request'});assert.equal(approved.status,'approved');assert.equal(approved.posted_at,null);
  assert.throws(()=>f.api.decideTransfer(first,request.id,'mark-paid',{revision:approved.revision,request_id:'forbidden-mark-paid'}),{status:403});const paid=f.api.decideTransfer(f.actor,request.id,'mark-paid',{revision:approved.revision,request_id:'paid-topup-request'});assert.ok(paid.posted_at);assert.equal(wallet(f,first,'reseller',id).balance_cents,7000);
  assert.equal(f.api.db,undefined);
  assert.throws(()=>f.run('UPDATE reference_wallet_entries SET amount_cents=0'),/immutable/);assert.throws(()=>f.run('DELETE FROM reference_wallet_entries'),/immutable/);assert.throws(()=>f.run('UPDATE reference_money_transfers SET amount_cents=1 WHERE id=?',credit.id),/immutable/);
  topup(f,second.reseller_id,300,'other-wallet-credit');const report=f.api.report(first,'wallet');assert.ok(report.total>0);assert.ok(report.items.every(row=>row.reseller_id===id));assert.ok(f.api.report(f.actor,'wallet').total>report.total);assert.throws(()=>f.api.getWallet(null,{}),{status:401});
});

test('double-entry reseller transfers and withdrawals reject overdrafts atomically without a partial recipient credit',t=>{
  const f=fixture(t),first=f.partners[0].reseller_id,second=f.partners[1].reseller_id;topup(f,first,3000,'initial-double-entry');
  const moved=f.api.createTransfer(f.actor,{from_reseller_id:first,to_reseller_id:second,amount_cents:1200,confirm_amount_cents:1200,request_id:'between-two-wallets'});assert.ok(moved.posted_at);assert.equal(wallet(f,f.actor,'reseller',first).balance_cents,1800);assert.equal(wallet(f,f.actor,'reseller',second).balance_cents,1200);
  const before=snapshot(f);assert.throws(()=>f.api.createTransfer(f.actor,{from_reseller_id:first,to_reseller_id:second,amount_cents:9999,confirm_amount_cents:9999,request_id:'overdraft-move'}),{status:409});assert.deepEqual(snapshot(f),before);
  const withdrawal=f.api.createTransfer(f.actor,{reseller_id:second,amount_cents:200,confirm_amount_cents:200,request_id:'withdraw-second-wallet'},'withdrawal');assert.ok(withdrawal.posted_at);assert.equal(wallet(f,f.actor,'reseller',second).balance_cents,1000);
  assert.throws(()=>topup(f,first,1.2,'fractional-credit'),{status:400});assert.throws(()=>f.api.createTransfer(f.actor,{to_reseller_id:first,amount_cents:100,confirm_amount_cents:101,request_id:'mismatch-credit'}),{status:400});assert.throws(()=>f.api.createTransfer(f.actor,{to_reseller_id:first,amount_cents:100,confirm_amount_cents:100,request_id:'bad-fields-credit',shell:'bad'}),{status:400});
});

test('manual wallet invoice payments preserve existing prepaid behavior and roll back the debit on a late core rejection',t=>{
  const f=fixture(t),who=f.partners[0],created=f.user(who),invoice=f.s.listInvoices(who)[0];
  f.api.adjustWallet(who,{owner_kind:'subscriber',owner_id:created.user.id,direction:'add',amount_cents:1500,confirm_amount_cents:1500,request_id:'user-cash-deposit'});
  const rule=f.s.createResellerService(f.actor,{reseller_id:who.reseller_id,plan_id:f.plan.id,enabled:false}),before=snapshot(f);
  const payment={owner_kind:'subscriber',owner_id:created.user.id,invoice_id:invoice.id,request_id:'user-wallet-invoice'};assert.throws(()=>f.api.payInvoiceFromWallet(who,payment),{status:403});assert.deepEqual(snapshot(f),before);
  f.s.updateResellerService(f.actor,rule.id,{enabled:true});const paid=f.api.payInvoiceFromWallet(who,payment);assert.equal(paid.invoice.status,'paid');assert.equal(paid.wallet.balance_cents,500);const expiry=f.get('SELECT valid_until FROM subscribers WHERE id=?',created.user.id).valid_until;
  assert.deepEqual(f.api.payInvoiceFromWallet(who,payment),paid);assert.equal(f.get('SELECT valid_until FROM subscribers WHERE id=?',created.user.id).valid_until,expiry);assert.equal(f.all('SELECT * FROM payments WHERE invoice_id=?',invoice.id).length,1);
  assert.throws(()=>f.api.payInvoiceFromWallet(f.partners[1],payment),{status:404});assert.equal(f.s.listInvoices(who).find(row=>row.id===invoice.id).payment_reference.startsWith('wallet:'),true);
});

test('wallet currencies remain independent when the global future billing currency changes',t=>{
  const f=fixture(t),who=f.partners[0],owner=who.reseller_id;topup(f,owner,800,'before-currency-change');
  const settings=f.s.getBillingSettings(f.actor);f.s.updateBillingSettings(f.actor,{currency:'EUR',quota_bytes_per_mb:settings.quota_bytes_per_mb,daily_reset_timezone:settings.daily_reset_timezone,revision:settings.revision});
  assert.equal(f.api.getWallet(who,{owner_kind:'reseller',owner_id:owner,currency:'USD'}).balance_cents,800);assert.equal(wallet(f,who,'reseller',owner).balance_cents,0);
  const before=snapshot(f);assert.throws(()=>topup(f,owner,100,'wrong-currency-credit',{currency:'USD'}),{status:400});assert.deepEqual(snapshot(f),before);
  topup(f,owner,200,'after-currency-change',{currency:'EUR'});assert.deepEqual(wallet(f,who,'reseller',owner).balances,[{currency:'EUR',balance_cents:200},{currency:'USD',balance_cents:800}]);
});

test('reference reports contain only recorded scoped events and actual counter/payment rows with honest missing history flags',t=>{
  const f=fixture(t),who=f.partners[0],created=f.user(who),other=f.user(f.partners[1]),today=new Date().toISOString().slice(0,10);
  assert.equal(f.api.report(who,'fup-log').total,0);assert.equal(f.api.report(who,'fup-log').historical_backfill,false);
  const eventId='fixture-policy-event';assert.equal(f.api.recordPolicyEvent({subscriber_id:created.user.id,type:'fup',level:1,policy_kind:'daily',event_id:eventId}).recorded,true);assert.equal(f.api.recordPolicyEvent({subscriber_id:created.user.id,type:'fup',level:1,policy_kind:'daily',event_id:eventId}).recorded,false);
  f.api.recordPolicyEvent({subscriber_id:other.user.id,type:'fup',level:2,policy_kind:'monthly'});const report=f.api.report(who,'fup-log');assert.equal(report.total,1);assert.equal(report.items[0].subscriber_id,created.user.id);assert.equal(report.items[0].level,1);assert.throws(()=>f.api.report(who,'fup-log',{reseller_id:f.partners[1].reseller_id}),{status:404});
  const counter=f.s.createCounter(f.actor,{name:'Fixture report counter',subnets:['198.18.0.0/16'],action:'statistics',enabled:true,free_percent:0,plan_ids:[]});f.run('INSERT INTO service_counter_usage(counter_id,subscriber_id,day,download_bytes,upload_bytes,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?,?,?,?)',counter.id,created.user.id,today,100,50,120,30);
  const stats=f.api.report(who,'counter-statistics',{period:'monthly'});assert.equal(stats.total,1);assert.equal(stats.items[0].quota_bytes,120);assert.equal(stats.items[0].free_quota_bytes,30);assert.equal(stats.items[0].peak_quota_bytes,null);assert.equal(stats.peak_quota_supported,true);
  assert.throws(()=>f.api.report(who,'counter-statistics',{from:'2020-01-01',to:'2030-01-01'}),{status:400});assert.throws(()=>f.api.report(who,'counter-statistics',{from:'2026-02-30'}),{status:400});
});

test('the reference handler returns bounded accurate pagination and fails safely for unsupported methods/fields',t=>{
  const f=fixture(t),who=f.partners[0],created=f.user(who),raw=f.get('SELECT * FROM subscribers WHERE id=?',created.user.id),insert=f.s.db.prepare('INSERT INTO subscribers(id,name,username,secret,plan_id,reseller_id,email,status,valid_until,created_at,static_ip,framed_pool) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  transaction(f.s.db,()=>{for(let n=0;n<500;n++)insert.run(randomId(),'Pagination fixture',`page-fixture-${String(n).padStart(3,'0')}`,raw.secret,raw.plan_id,raw.reseller_id,null,'active',null,raw.created_at,null,null);});
  const first=f.api.handle({actor:who,method:'GET',path:'/users',query:{page_size:'500'}}),second=f.api.handle({actor:who,method:'GET',path:'/users',query:{page_size:'500',page:'2'}});assert.equal(first.data.total,501);assert.equal(first.data.items.length,500);assert.equal(second.data.items.length,1);
  assert.equal(f.api.handle({actor:who,method:'GET',path:'/not-owned-here'}),undefined);assert.throws(()=>f.api.handle({actor:who,method:'PUT',path:'/users'}),{status:405});assert.throws(()=>f.api.handle({actor:null,method:'GET',path:'/users'}),{status:401});assert.throws(()=>f.api.handle({actor:who,method:'GET',path:'/users',query:{page_size:'501'}}),{status:400});assert.throws(()=>f.api.handle({actor:who,method:'GET',path:'/users',query:{sql:'SELECT secret'}}),{status:400});
  const detail=f.api.handle({actor:who,method:'GET',path:`/users/${created.user.id}/info`});assert.equal(detail.data.password_read,false);assert.equal(detail.data.secret,undefined);
});

test('new this month restricts subscriber results by date and reseller scope',t=>{
 const f=fixture(t),who=f.partners[0],old=f.user(who),fresh=f.user(who);
 f.user(f.partners[1]);
 f.run("UPDATE subscribers SET created_at='2020-01-01T00:00:00Z' WHERE id=?",old.user.id);
 const directory=f.api.handle({actor:who,method:'GET',path:'/users/directory',query:{status:'new_this_month',line_type:'all'}}).data;
 assert.deepEqual(directory.items.map(row=>row.id),[fresh.user.id]);
 assert.equal(directory.total,1);
 assert.equal(directory.items[0].secret,undefined);
 const result=f.api.listUsers(who,{status:'new_this_month'});
 assert.equal(result.total,1);
 assert.equal(result.items[0].id,fresh.user.id);
});

test('reseller dashboard groups default to empty and follow assignment and removal',t=>{
 const f=fixture(t),who=f.partners[0],id=who.reseller_id,group=randomId();
 assert.deepEqual(who.navigation_permissions,[]);
 const at=new Date().toISOString();
 f.run("INSERT INTO reference_resources VALUES(?,'permission_group',NULL,?,1,?,?,?,NULL)",group,JSON.stringify({name:'Sales',permissions:['view_users','add_users']}),f.actor.id,at,at);
 const row=()=>f.api.getReferenceReseller(f.actor,id);
 const set=value=>f.api.updateReferenceReseller(f.actor,id,{revision:row().revision,dashboard_group_id:value});
 assert.ok(row().dashboard_groups.some(g=>g.id===group));
 assert.throws(()=>set(randomId()),{status:400});
 set(group);
 const session=f.s.login(who.email,'ReferencePartnerPassword1!');
 assert.deepEqual(session.actor.navigation_permissions,['view_users','add_users']);
 assert.deepEqual(f.partners[1].navigation_permissions,[]);
 f.run("UPDATE reference_resources SET deleted_at=? WHERE id=?",at,group);
 assert.deepEqual(f.s.authenticate(session.token).navigation_permissions,[]);
 set('');
 assert.equal(row().dashboard_group_id,'');
});
