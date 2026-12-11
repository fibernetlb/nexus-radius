#!/usr/bin/env node
// Resumable bounded HTTPS ranges. The complete file must match a pinned SHA256.
import {open,readFile,writeFile,mkdir,rename,stat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {dirname} from 'node:path';
import {createHash} from 'node:crypto';
const [url,path,sizeText,expected,concurrencyText='12']=process.argv.slice(2);
const size=Number(sizeText),concurrency=Number(concurrencyText),chunk=1024*1024;
if(!url?.startsWith('https://')||!path||!Number.isSafeInteger(size)||size<=0||!/^[a-f0-9]{64}$/.test(expected)||!Number.isInteger(concurrency)||concurrency<1||concurrency>32)throw Error('Usage: node download-asset.mjs https-url destination size sha256 [workers1..32]');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function fileHash(){const h=createHash('sha256');for await(const b of createReadStream(path))h.update(b);return h.digest('hex');}
await mkdir(dirname(path),{recursive:true});
if((await stat(path).catch(()=>({size:0}))).size===size&&await fileHash()===expected){console.log('Already verified '+path);process.exit(0);}
const journal=path+'.ranges.json';let progress={url,size,expected,chunk,done:{}};
try{const prior=JSON.parse(await readFile(journal,'utf8'));if(prior.url===url&&prior.size===size&&prior.expected===expected&&prior.chunk===chunk)progress=prior;}catch{}
const file=await open(path,'a+');await file.close();const output=await open(path,'r+');await output.truncate(size);
const jobs=Array.from({length:Math.ceil(size/chunk)},(_,index)=>({index,start:index*chunk,end:Math.min(size,(index+1)*chunk)-1}));
let next=0,finished=0,lastReport=0;const started=Date.now();
async function saveJournal(){await writeFile(journal+'.tmp',JSON.stringify(progress));await rename(journal+'.tmp',journal);}
// Serialize journal updates; range file writes have distinct offsets.
let journalQueue=Promise.resolve();
async function worker(){while(next<jobs.length){const job=jobs[next++],length=job.end-job.start+1;
  if(progress.done[job.index]){const b=Buffer.alloc(length);const r=await output.read(b,0,length,job.start);if(r.bytesRead===length&&hash(b)===progress.done[job.index]){finished+=length;continue;}delete progress.done[job.index];}
  let buffer;
  for(let attempt=0;attempt<5;attempt++)try{
    const r=await fetch(url,{headers:{Range:`bytes=${job.start}-${job.end}`,'User-Agent':'Nexus-RADIUS-ISO-Builder'},signal:AbortSignal.timeout(45000)});
    if(r.status!==206||r.headers.get('content-range')!==`bytes ${job.start}-${job.end}/${size}`)throw Error('Server did not honor exact byte range');
    buffer=Buffer.from(await r.arrayBuffer());if(buffer.length!==length)throw Error('Incomplete range body');break;
  }catch(error){if(attempt===4)throw new Error(`Range ${job.index}: ${error.message}`);await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)));}
  await output.write(buffer,0,buffer.length,job.start);progress.done[job.index]=hash(buffer);finished+=length;
  if(Date.now()-lastReport>15000||finished===size){lastReport=Date.now();console.log(`${(finished/size*100).toFixed(1)}% · ${Math.round(finished/1024**2)} MiB · ${Math.round((Date.now()-started)/1000)} s`);journalQueue=journalQueue.then(saveJournal);await journalQueue;}
}}
try{await Promise.all(Array.from({length:concurrency},worker));await journalQueue;await output.sync();}finally{await output.close();}
const actual=await fileHash();if(actual!==expected)throw Error(`Full SHA256 mismatch: ${actual}`);
await saveJournal();console.log('Verified SHA256 '+expected);
