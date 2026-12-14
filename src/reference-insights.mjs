import os from 'node:os';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { hashPassword, verifyPassword } from './security.mjs';

export function createReferenceInsights({get,all,run,tx,check,audit,service,fail,dbPath}) {
  const cpuTotals=()=>os.cpus().reduce((sum,cpu)=>({idle:sum.idle+cpu.times.idle,total:sum.total+Object.values(cpu.times).reduce((a,b)=>a+b,0)}),{idle:0,total:0});
  let previousCpu=cpuTotals();
  function cpuPercent(){const current=cpuTotals(),total=current.total-previousCpu.total,idle=current.idle-previousCpu.idle;previousCpu=current;return total>0&&idle>=0?Math.max(0,Math.min(100,100*(1-idle/total))):null;}
  const clean = value => value == null ? '' : String(value);
  const day = value => clean(value).slice(0,10);
  const scope = actor => actor.role === 'admin' ? ['',[]] : [' AND reseller_id=?',[actor.reseller_id]];
  function dates(query) {
    const start=query.start||query.from||'0000-01-01',end=query.end||query.to||'9999-12-31';
    if(!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||start>end)fail(400,'Choose a valid start and end date');
    return value=>day(value)>=start&&day(value)<=end;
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
      if(typeof body.new_password!=='string'||body.new_password.length<12||body.new_password.length>256)fail(400,'Use a new password of12–256 characters');
      tx(()=>{run('UPDATE operators SET password_hash=? WHERE id=?',hashPassword(body.new_password),actor.id);run('DELETE FROM login_sessions WHERE operator_id=?',actor.id);audit(actor,'Account password changed',actor.id);});
      return {data:{changed:true,sign_in_required:true}};
    }
    if(method!=='GET'||(!path.startsWith('/reports/')&&!['/overview','/audit','/transactions','/report'].includes(path)))return undefined;
    check(actor);const within=dates(query),users=service.listSubscribers(actor),invoices=service.listInvoices(actor),sessions=service.listSessions(actor);
    const selectedUsers=users.filter(u=>(!query.service_id||u.plan_id===query.service_id)&&(!query.reseller_id||u.reseller_id===query.reseller_id));
    const ids=new Set(selectedUsers.map(u=>u.id)),usernames=new Set(selectedUsers.map(u=>u.username)),userById=new Map(users.map(u=>[u.id,u]));
    const auditRows=()=>{const [where,args]=scope(actor);return all(`SELECT a.*,o.name operator_name FROM audit a LEFT JOIN operators o ON o.id=a.operator_id WHERE 1=1${where.replace('reseller_id','a.reseller_id')} ORDER BY a.created_at DESC LIMIT 10000`,...args).filter(x=>within(x.created_at));};
    const result=(items,extra={})=>({data:{items,total:items.length,...extra}});
    if(path==='/audit')return result(auditRows());
    if(path==='/transactions')return result(invoices.filter(x=>within(x.created_at)).map(x=>({...x,type:x.kind,username:userById.get(x.subscriber_id)?.username})));
    if(path==='/overview') {
      const overview=service.overview(actor),groups=new Map();
      for(const u of users) {const key=u.plan_id;if(!groups.has(key))groups.set(key,{id:key,name:u.plan_name,users:0,fup:0});const g=groups.get(key);g.users++;if(u.fup)g.fup++;}
      const months=Array.from({length:6},(_,i)=>new Date(Date.UTC(new Date().getUTCFullYear(),new Date().getUTCMonth()-5+i,1)).toISOString().slice(0,7));
      let disk=null;try{if(dbPath!==':memory:'){const stat=statfsSync(dirname(dbPath));disk=100*(1-stat.bavail/stat.blocks);}}catch{}
      return {data:{...overview,updated_at:overview.generated_at,currency:overview.metrics.income_currency,growth:months.map(month=>({month,new:users.filter(u=>clean(u.created_at).startsWith(month)).length,expired:users.filter(u=>clean(u.valid_until).startsWith(month)&&Date.parse(u.valid_until)<=Date.now()).length})),growth_basis:'Current subscriber creation and current expiry dates; earlier renewal expiry dates are not retained.',top_services:[...groups.values()].sort((a,b)=>b.users-a.users).slice(0,5),fup:{users:overview.metrics.fup,active:overview.metrics.active,by_service:[...groups.values()].map(g=>({name:g.name,users:g.fup}))},server:actor.role==='admin'?{uptime_seconds:os.uptime(),cpu_percent:cpuPercent(),memory_percent:100*(1-os.freemem()/os.totalmem()),disk_percent:disk}:{}}};
    }
    if(path==='/reports/ip-audit')return result(sessions.filter(s=>(!query.ip||s.framed_ip===query.ip)&&within(s.started_at)&&usernames.has(s.username)),{basis:'RADIUS accounting sessions retained by this server.'});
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
    if(path==='/report')return result(invoices.filter(x=>within(x.created_at)&&ids.has(x.subscriber_id)),{basis:'Issued prepaid invoices, including recorded manual payment time. Wallet transfers are available in Wallet Transactions.'});
    return undefined;
  }
  return {handle};
}
