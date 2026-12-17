import { isIPv4 } from 'node:net';
import { normalizeIp, matchesCidr } from './ip.mjs';
import { directionValues } from './flow-directions.mjs';

const address=value=>typeof value==='string'&&isIPv4(value)?value:normalizeIp(value);
const iso=time=>new Date(time).toISOString();
const packetLimit=16, recordLimit=512;

// Only exempt records need additional writes. Round each flow in policy,
// then merge reasons once per subscriber and bucket in this transaction.
function collectSplits(write){
  const pending=new Map();
  return {
    add(id,period,free,network){
      const key=id+'|'+period,prior=pending.get(key);
      if(prior){prior.free+=free;prior.network+=network;}
      else pending.set(key,{id,period,free,network});
    },
    flush(){
      for(const {id,period,free,network} of pending.values()){
        write.run(id,period,Number.isSafeInteger(free)?free:null,Number.isSafeInteger(network)?network:null);
      }
    }
  };
}

// Share a short transaction across a burst. Each packet retains its own replay
// key, per-record classification and stats. An error rolls back the whole group.
// Failures are retried individually by the UDP queue below.
export function createFlowIngest({db,tx,all,run,fail,text,ip,integer,nasReuseCutoff,batchPlanLookup,
    planDay,dailyResetTimezone,writeDailyUsage,policies,referenceNases,referenceTelemetry,service}){
  const exporter=db.prepare('SELECT id,ip,exporter_ip,created_at FROM nas WHERE exporter_ip=? AND deleted_at IS NULL');
  const mark=db.prepare('INSERT INTO flow_batches(exporter_ip,batch_id,received_at) VALUES(?,?,?) ON CONFLICT(exporter_ip,batch_id) DO NOTHING');
  const subscriber=db.prepare('SELECT id,plan_id FROM subscribers WHERE id=?');
  const usage=db.prepare('SELECT chargeable_bytes,bypass_bytes FROM daily_usage WHERE subscriber_id=? AND day=?');
  const writeDay=db.prepare(`INSERT INTO daily_usage_split(subscriber_id,day,free_time_bytes,network_bypass_bytes)
    VALUES(?,?,?,?) ON CONFLICT(subscriber_id,day) DO UPDATE SET
    free_time_bytes=free_time_bytes+excluded.free_time_bytes,
    network_bypass_bytes=network_bypass_bytes+excluded.network_bypass_bytes`);
  const writeHour=db.prepare(`INSERT INTO hourly_usage_split(subscriber_id,hour_utc,free_time_bytes,network_bypass_bytes)
    VALUES(?,?,?,?) ON CONFLICT(subscriber_id,hour_utc) DO UPDATE SET
    free_time_bytes=free_time_bytes+excluded.free_time_bytes,
    network_bypass_bytes=network_bypass_bytes+excluded.network_bypass_bytes`);
  // Monthly bypass has no aggregate ceiling. Match the existing direction
  // columns by keeping any unsafe monthly sum unknown without blocking quota.
  const writeMonth=db.prepare(`INSERT INTO monthly_usage_split(subscriber_id,month,free_time_bytes,network_bypass_bytes)
    VALUES(?,?,?,?) ON CONFLICT(subscriber_id,month) DO UPDATE SET
    free_time_bytes=CASE WHEN free_time_bytes+excluded.free_time_bytes<=${Number.MAX_SAFE_INTEGER}
      THEN free_time_bytes+excluded.free_time_bytes END,
    network_bypass_bytes=CASE WHEN network_bypass_bytes+excluded.network_bypass_bytes<=${Number.MAX_SAFE_INTEGER}
      THEN network_bypass_bytes+excluded.network_bypass_bytes END`);
  const counts=db.prepare(`UPDATE collector_stats SET last_seen=?,accepted_batches=accepted_batches+?,
    rejected_records=rejected_records+?,unmapped_records=unmapped_records+?,ambiguous_records=ambiguous_records+? WHERE id=1`);
  // Preserve the original interval predicate, including historical Stop,
  // IP reuse and the 180 second freshness grace for still-open sessions.
  // CROSS JOIN keeps the small endpoint array on the outside of the indexed
  // lookup. DISTINCT collapses repeated sessions owned by the same subscriber.
  const resolve=db.prepare(`SELECT DISTINCT j.key AS endpoint,s.subscriber_id
    FROM json_each(?) j CROSS JOIN sessions s
    WHERE s.nas_id=? AND s.framed_ip=(j.value ->> 0) AND s.started_at<=(j.value ->> 1)
      AND (s.ended_at>=(j.value ->> 2) OR (s.ended_at IS NULL AND s.last_seen>=(j.value ->> 3)))`);

  function ingest(batches){
    if(!Array.isArray(batches)||!batches.length||batches.length>packetLimit)fail(400,'Invalid flow packet group');
    const source=ip(batches[0].exporter_ip,'Exporter IP'),nas=exporter.get(source);
    if(!nas){
      run('UPDATE collector_stats SET rejected_batches=rejected_batches+1 WHERE id=1');
      fail(403,'Flow exporter is not registered');
    }
    let total=0;
    for(const batch of batches){
      if(batch.exporter_ip!==batches[0].exporter_ip||batch.nas_id!==undefined&&batch.nas_id!==nas.id)
        fail(403,'Flow exporter registration changed');
      text(batch.batch_id,'Flow batch ID',8,256);
      if(!Array.isArray(batch.records)||batch.records.length>10000)fail(400,'Flow batch must contain at most 10000 records');
      total+=batch.records.length;
    }
    if(batches.length>1&&total>recordLimit)fail(400,'Flow packet group is too large');
    const affected=new Set(),lookup=batchPlanLookup(),owners=new Map();
    const results=tx(()=>{
      if(exporter.get(source)?.id!==nas.id)fail(403,'Flow exporter is not registered');
      const received=Date.now(),stamp=iso(received),cutoff=nasReuseCutoff(nas);
      const daily=collectSplits(writeDay),hourly=collectSplits(writeHour),monthly=collectSplits(writeMonth);
      let rules,bypasses,counters,zone,accepted=0,rejected=0,unmapped=0,ambiguous=0;
      function charge(id,remote,direction,record){
        // Avoid reading plans, subnets and counter settings for traffic
        // belonging entirely to another RADIUS server.
        if(!rules){
          counters=referenceNases.countersEnabled(nas.id);
          zone=dailyResetTimezone();
          bypasses=all('SELECT cidr FROM bypasses');
          rules=policies.flowRules();
        }
        if(!owners.has(id))owners.set(id,subscriber.get(id));
        const owner=owners.get(id),plan=lookup(owner.plan_id),day=planDay(plan,record.end,zone);
        const bypass=!counters||bypasses.some(rule=>matchesCidr(remote,rule.cidr));
        const old=usage.get(id,day);
        const {chargeable_bytes:charged,bypass_bytes:free,free_time_bytes:freeTime,network_bypass_bytes:network,month}=policies.onFlow({
          sub:owner,plan,subscriber_id:id,remote_ip:remote,direction,bytes:record.bytes,
          base_bypass:bypass,counters_enabled:counters,started_at:record.startISO,
          ended_at:record.endISO,time:record.end,day,split_usage:true
        },rules);
        if(!Number.isSafeInteger((old?.chargeable_bytes??0)+charged)||!Number.isSafeInteger((old?.bypass_bytes??0)+free))
          fail(400,'Daily usage exceeds safe integer capacity');
        writeDailyUsage.run(id,day,charged,free,...directionValues(direction,charged,free));
        const hour=referenceTelemetry.recordFlow({subscriber_id:id,plan_id:plan.id,policy_day:day,timestamp:record.end,
          chargeable_bytes:charged,bypass_bytes:free,direction});
        if(free){
          daily.add(id,day,freeTime,network);
          monthly.add(id,month,freeTime,network);
          if(hour.recorded)hourly.add(id,hour.hour_utc,freeTime,network);
        }
        affected.add(id);
      }
      const result=batches.map(({records,batch_id})=>{
        const duplicate=!mark.run(source,batch_id,stamp).changes;
        const stats={duplicate,accepted:0,rejected:0,unmapped:0,ambiguous:0};
        if(duplicate)return stats;
        accepted++;
        const valid=[],endpoints=[];
        for(const record of records){
          try{
            const src=address(record.src),dst=address(record.dst);
            const bytes=integer(record.bytes,'Flow bytes',0,1000000000000000);
            const start=Date.parse(record.started_at),end=Date.parse(record.ended_at);
            if(!Number.isFinite(start)||!Number.isFinite(end)||start>end||end>received+300000||
                start<received-48*3600000||cutoff!==null&&start<cutoff){stats.rejected++;continue;}
            const startISO=iso(start),endISO=iso(end),fresh=iso(end-180000);
            endpoints.push([src,startISO,endISO,fresh],[dst,startISO,endISO,fresh]);
            valid.push({src,dst,bytes,end,startISO,endISO});
          }catch{stats.rejected++;}
        }
        const ids=new Array(endpoints.length);
        if(endpoints.length)for(const {endpoint,subscriber_id} of resolve.iterate(JSON.stringify(endpoints),nas.id)){
          ids[endpoint]=ids[endpoint]===undefined?subscriber_id:null;
        }
        for(let i=0;i<valid.length;i++){
          const from=ids[i*2],to=ids[i*2+1],record=valid[i];
          if(from===null||to===null){stats.ambiguous++;continue;}
          if(from===undefined&&to===undefined){stats.unmapped++;continue;}
          if(from!==undefined)charge(from,record.dst,'upload',record);
          if(to!==undefined&&to!==from)charge(to,record.src,'download',record);
          stats.accepted++;
        }
        rejected+=stats.rejected;unmapped+=stats.unmapped;ambiguous+=stats.ambiguous;
        return stats;
      });
      daily.flush();monthly.flush();hourly.flush();
      if(accepted)counts.run(stamp,accepted,rejected,unmapped,ambiguous);
      return result;
    });
    if(affected.size){
      try{service.reconcile([...affected]);}
      catch(error){error.flowCommitted=true;throw error;}
    }
    return results;
  }
  return {ingest,exporterId(value){try{return exporter.get(address(value))?.id??null;}catch{return null;}}};
}

// Bound memory and time in the queue, even on a low-volume exporter. A
// graceful shutdown drains pending packets before the database is closed.
export function createFlowQueue({ingest,onError,schedule=setTimeout,cancel=clearTimeout}){
  let pending=[],size=0,timer;
  function flush(){
    if(!pending.length)return;
    const packets=pending;
    pending=[];size=0;cancel(timer);timer=undefined;
    try{ingest(packets);}
    catch(error){
      if(packets.length===1||error.flowCommitted){onError(error,packets[0]);return;}
      // A bad datagram must not suppress unrelated accounting.
      for(const packet of packets){
        try{ingest([packet]);}catch(cause){onError(cause,packet);}
      }
    }
  }
  function push(packet){
    if(pending.length&&(pending[0].nas_id!==packet.nas_id||pending[0].exporter_ip!==packet.exporter_ip||
        size+packet.records.length>recordLimit))flush();
    pending.push(packet);size+=packet.records.length;
    if(pending.length===packetLimit||size>=recordLimit)flush();
    else if(pending.length===1)timer=schedule(flush,20);
  }
  return {push,flush};
}
