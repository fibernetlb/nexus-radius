import {RADIUS_LOG_FILTERS} from './radius-events.mjs';
import {validRadiusUsername} from './radius-identity.mjs';

const failDefault=(status,message)=>{throw Object.assign(new Error(message),{status});};
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value));
export function createReferenceRadiusLogs({db,hasGrant,store,fail=failDefault,now=()=>Date.now()}){
 function admin(actor){
  const row=actor?.id&&db.prepare('SELECT id,role,status FROM operators WHERE id=?').get(actor.id);
  if(!row||row.status!=='active')fail(401,'Sign in to continue');
  if((row.role!=='admin'&&!hasGrant?.(actor,'view_radius_logs'))||actor.read_only===true||db.prepare('SELECT operator_id FROM reference_operator_access WHERE operator_id=?').get(row.id))fail(403,'Administrator access is required');
 }
 function integer(value,name,min,max){if(typeof value==='string'&&/^\d{1,12}$/.test(value))value=Number(value);if(!Number.isSafeInteger(value)||value<min||value>max)fail(400,`${name} is outside its supported range`);return value;}
 function date(value,end=false){
  if(typeof value!=='string'||value.length>24)fail(400,'Choose valid UTC log dates');
  let source=value;if(/^\d{4}-\d\d-\d\d$/.test(source))source+=end?'T23:59:59.999Z':'T00:00:00.000Z';else if(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(source))source=source.slice(0,-1)+'.000Z';
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(source)||!Number.isFinite(Date.parse(source))||new Date(source).toISOString()!==source)fail(400,'Choose valid UTC log dates');return source;
 }
 function filters(query={}){
  const allowed=['category','outcome','severity','q','user','nas_id','from','to','page','page_size','snapshot'];
  if(!plain(query)||Object.keys(query).some(key=>!allowed.includes(key)))fail(400,'Unsupported RADIUS log filter');
  const result={category:query.category??'all',page:integer(query.page??1,'Page',1,1000000),page_size:integer(query.page_size??50,'Page size',1,100)};
  if(!RADIUS_LOG_FILTERS.categories.includes(result.category))fail(400,'Choose a supported RADIUS log category');
  for(const[name,choices]of[['outcome',RADIUS_LOG_FILTERS.outcomes],['severity',RADIUS_LOG_FILTERS.severities]])if(query[name]!==undefined&&query[name]!==''){if(!choices.includes(query[name]))fail(400,'Choose a supported '+name);result[name]=query[name];}
  for(const[name,max]of[['q',120],['user',253],['nas_id',128]])if(query[name]!==undefined&&query[name]!==''){
   if(typeof query[name]!=='string'||query[name].length>max||/[\u0000-\u001f\u007f]/.test(query[name])||name==='user'&&!validRadiusUsername(query[name])||name==='nas_id'&&!/^[A-Za-z0-9_-]+$/.test(query[name]))fail(400,'Invalid '+name+' filter');result[name]=query[name];
  }
  const clock=now(),cutoff=new Date(clock-7*86400000).toISOString();
  const from=query.from!==undefined&&query.from!==''?date(query.from):new Date(clock-86400000).toISOString(),to=query.to!==undefined&&query.to!==''?date(query.to,true):new Date(clock).toISOString();
  if(from>to)fail(400,'The start must not follow the end');result.from=from<cutoff?cutoff:from;result.to=to;
  if(query.snapshot!==undefined&&query.snapshot!=='')result.snapshot=integer(query.snapshot,'Log snapshot',0,Number.MAX_SAFE_INTEGER);
  return result;
 }
 return{handle({actor,method,path,query={},body={}}){
  if(path!=='/radius-logs'&&path!=='/radius-logs/export')return undefined;
  admin(actor);if(method!=='GET')fail(405,'Use GET for RADIUS logs');if(!plain(body)||Object.keys(body).length)fail(400,'RADIUS log reads do not accept a body');
  const selected=filters(query),data=store.query(selected,{exporting:path.endsWith('/export')});
  const response=rows=>({data:{...rows,capabilities:{native_logs_url:'/api/reference/radius-logs/native',export:true},filters:RADIUS_LOG_FILTERS}});
  if(typeof data?.then!=='function')return response(data);
  return data.then(rows=>{admin(actor);return response(rows);});
 }};
}
