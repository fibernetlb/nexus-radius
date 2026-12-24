import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

// Only synthetic accounts in a private in-memory database. No network listeners.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identity = ({id,username,revision=0}) => ({id,expected_username:username,revision});
const rejected = fn => assert.throws(fn, e => e.status >= 400 && e.status < 500);

function fixture(t) {
  const login = randomUUID(), binding = randomBytes(32).toString('hex');
  const service = createService({dbPath:':memory:',timezone:'UTC',encryptionKey:randomBytes(32).toString('hex'),
    adminEmail:'setup-admin',adminPassword:login});
  t.after(() => service.close());
  const admin = service.login('setup-admin',login).actor;
  const plan = service.createPlan(admin,{name:'Setup fixture',price_cents:1000,currency:'USD',cycle_days:30,
    daily_quota_bytes:2e6,down_kbps:24000,up_kbps:8000,fup_down_kbps:4000,fup_up_kbps:1500});
  const db = service.db;
  const add = (username,existing,actor=admin) => service.createSubscriber(actor,{
    username,name:'Fixture '+username,plan_id:plan.id,password:existing
  });
  const ref = (path,body,method='POST',actor=admin,sessionBinding=binding) =>
    service.referenceRequest({method,path,body,query:{},actor,sessionBinding}).data;
  const post = (body,actor,session) => ref('/users/ppp-setup',body,'POST',actor,session);
  const list = actor => ref('/users/ppp-setup',{},'GET',actor).items;
  const preview = rows => post({phase:'preview',rows});
  const commit = (review,rows,count=0) => ({
    phase:'apply',preview_token:review.preview_token,confirmed_total:review.new_count+count,
    confirm_replacements:count,proof:{current_password:login},rows
  });
  const all = sql => db.prepare(sql).all();
  const history = () => ['audit','reference_user_events','reference_operations'].map(table=>all('SELECT * FROM '+table+' ORDER BY rowid'));
  const business = () => digest([
    all('SELECT id,name,username,plan_id,reseller_id,status,valid_until,static_ip,framed_pool FROM subscribers ORDER BY id'),
    ...['plans','invoices','payments','reference_wallet_entries','daily_usage','sessions','accounting_recovery','coa_actions']
      .map(table=>all('SELECT * FROM '+table+' ORDER BY rowid'))
  ]);
  const state = () => digest([all('SELECT * FROM subscribers ORDER BY id'),
    all('SELECT * FROM reference_subscriber_profiles ORDER BY subscriber_id'),history(),business()]);
  const credentialState = id => digest(db.prepare('SELECT secret FROM subscribers WHERE id=?').get(id));
  return {service,db,plan,admin,login,add,ref,post,list,preview,commit,business,history,state,credentialState};
}

test('PPP setup preview is metadata only, skips configured accounts by default and rejects replay', t => {
  const f=fixture(t), fresh=f.add('setup-new'), existing=f.add('setup-existing',randomUUID());
  const before=f.state(), directory=f.list();
  assert.equal(directory.length,2);
  assert.deepEqual(directory.map(x=>x.username).sort(),[existing.username,fresh.username]);
  for(const row of directory){
    assert.deepEqual(Object.keys(row).sort(),['id','provisioning_required','revision','username']);
    assert.equal(row.provisioning_required,row.id===fresh.id);
  }
  const rows=[identity(fresh),identity(existing)], review=f.preview(rows);
  assert.equal(review.new_count,1);
  assert.equal(review.replace_count,1);
  assert.ok(review.preview_token && Date.parse(review.expires_at)>Date.now());
  assert.equal(f.state(),before);
  const next=randomUUID(), old=f.credentialState(existing.id);
  const body=f.commit(review,[{...rows[0],password:next},rows[1]]);
  const result=f.post(body);
  assert.deepEqual([result.updated,result.replaced,result.skipped],[1,0,1]);
  assert.equal(f.credentialState(existing.id),old);
  for(const row of f.list()){
    assert.equal(row.provisioning_required,false);
    assert.equal(row.revision,row.id===fresh.id?1:0);
  }
  const saved=f.state();
  rejected(()=>f.post(body));
  assert.equal(f.state(),saved);
});

test('confirmed PPP replacement preserves live accounting, rates, FUP and invoice state and never echoes a secret', t => {
  const f=fixture(t), original=randomUUID(), a=f.add('setup-configured',original), b=f.add('setup-pending');
  const invoice=f.service.listInvoices(f.admin,Date.now(),a.id)[0];
  f.service.recordPayment(f.admin,invoice.id,{amount_cents:invoice.amount_cents,reference:randomUUID()});
  const nas=f.service.createNas(f.admin,{name:'Synthetic edge',ip:'192.0.2.19',exporter_ip:'192.0.2.19',
    rate_profile:'filter-id',secret:randomUUID()});
  const session=f.service.accounting({'NAS-IP-Address':nas.ip,'User-Name':a.username,
    'Acct-Status-Type':'Start','Acct-Session-Id':randomUUID(),'Framed-IP-Address':'100.64.1.1'});
  assert.equal(session.ignored,false);
  f.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)')
    .run(a.id,new Date().toISOString().slice(0,10),20000,1000);
  const before=f.business(), old=f.credentialState(a.id);
  const rows=[identity(a),identity(b)], review=f.preview(rows);
  const next=[randomUUID(),randomUUID()];
  const result=f.post(f.commit(review,rows.map((row,i)=>({...row,password:next[i]})),1));
  assert.deepEqual([result.updated,result.replaced,result.skipped],[2,1,0]);
  assert.notEqual(f.credentialState(a.id),old);
  assert.equal(f.business(),before);
  assert.ok(f.list().every(row=>!row.provisioning_required && row.revision===1));
  const responses=JSON.stringify([review,result,f.list()]);
  assert.doesNotMatch(responses,/"(?:password|secret|proof|current_password|password_hash)":/);
  const history=JSON.stringify(f.history());
  for(const marker of [original,...next,f.login]){
    assert.ok(!responses.includes(marker));
    assert.ok(!history.includes(marker));
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM subscribers WHERE instr(secret,?)>0').get(marker).n,0);
  }
  assert.ok(!history.includes(review.preview_token));
});

test('PPP setup requires fresh administrator proof, the same session and exact replacement counts', t => {
  const f=fixture(t), a=f.add('setup-a',randomUUID()), b=f.add('setup-b');
  const rows=[identity(a),identity(b)];
  const values=rows.map(row=>({...row,password:randomUUID()}));
  const before=f.state();
  for(const patch of [
    {confirm_replacements:0,confirmed_total:1},{confirm_replacements:2,confirmed_total:3},
    {confirm_replacements:true},{confirm_replacements:undefined},{confirmed_total:1},
    {proof:undefined},{proof:{current_password:randomUUID()}},{preview_token:randomUUID()}
  ]){
    const body={...f.commit(f.preview(rows),values,1),...patch};
    rejected(()=>f.post(body));
    assert.equal(f.state(),before);
  }
  const body=f.commit(f.preview(rows),values,1);
  rejected(()=>f.post(body,f.admin,randomBytes(32).toString('hex')));
  assert.equal(f.state(),before);
});

test('a session-bound PPP preview rejects a different selection and concurrent profile edits', t => {
  const f=fixture(t), a=f.add('setup-first'), b=f.add('setup-second'), c=f.add('setup-third');
  const rows=[identity(a),identity(b)], values=rows.map(row=>({...row,password:randomUUID()}));
  const before=f.state(), substitute=[values[0],{...identity(c),password:randomUUID()}];
  rejected(()=>f.post(f.commit(f.preview(rows),substitute)));
  assert.equal(f.state(),before);
  const review=f.preview(rows);
  f.ref('/users/'+b.id,{revision:0,note:'Concurrent profile edit'},'PATCH');
  const current=f.state();
  rejected(()=>f.post(f.commit(review,values)));
  rejected(()=>f.preview(rows));
  assert.equal(f.state(),current);
});

test('PPP preview expires and a newer individual password save invalidates earlier approval even at the same revision', t => {
  const f=fixture(t), a=f.add('setup-individual',randomUUID()), rows=[identity(a)];
  const changes=[{...rows[0],password:randomUUID()}];
  const prior=f.preview(rows);
  f.service.updateSubscriber(f.admin,a.id,{password:randomUUID()},{returnDetails:false});
  assert.equal(f.list()[0].revision,rows[0].revision);
  const current=f.state();
  rejected(()=>f.post(f.commit(prior,changes,1)));
  const review=f.preview(rows);
  t.mock.method(Date,'now',()=>Date.parse(review.expires_at)+1);
  rejected(()=>f.post(f.commit(review,changes,1)));
  assert.equal(f.state(),current);
});

test('PPP setup rejects duplicate, unrecognized or malformed rows without updating other subscribers', t => {
  const f=fixture(t);
  const a=identity(f.add('setup-a')), b=identity(f.add('setup-b')), before=f.state();
  for(const rows of [[],[a,a],[null],[a,{...b,id:randomUUID()}],[a,{...b,expected_username:a.expected_username}],
    [a,{...b,revision:-1}],[a,{...b,password:randomUUID()}],[a,{...b,plan_id:f.plan.id}]])
    rejected(()=>f.preview(rows));
  for(const invalid of [null,'','   ','\n',123,'x'.repeat(257)]){
    const review=f.preview([a,b]);
    rejected(()=>f.post(f.commit(review,[{...a,password:randomUUID()},{...b,password:invalid}])));
  }
  assert.equal(f.state(),before);
});

test('PPP setup excludes archived and cancelled subscribers and refuses reseller and read-only access', t => {
  const f=fixture(t), partnerLogin=randomUUID();
  const reseller=f.service.createReseller(f.admin,{name:'Setup partner',email:'setup-partner@example.test',password:partnerLogin});
  const owner=f.service.login(reseller.email,partnerLogin).actor;
  const owned=f.add('setup-owned',undefined,owner), archived=f.add('setup-archived'), cancelled=f.add('setup-cancelled');
  f.ref('/users/'+archived.id+'/archive',{revision:0});
  const request=f.ref('/users/'+cancelled.id+'/line-requests',{reason:'Synthetic cancellation'});
  f.ref('/line-requests/'+request.id+'/approve',{revision:request.revision});
  const group=f.ref('/permissions/groups',{name:'View clients',permissions:['view_users']});
  const profile=f.ref('/readonly-users',{name:'Viewer',username:'setup-viewer',reseller_ids:[reseller.id],permission_group_ids:[group.id],disabled:false});
  const viewLogin=randomUUID();
  f.ref('/readonly-users/'+profile.id+'/activate',{revision:profile.revision,reseller_id:reseller.id,password:viewLogin});
  const reader=f.service.login('setup-viewer',viewLogin).actor;
  assert.equal(reader.read_only,true);
  assert.deepEqual(f.list().map(row=>row.id),[owned.id]);
  const rows=[identity(owned)], before=f.state();
  for(const disabled of [archived,cancelled])
    rejected(()=>f.preview([{...identity(disabled),revision:1}]));
  for(const actor of [owner,reader]){
    rejected(()=>f.list(actor));
    rejected(()=>f.post({phase:'preview',rows},actor));
    const request=f.commit(f.preview(rows),[{...rows[0],password:randomUUID()}]);
    rejected(()=>f.post(request,actor));
  }
  assert.equal(f.state(),before);
});

test('a late database write failure rolls back PPP setup, profile revisions and audit entries', t => {
  const f=fixture(t), rows=[identity(f.add('setup-a')),identity(f.add('setup-b'))];
  const review=f.preview(rows), before=f.state();
  f.db.exec(`CREATE TEMP TRIGGER simulated_setup_failure BEFORE UPDATE OF secret ON subscribers
    WHEN OLD.username='setup-b' BEGIN SELECT RAISE(ABORT,'Synthetic write failure'); END`);
  assert.throws(()=>f.post(f.commit(review,rows.map(row=>({...row,password:randomUUID()})))));
  assert.equal(f.state(),before);
});

test('a single administrative PPP review handles 3,000 synthetic accounts', t => {
  const f=fixture(t), size=3000, created=new Date().toISOString();
  const insert=f.db.prepare('INSERT INTO subscribers(id,name,username,secret,plan_id,created_at) VALUES(?,?,?,?,?,?)');
  for(let i=0;i<size;i++)insert.run(randomUUID(),'Fixture '+i,'setup-'+i,'unprovisioned:'+randomUUID(),f.plan.id,created);
  const rows=f.list().map(identity), before=f.business(), review=f.preview(rows);
  assert.equal(review.new_count,size);
  const saved=f.post(f.commit(review,rows.map(row=>({...row,password:randomUUID()}))));
  assert.deepEqual([saved.updated,saved.replaced,saved.skipped],[size,0,0]);
  assert.equal(f.business(),before);
  assert.equal(f.list().filter(row=>!row.provisioning_required && row.revision===1).length,size);
});

test('ListUsers maps reversed account order into the existing approved PPP import',async t=>{
 const {parsePppTemplate}=await import('../public/ppp-template.js');
 const f=fixture(t),a=f.add('test-first'),b=f.add('test-second',randomUUID());
 const before=f.business();
 const {rows}=parsePppTemplate([{name:'Sheet1',rows:[['Username','Password'],[b.username,' 00Ab! '],[a.username,'00123']]}],f.list());
 const review=f.preview(rows.map(({password,...item})=>item));
 const result=f.post(f.commit(review,rows,1));
 assert.equal(result.updated,2);
 assert.equal(result.replaced,1);
 assert.equal(f.business(),before);
 assert.ok(!JSON.stringify(f.history()).includes(' 00Ab! '));
});

test('personal copies bind only committed rows and never return passwords',t=>{
  const f=fixture(t), a=f.add('copy-a'), b=f.add('copy-b',randomUUID());
  const ids=[identity(a),identity(b)],approval=f.preview(ids),value=randomUUID();
  const result=f.post({...f.commit(approval,[{...ids[0],password:value},ids[1]]),personal_copy:true});
  assert.deepEqual(result.copy_contexts,[f.ref('/personal-copy/context',{kind:'subscriber',id:a.id}).context]);
  assert.ok(!JSON.stringify(result).includes(value));
  assert.ok(!JSON.stringify(f.history()).includes(result.copy_contexts[0]));
});

test('new migration provisions only fresh accounts with proof and does not store raw secrets in history',t=>{
 const f=fixture(t),value='00'+randomUUID(),existing=f.add('prior',randomUUID()),prior=f.credentialState(existing.id);
 const row=username=>({username,name:'Fixture',plan_id:f.plan.id,status:'active',expiry_serial:47000.5});
 const send=body=>f.ref('/users/bulk',body);
 const body={mode:'migrate-new',dry_run:false,request_id:randomUUID(),rows:[{...row('new-ppp'),password:value},row('new-empty')]};
 rejected(()=>send(body));
 rejected(()=>send({...body,dry_run:true}));
 const proof={current_password:f.login};
 rejected(()=>send({...body,proof,rows:[body.rows[0],row('prior')]}));
 assert.equal(f.list().length,1);
 const result=send({...body,proof,personal_copy:true});
 assert.equal(f.credentialState(existing.id),prior);
 assert.equal(f.list().find(x=>x.username==='new-ppp').provisioning_required,false);
 assert.equal(f.list().find(x=>x.username==='new-empty').provisioning_required,true);
 assert.equal(result.copy_contexts.length,1);
 assert.equal(result.copy_contexts[0],f.ref('/personal-copy/context',{kind:'subscriber',id:result.items[0].id}).context);
 for(const secret of [value,f.login])assert.ok(!JSON.stringify([result,f.history()]).includes(secret));
 assert.equal(f.db.prepare("SELECT * FROM invoices WHERE subscriber_id IN (SELECT id FROM subscribers WHERE username LIKE 'new-%')").all().length,0);
});
