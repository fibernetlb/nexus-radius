import { importedUsername } from './accounting-recovery.mjs';
import { indexLiveTraffic } from './live-traffic.mjs';

const fields=[
  'username','name','mobile','address','building','switch_name','device','line_id','note','line_type',
  'email','nationality','region','cable_tag','landline','tenant_name','tenant_phone','collector_name',
  'mac_address','latitude','longitude'
];
const columns=['id','revision','original_username',...fields];

function atRow(index,work) {
  try{return work();}
  catch(error){
    error.row_index=index;
    if(error.status>=400 && error.status<500){
      error.message=`Row ${index+1} — ${error.message}`;
      if(!error.field)error.field=`rows[${index}]`;
    }
    throw error;
  }
}

// All validation happens against the original batch state. No plan, password,
// session or invoice code is invoked by this editor, even for a preview.
export function createBulkProfiles({ctx,get,run,iso,operation,profile,saveProfile,revision,event,keys,text,email,normalizedUser,fail}) {
  const {service,audit,tx}=ctx;
  function subscriber(actor,id) {
    if(typeof id!=='string'||!id.trim()||id.length>128||id.trim()!==id)fail(400,'Choose a valid subscriber');
    const sub=get(`SELECT id,username,name,email,reseller_id FROM subscribers WHERE id=?
      ${actor.role==='admin'?'':'AND reseller_id=?'}`,id,...(actor.role==='admin'?[]:[actor.reseller_id]));
    if(!sub)fail(404,'User not found');
    return sub;
  }

  function normalize(row,before){
    // The ordinary editor validates the complete record. Carry over only the
    // dependencies of edited fields so unrelated legacy values stay untouched.
    const prior={line_type:before.line_type};
    if(Object.hasOwn(row,'latitude')||Object.hasOwn(row,'longitude')){
      prior.latitude=before.latitude;
      prior.longitude=before.longitude;
    }
    const input={...row};
    if(Object.hasOwn(row,'line_type'))input.line_type=text(row.line_type,'line_type');
    const values=normalizedUser(input,prior);
    if(values.line_type==='none'&&input.line_id?.trim())fail(400,'Choose a line type before entering a line ID');
    return values;
  }

  function prepare(actor,rows) {
    const ids=new Set(),targets=new Set();
    let live;
    function checkOffline(sub,username){
      const now=Date.now();
      // The dashboard may observe an existing PPPoE session before the NAS
      // sends its first accounting packet. Use only the local telemetry cache.
      live??=new Set([...indexLiveTraffic(ctx.liveTrafficClient?.snapshot?.(),now).keys()]
        .map(key=>JSON.parse(key)[1]));
      if(live.has(sub.username)||live.has(username)||get(`SELECT 1 FROM sessions
          WHERE subscriber_id=? AND ended_at IS NULL AND last_seen>=?
          AND ${ctx.activeNasSession?.('sessions')??'1=1'} LIMIT 1`,sub.id,iso(now-180000)))
        fail(409,'Wait until the subscriber is offline to change the PPP username');
    }
    return rows.map((row,index)=>atRow(index,()=>{
      keys(row,columns,'profile field');
      const sub=subscriber(actor,row.id);
      if(ids.has(sub.id))fail(400,'This subscriber appears more than once');
      ids.add(sub.id);
      const saved=get('SELECT * FROM reference_subscriber_profiles WHERE subscriber_id=?',sub.id);
      const p=profile(sub.id,saved??null);
      if(p.archived_at)fail(409,'Archived subscribers cannot be edited');
      revision(row,p.revision);
      if(typeof row.original_username!=='string'||!row.original_username)fail(400,'The original username is required');
      if(row.original_username!==sub.username)fail(409,'Username changed. Reload the subscriber list');
      const settings=saved?JSON.parse(saved.settings_json):{};
      const values=normalize(row,p.settings);
      const changes=[];
      let username=sub.username,name=sub.name,source=null;
      for(const field of fields){
        if(!Object.hasOwn(row,field))continue;
        if(field==='username'){
          if(actor.role!=='admin')fail(403,'Only administrators may change a PPP username');
          username=text(row.username,'PPP username',64);
          if(!/^[A-Za-z0-9._@:-]+$/.test(username))fail(400,'Use letters, digits, dot, underscore, @, colon or dash for PPP usernames');
          if(username===sub.username)continue;
          if(targets.has(username)||get('SELECT 1 FROM subscribers WHERE username=?',username))
            fail(409,'This PPP username is already in use');
          targets.add(username);
          checkOffline(sub,username);
          source=importedUsername(get,sub);
          if(source===false)fail(409,'The imported identity does not match this account');
          changes.push({field,before:sub.username,after:username});
        }else if(field==='name'){
          name=text(row.name,'Customer name');
          if(name!==sub.name)changes.push({field,before:sub.name,after:name});
        }else if(field==='email'){
          const before=sub.email??'',after=email(row.email);
          if(after!==before)changes.push({field,before,after});
        }else{
          // The descriptive MAC lives in the profile. Never modify an access
          // binding or let its displayed value masquerade as a profile edit.
          if(field==='mac_address'&&get('SELECT 1 FROM reference_mac_bindings WHERE subscriber_id=? AND mac_address IS NOT NULL',sub.id))
            fail(409,'This MAC is bound to the subscriber. Use the individual MAC controls.');
          const before=p.settings[field],after=values[field];
          if(after!==before){settings[field]=after;changes.push({field,before,after});}
        }
      }
      if((settings.line_type??p.settings.line_type)==='none'){
        if(Object.hasOwn(row,'line_type')&&!Object.hasOwn(row,'line_id')&&p.settings.line_id){
          changes.push({field:'line_id',before:p.settings.line_id,after:''});
          settings.line_id='';
        }
      }
      if(!changes.length)fail(400,'No profile fields changed');
      return {sub,p,settings,name,source,item:{id:sub.id,revision:p.revision+1,username,changes}};
    }));
  }

  function write(actor,{sub,p,settings,name,source,item}) {
    const {username,changes}=item;
    const renamed=username!==sub.username;
    if(renamed||name!==sub.name){
      const result=run('UPDATE subscribers SET username=?,name=? WHERE id=? AND username=?',username,name,sub.id,sub.username);
      if(result.changes!==1)fail(409,'The subscriber changed. Reload the subscriber list');
    }
    const mail=changes.find(change=>change.field==='email');
    if(mail){
      const result=run('UPDATE subscribers SET email=? WHERE id=? AND username=?',mail.after||null,sub.id,username);
      if(result.changes!==1)fail(409,'The subscriber changed. Reload the subscriber list');
    }
    saveProfile(sub,p,settings);
    const changed_fields=changes.map(change=>change.field);
    event(actor,sub,renamed?'bulk_profile_rename':'updated','Subscriber details updated in Change Bulk',{
      changed_fields,...(renamed?{previous_username:sub.username,username,source_username:source}:{})
    });
    audit(actor,'Subscriber profile updated',`${renamed?sub.username+' to ':''}${username} (${changed_fields.join(', ')})`,sub.reseller_id);
  }

  return (actor,data)=>{
    if(actor.read_only)fail(403,'This account is read-only');
    actor=service.authorizeApi?.(actor,'POST','/api/reference/users/bulk')??actor;
    keys(data,['mode','dry_run','request_id','rows']);
    const work=()=>{
      const batch=prepare(actor,data.rows);
      if(!data.dry_run)batch.forEach((entry,index)=>atRow(index,()=>write(actor,entry)));
      return {total:batch.length,mode:'profile',dry_run:data.dry_run,atomic:true,items:batch.map(entry=>entry.item)};
    };
    if(data.dry_run)return tx(work);
    // A replay must never expose prior or new values outside the current scope.
    if(actor.role!=='admin')data.rows.forEach((row,i)=>atRow(i,()=>subscriber(actor,row?.id)));
    return operation(actor,data.request_id,'bulk-profiles',data,work);
  };
}
