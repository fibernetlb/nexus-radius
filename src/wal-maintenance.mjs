import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';

// All connections retain FULL synchronization. A finite automatic checkpoint
// remains on both writers if the background thread stalls or exits.
export function configureWriter(db){
  db.exec('PRAGMA wal_autocheckpoint=16384; PRAGMA cache_size=-32768');
}
// Keep replay protection for at least 72 hours. Let the system clock settle
// after startup or a wall-clock step before expiring any keys.
export function replayMaintenance(db,wall=Date.now,monotonic=()=>performance.now()){
  let last=wall(),tick=monotonic(),resume=tick+120000;
  const purge=db.prepare('DELETE FROM flow_batches WHERE rowid IN (SELECT rowid FROM flow_batches INDEXED BY flow_batches_received WHERE received_at<? ORDER BY received_at LIMIT 128)');
  return ()=>{
    const now=wall(),at=monotonic();
    if(Math.abs((now-last)-(at-tick))>2000)resume=at+120000;
    last=now;tick=at;
    if(at<resume)return 0;
    try{return purge.run(new Date(now-72*3600000).toISOString()).changes;}
    catch(error){if([5,6].includes(error.errcode&255))return 0;throw error;}
  };
}
export function startCheckpoints(path,{replayCleanup=false}={}){
  const worker=new Worker(new URL(import.meta.url),{name:'wal-maintenance',workerData:{path,checkpoint:true,replayCleanup},env:{},execArgv:[]});
  let stopped=false,progress=0;
  worker.on('message',pages=>{if(Number.isInteger(pages)&&pages>0)progress=pages;});
  const done=new Promise(resolve=>{
    worker.on('error',()=>{});
    worker.once('exit',()=>{
      if(!stopped)console.error('Background SQLite checkpoint stopped. Automatic checkpoints remain enabled.');
      resolve();
    });
  });
  worker.unref();
  return {get progress(){return progress;},close(){if(!stopped){stopped=true;worker.ref();worker.postMessage('stop');}return done;}};
}
if(!isMainThread&&workerData?.checkpoint===true){
  const db=new DatabaseSync(workerData.path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL');
  if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal')throw Error('WAL required');
  let cleaner;
  if(workerData.replayCleanup){
    configureWriter(db);
    const sweep=replayMaintenance(db);
    let reported=false;
    cleaner=setInterval(()=>{
      try{sweep();reported=false;}
      catch{if(!reported)console.error('Replay retention cleanup will retry');reported=true;}
    },200);
  }
  const checkpoint=db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
  let failed=false;
  const timer=setInterval(()=>{
    try{
      const result=checkpoint.get();
      if(result.log>0&&result.log===result.checkpointed)parentPort.postMessage(result.log);
      failed=false;
    }catch{
      if(!failed)console.error('SQLite background checkpoint will retry');
      failed=true;
    }
  },750);
  parentPort.once('message',()=>{clearInterval(timer);clearInterval(cleaner);db.close();parentPort.close();});
}
