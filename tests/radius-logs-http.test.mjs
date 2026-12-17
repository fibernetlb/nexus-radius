import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import dgram from 'node:dgram';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createService} from '../src/service.mjs';
import {DatabaseSync} from 'node:sqlite';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)),root=fileURLToPath(new URL('..',import.meta.url));
async function freePort(udp=false){const socket=udp?dgram.createSocket('udp4'):net.createServer();await new Promise((resolve,reject)=>{socket.once('error',reject);udp?socket.bind(0,'127.0.0.1',resolve):socket.listen(0,'127.0.0.1',resolve);});const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;}

test('HTTP RADIUS logs capture actual internal outcomes, reject forbidden reads and proxy only fixed sanitized native evidence',{timeout:60000},async t=>{
 const parent=realpathSync(tmpdir()),directory=mkdtempSync(join(parent,'radius-logs-http-')),dbPath=join(directory,'application.sqlite');let child,exited,broker;
 t.after(async()=>{if(child){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await Promise.race([exited,pause(3000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}}if(broker){broker.closeAllConnections();await new Promise(resolve=>broker.close(resolve));}const checked=realpathSync(directory);assert.equal(dirname(checked),parent);assert.ok(basename(checked).startsWith('radius-logs-http-'));rmSync(checked,{recursive:true,force:true,maxRetries:3});});
 const key=randomBytes(32).toString('hex'),token=randomBytes(32).toString('hex'),adminPassword=randomBytes(24).toString('hex'),resellerPassword=randomBytes(24).toString('hex'),ppp='SyntheticHttpPPP!123',radiusSecret='SyntheticHttpRadius!123';
 const seed=createService({dbPath,encryptionKey:key,timezone:'UTC',adminEmail:'radius-http-admin',adminPassword}),admin=seed.login('radius-http-admin',adminPassword).actor;
 const partner=seed.createReseller(admin,{name:'Synthetic logs partner',email:'logs-http-partner@example.test',password:resellerPassword});
 const plan=seed.createPlan(admin,{name:'Synthetic HTTP log plan',price_cents:1000,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:10000,up_kbps:1000,fup_down_kbps:1000,fup_up_kbps:100});
 const user=seed.createSubscriber(admin,{name:'Synthetic HTTP log user',username:'synthetic-http-log-user',password:ppp,plan_id:plan.id,reseller_id:partner.id}),invoice=seed.listInvoices(admin)[0];seed.recordPayment(admin,invoice.id,{amount_cents:invoice.amount_cents,reference:'SYNTHETIC-HTTP-LOG-PAYMENT'});
 const nas=seed.createNas(admin,{name:'Synthetic HTTP log NAS',ip:'127.0.0.2',exporter_ip:'127.0.0.2',secret:radiusSecret});await seed.close();
 const used=new Set();async function distinct(udp=false){let port;do{port=await freePort(udp);}while(used.has(port));used.add(port);return port;}
 const port=await distinct(),internal=await distinct(),flow=await distinct(true),base=`http://127.0.0.1:${port}`,policy=`http://127.0.0.1:${internal}`,socketPath=process.platform==='win32'?`\\\\.\\pipe\\radius-log-${randomBytes(12).toString('hex')}`:join(directory,'broker.sock');
 const brokerCalls=[];broker=http.createServer((req,res)=>{brokerCalls.push({method:req.method,path:req.url});const now=new Date().toISOString();res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({data:{supported:true,observed_at:now,events:[],coverage:{since:new Date(Date.now()-86400000).toISOString(),maximum_events:100,truncated:false,sanitized:true,file:'available',journal:'available',hidden_lines:2}}}));});await new Promise(resolve=>broker.listen(socketPath,resolve));
 child=spawn(process.execPath,['src/server.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,DEMO:'0',BIND_ADDRESS:'127.0.0.1',PORT:String(port),INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:String(internal),NETFLOW_BIND_ADDRESS:'127.0.0.1',NETFLOW_PORT:String(flow),DATABASE_PATH:dbPath,ENCRYPTION_KEY:key,RADIUS_API_TOKEN:token,ADMIN_USERNAME:'radius-http-admin',ADMIN_EMAIL:'',ADMIN_PASSWORD:adminPassword,TIMEZONE:'UTC',TLS_CERT_PATH:'',TLS_KEY_PATH:'',PUBLIC_ORIGIN:base,NEXUS_UPDATE_SOCKET:socketPath}});
 exited=new Promise(resolve=>{child.once('exit',resolve);child.once('error',resolve);});child.stdout.on('data',()=>{});child.stderr.on('data',()=>{});
 let ready=false;for(let attempt=0;attempt<120&&child.exitCode===null;attempt++){try{if((await fetch(base+'/healthz',{signal:AbortSignal.timeout(250)})).ok){ready=true;break;}}catch{}await pause(50);}assert.equal(ready,true,'Isolated loopback RADIUS-log server must start');
 async function call(path,{origin=base,method='GET',body,raw,cookie,bearer,csrf=true,headers={}}={}){const encoded=raw??(body===undefined?undefined:JSON.stringify(body));const response=await fetch(origin+path,{method,signal:AbortSignal.timeout(10000),headers:{...(encoded===undefined?{}:{'Content-Type':'application/json'}),...(!['GET','HEAD'].includes(method)&&csrf?{'X-Requested-With':'accel-radius',Origin:base}:{}),...(cookie?{Cookie:cookie}:{}),...(bearer?{Authorization:'Bearer '+bearer}:{}),...headers},...(encoded===undefined?{}:{body:encoded})});const text=await response.text();return{status:response.status,data:text?JSON.parse(text):null,headers:response.headers,cookie:response.headers.get('set-cookie')?.split(';')[0]};}
 const login=await call('/api/auth/login',{method:'POST',body:{username:'radius-http-admin',password:adminPassword}}),reseller=await call('/api/auth/login',{method:'POST',body:{username:partner.email,password:resellerPassword}});assert.equal(login.status,200);assert.equal(reseller.status,200);
 const list=()=>call('/api/reference/radius-logs',{cookie:login.cookie});
 await t.test('hourly NetFlow totals require an administrator and an explicit subscriber',async()=>{
  const path='/api/security/flow-destinations',cookie=login.cookie,read=path+'?subscriber_id='+user.id;
  const start={method:'POST',cookie,body:{subscriber_id:user.id,action:'start'}};
  assert.equal((await call(read)).status,401);
  assert.equal((await call(read,{cookie:reseller.cookie})).status,403);
  assert.equal((await call(path,{...start,cookie:reseller.cookie})).status,403);
  assert.equal((await call(path,{...start,csrf:false})).status,403);
  assert.equal((await call(read+'&subscriber_id='+user.id,{cookie})).status,400);
  assert.equal((await call(path,start)).status,405);
  const result=await call(read,{cookie});
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.equal(result.data.data.available,true);
  assert.equal(result.data.data.hours.length,24);
  assert.equal(result.data.data.total,0);
 });
 await t.test('incoming PPPoE syslog is admin only and uses the mutation and revision guards',async()=>{
  const path='/api/security/pppoe-syslog',cookie=login.cookie;
  assert.equal((await call(path)).status,401);
  assert.equal((await call(path,{cookie:reseller.cookie})).status,403);
  const initial=await call(path,{cookie});
  assert.equal(initial.status,200);
  assert.equal(initial.headers.get('cache-control'),'no-store');
  const {status}=initial.data.data;
  assert.equal(status.port,5514);
  assert.equal(status.nases[0].ip,nas.ip);
  assert.equal(JSON.stringify(initial.data).includes(radiusSecret),false);
  assert.equal((await call(path+'?kind=invalid',{cookie})).status,400);
  const post={method:'POST',cookie,body:{enabled:false,port:5514,revision:status.revision}};
  assert.equal((await call(path,{...post,cookie:reseller.cookie})).status,403);
  assert.equal((await call(path,{...post,csrf:false})).status,403);
  assert.equal((await call(path+'?day=2026-01-01',post)).status,400);
  assert.equal((await call(path,post)).data.data.status.state,'disabled');
  assert.equal((await call(path,post)).status,409);
  assert.equal((await call(path+'?kind=auth_success&page=1',{cookie})).data.data.total,0);
 });
 await t.test('log settings share a revision, require confirmation and immediately apply the hourly window',async()=>{
  const path='/api/security/log-settings',cookie=login.cookie;
  const get=()=>call(path,{cookie});
  const post=(body,options={})=>call(path,{method:'POST',body,cookie,...options});
  assert.equal((await call(path)).status,401);
  assert.equal((await call(path,{cookie:reseller.cookie})).status,403);
  const before=await get(),s=before.data.data;
  assert.equal(before.headers.get('cache-control'),'no-store');
  assert.equal(s.syslog.retention_days,365);assert.equal(s.destinations.retention_hours,24);
  assert.equal(s.syslog.enabled,false);assert.equal(s.destinations.enabled,true);
  assert.equal(s.destinations.port,flow);
  assert.equal(s.radius.retention_days,7);
  assert.equal(JSON.stringify(s).includes(radiusSecret),false);
  const draft={enabled:false,port:5515,retention_days:90,revision:s.syslog.revision,destinations_enabled:false,destinations_hours:12};
  assert.equal((await post(draft,{cookie:reseller.cookie})).status,403);
  assert.equal((await post(draft,{csrf:false})).status,403);
  assert.equal((await post(draft)).status,409);
  for(const bad of [{retention_days:0},{retention_days:366},{destinations_hours:0},{destinations_hours:169},{destinations_enabled:1},{path:'other'},{port:flow}]){
    assert.equal((await post({...draft,...bad,confirm_retention_reduction:true})).status,400);
  }
  assert.equal((await get()).data.data.syslog.revision,draft.revision);
  const result=await post({...draft,confirm_retention_reduction:true});
  assert.equal(result.status,200);
  const saved=result.data.data;
  assert.equal(saved.syslog.retention_days,90);assert.equal(saved.syslog.port,5515);
  assert.equal(saved.destinations.enabled,false);assert.equal(saved.destinations.retention_hours,12);
  const history=(await call('/api/security/flow-destinations?subscriber_id='+user.id,{cookie})).data.data;
  assert.equal(history.hours.length,12);assert.equal(history.enabled,false);
  assert.equal((await post({...draft,confirm_retention_reduction:true})).status,409);
  const other=await call('/api/security/pppoe-syslog',{cookie,method:'POST',body:{enabled:false,port:5514,revision:saved.syslog.revision}});
  assert.equal(other.status,200);
  const after=(await get()).data.data;
  assert.equal(after.syslog.retention_days,90);assert.equal(after.destinations.enabled,false);
  assert.equal(after.destinations.retention_hours,12);
  const restored=await post({...draft,retention_days:365,revision:after.syslog.revision,destinations_enabled:true,destinations_hours:168});
  assert.equal(restored.data.data.destinations.retention_hours,168);
 });
 await t.test('all application/native routes authenticate and authorize before source access',async()=>{
  for(const path of['/api/reference/radius-logs','/api/reference/radius-logs/export','/api/reference/radius-logs/native']){assert.equal((await call(path)).status,401);assert.equal((await call(path,{cookie:reseller.cookie,headers:{'X-Actor-Role':'admin'}})).status,403);}
  assert.equal(brokerCalls.length,0);assert.equal((await call('/api/reference/radius-logs/native?path=/etc/passwd',{cookie:login.cookie})).status,400);assert.equal((await call('/api/reference/radius-logs/native',{cookie:login.cookie,method:'POST',body:{}})).status,405);assert.equal(brokerCalls.length,0);
  const native=await call('/api/reference/radius-logs/native',{cookie:login.cookie});assert.equal(native.status,200);assert.deepEqual(brokerCalls,[{method:'GET',path:'/radius/logs'}]);assert.equal(native.data.data.coverage.hidden_lines,2);assert.equal(native.headers.get('cache-control'),'no-store');
 });
 await t.test('real internal policy/reply/accounting and bad-request outcomes become bounded typed events without credentials',async()=>{
  const attributes={'NAS-IP-Address':nas.ip,'User-Name':user.username,'User-Password':ppp,'Calling-Station-Id':'aabb.ccdd.eeff'};
  assert.equal((await call('/internal/radius/authorize',{origin:policy,method:'POST',body:attributes,bearer:token})).status,200);
  assert.equal((await call('/internal/radius/authorize',{origin:policy,method:'POST',body:{...attributes,'User-Name':'SyntheticUnknownHttpNeverPublic'},bearer:token})).status,404);
  assert.equal((await call('/internal/radius/post-auth',{origin:policy,method:'POST',body:{nas_ip:nas.ip,username_hex:Buffer.from(user.username).toString('hex'),calling_station_id_hex:Buffer.from('aa-bb-cc-dd-ee-ff').toString('hex'),reply_code:'Access-Reject'},bearer:token})).status,204);
  for(const status of['Start','Interim-Update','Stop'])assert.equal((await call('/internal/radius/accounting',{origin:policy,method:'POST',bearer:token,body:{...attributes,'Acct-Status-Type':status,'Acct-Session-Id':'synthetic-http-log-session','Framed-IP-Address':'100.64.243.2','Acct-Session-Time':0}})).status,204);
  assert.equal((await call('/internal/radius/authorize',{origin:policy,method:'POST',body:attributes,bearer:'SensitiveWrongBearer!'})).status,401);
  assert.equal((await call('/internal/radius/authorize',{origin:policy,method:'POST',raw:'{"User-Password":"SyntheticBadJson',bearer:token})).status,400);
  let data;for(let attempt=0;attempt<40;attempt++){const result=await list();assert.equal(result.status,200);data=result.data.data;if(data.items.some(row=>row.code==='RADIUS_HTTP_BAD_REQUEST')&&data.items.some(row=>row.code==='RADIUS_HTTP_UNAUTHORIZED'))break;await pause(50);}
  for(const code of['AUTH_POLICY_ALLOWED','AUTH_POLICY_REJECTED','AUTH_ACCESS_REJECT','ACCT_START_ACCEPTED','ACCT_INTERIM_ACCEPTED','ACCT_STOP_ACCEPTED','RADIUS_HTTP_UNAUTHORIZED','RADIUS_HTTP_BAD_REQUEST'])assert.ok(data.items.some(row=>row.code===code),code);
  const attempted=data.items.find(row=>row.code==='AUTH_POLICY_REJECTED');assert.equal(attempted.username,'SyntheticUnknownHttpNeverPublic');assert.equal(attempted.mac_address,'AA:BB:CC:DD:EE:FF');assert.equal(attempted.details.auth_method,'PAP');assert.equal(data.items.find(row=>row.code==='AUTH_ACCESS_REJECT').mac_address,'AA:BB:CC:DD:EE:FF');
  const serialized=JSON.stringify(data);for(const secret of[ppp,radiusSecret,token,key,adminPassword,'SensitiveWrongBearer!','SyntheticBadJson','User-Password','Cleartext-Password'])assert.equal(serialized.includes(secret),false);
  for(const row of data.items){assert.equal(typeof row.code,'string');assert.equal(typeof row.message,'string');assert.equal(row.attributes,undefined);assert.equal(row.raw,undefined);assert.equal(row.details?.password,undefined);}
  assert.equal(data.coverage.available,true);assert.equal(data.coverage.partial,true);assert.equal(data.coverage.max_database_bytes,67108864);assert.equal(data.coverage.max_wal_bytes,undefined);assert.equal(data.coverage.wal_pressure_threshold_bytes,4194304);
 });
 await t.test('unknown attempted identities are byte-bounded, admin-only searchable/exportable and no credentials enter the sidecar',async()=>{
  const attempted='é'.repeat(126)+'x',mac='AA:BB:CC:DD:EE:FF',body={nas_ip:nas.ip,username_hex:Buffer.from(attempted).toString('hex'),calling_station_id_hex:Buffer.from('aabbccddeeff').toString('hex'),reply_code:'Access-Reject'};
  assert.equal(Buffer.byteLength(attempted),253);assert.equal((await call('/internal/radius/post-auth',{origin:policy,method:'POST',body,bearer:token})).status,204);
  assert.equal((await call('/internal/radius/post-auth',{origin:policy,method:'POST',body:{...body,username_hex:Buffer.from('é'.repeat(127)).toString('hex')},bearer:token})).status,400);
  assert.equal((await call('/internal/radius/post-auth',{origin:policy,method:'POST',body:{...body,password:'SyntheticForbiddenPassword!'},bearer:token})).status,400);
  const path='/api/reference/radius-logs?category=authentication&user='+encodeURIComponent(attempted);assert.equal((await call(path,{cookie:reseller.cookie})).status,403);
  let result;for(let attempt=0;attempt<40;attempt++){result=await call(path,{cookie:login.cookie});if(result.data.data.total)break;await pause(50);}assert.equal(result.status,200);assert.equal(result.data.data.total,1);assert.equal(result.data.data.items[0].username,attempted);assert.equal(result.data.data.items[0].mac_address,mac);
  const searched=await call('/api/reference/radius-logs?q='+encodeURIComponent(mac),{cookie:login.cookie});assert.ok(searched.data.data.items.some(row=>row.username===attempted));
  const exported=await call('/api/reference/radius-logs/export?category=authentication&user='+encodeURIComponent(attempted),{cookie:login.cookie});assert.equal(exported.data.data.items.length,1);assert.equal(exported.data.data.items[0].mac_address,mac);
  assert.equal((await call('/api/reference/radius-logs?user='+encodeURIComponent('é'.repeat(127)),{cookie:login.cookie})).status,400);
  const stored=new DatabaseSync(join(directory,'radius-events.sqlite'),{readOnly:true});try{assert.equal(stored.prepare('PRAGMA user_version').get().user_version,1);const rows=JSON.stringify(stored.prepare('SELECT * FROM radius_events').all());for(const secret of[ppp,radiusSecret,token,key,adminPassword,'SyntheticForbiddenPassword!','SensitiveWrongBearer!','SyntheticBadJson','User-Password','Cleartext-Password'])assert.equal(rows.includes(secret),false);}finally{stored.close();}
 });
 await t.test('confirmed password failures are distinct from generic rejections and contradictory classifications are rejected',async()=>{
  const body={nas_ip:nas.ip,username_hex:Buffer.from(user.username).toString('hex'),reply_code:'Access-Reject',auth_failure:'credential_mismatch',calling_station_id_hex:Buffer.from('12:34:56:78:9a:bc').toString('hex')};
  assert.equal((await call('/internal/radius/post-auth',{origin:policy,method:'POST',body,bearer:token})).status,204);
  for(const extra of[{auth_failure:'wrong password details'},{reply_code:'Access-Accept'},{reply_code:'Access-Challenge'},{'Module-Failure-Message':'Sensitive native error'}])assert.equal((await call('/internal/radius/post-auth',{origin:policy,method:'POST',body:{...body,...extra},bearer:token})).status,400);
  let result;for(let attempt=0;attempt<40;attempt++){result=await call('/api/reference/radius-logs?q='+encodeURIComponent('password verification failed'),{cookie:login.cookie});if(result.data.data.total)break;await pause(50);}
  assert.equal(result.data.data.total,1);const row=result.data.data.items[0];assert.equal(row.code,'AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH');assert.equal(row.details.reason,'credential_mismatch');assert.equal(row.message,'Authentication rejected: password verification failed.');assert.equal(row.mac_address,'12:34:56:78:9A:BC');assert.equal(row.username,user.username);assert.equal(JSON.stringify(result).includes('Sensitive native error'),false);
 });
 await t.test('filters, export and method boundaries retain only sanitized selected recorded events',async()=>{
  const filtered=await call('/api/reference/radius-logs?category=accounting&user='+encodeURIComponent(user.username),{cookie:login.cookie});assert.equal(filtered.status,200);assert.equal(filtered.data.data.total,3);assert.ok(filtered.data.data.items.every(row=>row.category==='accounting'&&row.user_id===user.id));
  const exported=await call('/api/reference/radius-logs/export?category=accounting&user='+encodeURIComponent(user.id),{cookie:login.cookie});assert.equal(exported.status,200);assert.equal(exported.data.data.items.length,3);assert.equal(exported.data.data.limit,10000);assert.equal(exported.data.data.truncated,false);
  for(const query of['category=debug','page_size=101','q='+encodeURIComponent('x'.repeat(121)),'path=/var/log/anything'])assert.equal((await call('/api/reference/radius-logs?'+query,{cookie:login.cookie})).status,400);
  assert.equal((await call('/api/reference/radius-logs',{method:'POST',cookie:login.cookie,body:{code:'arbitrary'}})).status,405);assert.equal((await call('/internal/radius/authorize',{method:'POST',body:{},bearer:token})).status,404);
 });
});
