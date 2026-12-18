import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {copyFileSync,cpSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {gunzipSync} from 'node:zlib';

// Run a loopback-only copy so the upgrade test can replace an asset without
// touching the source tree or changing the files under other HTTP tests.
async function fixture(t){
  const parent=realpathSync(tmpdir()),dir=mkdtempSync(join(parent,'nexus-static-'));
  let child;
  t.after(async()=>{
    if(child?.exitCode===null&&child.signalCode===null){
      const exited=once(child,'exit');
      child.kill('SIGTERM');
      await exited;
    }
    const checked=realpathSync(dir);
    assert.ok(dirname(checked)===parent&&basename(checked).startsWith('nexus-static-')&&checked===dir);
    rmSync(checked,{recursive:true,force:true,maxRetries:3});
  });
  copyFileSync(new URL('../package.json',import.meta.url),join(dir,'package.json'));
  for(const folder of ['src','public'])cpSync(new URL('../'+folder,import.meta.url),join(dir,folder),{recursive:true});
  const host='127.0.0.1',listener=createServer(),flow=createSocket('udp4');
  flow.bind(0,host);await once(flow,'listening');
  const flowPort=flow.address().port;flow.close();await once(flow,'close');
  listener.listen(0,host);await once(listener,'listening');
  const {port}=listener.address();listener.close();await once(listener,'close');
  const username='fixture-operator',password=randomBytes(24).toString('hex');
  child=spawn(process.execPath,['src/server.mjs'],{cwd:dir,windowsHide:true,stdio:'ignore',env:{
    NODE_ENV:'test',DEMO:'1',BIND_ADDRESS:host,PORT:String(port),INTERNAL_BIND_ADDRESS:host,INTERNAL_PORT:'0',
    NETFLOW_BIND_ADDRESS:host,NETFLOW_PORT:String(flowPort),DATABASE_PATH:join(dir,'fixture.sqlite'),TIMEZONE:'UTC',
    ENCRYPTION_KEY:randomBytes(32).toString('hex'),RADIUS_API_TOKEN:randomBytes(32).toString('hex'),
    ADMIN_USERNAME:username,ADMIN_PASSWORD:password
  }});
  const call=(path,headers={},method='GET',body)=>new Promise((resolve,reject)=>{
    const req=request({host,port,path,method,headers,agent:false,signal:AbortSignal.timeout(5000)},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk)).on('error',reject);
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    });
    req.on('error',reject);req.end(body);
  });
  for(let n=0;n<150&&child.exitCode===null;n++){
    if((await call('/healthz').catch(()=>null))?.status===200)return {call,dir,username,password};
    await pause(60);
  }
  assert.fail('Local asset fixture did not start');
}

test('static representations are reusable only after revalidation',async t=>{
  const {call,dir,username,password}=await fixture(t);
  const gzip={'Accept-Encoding':'br, gzip, deflate'};
  await t.test('compressed and identity variants match disk, including concurrent reads, HEAD and 304',async()=>{
    for(const path of ['/app.js','/pulse.css']){
      const file=readFileSync(join(dir,'public',path));
      const [first,concurrent,plain]=await Promise.all([call(path,gzip),call(path,gzip),call(path)]);
      assert.equal(first.status,200);assert.equal(first.headers['content-encoding'],'gzip');
      assert.ok(first.body.length<file.length);
      assert.deepEqual(gunzipSync(first.body),file);
      assert.deepEqual(concurrent.body,first.body);
      assert.deepEqual(plain.body,file);
      assert.equal(plain.headers['content-encoding'],undefined);
      assert.notEqual(first.headers.etag,plain.headers.etag);
      const head=await call(path,gzip,'HEAD');
      assert.equal(head.body.length,0);
      assert.equal(head.headers.etag,first.headers.etag);
      assert.equal(Number(head.headers['content-length']),first.body.length);
      const cached=await call(path+'?version=2',{...gzip,'If-None-Match':'"older", W/'+first.headers.etag});
      assert.equal(cached.status,304);assert.equal(cached.body.length,0);
      assert.equal(cached.headers.etag,first.headers.etag);
      for(const reply of [first,plain,head,cached]){
        assert.equal(reply.headers['cache-control'],'private, no-cache, must-revalidate');
        assert.equal(reply.headers.vary,'Accept-Encoding');
        assert.equal(reply.headers['x-content-type-options'],'nosniff');
        assert.equal(reply.headers['x-frame-options'],'DENY');
        assert.match(reply.headers['content-security-policy'],/default-src 'self'/);
      }
      for(const encoding of ['identity','gzip;q=0, br','gzip;q=0.000, *;q=1']){
        const raw=await call(path,{'Accept-Encoding':encoding,'If-None-Match':first.headers.etag});
        assert.equal(raw.status,200);assert.equal(raw.headers.etag,plain.headers.etag);
        assert.deepEqual(raw.body,file);
      }
    }
  });
  await t.test('fonts and small icons retain their exact bytes and validators',async()=>{
    for(const path of ['/fonts/manrope-latin.woff2','/favicon.svg']){
      const first=await call(path,gzip);
      assert.equal(first.status,200);assert.ok(first.headers.etag);
      assert.deepEqual(first.body,readFileSync(join(dir,'public',path)));
      assert.equal((await call(path,{'If-None-Match':first.headers.etag})).status,304);
      assert.equal((await call(path,{'If-None-Match':'*'},'HEAD')).status,304);
    }
  });
  await t.test('replacing a script invalidates both cached variants without a server restart',async()=>{
    const path='/app.js',file=join(dir,'public',path);
    const old=await call(path,gzip),oldPlain=await call(path);
    const updated=Buffer.concat([oldPlain.body,Buffer.from('\n// new revision\n')]);
    writeFileSync(file,updated);
    const fresh=await call(path,{...gzip,'If-None-Match':old.headers.etag});
    assert.equal(fresh.status,200);assert.notEqual(fresh.headers.etag,old.headers.etag);
    assert.deepEqual(gunzipSync(fresh.body),updated);
    const plain=await call(path,{'If-None-Match':oldPlain.headers.etag});
    assert.equal(plain.status,200);assert.deepEqual(plain.body,updated);
  });
  await t.test('HTML, errors, auth and operator settings keep their private no-store responses',async()=>{
    const options={...gzip,'If-None-Match':'*'};
    function privateReply(reply,status){
      assert.equal(reply.status,status);assert.equal(reply.headers['cache-control'],'no-store');
      assert.equal(reply.headers.etag,undefined);assert.equal(reply.headers['content-encoding'],undefined);
    }
    for(const [path,status] of [['/',200],['/index.html',200],['/healthz',200],['/missing.js',404],['/api/settings',401]])
      privateReply(await call(path,options),status);
    privateReply(await call('/app.js',options,'POST'),405);
    const login=await call('/api/auth/login',{...options,'Content-Type':'application/json','X-Requested-With':'accel-radius'},'POST',JSON.stringify({username,password}));
    privateReply(login,200);
    const headers={...options,Cookie:login.headers['set-cookie'][0].split(';')[0]};
    const settings=await call('/api/settings',headers),billing=await call('/api/billing-settings',headers);
    privateReply(settings,200);privateReply(billing,200);
    const a=JSON.parse(settings.body).data,b=JSON.parse(billing.body).data;
    assert.deepEqual([a.billing_currency,a.quota_bytes_per_mb,a.daily_reset_timezone],[b.currency,b.quota_bytes_per_mb,b.daily_reset_timezone]);
  });
});
