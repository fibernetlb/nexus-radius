import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
  const {actor:admin,token} = service.login('branding-admin',password);
  const read = (actor=admin)=>service.referenceRequest({actor,path,method:'GET'}).data;
  const save = (name,revision=0,actor=admin)=>service.referenceRequest({
    actor,path,method:'PATCH',body:{revision,values:{name}}
  }).data;
  return {service,admin,token,read,save,render};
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
  stored.run(JSON.stringify({name,internal:'omit-me'}),JSON.stringify({private:'omit-also'}),'dashboard-name');
  const page=render();
  assert.ok(page.includes('<title>'+escaped+' · Network operations</title>'));
  assert.ok(page.includes('data-dashboard-name="'+escaped+'"'));
  assert.ok(page.includes('Opening '+escaped+'…'));
  assert.equal(page,html.split('Nexus RADIUS').join(escaped));
  stored.run(JSON.stringify({name:'\u202e'}),'{}','dashboard-name');
  assert.equal(render(),html);
});
