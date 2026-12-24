import os from 'node:os';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { resellerPassword, hashPassword, verifyPassword } from './security.mjs';
import { normalizeIp } from './ip.mjs';
import { localAdmission } from './accounting-recovery.mjs';

export function createReferenceInsights({get,all,run,tx,check,audit,service,fail,dbPath}) {
  const cpuTotals=()=>os.cpus().reduce((sum,cpu)=>({idle:sum.idle+cpu.times.idle,total:sum.total+Object.values(cpu.times).reduce((a,b)=>a+b,0)}),{idle:0,total:0});
  let previousCpu=cpuTotals();
  function cpuPercent(){const current=cpuTotals(),total=current.total-previousCpu.total,idle=current.idle-previousCpu.idle;previousCpu=current;return total>0&&idle>=0?Math.max(0,Math.min(100,100*(1-idle/total))):null;}
  const clean = value => value == null ? '' : String(value);
  const day = value => clean(value).slice(0,10);
  const scope = actor => actor.role === 'admin' ? ['',[]] : [' AND reseller_id=?',[actor.reseller_id]];
  function dateBounds(query) {
    const start=query.start||query.from||'0000-01-01',end=query.end||query.to||'9999-12-31';
    if(!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||start>end)fail(400,'Choose a valid start and end date');
    return {start,end};
  }
  function dates(query) {
    const {start,end}=dateBounds(query);
    return value=>day(value)>=start&&day(value)<=end;
  }
  function transactions(actor,query) {
    const identifiers=['reseller_id','service_id','subscriber_id'];
    for(const [key,value] of Object.entries(query)){
      if(typeof value!=='string'||value.length>128)fail(400,'Invalid transaction filter value');
      if(identifiers.includes(key)){
        if(!/^[A-Za-z0-9_-]+$/.test(value))fail(400,'Invalid transaction filter identifier');
      } else if(['from','to','start','end'].includes(key)){
        const time=Date.parse(value+'T00:00:00Z');
        if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==value)fail(400,'Invalid transaction date');
      } else if(key==='status'){
        if(!['all','pending','paid','cancelled'].includes(value))fail(400,'Invalid invoice status');
      } else fail(400,'Unsupported transaction filter');
    }
    if((query.start&&query.from)||(query.end&&query.to))fail(400,'Specify each transaction date only once');
    if(actor.role!=='admin'&&query.reseller_id&&query.reseller_id!==actor.reseller_id)fail(404,'Reseller not found');
    const within=dates(query);
    const items=service.listInvoices(actor,Date.now(),query.subscriber_id??null).filter(x=>within(x.created_at)
      &&(!query.reseller_id||x.reseller_id===query.reseller_id)
      &&(!query.status||query.status==='all'||x.status===query.status)
      &&(!query.service_id||x.plan_id===query.service_id))
      .map(x=>({...x,type:x.kind}));
    return {data:{items,total:items.length,basis:'Invoices by UTC issue date and the service recorded on each invoice.'}};
  }
  function ipAudit(actor,query) {
    for(const [key,value] of Object.entries(query)){
      if(!['start','end','from','to','service_id','reseller_id','ip'].includes(key)||typeof value!=='string'||value.length>128)
        fail(400,'Invalid IP audit filter');
    }
    const {start,end}=dateBounds(query);
    for(const value of [start,end]){
      const parsed=Date.parse(value+'T00:00:00.000Z');
      if(!Number.isFinite(parsed)||day(new Date(parsed).toISOString())!==value)fail(400,'Choose valid UTC calendar dates');
    }
    const now=Date.now(),threshold=new Date(now-180000).toISOString(),stamp=new Date(now).toISOString();
    const fresh='n.deleted_at IS NULL AND t.ended_at IS NULL AND t.last_seen>? AND t.last_seen<=?';
    const conditions=['t.framed_ip IS NOT NULL','t.started_at<=?'];
    const args=[end+'T23:59:59.999Z'];
    // An unclosed session provides evidence up to its last accounting event.
    // Only a fresh session on an active NAS can extend the interval through now.
    const lower=start+'T00:00:00.000Z';
    if(lower<=stamp){
      conditions.push(`(COALESCE(t.ended_at,t.last_event)>=? OR (${fresh}))`);
      args.push(lower,threshold,stamp);
    }else{
      conditions.push('COALESCE(t.ended_at,t.last_event)>=?');
      args.push(lower);
    }
    if(actor.role!=='admin'){conditions.push('s.reseller_id=?');args.push(actor.reseller_id);}
    if(query.reseller_id){conditions.push('s.reseller_id=?');args.push(query.reseller_id);}
    if(query.service_id){conditions.push('s.plan_id=?');args.push(query.service_id);}
    if(query.ip){
      let address;
      try{address=normalizeIp(query.ip.trim());}catch{fail(400,'Enter an IPv4 or IPv6 address');}
      conditions.push('t.framed_ip=?');args.push(address);
    }
    const rows=all(`SELECT t.id,t.acct_session_id session_id,t.framed_ip,s.username,s.name subscriber_name,
      t.started_at,t.ended_at,t.last_event,t.last_seen,t.session_time,t.input_bytes,t.output_bytes,
      n.name nas_name,n.ip nas_ip,t.nas_id,s.reseller_id,n.deleted_at nas_deleted_at,
      (${fresh} AND ${localAdmission('t')}) online,COUNT(*) OVER () match_count
      FROM sessions t JOIN subscribers s ON s.id=t.subscriber_id JOIN nas n ON n.id=t.nas_id
      WHERE ${conditions.join(' AND ')} ORDER BY t.started_at DESC,t.id DESC LIMIT 1000`,threshold,stamp,...args);
    const total=rows[0]?.match_count??0,truncated=total>rows.length;
    const items=rows.map(({match_count,online,...row})=>({...row,online:Boolean(online)}));
    const basis='Retained RADIUS address assignments overlapping the selected UTC dates. Stale sessions without a stop end at the last accounting event.'+
      (truncated?` Showing the latest ${items.length} of ${total} matches. Narrow the filters to see older sessions.`:'');
    return {data:{items,total,truncated,basis}};
  }
  // Use the same scoped snapshot and timestamp as the dashboard totals.
  // Rebuilding the directory here doubles the work on large installations.
  function dashboard(actor,overview,users,now) {
    const current=new Date(now),groups=new Map(),byMonth=new Map();
    for(let i=5;i>=0;i--){
      const month=new Date(Date.UTC(current.getUTCFullYear(),current.getUTCMonth()-i,1)).toISOString().slice(0,7);
      byMonth.set(month,{month,new:0,expired:0});
    }
    const archived=new Set(all('SELECT subscriber_id FROM reference_subscriber_profiles WHERE archived_at IS NOT NULL').map(row=>row.subscriber_id));
    const assigned=new Map();
    for(const u of users) {
      const key=u.plan_id;
      if(!archived.has(u.id)){
        if(!assigned.has(key))assigned.set(key,{id:key,name:u.plan_name,users:0,fup:0});
        const record=assigned.get(key);
        record.users++;
        if(u.fup)record.fup++;
      }
      if(!groups.has(key))groups.set(key,{id:key,name:u.plan_name,users:0,fup:0});
      const g=groups.get(key);g.users++;if(u.fup)g.fup++;
      const created=byMonth.get(clean(u.created_at).slice(0,7)),expiry=byMonth.get(clean(u.valid_until).slice(0,7));
      if(created)created.new++;
      if(expiry&&Date.parse(u.valid_until)<=now)expiry.expired++;
    }
    let disk=null;try{if(dbPath!==':memory:'){const stat=statfsSync(dirname(dbPath));disk=100*(1-stat.bavail/stat.blocks);}}catch{}
    return {...overview,metrics:{...overview.metrics,offline:users.filter(u=>u.active&&!u.online&&!archived.has(u.id)).length,new_this_month:users.filter(u=>u.new_this_month&&!archived.has(u.id)).length},updated_at:overview.generated_at,currency:overview.metrics.income_currency,
      growth:[...byMonth.values()],growth_basis:'Current subscriber creation and current expiry dates; earlier renewal expiry dates are not retained.',
      top_services:[...assigned.values()].sort((a,b)=>b.users-a.users||a.name.localeCompare(b.name)),
      fup:{users:overview.metrics.fup,active:overview.metrics.active,by_service:[...groups.values()].map(g=>({name:g.name,users:g.fup}))},
      server:actor.role==='admin'?{uptime_seconds:os.uptime(),cpu_percent:cpuPercent(),memory_percent:100*(1-os.freemem()/os.totalmem()),disk_percent:disk}:{}};
  }
  function handle({actor,method,path,body={},query={}}) {
    if(path==='/account' && method==='GET') {check(actor);return {data:{id:actor.id,name:actor.name,email:actor.email,role:actor.role}};}
    if(path==='/account' && method==='PATCH') {
      check(actor);if(Object.keys(body).some(k=>!['name','email'].includes(k)))fail(400,'Unsupported account setting');
      const name=body.name??actor.name,email=body.email??actor.email;
      if(typeof name!=='string'||!name.trim()||name.length>160||typeof email!=='string'||!email.trim()||email.length>254||/[\x00-\x1f\x7f]/.test(name+email))fail(400,'Enter a valid name and login');
      tx(()=>{run('UPDATE operators SET name=?,email=? WHERE id=?',name.trim(),email.trim().toLowerCase(),actor.id);audit(actor,'Account profile updated',actor.id);});
      return {data:{id:actor.id,name:name.trim(),email:email.trim().toLowerCase(),role:actor.role}};
    }
    if(path==='/account/password' && method==='POST') {
      check(actor);if(Object.keys(body).some(k=>!['current_password','new_password'].includes(k)))fail(400,'Unsupported password setting');
      const row=get('SELECT password_hash FROM operators WHERE id=?',actor.id);
      if(typeof body.current_password!=='string'||body.current_password.length>1024||!verifyPassword(body.current_password,row.password_hash))fail(403,'Current password is incorrect');
      if(actor.role==='reseller'&&!actor.read_only)resellerPassword(body.new_password);
      else if(typeof body.new_password!=='string'||body.new_password.length<12||body.new_password.length>256)fail(400,'Use a new password of12–256 characters');
      tx(()=>{run('UPDATE operators SET password_hash=? WHERE id=?',hashPassword(body.new_password),actor.id);run('DELETE FROM login_sessions WHERE operator_id=?',actor.id);audit(actor,'Account password changed',actor.id);});
      return {data:{changed:true,sign_in_required:true}};
    }
    if(method!=='GET'||(!path.startsWith('/reports/')&&!['/overview','/audit','/transactions','/report'].includes(path)))return undefined;
    check(actor);
    if(path==='/reports/ip-audit')return ipAudit(actor,query);
    if(path==='/transactions')return transactions(actor,query);
    const within=dates(query);
    const auditRows=()=>{const [where,args]=scope(actor);return all(`SELECT a.*,o.name operator_name FROM audit a LEFT JOIN operators o ON o.id=a.operator_id WHERE 1=1${where.replace('reseller_id','a.reseller_id')} ORDER BY a.created_at DESC LIMIT 10000`,...args).filter(x=>within(x.created_at));};
    const result=(items,extra={})=>({data:{items,total:items.length,...extra}});
    if(path==='/audit')return result(auditRows());
    if(path==='/overview')return {data:service.overview(actor,dashboard)};
    const selectedUsers=service.listSubscribers(actor).filter(u=>(!query.service_id||u.plan_id===query.service_id)&&(!query.reseller_id||u.reseller_id===query.reseller_id));
    if(path==='/reports/heavy-users') {
      const above=Number(query.above_percent??0);if(!Number.isFinite(above)||above<0||above>10000)fail(400,'Above percentage must be0–10000');
      return result(selectedUsers.filter(u=>!above||u.quota_bytes>0&&u.used_bytes/u.quota_bytes*100>=above).map(u=>({...u,used_gb:u.used_bytes/1e9,today_percent:u.quota_bytes?100*u.used_bytes/u.quota_bytes:null})),{basis:'Current policy-day accepted flow usage; historical peak and billing-cycle percentages are unavailable.'});
    }
    if(path==='/reports/new-vs-expired') {
      const groups=new Map();for(const u of selectedUsers){const key=u.reseller_id||'';if(!groups.has(key))groups.set(key,{reseller_id:key,reseller:u.reseller_name||'Direct',new:0,expired:0});const g=groups.get(key);if(within(u.created_at))g.new++;if(u.valid_until&&within(u.valid_until)&&Date.parse(u.valid_until)<=Date.now())g.expired++;}
      return result([...groups.values()].map(g=>({...g,net:g.new-g.expired})),{basis:'Current subscriber creation and current expiry dates; renewed expiry history is unavailable.'});
    }
    if(path==='/reports/fup-per-reseller') {
      const groups=new Map();for(const u of selectedUsers){const key=u.reseller_id||'';if(!groups.has(key))groups.set(key,{reseller_id:key,reseller:u.reseller_name||'Direct',users:0,hit_fup:0});const g=groups.get(key);g.users++;if(u.fup)g.hit_fup++;}
      return result([...groups.values()].map(g=>({...g,percent:g.users?100*g.hit_fup/g.users:0})),{basis:'Current FUP state; event totals and trends require retained policy transition history.'});
    }
    if(['/reports/active-users','/reports/online-users-per-service','/reports/plan-analysis'].includes(path)) {
      const groups=new Map();for(const u of selectedUsers){const key=u.plan_id;if(!groups.has(key))groups.set(key,{service_id:key,service:u.plan_name,total:0,online:0,active:0,used_bytes:0});const g=groups.get(key);g.total++;if(u.online)g.online++;if(u.active)g.active++;g.used_bytes+=u.used_bytes||0;}
      return result([...groups.values()],{basis:'Current snapshot. Historical online/active snapshots were not recorded before this feature was installed.'});
    }
    if(path==='/report'){
      const ids=new Set(selectedUsers.map(u=>u.id));
      return result(service.listInvoices(actor).filter(x=>within(x.created_at)&&ids.has(x.subscriber_id)),{basis:'Issued prepaid invoices, including recorded payment time. Wallet transfers are available in Wallet Transactions.'});
    }
    return undefined;
  }
  return {handle};
}
