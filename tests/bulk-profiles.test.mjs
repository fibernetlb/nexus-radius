import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { clientSheets, readClients } from '../public/client-excel.js';

// Synthetic in-memory route tests. No dispatcher, listeners or external databases.
function fixture(t, liveTrafficClient = null) {
  const password = randomUUID();
  const service = createService({
    dbPath: ':memory:', encryptionKey: randomBytes(32).toString('hex'),
    adminEmail: 'profile-admin', adminPassword: password, timezone: 'UTC', liveTrafficClient
  });
  t.after(() => service.close());
  const admin = service.login('profile-admin', password).actor, db = service.db;
  const plan = service.createPlan(admin, {
    name: 'Bulk profiles fixture', price_cents: 1000, currency: 'USD', cycle_days: 30,
    daily_quota_bytes: 2000000, down_kbps: 24000, up_kbps: 8000, fup_down_kbps: 4000, fup_up_kbps: 1500
  });
  const add = (username, actor = admin) => service.createSubscriber(actor, {
    name: 'Fixture ' + username, username, password: randomUUID(), plan_id: plan.id
  });
  const call = (path, body, actor = admin, method = 'POST') =>
    service.referenceRequest({actor, method, path, query: {}, body}).data;
  const preview = (rows, actor) => call('/users/bulk', {mode: 'profile', dry_run: true, rows}, actor);
  const apply = (rows, actor, request_id = randomUUID()) =>
    call('/users/bulk', {mode: 'profile', dry_run: false, rows, request_id}, actor);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const snapshot = (...tables) => digest(tables.map(table => all('SELECT * FROM ' + table + ' ORDER BY rowid')));
  const business = () => ({
    billing: snapshot('plans', 'invoices', 'payments', 'reference_wallet_entries', 'daily_usage'),
    access: digest(all('SELECT id,secret,email,plan_id,status,reseller_id,valid_until,static_ip,framed_pool FROM subscribers ORDER BY id')),
    sessions: snapshot('sessions', 'accounting_recovery', 'coa_actions')
  });
  const state = () => ({
    ...business(),
    users: snapshot('subscribers','reference_subscriber_profiles','reference_user_events','reference_operations','audit')
  });
  const detail = sub => call('/users/' + sub.id, {}, admin, 'GET').user;
  const directory = () => call('/users/directory', {}, admin, 'GET').items;
  return {service, admin, db, add, call, preview, apply, all, business, state, detail, directory};
}
const change = (user, patch) => ({
  id: user.id, revision: user.revision ?? 0, original_username: user.username, ...patch
});

test('Excel mapping uses the scoped export, guarded profile preview and explicit new-client purchase quote',async t=>{
  const f=fixture(t),actor=f.admin;
  const existing=f.add('excel.fixture');
  const load=()=>({actor,users:f.call('/users/export',{},actor,'GET').items,
    plans:f.service.listPlans(actor),resellers:f.service.listResellers(actor)});
  const before=f.state(),sheets=await clientSheets(load());
  const [header,row]=sheets[0].rows;
  assert.equal((await readClients(sheets,load(),'profile')).entries.length,0);
  row[header.indexOf('Mobile')]='00961234';
  row[header.indexOf('Region')]='North';
  const [edit]=(await readClients(sheets,load(),'profile')).entries;
  assert.equal(f.preview([edit.data]).items[0].changes.length,2);
  assert.deepEqual(f.state(),before);
  f.apply([edit.data]);
  assert.equal(f.detail(existing).mobile,'00961234');
  assert.equal(f.detail(existing).region,'North');
  const fresh=await clientSheets(load());
  const addition=header.map(()=>''),afterUpdate=f.state();
  addition[header.indexOf('Username')]='excel.new';
  addition[header.indexOf('Customer name')]='New fixture';
  addition[header.indexOf('Service')]=load().plans[0].name;
  fresh[0].rows.push(addition);
  const rows=(await readClients(fresh,load(),'create')).entries.map(e=>e.data);
  const quote=f.call('/users/bulk',{mode:'create',dry_run:true,rows});
  assert.equal(quote.purchases[0].payment_mode,'unpaid_invoice');
  assert.equal(quote.items[0].username,'excel.new');
  assert.deepEqual(f.state(),afterUpdate);
  const saved=f.call('/users/bulk',{mode:'create',dry_run:false,rows,request_id:randomUUID(),batch_quote_token:quote.batch_quote_token});
  assert.equal(saved.items[0].provisioning_required,true);
  assert.equal(load().users.length,2);
});

test('profile preview is read-only, reports changed fields, and one save updates only the selected subscribers', t => {
  const f = fixture(t);
  const first = f.add('subscriber-1'), second = f.add('subscriber-2'), other = f.add('other');
  const patch = {
    name: 'ليلى حسن', mobile: '00123456', address: 'First street, apartment 2', building: 'North',
    switch_name: 'Main', device: 'ONT', line_type: 'fiber', line_id: 'F-12', note: 'First line\nSecond line'
  };
  const rows = [change(first, patch), change(second, {name: "Joy O'Neil"})];
  const before = f.state(), unselected = f.detail(other);
  const review = f.preview(rows);
  assert.equal(review.mode, 'profile');
  assert.equal(review.atomic, true);
  assert.equal(review.dry_run, true);
  assert.equal(review.total, 2);
  assert.deepEqual(f.state(), before);
  assert.deepEqual(review.items.map(item => item.id), [first.id, second.id]);
  const fields = review.items[0].changes;
  assert.deepEqual(Object.fromEntries(fields.map(x => [x.field,x.after])), patch);
  assert.equal(fields.find(x => x.field === 'name').before, first.name);
  assert.equal(fields.find(x => x.field === 'mobile').before, '');
  assert.deepEqual(review.items[1].changes, [{field:'name',before:second.name,after:"Joy O'Neil"}]);
  const id = randomUUID();
  const saved = f.apply(rows, f.admin, id);
  assert.equal(saved.dry_run, false);
  assert.equal(saved.atomic, true);
  assert.deepEqual(saved.items.map(item => item.revision), [1,1]);
  assert.deepEqual(saved.items.map(item => item.changes), review.items.map(item => item.changes));
  assert.doesNotMatch(JSON.stringify([review,saved]), /"(?:secret|password|password_hash|billing_terms_json)":/);
  const edited = f.detail(first);
  for (const [key, value] of Object.entries(patch)) assert.equal(edited[key], value, key);
  assert.equal(f.detail(second).name, "Joy O'Neil");
  assert.deepEqual(f.detail(other), unselected);
  assert.equal(f.directory().find(u => u.id === first.id).revision, 1);
  assert.deepEqual(f.business(), {billing:before.billing, access:before.access, sessions:before.sessions});
  const after = f.state();
  assert.deepEqual(f.apply(rows, f.admin, id), saved, 'retry returns the saved result');
  assert.throws(() => f.apply([rows[0]], f.admin, id), {status:409});
  assert.deepEqual(f.state(), after);
  f.apply([change(edited, {mobile:''})]);
  const cleared = f.detail(first);
  assert.equal(cleared.mobile, '');
  assert.equal(cleared.line_id, 'F-12');
  assert.equal(cleared.note, patch.note);
  assert.equal(cleared.revision, 2);
  const removeLine = [change(cleared,{line_type:'none'})];
  assert.deepEqual(f.preview(removeLine).items[0].changes.find(c => c.field==='line_id'),
    {field:'line_id',before:'F-12',after:''});
  f.apply(removeLine);
  assert.equal(f.detail(first).line_id,'');
});

test('profile import shares contact, descriptive MAC and coordinate rules with the individual editor', t => {
  const f=fixture(t), user=f.add('contact');
  const patch={
    email:' Contact@Example.TEST ',nationality:'Lebanese',region:'بيروت',cable_tag:'00007',
    landline:'01234567',tenant_name:'A. Person',tenant_phone:'000421',collector_name:'North',
    mac_address:'02-00-00-00-aa-ff',latitude:33.894,longitude:35.501
  };
  const expected={...patch,email:'contact@example.test',mac_address:'02:00:00:00:AA:FF'};
  const rows=[change(user,patch)],before=f.state();
  const review=f.preview(rows);
  assert.deepEqual(f.state(),before);
  assert.deepEqual(Object.fromEntries(review.items[0].changes.map(x=>[x.field,x.after])),expected);
  assert.equal(review.items[0].changes.find(x=>x.field==='latitude').before,null);
  assert.deepEqual(f.apply(rows).items,review.items);
  const saved=f.detail(user);
  for(const [key,value] of Object.entries(expected))assert.equal(saved[key],value,key);
  const settings=()=>JSON.parse(f.all('SELECT settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',user.id)[0].settings_json);
  assert.ok(!Object.hasOwn(settings(),'email'));
  assert.equal(f.all('SELECT * FROM reference_mac_bindings').length,0);
  const logs=JSON.stringify([f.all('SELECT * FROM audit'),f.all('SELECT * FROM reference_user_events')]);
  assert.ok(!logs.includes(expected.email)&&!logs.includes(expected.tenant_name));
  const correction=[change(saved,{longitude:-0.25})];
  f.apply(correction);
  const adjusted=f.detail(user);
  assert.equal(adjusted.longitude,-0.25);
  assert.equal(adjusted.latitude,patch.latitude);
  const erase=[change(adjusted,{email:'',mac_address:'',tenant_name:'',latitude:null,longitude:null})];
  assert.equal(f.preview(erase).items[0].changes.find(x=>x.field==='longitude').after,null);
  f.apply(erase);
  const cleared=f.detail(user);
  assert.equal(cleared.email,null);
  assert.equal(cleared.mac_address,'');
  assert.equal(cleared.tenant_name,'');
  assert.equal(cleared.latitude,null);
  assert.equal(cleared.longitude,null);
  assert.equal(cleared.tenant_phone,'000421');
  assert.deepEqual(f.business(),{billing:before.billing,access:before.access,sessions:before.sessions});
});

test('invalid contact data and active MAC bindings block an entire import without side effects', t=>{
  const f=fixture(t), a=f.add('first'), b=f.add('second');
  const first=change(a,{email:'first@example.test',tenant_phone:'00300'});
  const before=f.state();
  for(const patch of [
    {email:'bad'}, {email:null}, {email:'a'.repeat(250)+'@b.test'}, {tenant_phone:123},
    {collector_name:'x'.repeat(161)}, {mac_address:'not a MAC'}, {mac_binding_active:true},
    {latitude:90}, {longitude:-180}, {latitude:91,longitude:1}, {latitude:0,longitude:180.5},
    {latitude:'0',longitude:0}, {customer_id:null}, {discount_percent:10}, {invoice_due_days:1}
  ])for(const send of [f.preview,f.apply])
    assert.throws(()=>send([first,change(b,patch)]),e=>e.status===400&&e.row_index===1);
  assert.deepEqual(f.state(),before);
  const rows=[first,change(b,{mac_address:'02:00:00:00:00:01'})];
  f.preview(rows);
  f.call('/users/'+b.id+'/actions/bind-mac',{request_id:randomUUID(),mac_address:'02:00:00:00:00:02'});
  const bound=f.state();
  for(const send of [f.preview,f.apply])assert.throws(()=>send(rows),e=>e.status===409&&e.row_index===1);
  assert.deepEqual(f.state(),bound);
  assert.equal(f.detail(b).mac_address,'02:00:00:00:00:02');
});

test('updating one profile field preserves unrelated legacy values exactly',t=>{
  const f=fixture(t), user=f.add('legacy');
  f.apply([change(user,{mobile:'00015'})]);
  const original={mobile:'00015',mac_address:'legacy format',latitude:10,longitude:null,old_metadata:'unchanged'};
  f.db.prepare('UPDATE reference_subscriber_profiles SET settings_json=? WHERE subscriber_id=?')
    .run(JSON.stringify(original),user.id);
  f.apply([change({...user,revision:1},{region:'New region'})]);
  const saved=f.all('SELECT settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',user.id)[0];
  assert.deepEqual(JSON.parse(saved.settings_json),{...original,region:'New region'});
});

test('invalid row, stale revision or changed original login prevents the whole batch, including audit and receipt writes', t => {
  const f = fixture(t), a = f.add('existing-a'), b = f.add('existing-b');
  const first = change(a, {mobile:'00001'}), second = change(b, {building:'Block B'});
  const before = f.state();
  for (const patch of [
    {name:' '}, {mobile:'bad\u0000value'}, {username:'bad name'}, {username:'x'.repeat(65)},
    {line_type:'unsupported'}, {note:'n'.repeat(2001)}, {password:'not-permitted'},
    {plan_id:'x'}, {status:'suspended'}, {framed_ip:'192.0.2.1'}, {own_price_cents:1},
    {reseller_id:null}, {valid_until:null}, {unexpected:'x'}
  ]) {
    const rows = [first, change(b,patch)];
    for (const send of [f.preview, f.apply]) assert.throws(() => send(rows), e => e.status===400 && e.row_index===1);
  }
  assert.throws(() => f.call('/users/bulk', {mode:'update',dry_run:true,rows:[{id:a.id,revision:0,password:'not-permitted'}]}), {status:400});
  assert.throws(() => f.preview([]), {status:400});
  assert.throws(() => f.preview([first, first]), {status:400});
  assert.throws(() => f.preview([change(a,{name:a.name})]), {status:400});
  assert.throws(() => f.preview([change(a,{line_id:'Needs a line type'})]), {status:400});
  assert.throws(() => f.apply([first,change(b,{revision:1,name:'Later'})]), {status:409});
  assert.throws(() => f.apply([first,change(b,{original_username:'old-name',name:'Later'})]), {status:409});
  assert.throws(() => f.apply([first,change(b,{username:a.username})]), {status:409});
  assert.throws(() => f.apply([change(a,{username:'shared'}),change(b,{username:'shared'})]), e => [400,409].includes(e.status));
  assert.throws(() => f.apply([change(a,{username:b.username}),change(b,{username:a.username})]), e => [400,409].includes(e.status));
  assert.throws(() => f.call('/users/bulk',{mode:'profile',dry_run:false,rows:[first]}), {status:400});
  assert.deepEqual(f.state(), before);
  f.preview([first,second]);
  f.call('/users/'+b.id, {revision:0,note:'Another operator saved this'}, f.admin, 'PATCH');
  const concurrent = f.state();
  assert.throws(() => f.apply([first,second]), e => e.status===409 && e.row_index===1);
  assert.deepEqual(f.state(), concurrent);
  f.call('/users/'+b.id+'/archive',{revision:1});
  const archived = f.state();
  assert.throws(() => f.apply([first,{...second,revision:2}]), e => [404,409].includes(e.status));
  assert.deepEqual(f.state(), archived);
});

test('resellers can change their own profiles only, logins are admin-only, and actual read-only roles cannot use the route', t => {
  const f = fixture(t), pass = randomUUID();
  const reseller = f.service.createReseller(f.admin,{name:'Profile partner',email:'profile-partner@example.test',password:pass});
  const owner = f.service.login(reseller.email,pass).actor;
  const own = f.add('owned',owner), other = f.add('unrelated');
  const group = f.call('/permissions/groups',{name:'Subscriber viewers',permissions:['view_users']});
  const profile = f.call('/readonly-users',{name:'Viewer',username:'profile-viewer',reseller_ids:[reseller.id],permission_group_ids:[group.id],disabled:false});
  const viewPass = randomUUID();
  f.call('/readonly-users/'+profile.id+'/activate',{revision:profile.revision,reseller_id:reseller.id,password:viewPass});
  const reader = f.service.login('profile-viewer',viewPass).actor;
  assert.equal(reader.read_only,true);
  const row = change(own,{name:'Customer profile',address:'Avenue 7',email:'contact@example.test',region:'North'});
  const before = f.state();
  for (const send of [f.preview,f.apply]) {
    assert.throws(() => send([row],reader), {status:403});
    assert.throws(() => send([change(own,{username:'renamed'})],owner), {status:403});
    assert.throws(() => send([row,change(other,{name:'No access'})],owner), {status:404});
  }
  assert.deepEqual(f.state(),before);
  const auditRows = () => f.all('SELECT id FROM audit WHERE operator_id=? AND reseller_id=?',owner.id,reseller.id).length;
  const requestId = randomUUID(), prior = auditRows();
  f.preview([row],owner);
  f.apply([row],owner,requestId);
  assert.equal(f.detail(own).address,'Avenue 7');
  assert.equal(f.detail(own).email,'contact@example.test');
  assert.equal(f.detail(own).region,'North');
  assert.equal(f.detail(own).name,'Customer profile');
  assert.equal(auditRows(), prior+1);
  assert.ok(f.all('SELECT id FROM reference_user_events WHERE subscriber_id=? AND operator_id=? AND reseller_id=?',own.id,owner.id,reseller.id).length>0);
  f.db.prepare('UPDATE subscribers SET reseller_id=NULL WHERE id=?').run(own.id);
  assert.throws(() => f.apply([row],owner,requestId), {status:404}, 'A replay cannot expose a former customer');
});

test('a fresh PPPoE-only reading blocks renaming from or to the active login before accounting starts', t => {
  const at = Date.parse('2033-08-14T14:00:00Z');
  t.mock.timers.enable({apis:['Date'],now:at});
  const reading = {sid:'PP01',username:'pppoe-only',observed_at:new Date(at).toISOString()};
  const sample = {host:'192.0.2.55',configured:true,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',items:[]};
  const f = fixture(t,{snapshot:()=>sample,demand(){},invalidate(){},close(){}}), sub = f.add(reading.username);
  const rows = [change(sub,{username:'new-login'})], before = f.state();
  f.preview(rows);
  sample.items = [reading];
  assert.throws(() => f.apply(rows),{status:409});
  sample.items = [{...reading,username:'new-login'}];
  assert.throws(() => f.preview(rows),{status:409});
  assert.deepEqual(f.state(), before);
  t.mock.timers.tick(5000);
  assert.equal(f.apply(rows).items[0].username,'new-login');
});

test('imported offline rename keeps the source immutable and the new login under observation, including when a session arrives after preview', async t => {
  const f = fixture(t), sub = f.add('imported-one'), other = f.add('second-user');
  const nas = f.service.createNas(f.admin,{name:'Test edge',ip:'192.0.2.15',exporter_ip:'192.0.2.15',secret:randomUUID(),rate_profile:'filter-id'});
  f.db.exec("CREATE TABLE IF NOT EXISTS source_identity(kind TEXT NOT NULL,source_id TEXT NOT NULL,native_id TEXT NOT NULL UNIQUE,source TEXT NOT NULL,details_json TEXT NOT NULL CHECK(json_valid(details_json)),PRIMARY KEY(kind,source_id)) STRICT");
  f.db.prepare('INSERT INTO source_identity VALUES(?,?,?,?,?)').run('subscriber','100',sub.id,'test',JSON.stringify({username:sub.username}));
  const source = f.all('SELECT * FROM source_identity');
  f.db.prepare('UPDATE subscribers SET secret=? WHERE id=?').run('unprovisioned:'+randomUUID(),sub.id);
  const proposed = [change(sub,{username:'renamed-1',name:'New customer name'})];
  const before = f.business();
  assert.equal(f.preview(proposed).items[0].changes.find(c => c.field==='username').before,sub.username);
  f.apply(proposed);
  assert.deepEqual(f.business(),before);
  const renamed = f.detail(sub);
  assert.equal(renamed.username,'renamed-1');
  assert.equal(renamed.name,'New customer name');
  const later = [change(other,{name:'Second change'}),change(renamed,{username:'renamed-2'})];
  f.preview(later);
  const identity = {'NAS-IP-Address':nas.ip,'User-Name':renamed.username};
  assert.throws(() => f.service.authorize(identity),{status:403});
  const session = f.service.accounting({...identity,'Acct-Status-Type':'Interim-Update','Acct-Session-Id':'existing','Acct-Session-Time':65,'Framed-IP-Address':'100.64.2.1','Acct-Output-Octets':324});
  assert.equal(session.ignored,false);
  assert.equal(f.all('SELECT session_id FROM accounting_recovery WHERE session_id=?', session.session_id).length,1);
  const live = f.state();
  assert.throws(() => f.apply(later),e => e.status===409 && e.row_index===1);
  assert.deepEqual(f.state(),live);
  f.apply([change(renamed,{name:'Contact corrected while online'})]);
  await f.service.reconcilePeriodic();
  assert.equal(f.service.pendingActions().length,0);
  const observed=f.service.listSessions(f.admin).find(s=>s.id===session.session_id);
  assert.equal(observed.username,'renamed-1');
  assert.equal(observed.ended_at,null);
  assert.equal(observed.online,false);
  assert.deepEqual(f.business(),{billing:live.billing,access:live.access,sessions:live.sessions});
  f.service.accounting({...identity,'Acct-Status-Type':'Stop','Acct-Session-Id':'existing','Acct-Session-Time':66});
  const offline = f.detail(sub);
  f.apply([change(offline,{username:'renamed-2'})]);
  const interim = {...identity,'User-Name':'renamed-2','Acct-Status-Type':'Interim-Update','Acct-Session-Id':'second','Acct-Session-Time':91};
  assert.throws(() => f.service.accounting({...interim,'User-Name':renamed.username}), {status:404});
  assert.equal(f.service.accounting(interim).ignored,false);
  assert.equal(f.service.pendingActions().length,0);
  assert.equal(f.all('SELECT session_id FROM accounting_recovery').length,2);
  assert.deepEqual(f.all('SELECT * FROM source_identity'),source);
});

test('profile batches accept 100 distinct rows, reject 101 and roll back late database failures', t => {
  const f = fixture(t), first = f.add('boundary-0');
  const insert = f.db.prepare('INSERT INTO subscribers(id,name,username,secret,plan_id,reseller_id,email,status,valid_until,created_at,static_ip,framed_pool) SELECT ?,name,?,secret,plan_id,reseller_id,email,status,valid_until,created_at,static_ip,framed_pool FROM subscribers WHERE id=?');
  const rows = [change(first,{name:'Boundary 0'})];
  for (let n=1;n<=100;n++) {
    const user = {id:randomUUID(),username:'boundary-'+n};
    insert.run(user.id,user.username,first.id);
    rows.push(change(user,{name:'Boundary '+n}));
  }
  const batch = rows.slice(0,100), before = f.state();
  assert.throws(() => f.apply(rows),{status:400});
  assert.equal(f.preview(batch).total,100);
  assert.deepEqual(f.state(),before);
  f.db.exec("CREATE TRIGGER fail_last_profile BEFORE UPDATE ON subscribers WHEN OLD.username='boundary-99' BEGIN SELECT RAISE(ABORT, 'late fixture failure'); END");
  assert.throws(() => f.apply(batch));
  assert.deepEqual(f.state(),before);
  f.db.exec('DROP TRIGGER fail_last_profile');
  assert.equal(f.apply(batch).total,100);
  assert.equal(f.all('SELECT id FROM subscribers WHERE name LIKE ?', 'Boundary %').length,100);
});
