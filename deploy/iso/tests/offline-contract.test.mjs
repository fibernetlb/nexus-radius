import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bootstrapEnvironment,environmentText,selectAddress,certificateIdentities,certificateArguments,validTimezone,usableIPv4} from '../appliance-setup.mjs';

const interfaces={lo:[{family:'IPv4',address:'127.0.0.1',internal:true}],enp1s0:[{family:'IPv4',address:'192.0.2.21',internal:false}],enp2s0:[{family:4,address:'198.51.100.40',internal:false}]};

test('each appliance receives independent credentials and a production, blank-database configuration',()=>{
  const first=bootstrapEnvironment('Asia/Beirut'),second=bootstrapEnvironment('Asia/Beirut');
  assert.equal(first.ADMIN_USERNAME,'admin');assert.equal(first.DEMO,'0');assert.equal(first.PORT,'443');assert.equal(first.INTERNAL_BIND_ADDRESS,'127.0.0.1');assert.equal(first.DATABASE_PATH,'/var/lib/accel-radius/nexus.sqlite');
  assert.match(first.ADMIN_PASSWORD,/^[A-Za-z0-9_-]{24}$/);assert.notEqual(first.ADMIN_PASSWORD,second.ADMIN_PASSWORD);
  const secrets=[first.ENCRYPTION_KEY,first.RADIUS_API_TOKEN,first.LOCAL_RADIUS_SECRET,second.ENCRYPTION_KEY,second.RADIUS_API_TOKEN,second.LOCAL_RADIUS_SECRET];
  for(const secret of secrets)assert.match(secret,/^[a-f0-9]{64}$/);assert.equal(new Set(secrets).size,6);
  const text=environmentText(first);assert.match(text,/^ADMIN_USERNAME=admin$/m);assert.match(text,/^DEMO=0$/m);
  assert.throws(()=>environmentText({ADMIN_USERNAME:'admin\nDEMO=1'}));assert.throws(()=>environmentText({'BAD=KEY':'value'}));
});

test('the actual default-route IPv4 is preferred without using a fixed server address',()=>{
  assert.equal(selectAddress(interfaces,'enp2s0'),'198.51.100.40');assert.equal(selectAddress(interfaces,'unknown'),'192.0.2.21');
  assert.equal(selectAddress(interfaces,'enp1s0','198.51.100.40'),'198.51.100.40');assert.equal(selectAddress(interfaces,'enp1s0','203.0.113.50'),null);
  assert.equal(selectAddress({lo:interfaces.lo}),null);
});

test('unready or invalid interfaces cannot produce a misleading HTTPS address',()=>{
  for(const ip of ['0.0.0.0','127.0.0.1','169.254.12.3','224.0.0.1','255.255.255.255','::1','1.2.3.999'])assert.equal(usableIPv4(ip),false);
  assert.equal(usableIPv4('192.168.1.10'),true);assert.equal(selectAddress({eth0:[{family:'IPv4',address:'169.254.12.3',internal:false}]}),null);
  assert.throws(()=>selectAddress(interfaces,'','192.0.2.1,IP:8.8.8.8'));
});

test('TLS arguments include only validated assigned IPs/hostname and are passed without a shell',()=>{
  const ids=certificateIdentities('198.51.100.40',interfaces,'RADIUS-APPLIANCE');
  assert.deepEqual(ids.ips,['198.51.100.40','127.0.0.1','192.0.2.21']);assert.deepEqual(ids.dns,['localhost','radius-appliance']);
  const args=certificateArguments(ids,'/tmp/key.next','/tmp/cert.next');assert.equal(args[args.indexOf('-subj')+1],'/CN=radius-appliance');assert.match(args.at(-1),/subjectAltName=IP:198\.51\.100\.40/);assert.match(args.at(-1),/DNS:radius-appliance/);
  assert.throws(()=>certificateIdentities('192.0.2.21',interfaces,'evil/host'));assert.throws(()=>certificateIdentities('192.0.2.21',interfaces,'$(id)'));
});

test('timezone validation preserves the configured timezone and rejects environment injection',()=>{
  assert.equal(validTimezone('Asia/Beirut'),'Asia/Beirut');assert.equal(validTimezone('UTC'),'UTC');
  for(const value of ['Not/A_Zone',' UTC ','UTC\nDEMO=1','+02:00','',null])assert.throws(()=>validTimezone(value));
});

test('installer and service contract enforces offline inputs, fresh-target protections and setup ordering',()=>{
  const install=readFileSync(new URL('../install-offline.sh',import.meta.url),'utf8'),unit=readFileSync(new URL('../nexus-appliance-setup.service',import.meta.url),'utf8'),setup=readFileSync(new URL('../appliance-setup.mjs',import.meta.url),'utf8');
  assert.match(install,/sha256sum --check --strict SHA256SUMS/);assert.match(install,/debs\/Packages debs\/manifest\.json/);assert.match(install,/Filename: /);assert.match(install,/nonlocal package path/);
  assert.match(install,/deb \[trusted=yes\] file:%s\/debs/);assert.match(install,/export APT_CONFIG=/);assert.match(install,/Dir::Etc::parts "-"/);assert.match(install,/Dir::Etc::sourceparts=-/);assert.match(install,/Dir::Etc::preferencesparts=-/);assert.match(install,/Dir::State::lists="\$WORK\/apt\/lists"/);assert.match(install,/Dir::Cache::archives="\$WORK\/apt\/archives"/);
  assert.match(install,/--no-remove --no-upgrade --no-install-recommends/);assert.match(install,/install "\$\{REQUIRED_PACKAGES\[@\]\}"/);assert.doesNotMatch(install,/install "\$\{DEBS\[@\]\}"|\bcurl\s|\bwget\s/);assert.match(install,/Existing application\/data detected/);assert.match(install,/install-update\.sh" --offline/);
  assert.match(unit,/Before=nexus-radius\.service nexus-freeradius\.service/);assert.match(unit,/Restart=on-failure/);assert.match(unit,/EnvironmentFile=-\/etc\/accel-radius\/appliance\.conf/);
  assert.match(setup,/new DatabaseSync\(STATE\+'\/nexus\.sqlite',\{readOnly:true\}\)/);assert.match(setup,/assertBlankDatabase\(\)/);assert.doesNotMatch(setup,/importCatalogue|seedDemo/);
  assert.ok(!install.includes('\r')&&!unit.includes('\r')&&!setup.includes('\r'),'Linux boot support files must use LF line endings');
});
