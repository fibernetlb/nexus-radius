import {mountHostGuard} from './host-guard.js';

const descriptions={
  repeated:'Five failed sign-ins from one address',
  blocked:'Sign-in rate limit reached',
  recovery:'Recovery code used',
  after_failures:'Successful sign-in after repeated failures',
  many_failures:'30 failed sign-ins across the dashboard in 15 minutes'
};
function node(tag,css,text){
  const n=document.createElement(tag);
  if(css)n.className=css;
  if(text!=null)n.textContent=text;
  return n;
}
function action(label,click){
  const b=node('button','btn small',label);
  b.type='button';
  b.addEventListener('click',click);
  return b;
}
const state=(text,ok)=>node('span','security-state'+(ok?' is-protected':''),text);
const when=value=>new Date(value).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
export function mountSecurityControls(container,{api,toast,onUnreadCount,actor}){
  let stopped=false,pending=false;
  const summary=node('section','sc-summary'),host=node('section');
  summary.setAttribute('aria-label','Login alerts and database protection');
  const refresh=action('Refresh',()=>update()),top=node('div','security-identity');
  top.append(node('h3','title-3','Sign-in alerts'),refresh);
  const detail=node('div','sc-detail');
  detail.append(node('p','security-note','Checking recent sign-ins…'));
  summary.append(top,detail);
  container.replaceChildren(summary,host);
  const allowed=key=>actor?.role==='admin'||!actor||(!actor.read_only&&actor.navigation_permissions?.includes(key));
  const endGuard=allowed('manage_host_security')?mountHostGuard(host,{api,toast}):null;
  if(!allowed('manage_security_alerts')){summary.remove();return ()=>endGuard?.();}
  function show({items=[],unread_count,storage_error,backups:b,database:db}){
    onUnreadCount?.(unread_count);
    const fragment=document.createDocumentFragment();
    if(storage_error)fragment.append(node('p','form-error','Recent sign-in alerts could not be saved.'));
    if(items.length){
      const tools=node('div','security-identity');
      tools.append(node('span','security-note',unread_count+' unread · last 30 days'));
      if(unread_count)tools.append(action('Mark all as read',()=>update(items[0].seq)));
      const events=node('ol','sc-alerts');
      for(const item of items){
        const li=node('li',item.seen_at?'':'sc-unread');
        li.append(node('strong',null,descriptions[item.event]||'Sign-in activity'),node('span','sc-ip',item.peer||'All sources'),node('time',null,when(item.occurred_at)));
        events.append(li);
      }
      fragment.append(tools,events);
    }else fragment.append(node('p','security-note','No alerts in the last 30 days. Repeated failures and recovery code use appear here.'));
    if(b){
      const row=node('div','security-identity sc-divider');
      const ok=!!(b.enabled&&!b.last_error&&b.last_verified_at);
      row.append(node('h3','title-3','Encrypted backups'),state(!b.enabled?'Off':b.running?'Verifying…':b.last_error?'Check backup':ok?'Verified':'Scheduled',ok));
      fragment.append(row);
      const desc=b.enabled?[
        'Daily · '+b.retained+' of '+b.retention+' local copies',
        b.last_verified_at?'Last verified '+when(b.last_verified_at):'Awaiting first verification',
        b.next_run_at?'Next check '+when(b.next_run_at):''
      ].filter(Boolean).join(' · '):'Backups are available on an installed RADIUS server.';
      fragment.append(node('p','security-note',desc));
      if(b.last_error)fragment.append(node('p','form-error',b.last_error));
      const info=node('details','sc-includes');
      info.append(node('summary',null,'What is backed up?'),node('p','security-note','Accounts, services, NAS settings, payments, usage totals and audit records are kept. Temporary sessions, diagnostic history and telemetry are omitted. Keep a protected copy of the server encryption key separately and move encrypted copies off the server for disaster recovery.'));
      fragment.append(info);
    }
    if(db){
      const row=node('div','security-identity sc-divider');
      row.append(node('h3','title-3','SQLite runtime policy'),state(db.authorizer?'Active':'Limited',db.authorizer));
      fragment.append(row);
      if(!db.authorizer)fragment.append(node('p','security-note','The installed Node.js runtime lacks SQLite authorization support. Update Node.js to enable this additional safeguard.'));
    }
    detail.replaceChildren(fragment);
  }
  async function update(through){
    if(stopped||pending)return;
    pending=true;refresh.disabled=true;
    try{
      const payload=through?await api('/security/acknowledge',{method:'POST',body:{through}}):await api('/security/summary');
      if(!stopped)show(payload);
    }catch(error){
      if(!stopped)detail.replaceChildren(node('p','form-error',error.message||'Could not read security status. Try Refresh.'));
    }finally{pending=false;refresh.disabled=false;}
  }
  update();
  return ()=>{stopped=true;endGuard?.();};
}
