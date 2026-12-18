import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32, inflateSync } from 'node:zlib';
import { createService } from '../src/service.mjs';
import { protectConnection } from '../src/sql-policy.mjs';
import { dashboardHtml } from '../src/dashboard-name.mjs';

const path = '/settings/preferences/dashboard-name';
const html = readFileSync(new URL('../public/index.html',import.meta.url),'utf8');

function fixture(t) {
  const password = randomUUID();
  const service = createService({dbPath:':memory:',encryptionKey:randomBytes(32).toString('hex'),
    adminEmail:'branding-admin',adminPassword:password});
  t.after(()=>service.close());
  protectConnection(service.db);
  const render = ()=>dashboardHtml(service.db,html);
  assert.equal(render(),html);
  const login = ()=>service.login('branding-admin',password);
  const {actor:admin,token} = login();
  const read = (actor=admin)=>service.referenceRequest({actor,path,method:'GET'}).data;
  const patch = (values,revision=0,actor=admin)=>service.referenceRequest({
    actor,path,method:'PATCH',body:{revision,values}
  }).data;
  const save = (name,revision,actor)=>patch({name},revision,actor);
  return {service,admin,token,login,read,save,patch,render};
}

test('dashboard name requires an administrator, a visible label and the current revision',t=>{
  const {service,admin,read,save}=fixture(t);
  assert.deepEqual(read().values,{name:'Nexus RADIUS'});
  const password=randomUUID();
  const partner=service.createReseller(admin,{name:'Partner',email:'partner@example.test',password});
  const owner=service.login(partner.email,password).actor;
  assert.throws(()=>read(owner),{status:403});
  assert.throws(()=>save('Partner',0,owner),{status:403});
  for(const value of ['   ','\u200b','a\nb','a\u202eb','x'.repeat(65),false,null]){
    assert.throws(()=>save(value),{status:400});
  }
  assert.equal(save('  North  ').revision,1);
  assert.throws(()=>save('Stale',0),{status:409});
  assert.equal(read().values.name,'North');
  assert.equal(save('x'.repeat(64),1).revision,2);
});

test('signed-out HTML exposes only the escaped public label and treats dollar sequences literally',t=>{
  const {service,token,read,save,render}=fixture(t);
  const name=`ألياف "Δ" & <Grid> $& $$ O'Neil`;
  const escaped='ألياف &quot;Δ&quot; &amp; &lt;Grid&gt; $&amp; $$ O&#39;Neil';
  save(name);
  assert.equal(read().values.name,name);
  service.logout(token);
  assert.equal(service.authenticate(token),null);
  const stored=service.db.prepare('UPDATE reference_settings SET payload_json=?,secrets_json=? WHERE section=?');
  stored.run(JSON.stringify({name,internal:'omit-me',logo:'https://example.test/untrusted'}),JSON.stringify({private:'omit-also'}),'dashboard-name');
  const page=render();
  assert.ok(page.includes('<title>'+escaped+' · Network operations</title>'));
  assert.ok(page.includes('data-dashboard-name="'+escaped+'"'));
  assert.ok(page.includes('Opening '+escaped+'…'));
  assert.equal(page,html.split('Nexus RADIUS').join(escaped));
  stored.run(JSON.stringify({name:'\u202e'}),'{}','dashboard-name');
  assert.equal(render(),html);
});

function checkPng(url,{width,height,rgba}) {
  const prefix='data:image/png;base64,';
  assert.ok(url.startsWith(prefix));
  const png=Buffer.from(url.slice(prefix.length),'base64');
  assert.equal(prefix+png.toString('base64'),url);
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  const chunks=[];
  for(let offset=8;offset<png.length;) {
    const size=png.readUInt32BE(offset),end=offset+8+size;
    assert.ok(end+4<=png.length);
    assert.equal(crc32(png.subarray(offset+4,end)),png.readUInt32BE(end));
    chunks.push({type:png.toString('ascii',offset+4,offset+8),data:png.subarray(offset+8,end)});
    offset=end+4;
  }
  assert.equal(chunks[0].type,'IHDR');
  const header=chunks[0].data;
  assert.equal(header.readUInt32BE(0),width);
  assert.equal(header.readUInt32BE(4),height);
  assert.deepEqual([...header.subarray(8)],[8,6,0,0,0]);
  assert.equal(chunks.at(-1).type,'IEND');
  assert.equal(chunks.at(-1).data.length,0);
  const data=chunks.slice(1,-1);
  assert.ok(data.length>0&&data.every(c=>c.type==='IDAT'));
  const pixels=Buffer.from(rgba,'base64'),stride=width*4;
  const rows=inflateSync(Buffer.concat(data.map(c=>c.data)),{maxOutputLength:height*(stride+1)});
  assert.equal(rows.length,height*(stride+1));
  for(let y=0;y<height;y++){
    const offset=y*(stride+1);
    assert.equal(rows[offset],0);
    assert.deepEqual(rows.subarray(offset+1,offset+1+stride),pixels.subarray(y*stride,(y+1)*stride));
  }
}

test('existing name-only settings accept an RGBA logo, preserve it on rename, replace it and clear it explicitly',t=>{
  const {read,save,patch,render,service,token,login}=fixture(t);
  save('First');
  assert.deepEqual(read().values,{name:'First'});
  assert.ok(render().includes('data-dashboard-logo=""'));
  const logo={width:3,height:2,rgba:Buffer.from([
    255,0,0,255, 0,255,0,128, 0,0,255,0,
    255,255,255,255, 0,0,0,255, 33,44,55,66
  ]).toString('base64')};
  const saved=patch({name:'Second',logo},1);
  assert.equal(saved.revision,2);
  checkPng(saved.values.logo,logo);
  assert.deepEqual(read().values,{name:'Second',logo:saved.values.logo});
  assert.deepEqual(save('Third',2).values,{name:'Third',logo:saved.values.logo});
  assert.throws(()=>patch({name:'Stale',logo:null},2),{status:409});
  assert.equal(read().values.logo,saved.values.logo);
  const replacement={width:192,height:192,rgba:Buffer.alloc(192*192*4,127).toString('base64')};
  const updated=patch({name:'Fourth & Co',logo:replacement},3);
  checkPng(updated.values.logo,replacement);
  assert.notEqual(updated.values.logo,saved.values.logo);
  service.logout(token);
  assert.equal(render(),html.split('Nexus RADIUS').join('Fourth &amp; Co')
    .replace('data-dashboard-logo=""','data-dashboard-logo="'+updated.values.logo+'"'));
  const {actor}=login();
  assert.deepEqual(read(actor).values,updated.values);
  const cleared=patch({name:'Fourth & Co',logo:null},4,actor);
  assert.deepEqual(cleared.values,{name:'Fourth & Co'});
  assert.deepEqual(read(actor).values,cleared.values);
  assert.equal(render(),html.split('Nexus RADIUS').join('Fourth &amp; Co'));
});

test('logo changes require admin access and exactly one bounded, canonical RGBA buffer',t=>{
  const {service,admin,read,patch,render}=fixture(t);
  const password=randomUUID();
  const partner=service.createReseller(admin,{name:'Brand partner',email:'brand@example.test',password});
  const actor=service.login(partner.email,password).actor;
  const logo={width:1,height:1,rgba:'/////w=='};
  assert.throws(()=>patch({name:'Partner',logo},0,actor),{status:403});
  const first=patch({name:'Approved',logo});
  checkPng(first.values.logo,logo);
  const before=render();
  const tooWide=Buffer.alloc(193*4,127).toString('base64');
  assert.throws(()=>patch({name:'Partner',logo:null},1,actor),{status:403});
  for(const malformed of [
    'https://example.test/logo.png',first.values.logo,'data:image/svg+xml,<svg/>',false,[],{},
    {width:193,height:1,rgba:tooWide},{width:1,height:193,rgba:tooWide},
    ...[0,-1,193,1.5,'1',null].flatMap(n=>[{...logo,width:n},{...logo,height:n}]),
    ...['','AAAA','AAAAAAAA','/////w','/////w==\n','_____w==','/////x==',null,123].map(rgba=>({...logo,rgba})),
    {...logo,width:2},{...logo,extra:'unexpected'}
  ])assert.throws(()=>patch({name:'Invalid',logo:malformed},1),{status:400});
  assert.equal(read().revision,1);
  assert.deepEqual(read().values,first.values);
  assert.equal(render(),before);
});
