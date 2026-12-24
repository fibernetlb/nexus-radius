import http from 'node:http';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import https from 'node:https';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createService } from './service.mjs';
import { dashboardHtml } from './dashboard-name.mjs';
import { startFlowWorker } from './flow-worker.mjs';
import { startRadiusLogWorker } from './radius-log-worker.mjs';
import { createPolicyDispatcher, DISPATCH_INTERVAL_MS } from './policy-dispatch.mjs';
import { requestUpdates, validateUpdateRequest, disabledUpdateStatus, UpdateClientError } from './update-client.mjs';
import { requestNasControl, validateNasSyncRequest, disabledNasStatus, NasClientError } from './nas-client.mjs';
import { requestSystemControl, validateSystemRunRequest, disabledSystemStatus, SystemClientError } from './system-client.mjs';
import {requestRadiusLogs,RadiusLogClientError} from './radius-log-client.mjs';
import {createLiveTrafficClient} from './live-traffic-client.mjs';
import {createSecurityAlerts} from './security-alerts.mjs';
import {hostSecurity} from './host-security.mjs';
import {startDashboardReader} from './dashboard-reader.mjs';
import {configureWriter,startCheckpoints} from './wal-maintenance.mjs';
import {protectConnection} from './sql-policy.mjs';
import {createProradiusImport} from './proradius-import.mjs';
import {tokenHash} from './security.mjs';
import { startSecureBackups } from './secure-backups.mjs';

const {version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
if(typeof version!=='string'||!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)||version.split('.').some(part=>!Number.isSafeInteger(Number(part))))throw new Error('package.json must contain a valid stable application version.');
const env = process.env;
const demo = env.DEMO === '1';
const bind = env.BIND_ADDRESS || '127.0.0.1';
const tls = Boolean(env.TLS_CERT_PATH && env.TLS_KEY_PATH);
const port = Number(env.PORT || (tls ? 443 : 8080));
const internalBind = env.INTERNAL_BIND_ADDRESS || '127.0.0.1';
const internalPort = Number(env.INTERNAL_PORT || 8081);
const flowPort = Number(env.NETFLOW_PORT || 2055);
const key = env.ENCRYPTION_KEY || '';
const radiusToken = env.RADIUS_API_TOKEN || '';
if(!/^[a-f0-9]{64}$/i.test(key) || radiusToken.length < 32) throw new Error('Set independent ENCRYPTION_KEY (64 hex) and RADIUS_API_TOKEN (32+ characters).');
const adminLogin = env.ADMIN_USERNAME || env.ADMIN_EMAIL;
if(!adminLogin || !env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 8) throw new Error('Set ADMIN_USERNAME (or ADMIN_EMAIL) and ADMIN_PASSWORD (8+ characters).');
if(demo && !['127.0.0.1','::1'].includes(bind)) throw new Error('Demo must bind to loopback.');
if(!['127.0.0.1','::1'].includes(internalBind)) throw new Error('Internal RADIUS HTTP must bind to loopback. Use a local FreeRADIUS instance.');
if(!tls && !['127.0.0.1','::1'].includes(bind)) throw new Error('External HTTP requires TLS_CERT_PATH and TLS_KEY_PATH.');
const liveTrafficClient=demo?null:createLiveTrafficClient();
const databasePath=env.DATABASE_PATH||resolve('data/nexus.sqlite');
if(!demo)mkdirSync(dirname(databasePath),{recursive:true,mode:0o700});
const logWorker=demo?null:await startRadiusLogWorker({path:resolve(dirname(databasePath),'radius-events.sqlite'),key});
const writerSignal=new Int32Array(new SharedArrayBuffer(4));
const service = createService({writerSignal,backgroundReplayCleanup:!demo,dbPath:databasePath, encryptionKey:key,
  timezone:env.TIMEZONE || 'Asia/Beirut', adminEmail:adminLogin, adminPassword:env.ADMIN_PASSWORD, demo,version,flowCollectorPort:flowPort,radiusLogging:true,logWorker,liveTrafficClient});
liveTrafficClient?.start(host=>service.liveTrafficConnection(host));
// Share one refresh across dashboards during short bursts of navigation.
let presenceUntil=0,presenceTimer;
async function refreshPresence(){
  if(Date.now()>=presenceUntil){presenceTimer=null;return;}
  await service.preparePresence();
  if(presenceUntil)presenceTimer=setTimeout(refreshPresence,2050).unref();
}
const secureBackups=startSecureBackups({dbPath:env.DATABASE_PATH || resolve('data/nexus.sqlite'),key,enabled:!demo});
const root = resolve(dirname(fileURLToPath(import.meta.url)),'../public');
const alerts=createSecurityAlerts(service.db);
if(!demo)configureWriter(service.db);
const sqlControls=protectConnection(service.db);
const dashboard=demo?null:startDashboardReader(databasePath,env.TIMEZONE||'Asia/Beirut',{live:true});
const importBackup=createProradiusImport({dbPath:env.DATABASE_PATH||resolve('data/nexus.sqlite')});
const collector = {packets:0,decode_errors:0,ingest_errors:0,last_packet:null,last_error:null};
let closing=false;
function constantEqual(a,b){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length && timingSafeEqual(x,y);}
function fail(status,message){return Object.assign(new Error(message),{status});}
function headers(res){
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader('Permissions-Policy','camera=(),microphone=(),geolocation=()');
  res.setHeader('Cache-Control','no-store');
  if(tls)res.setHeader('Strict-Transport-Security','max-age=31536000');
}
function json(res,status,data){headers(res);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
const gzipAsync=promisify(gzip);
function acceptsGzip(req){
  return (req.headers['accept-encoding']||'').split(',').some(item=>
    /^gzip(?:\s*;\s*q=(?:1(?:\.0{0,3})?|0\.(?!0{1,3}$)\d{1,3}))?$/i.test(item.trim()));
}
// Only static, unpersonalized public files enter this cache. Use the resolved
// filename, never a URL or query string. Recheck disk identity on every request.
const assetCache=new Map();
function representation(body){
  return {body,etag:'"'+createHash('sha256').update(body).digest('base64url')+'"'};
}
async function sendAsset(req,res,file,stat,type){
  const stamp=[stat.ino,stat.size,stat.ctimeMs,stat.mtimeMs].join(':');
  let entry=assetCache.get(file);
  if(entry?.stamp!==stamp){
    // Share cold reads and compression across simultaneous page loads.
    entry={stamp,plain:readFile(file).then(representation)};
    assetCache.delete(file);
    if(stat.size<=512*1024){
      if(assetCache.size>=96)assetCache.delete(assetCache.keys().next().value);
      assetCache.set(file,entry);
    }
  }
  let plain,selected;
  try{
    plain=selected=await entry.plain;
    if(type!=='font/woff2'&&plain.body.length>=512&&acceptsGzip(req)){
      entry.gzip??=gzipAsync(plain.body,{level:4}).then(body=>body.length<plain.body.length?representation(body):plain);
      selected=await entry.gzip;
    }
  }catch(error){
    if(assetCache.get(file)===entry)assetCache.delete(file);
    throw error;
  }
  if(res.destroyed)return;
  headers(res);
  res.setHeader('Cache-Control','private, no-cache, must-revalidate');
  res.setHeader('Vary','Accept-Encoding');
  res.setHeader('ETag',selected.etag);
  const condition=req.headers['if-none-match'];
  if(condition==='*'||condition?.split(',').some(tag=>tag.trim().replace(/^W\//,'')===selected.etag)){
    res.writeHead(304);
    return res.end();
  }
  if(selected!==plain)res.setHeader('Content-Encoding','gzip');
  res.writeHead(200,{'Content-Type':type,'Content-Length':selected.body.length});
  res.end(req.method==='HEAD'?undefined:selected.body);
}
// Only authenticated, read-only directory projections. Do not compress
// sign-in, password, diagnostic, or mutation responses.
async function directoryJson(req,res,data){
  const payload=JSON.stringify({data});
  const compress=acceptsGzip(req)&&payload.length>=4096;
  const body=compress?await gzipAsync(payload,{level:1}):payload;
  if(res.destroyed)return;
  headers(res);
  res.setHeader('Vary','Accept-Encoding');
  if(compress)res.setHeader('Content-Encoding','gzip');
  res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(body)});
  res.end(body);
}
function sessionToken(req){const match=(req.headers.cookie||'').match(/(?:^|;\s*)ar_session=([A-Za-z0-9_-]+)/);return match?.[1]||'';}
async function body(req,maxBytes=262144){
  if(!String(req.headers['content-type']||'').startsWith('application/json'))throw fail(415,'Use application/json.');
  let length=0;const chunks=[];
  for await(const chunk of req){length+=chunk.length;if(length>maxBytes)throw fail(413,maxBytes===12582912?'Request body exceeds 12 MiB.':maxBytes===2097152?'Bulk request body exceeds 2 MiB.':maxBytes===16384?'NAS request body exceeds 16 KiB.':maxBytes===4096?'Authentication reply body exceeds 4 KiB.':maxBytes===2048?'Update request body exceeds 2 KiB.':'Request body exceeds 256 KiB.');chunks.push(chunk);}
  service.resellerViews.recheck();
  try{const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!data || typeof data!=='object' || Array.isArray(data))throw 0;return data;}catch{throw fail(400,'A JSON object is required.');}
}
function protectMutation(req){
  if(req.headers['x-requested-with']!=='accel-radius')throw fail(403,'The request is missing its CSRF header.');
  const origin=req.headers.origin;
  const expected=env.PUBLIC_ORIGIN || `${tls?'https':'http'}://${req.headers.host}`;
  if(origin && origin!==expected)throw fail(403,'This origin is not allowed.');
  if(req.headers['sec-fetch-site']==='cross-site')throw fail(403,'Cross-site requests are not allowed.');
}
const cookie=(token,clear=false)=>`ar_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear?0:43200}${tls || env.PUBLIC_ORIGIN?.startsWith('https:')?'; Secure':''}`;
const webHandler=async(req,res)=>{
  // Give the authenticated gzip upload path additional transfer time.
  // All other requests keep their original body deadline.
  let limitTimer;
  if(!req.complete){
    const upload=req.method==='POST'&&['/api/security/proradius/preview','/api/security/proradius/apply'].includes(req.url);
    limitTimer=setTimeout(()=>{if(!req.complete)req.destroy();},upload?120000:15000);
    limitTimer.unref();
    req.once('close',()=>clearTimeout(limitTimer));
    req.once('end',()=>clearTimeout(limitTimer));
  }
  try{
    const url=new URL(req.url,'http://localhost');
    const path=url.pathname;
    if(path==='/healthz' && req.method==='GET')return json(res,200,{status:'ok',version});
    if(path.startsWith('/internal/'))throw fail(404,'Page not found.');
    if(path.startsWith('/api/')){
      if(!['GET','HEAD'].includes(req.method))protectMutation(req);
      if(path==='/api/auth/login' && req.method==='POST'){
        const data=await body(req,4096);
        const login = data.username ?? data.email;
        if(typeof login!=='string'||typeof data.password!=='string'||login.length>254||data.password.length>1024)throw fail(400,'Enter your username or email and password.');
        if(data.code!==undefined&&(typeof data.code!=='string'||data.code.length>64)||data.recovery_code!==undefined&&(typeof data.recovery_code!=='string'||data.recovery_code.length>128))throw fail(400,'Enter a valid authentication code.');
        const result=alerts.signIn(req.socket.remoteAddress,()=>service.login(login,data.password,{code:data.code,recovery_code:data.recovery_code}),Boolean(data.recovery_code));
        res.setHeader('Set-Cookie',cookie(result.token));
        return json(res,200,{data:result.actor});
      }
      const token=sessionToken(req),principal=service.authenticate(token);
      if(!principal)throw fail(401,'Sign in to continue.');
      return await service.resellerViews.handle({principal,binding:tokenHash(token),header:req.headers['x-nexus-view'],
        method:req.method,path,query:url.search,read:()=>body(req,2048),answer:data=>json(res,200,{data})},async actor=>{
      actor=service.authorizeApi(actor,req.method,path);
      const admin=grant=>{if(actor.role!=='admin'&&(!grant||actor.read_only||!actor.navigation_permissions?.includes(grant)))throw fail(403,'Administrator access is required.');};
      const independent=dashboard&&path.startsWith('/api/reference/')&&req.method==='GET'&&!req.headers['x-nexus-view']&&principal.id===actor.id;
      if(!independent&&req.method==='GET'&&['/api/overview','/api/reference/overview','/api/reference/users/directory','/api/reference/users/online-traffic'].includes(path))
      {
        presenceUntil=Date.now()+10000;
        if(!presenceTimer&&liveTrafficClient)presenceTimer=setTimeout(refreshPresence,2050).unref();
        await service.preparePresence();
      }
      if(path.startsWith('/api/security/')){
        admin(path==='/api/security/host'?'manage_host_security':path.startsWith('/api/security/proradius/')?'manage_backup_import':'manage_security_alerts');
        if(url.search)throw fail(400,'No query settings allowed.');
        if(path==='/api/security/proradius/preview'||path==='/api/security/proradius/apply'){
          if(closing)throw fail(503,'Service is stopping.');
          if(actor.read_only)throw fail(403,'Administrator access is required.');
          const data=await importBackup(req,actor,tokenHash(token),path.endsWith('/apply'));
          return json(res,200,{data});
        }
        if(req.method==='GET'&&(req.headers['transfer-encoding']||Number(req.headers['content-length'])))throw fail(400,'No request body allowed.');
        if(path==='/api/security/host'){
          return json(res,200,{data:await hostSecurity({service,actor,req,demo,tls,port,flowPort,env,fail,input:req.method==='POST'?await body(req,4096):undefined})});
        }
        const summary=path==='/api/security/summary',ack=path==='/api/security/acknowledge';
        if(!summary&&!ack)throw fail(404,'Security control not found.');
        if(req.method!==(summary?'GET':'POST'))throw fail(405,'Unsupported method.');
        const activity=summary?alerts.list():alerts.acknowledge(await body(req,2048));
        return json(res,200,{data:{...activity,backups:secureBackups.status(),database:sqlControls}});
      }
      if(path==='/api/auth/me' && req.method==='GET')return json(res,200,{data:actor});
      if(path==='/api/auth/logout' && req.method==='POST'){service.logout(token);res.setHeader('Set-Cookie',cookie('',true));return json(res,200,{data:{ok:true}});}
      if(['/api/system/status','/api/system/run'].includes(path)){
        admin('manage_system_services');const action=path.endsWith('/status')?'status':'run';
        if(req.method!==(action==='status'?'GET':'POST'))throw fail(405,action==='status'?'Use GET for system status.':'Use POST to confirm a system action.');
        if(url.searchParams.size)throw fail(400,'System controls do not accept query settings.');
        try{
          const payload=action==='run'?validateSystemRunRequest(await body(req,2048)):undefined;
          if(demo){if(action==='run')throw fail(409,'System maintenance requires an installed Linux server.');return json(res,200,{data:disabledSystemStatus()});}
          if(action==='run')service.auditSystemMaintenance(actor,'requested',payload);
          const status=await requestSystemControl(action,payload,{...(env.NEXUS_UPDATE_SOCKET?{socketPath:env.NEXUS_UPDATE_SOCKET}:{})});
          if(action==='run'){try{service.auditSystemMaintenance(actor,'accepted',payload);}catch{console.error('System maintenance audit could not be completed:',JSON.stringify({operator_id:actor.id,request_id:payload.request_id,action:payload.action}));}}
          return json(res,action==='status'?200:202,{data:status});
        }catch(error){if(error instanceof SystemClientError)return json(res,error.status,{error:error.message,code:error.code});throw error;}
      }
      if(path==='/api/reference/radius-logs/native'){
        admin('view_radius_logs');if(req.method!=='GET')throw fail(405,'Use GET for recent native RADIUS logs.');
        if(url.searchParams.size||req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0')throw fail(400,'Native RADIUS log reads do not accept settings or a body.');
        try{return json(res,200,{data:await requestRadiusLogs({...(env.NEXUS_UPDATE_SOCKET?{socketPath:env.NEXUS_UPDATE_SOCKET}:{})})});}catch(error){if(error instanceof RadiusLogClientError)return json(res,error.status,{error:error.message,code:error.code});throw error;}
      }
      if(path.startsWith('/api/reference/')){
        if(path==='/api/reference/users/ppp-setup'){
          admin('manage_ppp_setup');
          if(actor.read_only)throw fail(403,'Full administrator access required.');
          if(url.search)throw fail(400,'Query parameters are not supported.');
          if(!['GET','POST'].includes(req.method))throw fail(405,'Use GET or POST.');
          if(req.method==='GET'&&(req.headers['transfer-encoding']||Number(req.headers['content-length'])))throw fail(400,'No request body allowed.');
          const payload=req.method==='POST'?await body(req,12582912):{};
          const current=service.authenticate(token);
          if(!current||current.id!==actor.id)throw fail(401,'Sign in to continue.');
          const result=service.referenceRequest({actor:current,method:req.method,path:'/users/ppp-setup',
            sessionBinding:tokenHash(token),query:{},body:payload});
          return json(res,200,{data:result.data});
        }
        if(['/api/reference/radius-logs','/api/reference/radius-logs/export','/api/reference/settings/live-traffic','/api/reference/users/online-traffic','/api/reference/users/quota-usage'].includes(path)&&['GET','HEAD'].includes(req.method)&&(req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0'))throw fail(400,'This read does not accept a request body.');
        if(independent&&
           ['/api/reference/overview','/api/reference/users/directory','/api/reference/users/online-traffic','/api/reference/users/quota-usage','/api/reference/resellers'].includes(path)){
          const response=await dashboard.get({path:path.slice('/api/reference'.length),token,actorId:actor.id,
            query:Object.fromEntries(url.searchParams),compress:acceptsGzip(req)});
          if(response){
            if(response.error)throw fail(response.status,response.error);
            if(res.destroyed)return;
            headers(res);res.setHeader('Vary','Accept-Encoding');
            if(response.gzip)res.setHeader('Content-Encoding','gzip');
            res.writeHead(response.status,{'Content-Type':'application/json; charset=utf-8','Content-Length':response.body.byteLength});
            return res.end(response.body);
          }
          if(['/api/reference/overview','/api/reference/users/directory','/api/reference/users/online-traffic'].includes(path))await service.preparePresence();
        }
        const documentUpload=/^\/api\/reference\/users\/[A-Za-z0-9_-]+\/documents\/(?:upload|[A-Za-z0-9_-]+\/content)$/.test(path);
        const limit=path==='/api/reference/settings/backups/validate-upload'?12582912:path==='/api/reference/users/bulk'||documentUpload?2097152:path==='/api/reference/nases'||path.startsWith('/api/reference/nases/')?16384:262144;
        const result=await service.referenceRequest({actor,method:req.method,path:path.slice('/api/reference'.length),body:['GET','HEAD'].includes(req.method)?{}:await body(req,limit),query:Object.fromEntries(url.searchParams)});
        if(result?.download){
          const file=result.download;
          if(!file.stream||typeof file.stream.pipe!=='function'||!Number.isSafeInteger(file.size)||file.size<1||file.size>1073741824||!/^[A-Za-z0-9_.-]{1,128}$/.test(file.filename)||!/^[a-f0-9]{64}$/.test(file.sha256)){file.stream?.destroy();throw fail(500,'Invalid backup download descriptor');}
          if(req.aborted||res.destroyed){file.stream.destroy();return;}
          const stop=()=>file.stream.destroy();req.once('aborted',stop);res.once('close',stop);
          file.stream.once('error',()=>{if(!res.destroyed)res.destroy();});
          headers(res);res.writeHead(200,{'Content-Type':file.media_type==='application/gzip'?'application/gzip':'application/vnd.sqlite3','Content-Disposition':`attachment; filename="${file.filename}"`,'Content-Length':file.size,'X-Content-SHA256':file.sha256});file.stream.pipe(res);return;
        }
        if(result&&req.method==='GET'&&['/api/reference/users/directory','/api/reference/users/export','/api/reference/users/online-traffic','/api/reference/users/quota-usage','/api/reference/pppoe-clients'].includes(path))
          return await directoryJson(req,res,result.data);
        if(result)return json(res,result.status||200,{data:result.data});
        throw fail(404,'Reference API route not found.');
      }
      if(path==='/api/ui-preferences'){
        if(req.method==='GET')return json(res,200,{data:service.getUiPreferences(actor)});
        if(req.method==='PATCH')return json(res,200,{data:service.updateUiPreferences(actor,await body(req))});
        throw fail(405,'Use GET or PATCH for appearance preferences.');
      }
      if(['/api/updates','/api/updates/check','/api/updates/apply'].includes(path)){
        admin('manage_updates');
        const action=path==='/api/updates'?'status':path.endsWith('/check')?'check':'apply';
        if(req.method!==(action==='status'?'GET':'POST'))throw fail(405,action==='status'?'Use GET for update status.':'Use POST for this update action.');
        try{
          const payload=action==='status'?undefined:validateUpdateRequest(action,await body(req,2048));
          if(demo){if(action!=='status')throw fail(409,'Updates are available on an installed Linux server.');return json(res,200,{data:disabledUpdateStatus(version)});}
          const update=await requestUpdates(action,payload,{...(env.NEXUS_UPDATE_SOCKET?{socketPath:env.NEXUS_UPDATE_SOCKET}:{})});
          if(action!=='status')console.info('Update request accepted:',JSON.stringify({operator_id:actor.id,action,request_id:payload.request_id,version:payload.version??null,job_id:update.job?.id??null}));
          return json(res,action==='status'?200:202,{data:update});
        }catch(error){if(error instanceof UpdateClientError)return json(res,error.status,{error:error.message,code:error.code});throw error;}
      }
      if(['/api/nas/status','/api/nas/sync'].includes(path)){
        admin('manage_nas');
        const action=path.endsWith('/status')?'status':'sync';
        if(req.method!==(action==='status'?'GET':'POST'))throw fail(405,action==='status'?'Use GET for NAS apply status.':'Use POST to apply NAS settings.');
        try{
          const payload=action==='sync'?validateNasSyncRequest(await body(req,2048)):undefined;
          if(demo && action==='sync')throw fail(409,'NAS changes are simulated in this demonstration. Applying RADIUS clients requires an installed Linux server.');
          const status=demo?disabledNasStatus():await requestNasControl(action,payload,{...(env.NEXUS_UPDATE_SOCKET?{socketPath:env.NEXUS_UPDATE_SOCKET}:{})});
          const current_revision=service.nasConfigurationRevision();
          return json(res,action==='status'?200:202,{data:{...status,current_revision,pending:status.applied_revision!==current_revision}});
        }catch(error){if(error instanceof NasClientError)return json(res,error.status,{error:error.message,code:error.code});throw error;}
      }
      if(path==='/api/settings' && req.method==='GET'){
        const billing=service.getBillingSettings(actor);
        return json(res,200,{data:{timezone:env.TIMEZONE||'Asia/Beirut',demo,version,billing_currency:billing.currency,quota_bytes_per_mb:billing.quota_bytes_per_mb,daily_reset_timezone:billing.daily_reset_timezone,collector:{...collector},radius_client_sync:'automatic'}});
      }
      if(path==='/api/billing-settings' && req.method==='GET')return json(res,200,{data:service.getBillingSettings(actor)});
      if(path==='/api/billing-settings' && req.method==='PATCH')return json(res,200,{data:service.updateBillingSettings(actor,await body(req))});
      if(path==='/api/import-settings' && req.method==='GET'){admin('manage_catalogue_import');return json(res,200,{data:service.getImportedSettings(actor)});}
      if(path==='/api/overview' && req.method==='GET'){
        const data=service.overview(actor);if(actor.role==='admin')data.collector={...data.collector,...collector};
        return json(res,200,{data});
      }
      if(path==='/api/plans/bulk' && req.method==='POST'){admin('manage_services');return json(res,200,{data:service.bulkUpdatePlans(actor,await body(req,2097152))});}
      if(path==='/api/services' && req.method==='GET')return json(res,200,{data:service.listPlans(actor)});
      if(path==='/api/services' && req.method==='POST')return json(res,201,{data:service.createManagedService(actor,await body(req))});
      if(path==='/api/service-distribution' && req.method==='GET')return json(res,200,{data:service.serviceDistribution(actor)});
      if(path==='/api/reseller-services/adjust-prices' && req.method==='POST')return json(res,200,{data:service.adjustResellerPrices(actor,await body(req))});
      if(path==='/api/static-ips/subnet' && req.method==='POST')return json(res,201,{data:service.createStaticSubnet(actor,await body(req))});
      if(path==='/api/static-ips/subnet' && req.method==='DELETE')return json(res,200,{data:service.deleteStaticSubnet(actor,await body(req))});
      if(path==='/api/refill-invoices' && req.method==='POST')return json(res,201,{data:service.createRefillInvoice(actor,await body(req))});
      const extended={
        'reseller-services':['listResellerServices','createResellerService','updateResellerService','deleteResellerService'],
        'static-ips':['listStaticIps','createStaticIp','updateStaticIp','deleteStaticIp'],
        'static-prices':['listStaticPrices','createStaticPrice','updateStaticPrice','deleteStaticPrice'],
        'counters':['listCounters','createCounter','updateCounter','deleteCounter'],
        'traffic-queues':['listTrafficQueues','createTrafficQueue','updateTrafficQueue','deleteTrafficQueue'],
        'bandwidth-rules':['listBandwidthRules','createBandwidthRule','updateBandwidthRule','deleteBandwidthRule']
      };
      let extra=path.match(/^\/api\/(reseller-services|static-ips|static-prices|counters|traffic-queues|bandwidth-rules)(?:\/([^/]+))?$/);
      if(extra){
        const methods=extended[extra[1]],id=extra[2]?decodeURIComponent(extra[2]):null;
        if(id==='usage' && req.method==='GET' && ['counters','traffic-queues'].includes(extra[1]))return json(res,200,{data:service[extra[1]==='counters'?'listCounterUsage':'listTrafficQueueUsage'](actor,Object.fromEntries(url.searchParams))});
        if(!id && req.method==='GET')return json(res,200,{data:service[methods[0]](actor)});
        if(!id && req.method==='POST')return json(res,201,{data:service[methods[1]](actor,await body(req))});
        if(id && req.method==='PATCH')return json(res,200,{data:service[methods[2]](actor,id,await body(req))});
        if(id && req.method==='DELETE')return json(res,200,{data:service[methods[3]](actor,id)});
      }
      extra=path.match(/^\/api\/static-ips\/([^/]+)\/(assign|renew|release)$/);
      if(extra && req.method==='POST')return json(res,200,{data:service[{assign:'assignStaticIp',renew:'renewStaticIp',release:'releaseStaticIp'}[extra[2]]](actor,decodeURIComponent(extra[1]),await body(req))});
      extra=path.match(/^\/api\/plans\/([^/]+)\/extras$/);
      if(extra && req.method==='GET')return json(res,200,{data:service.getPlanExtras(actor,decodeURIComponent(extra[1]))});
      if(extra && req.method==='PATCH')return json(res,200,{data:service.updatePlanExtras(actor,decodeURIComponent(extra[1]),await body(req))});
      const lists={'/api/subscribers':'displaySubscribers','/api/plans':'listPlans','/api/resellers':'listResellers','/api/invoices':'listInvoices','/api/bypasses':'listBypasses','/api/sessions':'listSessions','/api/nas':'listNas'};
      if(path==='/api/subscribers'&&req.method==='GET')return await directoryJson(req,res,service.displaySubscribers(actor));
      if(lists[path] && req.method==='GET'){if(['/api/nas','/api/resellers'].includes(path))admin(path==='/api/nas'?'manage_nas':actor.navigation_permissions?.includes('manage_reseller_services')?'manage_reseller_services':'manage_resellers');return json(res,200,{data:service[lists[path]](actor)});}
      const creates={'/api/subscribers':'createSubscriber','/api/plans':'createPlan','/api/resellers':'createReseller','/api/invoices':'createInvoice','/api/bypasses':'createBypass','/api/nas':'createNas'};
      if(creates[path] && req.method==='POST')return json(res,201,{data:service[creates[path]](actor,await body(req))});
      const nasEdit=path.match(/^\/api\/nas\/([^/]+)$/);
      if(nasEdit && req.method==='PATCH'){admin('manage_nas');return json(res,200,{data:service.updateNas(actor,decodeURIComponent(nasEdit[1]),await body(req))});}
      let match=path.match(/^\/api\/(subscribers|plans)\/([^/]+)$/);
      if(match && req.method==='PATCH')return json(res,200,{data:service[match[1]==='subscribers'?'updateSubscriber':'updatePlan'](actor,decodeURIComponent(match[2]),await body(req))});
      match=path.match(/^\/api\/invoices\/([^/]+)\/payments$/);
      if(match && req.method==='POST')return json(res,200,{data:service.recordPayment(actor,decodeURIComponent(match[1]),await body(req))});
      match=path.match(/^\/api\/bypasses\/([^/]+)$/);
      if(match && req.method==='DELETE')return json(res,200,{data:service.deleteBypass(actor,decodeURIComponent(match[1]))??{ok:true}});
      throw fail(404,'API route not found.');
      });
    }
    if(req.method!=='GET' && req.method!=='HEAD')throw fail(405,'Use GET for this page.');
    let relative=decodeURIComponent(path);
    if(relative.includes('\0')||relative.includes('\\'))throw fail(400,'Invalid path.');
    if(relative==='/')relative='/index.html';
    const file=resolve(root,'.'+relative);
    const stat=file.startsWith(root+sep)&&statSync(file,{throwIfNoEntry:false});
    if(!stat||!stat.isFile()){
      headers(res);res.writeHead(404,{'Content-Type':'text/html; charset=utf-8'});
      return res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Page not found · Nexus RADIUS</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/styles.css"></head><body><main class="boot" id="main"><span class="brand-mark" aria-hidden="true">N</span><h1 class="heading-4">Page not found</h1><p class="muted">Return to your network workspace.</p><a class="btn primary" href="/">Open Nexus RADIUS</a></main></body></html>');
    }
    const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.ico':'image/x-icon'}[extname(file)];
    if(!mime)throw fail(404,'Page not found.');
    const type=mime+(mime.startsWith('text/')?'; charset=utf-8':'');
    if(['text/javascript','text/css','image/svg+xml','font/woff2'].includes(mime))return await sendAsset(req,res,file,stat,type);
    headers(res);res.writeHead(200,{'Content-Type':type});
    if(req.method==='HEAD')return res.end();
    res.end(file===resolve(root,'index.html')?dashboardHtml(service.db,readFileSync(file,'utf8')):readFileSync(file));
  }catch(error){
    const status=error instanceof URIError?400:Number.isInteger(error.status)&&error.status>=400&&error.status<=599?error.status:500;
    if(status>=500)console.error('Web request failed:',error.stack);
    if(!res.headersSent){const payload={error:status>=500?'The request failed. Check the service log.':error.message};if(status<500&&typeof error.plan_id==='string'&&error.plan_id.length<=128)payload.plan_id=error.plan_id;if(status<500&&typeof error.field==='string'&&/^[A-Za-z0-9_.\[\]-]{1,160}$/.test(error.field))payload.field=error.field;if(status<500&&typeof error.code==='string'&&/^[A-Z_]{1,64}$/.test(error.code))payload.code=error.code;if(status<500&&Number.isSafeInteger(error.retry_after)&&error.retry_after>0)payload.retry_after=error.retry_after;json(res,status,payload);}else res.end();
  }
};
const internal=http.createServer(async(req,res)=>{
  try{
    const auth=req.headers.authorization||'';
    if(!constantEqual(auth,`Bearer ${radiusToken}`)){service.logRadiusOperationalEvent('RADIUS_HTTP_UNAUTHORIZED',{source:'node_service',http_status:401});throw fail(401,'Unauthorized.');}
    if(req.url==='/internal/radius/clients'){
      if(req.method!=='GET')throw fail(405,'Use GET for the client snapshot.');
      if(req.headers['transfer-encoding'] || req.headers['content-length'] && req.headers['content-length']!=='0')throw fail(400,'A body is not allowed.');
      return json(res,200,{revision:service.nasConfigurationRevision(),clients:service.radiusClients().map(({ip,secret})=>({ip,secret}))});
    }
    if(req.method!=='POST')throw fail(405,'Use POST.');
    if(req.url==='/internal/radius/post-auth'){service.recordRadiusPostAuth(await body(req,4096));res.writeHead(204);return res.end();}
    const data=await body(req);
    if(req.url==='/internal/radius/authorize')return json(res,200,service.authorize(data));
    if(req.url==='/internal/radius/accounting'){service.accounting(data);res.writeHead(204);return res.end();}
    throw fail(404,'Endpoint not found.');
  }catch(error){const status=error.status||500;if([400,404,405,413,415].includes(status))service.logRadiusOperationalEvent('RADIUS_HTTP_BAD_REQUEST',{source:'node_service',http_status:status});if(status>=500)console.error('RADIUS policy request failed:',error.message);json(res,status,{error:status>=500?'Policy backend failed.':error.message});}
});
const web=tls?https.createServer({cert:readFileSync(env.TLS_CERT_PATH),key:readFileSync(env.TLS_KEY_PATH),minVersion:'TLSv1.2'},webHandler):http.createServer(webHandler);
for(const server of [web,internal]){server.requestTimeout=server===web?120000:15000;server.headersTimeout=10000;server.maxHeadersCount=64;server.on('error',err=>{service.logRadiusOperationalEvent('LISTENER_FAILED',{source:'node_service'});console.error('Listener failed:',err.message);process.exitCode=1;shutdown();});}
// Do not expose a ready server until the single NetFlow receiver has bound.
const flowOptions={writerSignal,
  dbPath:env.DATABASE_PATH||resolve('data/nexus.sqlite'),timezone:env.TIMEZONE||'Asia/Beirut',
  host:env.NETFLOW_BIND_ADDRESS||'0.0.0.0',port:flowPort,collector,
  onReconcile:ids=>service.reconcile(ids),
  onEvent:(code,address)=>service.logRadiusOperationalEvent(code,{source:'netflow_collector'},address),
  onFailure:recoverCollector
};
let retryTimer,starting;
async function openCollector(){
  starting=startFlowWorker(flowOptions);
  const receiver=await starting;
  collector.last_error=null;
  console.log(`NetFlow/IPFIX collector on UDP ${receiver.address.port}`);
}
function recoverCollector(error){
  if(closing)return;
  collector.last_error='NetFlow worker stopped. Retrying.';
  service.logRadiusOperationalEvent('FLOW_SOCKET_FAILED',{source:'netflow_collector'});
  console.error('NetFlow worker stopped:',error.code||error.name);
  retryTimer=setTimeout(()=>{if(!closing)openCollector().catch(recoverCollector);},3000);
}
try{await openCollector();}
catch(error){
  service.logRadiusOperationalEvent('FLOW_SOCKET_FAILED',{source:'netflow_collector'});
  throw error;
}
const checkpoints=demo?null:startCheckpoints(databasePath,{replayCleanup:true});
const dispatcher=createPolicyDispatcher(service,{stopped:()=>closing||demo});
const tick=()=>dispatcher.tick().catch(error=>{
  if(!closing)service.logRadiusOperationalEvent('POLICY_RECONCILE_FAILED',{source:'node_service'});
  console.error('Policy reconciliation failed:',error.message);
});
const timer=setInterval(tick,DISPATCH_INTERVAL_MS);timer.unref();
function shutdown(){
  if(closing)return;closing=true;service.logRadiusOperationalEvent('SERVICE_STOPPING',{source:'node_service'});clearInterval(timer);service.stopReferenceMaintenance();
  secureBackups.stop();
  presenceUntil=0;clearTimeout(presenceTimer);
  liveTrafficClient?.close();
  clearTimeout(retryTimer);
  web.close();internal.close();
  // Keep the database open until ingestion and the last policy notification finish.
  const watchdog=setTimeout(()=>process.exit(1),15000);
  (async()=>{
    try{await (await starting).close();}
    catch{console.error('NetFlow collector did not drain cleanly');process.exitCode=1;}
    while(dispatcher.busy)await new Promise(resolve=>setTimeout(resolve,50));
    await dashboard?.close();
    await checkpoints?.close();
    await service.close();
    clearTimeout(watchdog);
    process.exit(process.exitCode||0);
  })();
}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
internal.listen(internalPort,internalBind,()=>console.log(`RADIUS policy backend on ${internalBind}:${internalPort}`));
web.listen(port,bind,()=>{service.logRadiusOperationalEvent('SERVICE_STARTED',{source:'node_service'});console.log(`Nexus RADIUS listening on ${tls?'https':'http'}://${bind}:${port}${demo?' (demonstration data)':''}`);service.startReferenceMaintenance();tick();});
