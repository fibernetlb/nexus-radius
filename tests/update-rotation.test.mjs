import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,writeFileSync,readdirSync,rmSync,realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {rotateUpdateBackups,verificationArgs} from '../deploy/update/accel-radius-update.mjs';
test('only remove older update snapshots after three checks pass',t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'rotation-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo='example/nexus',path=i=>join(root,'github-update-00000'+i);
 const rotate=()=>rotateUpdateBackups(root,repo,path(5),statSync(root).uid);
 for(let i=1;i<=5;i++){
  const p=path(i);
  mkdirSync(p,{mode:0o700});
  mkdirSync(join(p,'source/src'),{recursive:true});
  mkdirSync(join(p,'freeradius'));
  writeFileSync(join(p,'release.json'),JSON.stringify({created_at:new Date(1000*i),repository:repo,from:'1.0.0',sha256:'f'.repeat(64)}));
  writeFileSync(join(p,'source/package.json'),'{"version":"1.0.0"}');
  for(const f of ['source/src/server.mjs','freeradius/radiusd.conf'])writeFileSync(join(p,f),'test');
  const db=new DatabaseSync(join(p,'nexus.sqlite'));
  db.exec('CREATE TABLE subscribers(id INTEGER)');
  db.close();
 }
 mkdirSync(join(root,'manual'));
 writeFileSync(join(path(1),'public-startup-error.json'),'{}');
 const timeout=JSON.stringify({error:'Updated services did not become healthy: Health request timed out.'});
 writeFileSync(join(path(2),'public-startup-error.json'),timeout);
 writeFileSync(join(path(3),'public-startup-error.json'),timeout);
 const conf=join(path(3),'freeradius/radiusd.conf');
 rmSync(conf);
 assert.throws(rotate);
 assert.equal(readdirSync(root).length,6);
 writeFileSync(conf,'test');
 const check=()=>rotateUpdateBackups(root,repo,path(5),statSync(root).uid,()=>0);
 assert.equal(check(),0);
 const marker=join(path(5),'.verified-sqlite-v1.json');
 const before=statSync(marker).mtimeMs;
 assert.equal(check(),0);
 assert.equal(statSync(marker).mtimeMs,before);
 const db=new DatabaseSync(join(path(5),'nexus.sqlite'));
 db.exec('DROP TABLE subscribers');db.close();
 assert.throws(check,/subscribers/);
 assert.equal(readdirSync(root).length,6);
 const fixed=new DatabaseSync(join(path(5),'nexus.sqlite'));
 fixed.exec('CREATE TABLE subscribers(id INTEGER)');fixed.close();
 assert.equal(rotate(),1);
 assert.equal(rotate(),0);
 assert.deepEqual(readdirSync(root).sort(),[1,3,4,5].map(i=>'github-update-00000'+i).concat('manual'));
});

test('deferred recovery verification is throttled and cannot open the live database',()=>{
 const args=verificationArgs();
 for(const item of ['--on-active=90s','--property=IOSchedulingClass=idle','--property=CPUQuota=50%',
   '--property=IOReadBandwidthMax=/var/backups/accel-radius 32M','--property=InaccessiblePaths=-/var/lib/accel-radius'])
   assert.ok(args.includes(item));
 assert.equal(args.at(-1),'verify-rotation');
});
