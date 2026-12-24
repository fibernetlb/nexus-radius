import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';

// All connections retain FULL synchronization. A finite automatic checkpoint
// remains on both writers if the background thread stalls or exits.
export function configureWriter(db){
  db.exec('PRAGMA wal_autocheckpoint=16384; PRAGMA cache_size=-32768');
}
export function startCheckpoints(path){
  const worker=new Worker(new URL(import.meta.url),{name:'wal-maintenance',workerData:{path,checkpoint:true},env:{},execArgv:[]});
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
  parentPort.once('message',()=>{clearInterval(timer);db.close();parentPort.close();});
}
