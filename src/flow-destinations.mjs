import {Worker} from 'node:worker_threads';

const HOUR=3600000,BUFFER=30000,BATCH=2000;
const utcHour=time=>new Date(time).toISOString().slice(0,13);
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};

// Coalesce committed deltas on the event loop. All endpoint disk access,
// including retention and sorting, happens outside RADIUS request handling.
export function createFlowDestinations({dbPath,now=Date.now}){
  const pending=new Map(),requests=new Map(),started=now();
  let worker,serial=0,busy=false,closed=false,stopResolve,shutdown,stopTimer;
  let enabled=true,retentionHours=24,configured=false,revision=0;
  let lastFlush=null,lastGap=null,healthyAt=null,retryAt=0;
  function gap(){lastGap=now();}
  function health(ok){
    healthyAt=ok?now():null;
    if(!ok)gap();
  }
  function status(){
    const at=now(),available=!closed&&!!worker&&healthyAt!==null&&at-healthyAt<10000;
    return {enabled,retention_hours:retentionHours,available,
      partial:!available||!enabled||lastGap!==null&&lastGap>at-retentionHours*HOUR,last_flush_at:lastFlush};
  }
  function unavailable(){
    health(false);retryAt=now()+15000;busy=false;
    for(const resolve of requests.values())resolve(null);
    requests.clear();
  }
  function launch(){
    if(!configured||worker||closed||now()<retryAt)return;
    try{
      const thread=new Worker(new URL('./flow-hour-worker.mjs',import.meta.url),{
        workerData:{dbPath,retention_hours:retentionHours},env:{},execArgv:[]});
      worker=thread;
      thread.on('message',msg=>{
        if(worker!==thread)return;
        if(msg.type==='health'){health(msg.ok);return;}
        if(msg.type==='query'){
          if(!msg.result)health(false);
          requests.get(msg.id)?.(msg.result);requests.delete(msg.id);
          return;
        }
        if(msg.type==='ack'){
          busy=false;
          health(msg.ok);
          if(msg.written>0)lastFlush=new Date(now()).toISOString();
          if(closed||pending.size>=BATCH)flush();
        }
      });
      thread.on('error',()=>{if(worker===thread)unavailable();});
      thread.on('exit',()=>{
        if(worker!==thread)return;
        worker=null;unavailable();
        if(closed){clearTimeout(stopTimer);stopResolve?.();}
      });
      thread.unref();
    }catch{unavailable();}
  }
  function configure({enabled:next=true,retention_hours:hours=24}={}){
    if(typeof next!=='boolean'||!Number.isInteger(hours)||hours<1||hours>168)
      throw RangeError('Choose whether to collect flow history and retain 1 to 168 hours.');
    if(closed)return;
    if(configured&&enabled!==next)gap();
    if(hours<retentionHours){
      const oldest=utcHour(now()-(hours-1)*HOUR);
      for(const [key,row] of pending)if(row.hour<oldest)pending.delete(key);
    }
    const changed=hours!==retentionHours;
    enabled=next;retentionHours=hours;configured=true;
    if(changed)revision++;
    if(!worker)launch();
    else if(changed){
      try{worker.postMessage({type:'configure',retention_hours:hours});}
      catch{unavailable();void worker.terminate();}
    }
  }
  function flush(){
    if(!worker)launch();
    if(!worker||busy)return;
    if(!pending.size){
      if(closed)worker.postMessage({type:'close'});
      return;
    }
    const rows=[];
    for(const [key,value] of pending){
      pending.delete(key);rows.push(value);
      if(rows.length===BATCH)break;
    }
    busy=true;
    try{worker.postMessage({type:'write',rows});}catch{busy=false;health(false);}
  }
  function observe({subscriberId,remote,direction,bytes,end,record}){
    if(!configured||!enabled||closed||!bytes)return;
    const current=now();
    if(end<(Math.floor(current/HOUR)-retentionHours+1)*HOUR||end>=(Math.floor(current/HOUR)+1)*HOUR)return;
    const protocol=Number.isInteger(record.protocol)&&record.protocol>=0&&record.protocol<=255?record.protocol:null;
    const port=direction==='download'?record.src_port:record.dst_port;
    const remote_port=[6,17,132].includes(protocol)&&Number.isInteger(port)&&port>0&&port<=65535?port:null;
    const last_seen=new Date(end).toISOString(),hour=last_seen.slice(0,13);
    const key=subscriberId+'|'+hour+'|'+remote+'|'+protocol+'|'+remote_port;
    let item=pending.get(key);
    if(!item){
      if(pending.size>=BUFFER){gap();return;}
      item={subscriber_id:subscriberId,hour,remote_ip:remote,protocol,remote_port,
        download_bytes:0,upload_bytes:0,flows:0,last_seen};
      pending.set(key,item);
    }
    const field=direction==='download'?'download_bytes':'upload_bytes';
    if(!Number.isSafeInteger(item[field]+bytes)){gap();return;}
    item[field]+=bytes;item.flows++;
    if(last_seen>item.last_seen)item.last_seen=last_seen;
    if(pending.size>=BATCH&&!busy)flush();
  }
  async function request(db,actor,params){
    if(actor?.role!=='admin'||actor.read_only||!actor.id)fail(403,'Administrator access is required.');
    const at=now(),requestedRevision=revision,hours=Array.from({length:retentionHours},(_,i)=>utcHour(at-i*HOUR));
    const {subscriber_id:id,hour=hours[0],page='1',search=''}=Object.fromEntries(params);
    if(params.size!==new Set(params.keys()).size||[...params.keys()].some(k=>!['subscriber_id','hour','page','search'].includes(k))||
       !/^[a-zA-Z0-9_-]{1,128}$/.test(id??'')||!hours.includes(hour)||!/^[1-9]\d{0,5}$/.test(page)||
       !/^[a-fA-F0-9.:]{0,45}$/.test(search))fail(400,'Select a subscriber, a recent UTC hour and an IP address prefix or port.');
    const sub=db.prepare(`SELECT s.id,p.archived_at FROM subscribers s LEFT JOIN reference_subscriber_profiles p
      ON p.subscriber_id=s.id WHERE s.id=?`).get(id);
    if(!sub||sub.archived_at)fail(404,'Subscriber record not found.');
    if(closed||requests.size>=16)fail(503,'Diagnostics are busy.');
    const query={subscriber_id:id,hour,search:search.toLowerCase(),page:Number(page)};
    // Refreshing one page never blocks the primary connection on disk I/O.
    const result=worker?await new Promise(resolve=>{
      const ticket=++serial;
      const timer=setTimeout(()=>{requests.delete(ticket);health(false);resolve(null);},7000);
      requests.set(ticket,data=>{clearTimeout(timer);resolve(data);});
      try{worker.postMessage({type:'query',id:ticket,query});}
      catch{clearTimeout(timer);requests.delete(ticket);health(false);resolve(null);}
    }):null;
    if(requestedRevision!==revision)fail(409,'Flow history retention changed. Refresh the hour list.');
    return {enabled,hour,hours,items:result?.items??[],total:result?.total??0,page:Number(page),page_size:100,
      available:!!result,partial:!result||status().partial||utcHour(started)===hour,
      last_flush_at:lastFlush};
  }
  // Startup settings come from the primary service. Never start pruning
  // persistent data under a default while that service is still opening.
  const timer=setInterval(flush,1000);timer.unref();
  function close(){
    if(shutdown)return shutdown;
    closed=true;clearInterval(timer);
    shutdown=new Promise(resolve=>{
      stopResolve=resolve;
      if(!worker){resolve();return;}
      stopTimer=setTimeout(()=>{void worker?.terminate();resolve();},4500);
      flush();
    });
    return shutdown;
  }
  return {configure,status,observe,request,close,flush};
}
