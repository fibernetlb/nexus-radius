#!/usr/bin/env node
// Root-only, isolated Linux integration checks. Never opens the live database
// or sends to a live NAS. All network peers and listeners are 127.0.0.1.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, chmodSync, chownSync, lstatSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import http from 'node:http';
import dgram from 'node:dgram';
import { createService } from '../src/service.mjs';
import { rateAttributes } from '../src/rate-profile.mjs';

if (process.platform !== 'linux' || process.getuid?.() !== 0) throw new Error('Run native-smoke.mjs as root on the installed Linux RADIUS host.');
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceConfig = '/etc/accel-radius/freeradius';
if (!existsSync(join(sourceConfig, 'radiusd.conf'))) throw new Error('Install the private FreeRADIUS configuration first: /etc/accel-radius/freeradius/radiusd.conf is missing.');
const arguments_ = process.argv.slice(2);
if (arguments_.length && (arguments_.length !== 2 || arguments_[0] !== '--catalogue')) throw new Error('Usage: node scripts/native-smoke.mjs [--catalogue /path/to/sanitized-catalogue.json]');
const catalogue = arguments_.length ? JSON.parse(readFileSync(resolve(arguments_[1]), 'utf8')) : null;
const temporary = mkdtempSync(join(tmpdir(), 'accel-radius-smoke-'));
chmodSync(temporary, 0o755);
const processes = [], sockets = [], credentials = [];
const secret = randomBytes(24).toString('hex'), adminPassword = randomBytes(24).toString('base64url'), pppPassword = randomBytes(12).toString('base64url');
credentials.push(secret, adminPassword, pppPassword, 'incorrect-test-password');
const env = { ...process.env, NODE_ENV: 'test', DEMO: '0', DATABASE_PATH: join(temporary, 'test.sqlite'), ENCRYPTION_KEY: randomBytes(32).toString('hex'), RADIUS_API_TOKEN: randomBytes(32).toString('hex'), ADMIN_USERNAME: '', ADMIN_EMAIL: 'native-smoke@example.test', ADMIN_PASSWORD: adminPassword, TIMEZONE: 'UTC', BIND_ADDRESS: '127.0.0.1', INTERNAL_BIND_ADDRESS: '127.0.0.1', NETFLOW_BIND_ADDRESS: '127.0.0.1', LOCAL_RADIUS_SECRET: '', TLS_CERT_PATH: '', TLS_KEY_PATH: '', PUBLIC_ORIGIN: '' };
if (catalogue?.quota_timezone) env.TIMEZONE = catalogue.quota_timezone;
credentials.push(env.ENCRYPTION_KEY, env.RADIUS_API_TOKEN);
const redact = value => credentials.reduce((s, v) => s.split(v).join('[redacted]'), String(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitUntil(predicate, message, timeout = 12000) {
  const until = Date.now() + timeout;
  do { try { if (await predicate()) return; } catch {} await delay(100); } while (Date.now() < until);
  throw new Error(message);
}
function command(executable, args, input, expected = [0]) {
  const result = spawnSync(executable, args, { cwd: project, env, input, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024 });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.error || !expected.includes(result.status)) throw new Error(redact(`${executable} failed (${result.status}): ${result.error?.message ?? ''}\n${output}`));
  return output;
}
function asyncCommand(executable,args,input,expected=[0]) {
  return new Promise((resolveResult,reject)=>{
    const process=spawn(executable,args,{cwd:project,env,stdio:['pipe','pipe','pipe']});let output='',settled=false;
    const timer=setTimeout(()=>{process.kill('SIGKILL');finish(new Error('Synthetic RADIUS command timed out'));},15000);
    const finish=error=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolveResult(output);};
    for(const stream of[process.stdout,process.stderr])stream.on('data',chunk=>{output+=chunk.toString();if(Buffer.byteLength(output)>1024*1024){process.kill('SIGKILL');finish(new Error('Synthetic RADIUS output exceeded its bound'));}});
    process.once('error',error=>finish(new Error(redact(error.message))));process.once('close',code=>finish(expected.includes(code)?null:new Error(redact(`${executable} failed (${code}):\n${output}`))));process.stdin.on('error',()=>{});process.stdin.end(input);
  });
}
function executable(name) {
  const result = command('/usr/bin/which', [name]).trim();
  if (!result.startsWith('/')) throw new Error(`${name} is not installed`);
  return result;
}
function child(executable, args) {
  const process = spawn(executable, args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const item = { process, logs: '' }; processes.push(item);
  for (const stream of [process.stdout, process.stderr]) stream.on('data', chunk => { item.logs = (item.logs + chunk.toString()).slice(-64000); });
  process.on('error', error => { item.logs += error.message; });
  return item;
}
async function tcpPort() {
  const server = net.createServer(); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function udpPort() {
  const socket = dgram.createSocket('udp4'); await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(0, '127.0.0.1', resolve); });
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port;
}
function configurePermissions(path, uid, gid) {
  const info = lstatSync(path); if (info.isSymbolicLink()) return;
  chownSync(path, uid, gid); chmodSync(path, info.isDirectory() ? 0o750 : 0o640);
  if (info.isDirectory()) for (const name of readdirSync(path)) configurePermissions(join(path, name), uid, gid);
}
function patchSetting(source, name, value) {
  const pattern = new RegExp(`^\\s*${name}\\s*=.*$`, 'm');
  if (!pattern.test(source)) throw new Error(`The copied radiusd.conf lacks ${name}; refusing an unisolated test`);
  return source.replace(pattern, `${name} = ${value}`);
}
function v5Packet(dst, bytes, sequence) {
  const packet = Buffer.alloc(72), address = value => Buffer.from(value.split('.').map(Number));
  packet.writeUInt16BE(5); packet.writeUInt16BE(1, 2); packet.writeUInt32BE(100000, 4); packet.writeUInt32BE(Math.floor(Date.now() / 1000), 8); packet.writeUInt32BE(sequence, 16);
  address('100.64.253.2').copy(packet, 24); address(dst).copy(packet, 28); packet.writeUInt32BE(1, 40); packet.writeUInt32BE(bytes, 44); packet.writeUInt32BE(90000, 48); packet.writeUInt32BE(95000, 52);
  return packet;
}
function attributeValues(packet) {
  const result = { code: packet[0], cisco: [] };
  for (let offset = 20; offset + 2 <= packet.length;) {
    const type = packet[offset], length = packet[offset + 1]; if (length < 2 || offset + length > packet.length) return null;
    const value = packet.subarray(offset + 2, offset + length);
    if (type === 1) result.username = value.toString();
    if (type === 26 && value.length >= 6) {
      const key = `${value.readUInt32BE(0)}/${value[4]}`;
      result[key] = value.subarray(6).toString();
      if (key === '9/1') result.cisco.push(result[key]);
    }
    offset += length;
  }
  return result;
}
async function rawChapAccessRequest(port, username, password, radiusSecret, callingStationId) {
  const attribute = (type, value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    if (bytes.length > 253) throw new Error('Native CHAP attribute is too large');
    return Buffer.concat([Buffer.from([type, bytes.length + 2]), bytes]);
  };
  const authenticator = randomBytes(16), challenge = randomBytes(16), chapId = randomBytes(1);
  const digest = createHash('md5').update(chapId).update(password).update(challenge).digest();
  const attrs = [attribute(1, username), attribute(4, Buffer.from([127, 0, 0, 1])), attribute(3, Buffer.concat([chapId, digest])), attribute(60, challenge), ...(callingStationId === undefined ? [] : [attribute(31, callingStationId)]), attribute(80, Buffer.alloc(16))];
  const header = Buffer.alloc(20); header[0] = 1; header[1] = randomBytes(1)[0];
  header.writeUInt16BE(20 + attrs.reduce((n, item) => n + item.length, 0), 2); authenticator.copy(header, 4);
  const request = Buffer.concat([header, ...attrs]);
  createHmac('md5', radiusSecret).update(request).digest().copy(request, request.length - 16);
  const socket = dgram.createSocket('udp4'); sockets.push(socket);
  return new Promise((resolve, reject) => {
    let complete = false;
    const finish = (error, value) => {
      if (complete) return; complete = true; clearTimeout(timer);
      try { socket.close(); } catch {}
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Native CHAP request received no authenticated response')), 5000);
    socket.on('error', error => finish(new Error(`Native CHAP transport failed (${error.code ?? 'unknown'})`)));
    socket.on('message', packet => {
      if (packet.length < 20 || packet.length > 4096 || packet.readUInt16BE(2) !== packet.length || packet[1] !== request[1] || ![2, 3, 11].includes(packet[0])) return;
      const expected = createHash('md5').update(packet.subarray(0, 4)).update(authenticator).update(packet.subarray(20)).update(radiusSecret).digest();
      if (!timingSafeEqual(packet.subarray(4, 20), expected)) return;
      let offset = 20, messageAuth = null;
      while (offset < packet.length) {
        if (offset + 2 > packet.length || packet[offset + 1] < 2 || offset + packet[offset + 1] > packet.length) return;
        if (packet[offset] === 80) {
          if (packet[offset + 1] !== 18 || messageAuth !== null) return;
          messageAuth = offset + 2;
        }
        offset += packet[offset + 1];
      }
      if (messageAuth !== null) {
        const unsigned = Buffer.from(packet); authenticator.copy(unsigned, 4); unsigned.fill(0, messageAuth, messageAuth + 16);
        if (!timingSafeEqual(packet.subarray(messageAuth, messageAuth + 16), createHmac('md5', radiusSecret).update(unsigned).digest())) return;
      }
      finish(null, packet[0]);
    });
    // Connected UDP filters the reply to the isolated loopback server and port.
    socket.connect(port, '127.0.0.1', () => socket.send(request, error => { if (error) finish(error); }));
  });
}
let failures = 0;
let historyProxy;
try {
  const freeradius = executable('freeradius'), radclient = executable('radclient');
  const freeradUid = Number(command('/usr/bin/id', ['-u', 'freerad']).trim()), freeradGid = Number(command('/usr/bin/id', ['-g', 'freerad']).trim());
  env.PORT = String(await tcpPort()); env.INTERNAL_PORT = String(await tcpPort()); env.NETFLOW_PORT = String(await udpPort());
  const authPort = await udpPort(), acctPort = await udpPort();
  const mock = dgram.createSocket('udp4'); sockets.push(mock);
  await new Promise((resolve, reject) => { mock.once('error', reject); mock.bind(0, '127.0.0.1', resolve); });
  const mockPort = mock.address().port, coaPackets = [];
  mock.on('message', (packet, peer) => {
    if (peer.address !== '127.0.0.1' || packet.length < 20 || ![40, 43].includes(packet[0])) return;
    const unsigned = Buffer.from(packet); unsigned.fill(0, 4, 20);
    const expected = createHash('md5').update(unsigned).update(secret).digest();
    if (!timingSafeEqual(packet.subarray(4, 20), expected)) return;
    coaPackets.push(attributeValues(packet));
    const response = Buffer.alloc(20); response[0] = packet[0] === 40 ? 41 : 44; response[1] = packet[1]; response.writeUInt16BE(20, 2);
    createHash('md5').update(response.subarray(0, 4)).update(packet.subarray(4, 20)).update(secret).digest().copy(response, 4);
    mock.send(response, peer.port, peer.address);
  });
  const service = createService({ dbPath: env.DATABASE_PATH, encryptionKey: env.ENCRYPTION_KEY, timezone: env.TIMEZONE, adminEmail: env.ADMIN_EMAIL, adminPassword });
  const actor = service.login(env.ADMIN_EMAIL, adminPassword).actor;
  const plan = service.createPlan(actor, { name: 'Native protocol test', price_cents: 1950, currency: 'USD', cycle_days: 30, daily_quota_bytes: 1024, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000, international_kbps: 12000, fup_international_kbps: 1000 });
  service.createNas(actor, { name: 'Isolated loopback test', ip: '127.0.0.1', exporter_ip: '127.0.0.1', coa_port: mockPort, secret, rate_profile: 'dashboard-split' });
  const subscriber = service.createSubscriber(actor, { name: 'Native smoke test', username: 'native-smoke', password: pppPassword, plan_id: plan.id, framed_ip: '100.64.253.2' });
  const invoice = service.listInvoices(actor)[0]; service.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference: 'NATIVE-SMOKE-ONLY' });
  const suspended = service.createSubscriber(actor, { name: 'Native policy rejection test', username: 'native-suspended', password: pppPassword, plan_id: plan.id });
  const suspendedInvoice = service.listInvoices(actor).find(row=>row.subscriber_id===suspended.id&&row.status==='pending');
  service.recordPayment(actor,suspendedInvoice.id,{amount_cents:suspendedInvoice.amount_cents,reference:'NATIVE-SUSPENDED-ONLY'});service.updateSubscriber(actor,suspended.id,{status:'suspended'});
  service.createBypass(actor, { name: 'Test bypass subnet', cidr: '198.18.0.0/15' });
  const importedCases = [];
  if (catalogue) {
    const imported = service.importCatalogue(actor, catalogue);
    assert.equal(imported.created, catalogue.services.length);
    for (const importedPlan of imported.plans) {
      const username = `native-imported-${importedPlan.source_id}`;
      const importedSubscriber = service.createSubscriber(actor, { name: `Isolated imported service ${importedPlan.source_id}`, username, password: pppPassword, plan_id: importedPlan.id });
      const importedInvoice = service.listInvoices(actor).find(row => row.subscriber_id === importedSubscriber.id && row.status === 'pending');
      assert.equal(importedInvoice.currency, 'USD');
      assert.equal(importedInvoice.amount_cents, importedPlan.price_cents);
      service.recordPayment(actor, importedInvoice.id, { amount_cents: importedInvoice.amount_cents, reference: `NATIVE-IMPORT-${importedPlan.source_id}` });
      importedCases.push({ plan: importedPlan, subscriber: importedSubscriber, username });
    }
  }
  service.close();

  // Materialize symlinked configuration files so no later rewrite can follow
  // a copied link back into the production configuration tree.
  const config = join(temporary, 'freeradius'); cpSync(sourceConfig, config, { recursive: true, dereference: true });
  command(process.execPath, [join(project, 'scripts/render-radius.mjs'), config]);
  // The private callback proxy is a synthetic loopback failure seam. It never
  // receives authorize bodies, PPP passwords or shared NAS secrets.
  let historyMode='healthy',identityCallbackViolations=0;const identityCallbacks=[];
  historyProxy=http.createServer(async(req,res)=>{
    try{
      if(req.method!=='POST'||req.url!=='/internal/radius/post-auth'||req.headers.authorization!==`Bearer ${env.RADIUS_API_TOKEN}`){res.writeHead(403);return res.end();}
      let length=0;const chunks=[];for await(const chunk of req){length+=chunk.length;if(length>4096){res.writeHead(413);return res.end();}chunks.push(chunk);}
      const body=Buffer.concat(chunks).toString('utf8'),data=JSON.parse(body);
      if(Object.keys(data).sort().join(',')!=='auth_failure,calling_station_id_hex,nas_ip,reply_code,username_hex'||data.nas_ip!=='127.0.0.1'||typeof data.username_hex!=='string'||!/^(?:[a-f0-9]{2}){1,253}$/i.test(data.username_hex)||typeof data.calling_station_id_hex!=='string'||!/^(?:[a-f0-9]{2}){0,253}$/i.test(data.calling_station_id_hex)||!['Access-Accept','Access-Reject','Access-Challenge'].includes(data.reply_code)||!['unclassified','credential_mismatch'].includes(data.auth_failure)||(data.auth_failure==='credential_mismatch'&&data.reply_code!=='Access-Reject')||credentials.some(value=>body.includes(value))){identityCallbackViolations++;res.writeHead(400);return res.end();}
      identityCallbacks.push(data);if(identityCallbacks.length>1000)identityCallbacks.shift();
      if(historyMode==='error'){res.writeHead(500);return res.end();}
      if(historyMode==='timeout'){await delay(1000);res.writeHead(503);return res.end();}
      if(historyMode==='attributes'){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({'reply:Filter-Id':{op:':=',value:['injected-history-rate']}}));}
      const response=await fetch(`http://127.0.0.1:${env.INTERNAL_PORT}/internal/radius/post-auth`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${env.RADIUS_API_TOKEN}`},body,signal:AbortSignal.timeout(1000)});
      res.writeHead(response.status);res.end();
    }catch{if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise((resolveResult,reject)=>{historyProxy.once('error',reject);historyProxy.listen(0,'127.0.0.1',resolveResult);});
  const historyModule=join(config,'mods-enabled/nexus_auth_reply'),historyPort=historyProxy.address().port;
  writeFileSync(historyModule,readFileSync(historyModule,'utf8').replace(`http://127.0.0.1:${env.INTERNAL_PORT}/internal/radius/post-auth`,`http://127.0.0.1:${historyPort}/internal/radius/post-auth`));
  const siteFile = join(config, 'sites-enabled/nexus');
  writeFileSync(siteFile, readFileSync(siteFile, 'utf8').replaceAll('ipaddr = 0.0.0.0', 'ipaddr = 127.0.0.1').replace('port = 1812', `port = ${authPort}`).replace('port = 1813', `port = ${acctPort}`));
  for (const folder of ['run', 'log', 'log/radacct', 'lib']) mkdirSync(join(temporary, folder), { recursive: true, mode: 0o750 });
  let radiusConfig = readFileSync(join(config, 'radiusd.conf'), 'utf8');
  for (const [name, value] of Object.entries({ raddbdir: config, confdir: config, run_dir: join(temporary, 'run'), logdir: join(temporary, 'log'), radacctdir: join(temporary, 'log/radacct'), db_dir: join(temporary, 'lib'), pidfile: join(temporary, 'run/native-smoke.pid') })) radiusConfig = patchSetting(radiusConfig, name, value);
  writeFileSync(join(config, 'radiusd.conf'), radiusConfig);
  configurePermissions(config, 0, freeradGid);
  for (const folder of ['run', 'log', 'lib']) configurePermissions(join(temporary, folder), freeradUid, freeradGid);
  const secretFile = join(temporary, 'radclient.secret'); writeFileSync(secretFile, `${secret}\n`, { mode: 0o600 });

  const app = child(process.execPath, [join(project, 'src/server.mjs')]);
  const base = `http://127.0.0.1:${env.PORT}`;
  await waitUntil(async () => (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1000) })).ok, 'Temporary app failed to become healthy');
  command(freeradius, ['-C', '-l', 'stdout', '-d', config]);
  const radius = child(freeradius, ['-f', '-l', 'stdout', '-d', config]);
  await waitUntil(() => radius.process.exitCode === null && readFileSync('/proc/net/udp', 'utf8').toUpperCase().includes(`:${authPort.toString(16).toUpperCase().padStart(4, '0')}`), 'Temporary FreeRADIUS auth listener failed to start');
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'accel-radius' }, body: JSON.stringify({ email: env.ADMIN_EMAIL, password: adminPassword }) });
  assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async path => { const response = await fetch(`${base}/api/${path}`, { headers: { cookie } }); assert.equal(response.status, 200); return (await response.json()).data; };
  const patchPlan = async (id, data, expected = 200) => {
    const response = await fetch(`${base}/api/plans/${id}`, { method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json', 'x-requested-with': 'accel-radius' }, body: JSON.stringify(data) });
    const body = await response.json();
    assert.equal(response.status, expected, body.error ?? 'Unexpected service edit response');
    return body.data;
  };
  const radiusRequest = (kind, pairs, expectedCodes = [0]) => asyncCommand(radclient, ['-x', '-S', secretFile, '-r', '1', '-t', '3', `127.0.0.1:${kind === 'auth' ? authPort : acctPort}`, kind], `${pairs.join('\n')}\n\n`, expectedCodes);
  const common = ['User-Name = "native-smoke"', 'NAS-IP-Address = 127.0.0.1', 'Message-Authenticator = 0x00000000000000000000000000000000'];
  const pap = (password,{username='native-smoke',station='aa-bb-cc-dd-ee-11'}={}) => radiusRequest('auth', [...common.map(pair=>pair.startsWith('User-Name = ')?`User-Name = "${username}"`:pair),...(station===null?[]:[`Calling-Station-Id = "${station}"`]), `User-Password = "${password}"`], [0, 1]);
  const expectedNormal = rateAttributes({ rate_profile: 'dashboard-split', rate: '30000/10000', international_kbps: 12000 });
  const accepted = await pap(pppPassword); assert.match(accepted, /Received Access-Accept/);
  assert.ok(accepted.includes(expectedNormal['Mikrotik-Rate-Limit'])); assert.ok(accepted.includes(expectedNormal['Cisco-AVPair'])); assert.ok(!/Filter-Id\s*=/.test(accepted));
  console.log('PASS: actual FreeRADIUS PAP Access-Accept returns both installed-profile VSAs and all nine QoS groups.');
  assert.match(await pap('incorrect-test-password'), /Received Access-Reject/);
  console.log('PASS: actual FreeRADIUS rejects an incorrect PPP password.');
  const chap = await rawChapAccessRequest(authPort, 'native-smoke', pppPassword, secret, 'aabb.ccdd.ee22');
  assert.equal(chap, 2, 'Actual FreeRADIUS must accept the correctly encoded raw CHAP-MD5 request');
  console.log('PASS: actual FreeRADIUS CHAP-MD5 Access-Accept with authenticated raw UDP packets.');
  assert.equal(await rawChapAccessRequest(authPort,'native-smoke','incorrect-test-password',secret,'aabb.ccdd.ee22'),3,'Actual FreeRADIUS must reject a correctly encoded CHAP request with an incorrect password');
  const replyHistory=await api(`reference/users/${subscriber.id}/logs/authentication-replies`);
  assert.equal(replyHistory.total,4);assert.equal(replyHistory.items.filter(row=>row.reply_code==='Access-Accept').length,2);assert.equal(replyHistory.items.filter(row=>row.reply_code==='Access-Reject').length,2);assert.equal(replyHistory.items.every(row=>row.nas_ip==='127.0.0.1'&&row.username==='native-smoke'),true);assert.equal(replyHistory.retention_days,30);
  console.log('PASS: actual terminal FreeRADIUS post-auth callback records exact PAP/CHAP Accept and Reject facts without inferring PPP sessions.');
  assert.equal(identityCallbackViolations,0);assert.equal(identityCallbacks.length,4);
  assert.deepEqual(identityCallbacks.map(row=>Buffer.from(row.calling_station_id_hex,'hex').toString()),['aa-bb-cc-dd-ee-11','aa-bb-cc-dd-ee-11','aabb.ccdd.ee22','aabb.ccdd.ee22']);
  assert.deepEqual(identityCallbacks.map(row=>row.auth_failure),['unclassified','credential_mismatch','unclassified','credential_mismatch'],'Only actual module password comparison failures may receive the fixed mismatch reason');
  let identityLog;
  await waitUntil(async()=>{identityLog=await api('reference/radius-logs?category=authentication&user=native-smoke&page_size=100');return identityLog.items.filter(row=>row.type==='reply').length===4;},'Actual authentication identity observations did not reach the operational log');
  assert.deepEqual(identityLog.items.filter(row=>row.type==='reply').map(row=>row.mac_address).sort(),['AA:BB:CC:DD:EE:11','AA:BB:CC:DD:EE:11','AA:BB:CC:DD:EE:22','AA:BB:CC:DD:EE:22']);
  assert.equal(identityLog.items.filter(row=>row.type==='reply').every(row=>row.username==='native-smoke'),true);
  const mismatches=identityLog.items.filter(row=>row.type==='reply'&&row.code==='AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH');assert.equal(mismatches.length,2);assert.equal(mismatches.every(row=>row.details?.reason==='credential_mismatch'&&row.outcome==='rejected'),true);
  assert.equal(identityLog.items.filter(row=>row.type==='reply'&&row.code==='AUTH_ACCESS_ACCEPT').every(row=>row.details?.reason!=='credential_mismatch'),true);
  console.log('PASS: actual PAP/CHAP terminal callbacks select only username and NAS-reported MAC identity fields, with normalized MACs in the admin log.');
  console.log('PASS: actual PAP and CHAP wrong-password rejections produce a fixed password-verification reason without transporting failure text or credentials.');
  for(const mode of['error','timeout','attributes']){
    historyMode=mode;const healthy=await pap(pppPassword);assert.match(healthy,/Received Access-Accept/,`Logger ${mode} must preserve valid PAP Access-Accept`);assert.ok(healthy.includes(expectedNormal['Mikrotik-Rate-Limit']));assert.ok(!healthy.includes('injected-history-rate'));assert.match(await pap('incorrect-test-password'),/Received Access-Reject/,`Logger ${mode} must preserve invalid PAP Access-Reject`);
  }
  assert.equal((await api(`reference/users/${subscriber.id}/logs/authentication-replies`)).total,4);historyMode='healthy';
  console.log('PASS: post-auth HTTP500, timeout and unexpected response attributes cannot reject valid PPP, accept invalid PPP or alter the policy reply.');
  assert.match(await pap(pppPassword,{station:null}),/Received Access-Accept/);
  assert.equal(await rawChapAccessRequest(authPort,'native-smoke',pppPassword,secret,'not-a-mac'),2);
  await waitUntil(async()=>{identityLog=await api('reference/radius-logs?category=authentication&user=native-smoke&page_size=100');return identityLog.items.filter(row=>row.type==='reply').length===6;},'Missing or invalid station identifiers lost a valid terminal authentication observation');
  assert.equal(identityLog.items.filter(row=>row.type==='reply'&&row.mac_address===null).length,2);
  assert.equal(identityCallbacks.slice(-2).every(row=>row.reply_code==='Access-Accept'&&row.auth_failure==='unclassified'),true);
  const unknownAttempt='native-unknown-'+randomBytes(6).toString('hex');
  assert.match(await pap(pppPassword,{username:unknownAttempt,station:'aa-bb-cc-dd-ee-33'}),/Received Access-Reject/);
  await waitUntil(async()=>{identityLog=await api('reference/radius-logs?category=authentication&user='+encodeURIComponent(unknownAttempt)+'&page_size=100');return identityLog.items.some(row=>row.type==='reply');},'An actual unknown username rejection did not reach the operational log');
  const unknownReply=identityLog.items.find(row=>row.type==='reply');assert.equal(unknownReply.username,unknownAttempt);assert.equal(unknownReply.user_id,null);assert.equal(unknownReply.code,'AUTH_ACCESS_REJECT');assert.notEqual(unknownReply.details?.reason,'credential_mismatch');assert.equal(unknownReply.mac_address,'AA:BB:CC:DD:EE:33');assert.equal(identityCallbacks.at(-1).auth_failure,'unclassified');
  assert.match(await pap(pppPassword,{username:'native-suspended',station:'aa-bb-cc-dd-ee-44'}),/Received Access-Reject/);
  await waitUntil(async()=>{identityLog=await api('reference/radius-logs?category=authentication&user=native-suspended&page_size=100');return identityLog.items.some(row=>row.type==='reply');},'An actual suspended-user policy rejection did not reach the operational log');
  const policyReply=identityLog.items.find(row=>row.type==='reply');assert.equal(policyReply.code,'AUTH_ACCESS_REJECT');assert.notEqual(policyReply.details?.reason,'credential_mismatch');assert.equal(identityCallbacks.at(-1).auth_failure,'unclassified');assert.equal(identityCallbackViolations,0);
  console.log('PASS: actual unknown-user rejection records the attempted name and supplied MAC; missing or non-MAC station values remain empty without changing authentication.');
  console.log('PASS: actual unknown-user and suspended-user policy rejections remain unclassified rather than being labeled password failures.');
  const now = Math.floor(Date.now() / 1000);
  const accounting = (id, status, elapsed, event, extra = []) => radiusRequest('acct', [...common, `Acct-Session-Id = "${id}"`, `Acct-Status-Type = ${status}`, 'Framed-IP-Address = 100.64.253.2', `Acct-Session-Time = ${elapsed}`, `Event-Timestamp = ${event}`, ...extra]);
  for (const [status, elapsed, event, extra] of [['Start', 0, now - 120, []], ['Interim-Update', 60, now - 60, ['Acct-Input-Octets = 91', 'Acct-Input-Gigawords = 1', 'Acct-Output-Octets = 123', 'Acct-Output-Gigawords = 2']], ['Stop', 90, now - 30, ['Acct-Input-Octets = 102', 'Acct-Input-Gigawords = 1', 'Acct-Output-Octets = 135', 'Acct-Output-Gigawords = 2']]]) assert.match(await accounting('native-accounting-test', status, elapsed, event, extra), /Received Accounting-Response/);
  const sessions = await api('sessions'), stopped = sessions.find(s => s.session_id === 'native-accounting-test');
  assert.equal(stopped.input_bytes, 4294967398); assert.equal(stopped.output_bytes, 8589934727); assert.ok(stopped.ended_at);
  assert.equal((await api('subscribers')).find(s => s.id === subscriber.id).used_bytes, 0);
  console.log('PASS: actual RADIUS Start, Interim and Stop preserve 64-bit accounting counters without charging NetFlow quota.');
  assert.match(await accounting('native-flow-test', 'Start', 0, now - 60), /Received Accounting-Response/);
  const sender = dgram.createSocket('udp4'); sockets.push(sender); await new Promise(resolve => sender.bind(0, '127.0.0.1', resolve));
  const chargedPacket = v5Packet('1.1.1.1', 2048, 1), bypassPacket = v5Packet('198.18.0.2', 4096, 2);
  const send = packet => new Promise((resolve, reject) => sender.send(packet, Number(env.NETFLOW_PORT), '127.0.0.1', error => error ? reject(error) : resolve()));
  await send(chargedPacket); await send(bypassPacket);
  await waitUntil(async () => { const row = (await api('subscribers')).find(s => s.id === subscriber.id); return row.used_bytes === 2048 && row.bypass_bytes === 4096 && row.fup; }, 'Temporary collector did not apply chargeable and bypass flows');
  await send(chargedPacket); await delay(200);
  assert.equal((await api('subscribers')).find(s => s.id === subscriber.id).used_bytes, 2048);
  console.log('PASS: real UDP NetFlow v5 triggers daily FUP, excludes bypass subnet and ignores duplicate export packets.');
  const expectedFup = rateAttributes({ rate_profile: 'dashboard-split', rate: '4000/2000', international_kbps: 1000 }), throttled = await pap(pppPassword);
  assert.match(throttled, /Received Access-Accept/); assert.ok(throttled.includes(expectedFup['Mikrotik-Rate-Limit'])); assert.ok(throttled.includes(expectedFup['Cisco-AVPair']));
  console.log('PASS: post-quota RADIUS authentication returns FUP local/international speeds with all nine QoS groups.');
  await waitUntil(() => coaPackets.some(p => p?.['14988/8'] === expectedFup['Mikrotik-Rate-Limit'] && p?.['9/1'] === expectedFup['Cisco-AVPair']), 'Temporary mock NAS did not receive the live FUP CoA', 18000);
  console.log('PASS: active-session FUP CoA reached only the authenticated loopback mock NAS.');
  if (importedCases.length) {
    const fixture = createService({ dbPath: env.DATABASE_PATH, encryptionKey: env.ENCRYPTION_KEY, timezone: env.TIMEZONE, adminEmail: env.ADMIN_EMAIL, adminPassword });
    try {
      let checked = 0;
      const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: env.TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
      for (const example of importedCases) {
        for (const stage of [example.plan.service_settings.base, ...example.plan.service_settings.daily_fup]) {
          const day = dayFormatter.format(new Date());
          fixture.db.prepare('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,0) ON CONFLICT(subscriber_id,day) DO UPDATE SET chargeable_bytes=excluded.chargeable_bytes,bypass_bytes=0').run(example.subscriber.id, day, stage.threshold_bytes);
          const output = await radiusRequest('auth', [`User-Name = "${example.username}"`, 'NAS-IP-Address = 127.0.0.1', 'Message-Authenticator = 0x00000000000000000000000000000000', `User-Password = "${pppPassword}"`]);
          assert.match(output, /Received Access-Accept/);
          const cisco = [...output.matchAll(/^\s*Cisco-AVPair = "([^"\r\n]*)"\s*$/gm)].map(match => match[1]);
          const expectedCisco = stage.coa_attributes.filter(a => a.name === 'Cisco-AVPair').map(a => a.value);
          assert.deepEqual(cisco, expectedCisco, `Service ${example.plan.source_id} level ${stage.level} must preserve every ordered Cisco VSA`);
          const expectedMikrotik = stage.coa_attributes.find(a => a.name === 'Mikrotik-Rate-Limit').value;
          assert.ok(output.includes(`Mikrotik-Rate-Limit = "${expectedMikrotik}"`));
          assert.ok(!/Filter-Id\s*=/.test(output));
          if (stage.framed_pool) assert.ok(output.includes(`Framed-Pool = "${stage.framed_pool}"`));
          if (stage.dns_primary) assert.ok(output.includes(`MS-Primary-DNS-Server = ${stage.dns_primary}`));
          if (stage.dns_secondary) assert.ok(output.includes(`MS-Secondary-DNS-Server = ${stage.dns_secondary}`));
          const expectedAddressList = stage.reply_attributes.find(a => a.name === 'Mikrotik-Address-List');
          if (expectedAddressList) assert.ok(output.includes(`Mikrotik-Address-List = "${expectedAddressList.value}"`));
          else assert.ok(!/Mikrotik-Address-List\s*=/.test(output));
          checked++;
        }
      }
      console.log(`PASS: all ${importedCases.length} imported services and ${checked} base/FUP policies passed actual FreeRADIUS PAP with ordered Cisco VSAs, unlimited upload, spaced pools and inherited DNS.`);
      // Exercise the same optimistic HTTP edit used by the dashboard. Only the
      // isolated fixture is modified; no production service is saved for testing.
      const example = importedCases[0];
      const original = (await api('plans')).find(row => row.id === example.plan.id);
      const beforeInvoices = (await api('invoices')).filter(row => row.subscriber_id === example.subscriber.id);
      const day = dayFormatter.format(new Date());
      fixture.db.prepare('UPDATE daily_usage SET chargeable_bytes=0 WHERE subscriber_id=? AND day=?').run(example.subscriber.id, day);
      const importedAuth = () => radiusRequest('auth', [`User-Name = "${example.username}"`, 'NAS-IP-Address = 127.0.0.1', 'Message-Authenticator = 0x00000000000000000000000000000000', `User-Password = "${pppPassword}"`]);
      const checkEditedReply = async (stage) => {
        const output = await importedAuth(); assert.match(output, /Received Access-Accept/);
        assert.deepEqual([...output.matchAll(/^\s*Cisco-AVPair = "([^"\r\n]*)"\s*$/gm)].map(match => match[1]), stage.coa_attributes.filter(a => a.name === 'Cisco-AVPair').map(a => a.value));
        assert.ok(output.includes(`Mikrotik-Rate-Limit = "${stage.coa_attributes.find(a => a.name === 'Mikrotik-Rate-Limit').value}"`));
        if (stage.framed_pool) assert.ok(output.includes(`Framed-Pool = "${stage.framed_pool}"`));
        if (stage.dns_primary) assert.ok(output.includes(`MS-Primary-DNS-Server = ${stage.dns_primary}`));
        if (stage.dns_secondary) assert.ok(output.includes(`MS-Secondary-DNS-Server = ${stage.dns_secondary}`));
      };
      assert.match(await radiusRequest('acct', [`User-Name = "${example.username}"`, 'NAS-IP-Address = 127.0.0.1', 'Message-Authenticator = 0x00000000000000000000000000000000', 'Acct-Session-Id = "native-service-edit"', 'Acct-Status-Type = Start', 'Framed-IP-Address = 100.64.253.9', 'Acct-Session-Time = 0']), /Received Accounting-Response/);
      const settings = structuredClone(original.service_settings);
      settings.base.download_kbps += 64;
      const flowAttribute = settings.base.custom.find(a => a.value.startsWith('QOS-FLOW;'));
      assert.ok(flowAttribute, 'The imported fixture must include per-flow limits');
      const originalFlowValue = flowAttribute.value;
      flowAttribute.value = flowAttribute.value.replace(/(;Real=)\d+k/, (_, prefix) => `${prefix}1700k`);
      assert.notEqual(flowAttribute.value, originalFlowValue, 'The native edit must change an ordered Cisco attribute');
      settings.daily_fup[0].threshold_mb += 1;
      settings.billing.count = 2;
      const edited = await patchPlan(original.id, { name: `${original.name} edited`, price_cents: original.price_cents + 100, currency: 'USD', edit_revision: original.edit_revision, service_settings: settings });
      assert.equal(edited.edit_revision, original.edit_revision + 1); assert.equal(edited.local_override, true);
      assert.deepEqual(edited.service_settings.source_snapshot, original.service_settings.source_snapshot);
      assert.equal(edited.service_settings.daily_fup[0].threshold_bytes, settings.daily_fup[0].threshold_mb * settings.quota.bytes_per_mb);
      await checkEditedReply(edited.service_settings.base);
      await waitUntil(() => coaPackets.some(p => p?.code === 43 && p.username === example.username && p['14988/8'] === `0k/${settings.base.download_kbps}k` && JSON.stringify(p.cisco) === JSON.stringify(edited.service_settings.base.coa_attributes.filter(a => a.name === 'Cisco-AVPair').map(a => a.value))), 'Edited service policy did not reach the authenticated mock NAS by CoA', 18000);
      assert.deepEqual((await api('invoices')).filter(row => row.subscriber_id === example.subscriber.id), beforeInvoices);
      const invalid = structuredClone(edited.service_settings); invalid.base.dns_primary = 'invalid-dns';
      await patchPlan(edited.id, { edit_revision: edited.edit_revision, service_settings: invalid }, 400);
      await patchPlan(edited.id, { edit_revision: original.edit_revision, service_settings: settings }, 409);
      const listedAfterRejectedSaves = (await api('plans')).find(row => row.id === edited.id);
      assert.deepEqual(listedAfterRejectedSaves, { ...edited, effective_currency: edited.currency, effective_price_cents: edited.price_cents, reseller_enabled: true }, 'The admin catalogue must preserve the complete edited service plus its explicit global sales projection after rejected saves');
      const storedAfterRejectedSaves = fixture.db.prepare('SELECT * FROM plans WHERE id=?').get(edited.id);
      const persistedService = { ...storedAfterRejectedSaves, local_override: Boolean(storedAfterRejectedSaves.local_override), service_settings: JSON.parse(storedAfterRejectedSaves.service_settings_json) };
      delete persistedService.service_settings_json;
      assert.deepEqual(persistedService, edited, 'Rejected validation and stale-revision saves must leave every persisted service field, revision and provenance unchanged');
      fixture.db.prepare('UPDATE daily_usage SET chargeable_bytes=? WHERE subscriber_id=? AND day=?').run(edited.service_settings.daily_fup[0].threshold_bytes, example.subscriber.id, day);
      await checkEditedReply(edited.service_settings.daily_fup[0]);
      const networkSettings = structuredClone(edited.service_settings);
      networkSettings.base.framed_pool = 'Native edited pool'; networkSettings.base.dns_primary = '192.0.2.53'; networkSettings.base.dns_secondary = '192.0.2.54';
      const networkEdited = await patchPlan(edited.id, { edit_revision: edited.edit_revision, service_settings: networkSettings });
      await waitUntil(() => coaPackets.some(p => p?.code === 40 && p.username === example.username), 'Changed network defaults did not request a reconnect through the mock NAS', 18000);
      fixture.db.prepare('UPDATE daily_usage SET chargeable_bytes=0 WHERE subscriber_id=? AND day=?').run(example.subscriber.id, day);
      await checkEditedReply(networkEdited.service_settings.base);
      console.log('PASS: HTTP service editing persists validated policy, updates real RADIUS base/FUP replies and authenticated CoA, reconnects for changed pools/DNS, preserves invoice/source snapshots, and rejects invalid or stale saves.');
    } finally { fixture.close(); }
  }
  console.log('Native smoke checks passed. Production database, listeners and accel-ppp configuration were untouched.');
} catch (error) {
  failures = 1; console.error(`FAIL: ${redact(error.stack ?? error.message)}`);
  for (let i = 0; i < processes.length; i++) if (processes[i].logs) console.error(`Temporary process ${i + 1} log:\n${redact(processes[i].logs)}`);
} finally {
  if(historyProxy){historyProxy.closeAllConnections();historyProxy.close();}
  for (const socket of sockets) { try { socket.close(); } catch {} }
  for (const item of processes.reverse()) if (item.process.exitCode === null) item.process.kill('SIGTERM');
  await Promise.all(processes.map(async item => {
    if (item.process.exitCode !== null) return;
    await Promise.race([new Promise(resolve => item.process.once('exit', resolve)), delay(5000)]);
    if (item.process.exitCode === null) { item.process.kill('SIGKILL'); await new Promise(resolve => item.process.once('exit', resolve)); }
  }));
  if (temporary.startsWith(join(tmpdir(), 'accel-radius-smoke-')) && temporary !== tmpdir() + sep) rmSync(temporary, { recursive: true, force: true });
}
process.exitCode = failures;
