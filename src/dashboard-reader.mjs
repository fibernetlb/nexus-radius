import {Worker,parentPort,workerData,isMainThread} from 'node:worker_threads';
import {randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {createService} from './service.mjs';
import {protectConnection} from './sql-policy.mjs';
import {requestLiveTraffic,normalizeLiveTrafficSnapshot,normalizeTrafficSources} from './live-traffic-client.mjs';
import {createPresenceReader,readPresence} from './verified-presence.mjs';

const paths=new Set(['/overview','/users/directory','/users/online-traffic','/users/quota-usage','/resellers']);
export function startDashboardReader(dbPath,timezone,{live=false}={}){
 const worker=new Worker(new URL(import.meta.url),{workerData:{dashboard:true,dbPath,timezone,live},name:'dashboard',env:{},execArgv:[]});
 const pending=new Map();
 let sequence=0,disabled=false,closing=false;
 function fallback(){
  if(!closing&&!disabled)console.error('Dashboard reader unavailable. Using local reads.');
  disabled=true;
  for(const resolve of pending.values())resolve(null);
  pending.clear();
 }
 worker.on('error',fallback);
 worker.on('exit',fallback);
 worker.on('message',({id,response})=>{
  const resolve=pending.get(id);
  pending.delete(id);
  resolve?.(response);
 });
 worker.unref();
 return {
  async get({path,token,actorId,query,compress,evidence}){
   if(disabled||!paths.has(path)||pending.size>=16)return null;
   const id=++sequence;
   return new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>{pending.delete(id);resolve(null);},5000);
    pending.set(id,result=>{clearTimeout(timeout);resolve(result);});
    try{worker.postMessage({queuedAt:performance.now(),id,path,token,actorId,query,compress,evidence});}
    catch(error){clearTimeout(timeout);pending.delete(id);reject(error);}
   });
  },
  async close(){closing=true;fallback();await worker.terminate();}
 };
}

if(!isMainThread&&workerData?.dashboard){
 // The existing local collector owns credentials and NAS sampling.
 // Only read its normalized counters and owner inventory during dashboard demand.
 let lastRead=-Infinity,evidence,sample={configured:false,items:[]},reading,until=0,timer;
 const client={
  snapshot:()=>evidence?.snapshot??sample,
  readPresence:(snapshot,at)=>evidence?readPresence(evidence.owners,snapshot,at):presence.read(snapshot,at),
  demand(){},
  async currentSnapshot(){
   const age=Date.now()-Date.parse(sample.observed_at);
   if(sample.status==='live'&&age>=0&&age<3000&&performance.now()-lastRead<650)return sample;
   reading??=requestLiveTraffic('/snapshot').then(normalizeLiveTrafficSnapshot)
    .then(value=>{lastRead=performance.now();return sample=value;}).catch(()=>sample={configured:false,items:[]}).finally(()=>{reading=null;});
   return reading;
  },
  async sources(){return normalizeTrafficSources(await requestLiveTraffic('/sources',{timeoutMs:3500}));}
 };
 const presence=createPresenceReader(client);
 async function refresh(){
  if(Date.now()>=until){clearInterval(timer);timer=null;return;}
  await Promise.allSettled([client.currentSnapshot(),presence.prepare()]);
 }
 async function demand(){
  until=Date.now()+10000;
  timer??=setInterval(refresh,1000).unref();
  // A warm reader polls independently. Do not queue every web request behind a source lookup.
  const age=Date.now()-Date.parse(sample.observed_at);
  if(sample.status==='live'&&age>=0&&age<2000){
   if(performance.now()-lastRead>=750)void refresh();
   return;
  }
  await refresh();
 }
 // No production encryption key, migration or direct NAS connection.
 const service=createService({dashboardReader:true,dbPath:workerData.dbPath,timezone:workerData.timezone,
  encryptionKey:randomBytes(32).toString('hex'),liveTrafficClient:client});
 const db=service.db;
 protectConnection(db);
 function render({path,token,actorId,query,compress,queuedAt}){
  if(!paths.has(path))return null;
  db.exec('BEGIN DEFERRED');
  let result;
  try{
   const actor=service.authenticate(token);
   if(!actor||actor.id!==actorId)return {status:401,error:'Sign in to continue.'};
   const waited=Math.max(0,Math.floor(performance.now()-queuedAt));
   result=service.referenceRequest({actor,method:'GET',path,query,body:{}});
   if(!result||typeof result.then==='function'||result.download)return null;
   if(path==='/users/online-traffic'&&result.data)result.data.before_sample_ms=waited;
  }finally{db.exec('ROLLBACK');}
  const json=JSON.stringify({data:result.data});
  const gzip=compress&&json.length>=4096;
  const body=gzip?gzipSync(json,{level:1}):Buffer.from(json);
  return {body,gzip,status:result.status||200};
 }
 parentPort.on('message',async message=>{
  let response=null;
  try{
   if(workerData.live&&!message.evidence&&['/overview','/users/directory','/users/online-traffic'].includes(message.path))await demand();
   evidence=message.evidence;
   response=render(message);
  }catch(error){
   if(error.status>=400&&error.status<500)response={status:error.status,error:error.message};
   // Unexpected failures use the existing authenticated handler.
  }finally{evidence=null;}
  parentPort.postMessage({id:message.id,response});
 });
}
