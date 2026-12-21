// Standalone, opt-in job. Never invoked by the RADIUS or update processes.
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isIPv4 } from 'node:net';
import { request } from 'node:https';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';

function requireEvidence(ok) {
  if (!ok) throw Error('Incomplete or ambiguous accounting evidence');
}
function instant(value) {
  const ms = Date.parse(value);
  requireEvidence(Number.isFinite(ms) && new Date(ms).toISOString() === value);
  return ms;
}
function validText(value) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= 253 && !/[\x00-\x1f\x7f]/.test(value);
}
const iso = ms => new Date(ms).toISOString();

export function snapshot(path, window, now = Date.now()) {
  const {start, end, nas} = window;
  requireEvidence(window.coverageVerified === true && window.addressHistoryVerified === true &&
    isIPv4(nas) && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
    start >= 1e9 && start < end && end <= 4e9 && end-start <= 3600 && end*1000 <= now-180000);
  const lo=start*1000, hi=end*1000;
  const db=new DatabaseSync(path,{readOnly:true,timeout:250});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    // Keep unbound rows in the candidate set. Never filter by requested username.
    const rows=db.prepare(`SELECT t.id,t.subscriber_id,t.acct_session_id sid,t.framed_ip ip,
      t.started_at,t.last_seen,r.username,r.nas_ip,n.ip current_ip
      FROM sessions t LEFT JOIN nas n ON n.id=t.nas_id
      LEFT JOIN accounting_admissions a ON a.session_id=t.id
      LEFT JOIN reference_auth_reply_events r ON r.id=a.reply_id AND r.nas_id=t.nas_id
        AND r.subscriber_id=t.subscriber_id AND r.reply_code='Access-Accept'
      WHERE (n.ip=? OR r.nas_ip=? OR n.id IS NULL)
        AND t.started_at < ? AND t.last_seen >= ?
      ORDER BY t.framed_ip,t.started_at,t.id LIMIT 100001`).all(nas,nas,iso(hi),iso(lo));
    requireEvidence(rows.length>0 && rows.length<=100000);
    const evidence=db.prepare(`SELECT observed_at,counter_reset FROM reference_accounting_samples
      WHERE session_id=? AND subscriber_id=? AND observed_at BETWEEN ? AND ?
      ORDER BY observed_at LIMIT 10001`);
    const sessions=[],previous=new Map(),ids=new Set();
    for(const row of rows) {
      const {username,ip,sid}=row;
      const a=instant(row.started_at), b=instant(row.last_seen);
      requireEvidence(b>=a && b<=now);
      if(b===lo) continue;
      const first=Math.max(a,lo), last=Math.min(b,hi);
      // last_seen is the maximum bound, even for administrative closes.
      requireEvidence(row.nas_ip===nas && row.current_ip===nas && validText(username) &&
        validText(sid) && isIPv4(ip) && ip!=='0.0.0.0' && !ids.has(sid) &&
        first<last && (previous.get(ip)??0)<=first);
      const samples=evidence.all(row.id,row.subscriber_id,iso(first-180000),iso(last+180000));
      requireEvidence(samples.length>0 && samples.length<=10000);
      let prior=null;
      for(const sample of samples) {
        const at=instant(sample.observed_at);
        if(at<=first) { prior=at; continue; }
        requireEvidence(prior!==null && at>prior && at-prior<=180000 && !sample.counter_reset);
        prior=at;
        if(at>=last) break;
      }
      requireEvidence(prior!==null && prior>=last);
      previous.set(ip,last);
      ids.add(sid);
      sessions.push({username,nas,ip,sid,start_us:first*1000,end_us:last*1000,verified:true});
    }
    requireEvidence(sessions.length>0);
    return {schema:2,complete:true,coverage_start_us:lo*1000,coverage_end_us:hi*1000,sessions};
  } finally { db.close(); }
}

export function send(report, receiver, tls, transport=request) {
  requireEvidence(isIPv4(receiver) && receiver.startsWith('192.168.') && tls.ca && tls.cert && tls.key);
  const data=Buffer.from(JSON.stringify(report));
  const digest=createHash('sha256').update(data).digest('hex');
  return new Promise((resolve,reject)=>{
    const req=transport({hostname:receiver,port:443,method:'PUT',agent:false,
      path:'/nexus-sessions/'+digest+'.json',ca:tls.ca,cert:tls.cert,key:tls.key,
      rejectUnauthorized:true,minVersion:'TLSv1.2',
      headers:{'Content-Type':'application/json','Content-Length':data.length,'If-None-Match':'*'}},res=>{
      res.resume();
      res.on('error',reject);
      res.on('end',()=>res.statusCode===201 ? resolve() : reject(Error('Snapshot not accepted')));
    });
    const deadline=setTimeout(()=>req.destroy(Error('Upload timed out')),15000);
    req.once('close',()=>clearTimeout(deadline));
    req.once('error',reject);
    req.end(data);
  });
}

export async function run(args) {
  if(args.length!==2 || args[0]!=='--publish') return 'Exporter disabled';
  const stat=lstatSync(args[1]);
  requireEvidence(stat.isFile() && stat.uid===0 && !(stat.mode & 0o022));
  const config=JSON.parse(readFileSync(args[1],'utf8'));
  if(config.enabled!==true) return 'Exporter disabled';
  const report=snapshot(config.database,config);
  const read=name=>readFileSync(config[name]);
  await send(report,config.receiver,{ca:read('ca'),cert:read('cert'),key:read('key')});
  return 'Session snapshot accepted';
}
if((import.meta.main || (process.argv[1] && import.meta.url===pathToFileURL(realpathSync.native(process.argv[1])).href))) {
  try { console.log(await run(process.argv.slice(2))); }
  catch { console.error('Session export failed. Check coverage, configuration and receiver.');process.exitCode=1; }
}
