import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchJsonWithTimeout} from '../public/api-request.js';

const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
const stalled = () => new Promise(() => {});

test('a stalled fetch reaches its deadline even when it does not cooperate with abort, without retrying',async t=>{
  let calls=0,signal;
  t.mock.method(globalThis,'fetch',async (url,options)=>{calls++;signal=options.signal;return await stalled();});
  const start=performance.now();
  await assert.rejects(fetchJsonWithTimeout('/stalled',{method:'POST'},25),error=>error.code==='REQUEST_TIMEOUT');
  assert.equal(calls,1);assert.equal(signal.aborted,true);assert.ok(performance.now()-start<1000);
});

test('a cooperative abort cannot replace the request timeout error',async t=>{
  t.mock.method(globalThis,'fetch',(url,{signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});
  }));
  await assert.rejects(fetchJsonWithTimeout('/abort',{},25),error=>error.code==='REQUEST_TIMEOUT'&&error.name==='Error');
});

test('the deadline includes JSON body reading when fetch has already returned headers',async t=>{
  let signal,reads=0;
  t.mock.method(globalThis,'fetch',async (url,options)=>{signal=options.signal;return {status:200,json:()=>{reads++;return stalled();}};});
  await assert.rejects(fetchJsonWithTimeout('/body',{},25),error=>error.code==='REQUEST_TIMEOUT');
  assert.equal(reads,1);assert.equal(signal.aborted,true);
});

test('successful requests preserve transport options and clear the deadline without a later abort',async t=>{
  const response={status:200,json:async()=>({data:{saved:true}})},headers={'Content-Type':'application/json','X-Requested-With':'accel-radius'},providedSignal=new AbortController().signal;
  let receivedUrl,receivedOptions,aborted=false;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    receivedUrl=url;receivedOptions=options;options.signal.addEventListener('abort',()=>{aborted=true;});return response;
  });
  const options={method:'POST',headers,body:'{"updates":[]}',credentials:'same-origin',signal:providedSignal};
  const result=await fetchJsonWithTimeout('/api/plans/bulk',options,25);
  assert.equal(result.response,response);assert.deepEqual(result.payload,{data:{saved:true}});assert.equal(receivedUrl,'/api/plans/bulk');
  for(const key of ['method','headers','body','credentials'])assert.equal(receivedOptions[key],options[key]);
  assert.notEqual(receivedOptions.signal,providedSignal);assert.equal(options.signal,providedSignal);
  await delay(60);assert.equal(aborted,false);assert.equal(receivedOptions.signal.aborted,false);
});

test('malformed JSON retains the empty-payload fallback',async t=>{
  const response={status:502,json:async()=>{throw new SyntaxError('Unexpected token');}};
  t.mock.method(globalThis,'fetch',async()=>response);
  assert.deepEqual(await fetchJsonWithTimeout('/malformed',{},25),{response,payload:{}});
});

test('a genuine fetch failure is preserved instead of being replaced or retried',async t=>{
  const failure=new TypeError('Network unavailable');let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;throw failure;});
  await assert.rejects(fetchJsonWithTimeout('/failed',{},25),error=>error===failure);assert.equal(calls,1);
});

test('invalid timeouts fail before starting a request',async t=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;return {json:async()=>({})};});
  for(const timeout of [0,-1,NaN,Infinity,-Infinity,'25',null])await assert.rejects(fetchJsonWithTimeout('/invalid',{},timeout),TypeError);
  assert.equal(calls,0);
});
