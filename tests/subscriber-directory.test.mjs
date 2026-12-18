import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

const fields=new Set(`id revision username name mobile plan_name reseller_name reseller_username online valid_until status inactive expired expiring_soon used_bytes quota_bytes
  monthly_recorded_bytes price_cents framed_ip mac_address last_activity uptime_seconds created_at address building
  switch_name device line_type line_id note download_bps upload_bps traffic archived archived_at provisioning_required
  presence_source presence_observed_at last_accounting_at accounting_fresh`.split(/\s+/));
const defaults={status:'all',line_type:'all'};

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2031-03-11T12:00:00.000Z')});
  const password=randomUUID();
  const s=createService({dbPath:':memory:',timezone:'UTC',encryptionKey:'4a'.repeat(32),adminEmail:'directory',adminPassword:password});
  t.after(()=>s.close());
  const admin=s.login('directory',password).actor;
  const partner=name=>{
    const row=s.createReseller(admin,{name,email:name+'@example.test',password});
    return s.login(row.email,password).actor;
  };
  const first=partner('first'),second=partner('second');
  const request=(actor,path,query={},method='GET',body={})=>s.referenceRequest({actor,path,query,method,body}).data;
  const write=(path,body,method='POST')=>request(admin,path,{},method,body);
  const plan=s.createPlan(admin,{name:'Directory test plan',price_cents:1500,currency:'USD',cycle_days:30,
    daily_quota_bytes:100000,down_kbps:10000,up_kbps:5000,fup_down_kbps:500,fup_up_kbps:200});
  s.createResellerService(admin,{plan_id:plan.id,reseller_id:first.reseller_id,price_cents:1200});
  const create=(username,owner=first,extra={})=>s.createSubscriber(admin,{name:username+' customer',username,
    email:username+'@example.test',plan_id:plan.id,reseller_id:owner?.reseller_id??null,password:randomUUID(),...extra});
  const update=(row,values)=>write('/users/'+row.id,{revision:row.revision??0,...values},'PATCH').user;
  const action=(row,verb)=>write('/users/'+row.id+'/'+verb,{revision:row.revision??0}).user;
  const pay=row=>{
    const [invoice]=s.listInvoices(admin,Date.now(),row.id);
    s.recordPayment(admin,invoice.id,{amount_cents:invoice.amount_cents,reference:randomUUID()});
  };
  const directory=(actor=admin,query=defaults)=>request(actor,'/users/directory',query);
  function compare(actor=admin,query=defaults) {
    const full=request(actor,'/users/export',query),compact=directory(actor,query);
    assert.equal(compact.total,full.total);
    assert.equal(compact.observed_at,new Date().toISOString());
    assert.equal(compact.page,1);
    assert.equal(compact.page_size,full.page_size);
    assert.deepEqual(compact.items.map(row=>row.id),full.items.map(row=>row.id));
    for(const [i,row] of compact.items.entries()){
      const src=full.items[i];
      const expected=Object.fromEntries(Object.entries(src).filter(([key])=>fields.has(key)));
      if(Object.hasOwn(row,'archived'))expected.archived=!!src.archived_at;
      if(Object.hasOwn(row,'provisioning_required'))expected.provisioning_required=!!src.provisioning_required;
      assert.deepEqual(row,expected,'The compact directory must contain only the visible export fields');
    }
    return compact.items;
  }
  return {s,admin,first,second,create,update,action,pay,request,write,directory,compare};
}

test('directory matches the export for admins and resellers without exposing hidden metadata or sibling accounts',t=>{
  const f=fixture(t);
  const row=f.update(f.create('alpha'),{line_type:'fiber',line_id:'fiber-1',mobile:'00012',address:'Example street',
    building:'Building 7',switch_name:'Switch 5',device:'Router 2',note:'Service note',mac_address:'02-00-00-00-00-01',
    region:'hidden region',tenant_name:'hidden tenant',cable_tag:'hidden tag',latitude:0,longitude:0});
  f.write('/money/wallet',{owner_kind:'subscriber',owner_id:row.id,direction:'add',amount_cents:103,confirm_amount_cents:103,request_id:randomUUID()});
  f.create('beta',f.second);f.create('direct',null);
  const all=f.compare(),first=f.compare(f.first),second=f.compare(f.second);
  assert.equal(all.length,3);
  assert.deepEqual(first.map(row=>row.username),['alpha']);
  assert.deepEqual(second.map(row=>row.username),['beta']);
  assert.equal(first[0].reseller_name,'first');
  assert.equal(first[0].reseller_username,'first@example.test');
  assert.equal(second[0].reseller_username,'second@example.test');
  assert.equal(all.find(u=>u.username==='direct').reseller_username,null);
  assert.equal(first[0].mobile,'00012');assert.equal(first[0].mac_address,'02:00:00:00:00:01');
  assert.equal(first[0].note,'Service note');
  const visible=JSON.stringify(f.directory(f.first),(key,value)=>key==='reseller_username'?undefined:value);
  assert.doesNotMatch(visible,/hidden |example\.test|beta|direct customer|password|wallet|secret|customer_login/i);
  assert.deepEqual(f.directory({...f.first,role:'admin',reseller_id:null}).items,first);
});

test('directory shows the primary reseller login even when suspended or preceded by a read-only operator',t=>{
  const f=fixture(t),owner=f.first.reseller_id;
  f.create('owned');f.create('other',f.second);
  const group=f.write('/permissions/groups',{name:'Directory readers',permissions:['view_users']});
  const profile=f.write('/readonly-users',{name:'Directory reader',username:'directory-reader',disabled:false,
    reseller_ids:[owner],permission_group_ids:[group.id]});
  const password=randomUUID();
  f.write('/readonly-users/'+profile.id+'/activate',{revision:profile.revision,reseller_id:owner,password});
  const reader=f.s.login('directory-reader',password).actor;
  assert.equal(reader.read_only,true);
  // Force the secondary account to sort first so the test cannot pass by chance.
  f.s.db.prepare('UPDATE operators SET created_at=? WHERE id=?').run('2030-01-01T00:00:00.000Z',reader.id);
  const updated=f.write('/resellers/'+owner,{revision:0,name:'North Services',login:'north-office'},'PATCH');
  assert.equal(updated.login,'north-office');
  const owned=f.directory(reader).items;
  assert.deepEqual(owned.map(r=>[r.username,r.reseller_username,r.reseller_name]),[['owned','north-office','North Services']]);
  f.s.db.prepare("UPDATE operators SET status='suspended' WHERE id=?").run(f.first.id);
  for(const status of ['all','no_pending_refill']){
    const rows=f.compare(f.admin,{...defaults,status});
    assert.equal(rows.length,2);
    assert.equal(rows.find(r=>r.username==='owned').reseller_username,'north-office');
    assert.equal(rows.find(r=>r.username==='other').reseller_username,'second@example.test');
  }
});

test('directory status flags match filters at the expiry and seven-day boundaries and respect suspensions',t=>{
  const f=fixture(t),week=7*86400000;
  const set=f.s.db.prepare('UPDATE subscribers SET status=?,valid_until=? WHERE id=?');
  const add=(username,offset,owner=f.first,status='active')=>{
    const row=f.create(username,owner);
    set.run(status,offset===null?null:new Date(Date.now()+offset).toISOString(),row.id);
  };
  add('unset',null);
  add('due',0);
  add('soon',1);
  add('boundary',week,null);
  add('later',week+1);
  add('stopped',week,f.first,'suspended');
  add('blocked',week,f.second);
  f.s.db.prepare("UPDATE resellers SET status='suspended' WHERE id=?").run(f.second.reseller_id);
  const rows=status=>f.compare(f.admin,{...defaults,status});
  const names=list=>list.map(r=>r.username).sort();
  const all=rows('all'),special=rows('no_pending_refill');
  assert.equal(all.length,7);
  assert.equal(special.length,7);
  for(const [flag,expected] of Object.entries({
    inactive:['blocked','due','stopped','unset'],expired:['due','unset'],expiring_soon:['boundary','soon']
  })){
    assert.deepEqual(names(rows(flag)),expected);
    for(const list of [all,special])for(const row of list)
      assert.equal(row[flag],expected.includes(row.username),row.username+' '+flag);
  }
  assert.deepEqual(rows('online'),[]);
  t.mock.timers.tick(1);
  assert.deepEqual(names(rows('expired')),['due','soon','unset']);
  assert.deepEqual(names(rows('expiring_soon')),['boundary','later']);
});

test('directory returns the daily plan quota in bytes for limited and unlimited plans across filters',t=>{
  const f=fixture(t);
  const unlimited=f.s.createPlan(f.admin,{name:'Unlimited directory plan',price_cents:1500,currency:'USD',cycle_days:30,
    daily_quota_bytes:0,down_kbps:10000,up_kbps:5000,fup_down_kbps:500,fup_up_kbps:200});
  f.create('unlimited',null,{plan_id:unlimited.id});
  f.create('limited');
  for(const status of ['all','top_daily','no_pending_refill']){
    const rows=f.compare(f.admin,{...defaults,status});
    assert.deepEqual(Object.fromEntries(rows.map(row=>[row.username,row.quota_bytes])),{limited:100000,unlimited:0});
  }
  assert.deepEqual(f.compare(f.first).map(row=>row.quota_bytes),[100000]);
});

test('pricing uses assigned service, global, own and separate retail settings exactly as the export',t=>{
  const f=fixture(t);
  f.create('wholesale');f.create('standard',null);
  f.update(f.create('special'),{own_price:true,own_price_cents:1875});
  f.update(f.create('free'),{own_price:true,own_price_cents:0});
  const prices=actor=>Object.fromEntries(f.compare(actor).map(r=>[r.username,r.price_cents]));
  assert.deepEqual(prices(f.admin),{wholesale:1200,standard:1500,special:1875,free:0});
  assert.deepEqual(prices(f.first),{wholesale:1200,special:1875,free:0});
  const path='/settings/preferences/billing-cycle';
  f.write(path,{revision:f.request(f.admin,path).revision,values:{retail_invoices:true,separate_customer_price:true}},'PATCH');
  assert.deepEqual(prices(f.first),{wholesale:1500,special:1875,free:0});
});

test('all status filters and line types preserve accounting, daily and monthly ordering, and coverage',t=>{
  const f=fixture(t);
  const fiber=f.update(f.create('fiber'),{line_type:'fiber',line_id:'f01'});
  const copper=f.update(f.create('copper',f.first,{framed_ip:'198.51.100.6'}),{line_type:'dsl',line_id:'d01'});
  const stopped=f.update(f.create('stopped',f.second),{status:'suspended'});
  f.pay(fiber);
  f.s.db.prepare('UPDATE subscribers SET valid_until=? WHERE id=?').run('2031-03-12T12:00:00.000Z',fiber.id);
  f.s.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)')
    .run(copper.id,'2031-03-11',815,100);
  f.s.db.prepare('INSERT INTO policy_monthly_usage(subscriber_id,month,chargeable_bytes) VALUES(?,?,?)')
    .run(fiber.id,'2031-03',12000);
  const nas=f.s.createNas(f.admin,{name:'Test only',ip:'192.0.2.5',exporter_ip:'192.0.2.5',rate_profile:'filter-id',secret:randomUUID()});
  f.s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(fiber.username).toString('hex'),reply_code:'Access-Accept'});
  f.s.accounting({'NAS-IP-Address':nas.ip,'User-Name':fiber.username,'Acct-Session-Id':'session-a','Acct-Status-Type':'Start',
    'Framed-IP-Address':'198.51.100.20','Event-Timestamp':new Date().toISOString()});
  const statuses=['all','online','offline','active','inactive','stopped','expired','expiring_soon','archived','top_daily',
    'top_monthly','pending_refill','no_pending_refill','has_freetime','has_static_ip','monthly_fup','overdue','owes_money','line_cancelled'];
  for(const status of statuses)f.compare(f.admin,{status,line_type:'all'});
  for(const line_type of ['none','fiber','dsl','all'])f.compare(f.first,{status:'all',line_type});
  const ids=(status,line_type='all')=>f.compare(f.admin,{status,line_type}).map(r=>r.id);
  assert.deepEqual(ids('online','fiber'),[fiber.id]);
  assert.deepEqual(ids('active','dsl'),[]);
  assert.deepEqual(ids('has_static_ip'),[copper.id]);
  assert.deepEqual(ids('stopped','none'),[stopped.id]);
  assert.deepEqual(ids('expiring_soon'),[fiber.id]);
  assert.equal(ids('top_daily')[0],copper.id);
  assert.equal(ids('top_monthly')[0],fiber.id);
});

test('archiving, restoring, and archiving again yields one current, correctly scoped row',t=>{
  const f=fixture(t),query={status:'archived',line_type:'all'};
  const start=f.update(f.create('archived'),{line_type:'fiber'});
  f.action(f.create('archived-other',f.second),'archive');
  const archived=f.action(start,'archive');
  assert.equal(f.compare().length,0);
  assert.equal(f.compare(f.admin,query).length,2);
  const first=f.compare(f.first,query);
  assert.equal(first.length,1);assert.equal(first[0].archived_at,archived.archived_at);
  assert.deepEqual(f.compare(f.first,query),first);
  assert.equal(f.compare(f.first,{...query,line_type:'dsl'}).length,0);
  assert.throws(()=>f.action(archived,'archive'),{status:409});
  const restored=f.action(archived,'restore');
  assert.equal(f.compare(f.first,query).length,0);
  assert.equal(f.compare(f.first)[0].id,start.id);
  t.mock.timers.tick(1000);
  const again=f.action(restored,'archive');
  const repeated=f.compare(f.first,query);
  assert.equal(repeated.length,1);
  assert.equal(repeated[0].revision,again.revision);
  assert.notEqual(repeated[0].archived_at,first[0].archived_at);
});

test('directory is read-only and accepts only status and line type, without losing rows to standard pagination',t=>{
  const f=fixture(t),path='/users/directory';
  for(let n=0;n<32;n++)f.create('subscriber-'+n);
  assert.equal(f.compare(f.first).length,32);
  assert.equal(f.compare(f.second).length,0);
  const count=()=>f.s.db.prepare('SELECT total_changes() n').get().n;
  const before=count();
  for(const key of ['page','page_size','search','search_by','reseller_id','include_subresellers','service_id','customer_id','export','from','to'])
    assert.throws(()=>f.directory(f.first,{...defaults,[key]:'1'}),{status:400});
  for(const query of [{line_type:'wireless'},{status:'other'},{line_type:true},{status:['all']}])
    assert.throws(()=>f.directory(f.admin,query),{status:400});
  for(const method of ['POST','PUT','PATCH','DELETE'])
    assert.throws(()=>f.request(f.admin,path,{},method),{status:405});
  assert.equal(count(),before);
});
