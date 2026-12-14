import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createReferenceIntents } from '../public/reference-intents.js';

const KEY='test.reference.intents';
const id=number=>`00000000-0000-4000-8000-${String(number).padStart(12,'0')}`;
function ids(start=1){let next=start;return ()=>id(next++);}
function storage(initial){const values=new Map(initial===undefined?[]:[[KEY,initial]]),writes=[];return {values,writes,getItem:key=>values.get(key)??null,setItem(key,value){writes.push({key,value});values.set(key,value);},removeItem(key){writes.push({key,remove:true});values.delete(key);}};}
function canonical(value){if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));return value;}
function backend(){const recorded=new Map();let total=0,calls=0;return {get total(){return total;},get calls(){return calls;},recorded,send(path,options){calls++;const body={...options.body};delete body.request_id;const fingerprint=createHmac('sha256','synthetic-test-key').update(JSON.stringify(canonical({path,method:options.method,body}))).digest('hex');const before=recorded.get(options.body.request_id);if(before){if(before.fingerprint!==fingerprint)throw Object.assign(new Error('Operation ID has a different authenticated payload'),{status:409});return before.result;}total+=body.amount_cents??0;const result={recorded:true,total};recorded.set(options.body.request_id,{fingerprint,result});return result;}};}
const body=(amount=100)=>({request_id:'a-ui-generated-placeholder',amount_cents:amount,owner_id:'synthetic-owner'});
const options=(amount=100)=>({method:'POST',body:body(amount)});
function manager(send,adapter=storage(),uuid=ids()){return {adapter,intents:createReferenceIntents({send,uuid,storage:adapter,storageKey:KEY})};}

test('unmanaged calls pass directly to send with unchanged path and options',async()=>{
 const opts={method:'GET',headers:{Accept:'application/json'}},calls=[];
 const {intents,adapter}=manager((path,value)=>{calls.push({path,value});return 'read';});
 assert.equal(await intents.request('/users?search=example',opts),'read');assert.equal(calls[0].path,'/users?search=example');assert.equal(calls[0].value,opts);assert.deepEqual(intents.pending(),[]);assert.equal(adapter.writes.length,0);
});

test('a committed response lost in transit reuses the exact intent ID and records money once',async()=>{
 const ledger=backend();let lose=true;const sent=[];
 const {intents,adapter}=manager((path,opts)=>{sent.push(opts.body.request_id);const result=ledger.send(path,opts);if(lose){lose=false;throw new TypeError('Synthetic lost response');}return result;});
 const original=options();await assert.rejects(intents.request('/money/wallet',original),/lost response/);assert.equal(ledger.total,100);assert.equal(sent.length,1,'No automatic retry');assert.equal(intents.pending()[0].id,id(1));assert.equal(original.body.request_id,'a-ui-generated-placeholder','Caller payload is not mutated');
 const retry={method:'post',body:{owner_id:'synthetic-owner',amount_cents:100,request_id:'another-ui-placeholder'}};
 assert.equal((await intents.request('/money/wallet',retry)).total,100);assert.deepEqual(sent,[id(1),id(1)]);assert.equal(ledger.recorded.size,1);assert.deepEqual(intents.pending(),[]);assert.equal(adapter.getItem(KEY),null);
 assert.equal((await intents.request('/money/wallet',options())).total,200);assert.equal(sent[2],id(2),'A deliberate identical new operation gets a new ID after success');assert.equal(ledger.recorded.size,2);
});

test('changing financial values after an unknown result blocks before another send',async()=>{
 let calls=0;const {intents}=manager(()=>{calls++;throw new TypeError('Synthetic timeout');});
 await assert.rejects(intents.request('/money/wallet',options(100)),/timeout/);
 assert.throws(()=>intents.request('/money/wallet',options(200)),failure=>{assert.equal(failure.status,409);assert.deepEqual(failure.pendingIntent,{key:'POST:/money/wallet',id:id(1),path:'/money/wallet'});return true;});
 assert.equal(calls,1);assert.equal(intents.pending().length,1);
});

test('only bounded intent metadata is persisted, never credentials, amounts or fingerprints',async()=>{
 const adapter=storage(),{intents}=manager(()=>{throw new Error('Synthetic unknown result');},adapter);
 const sensitive={request_id:'placeholder',username:'private-login',password:'never-store-password',password_hash:'never-store-derived-value',amount_cents:8675309,note:'private-financial-note'};
 await assert.rejects(intents.request('/users',{method:'POST',body:sensitive}));
 const raw=adapter.getItem(KEY),saved=JSON.parse(raw);assert.deepEqual(Object.keys(saved[0]).sort(),['id','key','method','path']);assert.deepEqual(saved,[{key:'POST:/users',path:'/users',method:'POST',id:id(1)}]);
 for(const secret of ['private-login','never-store-password','never-store-derived-value','8675309','private-financial-note','fingerprint'])assert.equal(raw.includes(secret),false);
 assert.deepEqual(Object.keys(intents.pending()[0]).sort(),['id','key','method','path']);
});

test('reload retains the UUID and lets the backend reject a mismatched HMAC before explicit acknowledgement',async()=>{
 const ledger=backend(),adapter=storage();const first=manager((path,opts)=>{ledger.send(path,opts);throw new TypeError('Synthetic committed timeout');},adapter);
 await assert.rejects(first.intents.request('/money/wallet',options(100)));first.intents.dispose();assert.equal(adapter.values.has(KEY),true);
 const restored=manager((path,opts)=>ledger.send(path,opts),adapter,ids(2));
 let conflict;await assert.rejects(restored.intents.request('/money/wallet',options(200)),failure=>{conflict=failure;return failure.status===409&&failure.pendingIntent.id===id(1);});
 assert.equal(ledger.total,100);assert.equal(ledger.calls,2);assert.equal(restored.intents.pending()[0].id,id(1));assert.equal(JSON.parse(adapter.getItem(KEY))[0].id,id(1));
 assert.throws(()=>restored.intents.request('/money/wallet',options(300)),{code:'REFERENCE_INTENT_PENDING'});assert.equal(ledger.calls,2);
 // The UI independently reads the recorded operation, then the user decides.
 assert.equal(ledger.recorded.get(conflict.pendingIntent.id).result.total,100);
 assert.equal(restored.intents.acknowledge(conflict.pendingIntent.key),true);assert.equal(adapter.getItem(KEY),null);
 assert.equal((await restored.intents.request('/money/wallet',options(200))).total,300);assert.equal(ledger.recorded.size,2);
});

test('initial definitive validation errors clear the intent while previous unknown errors retain it',async()=>{
 let attempt=0;const known=manager(()=>{attempt++;if(attempt===1)throw Object.assign(new Error('Known invalid amount'),{status:400});return 'success';});
 await assert.rejects(known.intents.request('/money/wallet',options()),{status:400});assert.deepEqual(known.intents.pending(),[]);assert.equal(known.adapter.getItem(KEY),null);assert.equal(await known.intents.request('/money/wallet',options()),'success');
 let unknownAttempt=0;const unknown=manager(()=>{unknownAttempt++;throw unknownAttempt===1?new TypeError('Timeout'):Object.assign(new Error('Validation after unknown'),{status:400});});
 await assert.rejects(unknown.intents.request('/money/wallet',options()));await assert.rejects(unknown.intents.request('/money/wallet',options()),failure=>failure.status===400&&failure.pendingIntent.id===id(1));
 assert.equal(unknown.intents.pending().length,1);assert.equal(unknown.intents.acknowledge('POST:/money/wallet'),true);assert.equal(unknown.adapter.getItem(KEY),null);
});

test('a definitive initial 409 attaches lookup metadata without retaining a known rejected request',async()=>{
 const {intents}=manager(()=>{throw Object.assign(new Error('Known initial conflict'),{status:409});});
 await assert.rejects(intents.request('/money/wallet',options()),failure=>failure.status===409&&failure.pendingIntent.key==='POST:/money/wallet');assert.deepEqual(intents.pending(),[]);
});

test('in-flight identical requests coalesce and neither changed input nor acknowledgement starts a duplicate',async()=>{
 let resolveSend,calls=0;const {intents}=manager(()=>{calls++;return new Promise(resolve=>{resolveSend=resolve;});});
 const first=intents.request('/money/wallet',options()),second=intents.request('/money/wallet',options());assert.equal(first,second);
 assert.throws(()=>intents.request('/money/wallet',options(200)),{code:'REFERENCE_INTENT_PENDING'});assert.throws(()=>intents.acknowledge('POST:/money/wallet'),{code:'REFERENCE_INTENT_PENDING'});
 await Promise.resolve();assert.equal(calls,1);resolveSend('recorded');assert.equal(await first,'recorded');assert.deepEqual(intents.pending(),[]);
});

test('twenty restored unknown intents are retained and a new route cannot evict them',async()=>{
 const saved=Array.from({length:20},(_,index)=>({key:`POST:/money/route${index}`,path:`/money/route${index}`,method:'POST',id:id(index+1)})),adapter=storage(JSON.stringify(saved));let calls=0;
 const {intents}=manager(()=>{calls++;return 'known outcome';},adapter,ids(21));
 assert.equal(intents.pending().length,20);assert.throws(()=>intents.request('/money/new-route',options()),{code:'REFERENCE_INTENT_QUEUE_FULL'});assert.equal(calls,0);assert.deepEqual(JSON.parse(adapter.getItem(KEY)),saved);
 assert.equal(await intents.request('/money/route0',options()),'known outcome');assert.equal(intents.pending().length,19);assert.equal(await intents.request('/money/new-route',options()),'known outcome');
});

test('invalid or oversized stored data fails closed without sending, erasing or evicting metadata',()=>{
 const valid={key:'POST:/money/wallet',path:'/money/wallet',method:'POST',id:id(1)};
 const bad=['not json','x'.repeat(16385),JSON.stringify({items:[valid]}),JSON.stringify([{...valid,id:'not-uuid'}]),JSON.stringify([{...valid,path:'/money/wallet?amount=100'}]),JSON.stringify([{...valid,method:'post'}]),JSON.stringify([{...valid,amount_cents:10}]),JSON.stringify([valid,valid]),JSON.stringify(Array.from({length:21},(_,index)=>({...valid,key:`POST:/money/r${index}`,path:`/money/r${index}`,id:id(index+1)})))];
 for(const raw of bad){const adapter=storage(raw);let calls=0;const {intents}=manager(()=>{calls++;return 'unmanaged read';},adapter);assert.throws(()=>intents.request('/money/wallet',options()),{code:'REFERENCE_INTENT_STORAGE_INVALID'});assert.equal(calls,0);assert.equal(intents.request('/users',{method:'GET'}),'unmanaged read','Corrupt storage must not disable the rest of the interface');assert.equal(calls,1);assert.equal(adapter.getItem(KEY),raw);assert.equal(adapter.writes.length,0);assert.ok(intents.pending().length<=20);}
});

test('managed paths, methods, UUID generation and non-JSON payloads are validated before send',()=>{
 let calls=0;const {intents,adapter}=manager(()=>{calls++;});
 for(const path of ['https://example.com/pay','//example.com/pay','/money/../wallet','/money/wallet?amount=1','/money/wallet#secret','/money/%77allet','/money/with space'])assert.throws(()=>intents.request(path,options()),{code:'REFERENCE_INTENT_PATH'});
 assert.throws(()=>intents.request('/money/wallet',{body:body()}),{code:'REFERENCE_INTENT_PATH'});
 const circular=body();circular.self=circular;assert.throws(()=>intents.request('/money/wallet',{method:'POST',body:circular}),{code:'REFERENCE_INTENT_PAYLOAD'});
 assert.throws(()=>intents.request('/money/wallet',{method:'POST',body:{...body(),value:1n}}),{code:'REFERENCE_INTENT_PAYLOAD'});
 assert.throws(()=>manager(()=>{},storage(),()=>'/invalid').intents.request('/money/wallet',options()),{code:'REFERENCE_INTENT_UUID'});assert.equal(calls,0);assert.equal(adapter.getItem(KEY),null);
});

test('failed storage writes block new financial sends and can recover without fabricating an unknown operation',async()=>{
 const adapter=storage();let blocked=true,calls=0;const original=adapter.setItem;adapter.setItem=(...args)=>{if(blocked)throw new Error('Synthetic quota failure');original(...args);};
 const {intents}=manager(()=>{calls++;return 'recorded';},adapter);
 assert.throws(()=>intents.request('/money/wallet',options()),{code:'REFERENCE_INTENT_STORAGE'});assert.equal(calls,0);assert.deepEqual(intents.pending(),[]);
 blocked=false;assert.equal(await intents.request('/money/wallet',options()),'recorded');assert.equal(calls,1);
 const unavailable=createReferenceIntents({send:()=>{calls++;},uuid:ids(),storage:{getItem(){throw new Error('Denied');},setItem(){},removeItem(){}},storageKey:KEY});assert.throws(()=>unavailable.request('/money/wallet',options()),{code:'REFERENCE_INTENT_STORAGE'});assert.equal(calls,1);
});

test('dispose clears memory but preserves unknown metadata and prevents accidental use of the disposed instance',async()=>{
 const adapter=storage(),{intents}=manager(()=>{throw new TypeError('Synthetic timeout');},adapter);
 await assert.rejects(intents.request('/money/wallet',options()));const before=adapter.getItem(KEY),writes=adapter.writes.length;
 intents.dispose();assert.deepEqual(intents.pending(),[]);assert.equal(adapter.getItem(KEY),before);assert.equal(adapter.writes.length,writes);assert.throws(()=>intents.request('/money/wallet',options()),{code:'REFERENCE_INTENT_DISPOSED'});assert.throws(()=>intents.acknowledge('POST:/money/wallet'),{code:'REFERENCE_INTENT_DISPOSED'});
 const restored=manager(()=>{throw Object.assign(new Error('Still unknown'),{status:409});},adapter);assert.equal(restored.intents.pending()[0].id,id(1));
});

test('late success after dispose does not silently remove persisted intent metadata',async()=>{
 let finish;const adapter=storage(),{intents}=manager(()=>new Promise(resolve=>{finish=resolve;}),adapter);
 const request=intents.request('/money/wallet',options());await Promise.resolve();const before=adapter.getItem(KEY);intents.dispose();finish('committed');assert.equal(await request,'committed');assert.equal(adapter.getItem(KEY),before);assert.deepEqual(intents.pending(),[]);
});
