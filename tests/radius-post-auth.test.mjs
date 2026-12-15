import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,realpathSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {renderPostAuthModule,renderPostAuthSection} from '../scripts/radius-post-auth.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
test('post-auth renderer allows only safe bounded connection settings and explicit credential-free request fields',()=>{
 for(const port of[0,65536,-1,1.2,'8081',NaN])assert.throws(()=>renderPostAuthModule(port));
 const module=renderPostAuthModule(18081),body=module.match(/data = '([^\r\n]*)'/)[1];assert.match(module,/uri = "http:\/\/127\.0\.0\.1:18081\/internal\/radius\/post-auth"/);assert.match(module,/force_to = 'none'/);assert.match(module,/timeout = 0\.25/);assert.match(module,/connect_timeout = 0\.2/);assert.doesNotMatch(module,/connect_uri\s*=/);assert.doesNotMatch(module,/User-Password|Cleartext-Password|CHAP-Password|MS-CHAP|Module-Failure|request\[\*\]|json_encode/);
 const unsafe='test"\\%{User-Password}é';
 for(const station of['','aa-bb-cc-dd-ee-11','aabb.ccdd.ee22','station"\\\n%{User-Password}é','x'.repeat(253)])for(const reason of['unclassified','credential_mismatch']){
  const filled=body.replace('%{%{Packet-Src-IP-Address}:-%{Packet-Src-IPv6-Address}}','2001:db8::1').replace('%{hex:&request:User-Name}',Buffer.from(unsafe).toString('hex')).replace('%{hex:&request:Calling-Station-Id}',Buffer.from(station).toString('hex')).replace('%{reply:Packet-Type}','Access-Reject').replace('%{control:Tmp-String-9}',reason),parsed=JSON.parse(filled);
  assert.deepEqual(Object.keys(parsed).sort(),['auth_failure','calling_station_id_hex','nas_ip','reply_code','username_hex']);assert.equal(Buffer.from(parsed.username_hex,'hex').toString(),unsafe);assert.equal(Buffer.from(parsed.calling_station_id_hex,'hex').toString(),station);assert.match(parsed.calling_station_id_hex,/^(?:[a-f0-9]{2}){0,253}$/);assert.equal(parsed.nas_ip,'2001:db8::1');assert.equal(parsed.reply_code,'Access-Reject');assert.equal(parsed.auth_failure,reason);
  assert.doesNotMatch(filled,/User-Password|CHAP-Password|MS-CHAP|[\r\n]/);
 }
 assert.deepEqual([...body.matchAll(/hex:&request:([A-Za-z-]+)/g)].map(match=>match[1]),['User-Name','Calling-Station-Id'],'Only the two identity attributes may be selected from the request');
});

test('all final post-auth paths explicitly override inherited failures and return ok before a conditional can propagate failure',()=>{
 const token='ab'.repeat(32),section=renderPostAuthSection(token);for(const invalid of['','x'.repeat(64),'a'.repeat(63),token+'\n',{},null])assert.throws(()=>renderPostAuthSection(invalid));
 const calls=[...section.matchAll(/-nexus_auth_reply \{([^}]+)\}\s+ok \{\s+ok = return\s+\}\s+\}/g)];assert.equal(calls.length,3,'Accept, Reject and Challenge each require a successful return inside their logger conditional');
 const rcodes=['reject','fail','ok','handled','invalid','userlock','notfound','noop','updated'];for(const call of calls){const entries=Object.fromEntries([...call[1].matchAll(/([a-z]+)\s*=\s*(\d+)/g)].map(match=>[match[1],Number(match[2])]));assert.deepEqual(entries,Object.fromEntries(rcodes.map(name=>[name,1])),'default cannot override inherited fail=return in FreeRADIUS3.2.5');}
 assert.equal((section.match(/ok = return/g)??[]).length,6,'Missing-username and normal logger paths both have explicit successful terminal actions');assert.equal((section.match(/REST-HTTP-Header := "Authorization: Bearer/g)??[]).length,3);assert.match(section,/Post-Auth-Type REJECT/);assert.match(section,/Post-Auth-Type Challenge/);assert.doesNotMatch(section,/default\s*=|Auth-Type\s*(?::=|=(?!=))|Packet-Type\s*(?::=|=(?!=))|update reply/);
});

test('failure classification resets a private fixed enum and requires exact comparison evidence on final rejects only',()=>{
 const section=renderPostAuthSection('ab'.repeat(32));
 const classifier=`update control {
    Tmp-String-9 := "unclassified"
   }
   if ("%{reply:Packet-Type}" == "Access-Reject") {
    if ((&control:Auth-Type == PAP && &request:Module-Failure-Message == 'pap: Cleartext password does not match "known good" password') || (&control:Auth-Type == CHAP && &request:Module-Failure-Message == 'chap: Password comparison failed: password is incorrect')) {
     update control {
      Tmp-String-9 := "credential_mismatch"
     }
    }
   }`;
 assert.equal(section.split(classifier).length-1,3,'Each terminal path resets the scratch value before its closed classifier');
 assert.deepEqual([...section.matchAll(/Tmp-String-9\s*:=\s*"([^"]*)"/g)].map(match=>match[1]),['unclassified','credential_mismatch','unclassified','credential_mismatch','unclassified','credential_mismatch']);
 assert.doesNotMatch(section,/%\{[^}\r\n]*(?:Module-Failure-Message|Password)|Tmp-String-9\s*:=\s*&|=~|auth_badpass|auth_goodpass|debug_level/,'Failure text and credentials must never be expanded, copied, regex-captured or enabled for logging');
 assert.deepEqual([...section.matchAll(/update (\S+) \{/g)].map(match=>match[1]),Array(9).fill('control'),'Classification and callback setup may modify only control attributes');
});

test('actual renderer writes private post-auth module without changing business rows or exposing credentials',t=>{
 const checkedRoot=realpathSync(tmpdir()),directory=mkdtempSync(join(checkedRoot,'radius-render-'));t.after(()=>{const checked=realpathSync(directory);assert.equal(dirname(checked),checkedRoot);assert.equal(checked,resolve(directory));assert.ok(basename(checked).startsWith('radius-render-'));rmSync(checked,{recursive:true,force:true,maxRetries:3});});
 const key=randomBytes(32).toString('hex'),token=randomBytes(32).toString('hex'),adminPassword='SyntheticRadiusRenderPassword!123',dbPath=join(directory,'application.sqlite'),config=join(directory,'freeradius'),s=createService({dbPath,encryptionKey:key,adminEmail:'renderer-admin',adminPassword});const actor=s.login('renderer-admin',adminPassword).actor,nasSecret='SyntheticRadiusSecret!$%"&';s.createNas(actor,{name:'Renderer NAS',ip:'192.0.2.9',exporter_ip:'192.0.2.9',secret:nasSecret});const before=s.db.prepare('SELECT * FROM nas ORDER BY id').all();s.close();
 const env={...process.env,DATABASE_PATH:dbPath,ENCRYPTION_KEY:key,ADMIN_USERNAME:'renderer-admin',ADMIN_EMAIL:'',ADMIN_PASSWORD:adminPassword,RADIUS_API_TOKEN:token,INTERNAL_PORT:'18081',LOCAL_RADIUS_SECRET:''},result=spawnSync(process.execPath,['scripts/render-radius.mjs',config],{cwd:root,env,encoding:'utf8',windowsHide:true,timeout:10000});assert.equal(result.status,0,result.error?.message??'The synthetic renderer must succeed');for(const secret of[key,token,adminPassword,nasSecret])assert.equal((result.stdout+result.stderr).includes(secret),false);
 const module=readFileSync(join(config,'mods-enabled/nexus_auth_reply'),'utf8'),site=readFileSync(join(config,'sites-enabled/nexus'),'utf8'),rest=readFileSync(join(config,'mods-enabled/nexus_rest'),'utf8');assert.equal(module,renderPostAuthModule(18081));assert.ok(site.includes(renderPostAuthSection(token)));assert.match(site,/Auth-Type PAP[\s\S]*pap/);assert.match(site,/Auth-Type CHAP[\s\S]*chap/);assert.match(site,/Auth-Type MS-CHAP[\s\S]*mschap/);assert.equal((site.match(/if \(!\(ok \|\| updated\)\)/g)??[]).length,2,'Existing authorize and accounting remain fail closed');assert.match(rest,/internal\/radius\/authorize/);assert.match(rest,/timeout = 3/);if(process.platform!=='win32')assert.equal(statSync(join(config,'mods-enabled/nexus_auth_reply')).mode&0o777,0o640);
 const reopened=createService({dbPath,encryptionKey:key,adminEmail:'renderer-admin',adminPassword});try{assert.deepEqual(reopened.db.prepare('SELECT * FROM nas ORDER BY id').all(),before);}finally{reopened.close();}
 const rejected=spawnSync(process.execPath,['scripts/render-radius.mjs',join(directory,'invalid')],{cwd:root,env:{...env,INTERNAL_PORT:'65536'},encoding:'utf8',windowsHide:true,timeout:10000});assert.notEqual(rejected.status,0);assert.match(rejected.stderr,/INTERNAL_PORT/);
});
