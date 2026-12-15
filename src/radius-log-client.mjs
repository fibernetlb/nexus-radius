import http from 'node:http';
import { isIP } from 'node:net';

export const RADIUS_LOG_SOCKET = '/run/accel-radius-updater/control.sock';
export const NATIVE_RADIUS_CODES = Object.freeze({
 daemon_ready: ['info','The RADIUS daemon is ready to process requests.'],
 daemon_stopped: ['info','The RADIUS daemon stopped.'],
 daemon_signal: ['warning','The RADIUS daemon received a process signal.'],
 daemon_unknown_client: ['warning','A packet from an unregistered RADIUS client was ignored.'],
 daemon_bad_message_authenticator: ['warning','A packet failed Message-Authenticator validation.'],
 daemon_bad_authenticator: ['warning','A packet failed RADIUS authenticator validation.'],
 daemon_malformed_packet: ['warning','A malformed RADIUS packet was discarded.'],
 daemon_bind_failed: ['error','The RADIUS daemon could not bind a listening socket.'],
 daemon_configuration_error: ['error','The RADIUS daemon reported a configuration or module error.'],
 daemon_policy_unavailable: ['error','The RADIUS daemon could not reach its local policy service.'],
 daemon_service_failed: ['error','The RADIUS daemon process failed.'],
 daemon_message_hidden: ['info','Daemon message content withheld.'],
 daemon_warning_hidden: ['warning','Daemon warning content withheld.'],
 daemon_error_hidden: ['error','Daemon error content withheld.']
});
for(const value of Object.values(NATIVE_RADIUS_CODES))Object.freeze(value);
const SOURCES=new Set(['freeradius_file','freeradius_journal']),STATES=new Set(['available','missing','unavailable']);
const timestamp=value=>typeof value==='string'&&[20,24].includes(value.length)&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===(value.length===20?value.slice(0,-1)+'.000Z':value);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
export class RadiusLogClientError extends Error{
 constructor(){super('Native RADIUS log sources are temporarily unavailable.');this.name='RadiusLogClientError';this.status=503;this.code='radius_logs_unavailable';}
}
export function normalizeRadiusLogs(input){
 if(!object(input)||input.supported!==true||!timestamp(input.observed_at)||!Array.isArray(input.events)||input.events.length>100||!object(input.coverage))throw new RadiusLogClientError();
 const c=input.coverage;
 if(!timestamp(c.since)||c.maximum_events!==100||typeof c.truncated!=='boolean'||c.sanitized!==true||!STATES.has(c.file)||!STATES.has(c.journal)||!Number.isSafeInteger(c.hidden_lines)||c.hidden_lines<0||c.hidden_lines>1000000)throw new RadiusLogClientError();
 const ids=new Set(),events=input.events.map(value=>{
  if(!object(value)||typeof value.id!=='string'||value.id.length!==71||!/^native-[a-f0-9]{64}$/.test(value.id)||ids.has(value.id)||!timestamp(value.event_at)||value.category!=='system'||value.type!=='daemon'||value.outcome!=='observed'||!Object.hasOwn(NATIVE_RADIUS_CODES,value.code)||!object(value.details)||!SOURCES.has(value.details.source)||value.nas_ip!==undefined&&(typeof value.nas_ip!=='string'||!isIP(value.nas_ip)))throw new RadiusLogClientError();
  ids.add(value.id);const [severity,message]=NATIVE_RADIUS_CODES[value.code];
  if(value.severity!==severity)throw new RadiusLogClientError();
  return {id:value.id,event_at:value.event_at,category:'system',type:'daemon',code:value.code,message,severity,outcome:'observed',...(value.nas_ip?{nas_ip:value.nas_ip}:{}),details:{source:value.details.source}};
 });
 return {supported:true,observed_at:input.observed_at,events,coverage:{since:c.since,maximum_events:100,truncated:c.truncated,sanitized:true,file:c.file,journal:c.journal,hidden_lines:c.hidden_lines}};
}
export async function requestRadiusLogs({socketPath=RADIUS_LOG_SOCKET,timeoutMs=5000,maximumBytes=65536}={}){
 if(typeof socketPath!=='string'||!socketPath||socketPath.length>512||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000||!Number.isSafeInteger(maximumBytes)||maximumBytes<1||maximumBytes>65536)throw new RadiusLogClientError();
 return new Promise((accept,reject)=>{
  let settled=false,timer;const finish=(failure,result)=>{if(settled)return;settled=true;clearTimeout(timer);failure?reject(failure):accept(result);};
  const request=http.request({socketPath,path:'/radius/logs',method:'GET',agent:false,headers:{Accept:'application/json'}},response=>{
   const chunks=[];let bytes=0;
   response.on('data',chunk=>{bytes+=chunk.length;if(bytes>maximumBytes){finish(new RadiusLogClientError());response.destroy();return;}chunks.push(chunk);});
   response.on('aborted',()=>finish(new RadiusLogClientError()));response.on('error',()=>finish(new RadiusLogClientError()));
   response.on('end',()=>{try{if(response.statusCode!==200||!String(response.headers['content-type']??'').startsWith('application/json'))throw new RadiusLogClientError();const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));finish(null,normalizeRadiusLogs(value.data));}catch{finish(new RadiusLogClientError());}});
  });
  request.on('error',()=>finish(new RadiusLogClientError()));timer=setTimeout(()=>{finish(new RadiusLogClientError());request.destroy();},timeoutMs);request.end();
 });
}
