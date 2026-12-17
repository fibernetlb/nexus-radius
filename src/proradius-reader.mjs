import {createHash} from 'node:crypto';
import {Transform,Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGunzip} from 'node:zlib';

const KiB=1024,MiB=1024*KiB;
const MAX_COMPRESSED=64*MiB,MAX_EXPANDED=512*MiB,MAX_LINE=8*MiB;
const MAX_COLUMNS=256,MAX_FIELD=64*KiB,MAX_SKIPPED=MiB,MAX_ROWS=1_000_000;

// Compare ASCII identifiers as bytes. Unselected positions only retain null.
// No source-supplied column name becomes an object property or query fragment.
const PROFILES={
 khclient:'username shortname override_price price mobile service_expiry blocked system_blocked email expired date_created address region building duedate discount landline line_type line_cancelled user_id reseller_id service_id customer_id nationality line_id tenant_name tenant_phone',
 khreseller:'id username name phone email address creationdate main_reseller_id parentreseller_id user_id discount monthlyaccount',
 servicequota:'id servicename commercialname defaultprice',
 invoices:'id invoice_date issuedate duedate paid_on type paid price tax remaining collector_id username item_id reseller_id trans_id currency exchange_rate',
 translog:'id transdate type amount paid paidon method oldbalance newbalance expiry_date servicename reference_number basic_amount payee_id payer_id username remaining currency',
 translog_payment:'id amount method paid_on reference_number created_at translog_id'
};
const REQUIRED={
 khclient:['username','service_id','reseller_id'],khreseller:['id','username'],
 servicequota:['id','servicename'],invoices:['id','username','price'],
 translog:['id','amount'],translog_payment:['id','amount','translog_id']
};
const names=items=>items.map(name=>[Buffer.from(name),name]);
const TABLES=names(Object.keys(PROFILES));
const COLUMNS=Object.fromEntries(Object.entries(PROFILES).map(([key,value])=>[key,names(value.split(' '))]));
const RESELLER_COLUMNS=names((PROFILES.khreseller+' money').split(' '));
const SUBSCRIBER_COLUMNS=names((PROFILES.khclient+' wallet').split(' '));
const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
class ReaderError extends Error {
 constructor(message,status=400){super(message);this.status=status;}
}
function valid(test){if(!test)throw new ReaderError('Malformed or incomplete PROradius backup.');}
function bounded(test){if(!test)throw new ReaderError('PROradius backup exceeds an import size or row limit.',413);}
function space(c){return c===32||c===9||c===13;}
function ws(line,i){while(space(line[i]))i++;return i;}
function ascii(line,i,upper){
 if(i+upper.length>line.length)return false;
 for(let j=0;j<upper.length;j++){
  let c=line[i+j];
  if(c>=97&&c<=122)c-=32;
  if(c!==upper.charCodeAt(j))return false;
 }
 return true;
}
function identifier(line,i,choices){
 valid(line[i]===96);
 const start=++i;
 while(i<line.length){
  bounded(i-start<=256);
  if(line[i++]!==96)continue;
  if(line[i]===96){i++;continue;}
  valid(i-1>start);
  const name=line.subarray(start,i-1);
  return [i,choices.find(([raw])=>raw.equals(name))?.[1]??null];
 }
 valid(false);
}
function quotedEnd(line,i,limit){
 const q=line[i++];
 const start=i;
 while(i<line.length){
  const c=line[i++];
  if(c===92){i++;continue;}
  if(c!==q)continue;
  if(line[i]===q){i++;continue;}
  bounded(i-start-1<=limit);
  return i;
 }
 valid(false);
}
function declaration(line,i,schema){
 while(i<line.length){
  const c=line[i];
  if(space(c)){i++;continue;}
  if(schema.depth===1&&c===44){schema.first=true;i++;continue;}
  if(schema.first&&c===96){
   const [end,key]=identifier(line,i,schema.allowed);
   bounded(schema.columns.length<MAX_COLUMNS);
   valid(!key||!schema.columns.includes(key));
   schema.columns.push(key);schema.first=false;i=end;continue;
  }
  schema.first=false;
  if(c===39||c===34||c===96){i=quotedEnd(line,i,MAX_SKIPPED);continue;}
  if(c===40)bounded(++schema.depth<=64);
  if(c===41&&--schema.depth===0){
   valid(line.at(-1)===59&&REQUIRED[schema.table].every(name=>schema.columns.includes(name)));
   return true;
  }
  valid(c!==59);i++;
 }
 return false;
}
function decodeString(line,i,end){
 const raw=line.subarray(i+1,end-1),q=line[i];
 if(!raw.includes(92)&&!raw.includes(q))return decoder.decode(raw);
 const out=Buffer.allocUnsafe(raw.length);
 let n=0;
 for(let j=0;j<raw.length;j++){
  const c=raw[j];
  if(c===q){out[n++]=q;j++;continue;}
  if(c!==92){out[n++]=c;continue;}
  const e=raw[++j];
  switch(e){
   case 48:out[n++]=0;break;
   case 98:out[n++]=8;break;
   case 110:out[n++]=10;break;
   case 114:out[n++]=13;break;
   case 116:out[n++]=9;break;
   case 90:out[n++]=26;break;
   case 37:case 95:out[n++]=92;out[n++]=e;break;
   default:out[n++]=e;
  }
 }
 return decoder.decode(out.subarray(0,n));
}
const digit=c=>c>=48&&c<=57;
function numberEnd(line,i){
 if(line[i]===43||line[i]===45)i++;
 let digits=0;
 while(digit(line[i])){digits++;i++;}
 if(line[i]===46){
  i++;
  while(digit(line[i])){digits++;i++;}
 }
 valid(digits>0);
 if(line[i]===69||line[i]===101){
  i++;
  if(line[i]===43||line[i]===45)i++;
  valid(digit(line[i]));
  while(digit(line[i]))i++;
 }
 return i;
}
function value(line,i,key,record){
 const limit=key?MAX_FIELD:MAX_SKIPPED;
 if(ascii(line,i,'NULL')){
  if(key)record[key]=null;
  return i+4;
 }
 if(!key){
  // mysqldump can mark opaque fields as binary or hex literals. Skip bytes
  // without unescaping or converting them to any JavaScript string.
  if(ascii(line,i,'0X')){
   const start=i;i+=2;
   while(digit(line[i])||line[i]>=65&&line[i]<=70||line[i]>=97&&line[i]<=102)i++;
   bounded(i-start<=limit);return i;
  }
  if(ascii(line,i,'_BINARY')){i=ws(line,i+7);valid(line[i]===39||line[i]===34);}
  else if((ascii(line,i,'B')||ascii(line,i,'X'))&&line[i+1]===39)i++;
 }
 if(line[i]===39||line[i]===34){
  const end=quotedEnd(line,i,limit);
  if(key)record[key]=decodeString(line,i,end);
  return end;
 }
 const end=numberEnd(line,i);
 bounded(end-i<=limit);
 if(key)record[key]=line.toString('ascii',i,end);
 return end;
}
function parser(onRow,counts,sections){
 const definitions=new Map();
 let pending=null,footer=false,total=0,firstLine=true;
 function consume(raw){
  let n=raw.length;
  while(n&&space(raw[n-1]))n--;
  const line=raw.subarray(0,n);
  let i=ws(line,firstLine&&line[0]===239&&line[1]===187&&line[2]===191?3:0);
  firstLine=false;
  if(i>=n)return;
  if(pending){
   if(declaration(line,i,pending))pending=null;
   return;
  }
  if(ascii(line,i,'-- DUMP COMPLETED')&&(n===i+17||space(line[i+17]))){footer=true;return;}
  const create=ascii(line,i,'CREATE');
  if(!create&&!ascii(line,i,'INSERT'))return;
  if(!space(line[i+6]))return;
  i=ws(line,i+6);
  const word=create?'TABLE':'INTO';
  if(!ascii(line,i,word)||!space(line[i+word.length]))return;
  i=ws(line,i+word.length);
  if(create&&ascii(line,i,'IF NOT EXISTS '))i=ws(line,i+14);
  if(line[i]!==96)return;
  const [after,table]=identifier(line,i,TABLES);
  if(!table)return;
  i=ws(line,after);
  if(create){
   valid(!definitions.has(table)&&line[i]===40);
   const allowed=table==='khreseller'&&sections.wallets===true?RESELLER_COLUMNS:
     table==='khclient'&&sections.subscriberWallets===true?SUBSCRIBER_COLUMNS:COLUMNS[table];
   pending={table,columns:[],depth:1,first:true,allowed};
   definitions.set(table,pending.columns);
   if(declaration(line,i+1,pending))pending=null;
   return;
  }
  const columns=definitions.get(table);
  valid(columns&&ascii(line,i,'VALUES'));
  i=ws(line,i+6);
  for(;;){
   valid(line[i]===40);i++;
   bounded(++total<=MAX_ROWS);
   const record={};
   for(let j=0;j<columns.length;j++){
    if(j)valid(line[i++]===44);
    i=ws(line,value(line,ws(line,i),columns[j],record));
   }
   valid(line[i++]===41);i=ws(line,i);
   const last=line[i]===59;
   valid(last?i===n-1:line[i]===44);
   try{
    const result=onRow(table,record);
    if(result&&typeof result.then==='function'){
     Promise.resolve(result).catch(()=>{});
     throw new Error();
    }
   }catch{throw new ReaderError('The PROradius record could not be staged.');}
   counts[table]++;
   if(last)return;
   i=ws(line,i+1);
  }
 }
 return {consume,finish(){valid(footer&&!pending&&definitions.size===TABLES.length);}};
}

// Callbacks stage records synchronously. Consumers must not commit them until
// the complete gzip stream, trailer and source marker have all been checked.
export async function readProradius(input,{onRow,sections={}}={}){
 valid((Buffer.isBuffer(input)||typeof input?.pipe==='function')&&typeof onRow==='function');
 const hash=createHash('sha256'),counts=Object.fromEntries(TABLES.map(([,name])=>[name,0]));
 const parse=parser(onRow,counts,sections);
 let compressed_bytes=0,expanded_bytes=0,used=0,line=Buffer.allocUnsafe(64*KiB);
 function append(chunk){
  bounded(used+chunk.length<=MAX_LINE);
  if(used+chunk.length>line.length){
   const larger=Buffer.allocUnsafe(Math.min(MAX_LINE,Math.max(used+chunk.length,line.length*2)));
   line.copy(larger,0,0,used);line.fill(0,0,used);line=larger;
  }
  chunk.copy(line,used);used+=chunk.length;
 }
 const measure=new Transform({transform(chunk,encoding,next){
  compressed_bytes+=chunk.length;
  if(compressed_bytes>MAX_COMPRESSED)return next(new ReaderError('Compressed backup exceeds 64 MiB.',413));
  hash.update(chunk);next(null,chunk);
 }});
 const rows=new Writable({write(chunk,encoding,next){
  try{
   expanded_bytes+=chunk.length;bounded(expanded_bytes<=MAX_EXPANDED);
   let start=0,index;
   while((index=chunk.indexOf(10,start))!==-1){
    const part=chunk.subarray(start,index);
    if(used){
     append(part);parse.consume(line.subarray(0,used));line.fill(0,0,used);used=0;
    }else parse.consume(part);
    start=index+1;
   }
   if(start<chunk.length)append(chunk.subarray(start));
   next();
  }catch(error){next(error);}
 }});
 try{
  await pipeline(Buffer.isBuffer(input)?[input]:input,measure,createGunzip({chunkSize:64*KiB}),rows);
  if(used)parse.consume(line.subarray(0,used));
  parse.finish();
  return {sha256:hash.digest('hex'),compressed_bytes,expanded_bytes,counts};
 }catch(error){
  if(error instanceof ReaderError)throw error;
  throw new ReaderError('The PROradius gzip stream is incomplete or unreadable.');
 }finally{line.fill(0,0,used);}
}
