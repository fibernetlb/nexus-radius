import { expiredPoolCIDR, expiredPoolSettingPrefix, normalizeExpiredPoolCIDR } from './expired-pool.mjs';
import { localAdmission } from './accounting-recovery.mjs';

// API connection credentials share the existing encrypted private settings store.
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const NATIVE = ['name','ip','exporter_ip','coa_port','rate_profile','secret'];
const META = ['type','api_user','api_password','api_port','counters_enabled','accounting_method','ping_via_api','expired_pool_cidr'];
const DEFAULTS = Object.freeze({type:null,api_user:'',api_port:8728,counters_enabled:true,ping_via_api:false});
const CAPABILITIES = Object.freeze({nas_settings:true,secret_reveal:true,safe_delete:true,netflow:true,ip_accounting:false,remote_api:false,ping_via_api:false,device_telemetry:false,counters_toggle:true});
const failDefault = (status,message) => { throw Object.assign(new Error(message),{status}); };

export function createReferenceNases(ctx) {
  const {db,service,box,tx,audit,fail=failDefault}=ctx;
  const get=ctx.get||((sql,...args)=>db.prepare(sql).get(...args));
  const all=ctx.all||((sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})));
  const run=ctx.run||((sql,...args)=>db.prepare(sql).run(...args));
  const now=ctx.now||(()=>Date.now());
  const iso=value=>new Date(value??now()).toISOString();
  const collectorPort=ctx.flowCollectorPort??2055;
  if(!Number.isSafeInteger(collectorPort)||collectorPort<1||collectorPort>65535)throw new TypeError('Invalid flow collector port');
  function object(value,allowed) {
    if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.keys(value).some(key=>!allowed.includes(key)))fail(400,'Unsupported NAS field');
  }
  function admin(actor,key='manage_nas') {
    if(!actor||typeof actor.id!=='string')fail(401,'Sign in to continue');
    const stored=get('SELECT id,role,reseller_id,email,name,status FROM operators WHERE id=?',actor.id);
    if(!stored||stored.status!=='active')fail(401,'This account is disabled or no longer available');
    if((stored.role!=='admin'&&!ctx.hasGrant?.(stored,key)&&!(key==='read'&&(ctx.hasGrant?.(stored,'manage_nas')||ctx.hasGrant?.(stored,'view_nas_credentials'))))||actor.read_only===true||get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',stored.id))fail(403,'Administrator access is required');
    return stored;
  }
  function identifier(value) {if(typeof value!=='string'||!ID.test(value))fail(400,'Invalid access server identifier');return value;}
  function integer(value,label,min,max) {if(!Number.isSafeInteger(value)||value<min||value>max)fail(400,`${label} must be an integer between ${min} and ${max}`);return value;}
  function printable(value,label,max=120) {if(typeof value!=='string'||value.length>max||/[\u0000-\u001f\u007f]/.test(value))fail(400,`${label} must contain at most ${max} printable characters`);return value.trim();}
  function unsupported(data) {
    if(data.accounting_method!==undefined&&data.accounting_method!=='netflow'){
      if(data.accounting_method==='ip-accounting')fail(501,'IP Accounting is not supported; the installed collector accepts NetFlow v5, v7, v9 and IPFIX');
      fail(400,'Choose NetFlow accounting');
    }
    if(data.ping_via_api!==undefined){if(typeof data.ping_via_api!=='boolean')fail(400,'Ping through API must be a boolean');if(data.ping_via_api&&!ctx.liveTrafficClient?.snapshot().configured)fail(501,'Ping through API requires the installed NAS API connector');}
  }
  function metadata(id) {
    const row=get('SELECT * FROM reference_settings WHERE section=?','nas:'+identifier(id));
    if(!row)return {values:{...DEFAULTS},secrets:{},revision:0,updated_at:null};
    let values,secrets;
    try{values=JSON.parse(row.payload_json);secrets=JSON.parse(row.secrets_json);}catch{fail(500,'The saved NAS metadata could not be read');}
    if(!values||Array.isArray(values)||Object.keys(values).some(key=>!Object.hasOwn(DEFAULTS,key))||!secrets||Array.isArray(secrets)||Object.keys(secrets).some(key=>key!=='api_password')||
       ![null,'mikrotik','linux'].includes(values.type??null)||typeof values.api_user!=='string'||values.api_user.length>120||/[\u0000-\u001f\u007f]/.test(values.api_user)||
       !Number.isSafeInteger(values.api_port)||values.api_port<1||values.api_port>65535||typeof values.counters_enabled!=='boolean'||values.ping_via_api!==undefined&&typeof values.ping_via_api!=='boolean'||
       !Number.isSafeInteger(row.revision)||row.revision<1||secrets.api_password!==undefined&&(typeof secrets.api_password!=='string'||secrets.api_password.length>2048))fail(500,'The saved NAS metadata is invalid');
    return {values:{...DEFAULTS,...values},secrets,revision:row.revision,updated_at:row.updated_at};
  }
  function editableMetadata(id) {
    return {...metadata(id),expired_pool_cidr:expiredPoolCIDR(get,id)};
  }
  function normalized(data,before,creating=false) {
    unsupported(data);
    const values={...before.values},secrets={...before.secrets};
    if(creating&&data.type===undefined)fail(400,'Choose MikroTik or Linux for the new NAS');
    if(data.type!==undefined){if(![null,'mikrotik','linux'].includes(data.type)||creating&&data.type===null)fail(400,'Choose MikroTik or Linux');values.type=data.type;}
    if(data.api_user!==undefined)values.api_user=printable(data.api_user,'API user');
    if(data.api_port!==undefined)values.api_port=integer(data.api_port,'API port',1,65535);
    if(data.counters_enabled!==undefined){if(typeof data.counters_enabled!=='boolean')fail(400,'Counters must be enabled or disabled');values.counters_enabled=data.counters_enabled;}
    if(data.ping_via_api!==undefined)values.ping_via_api=data.ping_via_api;
    if(data.api_password!==undefined){
      if(typeof data.api_password!=='string'||data.api_password.length>256||/[\u0000-\u001f\u007f]/.test(data.api_password))fail(400,'API password must contain at most 256 printable characters');
      if(data.api_password!=='')secrets.api_password=box.encrypt(data.api_password);
    }
    let expired_pool_cidr=before.expired_pool_cidr;
    if(data.expired_pool_cidr!==undefined){
      try{expired_pool_cidr=normalizeExpiredPoolCIDR(data.expired_pool_cidr);}catch{fail(400,'Enter an IPv4 CIDR with a prefix from 1 to 32, or leave it blank');}
    }
    return {values,secrets,expired_pool_cidr};
  }
  function expect(data,before,native) {
    if(data.metadata_revision===undefined||data.revision===undefined)fail(428,'Reload the NAS settings before saving; both revisions are required');
    integer(data.metadata_revision,'NAS metadata revision',0,Number.MAX_SAFE_INTEGER-1);
    if(typeof data.revision!=='string'||!HASH.test(data.revision))fail(400,'The NAS settings revision is invalid; reload before saving');
    if(data.metadata_revision!==before.revision||data.revision!==native.revision)fail(409,'Reload the NAS settings before saving; another edit changed this access server');
  }
  function persist(id,before,next,actor) {
    const revision=before.revision+1,updatedAt=iso();
    run('INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(section) DO UPDATE SET payload_json=excluded.payload_json,secrets_json=excluded.secrets_json,revision=excluded.revision,updated_at=excluded.updated_at',
      'nas:'+id,JSON.stringify(next.values),JSON.stringify(next.secrets),revision,updatedAt);
    if(next.expired_pool_cidr!==before.expired_pool_cidr){
      const section=expiredPoolSettingPrefix+id;
      if(next.expired_pool_cidr){
        run(`INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at) VALUES(?,?,'{}',?,?)
          ON CONFLICT(section) DO UPDATE SET payload_json=excluded.payload_json,revision=excluded.revision,updated_at=excluded.updated_at`,
          section,JSON.stringify({expired_pool_cidr:next.expired_pool_cidr}),revision,updatedAt);
      }else{
        run('DELETE FROM reference_settings WHERE section=?',section);
      }
    }
    audit(actor,'Reference NAS settings updated',id);
    ctx.nasApiChanged?.(id);
  }
  function native(actor,id) {const row=service.listNas(actor).find(row=>row.id===id);if(!row)fail(404,'Access server not found');return row;}
  function stats() {
    const at=now(),threshold=iso(at-180000),stamp=iso(at);
    const online=`s.ended_at IS NULL AND s.last_seen>? AND s.last_seen<=? AND ${localAdmission('s')}`;
    return new Map(all(`SELECT n.id,
      COALESCE(SUM(CASE WHEN ${online} THEN 1 ELSE 0 END),0) online_sessions,
      COUNT(DISTINCT CASE WHEN ${online} THEN s.subscriber_id END) online_users,
      MAX(s.last_seen) last_accounting_at,COUNT(s.id) accounting_records,
      COALESCE(MAX(a.present),0) authentication_history
      FROM nas n LEFT JOIN sessions s ON s.nas_id=n.id
      LEFT JOIN (SELECT nas_id,1 present FROM reference_auth_reply_events GROUP BY nas_id) a ON a.nas_id=n.id
      WHERE n.deleted_at IS NULL GROUP BY n.id`,threshold,stamp,threshold,stamp).map(row=>[row.id,row]));
  }
  function safe(row,before,activity) {
    const history=activity||{online_sessions:0,online_users:0,last_accounting_at:null,accounting_records:0,authentication_history:0};
    return {...row,...before.values,metadata_revision:before.revision,metadata_updated_at:before.updated_at,expired_pool_cidr:before.expired_pool_cidr,
      has_secret:true,has_api_password:Boolean(before.secrets.api_password),accounting_method:'netflow',ping_via_api:before.values.ping_via_api===true,
      online_sessions:history.online_sessions,online_users:history.online_users,last_accounting_at:history.last_accounting_at,
      has_accounting_history:history.accounting_records>0,has_authentication_history:Boolean(history.authentication_history),can_delete:true};
  }
  function detail(actor,id) {actor=admin(actor,'read');id=identifier(id);return safe(native(actor,id),editableMetadata(id),stats().get(id));}
  function list(actor,query={}) {
    actor=admin(actor,'read');object(query,[]);
    const activity=stats(),items=service.listNas(actor).map(row=>safe(row,editableMetadata(row.id),activity.get(row.id)));
    if(items.length>10000)fail(409,'The NAS directory exceeds the supported display bound');
    return {items,summary:{nases:items.length,online_sessions:items.reduce((sum,row)=>sum+row.online_sessions,0),mikrotik:items.filter(row=>row.type==='mikrotik').length,linux:items.filter(row=>row.type==='linux').length,unknown:items.filter(row=>row.type===null).length,counters_on:items.filter(row=>row.counters_enabled).length},
      generated_at:iso(),definitions:{online_freshness_seconds:180,online_sessions:'Open sessions accepted by this RADIUS with accounting in the last 180 seconds. A subscriber can have multiple sessions.',counters:'When disabled, future attributed flows are measured as quota bypass and service counters pause. Queue and hourly measurements continue; existing usage is retained.',type:'Operator-specified device category; it does not select or change a shaper profile.',api:ctx.liveTrafficClient?.snapshot().configured?'API user, encrypted password and port are used by the restricted NAS connection for live counters and scoped diagnostics.':'API credentials are encrypted. Install the restricted NAS connector before using remote operations.'},
      capabilities:{...CAPABILITIES,...(ctx.liveTrafficClient?.snapshot().configured?{remote_api:true,ping_via_api:true,device_telemetry:true}:{})},collector:{transport:'udp',port:collectorPort,versions:[5,7,9,'IPFIX'],target:null,help:'Use the address of this RADIUS server reachable from the exporter. Configure the exporter on the NAS separately.'}};
  }
  function create(actor,data) {
    object(data,[...NATIVE,...META]);
    return tx(()=>{actor=admin(actor);const before={values:{...DEFAULTS},secrets:{},revision:0,expired_pool_cidr:''},next=normalized(data,before,true),payload=Object.fromEntries(NATIVE.filter(key=>Object.hasOwn(data,key)).map(key=>[key,data[key]]));
      const saved=service.createNas(actor,payload);persist(saved.id,before,next,actor);return {nas:detail(actor,saved.id),sync_required:true};});
  }
  function update(actor,id,data) {
    object(data,[...NATIVE,...META,'revision','metadata_revision']);id=identifier(id);
    return tx(()=>{actor=admin(actor);const row=native(actor,id),before=editableMetadata(id);expect(data,before,row);const next=normalized(data,before),previousConfig=service.nasConfigurationRevision();
      const payload=Object.fromEntries([...NATIVE,'revision'].filter(key=>Object.hasOwn(data,key)).map(key=>[key,data[key]]));
      service.updateNas(actor,id,payload);persist(id,before,next,actor);return {nas:detail(actor,id),sync_required:service.nasConfigurationRevision()!==previousConfig};});
  }
  function remove(actor,id,data) {
    object(data,['confirm_name','revision','metadata_revision']);id=identifier(id);
    return tx(()=>{actor=admin(actor);const row=native(actor,id),before=metadata(id);expect(data,before,row);
      if(typeof data.confirm_name!=='string'||data.confirm_name!==row.name)fail(400,'Enter the exact NAS name to confirm deletion');
      run('UPDATE nas SET deleted_at=? WHERE id=?',iso(),id);ctx.nasApiChanged?.(id);audit(actor,'NAS removed',`${row.name} (${row.ip}); history retained`);return {id,sync_required:true,history_retained:true};});
  }
  function reveal(actor,id,data) {
    object(data,['field']);id=identifier(id);
    if(!['secret','api_password'].includes(data.field))fail(400,'Choose the RADIUS secret or API password');
    return tx(()=>{actor=admin(actor,'view_nas_credentials');native(actor,id);const encrypted=data.field==='secret'?get('SELECT secret FROM nas WHERE id=?',id).secret:metadata(id).secrets.api_password;
      if(!encrypted)fail(404,'No API password is configured for this NAS');
      const value=box.decrypt(encrypted);if(typeof value!=='string'||value.length>256)fail(500,'The saved NAS credential could not be read');audit(actor,'NAS credential revealed',`${id}: ${data.field}`);return {field:data.field,value};});
  }
  return {
    list,detail,create,update,remove,reveal,
    trafficConnection(host){
      const rows=all('SELECT id,ip FROM nas WHERE ip=? AND deleted_at IS NULL',host);
      if(rows.length!==1)return null;
      const row=rows[0],saved=metadata(row.id);
      if(saved.values.type!=='linux'||!saved.values.api_user||!saved.secrets.api_password)return null;
      const password=box.decrypt(saved.secrets.api_password);
      if(typeof password!=='string'||!password||password.length>256)return null;
      return{username:saved.values.api_user,password,port:saved.values.api_port,revision:row.id+':'+saved.revision};
    },
    countersEnabled:id=>metadata(id).values.counters_enabled,
    handle({actor,method,path,body={},query={}}) {
      if(path!=='/nases'&&!path.startsWith('/nases/'))return undefined;
      actor=admin(actor,'read');object(query,[]);
      if(path==='/nases'){
        if(method==='GET')return {data:list(actor,query)};
        if(method==='POST')return {data:create(actor,body),status:201};
        fail(405,'Use GET or POST for the NAS directory');
      }
      const match=path.match(/^\/nases\/([A-Za-z0-9_-]{1,128})(?:\/(reveal))?$/);if(!match)return undefined;
      const id=match[1];
      if(match[2]){if(method!=='POST')fail(405,'Use POST to deliberately reveal a NAS credential');return {data:reveal(actor,id,body)};}
      if(method==='GET')return {data:detail(actor,id)};
      if(method==='PATCH')return {data:update(actor,id,body)};
      if(method==='DELETE')return {data:remove(actor,id,body)};
      fail(405,'Use GET, PATCH or DELETE for this access server');
    }
  };
}
