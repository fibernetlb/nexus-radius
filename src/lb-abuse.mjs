import {priceRate} from '../public/lb-cost.js';
import {randomUUID} from 'node:crypto';
import {availableFupLevels,availableFupLevelsByPlan,quotaDisplay} from './quota-display.mjs';
import {IMPORTED_SERVICE_GROUPS} from './imported-service.mjs';

// These tables are local policy evidence. Nothing here writes usage,
// changes subscriptions or replaces the ordinary FUP / billing state.
export const LB_ABUSE_SCHEMA=`
CREATE TABLE IF NOT EXISTS lb_abuse_settings(
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, since_day TEXT NOT NULL,
 generation INTEGER NOT NULL, rule TEXT NOT NULL CHECK(json_valid(rule)));
CREATE TABLE IF NOT EXISTS lb_abuse_cases(
 id TEXT PRIMARY KEY,subscriber_id TEXT NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
 detected_at TEXT NOT NULL,valid_until TEXT NOT NULL,first_day TEXT NOT NULL,last_day TEXT NOT NULL,
 fup_level INTEGER NOT NULL,threshold_percent INTEGER NOT NULL,consecutive_days INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('active','reset','expired')),closed_day TEXT,closed_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS lb_abuse_active ON lb_abuse_cases(subscriber_id) WHERE status='active';
CREATE INDEX IF NOT EXISTS lb_abuse_closed ON lb_abuse_cases(subscriber_id,closed_day);
CREATE TABLE IF NOT EXISTS lb_abuse_baseline(
 subscriber_id TEXT PRIMARY KEY REFERENCES subscribers(id) ON DELETE CASCADE,
 day TEXT NOT NULL,used_bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS lb_abuse_days(
 subscriber_id TEXT NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
 day TEXT NOT NULL,generation INTEGER NOT NULL,quota_bytes INTEGER NOT NULL,used_bytes INTEGER NOT NULL,offset_bytes INTEGER NOT NULL,
 case_id TEXT REFERENCES lb_abuse_cases(id) ON DELETE CASCADE,
 PRIMARY KEY(subscriber_id,day));
CREATE INDEX IF NOT EXISTS lb_abuse_evidence ON lb_abuse_days(case_id,day);
`;

const root='/load-balance/abuse';
const clock=/^([01]\d|2[0-3]):[0-5]\d$/;
const fields=['service_only','revision','enabled','fup_level','threshold_percent','consecutive_days','peak_start','peak_end','download_kbps','services','group_costs','group_limits'];
const shift=(day,delta)=>new Date(Date.parse(day+'T00:00:00Z')+delta*86400000).toISOString().slice(0,10);
const iso=ms=>new Date(ms).toISOString();
const thresholdMet=(used,quota,percent)=>quota>0&&used>0&&BigInt(used)*100n>=BigInt(quota)*BigInt(percent);
const defaults={enabled:false,fup_level:1,threshold_percent:150,consecutive_days:5,download_kbps:null,peak_start:'',peak_end:'',services:{}};

export function createLbAbuse({hasGrant,db,tx,fail,audit,dailyResetTimezone,planDay,reconcile}){
  const read=db.prepare('SELECT * FROM lb_abuse_settings WHERE id=1');
  function serviceCatalog(){
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='plans'").get())return [];
    const levels=availableFupLevelsByPlan(db);
    return db.prepare('SELECT id,name,price_cents,currency,service_settings_json FROM plans ORDER BY name COLLATE NOCASE,id').all()
      .map(row=>{
        let settings=null;
        try{settings=row.service_settings_json?JSON.parse(row.service_settings_json):null;}catch{}
        const caps=new Map(),present=new Set(),pending=new Map();
        for(const stage of [settings?.base,...(settings?.daily_fup??[])]){
          for(const attribute of stage?.custom??[]){
            if(attribute?.name!=='Cisco-AVPair'||typeof attribute.value!=='string')continue;
            const [family,...entries]=attribute.value.split(';');
            if(stage===settings.base)for(const entry of entries){
              const match=/^total=([0-9]+)k$/i.exec(entry);
              if(match&&Number(match[1])>0)caps.set(family,Math.min(Number(match[1]),caps.get(family)??Infinity));
            }
            if(family==='QOS')for(const item of entries)present.add(item.split('=')[0]);
            else if(entries.some(item=>item.startsWith('total=')))present.add(family);
          }
          for(const group of stage?.editor_profile_settings?.groups??[]){
            const id='pending:'+group.id;
            pending.set(id,{id,name:group.name,pending:true});
          }
        }
        const traffic_groups=[{id:'QOS-CDN',name:'CDN'},{id:'QOS-INTERNATIONAL',name:'International'}]
          .filter(g=>present.has(g.id)).map(g=>({...g,main_kbps:caps.get(g.id)})).concat([...pending.values()]);
        const legacy=IMPORTED_SERVICE_GROUPS.filter(([name,id])=>present.has(name)||present.has(String(id)))
          .map(([name,id])=>({id:String(id),name}));
        return {id:row.id,name:row.name,price_cents:row.price_cents,currency:row.currency,available_levels:levels.get(row.id)??[],traffic_groups,legacy};
      });
  }
  function decodeRule(row){
    if(!row)return {...defaults};
    const value=JSON.parse(row.rule);
    return {...defaults,...value,services:value.services&&typeof value.services==='object'&&!Array.isArray(value.services)?value.services:{}};
  }
  const active=db.prepare("SELECT valid_until FROM lb_abuse_cases WHERE subscriber_id=? AND status='active'");
  const current=db.prepare(`SELECT c.*,s.valid_until AS current_expiry,s.username,s.plan_id
    FROM lb_abuse_cases c JOIN subscribers s ON s.id=c.subscriber_id WHERE c.status='active'`);
  const today=now=>planDay(null,now);
  const isOpen=(row,now)=>Date.parse(row.valid_until)>now&&Date.parse(row.current_expiry)>now;
  let formatter,zone;
  function peak(rule,now){
    if(!rule.enabled)return false;
    const tz=dailyResetTimezone();
    if(zone!==tz){
      formatter=new Intl.DateTimeFormat('en-GB',{timeZone:tz,hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
      zone=tz;
    }
    const minute=formatter.format(now),{peak_start:a,peak_end:b}=rule;
    return a<=b?minute>=a&&minute<=b:minute>=a||minute<=b;
  }
  function policyBatch(now){
    const record=read.get();
    if(!record)return null;
    const rule=decodeRule(record);
    if(!rule.enabled)return null;
    return (sub,plan)=>{
      if(rule.service_only&&!rule.services[plan?.id])return null;
      const selected=rule.services?.[plan?.id]?{...rule,...rule.services[plan.id]}:rule;
      const caseExpiry=active.get(sub.id)?.valid_until;
      if(!peak(selected,now)||Date.parse(sub.valid_until)<=now||!caseExpiry||Date.parse(caseExpiry)<=now)return null;
      if(rule.group_limits){
        const totals={};
        for(const id of ['QOS-CDN','QOS-INTERNATIONAL']){
          const rate=priceRate(plan,rule.group_costs?.[id])??rule.group_limits[plan?.id]?.[id];
          if(rate!=null)totals[id]=rate;
        }
        return Object.keys(totals).length?{category_limits:totals}:null;
      }
      return {download_kbps:selected.download_kbps,
        ...(selected.group_download_kbps?{group_download_kbps:selected.group_download_kbps}:{})};
    };
  }
  function activeIds(){
    const now=Date.now();
    return new Set(current.all().filter(row=>isOpen(row,now)).map(row=>row.subscriber_id));
  }
  function settings(){
    const row=read.get();
    const rule=decodeRule(row);
    if(!row){
      const initial=db.prepare("SELECT payload_json FROM reference_settings WHERE section='expiry'").get();
      const times=initial?JSON.parse(initial.payload_json):{};
      if(clock.test(times.peak_from)&&clock.test(times.peak_till)){
        rule.peak_start=times.peak_from;rule.peak_end=times.peak_till;
      }
    }
    return {...rule,revision:row?.revision??0,available_levels:availableFupLevels(db),service_catalog:serviceCatalog().map(({legacy,...row})=>row),timezone:dailyResetTimezone()};
  }
  function save(actor,body){
    const old=read.get(),revision=old?.revision??0;
    if(Object.keys(body).some(k=>!fields.includes(k)))fail(400,'Unknown abuse setting');
    if(body.revision!==revision)fail(409,'Settings changed. Reload before saving.');
    if(body.service_only===true){
      if(!body.services||!body.group_limits)fail(400,'Missing service settings');
      const first=Object.values(body.services)[0];
      body={...body,enabled:Object.keys(body.services).length>0,threshold_percent:150,consecutive_days:5,
        fup_level:first?.fup_level??1,peak_start:first?.peak_start??'',peak_end:first?.peak_end??''};
    }
    const {enabled,threshold_percent,consecutive_days,peak_start,peak_end,fup_level=1}=body;
    const grouped=body.group_limits!==undefined;
    const download_kbps=body.download_kbps===''?null:body.download_kbps??null;
    const range=(n,a,b)=>Number.isSafeInteger(n)&&n>=a&&n<=b;
    if(typeof enabled!=='boolean'||!range(threshold_percent,1,10000)||!range(consecutive_days,1,365)||
       !range(fup_level,1,1000))fail(400,'Choose a valid daily FUP level, whole percentage and consecutive day count');
    if(enabled&&!availableFupLevels(db).includes(fup_level))fail(400,'The chosen FUP level is unavailable');
    if((enabled&&!grouped||download_kbps!==null)&&!range(download_kbps,64,1000000))fail(400,'Use 64 to 1,000,000 Kbit/s');
    if(typeof peak_start!=='string'||typeof peak_end!=='string'||
       ((enabled||peak_start||peak_end)&&(!clock.test(peak_start)||!clock.test(peak_end))))fail(400,'Enter both peak times as HH:MM');
    const before=old&&decodeRule(old);
    const supplied=body.services??before?.services??{};
    if(!supplied||typeof supplied!=='object'||Array.isArray(supplied))fail(400,'Service limits must be a service map');
    const catalog=new Map(serviceCatalog().map(service=>[service.id,service]));
    const availableCosts=new Set([...catalog.values()].flatMap(service=>service.traffic_groups.map(g=>g.id)));
    const costs=body.group_costs===undefined?{}:body.group_costs;
    if(!costs||typeof costs!=='object'||Array.isArray(costs)||
       Object.entries(costs).some(([id,cost])=>!availableCosts.has(id)||!range(cost,1,10000000000)))
      fail(400,'Use a positive USD cost with up to four decimal places for each group.');
    if(!grouped&&Object.keys(costs).length)fail(400,'Use category limits with group costs.');
    const limits=body.group_limits;
    if(grouped){
      if(download_kbps!==null||!limits||typeof limits!=='object'||Array.isArray(limits))fail(400,'Use group limits only.');
      for(const [id,rates] of Object.entries(limits)){
        const service=catalog.get(id);
        if(!service||!rates||typeof rates!=='object'||Array.isArray(rates)||
           Object.entries(rates).some(([key,speed])=>!service.traffic_groups.some(g=>g.id===key)||!range(speed,64,1000000)))
          fail(400,'Choose valid service groups and whole speeds from 64 to 1,000,000 Kbit/s.');
      }
    }
    const services={};
    for(const [id,config] of Object.entries(supplied)){
      const service=catalog.get(id);
      if(!service)fail(400,'A service limit references a service that no longer exists');
      const allowed=['fup_level','threshold_percent','consecutive_days','peak_start','peak_end','download_kbps','group_download_kbps'];
      if(!config||typeof config!=='object'||Array.isArray(config)||Object.keys(config).some(key=>!allowed.includes(key)))fail(400,'Invalid custom limits for '+service.name);
      if(!range(config.fup_level,1,1000)||!service.available_levels.includes(config.fup_level))fail(400,'Choose a daily FUP level configured on '+service.name);
      if(!range(config.threshold_percent,1,10000)||!range(config.consecutive_days,1,365))fail(400,'Choose a valid threshold and consecutive day count for '+service.name);
      if(!clock.test(config.peak_start)||!clock.test(config.peak_end))fail(400,'Enter peak times as HH:MM for '+service.name);
      if(grouped&&(config.download_kbps!=null||config.group_download_kbps!=null))fail(400,'Use group limits only.');
      if(!grouped&&!range(config.download_kbps,64,1000000))fail(400,'Use 64 to 1,000,000 Kbit/s for '+service.name);
      let group_download_kbps;
      if(config.group_download_kbps!==undefined){
        const suppliedGroups=config.group_download_kbps,available=service.legacy;
        if(!suppliedGroups||typeof suppliedGroups!=='object'||Array.isArray(suppliedGroups)||!available.length||
           Object.keys(suppliedGroups).length!==available.length||Object.keys(suppliedGroups).some(key=>!available.some(group=>group.id===key)))
          fail(400,'Enter one abuse speed for every available traffic group on '+service.name);
        group_download_kbps=Object.fromEntries(available.map(group=>{
          const value=suppliedGroups[group.id];
          if(!range(value,64,1000000))fail(400,'Use 64 to 1,000,000 Kbit/s for '+group.name+' on '+service.name);
          return [group.id,value];
        }));
      }
      services[id]={fup_level:config.fup_level,threshold_percent:config.threshold_percent,consecutive_days:config.consecutive_days,
        peak_start:config.peak_start,peak_end:config.peak_end,download_kbps:config.download_kbps,
        ...(group_download_kbps?{group_download_kbps}:{})};
    }
    if(grouped){
      const errors=[];
      for(const service of catalog.values()){
        if(body.service_only&&!services[service.id])continue;
        for(const group of service.traffic_groups){
          const rate=priceRate(service,costs[group.id])??limits[service.id]?.[group.id];
          if(rate>group.main_kbps)errors.push(service.name+' / '+group.name+' requested '+rate+' Kbit/s, main cap '+group.main_kbps+' Kbit/s, excess '+(rate-group.main_kbps)+' Kbit/s');
        }
      }
      if(errors.length)fail(400,'Settings not saved. '+errors.join('. '));
    }
    const rule={...(body.service_only?{service_only:true}:{}),enabled,threshold_percent,consecutive_days,fup_level,download_kbps,peak_start,peak_end,services,group_costs:costs,...(grouped?{group_limits:limits}:{})};
    const start=today(Date.now());
    const detectionProfile=value=>JSON.stringify({service_only:!!value.service_only,enabled:value.enabled,threshold_percent:value.threshold_percent,
      consecutive_days:value.consecutive_days,fup_level:value.fup_level,
      services:Object.fromEntries(Object.entries(value.services??{}).sort(([a],[b])=>a.localeCompare(b))
        .map(([id,config])=>[id,{fup_level:config.fup_level,threshold_percent:config.threshold_percent,consecutive_days:config.consecutive_days}]))});
    const restart=!before||detectionProfile(rule)!==detectionProfile(before);
    db.prepare(`INSERT INTO lb_abuse_settings VALUES(1,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,since_day=excluded.since_day,
      generation=excluded.generation,rule=excluded.rule`).run(revision+1,restart?start:old.since_day,
        restart?revision+1:old.generation,JSON.stringify(rule));
    audit(actor,'LB abuse settings updated',JSON.stringify(rule));
  }

  const observe=db.prepare(`INSERT INTO lb_abuse_days(subscriber_id,day,generation,quota_bytes,used_bytes,offset_bytes,case_id)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(subscriber_id,day) DO UPDATE SET generation=excluded.generation,
      quota_bytes=excluded.quota_bytes,used_bytes=excluded.used_bytes,offset_bytes=excluded.offset_bytes,case_id=excluded.case_id
    WHERE lb_abuse_days.case_id IS NULL AND lb_abuse_days.generation<>excluded.generation`);
  const total=db.prepare('SELECT chargeable_bytes FROM daily_usage WHERE subscriber_id=? AND day=?');
  const insertCase=db.prepare(`INSERT INTO lb_abuse_cases(id,subscriber_id,detected_at,valid_until,first_day,last_day,
    fup_level,threshold_percent,consecutive_days,status) VALUES(?,?,?,?,?,?,?,?,?,'active')`);
  const close=db.prepare("UPDATE lb_abuse_cases SET status=?,closed_day=?,closed_at=? WHERE id=? AND status='active'");
  const refresh=db.prepare(`UPDATE lb_abuse_days AS h SET used_bytes=u.chargeable_bytes-h.offset_bytes
    FROM daily_usage AS u WHERE h.case_id=? AND u.subscriber_id=h.subscriber_id AND u.day=h.day
    AND u.chargeable_bytes-h.offset_bytes>h.used_bytes`);
  let previousDay;
  function evaluate(){
    const record=read.get();
    if(!record)return;
    const rule=decodeRule(record);
    const now=Date.now(),day=today(now),rollover=previousDay!==day;
    const limits=new Map();
    const getLimit=level=>{
      if(!limits.has(level))limits.set(level,quotaDisplay(db,null,level));
      return planId=>limits.get(level)(planId).display_quota_bytes??0;
    };
    tx(()=>{
      if(rollover){
        // Unattached observations older than the maximum streak cannot contribute.
        db.prepare('DELETE FROM lb_abuse_days WHERE case_id IS NULL AND day<?').run(shift(day,-365));
      }
      if(rule.enabled){
        openMatches(null,record,collect(null,true,now).items,now);
      }
      for(const row of current.all()){
        if(!isOpen(row,now)){
          refresh.run(row.id);
          close.run('expired',day,iso(now),row.id);
          continue;
        }
        if(!rule.enabled)continue;
        const id=row.subscriber_id;
        const used=total.get(id,day)?.chargeable_bytes??0;
        observe.run(id,day,record.generation,getLimit(row.fup_level)(row.plan_id),used,0,row.id);
        if(rollover)refresh.run(row.id);
      }
    });
    previousDay=day;
  }
  function collect(selected,automatic=false,now=Date.now(),includeActive=false){
    const record=read.get(),rule=decodeRule(record),day=today(now),items=[],limits=new Map();
    const last=shift(day,-1);
    const usage=db.prepare(`SELECT day,chargeable_bytes FROM daily_usage
      WHERE subscriber_id=? AND day BETWEEN ? AND ? ORDER BY day DESC`);
    const users=db.prepare(`SELECT s.id,s.username,s.valid_until,s.plan_id,p.name AS service_name,y.chargeable_bytes AS yesterday,
      (SELECT max(closed_day) FROM lb_abuse_cases WHERE subscriber_id=s.id) AS closed_day
      FROM subscribers s JOIN plans p ON p.id=s.plan_id
      CROSS JOIN daily_usage y ON y.subscriber_id=s.id AND y.day=? AND y.chargeable_bytes>0
      LEFT JOIN reference_subscriber_profiles r ON r.subscriber_id=s.id
      WHERE s.status='active' AND s.valid_until>? AND r.archived_at IS NULL
      AND NOT coalesce(json_extract(r.settings_json,'$.line_cancelled'),0)
      AND (? OR NOT EXISTS(SELECT 1 FROM lb_abuse_cases c WHERE c.subscriber_id=s.id AND c.status='active'))
      ORDER BY s.username`).all(last,iso(now),Number(includeActive));
    for(const user of users){
      if(rule.service_only&&!rule.services[user.plan_id])continue;
      if(selected&&!selected.has(user.id))continue;
      const {fup_level,threshold_percent,consecutive_days}=rule.services?.[user.plan_id]??rule;
      if(!limits.has(fup_level))limits.set(fup_level,quotaDisplay(db,null,fup_level));
      const quota=limits.get(fup_level)(user.plan_id).display_quota_bytes??0;
      if(!quota||!thresholdMet(user.yesterday,quota,threshold_percent))continue;
      const first=shift(last,1-consecutive_days);
      if(user.closed_day>=first)continue;
      const window=usage.all(user.id,first,last);
      if(window.length!==consecutive_days||!window.every(r=>thresholdMet(r.chargeable_bytes,quota,threshold_percent)))continue;
      const minimum=Math.min(...window.map(r=>r.chargeable_bytes));
      items.push({id:user.id,username:user.username,service_name:user.service_name,
        first,day:last,fup_level,threshold_percent,consecutive_days,used:window[0].chargeable_bytes,
        ...(selected||automatic?{quota,valid_until:user.valid_until}:{}),minimum_percent:100*minimum/quota});
    }
    return {items,day,last,timezone:dailyResetTimezone(),revision:record?.revision??0,enabled:rule.enabled};
  }
  function openMatches(actor,record,rows,now){
    const ids=[];
    if(!rows.length)return ids;
    const evidence=db.prepare(`INSERT INTO lb_abuse_days
      (subscriber_id,day,generation,quota_bytes,used_bytes,offset_bytes,case_id)
      SELECT subscriber_id,day,?,?,chargeable_bytes,0,? FROM daily_usage
      WHERE subscriber_id=? AND day BETWEEN ? AND ?
      ON CONFLICT(subscriber_id,day) DO UPDATE SET generation=excluded.generation,
      quota_bytes=excluded.quota_bytes,used_bytes=excluded.used_bytes,offset_bytes=0,case_id=excluded.case_id
      WHERE lb_abuse_days.case_id IS NULL`);
    for(const r of rows){
      const id=randomUUID();
      insertCase.run(id,r.id,iso(now),r.valid_until,r.first,r.day,r.fup_level,r.threshold_percent,r.consecutive_days);
      if(evidence.run(record.generation,r.quota,id,r.id,r.first,r.day).changes!==r.consecutive_days)
        fail(409,'Existing history overlaps. Collect matching users again.');
      audit(actor,actor?'LB abuse added manually':'LB abuse detected',r.id+' · '+id+' · '+r.first+' to '+r.day);
      ids.push(r.id);
    }
    return ids;
  }
  function addMatches(actor,body){
    if(!Array.isArray(body.ids)||!body.ids.length||body.ids.length>10000||
       body.ids.some(id=>typeof id!=='string'||!id||id.length>128))fail(400,'Select 1 to 10,000 users.');
    const selected=new Set(body.ids);
    const added=tx(()=>{
      const record=read.get();
      if(!record||!decodeRule(record).enabled)fail(409,'Enable and save the Daily FUP rule first.');
      if(body.revision!==record.revision||body.day!==today(Date.now()))fail(409,'Rule or day changed. Collect matching users again.');
      const matches=collect(selected);
      if(matches.day!==body.day)fail(409,'Collect matching users again.');
      return openMatches(actor,record,matches.items,Date.now());
    });
    if(added.length)reconcile(added);
    return {added:added.length,skipped:selected.size-added.length};
  }
  function reports(){
    const config=settings(),now=Date.now();
    const items=db.prepare(`SELECT c.*,s.username,s.plan_id,p.name AS service_name,s.valid_until AS current_expiry
      FROM lb_abuse_cases c JOIN subscribers s ON s.id=c.subscriber_id JOIN plans p ON p.id=s.plan_id
      ORDER BY c.detected_at DESC,c.id`).all().map(row=>{
      const {current_expiry,...data}=row;
      if(data.status==='active'&&!isOpen(row,now))data.status='expired';
      const selected=config.services?.[row.plan_id]?{...config,...config.services[row.plan_id]}:config;
      return {...data,peak_active:data.status==='active'&&(!config.service_only||!!config.services[row.plan_id])&&peak(selected,now)};
    });
    return {settings:config,items};
  }
  function history(id){
    const row=db.prepare(`SELECT c.status,c.subscriber_id,s.plan_id,s.username,s.name AS customer_name,p.name AS service_name,r.name AS reseller_name
      FROM lb_abuse_cases c JOIN subscribers s ON s.id=c.subscriber_id JOIN plans p ON p.id=s.plan_id
      LEFT JOIN resellers r ON r.id=s.reseller_id WHERE c.id=?`).get(id);
    if(!row)fail(404,'Abuse case not found');
    const items=db.prepare(`SELECT h.day,h.quota_bytes,max(h.used_bytes,coalesce(u.chargeable_bytes,0)-h.offset_bytes) AS used_bytes
      FROM lb_abuse_days h LEFT JOIN daily_usage u ON u.subscriber_id=h.subscriber_id AND u.day=h.day AND ?
      WHERE h.case_id=? ORDER BY h.day DESC`).all(Number(row.status==='active'),id);
    const recent=db.prepare(`WITH selected(day) AS (
      SELECT day FROM (SELECT day FROM daily_usage WHERE subscriber_id=? ORDER BY day DESC LIMIT 366)
      UNION SELECT day FROM lb_abuse_days WHERE case_id=?)
      SELECT d.day,d.chargeable_bytes,d.bypass_bytes,x.free_time_bytes,x.network_bypass_bytes
      FROM selected JOIN daily_usage d ON d.subscriber_id=? AND d.day=selected.day
      LEFT JOIN daily_usage_split x ON x.subscriber_id=d.subscriber_id AND x.day=d.day
      ORDER BY d.day DESC`).all(row.subscriber_id,id,row.subscriber_id);
    const {username,customer_name,service_name,reseller_name}=row;
    const config=decodeRule(read.get());
    const custom=config.services?.[row.plan_id];
    const schedule=custom??(config.service_only?null:config);
    const peak_hours=schedule?.peak_start&&schedule.peak_end
      ?{start:schedule.peak_start,end:schedule.peak_end,timezone:dailyResetTimezone(),enabled:config.enabled}:null;
    return {peak_hours,subscriber:{username,customer_name,service_name,reseller_name},recent:recent.map(r=>({...r,used_bytes:r.chargeable_bytes})),items:items.map(r=>({...r,percent:r.quota_bytes>0?r.used_bytes/r.quota_bytes*100:null}))};
  }
  function reset(actor,id){
    const row=db.prepare(`SELECT c.*,s.valid_until AS current_expiry FROM lb_abuse_cases c
      JOIN subscribers s ON s.id=c.subscriber_id WHERE c.id=?`).get(id);
    if(!row)fail(404,'Abuse case not found');
    const now=Date.now();
    if(row.status!=='active'||!isOpen(row,now))fail(409,'This abuse case is already closed');
    refresh.run(id);
    close.run('reset',today(now),iso(now),id);
    audit(actor,'LB abuse reset',row.subscriber_id+' · '+id);
    return row.subscriber_id;
  }
  function rebuild(actor,body){
    const result=tx(()=>{
      const record=read.get(),now=Date.now();
      if(!record||record.revision!==body.revision)fail(409,'Reload saved settings before rebuilding.');
      const matches=decodeRule(record).enabled?collect(null,true,now,true).items:[];
      const pending=new Map(matches.map(m=>[m.id,m]));
      const previous=current.all(),ids=new Set(previous.map(r=>r.subscriber_id));
      const update=db.prepare('UPDATE lb_abuse_cases SET first_day=?,last_day=?,fup_level=?,threshold_percent=?,consecutive_days=? WHERE id=?');
      const evidence=db.prepare(`INSERT INTO lb_abuse_days(subscriber_id,day,generation,quota_bytes,used_bytes,offset_bytes,case_id)
        SELECT subscriber_id,day,?,?,chargeable_bytes,0,? FROM daily_usage WHERE subscriber_id=? AND day BETWEEN ? AND ?
        ON CONFLICT(subscriber_id,day) DO UPDATE SET quota_bytes=excluded.quota_bytes,used_bytes=excluded.used_bytes,
        generation=excluded.generation,case_id=excluded.case_id,offset_bytes=0
        WHERE lb_abuse_days.case_id IS NULL OR lb_abuse_days.case_id=excluded.case_id`);
      let removed=0;
      for(const row of previous){
        const m=pending.get(row.subscriber_id);
        pending.delete(row.subscriber_id);
        refresh.run(row.id);
        if(!m||!isOpen(row,now)){
          close.run(isOpen(row,now)?'reset':'expired',today(now),iso(now),row.id);
          removed++;
          continue;
        }
        update.run(m.first,m.day,m.fup_level,m.threshold_percent,m.consecutive_days,row.id);
        if(evidence.run(record.generation,m.quota,row.id,m.id,m.first,m.day).changes!==m.consecutive_days)
          fail(409,'Conflicting case history. No changes saved.');
      }
      const added=openMatches(actor,record,[...pending.values()],now);
      for(const id of added)ids.add(id);
      const counts={added:added.length,removed,active:previous.length-removed+added.length};
      audit(actor,'LB abuse list rebuilt',JSON.stringify({...counts,revision:record.revision}));
      return {ids:[...ids],counts};
    });
    if(result.ids.length)reconcile(result.ids);
    return result.counts;
  }
  function handle({actor,path,method,body={}}){
    if((actor?.role!=='admin'&&!hasGrant?.(actor,'manage_lb_detection'))||actor.read_only||actor.admin_view)fail(403,'Full administrator access required');
    if(!body||typeof body!=='object'||Array.isArray(body))fail(400,'Expected an object');
    if(path===root+'/rebuild'&&method==='POST')return {data:rebuild(actor,body)};
    if(path===root+'/matches'&&method==='POST')return {data:addMatches(actor,body)};
    if(path===root+'/matches'&&method==='GET')return {data:collect()};
    if(path===root&&method==='GET')return {data:reports()};
    const match=/^\/load-balance\/abuse\/([a-f0-9-]{36})\/(days|reset)$/.exec(path);
    if(match?.[2]==='days'&&method==='GET')return {data:history(match[1])};
    if(method==='POST'&&path===root+'/settings'){
      tx(()=>save(actor,body));
      evaluate();
      reconcile([...activeIds()]);
    }else if(method==='POST'&&match?.[2]==='reset'){
      if(Object.keys(body).length)fail(400,'Reset takes no additional fields');
      const id=tx(()=>reset(actor,match[1]));
      reconcile([id]);
    }else fail(404,'Unknown LB Detection operation');
    return {data:{ok:true}};
  }
  return {handle,evaluate,policyBatch,activeIds};
}
