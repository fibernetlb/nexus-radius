import { createHmac, timingSafeEqual } from 'node:crypto';

const windowMs=10*60*1000,maxRows=10000;
const object=x=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const only=(x,keys)=>object(x)&&Object.keys(x).every(k=>keys.includes(k));
const printable=(value,max)=>typeof value==='string'&&value.length<=max&&value.trim().length&&
  !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value);
const eligible="p.archived_at IS NULL AND COALESCE(json_extract(p.settings_json,'$.line_cancelled'),0)=0";

// The browser sends only account metadata during preview. A short-lived MAC
// binds approval to this operator, session, exact targets and current revisions.
// No workbook, proof, password, or queued operation is saved in staging.
export function createPppSetup({ctx,update,operationKey}){
  const {db,tx,fail}=ctx;
  const columns='s.id,s.username,COALESCE(p.revision,0) revision,(s.secret LIKE \'unprovisioned:%\') provisioning_required';
  const source=' FROM subscribers s LEFT JOIN reference_subscriber_profiles p ON p.subscriber_id=s.id WHERE '+eligible;
  const list=db.prepare('SELECT '+columns+source+' ORDER BY s.username,s.id LIMIT 10001');
  // The encryption nonce also changes on edits through the legacy single-user
  // endpoint, even if that endpoint did not increment the profile revision.
  const lookup=db.prepare('SELECT '+columns+',substr(s.secret,1,27) version_stamp'+source+' AND s.id=?');
  const isAdmin=db.prepare("SELECT 1 FROM operators WHERE id=? AND status='active' AND role='admin'");
  const totp=db.prepare('SELECT enabled FROM reference_totp WHERE operator_id=?');
  const expired=()=>fail(409,'The subscriber list or approval changed. Review a fresh workbook.');
  const invalid=()=>fail(400,'Check the subscriber rows and confirmation counts.');
  function inspect(actor,binding,rows,expires){
    const signature=createHmac('sha256',operationKey).update('nexus-ppp-setup-v1\0')
      .update(JSON.stringify([actor.id,binding,expires]));
    const pending=new Set(),seen=new Set();
    for(const row of rows){
      if(!object(row)||!printable(row.id,128)||!printable(row.expected_username,128)||
        !Number.isSafeInteger(row.revision)||row.revision<0||seen.has(row.id))invalid();
      seen.add(row.id);
      const sub=lookup.get(row.id);
      if(!sub||sub.username!==row.expected_username||sub.revision!==row.revision)expired();
      if(sub.provisioning_required)pending.add(sub.id);
      signature.update(JSON.stringify([sub.id,sub.username,sub.revision,sub.provisioning_required,sub.version_stamp]));
    }
    return {pending,signature:signature.digest()};
  }
  function handle({actor,sessionBinding,method,query={},body={}}){
    if(!actor||actor.read_only||(!isAdmin.get(actor.id)&&!ctx.hasGrant?.(actor,'manage_ppp_setup')))fail(403,'Full administrator access required.');
    if(typeof sessionBinding!=='string'||!/^[a-f0-9]{64}$/.test(sessionBinding))fail(403,'Sign in to continue.');
    if(!only(query,[]))invalid();
    if(method==='GET'){
      if(!only(body,[]))invalid();
      const items=list.all();
      if(items.length>maxRows)fail(413,'The template supports up to 10,000 eligible subscribers.');
      return {items:items.map(row=>({...row,provisioning_required:Boolean(row.provisioning_required)}))};
    }
    if(method!=='POST')fail(405,'Use GET or POST.');
    if(!object(body)||!Array.isArray(body.rows)||!body.rows.length||body.rows.length>maxRows)invalid();
    const fields=['id','expected_username','revision'],rows=body.rows;
    if(body.phase==='preview'){
      if(!only(body,['phase','rows'])||rows.some(row=>!only(row,fields)))invalid();
      const expires=Date.now()+windowMs;
      const {pending,signature}=inspect(actor,sessionBinding,rows,expires);
      return {preview_token:expires+'.'+signature.toString('hex'),expires_at:new Date(expires).toISOString(),
        new_count:pending.size,replace_count:rows.length-pending.size,requires_code:Boolean(totp.get(actor.id)?.enabled)};
    }
    if(body.phase!=='apply'||!only(body,['phase','rows','preview_token','confirmed_total','confirm_replacements','proof','personal_copy'])||
      (body.personal_copy!==undefined&&body.personal_copy!==true)||
      !only(body.proof,['current_password','code'])||!Number.isSafeInteger(body.confirmed_total)||body.confirmed_total<1||
      !Number.isSafeInteger(body.confirm_replacements)||body.confirm_replacements<0)invalid();
    const match=typeof body.preview_token==='string'&&/^(\d{13})\.([a-f0-9]{64})$/.exec(body.preview_token);
    if(!match||Number(match[1])<=Date.now())expired();
    const check=()=>{
      const {pending,signature}=inspect(actor,sessionBinding,rows,Number(match[1]));
      if(!timingSafeEqual(signature,Buffer.from(match[2],'hex'))||Number(match[1])<=Date.now())expired();
      const replace=body.confirm_replacements;
      if((replace!==0&&replace!==rows.length-pending.size)||body.confirmed_total!==pending.size+replace)invalid();
      const selected=[];
      for(const row of rows){
        if(!pending.has(row.id)&&!replace){
          if(!only(row,fields))invalid();
          continue;
        }
        if(!only(row,[...fields,'password'])||!printable(row.password,256))invalid();
        selected.push(row);
      }
      return selected;
    };
    if(body.personal_copy&&(!isAdmin.get(actor.id)||actor.admin_view))fail(403,'Administrator access required.');
    check();
    // Verification has its own transaction so failed proofs stay rate-limited.
    ctx.verifyPppAdmin(actor,body.proof);
    return tx(()=>{
      if(!isAdmin.get(actor.id)&&!ctx.hasGrant?.(actor,'manage_ppp_setup'))fail(403,'Administrator access required.');
      const selected=check();
      for(const {id,expected_username,revision,password} of selected){
        update(actor,id,{expected_username,revision,password});
      }
      const replaced=body.confirm_replacements,updated=selected.length;
      ctx.audit(actor,'PPP setup applied',JSON.stringify({updated,replaced,skipped:rows.length-updated}));
      const result={updated,replaced,skipped:rows.length-updated};
      if(body.personal_copy){
        // Only operator/profile bindings for rows committed by this request.
        result.copy_contexts=selected.map(({id})=>createHmac('sha256',operationKey)
          .update('nexus-personal-copy-v1\0').update(JSON.stringify([actor.id,'subscriber',id])).digest('hex'));
      }
      return result;
    });
  }
  return handle;
}
