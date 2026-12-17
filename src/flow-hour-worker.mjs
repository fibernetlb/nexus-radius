import {parentPort,workerData} from 'node:worker_threads';
import {createHourStore} from './flow-hour-store.mjs';

let store,nextOpen=0;
function database(){
  if(store)return store;
  if(Date.now()<nextOpen)throw Error('Store unavailable');
  nextOpen=Date.now()+15000;
  store=createHourStore({dbPath:workerData.dbPath});
  return store;
}
function discard(){
  try{store?.close();}catch{}
  store=null;
}
const timer=setInterval(()=>{try{database().prune();}catch{discard();}},2000);
parentPort.on('message',message=>{
  if(message.type==='close'){
    clearInterval(timer);discard();parentPort.close();return;
  }
  if(message.type==='write'){
    let ok=false;
    try{database().write(message.rows);ok=true;}catch{/* Report loss without returning data or paths. */}
    parentPort.postMessage({type:'ack',ok});return;
  }
  if(message.type==='query'){
    let result=null;
    try{result=database().query(message.query);}catch{/* A missing store must not appear empty and healthy. */}
    parentPort.postMessage({type:'query',id:message.id,result});
  }
});
