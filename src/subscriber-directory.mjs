import {scheduledRows} from './auto-recharge.mjs';
import {summarizeAccountingIntervals} from './reference-telemetry.mjs';
import {retailEnabled} from './retail-invoices.mjs';
import {quotaDisplay} from './quota-display.mjs';

// The directory is a display projection. Keep invoice histories, customer
// logins, wallets and policy internals out of the response to ordinary lists.
const visibleFields='scheduled_count scheduled_until waiting_funds id revision username name mobile plan_name reseller_name reseller_username online valid_until status inactive expired expiring_soon used_bytes quota_bytes monthly_recorded_bytes price_cents framed_ip mac_address last_activity uptime_seconds created_at address building switch_name device line_type line_id note download_bps upload_bps traffic archived archived_at provisioning_required presence_source presence_observed_at last_accounting_at accounting_fresh'.split(' ');
const compact=row=>Object.fromEntries(visibleFields.filter(k=>row[k]!==undefined).map(k=>[k,row[k]]));
const special=new Set(['new_this_month','monthly_fup','overdue','owes_money','pending_refill','no_pending_refill','has_freetime']);
const supported=new Set(['schedule_renew','all','online','offline','active','inactive','stopped','expired','expiring_soon','archived','top_daily','top_monthly','has_static_ip','line_cancelled']);
const page=(items,observed_at)=>({items,page:1,page_size:items.length,total:items.length,observed_at});

// Match the primary login shown in List Resellers. Resolve once per list, even
// when thousands of subscribers belong to a single reseller.
export function resellerUsernames(db,actor,global=false){
  const usernames=new Map();
  const scoped=actor.role!=='admin'&&!global;
  const rows=db.prepare(`SELECT o.reseller_id,o.email FROM operators o
    WHERE o.role='reseller' AND o.reseller_id IS NOT NULL ${scoped?'AND o.reseller_id=?':''}
      AND NOT EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)
    ORDER BY o.created_at,o.id`).iterate(...(scoped?[actor.reseller_id]:[]));
  for(const row of rows)if(!usernames.has(row.reseller_id))usernames.set(row.reseller_id,row.email);
  return usernames;
}

export function createSubscriberDirectory(ctx,{actorCheck,keys,defaults,full}){
 const {db,service,fail}=ctx;
 return (actor,query={})=>{
  actorCheck(actor);
  keys(query,['status','line_type'],'directory filter');
  const {status='all',line_type='all'}=query;
  if(!['all','none','fiber','dsl'].includes(line_type))fail(400,'Invalid line type');
  const at=Date.now(),stamp=new Date(at).toISOString(),archive=status==='archived';
  // Complex billing and policy filters continue to use their canonical logic.
  if(special.has(status)){
   const rows=full(actor,query,{exportAll:true,directory:true}).items,display=quotaDisplay(db);
   return page(rows.map(display?row=>Object.assign(compact(row),display(row.plan_id)):compact),stamp);
  }
  if(!supported.has(status))fail(400,'Invalid user status');
  const {today,traffic}=ctx.directoryTraffic(actor,at,archive);
  const off=summarizeAccountingIntervals([],at,{allowed:traffic.allowed});
  const online=traffic.bySubscriber;
  if(status==='online'&&!online.size)return page([],stamp);
  const cycles=service.invoiceCycleSettings();
  const months=new Map(),zones=new Map();
  const display=quotaDisplay(db,(planId,settings)=>{
   const zone=settings?.billing?.timezone||settings?.quota?.timezone||ctx.timezone||'UTC';
   if(!zones.has(zone))zones.set(zone,new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit'}).format(at));
   months.set(planId,zones.get(zone));
  });
  const commonMonth=zones.size===1?[...zones.values()][0]:null;
  const monthly=commonMonth?null:db.prepare('SELECT chargeable_bytes FROM policy_monthly_usage WHERE subscriber_id=? AND month=?');
  const args=[today,stamp];
  if(commonMonth)args.push(commonMonth);
  const predicates=['profile.archived_at IS '+(archive?'NOT ':'')+'NULL'];
  const global=ctx.allUsersDirectory?.(actor)===true;
  if(actor.role!=='admin'&&!global){predicates.push('s.reseller_id=?');args.push(actor.reseller_id);}
  if(status==='online'||status==='offline'){
   predicates.push('s.id '+(status==='offline'?'NOT ':'')+'IN (SELECT value FROM json_each(?))');
   args.push(JSON.stringify([...online.keys()]));
  }
  // One ordered, scoped query replaces the repeated profile, plan, wallet,
  // and session lookups previously required before the first row could render.
  const scheduled=scheduledRows(db);
  const list=db.prepare(`SELECT s.id,s.username,s.name,s.status,s.plan_id,s.reseller_id,s.valid_until,s.created_at,s.static_ip,
    s.secret LIKE 'unprovisioned:%' needs_setup,p.name plan_name,p.price_cents,r.name reseller_name,r.status reseller_status,
    profile.settings_json,profile.revision,profile.archived_at,rs.price_cents reseller_price,
    COALESCE(d.chargeable_bytes,0) used_bytes,p.daily_quota_bytes quota_bytes,lease.ip leased_ip,last.last_seen,last.session_time,
    ${commonMonth?'m.chargeable_bytes':'NULL'} month_usage
    FROM subscribers s JOIN plans p ON p.id=s.plan_id
    LEFT JOIN resellers r ON r.id=s.reseller_id
    LEFT JOIN reference_subscriber_profiles profile ON profile.subscriber_id=s.id
    LEFT JOIN reseller_services rs ON rs.plan_id=s.plan_id AND rs.reseller_id=s.reseller_id
    LEFT JOIN daily_usage d ON d.subscriber_id=s.id AND d.day=?
    LEFT JOIN static_ips lease ON lease.deleted_at IS NULL AND lease.id=(
      SELECT l.static_ip_id FROM static_ip_leases l JOIN static_ips i ON i.id=l.static_ip_id
      WHERE l.subscriber_id=s.id AND l.released_at IS NULL AND l.valid_until>? AND i.deleted_at IS NULL LIMIT 1)
    ${commonMonth?'LEFT JOIN policy_monthly_usage m ON m.subscriber_id=s.id AND m.month=?':''}
    LEFT JOIN sessions last ON last.id=(SELECT t.id FROM sessions t WHERE t.subscriber_id=s.id ORDER BY t.last_seen DESC LIMIT 1)
    WHERE ${predicates.join(' AND ')} ORDER BY s.created_at DESC,s.name LIMIT 50001`);
  const usernames=resellerUsernames(db,actor,global);
  const out=[];let count=0;
  for(const s of list.iterate(...args)){
   if(++count>50000)fail(413,'This user scope exceeds the supported list bound');
   const profile=s.settings_json?JSON.parse(s.settings_json):defaults;
   const line=profile.line_type??defaults.line_type;
   if(line_type!=='all'&&line!==line_type)continue;
   const live=online.get(s.id),rates=live??off;
   if(status==='schedule_renew'&&!scheduled.has(s.id))continue;
   const until=Date.parse(s.valid_until),active=s.status==='active'&&until>at&&(!s.reseller_id||s.reseller_status==='active');
   const expired=!s.valid_until||until<=at,expiring_soon=active&&until<=at+7*86400000;
   if(status==='offline'&&!active)continue;
   if(status!=='all'&&status!=='online'&&status!=='offline'){
    if(status==='active'&&!active||status==='inactive'&&active||status==='stopped'&&s.status!=='suspended'||
       status==='expired'&&!expired||status==='expiring_soon'&&!expiring_soon||
       status==='line_cancelled'&&!profile.line_cancelled||status==='has_static_ip'&&!s.static_ip&&!s.leased_ip)continue;
   }
   const price=profile.own_price?profile.own_price_cents:retailEnabled(service,s.reseller_id,cycles)?s.price_cents:s.reseller_price??s.price_cents;
   out.push({id:s.id,username:s.username,name:s.name,status:s.status,plan_name:s.plan_name,reseller_name:s.reseller_name,
    reseller_username:usernames.get(s.reseller_id)??null,inactive:!active,expired,expiring_soon,
    ...scheduled.get(s.id),valid_until:s.valid_until,created_at:s.created_at,used_bytes:s.used_bytes,quota_bytes:s.quota_bytes,revision:s.revision??0,
    ...display?.(s.plan_id),
    archived_at:s.archived_at,archived:!!s.archived_at,price_cents:price,monthly_recorded_bytes:commonMonth?s.month_usage??0:monthly.get(s.id,months.get(s.plan_id))?.chargeable_bytes??0,
    framed_ip:s.leased_ip??s.static_ip??live?.framed_ip??null,last_activity:s.last_seen??null,uptime_seconds:live?.uptime_seconds??(live?.presence_source==='verified_owner'?null:0),
    mobile:profile.mobile??'',address:profile.address??'',building:profile.building??'',switch_name:profile.switch_name??defaults.switch_name,
    device:profile.device??'',line_type:line,line_id:profile.line_id??'',note:profile.note??'',mac_address:profile.mac_address??'',
    online:!!live,download_bps:rates.download_bps,upload_bps:rates.upload_bps,traffic:rates.traffic,
    ...(s.needs_setup?{provisioning_required:true}:{}),...(live?.presence_source?{presence_source:live.presence_source,presence_observed_at:live.presence_observed_at,
      last_accounting_at:live.last_accounting_at,accounting_fresh:live.accounting_fresh}:{})});
  }
  if(status==='top_daily')out.sort((a,b)=>b.used_bytes-a.used_bytes||a.username.localeCompare(b.username));
  if(status==='top_monthly')out.sort((a,b)=>b.monthly_recorded_bytes-a.monthly_recorded_bytes||a.username.localeCompare(b.username));
  return page(out,stamp);
 };
}
