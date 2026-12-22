import {randomBytes,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {lstatSync,realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {readProradius} from './proradius-reader.mjs';
import {importProfiles} from './proradius-profiles.mjs';
import {stageHistory} from './proradius-history.mjs';
import {stageWallets} from './proradius-wallets.mjs';
import {randomId} from './security.mjs';
import {withBackupLock} from './secure-backups.mjs';

const keys=['resellers','subscribers','invoices','transactions','receipts','wallets','subscriberWallets'];
const max=64*1024**2;
const invalid=(status,message)=>Object.assign(new Error(message),{status});
const stale=()=>invalid(409,'This preview expired or the file, selection or existing records changed. Preview again.');
const digest=data=>createHash('sha256').update(data).digest('hex');
function profileHash({summary,plans,resellers,subscribers}){
  return digest(JSON.stringify([summary,[...plans],[...resellers],[...subscribers]]));
}
function checkAdmin(db,actor,session){
  if(!db.prepare(`SELECT 1 FROM operators o JOIN login_sessions l ON l.operator_id=o.id
    WHERE (o.role='admin' OR (o.role='reseller' AND EXISTS (
        SELECT 1 FROM reference_reseller_profiles rp JOIN resellers r ON r.id=rp.reseller_id
        JOIN reference_resources g ON g.id=json_extract(rp.settings_json,'$.dashboard_group_id')
        JOIN json_each(g.payload_json,'$.permissions') perm
        WHERE rp.reseller_id=o.reseller_id AND rp.deleted_at IS NULL AND r.status='active'
        AND g.kind='permission_group' AND g.deleted_at IS NULL AND perm.value='manage_backup_import'
        AND NOT EXISTS (SELECT 1 FROM reference_operator_access ro WHERE ro.operator_id=o.id)))) AND o.status='active' AND o.id=? AND l.token_hash=? AND l.expires_at>?
    AND NOT EXISTS (SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)`)
    .get(actor,session,new Date().toISOString()))throw invalid(403,'Administrator access is required.');
}

// Parsing and reconciliation run off the HTTP thread. The reader projects
// approved fields only. No source SQL or raw upload is stored in a file.
export async function reconcileImport({dbPath,bytes,sections,actor,session,expected,expiry}){
  const apply=!!expected;
  const tables={khclient:[],khreseller:[],servicequota:[],invoices:[],translog:[],translog_payment:[]};
  const hasBilling=sections.invoices||sections.transactions||sections.receipts;
  const file=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let parsed;
  try{
    parsed=await readProradius(file,{sections,onRow:(table,row)=>{
      if(hasBilling||['khclient','khreseller','servicequota'].includes(table))tables[table].push(row);
    }});
  }finally{file.fill(0);}
  const path=realpathSync(resolve(dbPath));
  if(!lstatSync(path).isFile())throw invalid(503,'Database unavailable');
  const db=new DatabaseSync(path,{readOnly:!apply,timeout:3000,allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; BEGIN');
    checkAdmin(db,actor,session);
    const now=new Date().toISOString();
    const profiles=importProfiles(db,tables,{sections,now});
    const before=profileHash(profiles);
    const wallets=stageWallets(db,tables,profiles,sections);
    const hash=createHash('sha256').update(parsed.sha256).update(before).update(wallets.digest);
    const commitHistory=stageHistory(db,tables,profiles,{sections,apply,hash});
    const summary=profiles.summary;
    if(!hasBilling)for(const [key,table] of [['invoices','invoices'],['transactions','translog'],['receipts','translog_payment']]){
      summary[key].ignored=summary[key].total=parsed.counts[table]||0;
    }
    const signature=hash.update(JSON.stringify(summary)).digest('hex');
    db.exec('COMMIT');
    if(!apply)return {summary,signature};
    if(signature!==expected||Date.now()>expiry||!keys.some(key=>sections[key]&&summary[key].add>0))throw stale();
    // Keep expensive parsing, date conversion and history projection outside
    // the write lock. Recheck identity, projection and ownership inside it.
    db.exec('BEGIN IMMEDIATE');
    checkAdmin(db,actor,session);
    const current=importProfiles(db,tables,{sections,now});
    if(profileHash(current)!==before||stageWallets(db,tables,current,sections).digest!==wallets.digest)throw stale();
    if(summary.resellers.add||summary.subscribers.add){
      if(profileHash(importProfiles(db,tables,{sections,now,apply:true}))!==before)throw stale();
    }
    wallets.commit(actor,now);
    if(hasBilling)commitHistory();
    const added=keys.filter(key=>sections[key]).map(key=>key+' '+summary[key].add).join(', ');
    db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?)').run(randomId(),actor,null,'PROradius import completed',added,new Date().toISOString());
    db.exec('COMMIT');
    return {summary};
  }finally{
    if(db.isTransaction)db.exec('ROLLBACK');
    db.close();
  }
}

const messages={
  400:'Unrecognized or incomplete PROradius backup. Choose a complete MySQL .sql.gz file.',
  403:'Administrator session expired. Sign in again.',
  409:stale().message,
  413:'Backup exceeds a size, row or field limit.',
  503:'The import could not be completed. Check available resources and database status, then preview again.'
};
if(!isMainThread&&workerData?.job==='pro-import'){
  try{parentPort.postMessage(await reconcileImport(workerData));}
  catch(error){parentPort.postMessage({error:Object.hasOwn(messages,error.status)?error.status:503});}
}
function execute(payload){
  return new Promise((done,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:{...payload,job:'pro-import'},transferList:[payload.bytes.buffer],
      resourceLimits:{maxOldGenerationSizeMb:640},execArgv:[]});
    let outcome;
    const deadline=setTimeout(()=>worker.terminate(),10*60*1000);
    worker.once('message',data=>{outcome=data;});
    worker.once('error',()=>{outcome=null;});
    worker.once('exit',code=>{
      clearTimeout(deadline);
      if(code===0&&outcome?.summary)done(outcome);
      else{const status=outcome?.error||503;reject(invalid(status,messages[status]));}
    });
  });
}
export function createProradiusImport({dbPath}){
  let busy=false;
  const previews=new Map();
  return async function handle(req,actor,session,apply){
    if((actor?.role!=='admin'&&!actor?.navigation_permissions?.includes('manage_backup_import'))||actor?.read_only)throw invalid(403,messages[403]);
    if(req.method!=='POST')throw invalid(405,'Use POST to upload a backup.');
    if(!dbPath||dbPath===':memory:')throw invalid(409,'A persistent Nexus database is required.');
    if(busy)throw invalid(409,'Another import is running. Wait for it to finish.');
    if(req.headers['content-type']!=='application/gzip'||req.headers['content-encoding'])
      throw invalid(415,'Choose a gzip-compressed .sql.gz backup.');
    const length=Number(req.headers['content-length']);
    if(!Number.isSafeInteger(length)||length<18||length>max)throw invalid(413,'Choose a gzip backup up to 64 MiB.');
    const list=String(req.headers['x-import-sections']??'').split(',');
    if(!list.length||list.length!==new Set(list).size||list.some(k=>!keys.includes(k)))
      throw invalid(400,'Select valid record sections.');
    const sections=Object.fromEntries(keys.map(k=>[k,list.includes(k)]));
    const now=Date.now();
    for(const [key,record] of previews)if(record.expiry<=now)previews.delete(key);
    const token=req.headers['x-import-preview'];
    const preview=apply?previews.get(token):null;
    if(apply&&(!preview||preview.session!==session||preview.actor!==actor.id||preview.sections!==JSON.stringify(sections)))throw stale();
    if(apply&&preview.wallets&&req.headers['x-import-confirm-wallets']!=='yes')
      throw invalid(400,'Review and confirm the live wallet amounts before applying.');
    busy=true;
    let bytes;
    try{
      bytes=Buffer.alloc(length);let cursor=0;
      for await(const chunk of req){
        if(cursor+chunk.length>length)throw invalid(413,messages[413]);
        chunk.copy(bytes,cursor);cursor+=chunk.length;
      }
      if(cursor!==length||bytes[0]!==31||bytes[1]!==139)throw invalid(400,messages[400]);
      const sha=digest(bytes);
      if(apply){
        if(sha!==preview.file||Date.now()>preview.expiry)throw stale();
        previews.delete(token);
      }
      const result=await withBackupLock(dbPath,()=>execute({dbPath,bytes,sections,actor:actor.id,session,expected:preview?.signature,expiry:preview?.expiry}));
      if(apply)return {summary:result.summary,applied:true};
      const key=randomBytes(32).toString('hex'),expiry=Date.now()+15*60*1000;
      if(previews.size>=16)previews.delete(previews.keys().next().value);
      const wallets=Boolean(result.summary.wallets?.add||result.summary.subscriberWallets?.add);
      previews.set(key,{actor:actor.id,session,file:sha,sections:JSON.stringify(sections),expiry,signature:result.signature,wallets});
      return {summary:result.summary,applied:false,token:key,expires_at:new Date(expiry).toISOString()};
    }finally{if(bytes?.length)bytes.fill(0);busy=false;}
  };
}
