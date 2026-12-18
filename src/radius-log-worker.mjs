import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createRadiusEvents, prepareRadiusEvent } from './radius-events.mjs';

// This thread has one private log database. No accounting connection, server
// key, HTTP listener or NetFlow socket is shared with the worker.
const limit=2048;
const unavailable=()=>Object.assign(Error('RADIUS log storage is temporarily unavailable.'),{status:503});

export async function startRadiusLogWorker({path,key}) {
  if(!/^[a-f0-9]{64}$/i.test(key??''))throw Error('Invalid event signing key');
  let worker,ready=false,closing=false,stop,retry,sequence=0,pending=0,skipped=0;
  const requests=new Map();
  function send(message){
    worker.postMessage({...message,skipped});
    skipped=0;
  }
  function start(){
    return new Promise(resolve=>{
      ready=false;
      worker=new Worker(new URL(import.meta.url),{
        name:'radius-log',env:{},execArgv:[],workerData:{kind:'radius-log',path}
      });
      worker.on('message',message=>{
        if(message.type==='ready'){
          ready=true;
          resolve();
        }else if(message.type==='released'){
          pending=Math.max(0,pending-message.count);
        }else if(message.type==='result'){
          const request=requests.get(message.id);
          requests.delete(message.id);
          if(!request)return;
          clearTimeout(request.timer);
          if(message.failed)request.reject(unavailable());
          else request.resolve(message.result);
        }
      });
      // A worker error is followed by exit. Reopen only after the single
      // previous writer has exited. Never retry a log or policy request.
      worker.once('error',()=>{});
      worker.once('exit',()=>{
        ready=false;
        resolve();
        for(const request of requests.values())if(request){
          clearTimeout(request.timer);
          request.reject(unavailable());
        }
        requests.clear();
        if(!closing){
          pending=0;
          console.error('RADIUS log worker exited unexpectedly. Restarting log storage.');
          schedule();
        }
      });
    });
  }
  function schedule(){
    if(!closing)retry=setTimeout(()=>{if(!closing)start().catch(schedule);},3000);
  }
  // Keep the observation path nonblocking even during a long filtered export.
  function enqueue(input){
    if(closing)return false;
    if(!ready||pending>=limit){skipped++;return false;}
    const event=prepareRadiusEvent(input,key);
    if(!event){skipped++;return false;}
    try{send({type:'event',event});pending++;return true;}
    catch{skipped++;return false;}
  }
  function request(type,params={}){
    if(!ready||closing||requests.size>=8)return Promise.reject(unavailable());
    const id=++sequence;
    return new Promise((resolve,reject)=>{
      // Time out the HTTP caller but keep its slot occupied until completion.
      // A stuck worker cannot accumulate unbounded new export requests.
      const timer=setTimeout(()=>{
        requests.set(id,null);
        reject(unavailable());
      },12000);
      requests.set(id,{resolve,reject,timer});
      try{send({type,id,...params});}
      catch{clearTimeout(timer);requests.delete(id);reject(unavailable());}
    });
  }
  function close(){
    if(stop)return stop;
    closing=true;
    clearInterval(report);clearTimeout(retry);
    if(!worker||worker.threadId===-1)return stop=Promise.resolve();
    stop=new Promise((resolve,reject)=>{
      let drained=false;
      worker.on('message',m=>{if(m.type==='closed')drained=true;});
      worker.once('exit',code=>drained&&code===0?resolve():reject(unavailable()));
      send({type:'close'});
    });
    return stop;
  }
  await start().catch(schedule);
  const report=setInterval(()=>{if(ready&&skipped&&!closing)send({type:'drops'});},1000);
  report.unref();
  return {enqueue,close,flush:()=>request('flush'),coverage:()=>request('coverage'),
    query:(filters={},options={})=>request('query',{filters,options})};
}

if(!isMainThread&&workerData?.kind==='radius-log'){
  const store=createRadiusEvents({enabled:true,path:workerData.path,autoStart:false,queueLimit:limit});
  let received=0;
  function flush(){
    const ok=store.flush(),count=received-store.pending();
    if(count>0){
      received-=count;
      parentPort.postMessage({type:'released',count});
    }
    return ok;
  }
  const timer=setInterval(flush,250);
  parentPort.on('message',message=>{
    if(message.skipped)store.noteDrops(message.skipped);
    const {type,id}=message;
    if(type==='event'){received++;store.enqueue(message.event);return;}
    if(type==='drops')return;
    if(type==='close'){
      clearInterval(timer);
      store.close();
      parentPort.postMessage({type:'closed'});
      parentPort.close();
      return;
    }
    try{
      let result;
      if(type==='query')result=store.query(message.filters,message.options);
      else if(type==='flush')result=flush();
      else if(type==='coverage')result=store.coverage();
      else throw unavailable();
      parentPort.postMessage({type:'result',id,result});
    }catch{parentPort.postMessage({type:'result',id,failed:true});}
  });
  parentPort.postMessage({type:'ready'});
}
