import {configureWriter} from './wal-maintenance.mjs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import dgram from 'node:dgram';
import { normalizeIp } from './ip.mjs';
import { protectConnection } from './sql-policy.mjs';
import { createFlowWriter } from './service.mjs';
import { createFlowQueue } from './flow-ingest.mjs';
import { NetflowDecoder } from './netflow.mjs';

// The collector owns the UDP socket, template cache and SQLite writer. Only
// committed subscriber IDs, bounded operational events and counters cross
// threads. The application remains the sole policy and CoA dispatcher.
export function startFlowWorker({ dbPath, timezone, host, port, collector = {},
    onReconcile, onEvent, onFailure, writerSignal }) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url), {
      name:'netflow', env:{}, execArgv:[],
      workerData:{kind:'flow',dbPath,timezone,host,port,writerSignal}
    });
    let running=false,closing=false,drained=false,failure;
    let finish;
    const done=new Promise(resolveDone=>{finish=resolveDone;});
    const initial={...collector};
    const close=async()=>{
      if(!closing){
        closing=true;
        worker.postMessage('close');
      }
      await done;
      if(!drained||failure)throw failure??new Error('NetFlow worker exited before draining');
    };
    worker.on('message',m=>{
      switch(m.type){
        case 'ready':
          running=true;
          resolve({address:m.address,close});
          break;
        case 'stats':
          for(const k of ['packets','decode_errors','ingest_errors'])collector[k]=(initial[k]??0)+m.stats[k];
          collector.last_packet=m.stats.last_packet??initial.last_packet??null;
          if(m.stats.last_error!==null)collector.last_error=m.stats.last_error;
          break;
        case 'event':
          onEvent?.(m.code,m.address);
          break;
        case 'committed':
          // Never replay a committed packet on a policy error. The periodic
          // sweep is also the recovery path for a lost worker notification.
          try{onReconcile?.(m.ids);}
          catch{
            collector.ingest_errors=(collector.ingest_errors??0)+1;
            initial.ingest_errors=(initial.ingest_errors??0)+1;
            onEvent?.('POLICY_RECONCILE_FAILED');
          }finally{if(!closing)worker.postMessage('ack');}
          break;
        case 'drained':drained=true;break;
      }
    });
    worker.once('error',error=>{failure=error;});
    worker.once('exit',code=>{
      finish();
      if(closing&&drained&&code===0&&!failure)return;
      failure??=new Error('NetFlow worker exited unexpectedly ('+code+')');
      if(!running)reject(failure);
      else if(!closing)onFailure?.(failure);
    });
  });
}

function collect({dbPath,timezone,host,port,writerSignal}){
  // Migrations and initial configuration belong to the main service.
  if(!dbPath||dbPath===':memory:'||!statSync(dbPath).isFile())throw Error('NetFlow needs an initialized database');
  const db=new DatabaseSync(dbPath,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
  if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal')throw Error('NetFlow requires WAL mode');
  configureWriter(db);
  protectConnection(db);
  const stats={packets:0,decode_errors:0,ingest_errors:0,last_packet:null,last_error:null};
  const reader=new Worker(new URL('./flow-receiver.mjs',import.meta.url),{
    name:'flow-receiver',env:{},execArgv:[],workerData:{host,port}
  });
  let receivedEnd=false;
  reader.on('error',error=>{throw error;});
  reader.on('exit',code=>{if(!receivedEnd||code!==0)throw Error('NetFlow receiver stopped unexpectedly');});
  const decoder=new NetflowDecoder({compact:true});
  const send=data=>parentPort.postMessage(data);
  const pending=new Set();
  let awaiting=false,closing=false,dirty=false,lastEvent=-Infinity;
  function reconcile(ids){for(const id of ids)pending.add(id);}
  function notify(){
    if(!pending.size||awaiting)return;
    const ids=[];
    for(const id of pending){
      pending.delete(id);ids.push(id);
      if(ids.length>=64)break;
    }
    awaiting=true;
    send({type:'committed',ids});
  }
  function event(code,address){
    const now=performance.now();
    if(now-lastEvent<5000)return;
    lastEvent=now;
    send({type:'event',code,address});
  }
  function rejected(error,address,ingest){
    if(ingest)stats.ingest_errors++;else stats.decode_errors++;
    stats.last_error=String(error.message).slice(0,300);
    dirty=true;
    event(ingest?'FLOW_INGEST_FAILED':'FLOW_DECODE_FAILED',address);
  }
  const writer=createFlowWriter({db,timezone,reconcile});
  const queue=createFlowQueue({
    ingest:batches=>{
      // Yield only between batches, never with a SQLite transaction open.
      // The separate UDP receiver continues buffering. SQLite still owns
      // locking and retries if a request outlives this bounded handoff.
      if(writerSignal&&Atomics.load(writerSignal,0))Atomics.wait(writerSignal,0,1,110);
      return writer.ingest(batches);
    },
    onError:(error,packet)=>rejected(error,packet.exporter_ip,true)
  });
  function processPacket(packet,rinfo){
    stats.packets++;stats.last_packet=new Date().toISOString();dirty=true;
    let batch;
    try{
      const ip=normalizeIp(rinfo.address);
      const allowed=writer.exporterId(ip);
      if(!allowed){event('FLOW_EXPORTER_UNREGISTERED',ip);return;}
      batch=decoder.decode(packet,ip,rinfo.port);
      if(batch.warnings?.length){
        stats.last_error=batch.warnings.join('; ').slice(0,300);
        event('FLOW_PROTOCOL_WARNING',ip);
      }
      if(batch.records.length)queue.push({exporter_ip:ip,nas_id:allowed,batch_id:batch.batch_id,records:batch.records});
    }catch(error){rejected(error,rinfo.address,!!batch);}
  }
  const notifications=setInterval(()=>notify(),50);
  const counters=setInterval(()=>{if(dirty){send({type:'stats',stats});dirty=false;}},250);
  parentPort.on('message',command=>{
    if(command==='ack'){awaiting=false;if(pending.size>=64)notify();return;}
    if(command!=='close'||closing)return;
    closing=true;
    reader.postMessage('close');
  });
  reader.on('message',message=>{
    if(message.type==='ready'){send(message);return;}
    if(message.type==='packets'){
      for(const {bytes,address,port} of message.items){
        processPacket(Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength),{address,port});
      }
      reader.postMessage({count:message.items.length,size:message.size});
      return;
    }
    if(message.type==='overflow'){
      stats.ingest_errors+=message.count;
      stats.last_error='NetFlow receive queue capacity exceeded';
      dirty=true;
      event('FLOW_INGEST_FAILED',message.address);
      return;
    }
    if(message.type==='end'){
      receivedEnd=true;
      clearInterval(notifications);clearInterval(counters);
      queue.flush();
      while(pending.size){awaiting=false;notify();}
      send({type:'stats',stats});
      db.close();
      send({type:'drained'});
      parentPort.close();
    }
  });
}

if(!isMainThread&&workerData?.kind==='flow')collect(workerData);
