import {parentPort,workerData} from 'node:worker_threads';
import {createHourStore} from './flow-hour-store.mjs';

let store,nextOpen=0,hours=workerData.retention_hours;
function database(){
  if(store)return store;
  if(Date.now()<nextOpen)throw Error('Store unavailable');
  nextOpen=Date.now()+15000;
  store=createHourStore({dbPath:workerData.dbPath,retention_hours:hours});
  return store;
}
function discard(){
  try{store?.close();}catch{}
  store=null;
}
function maintain(){
  let ok=false;
  try{database().setRetention(hours);ok=true;}catch{discard();}
  parentPort.postMessage({type:'health',ok});
}
// The worker receives the configured retention at launch, including restarts.
// Probe the store even when incoming observations are disabled.
maintain();
const timer=setInterval(maintain,2000);
parentPort.on('message',message=>{
  if(message.type==='close'){
    clearInterval(timer);discard();parentPort.close();return;
  }
  if(message.type==='configure'){
    hours=message.retention_hours;
    maintain();return;
  }
  if(message.type==='write'){
    let written=null;
    try{written=database().write(message.rows);}catch{/* Report loss without returning data or paths. */}
    parentPort.postMessage({type:'ack',ok:written!==null,written});return;
  }
  if(message.type==='query'){
    let result=null;
    try{result=database().query(message.query);}catch{/* A missing store must not appear empty and healthy. */}
    parentPort.postMessage({type:'query',id:message.id,result});
  }
});
