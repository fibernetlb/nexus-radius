import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';

const lifetime=30*60*1000;
const entry='/api/auth/reseller-view';
const leave=entry+'/exit';
const me='/api/auth/me';
function changed(){
  throw Object.assign(Error('The active dashboard account changed. Reload the page before continuing.'),
    {status:409,code:'RESELLER_VIEW_CHANGED'});
}
function exact(body,names){
  return body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===names.length&&names.every(n=>Object.hasOwn(body,n));
}

// Only the existing admin sign-in authenticates these requests. No delegated
// cookie or reseller login is ever issued. The view ID rejects stale tabs.
export function createResellerViews({audit,fail,lookup,project,authenticated,now=Date.now}){
  const sessions=new Map(),context=new AsyncLocalStorage();
  let nextSweep=0;
  function end(binding,active,reason){
    if(sessions.get(binding)!==active)return;
    sessions.delete(binding);
    audit(active.admin,'Reseller view ended',active.login+' · '+reason,active.resellerId);
  }
  const delegated=actor=>actor?.role==='reseller'&&!actor.read_only&&actor.navigation_permissions?.includes('login_as_reseller_accounts');
  function fullAdmin(actor){
    if(delegated(actor))return;
    if(!actor||actor.role!=='admin'||actor.read_only||actor.reseller_id)fail(403,'Full administrator access is required.');
  }
  function currentTarget(view){
    const target=lookup(view.resellerId);
    if(!target||target.id!==view.operatorId||target.login!==view.login)return null;
    const actor=project({id:target.id});
    if(actor?.role!=='reseller'||actor.read_only||actor.reseller_id!==view.resellerId)return null;
    if(view.admin.role!=='admin'){
      const manager=project({id:view.admin.id});
      if(!delegated(manager)||manager.reseller_id===actor.reseller_id||!actor.navigation_permissions?.every(k=>manager.navigation_permissions.includes(k)))return null;
    }
    return actor;
  }
  const describe=(actor,view)=>({...actor,admin_view:{id:view.id,admin_login:view.admin.email,login:view.login,expires_at:new Date(view.until).toISOString()}});
  async function handle({principal,binding,header,method,path,query,read,answer},dispatch){
    const time=now();
    if(time>=nextSweep){
      for(const [key,view] of sessions)if(view.until<=time)end(key,view,'expired');
      nextSweep=time+60000;
    }
    let active=sessions.get(binding);
    if(active&&(active.until<=time||active.admin.id!==principal.id||(principal.role!=='admin'&&!delegated(principal))||principal.read_only)){
      end(binding,active,'expired or access changed');
      active=null;
    }
    if(path==='/api/auth/logout'&&method==='POST'){
      if(active)end(binding,active,'signed out');
      return dispatch(principal);
    }
    const discovering=path===me&&method==='GET'&&header===undefined;
    if(!discovering&&header!==active?.id)changed();
    if(path===entry||path===leave){
      fullAdmin(principal);
      if(method!=='POST')fail(405,'Use POST to change the active dashboard.');
      if(query)fail(400,'Dashboard changes do not accept query parameters.');
      const data=await read();
      if(sessions.get(binding)!==active||!authenticated(binding,principal.id))changed();
      if(path===leave){
        if(!active||!exact(data,[]))fail(409,'There is no matching reseller view to leave.');
        end(binding,active,'returned to admin');
        return answer(principal);
      }
      if(active)fail(409,'Return to admin before opening another reseller.');
      if(!exact(data,['reseller_id','login','revision'])||typeof data.reseller_id!=='string'||!data.reseller_id||data.reseller_id.length>128||
        typeof data.login!=='string'||!data.login||data.login.length>254||!Number.isSafeInteger(data.revision)||data.revision<0)
        fail(400,'Choose a reseller from the current list.');
      const target=lookup(data.reseller_id);
      if(!target)fail(409,'This reseller needs an active account and an enabled dashboard login.');
      if(target.login!==data.login||target.revision!==data.revision)fail(409,'This reseller has changed. Reload the list and select again.');
      const view={id:randomUUID(),admin:principal,login:target.login,resellerId:data.reseller_id,operatorId:target.id,until:now()+lifetime};
      const actor=currentTarget(view);
      if(!actor)fail(409,'This reseller login is unavailable.');
      audit(principal,'Reseller view started',view.login,view.resellerId);
      sessions.set(binding,view);
      return answer(describe(actor,view));
    }
    if(!active)return dispatch(principal);
    const actor=currentTarget(active);
    if(!actor){end(binding,active,'reseller access changed');changed();}
    if(path===me&&method==='GET')return answer(describe(actor,active));
    const write=!['GET','HEAD'].includes(method);
    if(/^\/api\/reference\/(?:account|settings\/two-factor-auth)(?:\/|$)/.test(path)||
       path==='/api/ui-preferences'&&write||path.startsWith('/api/auth/'))
      fail(403,'Return to admin before accessing account or security settings.');
    if(write){
      const category=path.replace(/^\/api\/(?:reference\/)?/,'').split('/')[0];
      audit(principal,'Reseller view request',active.login+' · '+method+' '+(/^[a-z-]{1,64}$/.test(category)?category:'operation'),active.resellerId);
    }
    return context.run({binding,active},()=>dispatch(actor));
  }
  function recheck(){
    const value=context.getStore();
    if(!value)return;
    const {binding,active}=value;
    if(sessions.get(binding)!==active||now()>=active.until||!authenticated(binding,active.admin.id)||!currentTarget(active))changed();
  }
  return {handle,recheck,delegation:()=>context.getStore()?.active};
}
