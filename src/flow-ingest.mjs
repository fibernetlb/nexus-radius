import { isIPv4 } from 'node:net';
import { normalizeIp, matchesCidr, compileNetworks, networkRuleReader } from './ip.mjs';
import { addDirectionValues } from './flow-directions.mjs';
import { WireFlow } from './netflow.mjs';

const address=value=>typeof value==='string'&&isIPv4(value)?value:normalizeIp(value);
const iso=time=>new Date(time).toISOString();
const packetLimit=16, recordLimit=512;
const ipv4Text=n=>(n>>>24)+'.'+((n>>>16)&255)+'.'+((n>>>8)&255)+'.'+(n&255);

function candidateSet(rows){
  if(rows.length>8192)return null;
  const ips=new Set();
  for(const {ip} of rows){
    ips.add(ip);
    if(isIPv4(ip)){
      const [a,b,c,d]=ip.split('.');
      ips.add(a*16777216+b*65536+c*256+Number(d));
    }
  }
  return ips;
}

// This index can only disprove ownership. Keep stopped and recovered sessions
// within the window and send older records to the full interval resolver.
// Never cache an owner, plan, time interval, usage decision or bypass result.
function addressCandidates(db){
  const revision=db.prepare('SELECT revision FROM flow_address_revisions WHERE nas_id=?');
  const hasTimeSignal=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='flow_address_time'").get();
  const recent=db.prepare(`SELECT DISTINCT framed_ip AS ip FROM sessions
    WHERE nas_id=? AND framed_ip IS NOT NULL AND coalesce(ended_at,last_seen)>=? LIMIT 8193`);
  // Bound the scan under the writer lock. For large histories, seek past
  // repeated addresses via sessions_ip_time as in the all-history resolver.
  const large=db.prepare('SELECT 1 FROM sessions WHERE nas_id=? AND framed_ip IS NOT NULL LIMIT 1 OFFSET 32768');
  const addresses=db.prepare(`WITH RECURSIVE known(ip) AS (
    SELECT min(framed_ip) FROM sessions WHERE nas_id=?
    UNION ALL
    SELECT (SELECT min(framed_ip) FROM sessions WHERE nas_id=? AND framed_ip>known.ip)
    FROM known WHERE ip IS NOT NULL LIMIT 8193
  ) SELECT ip FROM known WHERE ip IS NOT NULL`);
  const snapshots=new Map();
  function get(nas,received){
    const prior=snapshots.get(nas);
    if(!prior?.enabled)return null;
    const generation=revision.get(nas)?.revision??0;
    // For end >= floor + 180s a matching open session must have last_seen
    // >= floor. A matching closed session must have ended_at >= end. Use
    // whole UTC hours so flow_address_time sees every crossing of this floor.
    const floor=Math.floor((received-300000-180000)/3600000)*3600000;
    if(prior.generation===generation&&prior.floor===floor)return prior;
    // During reconnect bursts fall back to the full resolver rather than
    // rebuilding repeatedly or using even one stale negative answer.
    const now=performance.now();
    if(now<prior.retryAt)return null;
    const useWindow=hasTimeSignal&&!large.get(nas);
    const rows=useWindow?recent.all(nas,iso(floor).slice(0,13)):addresses.all(nas,nas);
    const current={enabled:true,generation,floor,ips:candidateSet(rows),
      appliesFrom:useWindow?floor+180000:-Infinity,retryAt:now+250};
    snapshots.set(nas,current);
    return current;
  }
  // Start with the full resolver. Build a set only when at least one in
  // eight valid records went unmapped. This is a cost hint, never evidence
  // of ownership. A replay or an invalid-only batch cannot change the hint.
  function observe(nas,unmapped,valid){
    if(!valid)return;
    const enabled=unmapped*8>=valid,prior=snapshots.get(nas);
    if(prior){prior.enabled=enabled;return;}
    if(!enabled)return;
    if(snapshots.size>=8)snapshots.delete(snapshots.keys().next().value);
    snapshots.set(nas,{enabled,retryAt:0});
  }
  return {get,observe};
}

function compileBypasses(rows){
  if(!rows.length)return ()=>false;
  try{
    const matches=compileNetworks([{subnets:rows.map(row=>row.cidr)}]);
    return remote=>matches(remote).length>0;
  }catch{
    // A malformed legacy entry never matched, but other rules still apply.
    return remote=>rows.some(row=>matchesCidr(remote,row.cidr));
  }
}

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
export function createFlowIngest({db,tx,run,fail,text,ip,integer,nasReuseCutoff,batchPlanLookup,
    planDay,dailyResetTimezone,writeDailyUsage,policies,referenceNases,referenceTelemetry,service}){
  const exporter=db.prepare('SELECT id,ip,exporter_ip,created_at FROM nas WHERE exporter_ip=? AND deleted_at IS NULL');
  const candidates=addressCandidates(db);
  const mark=db.prepare('INSERT INTO flow_batches(exporter_ip,batch_id,received_at) VALUES(?,?,?) ON CONFLICT(exporter_ip,batch_id) DO NOTHING');
  const bypasses=db.prepare('SELECT cidr FROM bypasses ORDER BY cidr');
  const bypassIndex=networkRuleReader(()=>bypasses.all(),compileBypasses);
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
  // Resolve each distinct endpoint once per transaction. The session and
  // the plan belong to the same SQLite snapshot. A flow must still fit a
  // single session, even when an address changes owners between datagrams.
  const resolve=db.prepare(`SELECT s.framed_ip,s.subscriber_id,s.started_at,s.ended_at,s.last_seen,u.plan_id
    FROM json_each(?) j CROSS JOIN sessions s
    LEFT JOIN subscribers u ON u.id=s.subscriber_id
    WHERE s.nas_id=? AND s.framed_ip=j.value AND s.started_at<=?
      AND (s.ended_at>=? OR (s.ended_at IS NULL AND s.last_seen>=?))`);
  function matchEndpoints(records,nasId,owners){
    const endpoints=new Map();
    let latestStart=-Infinity,earliestEnd=Infinity,earliestStart=Infinity,latestEnd=-Infinity;
    function track(ip,index){
      let indices=endpoints.get(ip);
      if(!indices)endpoints.set(ip,indices=[]);
      indices.push(index);
    }
    for(let i=0;i<records.length;i++){
      const record=records[i];
      latestStart=Math.max(latestStart,record.start);
      earliestEnd=Math.min(earliestEnd,record.end);
      earliestStart=Math.min(earliestStart,record.start);
      latestEnd=Math.max(latestEnd,record.end);
      if(record.fromCandidate)track(record.src,2*i);
      if(record.toCandidate)track(record.dst,2*i+1);
    }
    const ids=new Array(records.length*2);
    if(!records.length)return ids;
    const keys=JSON.stringify([...endpoints.keys()]);
    const first=iso(earliestStart),last=iso(latestEnd),fresh=iso(latestEnd-180000);
    for(const session of resolve.iterate(keys,nasId,iso(latestStart),iso(earliestEnd),iso(earliestEnd-180000))){
      // The common case needs just two comparisons for the entire interval.
      // Keep scanning other sessions so overlapping owners remain ambiguous.
      const covers=session.started_at<=first &&
        (session.ended_at===null?session.last_seen>=fresh:session.ended_at>=last);
      if(!owners.has(session.subscriber_id))owners.set(session.subscriber_id,{id:session.subscriber_id,plan_id:session.plan_id});
      for(const i of endpoints.get(session.framed_ip)){
        if(!covers){
          const record=records[i>>1];
          if(session.started_at>(record.startISO??=iso(record.start)))continue;
          if(session.ended_at===null){
            if(session.last_seen<(record.fresh??=iso(record.end-180000)))continue;
          }else if(session.ended_at<(record.endISO??=iso(record.end)))continue;
        }
        if(ids[i]===undefined)ids[i]=session.subscriber_id;
        else if(ids[i]!==session.subscriber_id)ids[i]=null;
      }
    }
    return ids;
  }

  function ingest(batches){
    if(!Array.isArray(batches)||!batches.length||batches.length>packetLimit)fail(400,'Invalid flow packet group');
    const source=ip(batches[0].exporter_ip,'Exporter IP'),registration=exporter.get(source);
    if(!registration){
      run('UPDATE collector_stats SET rejected_batches=rejected_batches+1 WHERE id=1');
      fail(403,'Flow exporter is not registered');
    }
    let total=0;
    for(const batch of batches){
      if(batch.exporter_ip!==batches[0].exporter_ip||batch.nas_id!==undefined&&batch.nas_id!==registration.id)
        fail(403,'Flow exporter registration changed');
      text(batch.batch_id,'Flow batch ID',8,256);
      if(!Array.isArray(batch.records)||batch.records.length>10000)fail(400,'Flow batch must contain at most 10000 records');
      total+=batch.records.length;
    }
    if(batches.length>1&&total>recordLimit)fail(400,'Flow packet group is too large');
    const affected=new Set(),lookup=batchPlanLookup(),owners=new Map();
    // A caller's outer transaction may roll back and reuse a revision.
    // Publish candidates only from a top-level BEGIN IMMEDIATE snapshot.
    const outer=db.isTransaction;
    const results=tx(()=>{
      // A NAS edit can commit while this writer waits for the transaction.
      const nas=exporter.get(source);
      if(nas?.id!==registration.id)fail(403,'Flow exporter is not registered');
      const received=Date.now(),stamp=iso(received),cutoff=nasReuseCutoff(nas);
      const scope=outer===false?candidates.get(nas.id,received):null;
      const daily=collectSplits(writeDay),hourly=collectSplits(writeHour),monthly=collectSplits(writeMonth);
      const totals=new Map(),days=new Map();
      let rules,bypassMatch,counters,zone,policyWrites,hourWrites,accepted=0,rejected=0,unmapped=0,ambiguous=0;
      function charge(id,remote,direction,record){
        // Avoid reading plans, subnets and counter settings for traffic
        // belonging entirely to another RADIUS server.
        if(!rules){
          counters=referenceNases.countersEnabled(nas.id);
          zone=dailyResetTimezone();
          bypassMatch=bypassIndex();
          rules=policies.flowRules();
          policyWrites=policies.createFlowWrites(zone);
          hourWrites=referenceTelemetry.createFlowWrites();
        }
        const owner=owners.get(id),plan=lookup(owner.plan_id),minute=Math.floor(record.end/60000);
        // The reset timezone is common to this transaction. Use the actual
        // UTC minute, so repeated local times at DST transitions stay distinct.
        if(!days.has(minute))days.set(minute,planDay(plan,record.end,zone));
        const day=days.get(minute),key=id+'|'+day,bypass=!counters||bypassMatch(remote);
        let bucket=totals.get(key);
        if(!bucket){
          bucket={id,day,charged:0,free:0};
          totals.set(key,bucket);
        }
        const {chargeable_bytes:charged,bypass_bytes:free,free_time_bytes:freeTime,network_bypass_bytes:network,month}=policies.onFlow({
          sub:owner,plan,subscriber_id:id,remote_ip:remote,direction,bytes:record.bytes,
          base_bypass:bypass,counters_enabled:counters,time:record.end,day,split_usage:true
        },rules,policyWrites);
        bucket.charged+=charged;
        bucket.free+=free;
        if(!Number.isSafeInteger(bucket.charged)||!Number.isSafeInteger(bucket.free))
          fail(400,'Daily usage exceeds safe integer capacity');
        bucket.directions=addDirectionValues(bucket.directions,direction,charged,free);
        const hour=referenceTelemetry.recordFlow({subscriber_id:id,plan_id:plan.id,policy_day:day,timestamp:record.end,
          chargeable_bytes:charged,bypass_bytes:free,direction},hourWrites);
        if(free){
          daily.add(id,day,freeTime,network);
          monthly.add(id,month,freeTime,network);
          if(hour.recorded)hourly.add(id,hour.hour_utc,freeTime,network);
        }
        affected.add(id);
      }
      const valid=[];
      let observed=0;
      const result=batches.map(({records,batch_id})=>{
        const duplicate=!mark.run(source,batch_id,stamp).changes;
        const stats={duplicate,accepted:0,rejected:0,unmapped:0,ambiguous:0};
        if(duplicate)return stats;
        accepted++;
        for(const record of records){
          try{
            const compact=record instanceof WireFlow;
            let src=compact?record.src:address(record.src),dst=compact?record.dst:address(record.dst);
            const bytes=integer(record.bytes,'Flow bytes',0,1000000000000000);
            const start=compact?record.start:Date.parse(record.started_at);
            const end=compact?record.end:Date.parse(record.ended_at);
            if(!Number.isFinite(start)||!Number.isFinite(end)||start>end||end>received+300000||
                start<received-48*3600000||cutoff!==null&&start<cutoff){stats.rejected++;continue;}
            const ips=scope&&end>=scope.appliesFrom?scope.ips:null;
            const fromCandidate=!ips||ips.has(src),toCandidate=!ips||ips.has(dst);
            if(!fromCandidate&&!toCandidate){stats.unmapped++;unmapped++;continue;}
            // Keep the original remote endpoint for bypass, counters and queues.
            if(compact){src=ipv4Text(src);dst=ipv4Text(dst);}
            valid.push({src,dst,bytes,start,end,stats,fromCandidate,toCandidate});
          }catch{stats.rejected++;}
        }
        observed+=records.length-stats.rejected;
        rejected+=stats.rejected;
        return stats;
      });
      const ids=matchEndpoints(valid,nas.id,owners);
      for(let i=0;i<valid.length;i++){
        const from=ids[i*2],to=ids[i*2+1],record=valid[i];
        if(from===null||to===null){record.stats.ambiguous++;ambiguous++;continue;}
        if(from===undefined&&to===undefined){record.stats.unmapped++;unmapped++;continue;}
        if(from!==undefined)charge(from,record.dst,'upload',record);
        if(to!==undefined&&to!==from)charge(to,record.src,'download',record);
        record.stats.accepted++;
      }
      // Split rows reference their parent totals. Flush those first, in
      // this same transaction, before reconciliation can observe any changes.
      // Each delta was checked above. The guarded UPSERT checks the stored
      // sum without a separate SELECT. A refused increment aborts the group.
      for(const row of totals.values()){
        if(writeDailyUsage.run(row.id,row.day,row.charged,row.free,...row.directions).changes!==1)
          fail(400,'Daily usage exceeds safe integer capacity');
      }
      policyWrites?.flush();
      hourWrites?.flush();
      daily.flush();monthly.flush();hourly.flush();
      if(accepted)counts.run(stamp,accepted,rejected,unmapped,ambiguous);
      if(outer===false)candidates.observe(nas.id,unmapped,observed);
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
  const locked=error=>[5,6].includes(error.errcode&255); // SQLITE_BUSY / SQLITE_LOCKED
  function flush(){
    if(!pending.length)return;
    const packets=pending;
    pending=[];size=0;cancel(timer);timer=undefined;
    try{ingest(packets);}
    catch(error){
      // Contention affects the whole transaction. Retry the uncommitted
      // group once without multiplying SQLite's wait by the packet count.
      if(locked(error)&&!error.flowCommitted){
        try{ingest(packets);return;}
        catch(retry){
          if(locked(retry)&&!retry.flowCommitted){
            for(const packet of packets)onError(retry,packet);
            return;
          }
          error=retry;
        }
      }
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
