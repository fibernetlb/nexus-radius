import { removeReferenceExtensions } from './fixtures/migration-tools.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import net from 'node:net';
import dgram from 'node:dgram';
import { createService } from '../src/service.mjs';
import { DatabaseSync } from 'node:sqlite';
import { recoverSnapshot, runSecureBackup } from '../src/secure-backups.mjs';

const options = { encryptionKey:'d6'.repeat(32),adminEmail:'ui-preferences-admin',adminPassword:'PreferencesTestPassword!123',timezone:'UTC' };
const defaults = { dashboard_style:'pulse',reference_theme:'light',updated_at:null };
const business = ['bandwidth_rules','billing_settings','bypasses','catalogue_imports','invoices','nas','operators','payments','plan_policies','plans','policy_refill_credits','reseller_services','resellers','service_counters','static_ip_leases','static_ips','static_prices','subscribers','traffic_queues'];
const catalogue = JSON.parse(readFileSync(new URL('./fixtures/service-catalogue.json',import.meta.url),'utf8'));
function fixture(t, dbPath) {
  const service=createService({...options,...(dbPath?{dbPath}:{})}),actor=service.login(options.adminEmail,options.adminPassword).actor;
  const partners=[];
  for(let n=1;n<=2;n++){
    const row=service.createReseller(actor,{name:`Appearance partner ${n}`,email:`appearance-${n}@example.test`,password:`AppearancePartnerPassword${n}!`});
    partners.push(service.login(row.email,`AppearancePartnerPassword${n}!`).actor);
  }
  t.after(()=>{try{service.close();}catch{}});
  return {service,actor,partners};
}
const preferenceRows=s=>s.db.prepare('SELECT * FROM operator_preferences ORDER BY operator_id').all().map(row=>({...row}));
function snapshot(s) {
  return Object.fromEntries(business.map(name=>[name,{
    definitions:s.db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name=? ORDER BY type,name").all(name).map(row=>({...row})),
    rows:s.db.prepare(`SELECT * FROM "${name}"`).all().map(row=>({...row}))
  }]));
}
function temporary(t) {
  const folder=mkdtempSync(join(tmpdir(),'nexus-ui-preferences-')),cleanup=[];
  t.after(async()=>{for(const close of cleanup.reverse())await close();const checked=resolve(folder);if(checked.startsWith(resolve(tmpdir())+sep)&&basename(checked).startsWith('nexus-ui-preferences-'))rmSync(checked,{recursive:true,force:true,maxRetries:3});});
  return {folder,beforeRemoval:close=>cleanup.push(close)};
}

function seedLegacyPreferences(s,actor,first,second) {
  const timestamp='2026-01-01T00:00:00.000Z';
  const insert=s.db.prepare('INSERT INTO operator_preferences VALUES(?,?,?,?)');
  insert.run(actor.id,'reference','dark',timestamp);
  insert.run(first.id,'clearline','light',timestamp);
  insert.run(second.id,'reference','dark',timestamp);
  const section='operator-ui:pulse:'+second.id;
  s.db.prepare(`INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at)
    SELECT ?,json_object('pulse',1,'operator_created_at',created_at),'{}',1,? FROM operators WHERE id=?`).run(section,timestamp,second.id);
  return section;
}

test('new operators always receive Pulse and compatibility patches never seed preference rows',t=>{
  const {service:s,actor,partners}=fixture(t),before=snapshot(s);
  const changes=()=>s.db.prepare('SELECT total_changes() n').get().n;
  const initial=changes();
  assert.equal(s.db.prepare('PRAGMA user_version').get().user_version,25);
  assert.ok(s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='operator_preferences'").get());
  for(const who of [actor,...partners]){
    assert.deepEqual(s.getUiPreferences(who),defaults);
    for(const patch of [{},{dashboard_style:'pulse'},{dashboard_style:'pulse',reference_theme:'dark'},{reference_theme:'light'}]){
      assert.deepEqual(s.updateUiPreferences(who,patch),defaults);
    }
  }
  assert.equal(changes(),initial);
  assert.deepEqual(preferenceRows(s),[]);assert.deepEqual(snapshot(s),before);
});

test('Pulse ignores all prior dashboard choices without editing rollback data or exposing legacy settings',t=>{
  const {service:s,actor,partners}=fixture(t);
  const section=seedLegacyPreferences(s,actor,...partners);
  const settings=()=>s.db.prepare('SELECT * FROM reference_settings ORDER BY section').all();
  const original=settings(),rows=preferenceRows(s),before=snapshot(s);
  for(const who of [actor,...partners]){
    assert.deepEqual(s.getUiPreferences(who),defaults);
    for(const dashboard_style of ['clearline','reference']){
      assert.throws(()=>s.updateUiPreferences(who,{dashboard_style,reference_theme:'light'}),{status:400});
    }
    assert.deepEqual(s.updateUiPreferences(who,{dashboard_style:'pulse'}),defaults);
    assert.deepEqual(s.updateUiPreferences(who,{reference_theme:'dark'}),defaults);
    assert.deepEqual(s.getUiPreferences(who),defaults);
  }
  assert.throws(()=>s.referenceRequest({actor,method:'GET',path:'/settings/preferences/'+section}),{status:404});
  assert.deepEqual(settings(),original);assert.deepEqual(preferenceRows(s),rows);assert.deepEqual(snapshot(s),before);
});

test('Pulse opens existing schema 25 preferences without migration and survives reload and backup recovery',t=>{
  const temp=temporary(t),dbPath=join(realpathSync(temp.folder),'upgrade.sqlite');
  const {service:s,actor,partners}=fixture(t,dbPath);
  seedLegacyPreferences(s,actor,...partners);
  const rows=preferenceRows(s),schema=s.db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all();
  s.close();
  const open=path=>{
    const instance=createService({...options,dbPath:path});
    temp.beforeRemoval(()=>{if(instance.db.isOpen)return instance.close();});
    return instance;
  };
  const verify=instance=>{
    for(const who of [actor,...partners])assert.deepEqual(instance.getUiPreferences(who),defaults);
    assert.deepEqual(preferenceRows(instance),rows);
    assert.equal(instance.db.prepare('PRAGMA user_version').get().user_version,25);
  };
  const upgraded=open(dbPath);
  assert.deepEqual(upgraded.updateUiPreferences(actor,{dashboard_style:'pulse',reference_theme:'dark'}),defaults);
  assert.deepEqual(upgraded.db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all(),schema);
  verify(upgraded);
  upgraded.close();
  verify(open(dbPath));
  if(typeof DatabaseSync.prototype.serialize==='function'&&typeof DatabaseSync.prototype.deserialize==='function'){
    const key=options.encryptionKey,directory=join(temp.folder,'secure-backups'),restored=join(temp.folder,'restored.sqlite');
    runSecureBackup({dbPath,key});
    const [archive]=readdirSync(directory).filter(name=>name.endsWith('.nxb'));
    recoverSnapshot(join(directory,archive),key,restored);
    verify(open(restored));
  }
});

test('strict appearance payloads reject account targeting, theme aliases and invalid values atomically',t=>{
  const {service:s,actor,partners:[first]}=fixture(t);
  const before=preferenceRows(s),dataBefore=snapshot(s);
  for(const data of [null,[],false,'reference',{dashboard_style:'dark'},{dashboard_style:null},{dashboard_style:true},{dashboard_style:'Reference'},{reference_theme:'clearline'},{reference_theme:null},{reference_theme:1},{reference_theme:'Dark'},{ref_theme:'dark'},{operator_id:actor.id,dashboard_style:'clearline'},{user_id:actor.id},{updated_at:'2000-01-01T00:00:00Z'},{dashboard_style:'clearline',unknown:true},JSON.parse('{"__proto__":{"dashboard_style":"reference"}}')]){
    assert.throws(()=>s.updateUiPreferences(first,data),{status:400});
  }
  for(const who of [null,undefined,{role:'viewer',id:first.id},{role:'admin'}]){
    assert.throws(()=>s.getUiPreferences(who),{status:401});assert.throws(()=>s.updateUiPreferences(who,{dashboard_style:'reference'}),{status:401});
  }
  assert.deepEqual(preferenceRows(s),before);assert.deepEqual(snapshot(s),dataBefore);
});

test('rollback schema retains constraints for legacy preferences and operator lifetime',t=>{
  const {service:s,actor,partners}=fixture(t),first=partners[0];
  seedLegacyPreferences(s,actor,...partners);
  assert.throws(()=>s.db.prepare('UPDATE operator_preferences SET dashboard_style=? WHERE operator_id=?').run('invalid',first.id),/CHECK constraint/);
  assert.throws(()=>s.db.prepare('UPDATE operator_preferences SET reference_theme=? WHERE operator_id=?').run('invalid',first.id),/CHECK constraint/);
  assert.throws(()=>s.db.prepare('INSERT INTO operator_preferences(operator_id,updated_at) VALUES(?,?)').run('missing-operator',new Date().toISOString()),/FOREIGN KEY constraint/);
  s.db.prepare('DELETE FROM login_sessions WHERE operator_id=?').run(first.id);
  s.db.prepare('DELETE FROM operators WHERE id=?').run(first.id);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM operator_preferences WHERE operator_id=?').get(first.id).n,0);
  assert.deepEqual(s.getUiPreferences(actor),defaults);
});

test('schema8 to9 adds an empty preferences table and preserves every existing business definition and populated row',t=>{
  const temporaryState=temporary(t),path=join(temporaryState.folder,'migration.sqlite'),f=fixture(t,path),s=f.service,a=f.actor;
  const plan=s.importCatalogue(a,catalogue).plans[0],resellerId=f.partners[0].reseller_id;
  s.createResellerService(a,{reseller_id:resellerId,plan_id:plan.id,price_cents:plan.price_cents});
  const sub=s.createSubscriber(a,{name:'Migration fixture subscriber',username:'appearance-migration-fixture',password:'SyntheticSubscriberPassword',plan_id:plan.id,reseller_id:resellerId});
  const serviceInvoice=s.listInvoices(a)[0];s.recordPayment(a,serviceInvoice.id,{amount_cents:serviceInvoice.amount_cents,reference:'APPEARANCE-MIGRATION-SERVICE'});s.createInvoice(a,{subscriber_id:sub.id});
  const extra=s.getPlanExtras(a,plan.id);extra.settings.refills=[{id:'appearance-refill',name:'Fixture refill',enabled:true,quota_mb:10,price_cents:100}];s.updatePlanExtras(a,plan.id,extra);
  const refill=s.createRefillInvoice(a,{subscriber_id:sub.id,refill_id:'appearance-refill'});s.recordPayment(a,refill.id,{amount_cents:refill.amount_cents,reference:'APPEARANCE-MIGRATION-REFILL'});
  s.createCounter(a,{name:'Fixture statistics',subnets:['198.18.0.0/16'],action:'statistics',enabled:true,free_percent:0,plan_ids:[plan.id]});
  s.createTrafficQueue(a,{name:'Fixture traffic line',subnets:['198.19.0.0/16']});
  s.createBandwidthRule(a,{name:'Disabled fixture rule',enabled:false,plan_ids:[plan.id]});
  s.createBypass(a,{name:'Fixture bypass',cidr:'203.0.113.0/24'});
  s.createNas(a,{name:'Synthetic fixture NAS',ip:'192.0.2.220',exporter_ip:'192.0.2.220',rate_profile:'dashboard-split',secret:'SyntheticOnlyRadiusSecret'});
  const price=s.createStaticPrice(a,{months:1,price_cents:200}),address=s.createStaticIp(a,{ip:'198.51.100.220'});s.assignStaticIp(a,address.id,{subscriber_id:sub.id,price_id:price.id});
  const before=snapshot(s);assert.ok(business.every(name=>before[name].rows.length>0),'Every business table contains a synthetic row for preservation verification');
  removeReferenceExtensions(s.db);s.db.exec('DROP TABLE operator_preferences; PRAGMA user_version=8;');s.close();
  const migrated=createService({...options,dbPath:path});temporaryState.beforeRemoval(()=>migrated.close());
  assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version,25);assert.deepEqual(preferenceRows(migrated),[]);assert.deepEqual(snapshot(migrated),before);
  assert.equal(migrated.listInvoices(a).find(row=>row.id===serviceInvoice.id).status,'paid');assert.equal(migrated.listSubscribers(a).find(row=>row.id===sub.id).valid_until,before.subscribers.rows[0].valid_until);
  assert.deepEqual(migrated.getUiPreferences(a),defaults);assert.deepEqual(preferenceRows(migrated),[]);
});

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function freePort(udp=false){const listener=udp?dgram.createSocket('udp4'):net.createServer();await new Promise((resolve,reject)=>{listener.once('error',reject);udp?listener.bind(0,'127.0.0.1',resolve):listener.listen(0,'127.0.0.1',resolve);});const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));return port;}
test('Pulse compatibility API requires sign-in and CSRF and cannot re-enable other dashboards',{timeout:30000},async t=>{
  const temporaryState=temporary(t),database=join(temporaryState.folder,'http.sqlite'),f=fixture(t,database);f.service.close();
  const port=await freePort();let internal=await freePort();while(internal===port)internal=await freePort();const flow=await freePort(true),base=`http://127.0.0.1:${port}`;
  let logs='';const child=spawn(process.execPath,['src/server.mjs'],{cwd:fileURLToPath(new URL('..',import.meta.url)),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,DEMO:'0',BIND_ADDRESS:'127.0.0.1',PORT:String(port),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:database,ENCRYPTION_KEY:options.encryptionKey,RADIUS_API_TOKEN:randomBytes(32).toString('hex'),ADMIN_USERNAME:'',ADMIN_EMAIL:options.adminEmail,ADMIN_PASSWORD:options.adminPassword,TIMEZONE:'UTC',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:''}});
  const exited=new Promise(resolve=>{child.once('exit',resolve);child.once('error',resolve);});for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk.toString()).slice(-6000);});
  temporaryState.beforeRemoval(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await Promise.race([exited,pause(3000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}});
  let ready=false;for(let n=0;n<100&&child.exitCode===null;n++){try{if((await fetch(`${base}/healthz`,{signal:AbortSignal.timeout(200)})).ok){ready=true;break;}}catch{}await pause(50);}assert.ok(ready,logs);
  async function api(path,{method='GET',body,cookie,headers={}}={}){const response=await fetch(base+path,{method,signal:AbortSignal.timeout(5000),headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(['GET','HEAD'].includes(method)?{}:{'X-Requested-With':'accel-radius',Origin:base}),...(cookie?{Cookie:cookie}:{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,payload:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};}
  const admin=await api('/api/auth/login',{method:'POST',body:{email:options.adminEmail,password:options.adminPassword}}),partner=await api('/api/auth/login',{method:'POST',body:{email:'appearance-1@example.test',password:'AppearancePartnerPassword1!'}}),other=await api('/api/auth/login',{method:'POST',body:{email:'appearance-2@example.test',password:'AppearancePartnerPassword2!'}});
  const endpoint='/api/ui-preferences',choice={dashboard_style:'pulse',reference_theme:'dark'};
  assert.equal((await api(endpoint)).status,401);assert.equal((await api(endpoint,{method:'PATCH',body:choice})).status,401);
  assert.deepEqual((await api(endpoint,{cookie:partner.cookie})).payload,{data:defaults});
  assert.equal((await api(endpoint,{method:'PATCH',body:choice,cookie:partner.cookie,headers:{'X-Requested-With':''}})).status,403);
  assert.equal((await api(endpoint,{method:'PATCH',body:choice,cookie:partner.cookie,headers:{Origin:'https://untrusted.example'}})).status,403);
  assert.equal((await api(endpoint,{method:'PATCH',body:choice,cookie:partner.cookie,headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
  const saved=await api(endpoint,{method:'PATCH',body:choice,cookie:partner.cookie});
  assert.equal(saved.status,200);assert.deepEqual(saved.payload.data,defaults);
  assert.deepEqual((await api(endpoint,{cookie:admin.cookie})).payload.data,defaults);assert.deepEqual((await api(endpoint,{cookie:other.cookie})).payload.data,defaults);
  assert.equal((await api(endpoint,{method:'PATCH',body:{operator_id:f.actor.id,...choice},cookie:partner.cookie})).status,400);
  assert.equal((await api(endpoint,{method:'PATCH',body:{ref_theme:'light'},cookie:partner.cookie})).status,400);
  assert.equal((await api(endpoint,{method:'PATCH',body:{reference_theme:'invalid'},cookie:partner.cookie})).status,400);
  assert.equal((await api(endpoint,{method:'POST',body:choice,cookie:admin.cookie})).status,405);
  assert.equal((await api(endpoint,{method:'DELETE',cookie:admin.cookie})).status,405);
  assert.equal((await api(`${endpoint}/${f.actor.id}`,{cookie:partner.cookie})).status,404);
  const patch=body=>api(endpoint,{method:'PATCH',body,cookie:partner.cookie});
  for(const dashboard_style of ['reference','clearline','Pulse'])assert.equal((await patch({dashboard_style})).status,400);
  for(const body of [{},{dashboard_style:'pulse'},{reference_theme:'light'},{reference_theme:'dark'}]){
    const result=await patch(body);
    assert.equal(result.status,200);
    assert.deepEqual(result.payload.data,defaults);
  }
  for(const who of [partner,admin,other])assert.deepEqual((await api(endpoint,{cookie:who.cookie})).payload.data,defaults);
});
