import http from 'node:http';

export const SYSTEM_CONTROL_SOCKET='/run/accel-radius-updater/control.sock';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ACTIONS=new Set(['restart-radius','reboot','shutdown']);
const STATES=new Set(['active','inactive','failed','activating','deactivating','reloading','unknown']);
const errors={unavailable:'Local system control is unavailable. Check status before trying again.',busy:'Another maintenance or system task is running. Check its status before retrying.',invalid_request:'Confirm one supported system action with a valid request identifier.',request_conflict:'This request identifier was already used for another maintenance action.',forbidden:'The local system control service could not authorize this request.',history_full:'Protected system action history requires operator review before another action.'};
const stages={queued:'Waiting for the system worker.',executing:'Executing the confirmed system action.',complete:'The RADIUS service restart was verified active.',requested:'The power request was accepted; completion cannot be observed here.',failed:'The system action could not be confirmed.',interrupted:'The action was interrupted; its outcome is unknown and it will not be repeated automatically.'};

export class SystemClientError extends Error{
 constructor(code='unavailable',status=503){const safe=Object.hasOwn(errors,code)?code:'unavailable';super(errors[safe]);this.name='SystemClientError';this.code=safe;this.status=status;}
}
export function validateSystemRunRequest(input){if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!=='action,confirm,request_id'||typeof input.request_id!=='string'||!UUID.test(input.request_id)||!ACTIONS.has(input.action)||input.confirm!==true)throw new SystemClientError('invalid_request',400);return {request_id:input.request_id.toLowerCase(),action:input.action,confirm:true};}
const timestamp=value=>value===null||typeof value==='string'&&value.length<=64&&Number.isFinite(Date.parse(value));
export function normalizeSystemStatus(input){
 if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.supported!=='boolean'||typeof input.busy!=='boolean'||typeof input.can_run!=='boolean'||input.can_run&&(!input.supported||input.busy)||!STATES.has(input.radius_state)||!timestamp(input.observed_at))throw new SystemClientError();
 let job=null;
 if(input.job!==null){
  const value=input.job;if(!value||typeof value!=='object'||typeof value.id!=='string'||!UUID.test(value.id)||!ACTIONS.has(value.action)||!['queued','running','complete','requested','failed'].includes(value.status)||!Object.hasOwn(stages,value.stage)||!timestamp(value.started_at)||!timestamp(value.finished_at)||typeof value.service_verified!=='boolean'||value.power_observed!==false)throw new SystemClientError();
  const pairs={queued:['queued'],running:['executing'],complete:['complete'],requested:['requested'],failed:['failed','interrupted']};
  if(!pairs[value.status].includes(value.stage)||value.status==='complete'&&(value.action!=='restart-radius'||!value.service_verified)||value.status==='requested'&&(value.action==='restart-radius'||value.service_verified)||value.service_verified&&(value.action!=='restart-radius'||value.status!=='complete'))throw new SystemClientError();
  job={id:value.id.toLowerCase(),action:value.action,status:value.status,stage:value.stage,message:stages[value.stage],error:value.status==='failed'?stages[value.stage]:null,service_verified:value.service_verified,power_observed:false,started_at:value.started_at,finished_at:value.finished_at};
 }
 return {supported:input.supported,busy:input.busy,can_run:input.can_run,radius_state:input.radius_state,observed_at:input.observed_at,job,error:input.error?errors.unavailable:null};
}
export function disabledSystemStatus(){return {supported:false,busy:false,can_run:false,radius_state:'unknown',observed_at:null,job:null,error:null};}
export async function requestSystemControl(action,payload,{socketPath=SYSTEM_CONTROL_SOCKET,timeoutMs=5000,maximumBytes=16384}={}){
 if(!['status','run'].includes(action))throw new SystemClientError('invalid_request',400);
 if(typeof socketPath!=='string'||!socketPath||socketPath.length>512||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>60000||!Number.isSafeInteger(maximumBytes)||maximumBytes<1||maximumBytes>65536)throw new SystemClientError();
 const validated=action==='run'?validateSystemRunRequest(payload):null,body=validated?Buffer.from(JSON.stringify(validated)):null;
 return new Promise((accept,reject)=>{
  let settled=false,timer;const finish=(failure,result)=>{if(settled)return;settled=true;clearTimeout(timer);failure?reject(failure):accept(result);};
  const request=http.request({socketPath,path:`/system/${action}`,method:body?'POST':'GET',agent:false,headers:{Accept:'application/json',...(body?{'Content-Type':'application/json','Content-Length':body.length}:{})}},response=>{
   const chunks=[];let bytes=0;
   response.on('data',chunk=>{bytes+=chunk.length;if(bytes>maximumBytes){finish(new SystemClientError());response.destroy();return;}chunks.push(chunk);});
   response.on('aborted',()=>finish(new SystemClientError()));response.on('error',()=>finish(new SystemClientError()));
   response.on('end',()=>{try{if(!String(response.headers['content-type']??'').startsWith('application/json'))throw new SystemClientError();const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(![200,202].includes(response.statusCode))throw new SystemClientError(value.code,[400,403,409,429].includes(response.statusCode)?response.statusCode:503);const result=normalizeSystemStatus(value.data);if(validated&&(!result.job||result.job.id!==validated.request_id||result.job.action!==validated.action))throw new SystemClientError();finish(null,result);}catch(failure){finish(failure instanceof SystemClientError?failure:new SystemClientError());}});
  });
  request.on('error',()=>finish(new SystemClientError()));timer=setTimeout(()=>{finish(new SystemClientError());request.destroy();},timeoutMs);request.end(body);
 });
}
