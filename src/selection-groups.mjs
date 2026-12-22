import { randomUUID } from 'node:crypto';

const grants=new Set(['reset-fup','reset-monthly-quota','add-days']);
const actions=new Set(['activate','suspend','disconnect','reset-mac',...grants]);
const requestId=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// One transaction per bounded group. Use the same scoped commands, audits
// and session protections as the individual subscriber screens.
export function createSelectionGroups({ctx,operation,actorCheck,update,disconnect,keys,fail}){
  return function selectionGroup(actor,body){
    const action=body?.action,grant=grants.has(action);
    const key={'add-days':'add_days_users','reset-fup':'resetfup_users','reset-monthly-quota':'reset_monthly_quota_users'}[action];
    actorCheck(actor,grant&&!ctx.hasGrant?.(actor,key));
    if(actor.read_only)fail(403,'Edit access is required');
    if(!actions.has(action))fail(400,'Choose a supported shared action');
    keys(body,['rows','action','dry_run',...(body.dry_run?[]:['request_id']),
      ...(grant?['reason','confirm_complimentary']:[]),...(action==='add-days'?['days']:[])]);
    const {rows,dry_run}=body;
    if(typeof dry_run!=='boolean'||!Array.isArray(rows)||!rows.length||rows.length>100)
      fail(400,'A request must specify a preview or apply operation for 1 to 100 users');
    if(!dry_run&&(typeof body.request_id!=='string'||!requestId.test(body.request_id)))
      fail(400,'A valid request UUID is required');
    if(grant&&(body.confirm_complimentary!==true||typeof body.reason!=='string'||body.reason.trim().length<3||
       body.reason.length>1000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.reason)))
      fail(400,'Confirm the complimentary grant and supply a reason of 3 to 1000 characters');
    if(action==='add-days'&&(!Number.isInteger(body.days)||body.days<1||body.days>366))
      fail(400,'Choose 1 to 366 days');
    const ids=new Set();
    for(const row of rows){
      keys(row,['id','username','revision','status']);
      if(typeof row.id!=='string'||!row.id.trim()||row.id.length>128||ids.has(row.id)||
        typeof row.username!=='string'||!row.username.trim()||row.username.length>128||
        !Number.isSafeInteger(row.revision)||row.revision<0||!['active','suspended'].includes(row.status))
        fail(400,'Select distinct users with their current username, revision and status');
      ids.add(row.id);
    }
    const target=action==='activate'?'active':action==='suspend'?'suspended':null;
    const args=grant?{reason:body.reason.trim(),confirm_complimentary:true,...(action==='add-days'?{days:body.days}:{})}:{};
    return ctx.tx(()=>{
      const read=ctx.db.prepare("SELECT s.username,s.status,s.reseller_id,COALESCE(p.revision,0) revision,p.archived_at, json_extract(p.settings_json,'$.line_cancelled') cancelled FROM subscribers s LEFT JOIN reference_subscriber_profiles p ON p.subscriber_id=s.id WHERE s.id=?");
      // Check access even on a replay. Only a matching operation may skip
      // the revision check after a successful write has changed the version.
      const state=rows.map(row=>{
        const current=read.get(row.id);
        if(!current||actor.role!=='admin'&&(!actor.reseller_id||actor.reseller_id!==current.reseller_id))fail(404,'User not found');
        return current;
      });
      const work=()=>{
        const changes=rows.filter((row,i)=>{
          const current=state[i];
          if(row.username!==current.username||row.revision!==current.revision||row.status!==current.status)
            fail(409,row.username+' changed. Reload the list and select again.');
          if(current.archived_at)fail(409,row.username+' is archived.');
          if(target==='active'&&current.cancelled)fail(409,'Restore the cancelled line for '+row.username+' before activating it.');
          if(action==='reset-fup'&&ctx.selectionControls.getUserControlState(actor,row.id).daily_reset_charge)
            fail(409,row.username+' requires a paid reset. Review the charge under individual Actions.');
          return row.status!==target;
        });
        let queued=0;
        if(!dry_run)for(const {id,revision} of changes){
          if(target)update(actor,id,{revision,status:target},{summaryOnly:true});
          else {
            const result=action==='disconnect'?disconnect(actor,id,{revision,request_id:randomUUID()}):
              ctx.selectionControls.action(actor,id,action,{...args,request_id:randomUUID()});
            queued+=result.queued_sessions??0;
          }
        }
        return {dry_run,action,atomic:true,total:rows.length,completed:changes.length,unchanged:rows.length-changes.length,queued};
      };
      return dry_run?work():operation(actor,body.request_id,'selection-'+action,body,work);
    });
  };
}
