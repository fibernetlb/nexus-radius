import {localAdmission} from './accounting-recovery.mjs';
import { addDirections, directionColumns, addDirectionValues, withDirections } from './flow-directions.mjs';
import {indexLiveTraffic,summarizeNasTraffic} from './live-traffic.mjs';
import {quotaDisplay} from './quota-display.mjs';
const HOUR=3600000,DAY=86400000,MAX=Number.MAX_SAFE_INTEGER;
const failDefault=(status,message)=>{throw Object.assign(new Error(message),{status});};
export const TRAFFIC_FRESH_SECONDS=180;
// Display only. Use the most recent accepted session's own accounting
// timestamp, independently of traffic samples and of the browser clock.
export function uptimeSnapshot(session,at){
 const seen=Date.parse(session?.last_seen),age=at-seen;
 const window=TRAFFIC_FRESH_SECONDS*1000;
 if(!Number.isSafeInteger(age)||age<0||age>=window)return {uptime_seconds:0,uptime_valid_for_ms:0};
 const reported=session.session_time;
 let seconds;
 if(Number.isSafeInteger(reported)&&reported>0&&reported<=315360000){
  seconds=reported+Math.floor(age/1000);
 }else{
  // Missing Acct-Session-Time is stored as zero. Never project from
  // a future or invalid start, or from a previous subscriber session.
  const start=Date.parse(session.started_at);
  const reliable=Number.isFinite(start)&&start<=seen&&seen-start<=315360000000;
  seconds=Math.floor((at-(reliable?start:seen))/1000);
 }
 return {uptime_seconds:seconds,uptime_valid_for_ms:window-age};
}
const READER_STATES=new Set(['credentials_required','disabled','connecting','live','stale','nas_disabled','unreachable','authentication_failed','protocol_error','configuration_error']);
export function summarizeAccountingIntervals(sessions,at,{allowed=true}={}){
 const traffic={source:'radius_accounting_interval',status:allowed?'offline':'restricted',complete:false,observed_at:null,active_sessions:sessions.length,measured_sessions:allowed?0:null,interval_seconds_min:null,interval_seconds_max:null,freshness_seconds:TRAFFIC_FRESH_SECONDS};
 const unknown=()=>({download_bps:null,upload_bps:null,traffic});
 if(!allowed||sessions.length===0)return unknown();
 let upload=0,download=0,oldest=null,min=null,max=null;
 for(const row of sessions){
  const observed=Date.parse(row.rate_observed_at),elapsed=row.rate_elapsed_seconds,up=row.rate_upload_bps,down=row.rate_download_bps;
  if(!Number.isFinite(observed)||new Date(observed).toISOString()!==row.rate_observed_at||observed>at||observed<=at-TRAFFIC_FRESH_SECONDS*1000||!Number.isFinite(elapsed)||elapsed<=0||elapsed>TRAFFIC_FRESH_SECONDS||row.rate_counter_reset!==0||![up,down].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=MAX))continue;
  traffic.measured_sessions++;upload+=up;download+=down;oldest=oldest===null||observed<oldest?observed:oldest;min=min===null?elapsed:Math.min(min,elapsed);max=max===null?elapsed:Math.max(max,elapsed);
 }
 traffic.observed_at=oldest===null?null:new Date(oldest).toISOString();traffic.interval_seconds_min=min;traffic.interval_seconds_max=max;
 traffic.complete=traffic.measured_sessions===sessions.length&&upload<=MAX&&download<=MAX;
 traffic.status=traffic.complete?'measured':traffic.measured_sessions>0?'partial':'unavailable';
 return traffic.complete?{download_bps:download,upload_bps:upload,traffic}:unknown();
}
export const REFERENCE_TELEMETRY_SCHEMA=`
CREATE TABLE reference_accounting_samples(
 id INTEGER PRIMARY KEY AUTOINCREMENT,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),session_id TEXT NOT NULL REFERENCES sessions(id),
 observed_at TEXT NOT NULL,input_bytes INTEGER NOT NULL CHECK(input_bytes BETWEEN 0 AND 9007199254740991),output_bytes INTEGER NOT NULL CHECK(output_bytes BETWEEN 0 AND 9007199254740991),
 session_time INTEGER NOT NULL CHECK(session_time>=0),elapsed_seconds REAL,upload_bps REAL,download_bps REAL,counter_reset INTEGER NOT NULL CHECK(counter_reset IN (0,1)),
 UNIQUE(session_id,observed_at)
);
CREATE INDEX reference_accounting_samples_subscriber ON reference_accounting_samples(subscriber_id,id);
CREATE INDEX reference_accounting_samples_session ON reference_accounting_samples(session_id,id);
CREATE TABLE reference_hourly_usage(
 id INTEGER PRIMARY KEY AUTOINCREMENT,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),hour_utc TEXT NOT NULL,
 chargeable_bytes INTEGER NOT NULL CHECK(typeof(chargeable_bytes)='integer' AND chargeable_bytes BETWEEN 0 AND 9007199254740991),
 bypass_bytes INTEGER NOT NULL CHECK(typeof(bypass_bytes)='integer' AND bypass_bytes BETWEEN 0 AND 9007199254740991),
 dimensions_json TEXT NOT NULL CHECK(json_valid(dimensions_json)),updated_at TEXT NOT NULL,UNIQUE(subscriber_id,hour_utc)
);
CREATE INDEX reference_hourly_usage_expiry ON reference_hourly_usage(hour_utc,id);
CREATE TABLE reference_daily_snapshots(
 policy_day TEXT PRIMARY KEY,timezone TEXT NOT NULL,captured_at TEXT NOT NULL,captured_by TEXT NOT NULL REFERENCES operators(id),
 groups_json TEXT NOT NULL CHECK(json_valid(groups_json)),total_users INTEGER NOT NULL CHECK(total_users>=0)
);
`;

// Speed is measured from accepted RADIUS accounting intervals. Each row is
// an actual interval average assigned to its observation bucket; missing
// intervals are not spread across time or synthesized as zeroes.
export const REFERENCE_SPEED_HISTORY_SCHEMA=`
CREATE TABLE reference_speed_buckets(
 session_id TEXT NOT NULL REFERENCES sessions(id),subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
 bucket_seconds INTEGER NOT NULL CHECK(bucket_seconds IN (300,1800,7200,86400)),bucket_start INTEGER NOT NULL CHECK(bucket_start>=0),
 download_bps_seconds REAL NOT NULL CHECK(download_bps_seconds>=0),upload_bps_seconds REAL NOT NULL CHECK(upload_bps_seconds>=0),
 measured_seconds REAL NOT NULL CHECK(measured_seconds>0),samples INTEGER NOT NULL CHECK(samples>0),updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id,bucket_seconds,bucket_start)
);
CREATE INDEX reference_speed_buckets_subscriber ON reference_speed_buckets(subscriber_id,bucket_seconds,bucket_start);
`;

export function createReferenceTelemetry(ctx){
 const{db,service,check,tx,audit,fail=failDefault}=ctx;
 const get=ctx.get||((sql,...args)=>db.prepare(sql).get(...args));
 const all=ctx.all||((sql,...args)=>db.prepare(sql).all(...args).map(row=>({...row})));
 const run=ctx.run||((sql,...args)=>db.prepare(sql).run(...args));
 const now=ctx.now||(()=>Date.now());
 let speedBucketWrite;
 const limits=Object.freeze({accounting_samples_per_subscriber:120,live_session_listing:20,hourly_buckets_per_subscriber:744,hourly_dimensions_per_bucket:32,hourly_retention_days:31,snapshot_max_retention_days:366,snapshot_max_groups:10000,snapshot_max_json_bytes:2097152,report_max_rows:10000,poll_min_interval_seconds:10,cleanup_batch_rows:10000});
 function object(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).some(key=>!allowed.includes(key)))fail(400,'Unsupported telemetry field');}
 function id(value){if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value))fail(400,'Invalid telemetry identifier');return value;}
 function integer(value,label){if(!Number.isSafeInteger(value)||value<0)fail(400,`${label} must be a nonnegative safe integer`);return value;}
 function storedInteger(value,label){if(typeof value!=='string'||!/^\d+$/.test(value))fail(400,`${label} is invalid`);return integer(Number(value),label);}
 function clock(value=now()){if(!Number.isSafeInteger(value)||value<0||value>8640000000000000)fail(400,'Invalid telemetry timestamp');return value;}
 function timestamp(value){if(typeof value==='number')return clock(value);if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(value))fail(400,'Telemetry timestamp must be ISO UTC or epoch milliseconds');const parsed=Date.parse(value);if(!Number.isFinite(parsed)||new Date(parsed).toISOString().slice(0,10)!==value.slice(0,10))fail(400,'Invalid telemetry timestamp');return clock(parsed);}
 function day(value){if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)fail(400,'Use a valid policy date YYYY-MM-DD');return value;}
 function utcHour(value){return new Date(Math.floor(value/HOUR)*HOUR).toISOString();}
 function requireTransaction(){if(db.isTransaction!==true)fail(500,'Telemetry ingestion must share the accepted accounting or flow transaction');}
 function add(a,b){const next=a+b;if(!Number.isSafeInteger(next)||next<0)fail(400,'Hourly usage exceeds safe integer capacity');return next;}
 function zone(){const value=get('SELECT daily_reset_timezone FROM billing_settings WHERE id=1')?.daily_reset_timezone||ctx.timezone||'UTC';try{return new Intl.DateTimeFormat('en',{timeZone:value}).resolvedOptions().timeZone;}catch{fail(500,'The configured policy timezone is invalid');}}
 function localParts(at,timeZone=zone()){const fields=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(at)).filter(part=>part.type!=='literal').map(part=>[part.type,part.value]));return{day:`${fields.year}-${fields.month}-${fields.day}`,seconds:Number(fields.hour)*3600+Number(fields.minute)*60+Number(fields.second)};}
 function settings(){const row=get("SELECT payload_json FROM reference_settings WHERE section='online-users-log'");let values={enabled:false,snapshot_time:'21:00',retention_days:0};try{if(row)values={...values,...JSON.parse(row.payload_json)};}catch{fail(500,'Online snapshot settings are invalid');}if(typeof values.enabled!=='boolean'||typeof values.snapshot_time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(values.snapshot_time)||!Number.isSafeInteger(values.retention_days)||values.retention_days<0||values.retention_days>36500)fail(500,'Online snapshot settings are invalid');const requested=values.retention_days,effective=Math.min(requested||366,366),parts=values.snapshot_time.split(':').map(Number);return{enabled:values.enabled,snapshot_time:values.snapshot_time,seconds:parts[0]*3600+parts[1]*60+(parts[2]||0),retention_requested_days:requested,effective_retention_days:effective,retention_capped:requested===0||requested>366,timezone:zone(),source_zero_retention_capped:true};}
 function watchSelection(query){
  object(query,['watch']);
  if(!Object.hasOwn(query,'watch'))return null; // Legacy clients request measurements for every visible user.
  if(typeof query.watch!=='string'||query.watch.length>6000)fail(400,'Invalid traffic watch list');
  if(query.watch==='')return new Set();
  const ids=query.watch.split(',');
  if(ids.length>100)fail(400,'Select at most 100 users for live traffic');
  const selected=new Set(ids.map(id));
  if(selected.size!==ids.length)fail(400,'Select each user only once');
  return selected;
 }
 // Directory reads may also use verified live local ownership.
 // Counter samples alone cannot establish local ownership or
 // authorize policy changes.
 function currentTraffic(actor,value=now(),subscriberId=null,{watch=null,directory=false,membershipOnly=false}={}){
  // Internal directory/dashboard callers already have their own view gate.
  // Reproject stored identity only; the polling route adds its view_users gate.
  const at=clock(value),projected=typeof ctx.trafficActor==='function'?ctx.trafficActor(actor):currentActor(actor,'/users/online-traffic',null),current=projected??actor,allowed=Boolean(projected&&(!projected.read_only||projected.permissions.includes('view_user_graph')));
  const snapshot=ctx.liveTrafficClient?.snapshot(),live=Boolean(snapshot?.configured);
  // Keep every authorized session for membership, even when no rates are requested.
  // CASE skips the indexed sample lookup for sessions outside a partial selection.
  const readRates=!membershipOnly&&allowed&&(watch===null||watch.size>0);
  const measurements=readRates?'a.observed_at rate_observed_at,a.elapsed_seconds rate_elapsed_seconds,a.upload_bps rate_upload_bps,a.download_bps rate_download_bps,a.counter_reset rate_counter_reset':'NULL rate_observed_at,NULL rate_elapsed_seconds,NULL rate_upload_bps,NULL rate_download_bps,NULL rate_counter_reset';
  const lookup='(SELECT id FROM reference_accounting_samples WHERE session_id=t.id ORDER BY id DESC LIMIT 1)';
  const nasRates=live&&Boolean(snapshot.host);
  const latest=nasRates?'CASE WHEN n.ip<>? THEN '+lookup+' END':lookup;
  const sampleId=watch===null?latest:`CASE WHEN t.subscriber_id IN (SELECT value FROM json_each(?)) THEN ${latest} END`;
  const samples=readRates?`LEFT JOIN reference_accounting_samples a ON a.id=${sampleId} AND a.subscriber_id=t.subscriber_id`:'';
  const sampleArgs=readRates&&watch!==null?[JSON.stringify([...watch])]:[];
  if(readRates&&nasRates)sampleArgs.push(snapshot.host);
  const global=current.role==='admin'||(directory&&ctx.allUsersDirectory?.(current));
  const candidates=all(`SELECT t.subscriber_id id,t.framed_ip,t.id session_id,t.nas_id,n.ip nas_ip,t.acct_session_id,t.last_seen,t.session_time,t.started_at,s.username,${measurements},COALESCE(CASE WHEN json_extract(p.settings_json,'$.line_type') IN ('none','fiber','dsl') THEN json_extract(p.settings_json,'$.line_type') END,'none') line_type,p.archived_at IS NOT NULL archived FROM sessions t JOIN subscribers s ON s.id=t.subscriber_id JOIN nas n ON n.id=t.nas_id LEFT JOIN reference_subscriber_profiles p ON p.subscriber_id=s.id ${samples} WHERE t.ended_at IS NULL AND n.deleted_at IS NULL AND ${localAdmission()} AND t.last_seen>? AND t.last_seen<=?${global?'':' AND s.reseller_id=?'}${subscriberId===null?'':' AND s.id=?'} ORDER BY t.last_seen DESC,t.id DESC LIMIT 100001`,...sampleArgs,new Date(at-TRAFFIC_FRESH_SECONDS*1000).toISOString(),new Date(at).toISOString(),...(global?[]:[current.reseller_id]),...(subscriberId===null?[]:[subscriberId]));
  if(candidates.length>100000)fail(413,'The active session scope exceeds the supported traffic read bound');
  const proof=directory&&projected?ctx.presence?.read(snapshot,at):null;
  // A complete NAS inventory and positive local evidence can supersede a lingering
  // accounting row for a previous connection. Never change accounting itself.
  const confirmed=new Set(proof?.positive.map(r=>r.username.toLowerCase()));
  const identity=(name,sid,ip)=>JSON.stringify([name.toLowerCase(),sid,ip]);
  const inventory=confirmed.size&&snapshot.instances_ok===38
   ?new Set(snapshot.items.filter(r=>r.ip&&at>=Date.parse(r.observed_at)&&at-Date.parse(r.observed_at)<4000).map(r=>identity(r.username,r.sid,r.ip))):null;
  const rows=candidates.filter(row=>
    !(inventory&&row.nas_ip===snapshot.host&&confirmed.has(row.username.toLowerCase())&&
      !inventory.has(identity(row.username,row.acct_session_id,row.framed_ip)))&&Date.parse(row.last_seen)>at-TRAFFIC_FRESH_SECONDS*1000&&Date.parse(row.last_seen)<=at&&
    !(proof&&row.nas_ip===snapshot.host&&proof.excluded.has(JSON.stringify([row.username.toLowerCase(),row.acct_session_id,row.framed_ip]))));
  const groups=new Map();for(const row of rows){if(!groups.has(row.id))groups.set(row.id,[]);groups.get(row.id).push(row);}
  if(proof?.positive.length&&subscriberId===null){
   // Resolve each NAS session independently, including simultaneous sessions.
   const covered=new Set(rows.filter(r=>r.nas_ip===snapshot.host).map(r=>identity(r.username,r.acct_session_id,r.framed_ip)));
   const missing=proof.positive.filter(r=>!covered.has(identity(r.username,r.sid,r.ip)));
   // Limit the join to the configured NAS and the viewer's authorized subscriber scope.
   const matches=all(`WITH live AS (SELECT value->>0 username,value->>1 sid,value->>2 ip,value->>3 stamp FROM json_each(?))
     SELECT s.id,s.username,n.ip nas_ip,live.sid acct_session_id,live.ip framed_ip,live.stamp verified_at,
       t.last_seen,t.session_time,t.started_at,p.archived_at IS NOT NULL archived,
       coalesce(json_extract(p.settings_json,'$.line_type'),'none') line_type
     FROM live JOIN subscribers s ON s.username=live.username COLLATE NOCASE
       AND NOT EXISTS(SELECT 1 FROM subscribers other WHERE other.username=live.username COLLATE NOCASE AND other.id<>s.id)
     JOIN nas n ON n.ip=? AND n.deleted_at IS NULL
     LEFT JOIN reference_subscriber_profiles p ON p.subscriber_id=s.id
     LEFT JOIN sessions t ON t.nas_id=n.id AND t.acct_session_id=live.sid AND t.subscriber_id=s.id
       AND t.framed_ip=live.ip AND t.ended_at IS NULL
     WHERE p.archived_at IS NULL${global?'':' AND s.reseller_id=?'}`,
     JSON.stringify(missing.map(r=>[r.username,r.sid,r.ip,r.observed_at])),snapshot.host,...(global?[]:[current.reseller_id]));
   for(const row of matches){
    if(!['fiber','dsl'].includes(row.line_type))row.line_type='none';
    const existing=groups.get(row.id);
    if(!existing)groups.set(row.id,[row]);
    else existing.push(row);
   }
  }
  const index=readRates&&live?indexLiveTraffic(snapshot,at):new Map();
  const bySubscriber=new Map();
  for(const[id,sessions]of groups){
   if(membershipOnly){
    bySubscriber.set(id,sessions[0].verified_at?{presence_source:'verified_owner'}:{});
    continue;
   }
   const first=sessions.find(r=>r.nas_ip===snapshot?.host&&index.get(JSON.stringify([r.acct_session_id,r.username.toLowerCase()]))?.ip===r.framed_ip)??sessions[0],show=allowed&&(watch===null||watch.has(id));
   const rates=live&&sessions.some(row=>row.nas_ip===snapshot.host)?summarizeNasTraffic(sessions,snapshot,at,{allowed:show,index}):summarizeAccountingIntervals(sessions,at,{allowed:show});
   if(allowed&&!show)rates.traffic.status='unavailable';
   const timing=uptimeSnapshot(first,at);
   if(first.verified_at&&first.last_seen&&Date.parse(first.last_seen)<=at){
    const remaining=4000-(at-Date.parse(first.verified_at));
    const seen=Date.parse(first.last_seen),start=Date.parse(first.started_at);
    const reported=Number.isSafeInteger(first.session_time)&&first.session_time>0&&first.session_time<=315360000;
    // Only the exact open NAS/session/subscriber/IP join can supply an earlier start.
    if(reported||(Number.isFinite(start)&&start<=seen&&at-start<=315360000000)){
     timing.uptime_seconds=reported?first.session_time+Math.floor((at-seen)/1000):Math.floor((at-start)/1000);
     timing.uptime_valid_for_ms=Math.max(timing.uptime_valid_for_ms,remaining);
    }
   }
   const presence=first.verified_at?{presence_source:'verified_owner',presence_observed_at:first.verified_at,
     accounting_fresh:false,last_accounting_at:first.last_seen??null}:{};
   bySubscriber.set(id,{id,online:true,line_type:first.line_type,archived:Boolean(first.archived),framed_ip:first.framed_ip,
     ...(timing.uptime_valid_for_ms?timing:{}),...presence,...rates});
  }
  return{bySubscriber,allowed,ownership_pending:Boolean(live&&directory&&(!proof||snapshot.instances_ok!==38)),observed_at:new Date(at).toISOString(),poll_min_interval_seconds:live?1:10,...(allowed?{reader_status:live?(READER_STATES.has(snapshot.status)?snapshot.status:'protocol_error'):'not_configured'}:{})};
 }
 function recordAccounting(session){
  requireTransaction();if(!session||typeof session!=='object')fail(400,'An accepted persisted accounting session is required');const stored=get('SELECT id,subscriber_id,last_event,CAST(input_bytes AS TEXT) input_bytes,CAST(output_bytes AS TEXT) output_bytes,CAST(session_time AS TEXT) session_time FROM sessions WHERE id=?',id(session.id));if(!stored)fail(404,'Accounting session not found');id(stored.subscriber_id);const at=timestamp(stored.last_event),observed=new Date(at).toISOString(),input=storedInteger(stored.input_bytes,'Accounting input bytes'),output=storedInteger(stored.output_bytes,'Accounting output bytes'),uptime=storedInteger(stored.session_time,'Accounting session time');
  const previous=get('SELECT observed_at,input_bytes,output_bytes,session_time FROM reference_accounting_samples WHERE session_id=? ORDER BY id DESC LIMIT 1',stored.id);
  if(previous&&at<=Date.parse(previous.observed_at))return{recorded:false,reason:at===Date.parse(previous.observed_at)?'duplicate_timestamp':'out_of_order_timestamp'};
  const elapsed=previous?(at-Date.parse(previous.observed_at))/1000:null,reset=Boolean(previous&&(input<previous.input_bytes||output<previous.output_bytes||uptime<previous.session_time));let upload=null,download=null;
  if(previous&&elapsed>0&&!reset){const up=(input-previous.input_bytes)/elapsed*8,down=(output-previous.output_bytes)/elapsed*8;if(Number.isFinite(up)&&Number.isFinite(down)&&up<=MAX&&down<=MAX){upload=up;download=down;}}
  const inserted=run('INSERT INTO reference_accounting_samples(subscriber_id,session_id,observed_at,input_bytes,output_bytes,session_time,elapsed_seconds,upload_bps,download_bps,counter_reset) VALUES(?,?,?,?,?,?,?,?,?,?)',stored.subscriber_id,stored.id,observed,input,output,uptime,elapsed,upload,download,Number(reset));
  if(upload!==null&&download!==null&&elapsed>0){
   try{
    const epoch=Math.floor(at/1000),stamp=observed;
    speedBucketWrite??=db.prepare(`INSERT INTO reference_speed_buckets(session_id,subscriber_id,bucket_seconds,bucket_start,download_bps_seconds,upload_bps_seconds,measured_seconds,samples,updated_at)
     VALUES(?,?,?,?,?,?,?,1,?) ON CONFLICT(session_id,bucket_seconds,bucket_start) DO UPDATE SET
     download_bps_seconds=reference_speed_buckets.download_bps_seconds+excluded.download_bps_seconds,
     upload_bps_seconds=reference_speed_buckets.upload_bps_seconds+excluded.upload_bps_seconds,
     measured_seconds=reference_speed_buckets.measured_seconds+excluded.measured_seconds,
     samples=reference_speed_buckets.samples+1,updated_at=excluded.updated_at`);
    for(const bucketSeconds of [300,1800,7200,86400]){
     const measured=Math.min(elapsed,bucketSeconds),bucketStart=Math.floor(epoch/bucketSeconds)*bucketSeconds;
     const downSeconds=download*measured,upSeconds=upload*measured;
     if(!Number.isFinite(downSeconds)||!Number.isFinite(upSeconds)||downSeconds<0||upSeconds<0)continue;
     speedBucketWrite.run(stored.id,stored.subscriber_id,bucketSeconds,bucketStart,downSeconds,upSeconds,measured,stamp);
    }
   }catch(error){console.error('Could not record optional speed history:',error.message);}
  }
  run('DELETE FROM reference_accounting_samples WHERE subscriber_id=? AND id<(SELECT id FROM reference_accounting_samples WHERE subscriber_id=? ORDER BY id DESC LIMIT 1 OFFSET 119)',stored.subscriber_id,stored.subscriber_id);
  return{recorded:true,sample_id:Number(inserted.lastInsertRowid),rates_available:upload!==null,counter_reset:reset};
 }
 let hourlyStatements;
 function createFlowWrites(){
  const owners=new Map(),buckets=new Map();
  // Reuse only exact matches to values already validated in this batch.
  let lastDay,lastHour,lastLabel;
  function hour(start){
   if(start!==lastHour){lastLabel=utcHour(start);lastHour=start;}
   return lastLabel;
  }
  function flowDay(value){
   if(typeof value!=='string'||value!==lastDay)lastDay=day(value);
   return lastDay;
  }
  return {owners,buckets,hour,flowDay,flush(){
   requireTransaction();
   let current,stamp;
   for(const row of buckets.values()){
    if(current!==row.current){current=row.current;stamp=new Date(current).toISOString();}
    hourlyStatements.write.run(row.subscriberId,row.hour,row.total,row.free,JSON.stringify(row.dimensions),
     stamp,...row.directions);
   }
   for(const [subscriberId,owner] of owners){
    if(owner.pruneBefore!==undefined)hourlyStatements.prune.run(subscriberId,hour(owner.pruneBefore));
   }
   owners.clear();
   buckets.clear();
   lastDay=lastHour=lastLabel=undefined;
  }};
 }
 function recordFlow(value,pending){
  requireTransaction();object(value,['subscriber_id','plan_id','policy_day','timestamp','chargeable_bytes','bypass_bytes','direction']);
  if(value.direction!==undefined&&!['download','upload'].includes(value.direction))fail(400,'Flow direction must be download or upload');
  const writes=pending??createFlowWrites();
  const subscriberId=id(value.subscriber_id),planId=id(value.plan_id),policyDay=writes.flowDay(value.policy_day),at=timestamp(value.timestamp),current=clock(),charged=integer(value.chargeable_bytes,'Chargeable bytes'),bypass=integer(value.bypass_bytes,'Bypass bytes');
  // Prepare once per connection, keeping each ownership check and bucket
  // read in the same transaction as the corresponding quota increment.
  hourlyStatements ??= {
   owner:db.prepare(`SELECT s.plan_id,(SELECT hour_utc FROM reference_hourly_usage
     WHERE subscriber_id=s.id ORDER BY hour_utc DESC LIMIT 1) latest FROM subscribers s WHERE s.id=?`),
   bucket:db.prepare('SELECT chargeable_bytes,bypass_bytes,dimensions_json FROM reference_hourly_usage WHERE subscriber_id=? AND hour_utc=?'),
   write:db.prepare(`INSERT INTO reference_hourly_usage(subscriber_id,hour_utc,chargeable_bytes,bypass_bytes,dimensions_json,updated_at,${directionColumns}) VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(subscriber_id,hour_utc) DO UPDATE SET chargeable_bytes=excluded.chargeable_bytes,bypass_bytes=excluded.bypass_bytes,
     dimensions_json=excluded.dimensions_json,updated_at=excluded.updated_at,${addDirections}`),
   prune:db.prepare('DELETE FROM reference_hourly_usage WHERE subscriber_id=? AND hour_utc<?')
  };
  let owner=writes.owners.get(subscriberId);
  if(!owner){
   const sub=hourlyStatements.owner.get(subscriberId);
   if(!sub||sub.plan_id!==planId)fail(400,'Accepted flow plan must match the subscriber plan');
   owner={planId,latest:sub.latest===null?0:Date.parse(sub.latest)};
   writes.owners.set(subscriberId,owner);
  }
  if(owner.planId!==planId)fail(400,'Accepted flow plan must match the subscriber plan');
  if(at>current+300000)fail(400,'Flow end timestamp is too far in the future');
  // Include previous accepted records from this transaction when moving
  // the retention edge. Prune just once per subscriber at the furthest edge.
  const start=Math.floor(at/HOUR)*HOUR,edge=Math.max(Math.floor(current/HOUR)*HOUR,start,owner.latest),cutoff=edge-743*HOUR;
  if(start<cutoff)return{recorded:false,reason:'outside_hourly_retention'};
  const key=subscriberId+'|'+start;
  let bucket=writes.buckets.get(key);
  if(!bucket){
   const hour=writes.hour(start),old=hourlyStatements.bucket.get(subscriberId,hour),dimensions=old?JSON.parse(old.dimensions_json):[];
   if(!Array.isArray(dimensions)||dimensions.length>32)fail(500,'Hourly telemetry dimensions require review');
   bucket={subscriberId,hour,dimensions,total:old?.chargeable_bytes??0,free:old?.bypass_bytes??0};
   writes.buckets.set(key,bucket);
  }
  const {hour,dimensions}=bucket;
  let target=dimensions.find(item=>item.plan_id===planId&&item.policy_day===policyDay);
  if(!target){if(dimensions.length>=32)fail(429,'An hourly bucket supports at most 32 plan/policy-day combinations');target={plan_id:planId,policy_day:policyDay,chargeable_bytes:0,bypass_bytes:0};dimensions.push(target);}
  target.chargeable_bytes=add(integer(target.chargeable_bytes,'Stored dimension bytes'),charged);
  target.bypass_bytes=add(integer(target.bypass_bytes,'Stored dimension bytes'),bypass);
  bucket.total=add(bucket.total,charged);
  bucket.free=add(bucket.free,bypass);
  bucket.directions=addDirectionValues(bucket.directions,value.direction,charged,bypass);
  bucket.current=current;
  owner.latest=Math.max(owner.latest,start);
  owner.pruneBefore=Math.max(owner.pruneBefore??cutoff,cutoff);
  if(!pending)writes.flush();
  return{recorded:true,hour_utc:hour,policy_day:policyDay};
 }
 function currentActor(actor,path,permission){check?.(actor);const stored=actor?.id&&get('SELECT id,role,reseller_id,status FROM operators WHERE id=?',actor.id);if(!stored||stored.status!=='active'||!['admin','reseller'].includes(stored.role))fail(401,'Sign in to continue');if(stored.role==='reseller'&&(!stored.reseller_id||get('SELECT status FROM resellers WHERE id=?',stored.reseller_id)?.status!=='active'))fail(401,'This reseller account is disabled');const linked=!!get("SELECT name FROM sqlite_master WHERE type='table' AND name='reference_operator_access'")&&!!get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',stored.id),authorize=ctx.authorizeRequest||service?.authorizeApi;let current={...actor,...stored};if(typeof authorize==='function')current=authorize(current,'GET','/api/reference'+path);else if(linked||actor.read_only)fail(403,'Restricted telemetry reads require the central authorizer');if(!current||current.role!==stored.role||current.reseller_id!==stored.reseller_id)fail(401,'Telemetry scope changed; sign in again');if(linked||current.read_only){if(!Array.isArray(current.permissions)||!current.permissions.includes('view_users')||permission&&!current.permissions.includes(permission))fail(403,'This restricted account does not have the required telemetry view permission');}return current;}
 function subscriber(actor,value){const row=get('SELECT id,reseller_id FROM subscribers WHERE id=?',id(value));if(!row||actor.role!=='admin'&&row.reseller_id!==actor.reseller_id)fail(404,'User not found');return row;}
 function live(actor,subscriberId){const sub=subscriber(actor,subscriberId),series=all('SELECT id,session_id,observed_at,input_bytes,output_bytes,session_time,elapsed_seconds,upload_bps,download_bps,counter_reset FROM reference_accounting_samples WHERE subscriber_id=? ORDER BY observed_at,id',sub.id).map(row=>({...row,counter_reset:Boolean(row.counter_reset)})),sessions=all('SELECT id,acct_session_id,framed_ip,started_at,ended_at,last_seen,last_event,session_time,input_bytes,output_bytes FROM sessions WHERE subscriber_id=? ORDER BY last_seen DESC,id DESC LIMIT 20',sub.id),latest=series.at(-1)?.observed_at||null,latestActive=ctx.activeNasSession?get(`SELECT a.observed_at FROM reference_accounting_samples a JOIN sessions s ON s.id=a.session_id WHERE a.subscriber_id=? AND ${ctx.activeNasSession('s')} ORDER BY a.observed_at DESC,a.id DESC LIMIT 1`,sub.id)?.observed_at??null:latest;return{series,sessions,available:true,has_measurements:series.some(row=>row.upload_bps!==null),latest_observed_at:latest,fresh:latestActive!==null&&Date.parse(latestActive)>clock()-180000,limits,basis:'Actual RADIUS accounting interim cumulative counters and interval rates; not per-second traffic. First samples, nonmonotonic counters and invalid intervals have unknown rates. No historical backfill.'};}
 function speedHistory(actor,subscriberId,query){
  object(query,['period']);const periods={daily:{seconds:300,span:DAY,count:288,label:'5 Minute Average'},weekly:{seconds:1800,span:7*DAY,count:336,label:'30 Minute Average'},monthly:{seconds:7200,span:31*DAY,count:372,label:'2 Hour Average'},yearly:{seconds:86400,span:366*DAY,count:366,label:'1 Day Average'}},period=periods[query.period];if(!period)fail(400,'Choose daily, weekly, monthly or yearly speed history');
  const sub=subscriber(actor,subscriberId),at=clock(),atSeconds=Math.floor(at/1000),end=Math.floor(atSeconds/period.seconds)*period.seconds+period.seconds,start=Math.max(0,end-Math.floor(period.span/1000)),first=Math.floor(start/period.seconds)*period.seconds;
  const rows=all(`SELECT bucket_start,SUM(download_bps) download_bps,SUM(upload_bps) upload_bps,SUM(samples) samples,COUNT(*) sessions,MIN(?,SUM(measured_seconds)) measured_seconds
   FROM (SELECT bucket_start,session_id,SUM(download_bps_seconds)/SUM(measured_seconds) download_bps,SUM(upload_bps_seconds)/SUM(measured_seconds) upload_bps,SUM(samples) samples,SUM(measured_seconds) measured_seconds
    FROM reference_speed_buckets WHERE subscriber_id=? AND bucket_seconds=? AND bucket_start>=? AND bucket_start<? GROUP BY bucket_start,session_id)
   GROUP BY bucket_start ORDER BY bucket_start LIMIT ?`,period.seconds,sub.id,period.seconds,first,end,period.count+1);
  if(rows.length>period.count)fail(413,'The selected speed history exceeds its supported range');
  const items=rows.map(row=>({...row,bucket_start:new Date(row.bucket_start*1000).toISOString(),bucket_seconds:period.seconds,download_bps:Number(row.download_bps),upload_bps:Number(row.upload_bps),measured_seconds:Number(row.measured_seconds)})),currentStart=Math.floor(atSeconds/period.seconds)*period.seconds;
  return{items,period:query.period,resolution_seconds:period.seconds,resolution_label:period.label,range:{from:new Date(first*1000).toISOString(),to:new Date(end*1000).toISOString()},active_bucket_partial:atSeconds>currentStart&&items.some(row=>Date.parse(row.bucket_start)/1000===currentStart),observed_hours:items.reduce((sum,row)=>sum+row.measured_seconds,0)/3600,available:true,recorded_buckets:items.length,limits,basis:'Average download and upload rates from accepted RADIUS accounting intervals, grouped into 5-minute, 30-minute, 2-hour or 1-day buckets. Each interval is placed in the bucket where RADIUS observed it; no traffic is inferred between reports. Missing buckets mean no measured interval. History starts with this version.'};
 }
 function hourlyRange(query){object(query,['from','to']);const at=clock(),end=query.to===undefined?Math.floor(at/HOUR)*HOUR+HOUR:/^\d{4}-\d{2}-\d{2}$/.test(query.to)?Date.parse(day(query.to)+'T00:00:00Z')+DAY:timestamp(query.to),start=query.from===undefined?end-744*HOUR:/^\d{4}-\d{2}-\d{2}$/.test(query.from)?Date.parse(day(query.from)+'T00:00:00Z'):timestamp(query.from);if(start>=end||end-start>31*DAY||Math.floor((end-1)/HOUR)-Math.floor(start/HOUR)+1>744)fail(400,'Hourly telemetry supports at most 31 days and 744 UTC-hour buckets');return{from:utcHour(start),to:utcHour(end-1),end_exclusive:new Date(end).toISOString()};}
 function hourly(actor,subscriberId,query){
  const sub=subscriber(actor,subscriberId),range=hourlyRange(query),at=clock(),cutoff=utcHour(Math.floor(at/HOUR)*HOUR-743*HOUR);
  const rows=all(`SELECT hour_utc,chargeable_bytes,bypass_bytes,dimensions_json,${directionColumns},free_time_bytes,network_bypass_bytes
   FROM reference_hourly_usage LEFT JOIN hourly_usage_split USING(subscriber_id,hour_utc)
   WHERE subscriber_id=? AND hour_utc>=? AND hour_utc<=? AND hour_utc>=? ORDER BY hour_utc LIMIT 745`,sub.id,range.from,range.to,cutoff);
  if(rows.length>744)fail(413,'Narrow the hourly telemetry period');
  return{items:rows.map(({dimensions_json,...row})=>({...withDirections(row),dimensions:JSON.parse(dimensions_json)})),available:true,recorded_buckets:rows.length,range,limits,basis:'Accepted NetFlow chargeable/bypass bytes assigned to the validated flow-end UTC hour. Each bucket retains accepted plan and policy-day dimensions; missing buckets are unrecorded, not invented zeroes. No historical backfill.'};
 }
 function snapshotRange(query){object(query,['from','to','reseller_id','service_id']);const today=localParts(clock()).day,to=day(query.to??today),from=day(query.from??new Date(Date.parse(to+'T00:00:00Z')-29*DAY).toISOString().slice(0,10));if(from>to||(Date.parse(to)-Date.parse(from))/DAY+1>366)fail(400,'Snapshot reports support at most 366 policy-day labels');for(const key of['reseller_id','service_id'])if(query[key]!==undefined)id(query[key]);return{from,to};}
 function historical(actor,path,query){const range=snapshotRange(query),recording=settings(),cutoff=new Date(Date.parse(localParts(clock(),recording.timezone).day+'T00:00:00Z')-(recording.effective_retention_days-1)*DAY).toISOString().slice(0,10),clauses=['x.policy_day>=?','x.policy_day<=?','x.policy_day>=?'],args=[range.from,range.to,cutoff];if(actor.role!=='admin'){clauses.push("json_extract(g.value,'$.reseller_id')=?");args.push(actor.reseller_id);}if(query.reseller_id){if(actor.role!=='admin'&&query.reseller_id!==actor.reseller_id)fail(404,'Reseller not found');clauses.push("json_extract(g.value,'$.reseller_id')=?");args.push(query.reseller_id);}if(query.service_id){clauses.push("json_extract(g.value,'$.service_id')=?");args.push(query.service_id);}const rows=all(`SELECT x.policy_day,x.timezone,x.captured_at,json_extract(g.value,'$.reseller_id') reseller_id,json_extract(g.value,'$.reseller_name') reseller,json_extract(g.value,'$.service_id') service_id,json_extract(g.value,'$.service_name') service,json_extract(g.value,'$.total') total_users,json_extract(g.value,'$.active') active_users,json_extract(g.value,'$.online') online_users FROM reference_daily_snapshots x JOIN json_each(x.groups_json) g WHERE ${clauses.join(' AND ')} ORDER BY x.policy_day,json_extract(g.value,'$.reseller_name'),json_extract(g.value,'$.service_name') LIMIT 10001`,...args);if(rows.length>10000)fail(413,'Snapshot report exceeds 10,000 rows; narrow its date or service filters');const captures=actor.role==='admin'&&!query.reseller_id&&!query.service_id?all('SELECT policy_day,timezone,captured_at,total_users FROM reference_daily_snapshots WHERE policy_day>=? AND policy_day<=? AND policy_day>=? ORDER BY policy_day',range.from,range.to,cutoff):[...new Map(rows.map(row=>[row.policy_day,{policy_day:row.policy_day,timezone:row.timezone,captured_at:row.captured_at}])).values()];return{items:rows,total:rows.length,captures,available:true,capture_available:captures.length>0,recording,range,limits,columns:path==='/reports/active-users'?['policy_day','captured_at','reseller','service','active_users','total_users']:['policy_day','captured_at','reseller','service','online_users','active_users','total_users'],basis:'Actual retained once-per-policy-day observations of current subscriber access and fresh accounting state at captured_at. Labels/timezone belong to that capture. Missing days are not reconstructed; no historical backfill.'};}
 function tick(value=now()){
  const at=clock(value),config=settings(),parts=localParts(at,config.timezone),cutoffHour=utcHour(Math.floor(at/HOUR)*HOUR-743*HOUR),cutoffDay=new Date(Date.parse(parts.day+'T00:00:00Z')-(config.effective_retention_days-1)*DAY).toISOString().slice(0,10);
  const speedCutoffs=[[300,Math.floor(at/300000)*300-2*86400],[1800,Math.floor(at/1800000)*1800-8*86400],[7200,Math.floor(at/7200000)*7200-32*86400],[86400,Math.floor(at/DAY)*86400-370*86400]];
  return tx(()=>{const hourlyPruned=Number(run('DELETE FROM reference_hourly_usage WHERE id IN(SELECT id FROM reference_hourly_usage WHERE hour_utc<? ORDER BY hour_utc,id LIMIT 10000)',cutoffHour).changes),snapshotsPruned=Number(run('DELETE FROM reference_daily_snapshots WHERE policy_day<?',cutoffDay).changes),speedPruned=speedCutoffs.reduce((total,[seconds,before])=>total+Number(run('DELETE FROM reference_speed_buckets WHERE rowid IN(SELECT rowid FROM reference_speed_buckets WHERE bucket_seconds=? AND bucket_start<? ORDER BY bucket_start LIMIT 10000)',seconds,before).changes),0),base={hourly_pruned:hourlyPruned,snapshots_pruned:snapshotsPruned,speed_buckets_pruned:speedPruned,recording:config,limits};if(!config.enabled)return{...base,captured:false,reason:'disabled'};if(parts.seconds<config.seconds)return{...base,captured:false,reason:'not_due'};if(get('SELECT policy_day FROM reference_daily_snapshots WHERE policy_day=?',parts.day))return{...base,captured:false,reason:'already_captured'};const admin=get("SELECT id,role,reseller_id FROM operators WHERE role='admin' AND status='active' ORDER BY id LIMIT 1");if(!admin)return{...base,captured:false,reason:'no_active_administrator'};if(typeof service?.listSubscribers!=='function')return{...base,captured:false,reason:'subscriber_snapshot_source_unavailable'};
   const rows=service.listSubscribers(admin,at);if(!Array.isArray(rows)||rows.length>100000)fail(413,'Snapshot subscriber source exceeds its supported bound');const seen=new Set(),groups=new Map();for(const row of rows){id(row.id);id(row.plan_id);if(row.reseller_id!==null)id(row.reseller_id);if(seen.has(row.id)||typeof row.online!=='boolean'||typeof row.active!=='boolean')fail(500,'Snapshot subscriber facts are invalid');seen.add(row.id);const key=JSON.stringify([row.reseller_id,row.plan_id]);if(!groups.has(key))groups.set(key,{reseller_id:row.reseller_id,reseller_name:row.reseller_name===null||row.reseller_name===undefined?'Direct':String(row.reseller_name).slice(0,160),service_id:row.plan_id,service_name:String(row.plan_name||row.plan_id).slice(0,160),total:0,active:0,online:0});const group=groups.get(key);group.total++;if(row.active)group.active++;if(row.online)group.online++;}if(groups.size>10000)fail(413,'Snapshot service/reseller group bound exceeded');const encoded=JSON.stringify([...groups.values()]);if(Buffer.byteLength(encoded)>2097152)fail(413,'Snapshot aggregate data exceeds its supported size');run('INSERT INTO reference_daily_snapshots VALUES(?,?,?,?,?,?)',parts.day,config.timezone,new Date(at).toISOString(),admin.id,encoded,rows.length);audit?.(admin,'Daily online users snapshot captured',`Policy day ${parts.day}; ${groups.size} service/reseller groups; observed ${new Date(at).toISOString()}`);return{...base,captured:true,policy_day:parts.day,groups:groups.size,total_users:rows.length};
  });
 }
 // Read the same policy-day totals as the directory. A late NetFlow batch
 // can affect an offline user, and a new day must clear yesterday's cells.
 // Do not derive chargeable bytes from sessions or live interface counters.
 function quotaUsage(current){
  const at=clock(),today=localParts(at).day,admin=!current.read_only&&(current.role==='admin'||ctx.allUsersDirectory?.(current));
  const display=quotaDisplay(db);
  // A missing breakdown is unknown for pre-upgrade records. Keep that distinct from a measured zero.
  const items=all(`SELECT s.id,${display?'s.plan_id,':''}p.daily_quota_bytes quota_bytes,COALESCE(d.chargeable_bytes,0) used_bytes,
    COALESCE(d.bypass_bytes,0) bypass_bytes,split.free_time_bytes,split.network_bypass_bytes
   FROM subscribers s JOIN plans p ON p.id=s.plan_id
   LEFT JOIN daily_usage d ON d.subscriber_id=s.id AND d.day=?
   LEFT JOIN daily_usage_split split ON split.subscriber_id=s.id AND split.day=d.day
   ${admin?'':'WHERE s.reseller_id=?'} LIMIT 100001`,today,...(admin?[]:[current.reseller_id]));
  if(items.length>100000)fail(413,'The subscriber scope exceeds the supported quota read bound');
  if(display)for(const row of items){
   Object.assign(row,display(row.plan_id));
   delete row.plan_id;
  }
  const snapshot={day:today,observed_at:new Date(at).toISOString(),items,total:items.length,complete:true,truncated:false};
  if(admin)snapshot.collector=get(`SELECT last_seen,accepted_batches,rejected_batches,unmapped_records,
   ambiguous_records,rejected_records FROM collector_stats WHERE id=1`);
  return snapshot;
 }
 function handle({actor,method,path,query={}}){if(typeof path!=='string')return undefined;
  if(path==='/users/quota-usage'){
   if(method!=='GET')fail(405,'Use GET for current daily quota usage');
   object(query,[]);
   return{data:quotaUsage(currentActor(actor,path,null))};
  }
  if(path==='/users/online-traffic'){
   if(method!=='GET')fail(405,'Use GET for current traffic measurements');
   const watch=watchSelection(query),current=currentActor(actor,path,null),result=currentTraffic(current,now(),null,{watch,directory:true});
   // Watch controls measurements independently of subscriber membership.
   if(result.allowed)ctx.liveTrafficClient?.demand?.();
   const items=[...result.bySubscriber.values()].map(({framed_ip,...row})=>row);
   return{data:{items,total:items.length,observed_at:result.observed_at,complete:true,truncated:false,membership:'fresh_active_sessions',...(result.ownership_pending?{ownership_pending:true}:{}),poll_min_interval_seconds:result.poll_min_interval_seconds,...(result.reader_status===undefined?{}:{reader_status:result.reader_status}),basis:'Online uses verified local PPPoE ownership or a matching local Access-Accept, Start and fresh accounting within 180 seconds. All PPPoE clients includes other connections.'}};
  }
  const user=path.match(/^\/users\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/(live-graph|speed-history|quota\/hourly)$/),report=['/reports/active-users','/reports/online-users-per-service'].includes(path);if(!user&&!report)return undefined;if(method!=='GET')fail(405,'Use GET for retained telemetry');const current=currentActor(actor,path,user?(user[2]==='live-graph'||user[2]==='speed-history'?'view_user_graph':null):'view_dashboard_active');if(user&&user[2]==='live-graph'){object(query,[]);return{data:live(current,user[1])};}if(user&&user[2]==='speed-history')return{data:speedHistory(current,user[1],query)};if(user)return{data:hourly(current,user[1],query)};return{data:historical(current,path,query)};}
 return{recordAccounting,recordFlow,createFlowWrites,currentTraffic,tick,handle,limits};
}
