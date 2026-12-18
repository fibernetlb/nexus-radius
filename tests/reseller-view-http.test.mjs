import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as pause} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createService} from '../src/service.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const endpoint='/api/auth/reseller-view',me='/api/auth/me',exit=endpoint+'/exit';
const post=body=>({method:'POST',body});
const patch=body=>({method:'PATCH',body});
const target=row=>({reseller_id:row.id,login:row.login,revision:row.revision});
const denied=result=>assert.ok([400,401,403,404,409,410].includes(result.status),'Expected request rejection, received '+result.status);
const viewChanged=result=>{
  assert.equal(result.status,409);
  assert.equal(result.code,'RESELLER_VIEW_CHANGED');
};
const randomPass=()=>randomBytes(24).toString('base64url');

async function port(udp=false){
  const s=udp?createSocket('udp4'):createServer();
  await new Promise((resolve,reject)=>{
    s.once('error',reject);
    if(udp)s.bind(0,'127.0.0.1',resolve);else s.listen(0,'127.0.0.1',resolve);
  });
  const number=s.address().port;
  await new Promise(resolve=>s.close(resolve));
  return number;
}

// Use the actual HTTP dispatcher, a disposable database and loopback listeners.
// Demo mode disables NAS collection, backups and policy delivery.
async function fixture(t){
  const parent=realpathSync(tmpdir()),dir=mkdtempSync(join(parent,'nexus-reseller-view-'));
  const dbPath=join(dir,'test.sqlite'),adminLogin='synthetic-view-admin';
  const adminPassword=randomPass(),partnerPassword=randomPass(),readerPassword=randomPass(),encryptionKey=randomBytes(32).toString('hex');
  let server,ended,db;
  t.after(async()=>{
    if(server&&server.exitCode===null&&server.signalCode===null){
      server.kill('SIGTERM');
      await Promise.race([ended,pause(3000,undefined,{ref:false})]);
      if(server.exitCode===null&&server.signalCode===null){server.kill('SIGKILL');await ended;}
    }
    db?.close();
    const checked=realpathSync(dir);
    if(checked!==dir||dirname(checked)!==parent||!basename(checked).startsWith('nexus-reseller-view-'))throw Error('Unsafe test directory');
    rmSync(checked,{recursive:true,force:true,maxRetries:3});
  });
  const seed=createService({dbPath,encryptionKey,timezone:'UTC',adminEmail:adminLogin,adminPassword});
  let admin,partners,users,reader,plan;
  try{
    admin=seed.login(adminLogin,adminPassword).actor;
    const create=async(path,body)=>(await seed.referenceRequest({actor:admin,method:'POST',path,body,query:{}})).data;
    plan=seed.createPlan(admin,{name:'View test',price_cents:1200,currency:'USD',cycle_days:30,
      daily_quota_bytes:1000000,down_kbps:10000,up_kbps:5000,fup_down_kbps:1000,fup_up_kbps:500});
    partners=[1,2].map(i=>seed.createReseller(admin,{name:'Partner '+i,email:'partner'+i+'@example.test',password:partnerPassword}));
    users=partners.map((p,i)=>seed.createSubscriber(admin,{name:'Subscriber '+i,username:'line'+i,password:randomPass(),plan_id:plan.id,reseller_id:p.id}));
    await create('/money/wallet',{owner_kind:'reseller',owner_id:partners[0].id,direction:'add',amount_cents:5000,confirm_amount_cents:5000,currency:'USD',request_id:randomUUID()});
    const profile=await create('/readonly-users',{name:'Synthetic reader',username:'test-reader',reseller_ids:[partners[0].id],permission_group_ids:[],disabled:false});
    reader=await create('/readonly-users/'+profile.id+'/activate',{revision:profile.revision,password:readerPassword,reseller_id:partners[0].id});
    await create('/resellers',{login:'suspended-login',name:'Suspended login',login_status:'suspended',password:randomPass()});
    await create('/resellers',{login:'suspended-partner',name:'Suspended partner',status:'suspended',password:randomPass()});
    seed.db.exec('DELETE FROM login_sessions');
  }finally{await seed.close();}

  const external=await port(),flow=await port(true);
  let internal=await port();while(external===internal)internal=await port();
  const base='http://127.0.0.1:'+external;
  server=spawn(process.execPath,['src/server.mjs'],{cwd:root,windowsHide:true,stdio:'ignore',env:{
    ...process.env,NODE_ENV:'test',DEMO:'1',PORT:String(external),INTERNAL_PORT:String(internal),NETFLOW_PORT:String(flow),
    BIND_ADDRESS:'127.0.0.1',NETFLOW_BIND_ADDRESS:'127.0.0.1',INTERNAL_BIND_ADDRESS:'127.0.0.1',
    ADMIN_USERNAME:adminLogin,ADMIN_PASSWORD:adminPassword,ADMIN_EMAIL:'',DATABASE_PATH:dbPath,ENCRYPTION_KEY:encryptionKey,
    RADIUS_API_TOKEN:randomBytes(32).toString('hex'),TIMEZONE:'UTC',PUBLIC_ORIGIN:base,TLS_KEY_PATH:'',TLS_CERT_PATH:''
  }});
  ended=new Promise(resolve=>{server.once('exit',resolve);server.once('error',resolve);});
  let ready=false;
  for(let i=0;i<120&&server.exitCode===null;i++){
    try{if((await fetch(base+'/healthz',{signal:AbortSignal.timeout(250)})).ok){ready=true;break;}}catch{}
    await pause(50);
  }
  assert.ok(ready,'Loopback server did not start');
  db=new DatabaseSync(dbPath,{readOnly:true});
  const api=(cookie,view)=>async(path,{method='GET',body,headers={}}={})=>{
    const res=await fetch(base+path,{method,redirect:'error',signal:AbortSignal.timeout(10000),headers:{
      ...(cookie?{Cookie:cookie}:{}),...(view?{'X-Nexus-View':view}:{}),
      ...(body?{'Content-Type':'application/json','X-Requested-With':'accel-radius',Origin:base}:{}),...headers
    },body:body?JSON.stringify(body):undefined});
    const payload=await res.json();
    for(const secret of [adminPassword,partnerPassword,readerPassword,encryptionKey]){
      assert.ok(!JSON.stringify(payload).includes(secret),'Synthetic login material must not be returned');
    }
    return {status:res.status,data:payload.data,code:payload.code,cookie:res.headers.get('set-cookie')?.split(';')[0]};
  };
  const signIn=async(username,password)=>{
    const response=await api()('/api/auth/login',post({username,password}));
    assert.equal(response.status,200);
    assert.ok(response.cookie);
    return {send:api(response.cookie),asView:id=>api(response.cookie,id),actor:response.data};
  };
  const first=await signIn(adminLogin,adminPassword),second=await signIn(adminLogin,adminPassword);
  const partner=await signIn(partners[0].email,partnerPassword),readonly=await signIn(reader.username,readerPassword);
  const list=await first.send('/api/reference/resellers');
  assert.equal(list.status,200);
  const records=list.data.items,selected=target(records.find(r=>r.id===partners[0].id)),other=target(records.find(r=>r.id===partners[1].id));
  const sessions=()=>db.prepare('SELECT operator_id,count(*) n FROM login_sessions GROUP BY operator_id ORDER BY operator_id').all();
  const balance=()=>db.prepare("SELECT sum(amount_cents) n FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id WHERE a.owner_kind='reseller' AND a.owner_id=?").get(partners[0].id).n;
  const lastAudit=()=>db.prepare('SELECT max(rowid) n FROM audit').get().n;
  const delegatedAudit=after=>db.prepare('SELECT action,detail FROM audit WHERE rowid>? AND operator_id=? AND reseller_id=? ORDER BY rowid').all(after,admin.id,partners[0].id);
  return {first,second,partner,readonly,records,selected,other,users,admin,plan,db,sessions,balance,lastAudit,delegatedAudit};
}

test('reseller dashboard delegation is scoped, auditable and bound to a single administrator login',{timeout:60000},async t=>{
  const f=await fixture(t);
  const {first,second,partner,readonly,selected,other,admin,users,plan,records}=f;
  const initial=f.sessions();
  await t.test('entry checks the full administrator, CSRF, target identity, status and revision',async()=>{
    assert.equal((await partner.send(endpoint,post(selected))).status,403);
    assert.equal((await readonly.send(endpoint,post(selected))).status,403);
    assert.equal((await first.send(endpoint,{...post(selected),headers:{'X-Requested-With':''}})).status,403);
    assert.equal(records.filter(r=>r.login.startsWith('suspended-')).length,2);
    assert.equal((await first.send(endpoint,post({...selected,extra:true}))).status,400);
    for(const body of [{...selected,revision:selected.revision+1},{...selected,login:other.login},
      ...records.filter(r=>r.login.startsWith('suspended-')).map(target)]){
      denied(await first.send(endpoint,post(body)));
    }
    assert.equal((await first.send(me)).data.role,'admin');
    assert.deepEqual(f.sessions(),initial);
  });

  const start=f.lastAudit(),entered=await first.send(endpoint,post(selected));
  assert.equal(entered.status,200);
  const actor=entered.data,view=actor.admin_view,scoped=first.asView(view.id);
  await t.test('the real reseller keeps an independent login and no new reseller credentials or sessions are created',async()=>{
    assert.equal(actor.role,'reseller');assert.equal(actor.reseller_id,selected.reseller_id);
    assert.equal(view.login,selected.login);assert.equal(view.admin_login,admin.email);
    assert.ok(typeof view.id==='string'&&view.id.length>0);
    assert.ok(Date.parse(view.expires_at)>Date.now());
    assert.ok(!entered.cookie);
    assert.ok(!/password|secret|token_hash|recovery_code|session_token/i.test(JSON.stringify(actor)));
    assert.deepEqual(f.sessions(),initial);
    assert.deepEqual((await first.send(me)).data.admin_view,view);
    assert.equal((await second.send(me)).data.role,'admin');
    assert.equal((await partner.send(me)).data.admin_view,undefined);
    assert.ok(f.delegatedAudit(start).some(a=>a.action==='Reseller view started'&&a.detail.includes(selected.login)));
  });

  await t.test('requests need the current view identifier and cannot switch into a second view',async()=>{
    for(const send of [first.send,first.asView(randomUUID()),second.asView(view.id),partner.asView(view.id)]){
      viewChanged(await send('/api/reference/users'));
      viewChanged(await send('/api/reference/users/'+users[0].id,patch({revision:0,name:'Ignored'})));
    }
    assert.equal((await scoped(endpoint,post(other))).status,409);
    viewChanged(await first.send(exit,post({})));
    viewChanged(await first.asView(randomUUID())(exit,post({})));
    assert.equal((await first.send(me)).data.admin_view.id,view.id);
  });

  await t.test('reseller reads and edits remain local to the selected business',async()=>{
    const own='/api/reference/users/'+users[0].id,outside='/api/reference/users/'+users[1].id;
    const list=await scoped('/api/reference/users');
    assert.equal(list.status,200);
    assert.deepEqual(list.data.items.map(r=>r.id),[users[0].id]);
    assert.equal((await scoped(own)).data.user.name,users[0].name);
    denied(await scoped(outside));
    denied(await scoped(outside,patch({revision:0,name:'No access'})));
    denied(await scoped('/api/reference/money/wallet?owner_kind=reseller&owner_id='+other.reseller_id));
    const changed=await scoped(own,patch({revision:0,name:'Adjusted name'}));
    assert.equal(changed.status,200);
    assert.equal((await partner.send(own)).data.user.name,'Adjusted name');
    assert.equal((await second.send(outside)).data.user.name,users[1].name);
  });

  await t.test('the reseller wallet funds an authorized purchase and the audit retains the initiating admin',async()=>{
    const quotePath='/api/reference/user-purchase-quote';
    denied(await scoped(quotePath,post({reseller_id:other.reseller_id,plan_id:plan.id})));
    const before=f.balance(),afterAudit=f.lastAudit();
    const quote=await scoped(quotePath,post({plan_id:plan.id}));
    assert.equal(quote.status,200);assert.equal(quote.data.can_purchase,true);
    assert.equal(quote.data.reseller_id,selected.reseller_id);assert.ok(quote.data.amount_cents>0);
    const sale=await scoped('/api/reference/users',post({username:'new-line',name:'New customer',plan_id:plan.id,
      password:randomPass(),request_id:randomUUID(),quote_token:quote.data.quote_token}));
    assert.equal(sale.status,201);
    assert.equal(sale.data.purchase.invoice.status,'paid');
    assert.equal(f.balance(),before-quote.data.amount_cents);
    assert.ok(f.delegatedAudit(afterAudit).some(a=>a.action==='Subscriber created'&&a.detail.includes(selected.login)),
      'The completed sale must identify the responsible administrator and selected reseller');
  });

  await t.test('account, authentication, preferences and administrative operations remain protected',async()=>{
    for(const [path,options] of [
      ['/api/reference/account',patch({name:'Blocked change'})],
      ['/api/reference/account',{}],
      ['/api/reference/account/password',post({})],
      ['/api/reference/settings/two-factor-auth',{}],
      ['/api/reference/settings/two-factor-auth/enroll',post({})],
      ['/api/ui-preferences',patch({reference_theme:'dark'})],
      ['/api/reference/settings/backups',{}],
      ['/api/updates',{}],
      ['/api/reference/resellers/'+selected.reseller_id,patch({name:'Blocked change',revision:selected.revision})]
    ])assert.equal((await scoped(path,options)).status,403,path);
    assert.equal((await partner.send(me)).data.name,partner.actor.name);
    assert.equal((await partner.send('/api/ui-preferences')).data.reference_theme,'light');
    assert.deepEqual(f.sessions(),initial);
  });

  await t.test('returning to admin rejects stale requests and preserves the other logins',async()=>{
    const before=f.lastAudit(),returned=await scoped(exit,post({}));
    assert.equal(returned.status,200);assert.equal(returned.data.role,'admin');
    assert.equal(returned.data.id,admin.id);assert.equal(returned.data.admin_view,undefined);
    assert.ok(!returned.cookie);
    assert.ok(f.delegatedAudit(before).some(a=>a.action==='Reseller view ended'&&a.detail.includes(selected.login)));
    viewChanged(await scoped('/api/reference/users'));
    viewChanged(await scoped('/api/reference/users/'+users[1].id,patch({revision:0,name:'Late write'})));
    assert.equal((await first.send(me)).data.role,'admin');
    assert.equal((await first.send('/api/reference/users/'+users[1].id)).data.user.name,users[1].name);
    assert.deepEqual(f.sessions(),initial);
  });

  await t.test('disabling the target login ends delegated access before the next operation',async()=>{
    const current=await first.send(endpoint,post(other));
    assert.equal(current.status,200);
    const asOther=first.asView(current.data.admin_view.id);
    const disabled=await second.send('/api/reference/resellers/'+other.reseller_id,patch({revision:other.revision,login_status:'suspended'}));
    assert.equal(disabled.status,200);
    viewChanged(await asOther('/api/reference/users/'+users[1].id,patch({revision:0,name:'Late write'})));
    assert.equal((await second.send('/api/reference/users/'+users[1].id)).data.user.name,users[1].name);
    assert.equal((await first.send(me)).data.role,'admin');
  });

  await t.test('signing out in a delegated view signs out the initiating admin only',async()=>{
    const again=await first.send(endpoint,post(selected));
    assert.equal(again.status,200);assert.notEqual(again.data.admin_view.id,view.id);
    viewChanged(await scoped('/api/reference/users'));
    const signedOut=await first.send('/api/auth/logout',post({}));
    assert.equal(signedOut.status,200);
    assert.equal((await first.send(me)).status,401);
    assert.equal((await partner.send(me)).data.id,partner.actor.id);
    assert.equal((await second.send(me)).data.id,admin.id);
  });
});
