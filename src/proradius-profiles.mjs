import {normalizeOperatorLogin, randomId, tokenHash} from './security.mjs';

// The source stores Beirut wall times. Resolve the offset once per local date
// for large ledgers, checking both sides of days with a DST transition.
const beirut = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Beirut',
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const dayOffsets = new Map();
function offsetAt(time) {
  const p = {};
  for (const {type,value} of beirut.formatToParts(time)) if(type!=='literal')p[type]=Number(value);
  return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second)-time;
}
export function sourceTime(value) {
  if(typeof value!=='string')return null;
  const parts=/^([1-9]\d{3}-\d\d-\d\d)(?:[ T]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/.exec(value);
  if(!parts)return null;
  const [,day,h='00',m='00',s='00',fraction='',zone]=parts;
  const stamp=day+'T'+h+':'+m+':'+s+'.'+fraction.padEnd(3,'0').slice(0,3);
  const wall=Date.parse(stamp+'Z');
  if(!Number.isFinite(wall)||new Date(wall).toISOString().slice(0,10)!==day)return null;
  if(zone)return new Date(stamp+zone).toISOString();
  let offsets=dayOffsets.get(day);
  if(!offsets){
    const midnight=Date.parse(day+'T00:00:00Z');
    offsets=[offsetAt(midnight-43200000),offsetAt(midnight+86400000)];
    if(dayOffsets.size>=8192)dayOffsets.clear();
    dayOffsets.set(day,offsets);
  }
  const [before,after]=offsets;
  let time=wall-before;
  // Use the earlier occurrence of a repeated hour and advance through a gap,
  // matching the existing calendar billing convention.
  if(before!==after && offsetAt(Math.floor(time/1000)*1000)!==before){
    const other=wall-after;
    if(offsetAt(Math.floor(other/1000)*1000)===after)time=other;
  }
  return new Date(time).toISOString();
}

const sourceId=value=>typeof value==='string' && /^[1-9]\d{0,19}$/.test(value);
const localId=(kind,key)=>tokenHash('proradius:5.25:'+kind+':'+key).slice(0,32);
const validLogin=value=>typeof value==='string' && /^[A-Za-z0-9._@!:-]{1,64}$/.test(value);
const clean=(value,max=160)=>(value??'').replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,max);
const count=rows=>({total:rows.length,add:0,existing:0,conflicts:0,ignored:0});
const repeated=(rows,key)=>{
  const seen=new Set(),dupes=new Set();
  for(const row of rows){
    const value=key(row);
    if(value && seen.has(value))dupes.add(value);
    seen.add(value);
  }
  return dupes;
};
function index(rows,key) {
  const map=new Map();
  for(const row of rows){
    const value=key(row);
    if(value)map.set(value,map.has(value)?null:row);
  }
  return map;
}

function planLinks(db,rows,codes) {
  const available=db.prepare('SELECT id,source_id,name FROM plans').all();
  const byCode=index(available,p=>p.source_id!=null?String(p.source_id):null);
  const byName=index(available,p=>p.name);
  const name=p=>p.servicename||p.name||p.commercialname;
  const ambiguousIds=repeated(rows,p=>p.id),ambiguousNames=repeated(rows,name);
  const links=new Map();
  for(const p of rows){
    const label=name(p);
    const code=byCode.get(p.id),named=byName.get(label);
    if(!sourceId(p.id)||ambiguousIds.has(p.id)||code===null||named===null||
      (code&&named&&code.id!==named.id)||(!code&&(named?.source_id!=null||ambiguousNames.has(label))))continue;
    const candidate=code??named;
    if(!candidate)continue;
    links.set(p.id,candidate.id);
    // A numeric service name must never serve as a different source ID.
    if(label&&!codes.has(label)&&!ambiguousNames.has(label))links.set(label,candidate.id);
  }
  return links;
}

function resellerLogin(r) {
  if(!r.username?.trim()||r.username.length>254||/[\u0000-\u001f\u007f]/.test(r.username))return null;
  try{return normalizeOperatorLogin(r.username);}
  catch{return sourceId(r.id)?'legacy-'+r.id:null;} // Prior migration used the same safe alias.
}
function hundredths(value) {
  if(!/^\d+(?:\.\d{1,2}0*)?$/.test(value))return null;
  const [whole,fraction='']=value.split('.');
  const amount=Number(whole+fraction.padEnd(2,'0').slice(0,2));
  return Number.isSafeInteger(amount)?amount:null;
}
function settingsFor(c){
  const due=Number(c.duedate??1),discount=hundredths(c.discount||'0');
  const own=c.override_price==='1',price=own?hundredths(c.price):null;
  if(!Number.isInteger(due)||due<0||due>3650||discount===null||discount>10000||(own&&price===null))return null;
  const type=c.line_type?.toLowerCase();
  const settings={line_type:['fiber','dsl'].includes(type)?type:'none',line_cancelled:c.line_cancelled==='1',
    invoice_due_days:due,discount_percent:discount/100,own_price:own,own_price_cents:price,retail_only_price:true};
  for(const k of ['mobile','nationality','address','region','building','landline','line_id','tenant_name','tenant_phone'])
    settings[k]=clean(c[k],k==='address'?500:160);
  return settings;
}

function persist(db,stagedResellers,stagedSubscribers,now){
  db.exec("CREATE TABLE IF NOT EXISTS source_identity(kind TEXT NOT NULL,source_id TEXT NOT NULL,native_id TEXT NOT NULL UNIQUE,source TEXT NOT NULL,details_json TEXT NOT NULL CHECK(json_valid(details_json)),PRIMARY KEY(kind,source_id)) STRICT");
  const record=db.prepare("INSERT INTO source_identity(kind,source_id,native_id,source,details_json) VALUES(?,?,?,'proradius-5.25',?)");
  const reseller=db.prepare("INSERT INTO resellers(id,name,status,created_at) VALUES(?,?,'active',?)");
  const operator=db.prepare("INSERT INTO operators(id,role,reseller_id,email,name,password_hash,status,created_at) VALUES(?,'reseller',?,?,?,?,'suspended',?)");
  const resellerProfile=db.prepare('INSERT INTO reference_reseller_profiles(reseller_id,parent_reseller_id,settings_json,revision,created_at,updated_at) VALUES(?,?,?,0,?,?)');
  for(const {id,source,operatorId,userId,login,username,name,parent,settings,created} of stagedResellers){
    reseller.run(id,name,created);
    operator.run(operatorId,id,login,name,'unprovisioned:'+randomId(),created);
    resellerProfile.run(id,parent,JSON.stringify(settings),created,now);
    record.run('reseller',source,id,JSON.stringify({username}));
    record.run('operator',userId,operatorId,JSON.stringify({reseller:source}));
  }
  const subscriber=db.prepare('INSERT INTO subscribers(id,name,username,secret,plan_id,reseller_id,email,status,valid_until,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const profile=db.prepare('INSERT INTO reference_subscriber_profiles(subscriber_id,settings_json,revision,created_at,updated_at) VALUES(?,?,0,?,?)');
  for(const {id,userId,name,username,plan,resellerId,email,status,expiry,created,settings} of stagedSubscribers){
    subscriber.run(id,name,username,'unprovisioned:'+randomId(),plan,resellerId,email,status,expiry,created);
    profile.run(id,JSON.stringify(settings),created,now);
    record.run('subscriber',userId,id,JSON.stringify({username}));
  }
}

// The caller owns the transaction. Preview constructs the same stable identity
// maps as commit. Never link financial history by an unverified login alone.
export function importProfiles(db,tables,{apply=false,now=new Date().toISOString(),sections={subscribers:true,resellers:true}}={}){
  if(apply&&!db.isTransaction)throw new Error('Profile import requires an active transaction.');
  const {khreseller:rs=[],khclient:cs=[],servicequota:services=[]}=tables;
  const serviceCodes=new Set(services.map(p=>p.id));
  const resellers=new Map(),subscribers=new Map(),plans=planLinks(db,services,serviceCodes);
  const summary={resellers:count(rs),subscribers:count(cs),issues:[]};
  function conflict(section,ref,reason){
    if(!sections[section]){summary[section].ignored++;return;}
    summary[section].conflicts++;
    if(summary.issues.length<100)summary.issues.push({section,ref:sourceId(ref)||validLogin(ref)?ref:'?',reason});
  }
  const resellerConflict=(r,reason)=>conflict('resellers',r.id,reason);
  const subscriberConflict=(c,reason)=>conflict('subscribers',sourceId(c.user_id)?c.user_id:c.username,reason);
  const origin=new Map(),linkedOperatorIds=new Set();
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_identity'").get()){
    for(const i of db.prepare("SELECT kind,source_id,native_id,json_extract(details_json,'$.username') username FROM source_identity WHERE kind IN ('subscriber','reseller','operator')").iterate()){
      origin.set(i.kind+':'+i.source_id,i);
      if(i.kind==='operator')linkedOperatorIds.add(i.native_id);
    }
  }
  const existingResellers=index(db.prepare('SELECT r.id,p.deleted_at FROM resellers r LEFT JOIN reference_reseller_profiles p ON p.reseller_id=r.id').all(),r=>r.id);
  const operators=db.prepare('SELECT o.id,o.role,o.reseller_id,o.email,EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id) secondary FROM operators o ORDER BY o.created_at,o.id').all();
  const operatorLogins=index(operators,o=>o.email.toLowerCase());
  const operatorIds=new Set(operators.map(o=>o.id));
  const primary=new Map();
  for(const o of operators)if(o.role==='reseller'&&!o.secondary&&!primary.has(o.reseller_id))primary.set(o.reseller_id,o.id);
  const duplicateIds=repeated(rs,r=>r.id),duplicateOperators=repeated(rs,r=>r.user_id),duplicateLogins=repeated(rs,resellerLogin);
  const stagedResellers=[],stagedSubscribers=[],pending=new Map();
  for(const r of rs){
    // PROradius reserves reseller 1 for the administrator.
    if(r.id==='1'){summary.resellers.ignored++;continue;}
    const login=resellerLogin(r);
    if(!sourceId(r.id)||!sourceId(r.user_id)||!login||duplicateIds.has(r.id)||duplicateOperators.has(r.user_id)||duplicateLogins.has(login)){
      resellerConflict(r,'Invalid or duplicate reseller identifier.');continue;
    }
    const linked=origin.get('reseller:'+r.id),opLink=origin.get('operator:'+r.user_id);
    const op=operatorLogins.get(login);
    if(linked){
      const local=existingResellers.get(linked.native_id);
      if(!local||local.deleted_at||!op||primary.get(local.id)!==op.id||
          ((opLink||linkedOperatorIds.has(op.id))&&opLink?.native_id!==op.id)||
          (linked.username&&String(linked.username).trim().toLowerCase()!==r.username.trim().toLowerCase())){
        resellerConflict(r,'Previous reseller mapping does not match the account.');continue;
      }
      resellers.set(r.id,local.id);
      summary.resellers.existing++;
      continue;
    }
    if(!sections.resellers){summary.resellers.ignored++;continue;}
    const id=localId('reseller',r.id),operatorId=localId('operator',r.user_id);
    if(opLink||operatorLogins.has(login)||existingResellers.has(id)||operatorIds.has(operatorId)){
      resellerConflict(r,'Local operator or reseller already exists without a verified match.');continue;
    }
    const created=r.creationdate?sourceTime(r.creationdate):now;
    const discount=hundredths(r.discount||'0');
    if(!created||discount===null||discount>10000){resellerConflict(r,'Invalid reseller date or discount.');continue;}
    const settings={phone:clean(r.phone),contact_email:clean(r.email,254),address:clean(r.address,500),
      monthly_account:r.monthlyaccount==='1',discount_percent:discount/100};
    pending.set(r.id,{id,source:r.id,operatorId,userId:r.user_id,login,username:r.username,name:clean(r.name)||login,settings,created,
      parentSource:r.parentreseller_id==='1'?null:r.parentreseller_id});
  }
  // A child can precede its parent in the dump. Stage only resolved branches
  // in parent-first order, respecting the dashboard's hierarchy depth limit.
  for(let level=0;pending.size&&level<64;level++){
    const eligible=[];
    for(const row of pending.values())if(!row.parentSource||resellers.has(row.parentSource))eligible.push(row);
    if(!eligible.length)break;
    for(const row of eligible){
      pending.delete(row.source);
      stagedResellers.push({...row,parent:resellers.get(row.parentSource)??null});
      resellers.set(row.source,row.id);
      summary.resellers.add++;
    }
  }
  for(const row of pending.values())conflict('resellers',row.source,'Parent reseller is missing, conflicted or cyclic.');

  const locals=db.prepare('SELECT s.id,s.username,s.reseller_id,p.archived_at FROM subscribers s LEFT JOIN reference_subscriber_profiles p ON p.subscriber_id=s.id').all();
  const byLogin=index(locals,s=>s.username.toLowerCase()),subscriberIds=new Set(locals.map(s=>s.id));
  const duplicateUsers=repeated(cs,c=>c.user_id),duplicateNames=repeated(cs,c=>c.username?.toLowerCase());
  for(const c of cs){
    const login=c.username?.toLowerCase();
    if(!sourceId(c.user_id)||!validLogin(c.username)||duplicateUsers.has(c.user_id)||duplicateNames.has(login)){
      subscriberConflict(c,'Invalid or duplicate subscriber identifier.');continue;
    }
    const linked=origin.get('subscriber:'+c.user_id),local=byLogin.get(login);
    const resellerId=resellers.get(c.reseller_id);
    if(linked){
      if(!local||local.archived_at||linked.native_id!==local.id||linked.username!==c.username||
          local.username!==c.username||!resellerId||local.reseller_id!==resellerId){
        subscriberConflict(c,'Previous subscriber mapping does not match the account or owner.');continue;
      }
      subscribers.set(c.username,local.id);
      summary.subscribers.existing++;
      continue;
    }
    if(!sections.subscribers){summary.subscribers.ignored++;continue;}
    const id=localId('subscriber',c.user_id);
    if(byLogin.has(login)||subscriberIds.has(id)){
      subscriberConflict(c,'Local subscriber exists without a verified match.');continue;
    }
    if(!resellerId){subscriberConflict(c,'Reseller is missing, conflicted or not selected.');continue;}
    const plan=serviceCodes.has(c.service_id)&&plans.get(c.service_id);
    if(!plan){subscriberConflict(c,'Service has no unique local plan match.');continue;}
    const created=c.date_created?sourceTime(c.date_created):now,expiry=c.service_expiry?sourceTime(c.service_expiry):null;
    const settings=settingsFor(c);
    if(!created||(c.service_expiry&&!expiry)||!settings||
        [c.blocked,c.system_blocked,c.override_price,c.line_cancelled].some(v=>v!=null&&v!=='0'&&v!=='1')){
      subscriberConflict(c,'Invalid subscriber date, flags or billing details.');continue;
    }
    const status=c.blocked==='1'||c.system_blocked==='1'?'suspended':'active';
    stagedSubscribers.push({id,userId:c.user_id,name:clean(c.shortname)||c.username,username:c.username,
      plan,resellerId,email:clean(c.email,254)||null,status,expiry,created,settings});
    subscribers.set(c.username,id);
    summary.subscribers.add++;
  }
  if(apply&&(stagedResellers.length||stagedSubscribers.length))persist(db,stagedResellers,stagedSubscribers,now);
  return {summary,resellers,subscribers,plans};
}
