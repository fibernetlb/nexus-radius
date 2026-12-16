import http from 'node:http';
import {isIP} from 'node:net';
import {createHash} from 'node:crypto';

export const LIVE_TRAFFIC_SOCKET='/run/accel-radius-traffic/control.sock';
const STATES=new Set(['credentials_required','disabled','connecting','live','stale','nas_disabled','unreachable','authentication_failed','protocol_error','configuration_error']);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const printable=(value,max)=>typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=max&&!/[\u0000-\u001f\u007f-\u009f]/u.test(value);
const stamp=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
export class LiveTrafficError extends Error{constructor(status=503){super('The NAS traffic API is unavailable. Check Live Traffic and NAS API settings.');this.status=status;this.code='live_traffic_unavailable';}}
export function normalizeLiveTrafficStatus(value){
 if(!plain(value)||value.configured!==true||typeof value.host!=='string'||!isIP(value.host)||!Number.isSafeInteger(value.port)||value.port<1||value.port>65535||typeof value.radius_enabled!=='boolean'||typeof value.nas_reachable!=='boolean'||typeof value.has_credentials!=='boolean'||value.interval_seconds!==1||!STATES.has(value.status)||!(typeof value.nas_enabled==='boolean'||value.nas_enabled===null)||!value.nas_reachable&&value.nas_enabled!==null||value.api_username!==undefined&&!printable(value.api_username,120))throw new LiveTrafficError();
 return{configured:true,host:value.host,port:value.port,radius_enabled:value.radius_enabled,nas_enabled:value.nas_enabled,nas_reachable:value.nas_reachable,status:value.status,interval_seconds:1,has_credentials:value.has_credentials,...(value.api_username===undefined?{}:{api_username:value.api_username})};
}
export function normalizeLiveTrafficSnapshot(value){
 const status=normalizeLiveTrafficStatus(value);
 if(!(value.observed_at===null||stamp(value.observed_at))||!Array.isArray(value.items)||value.items.length>10000)throw new LiveTrafficError();
 const identities=new Set(),items=value.items.map(row=>{
  if(!plain(row)||!Number.isSafeInteger(row.instance)||row.instance<1||row.instance>38||!printable(row.sid,128)||!printable(row.username,253)||typeof row.ifname!=='string'||!/^ppp[0-9]{1,12}$/.test(row.ifname)||!Number.isSafeInteger(row.ifindex)||row.ifindex<1||!stamp(row.observed_at))throw new LiveTrafficError();
  const unknown=row.download_bps===null&&row.upload_bps===null;
  if(!unknown&&![row.download_bps,row.upload_bps].every(n=>typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER)||!(row.interval_seconds===null||typeof row.interval_seconds==='number'&&Number.isFinite(row.interval_seconds)&&row.interval_seconds>0&&row.interval_seconds<=4)||!unknown&&row.interval_seconds===null)throw new LiveTrafficError();
  const identity=JSON.stringify([row.instance,row.sid,row.username,row.ifname,row.ifindex]);if(identities.has(identity))throw new LiveTrafficError();identities.add(identity);
  return{instance:row.instance,sid:row.sid,username:row.username,ifname:row.ifname,ifindex:row.ifindex,download_bps:row.download_bps,upload_bps:row.upload_bps,interval_seconds:row.interval_seconds,observed_at:row.observed_at};
 });
 return{...status,observed_at:value.observed_at,items};
}
export function normalizeNasDiagnostic(action,value){
 if(!plain(value)||!stamp(value.at))throw new LiveTrafficError();
 if(action==='ping'){
  if(typeof value.reachable!=='boolean'||!(value.rtt_ms===null||typeof value.rtt_ms==='number'&&Number.isFinite(value.rtt_ms)&&value.rtt_ms>=0&&value.rtt_ms<=60000)||value.reachable&&value.rtt_ms===null||!value.reachable&&value.rtt_ms!==null||![['bytes',1,65535],['ttl',0,255]].every(([k,min,max])=>value[k]===null||Number.isSafeInteger(value[k])&&value[k]>=min&&value[k]<=max))throw new LiveTrafficError();
  return{at:value.at,reachable:value.reachable,rtt_ms:value.rtt_ms,bytes:value.bytes,ttl:value.ttl};
 }
 if(action!=='torch'||!Array.isArray(value.flows)||value.flows.length>100||!Number.isSafeInteger(value.packets)||value.packets<0||value.packets>512||typeof value.sample_seconds!=='number'||!Number.isFinite(value.sample_seconds)||value.sample_seconds<=0||value.sample_seconds>5||value.packet_limit!==512||typeof value.limited!=='boolean')throw new LiveTrafficError();
 const flows=value.flows.map(row=>{
  if(!plain(row)||typeof row.src!=='string'||!isIP(row.src)||typeof row.dst!=='string'||!isIP(row.dst)||typeof row.protocol!=='string'||!/^(TCP|UDP|ICMP|OTHER|IP (?:[0-9]{1,3}))$/i.test(row.protocol)||!['src_port','dst_port'].every(k=>row[k]===null||Number.isSafeInteger(row[k])&&row[k]>=0&&row[k]<=65535)||!['upload_bps','download_bps'].every(k=>typeof row[k]==='number'&&Number.isFinite(row[k])&&row[k]>=0&&row[k]<=Number.MAX_SAFE_INTEGER)||!Number.isSafeInteger(row.packets)||row.packets<1||row.packets>512)throw new LiveTrafficError();
  return{src:row.src,dst:row.dst,protocol:row.protocol.toUpperCase(),src_port:row.src_port,dst_port:row.dst_port,upload_bps:row.upload_bps,download_bps:row.download_bps,packets:row.packets};
 });return{at:value.at,flows,packets:value.packets,sample_seconds:value.sample_seconds,packet_limit:512,limited:value.limited};
}
export function requestLiveTraffic(path,{method='GET',body,socketPath=LIVE_TRAFFIC_SOCKET,timeoutMs=2000,maximumBytes=4194304}={}){
 if(!['/status','/snapshot','/credentials','/radius/enabled','/nas/enabled','/ping','/torch'].includes(path)||!['GET','POST','DELETE'].includes(method)||typeof socketPath!=='string'||!socketPath||socketPath.length>512)throw new LiveTrafficError();
 return new Promise((resolve,reject)=>{
  let done=false,timer;const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(value);};
  const encoded=body===undefined?null:Buffer.from(JSON.stringify(body));
  if(encoded?.length>4096){finish(new LiveTrafficError(400));return;}
  const request=http.request({socketPath,path,method,agent:false,headers:{Accept:'application/json',...(encoded?{'Content-Type':'application/json','Content-Length':encoded.length}:{})}},response=>{
   let bytes=0;const chunks=[];response.on('data',chunk=>{bytes+=chunk.length;if(bytes>maximumBytes){finish(new LiveTrafficError());response.destroy();return;}chunks.push(chunk);});
   response.on('error',()=>finish(new LiveTrafficError()));response.on('aborted',()=>finish(new LiveTrafficError()));
   response.on('end',()=>{try{if(response.statusCode!==200||!String(response.headers['content-type']??'').startsWith('application/json'))throw new LiveTrafficError([400,409,429].includes(response.statusCode)?response.statusCode:503);const parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!plain(parsed)||!plain(parsed.data))throw new LiveTrafficError();finish(null,parsed.data);}catch(error){finish(error instanceof LiveTrafficError?error:new LiveTrafficError());}});
  });
  request.on('error',()=>finish(new LiveTrafficError()));timer=setTimeout(()=>{finish(new LiveTrafficError());request.destroy();},timeoutMs);request.end(encoded);
 });
}
export function createLiveTrafficClient({request=requestLiveTraffic,now=Date.now,setTimer=setTimeout,clearTimer=clearTimeout}={}){
 let cached={configured:false,items:[]},timer=null,closed=false,pending=null,provider=null,credentialDigest=null,generation=0,demandUntil=0,refreshAgain=false;
 const unknown=()=>{cached=cached.configured?{...cached,nas_reachable:false,nas_enabled:null,status:'unreachable',observed_at:null,items:[]}:cached;};
 function snapshot(){if(cached.configured&&cached.observed_at!==null&&now()-Date.parse(cached.observed_at)>4000)return{...cached,status:cached.radius_enabled?'stale':'disabled',items:[]};return cached;}
 async function refresh(){
  if(closed||pending)return pending;
  const epoch=generation;
  pending=(async()=>{try{
   const status=normalizeLiveTrafficStatus(await request('/status'));
   if(closed||epoch!==generation)return;
   cached=cached.configured&&cached.host===status.host?{...cached,...status}:{...status,observed_at:null,items:[]};
   const connection=provider?.(status.host)??null;
   const digest=connection?createHash('sha256').update(JSON.stringify(connection)).digest('hex'):'none';
   if(digest!==credentialDigest||connection&&!status.has_credentials){
    if(connection)await request('/credentials',{method:'POST',body:{username:connection.username,password:connection.password,port:connection.port,revision:connection.revision}});
    else await request('/credentials',{method:'DELETE'});
    if(closed||epoch!==generation)return;credentialDigest=digest;
   }
   if(now()<demandUntil){const value=normalizeLiveTrafficSnapshot(await request('/snapshot'));if(closed||epoch!==generation)return;
    if(value.host!==status.host)throw new LiveTrafficError();cached=value;}
  }catch{if(!closed&&epoch===generation)unknown();}})().finally(()=>{pending=null;if(!closed&&refreshAgain){refreshAgain=false;void refresh();}else if(!closed&&provider)timer=setTimer(()=>{timer=null;void refresh();},now()<demandUntil?1000:10000);});
  return pending;
 }
 return{
  snapshot,refresh,
  demand(){if(closed)return;const active=now()<demandUntil;demandUntil=now()+4000;if(!active){clearTimer(timer);timer=null;void refresh();}},
  start(connectionProvider){if(provider||closed)return;provider=connectionProvider;void refresh();},
  invalidate(){if(closed)return;generation++;credentialDigest=null;cached=cached.configured?{...cached,status:'connecting',observed_at:null,items:[]}:cached;clearTimer(timer);timer=null;if(pending)refreshAgain=true;else void refresh();},
  async status(){const value=normalizeLiveTrafficStatus(await request('/status'));return value;},
  async control(body){if(!plain(body)||Object.keys(body).length!==1||!Object.keys(body).every(k=>['radius_enabled','nas_enabled'].includes(k))||!Object.values(body).every(v=>typeof v==='boolean'))throw new LiveTrafficError(400);const key=Object.keys(body)[0];await request(key==='radius_enabled'?'/radius/enabled':'/nas/enabled',{method:'POST',body:{enabled:body[key]},timeoutMs:8000});this.invalidate();await refresh();return this.status();},
  async diagnostic(action,identity){if(!['ping','torch'].includes(action))throw new LiveTrafficError(400);return normalizeNasDiagnostic(action,await request('/'+action,{method:'POST',body:identity,timeoutMs:10000,maximumBytes:262144}));},
  close(){closed=true;generation++;clearTimer(timer);timer=null;cached={configured:false,items:[]};credentialDigest=null;provider=null;}
 };
}
