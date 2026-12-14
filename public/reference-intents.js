const MAX_PENDING=20;
const MAX_PATH=256;
const MAX_STORAGE=16384;
const DEFAULT_KEY='nexus.reference.pending-intents.v1';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const METHODS=new Set(['POST','PUT','PATCH','DELETE']);

function validPath(path){return typeof path==='string'&&path.length<=MAX_PATH&&/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path);}
function metadata(entry){return {key:entry.key,path:entry.path,method:entry.method,id:entry.id};}
function pendingMetadata(entry){return Object.freeze({key:entry.key,id:entry.id,path:entry.path});}
function own(value,key){return value!==null&&typeof value==='object'&&Object.hasOwn(value,key);}
function plain(value){const prototype=Object.getPrototypeOf(value);return prototype===Object.prototype||prototype===null;}
function error(message,code,status){return Object.assign(new Error(message),{code,...(status?{status}:{})});}
function withPending(original,entry){let result=original instanceof Error?original:error('The operation result could not be confirmed','REFERENCE_INTENT_UNKNOWN');const copy=()=>Object.assign(new Error(result.message),{...(Number.isInteger(result.status)?{status:result.status}:{}),...(typeof result.code==='string'?{code:result.code}:{})});if(!Object.isExtensible(result))result=copy();try{result.pendingIntent=pendingMetadata(entry);}catch{result=copy();result.pendingIntent=pendingMetadata(entry);}return result;}

// Canonical payload material exists only in memory. It is never written to
// storage, returned by pending(), attached to errors, or sent as telemetry.
// The backend's authenticated operation fingerprint remains authoritative.
function canonical(body){
 const seen=new Set();let nodes=0;
 function value(input,depth){
  if(++nodes>10000||depth>32)throw error('Intent payload exceeds its structural bound','REFERENCE_INTENT_PAYLOAD');
  if(input===null||typeof input==='string'||typeof input==='boolean')return input;
  if(typeof input==='number'&&Number.isFinite(input))return input;
  if(!input||typeof input!=='object'||seen.has(input)||!Array.isArray(input)&&!plain(input))throw error('Intent payload must contain ordinary JSON values','REFERENCE_INTENT_PAYLOAD');
  seen.add(input);let output;
  if(Array.isArray(input))output=input.map(item=>value(item,depth+1));
  else{output=Object.create(null);for(const key of Object.keys(input).sort())if(depth!==0||key!=='request_id')output[key]=value(input[key],depth+1);}
  seen.delete(input);return output;
 }
 return JSON.stringify(value(body,0));
}

export function createReferenceIntents({send,uuid,storage,storageKey=DEFAULT_KEY}={}){
 if(typeof send!=='function')throw new TypeError('send must be a function');
 if(typeof storageKey!=='string'||!/^[A-Za-z0-9_.:-]{1,128}$/.test(storageKey))throw new TypeError('Invalid intent storage key');
 const makeId=uuid??(()=>globalThis.crypto.randomUUID());if(typeof makeId!=='function')throw new TypeError('uuid must be a function');
 let adapter=storage;
 if(adapter===undefined){try{adapter=globalThis.sessionStorage;}catch{adapter=null;}}
 let storageFault=null,disposed=false;const entries=new Map();
 const storageError=(invalid=false)=>error(invalid?'Pending operation storage is invalid; review it before creating another operation':'Pending operation storage is unavailable; no new operation was sent',invalid?'REFERENCE_INTENT_STORAGE_INVALID':'REFERENCE_INTENT_STORAGE');
 if(!adapter||!['getItem','setItem','removeItem'].every(method=>typeof adapter[method]==='function'))storageFault=storageError();
 else{
  try{
   const raw=adapter.getItem(storageKey);
   if(raw!==null&&raw!==undefined){
    if(typeof raw!=='string'||raw.length>MAX_STORAGE)throw storageError(true);
    const saved=JSON.parse(raw);if(!Array.isArray(saved)||saved.length>MAX_PENDING)throw storageError(true);
    const restored=new Map();
    for(const item of saved){
     if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).sort().join(',')!=='id,key,method,path'||!METHODS.has(item.method)||!validPath(item.path)||item.key!==`${item.method}:${item.path}`||typeof item.id!=='string'||!UUID.test(item.id)||restored.has(item.key))throw storageError(true);
     restored.set(item.key,{...metadata(item),fingerprint:null,unknown:true,inFlight:null});
    }
    for(const [key,item]of restored)entries.set(key,item);
   }
  }catch(failure){storageFault=failure?.code==='REFERENCE_INTENT_STORAGE_INVALID'?failure:storageError(failure instanceof SyntaxError);}
 }
 function active(){if(disposed)throw error('This intent manager has been disposed','REFERENCE_INTENT_DISPOSED');}
 function persist(next){
  if(storageFault)throw storageFault;
  const saved=[...next].map(metadata),serialized=JSON.stringify(saved);
  if(saved.length>MAX_PENDING||serialized.length>MAX_STORAGE)throw error('Pending operation metadata exceeds its bound','REFERENCE_INTENT_QUEUE_FULL');
  try{if(saved.length)adapter.setItem(storageKey,serialized);else adapter.removeItem(storageKey);}catch{throw storageError();}
 }
 function remove(entry){const next=[...entries.values()].filter(item=>item.key!==entry.key);persist(next);entries.delete(entry.key);}
 function localConflict(entry,message){return withPending(error(message,'REFERENCE_INTENT_PENDING',409),entry);}
 return {
  request(path,options={}){
   active();
   if(!own(options.body,'request_id'))return send(path,options);
   if(!plain(options.body))throw error('Managed intent body must be a plain JSON object','REFERENCE_INTENT_PAYLOAD');
   const method=typeof options.method==='string'?options.method.toUpperCase():'GET';
   if(!METHODS.has(method)||!validPath(path))throw error('Managed intents require a mutating method and a local path without query data','REFERENCE_INTENT_PATH');
   if(storageFault)throw storageFault;
   const fingerprint=canonical(options.body),key=`${method}:${path}`;let entry=entries.get(key);
   if(entry){
    if(entry.fingerprint!==null&&entry.fingerprint!==fingerprint)throw localConflict(entry,'A different operation on this route is still pending; review its recorded result first');
    if(entry.inFlight)return entry.inFlight;
    if(entry.fingerprint===null)entry.fingerprint=fingerprint;
   }else{
    if(entries.size>=MAX_PENDING)throw error('Twenty operations are pending; review an existing operation before starting another','REFERENCE_INTENT_QUEUE_FULL');
    const id=makeId();if(typeof id!=='string'||!UUID.test(id))throw error('Intent ID generator must return a canonical UUID','REFERENCE_INTENT_UUID');
    entry={key,path,method,id,fingerprint,unknown:false,inFlight:null};
    persist([...entries.values(),entry]);entries.set(key,entry);
   }
   const wasUnknown=entry.unknown;
   const outbound={...options,method,body:{...options.body,request_id:entry.id}};
   const work=Promise.resolve().then(()=>send(path,outbound)).then(result=>{if(!disposed)remove(entry);return result;}).catch(failure=>{
    let result=failure instanceof Error?failure:error('The operation result could not be confirmed','REFERENCE_INTENT_UNKNOWN');
    const status=result.status;
    if(!disposed){
     if(Number.isInteger(status)&&status>=400&&status<500&&!wasUnknown){try{remove(entry);}catch(storageFailure){entry.unknown=true;throw withPending(storageFailure,entry);}}
     else entry.unknown=true;
    }
    if(status===409||wasUnknown||!Number.isInteger(status)||status<400||status>=500||disposed)result=withPending(result,entry);
    throw result;
   }).finally(()=>{if(entry.inFlight===work)entry.inFlight=null;});
   entry.inFlight=work;return work;
  },
  acknowledge(key){active();if(typeof key!=='string')throw new TypeError('Intent key must be a string');const entry=entries.get(key);if(!entry)return false;if(entry.inFlight)throw localConflict(entry,'Wait for the active request to settle before acknowledging it');remove(entry);return true;},
  pending(){return [...entries.values()].map(item=>Object.freeze(metadata(item)));},
  dispose(){disposed=true;for(const item of entries.values())item.fingerprint=null;entries.clear();}
 };
}
