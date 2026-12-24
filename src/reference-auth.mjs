import { createHmac, createHash, randomBytes, timingSafeEqual, scryptSync } from 'node:crypto';

export const REFERENCE_AUTH_SCHEMA = `
CREATE TABLE reference_totp(
 operator_id TEXT PRIMARY KEY REFERENCES operators(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),secret TEXT,
 last_step INTEGER NOT NULL DEFAULT -1 CHECK(last_step>=-1),
 pending_secret TEXT,pending_expires_at TEXT,
 recovery_hashes_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(recovery_hashes_json)),
 updated_at TEXT NOT NULL,
 CHECK(enabled=0 OR secret IS NOT NULL)
);
CREATE TABLE reference_auth_attempts(
 operator_id TEXT PRIMARY KEY REFERENCES operators(id) ON DELETE CASCADE,
 failures INTEGER NOT NULL CHECK(failures BETWEEN 1 AND 5),
 window_started_ms INTEGER NOT NULL,blocked_until_ms INTEGER NOT NULL DEFAULT 0,
 last_failure_at TEXT NOT NULL
);
`;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30000;
const PENDING_MS = 10 * 60 * 1000;
const WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURES = 5;
const ISSUER = 'Nexus RADIUS';

export function encodeBase32(bytes) {
 let bits=0,value=0,result='';
 for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){result+=ALPHABET[(value>>>(bits-5))&31];bits-=5;}value&=(1<<bits)-1;}
 if(bits)result+=ALPHABET[(value<<(5-bits))&31];
 return result;
}

export function decodeBase32(secret) {
 if(typeof secret!=='string'||secret.length<16||secret.length>128||!/^[A-Z2-7]+$/.test(secret))throw new TypeError('Invalid unpadded base32 secret');
 let bits=0,value=0;const bytes=[];
 for(const char of secret){value=(value<<5)|ALPHABET.indexOf(char);bits+=5;if(bits>=8){bytes.push((value>>>(bits-8))&255);bits-=8;}value&=(1<<bits)-1;}
 if(value!==0)throw new TypeError('Noncanonical base32 secret');
 const result=Buffer.from(bytes);
 if(encodeBase32(result)!==secret)throw new TypeError('Noncanonical base32 secret');
 return result;
}

function hotp(secret,step,digits=6) {
 if(!Number.isSafeInteger(step)||step<0||![6,8].includes(digits))throw new TypeError('Invalid TOTP counter or digits');
 const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));
 const digest=createHmac('sha1',decodeBase32(secret)).update(counter).digest();
 const offset=digest[digest.length-1]&15;
 return String((digest.readUInt32BE(offset)&0x7fffffff)%(10**digits)).padStart(digits,'0');
}

// Eight digits are exposed solely to test the published RFC6238 vectors. The
// authentication paths below always require six digits and a 30-second step.
export function generateTotpCode(secret,time=Date.now(),digits=6) {
 if(!Number.isFinite(time)||time<0)throw new TypeError('Invalid TOTP time');
 return hotp(secret,Math.floor(time/STEP_MS),digits);
}

function equal(a,b) {
 return typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
}

function matchingStep(secret,code,at,lastStep) {
 if(typeof code!=='string'||code.length>64||!/^\d{6}$/.test(code.trim()))return null;
 let matched=null;const current=Math.floor(at/STEP_MS),input=code.trim();
 for(const step of [current-1,current,current+1])if(step>=0){const valid=equal(hotp(secret,step),input);if(valid&&step>lastStep)matched=step;}
 return matched;
}

function passwordMatches(password,encoded) {
 try {
  const [scheme,salt,hash]=String(encoded).split(':');
  return scheme==='scrypt'&&/^[a-f0-9]{32}$/.test(salt)&&/^[a-f0-9]{128}$/.test(hash)&&timingSafeEqual(Buffer.from(hash,'hex'),scryptSync(password,salt,64));
 } catch {return false;}
}

function recoveryHash(operatorId,code) {
 if(typeof code!=='string'||code.length>100)return null;
 const canonical=code.trim().toUpperCase().replaceAll('-','');
 if(!/^[A-F0-9]{24}$/.test(canonical))return null;
 return createHash('sha256').update('nexus-totp-recovery-v1\0'+operatorId+'\0'+canonical).digest('hex');
}

function newRecoveryCodes(operatorId) {
 const codes=new Set();while(codes.size<10)codes.add(randomBytes(12).toString('hex').toUpperCase().match(/.{6}/g).join('-'));
 const plaintext=[...codes];return {plaintext,hashes:plaintext.map(code=>recoveryHash(operatorId,code))};
}

export function createReferenceAuth(ctx) {
 const {get,run,tx,box,audit,iso,fail,check}=ctx;
 const verifyPassword=ctx.verifyPassword??passwordMatches;
 const clock=()=>{const text=iso(),ms=Date.parse(text);if(!Number.isFinite(ms))throw new Error('Authentication clock is invalid');return {text,ms};};
 const authError=(status,message,code,extra={})=>({auth_error:{status,message,code,...extra}});
 function throwOutcome(outcome) {
  if(outcome?.auth_error){const {status,message,code,...extra}=outcome.auth_error;const error=Object.assign(new Error(message),{status,code,...extra});throw error;}
  return outcome;
 }
 function object(body,allowed) {
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.getPrototypeOf(body)!==Object.prototype||Object.keys(body).some(key=>!allowed.includes(key)))fail(400,'Unsupported two-factor request field');
 }
 function operator(id) {
  if(typeof id!=='string'||!id||id.length>128)fail(401,'Sign in to continue');
  const row=get('SELECT id,role,status,password_hash,email,name FROM operators WHERE id=?',id);
  if(!row||row.status!=='active'||!['admin','reseller'].includes(row.role))fail(401,'Sign in to continue');
  return row;
 }
 function own(actor){check(actor);return operator(actor?.id);}
 function read(id){return get('SELECT * FROM reference_totp WHERE operator_id=?',id);}
 function persist(op,value,time) {
  run(`INSERT INTO reference_totp(operator_id,enabled,secret,last_step,pending_secret,pending_expires_at,recovery_hashes_json,updated_at) VALUES(?,?,?,?,?,?,?,?)
   ON CONFLICT(operator_id) DO UPDATE SET enabled=excluded.enabled,secret=excluded.secret,last_step=excluded.last_step,pending_secret=excluded.pending_secret,pending_expires_at=excluded.pending_expires_at,recovery_hashes_json=excluded.recovery_hashes_json,updated_at=excluded.updated_at`,
   op.id,value.enabled?1:0,value.secret??null,value.last_step??-1,value.pending_secret??null,value.pending_expires_at??null,JSON.stringify(value.recovery_hashes??[]),time);
 }
 function state(row){return {enabled:Boolean(row?.enabled),secret:row?.secret??null,last_step:row?.last_step??-1,pending_secret:row?.pending_secret??null,pending_expires_at:row?.pending_expires_at??null,recovery_hashes:row?JSON.parse(row.recovery_hashes_json):[]};}
 function block(op,at) {
  const row=get('SELECT * FROM reference_auth_attempts WHERE operator_id=?',op.id);
  if(row?.blocked_until_ms>at.ms)return authError(429,'Too many verification attempts; try again later','TOTP_RATE_LIMITED',{retry_after:Math.max(1,Math.ceil((row.blocked_until_ms-at.ms)/1000))});
  return null;
 }
 function rejected(op,at,message='Verification failed',code='TOTP_INVALID') {
  const before=get('SELECT * FROM reference_auth_attempts WHERE operator_id=?',op.id);
  const restart=!before||at.ms-before.window_started_ms>=WINDOW_MS||before.blocked_until_ms>0&&before.blocked_until_ms<=at.ms;
  const failures=restart?1:Math.min(MAX_FAILURES,before.failures+1),started=restart?at.ms:before.window_started_ms;
  const blocked=failures>=MAX_FAILURES?at.ms+WINDOW_MS:0;
  run(`INSERT INTO reference_auth_attempts VALUES(?,?,?,?,?) ON CONFLICT(operator_id) DO UPDATE SET failures=excluded.failures,window_started_ms=excluded.window_started_ms,blocked_until_ms=excluded.blocked_until_ms,last_failure_at=excluded.last_failure_at`,op.id,failures,started,blocked,at.text);
  return authError(401,message,code);
 }
 function successful(op){run('DELETE FROM reference_auth_attempts WHERE operator_id=?',op.id);}
 // Authentication failures are returned from the transaction, then thrown.
 // Throwing inside tx would roll back the persistent failed-attempt counter.
 function attempt(op,work) {
  return throwOutcome(tx(()=>{const at=clock();return block(op,at)??work(at);}));
 }
 function provePassword(op,password,at) {
  let valid=false;
  try {valid=typeof password==='string'&&password.length>0&&password.length<=(op.role==='reseller'?1024:256)&&verifyPassword(password,op.password_hash)===true;}catch{}
  return valid?null:rejected(op,at,'Current password is incorrect','TOTP_PASSWORD_INVALID');
 }
 function proof(op,current,body,at) {
  const hasCode=body.code!==undefined&&body.code!==null&&body.code!=='',hasRecovery=body.recovery_code!==undefined&&body.recovery_code!==null&&body.recovery_code!=='';
  if(!hasCode&&!hasRecovery)return authError(401,'A verification code is required','TOTP_REQUIRED');
  if(hasCode&&hasRecovery)return authError(400,'Supply one verification code or one recovery code','TOTP_AMBIGUOUS');
  if(hasRecovery){const hash=recoveryHash(op.id,body.recovery_code);let index=-1;for(let i=0;i<current.recovery_hashes.length;i++)if(hash&&equal(current.recovery_hashes[i],hash))index=i;if(index<0)return rejected(op,at);current.recovery_hashes.splice(index,1);return null;}
  const step=matchingStep(box.decrypt(current.secret),body.code,at.ms,current.last_step);
  if(step===null)return rejected(op,at);
  current.last_step=step;return null;
 }
 function invalidate(op){return Number(run('DELETE FROM login_sessions WHERE operator_id=?',op.id).changes);}
 function status(op) {
  const current=state(read(op.id)),pending=Boolean(current.pending_secret&&Date.parse(current.pending_expires_at)>clock().ms);
  return {enabled:current.enabled,pending_enrollment:pending,pending_expires_at:pending?current.pending_expires_at:null,recovery_codes_remaining:current.enabled?current.recovery_hashes.length:0};
 }
 function enroll(actor,body) {
  object(body,['current_password']);const op=own(actor);
  return attempt(op,at=>{
   const current=state(read(op.id));if(current.enabled)return authError(409,'Two-factor authentication is already enabled','TOTP_ALREADY_ENABLED');
   const badPassword=provePassword(op,body.current_password,at);if(badPassword)return badPassword;
   const secret=encodeBase32(randomBytes(20)),expires=new Date(at.ms+PENDING_MS).toISOString();
   persist(op,{enabled:false,last_step:-1,pending_secret:box.encrypt(secret),pending_expires_at:expires,recovery_hashes:[]},at.text);
   audit(actor,'Two-factor enrollment started','Pending enrollment expires in ten minutes');
   const label=op.email||op.name||op.id;
   const params=new URLSearchParams({secret,issuer:ISSUER,algorithm:'SHA1',digits:'6',period:'30'});
   return {secret,otpauth_uri:`otpauth://totp/${encodeURIComponent(ISSUER+':'+label)}?${params}`,expires_at:expires};
  });
 }
 function confirm(actor,body) {
  object(body,['code']);const op=own(actor);
  return attempt(op,at=>{
   const current=state(read(op.id));if(current.enabled)return authError(409,'Two-factor authentication is already enabled','TOTP_ALREADY_ENABLED');
   if(!current.pending_secret)return authError(409,'Start a new two-factor enrollment','TOTP_NO_ENROLLMENT');
   if(Date.parse(current.pending_expires_at)<=at.ms){persist(op,{enabled:false,last_step:-1,recovery_hashes:[]},at.text);return authError(400,'Enrollment expired; start a new enrollment','TOTP_ENROLLMENT_EXPIRED');}
   const secret=box.decrypt(current.pending_secret),step=matchingStep(secret,body.code,at.ms,-1);
   if(step===null)return rejected(op,at);
   const recovery=newRecoveryCodes(op.id);
   persist(op,{enabled:true,secret:box.encrypt(secret),last_step:step,recovery_hashes:recovery.hashes},at.text);
   successful(op);const count=invalidate(op);audit(actor,'Two-factor authentication enabled','All existing login sessions invalidated');
   return {enabled:true,recovery_codes:recovery.plaintext,sessions_invalidated:true,invalidated_sessions:count,reauthenticate:true};
  });
 }
 function change(actor,body,regenerate) {
  object(body,['current_password','code','recovery_code']);const op=own(actor);
  return attempt(op,at=>{
   const current=state(read(op.id));if(!current.enabled)return authError(409,'Two-factor authentication is not enabled','TOTP_NOT_ENABLED');
   const badPassword=provePassword(op,body.current_password,at);if(badPassword)return badPassword;
   const badFactor=proof(op,current,body,at);if(badFactor)return badFactor;
   let codes;
   if(regenerate){const recovery=newRecoveryCodes(op.id);codes=recovery.plaintext;current.recovery_hashes=recovery.hashes;persist(op,current,at.text);}
   else persist(op,{enabled:false,last_step:-1,recovery_hashes:[]},at.text);
   successful(op);const count=invalidate(op);audit(actor,regenerate?'Two-factor recovery codes regenerated':'Two-factor authentication disabled','All existing login sessions invalidated');
   return {enabled:regenerate,...(codes?{recovery_codes:codes}:{}),sessions_invalidated:true,invalidated_sessions:count,reauthenticate:true};
  });
 }
 return {
  // Internal confirmation for an already authenticated administrator. The
  // throttle and consumed TOTP step must commit before any subscriber write.
  verifyPppAdmin(actor,body) {
   if(ctx.db?.isTransaction)fail(500,'Administrator verification requires its own transaction');
   const op=own(actor);
   if(actor.read_only||((actor.role!=='admin'||op.role!=='admin')&&!ctx.hasGrant?.(actor,'manage_ppp_setup')))fail(403,'Full administrator access required');
   object(body,['current_password','code']);
   return attempt(op,at=>{
    const current=state(read(op.id));
    const failed=provePassword(op,body.current_password,at)??(current.enabled?proof(op,current,{code:body.code},at):null);
    if(failed){
     // A failed confirmation does not invalidate the dashboard session.
     if(failed.auth_error.status===401)failed.auth_error.status=403;
     return failed;
    }
    if(current.enabled)persist(op,current,at.text);
    successful(op);
    return {verified:true};
   });
  },
  verifyLogin({operator:input,code,recovery_code}={}) {
   const op=operator(input?.id);
   return attempt(op,at=>{
    const current=state(read(op.id));if(!current.enabled)return {verified:true,enabled:false};
    const badFactor=proof(op,current,{code,recovery_code},at);if(badFactor)return badFactor;
    persist(op,current,at.text);successful(op);
    return {verified:true,enabled:true};
   });
  },
  handle({actor,method,path,body={}}) {
   if(typeof path!=='string'||!/^\/settings\/two-factor-auth(?:\/[^/]+)?$/.test(path))return undefined;
   method=String(method).toUpperCase();
   if(path==='/settings/two-factor-auth'&&method==='GET')return {data:status(own(actor))};
   if(method!=='POST')return undefined;
   if(path==='/settings/two-factor-auth/enroll')return {data:enroll(actor,body),status:201};
   if(path==='/settings/two-factor-auth/confirm')return {data:confirm(actor,body)};
   if(path==='/settings/two-factor-auth/disable')return {data:change(actor,body,false)};
   if(path==='/settings/two-factor-auth/recovery-codes')return {data:change(actor,body,true)};
   return undefined;
  }
 };
}
