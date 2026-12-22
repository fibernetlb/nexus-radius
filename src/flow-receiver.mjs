import dgram from 'node:dgram';
import {parentPort,workerData} from 'node:worker_threads';

// Keep the UDP event loop independent of synchronous SQLite checkpoints and
// writer contention. One ordered channel preserves templates and data order.
// Credits include messages queued in both threads until the consumer replies.
const udp=dgram.createSocket('udp4');
const maxBytes=16*1024*1024,maxPackets=16384;
let bytes=0,count=0,batch=[],size=0,scheduled=null,dropped=0,lastSource;
function flush(){
  scheduled=null;
  if(!batch.length)return;
  parentPort.postMessage({type:'packets',items:batch,size},batch.map(item=>item.bytes.buffer));
  batch=[];size=0;
}
function report(){
  if(!dropped)return;
  parentPort.postMessage({type:'overflow',count:dropped,address:lastSource});
  dropped=0;
}
const timer=setInterval(report,1000);
udp.on('message',(packet,{address,port})=>{
  if(count>=maxPackets||bytes+packet.length>maxBytes){
    dropped++;lastSource=address;return;
  }
  // Never transfer a pooled Buffer or unrelated bytes.
  const data=Uint8Array.from(packet);
  count++;bytes+=data.length;size+=data.length;
  batch.push({bytes:data,address,port});
  if(batch.length>=64){clearImmediate(scheduled);flush();}
  else if(!scheduled)scheduled=setImmediate(flush);
});
parentPort.on('message',message=>{
  if(message==='close'){
    udp.close(()=>{
      clearInterval(timer);clearImmediate(scheduled);flush();report();
      parentPort.postMessage({type:'end'});
      parentPort.close();
    });
  }else{
    count-=message.count;bytes-=message.size;
  }
});
udp.bind(workerData.port,workerData.host,()=>{
  try{if(udp.getRecvBufferSize()<1048576)udp.setRecvBufferSize(1048576);}catch{}
  parentPort.postMessage({type:'ready',address:udp.address()});
});
