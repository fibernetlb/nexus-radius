#!/usr/bin/env node
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { constants, readFileSync, writeFileSync, mkdirSync, mkdtempSync, statSync, lstatSync, existsSync, readdirSync, renameSync, rmSync, cpSync, chmodSync, chownSync, realpathSync } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import https from 'node:https';
import { MAX_ARCHIVE_BYTES, sha256, githubDownloadUrl, githubHeaders, repositoryName, releaseVersion, compareVersions, parseChecksum, releaseAssets, inspectArchive, extractArchive, copyRadiusTree, sourceSwitcher, sandboxArguments, updateTransaction } from './core.mjs';

const CONFIG = '/etc/accel-radius/update.json', ENVIRONMENT = '/etc/accel-radius/environment';
const TARGET = '/opt/accel-radius', STATE = '/var/lib/accel-radius-updates', BACKUPS = '/var/backups/accel-radius';
const NODE = '/usr/local/bin/accel-radius-node', LOCK = '/run/lock/accel-radius-update.lock';
const TOKEN = '/etc/accel-radius/github-token';
const SERVICES = ['nexus-freeradius', 'nexus-radius'];
const LIBRARY_FILES = ['accel-radius-update.mjs', 'core.mjs', 'probe-release.mjs', 'update-broker.py', 'nas-sync.py', 'system-control.py', 'radius-logs.py'];
const UNIT_FILES = ['nexus-radius-update.service', 'nexus-radius-update.timer', 'nexus-radius-update-broker.service', 'nexus-radius-update-worker.service'];

function command(executable, args, { cwd, timeout = 120000, quiet = false, env } = {}) {
  const result = spawnSync(executable, args, { cwd, env: env || process.env, encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${basename(executable)} failed (${result.status ?? result.error?.code}): ${(result.stderr || result.stdout || result.error?.message || '').slice(-6000)}`);
  if (!quiet && result.stdout.trim()) console.log(result.stdout.trim());
  return result.stdout;
}
function protectedFile(path, maximum = 65536) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022) || info.size > maximum) throw new Error(`A root-owned, non-writable configuration file is required: ${path}`);
  return readFileSync(path, 'utf8');
}
function jsonFile(path, fallback) { return existsSync(path) ? JSON.parse(protectedFile(path)) : fallback; }
function writeJson(path, value) {
  const temporary = path + `.new-${process.pid}`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); renameSync(temporary, path);
}
function phase(stage) {
  const id = process.env.NEXUS_UPDATE_JOB_ID;
  if (id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) writeJson(join(STATE, 'dashboard-progress.json'), { id, stage });
}
function refreshUpdateTools(config) {
  const source = join(TARGET, 'deploy/update');
  const files = [...LIBRARY_FILES.map(name => [name, `/usr/local/lib/accel-radius-updater/${name}`, 0o644]), ...UNIT_FILES.map(name => [name, `/etc/systemd/system/${name}`, 0o644]), ['accel-radius-update', '/usr/local/sbin/accel-radius-update', 0o755], ['../accel-radius-sync', '/usr/local/sbin/accel-radius-sync', 0o755]];
  const prepared = [];
  try {
    // Validate the complete fixed manifest before replacing any trusted helper.
    for (const [name, destination, mode] of files) {
      const path = join(source, name), info = lstatSync(path), parent = lstatSync(dirname(destination));
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== 0 || info.mode & 0o022 || info.size > 2 * 1024 * 1024 || !parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== 0 || parent.mode & 0o022) throw new Error('The verified update tool manifest has unsafe files or destinations.');
      if (existsSync(destination)) { const old = lstatSync(destination); if (!old.isFile() || old.isSymbolicLink() || old.uid !== 0 || old.mode & 0o022) throw new Error('An installed update helper is not trusted.'); }
      prepared.push({ destination, mode, data: readFileSync(path) });
    }
    for (const { destination, mode, data } of prepared) {
      const temporary = `${destination}.update-${process.pid}`;
      try { writeFileSync(temporary, data, { flag: 'wx', mode }); chmodSync(temporary, mode); chownSync(temporary, 0, 0); renameSync(temporary, destination); }
      finally { rmSync(temporary, { force: true }); }
    }
    command('/usr/bin/systemctl', ['daemon-reload'], { quiet: true });
    command('/usr/bin/systemctl', ['enable', 'nexus-radius-update-broker.service'], { quiet: true });
    command('/usr/bin/systemctl', config.mode === 'check' ? ['enable', '--now', 'nexus-radius-update.timer'] : ['disable', '--now', 'nexus-radius-update.timer'], { quiet: true });
    // The active worker is a separate unit and must never be restarted here.
    command('/usr/bin/systemctl', ['restart', 'nexus-radius-update-broker.service'], { quiet: true });
  } catch (error) { throw new Error('The application is installed, but update-tool refresh requires operator review.', { cause: error }); }
}
function readConfig() {
  const config = JSON.parse(protectedFile(CONFIG));
  if (config.schema !== 1 || !['manual', 'check'].includes(config.mode)) throw new Error('Unsupported updater configuration. Automatic installation is disabled; use manual or check mode.');
  if (!config.repository) throw new Error('GitHub updates are not configured. Run: sudo accel-radius-update configure OWNER/REPOSITORY --mode check');
  repositoryName(config.repository);
  if (existsSync(TOKEN)) {
    const token = protectedFile(TOKEN, 4096).trim();
    if (lstatSync(TOKEN).mode & 0o077 || !/^[A-Za-z0-9_]{20,255}$/.test(token)) throw new Error('The optional GitHub token file must be root-only (0600) and contain one valid token.');
    config.token = token;
  }
  return config;
}
function stateDirectory() { mkdirSync(STATE, { recursive: true, mode: 0o700 }); chmodSync(STATE, 0o700); }
async function download(url, maximum, options = {}, redirects = 0) {
  const target = githubDownloadUrl(url);
  if (redirects > 5) throw new Error('The update download exceeded the GitHub redirect limit.');
  return await new Promise((accept, reject) => {
    let timer, request, finished = false;
    const done = (error, value) => { if (finished) return; finished = true; clearTimeout(timer); error ? reject(error) : accept(value); };
    request = https.get(target, { headers: githubHeaders(target, options) }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume(); clearTimeout(timer);
        if (!response.headers.location) return done(new Error('Missing GitHub redirect target.'));
        download(new URL(response.headers.location, target).href, maximum, options, redirects + 1).then(value => done(null, value), error => done(error)); return;
      }
      if (response.statusCode !== 200) { response.resume(); return done(new Error(`GitHub returned HTTP ${response.statusCode}.`)); }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maximum) { response.destroy(); return done(new Error('Update download exceeds the size limit.')); }
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > maximum) { response.destroy(); done(new Error('Update download exceeds the size limit.')); } else chunks.push(chunk); });
      response.on('end', () => done(null, Buffer.concat(chunks)));
      response.on('aborted', () => done(new Error('Update download was interrupted.'))); response.on('error', error => done(error));
    });
    request.on('error', error => done(error)); timer = setTimeout(() => request.destroy(new Error('Update download exceeded 90 seconds.')), 90000);
  });
}
async function latest(config, tag) {
  const endpoint = tag ? `tags/${encodeURIComponent(tag)}` : 'latest'; if (tag) releaseVersion(tag);
  const data = await download(`https://api.github.com/repos/${config.repository}/releases/${endpoint}`, 1048576, { token: config.token });
  const release = JSON.parse(data), assets = releaseAssets(release, config.repository);
  if (tag && release.tag_name !== tag) throw new Error('GitHub returned a different release tag.');
  return { release, assets };
}
function installedVersion() {
  const installed = jsonFile(join(STATE, 'installed.json'), null), pkg = JSON.parse(readFileSync(join(TARGET, 'package.json'), 'utf8'));
  releaseVersion(pkg.version);
  if (installed && compareVersions(installed.version, pkg.version) !== 0) throw new Error('Installed source and updater release state disagree. Review the last deployment before updating.');
  return { version: pkg.version, installed };
}
async function check(config, tag) {
  const info = await latest(config, tag), current = installedVersion(), available = compareVersions(info.release.tag_name, current.version) > 0;
  const status = { checked_at: new Date().toISOString(), repository: config.repository, current_version: current.version, release: info.release.tag_name, available, mode: config.mode };
  writeJson(join(STATE, 'status.json'), status);
  console.log(available ? `Update available: ${current.version} → ${info.release.tag_name}. Install with: sudo accel-radius-update apply` : `No newer stable release. Installed: ${current.version}; latest: ${info.release.tag_name}.`);
  return { ...info, current, available };
}
function stageRelease(entries, tag) {
  phase('testing');
  const directory = mkdtempSync('/opt/.accel-radius-stage-'); chmodSync(directory, 0o755);
  try {
    extractArchive(entries, directory);
    for (const path of ['src/server.mjs', 'src/db.mjs', 'public/app.js', 'scripts/check.mjs', 'scripts/backup.mjs', 'scripts/render-radius.mjs', 'package.json', ...LIBRARY_FILES.map(name => `deploy/update/${name}`), ...UNIT_FILES.map(name => `deploy/update/${name}`), 'deploy/accel-radius-sync', 'deploy/update/accel-radius-update', 'deploy/update/broker-contract.test.mjs', 'deploy/update/broker.test.py', 'deploy/update/system-control.test.py', 'deploy/update/radius-logs.test.py']) if (!existsSync(join(directory, path)) || !lstatSync(join(directory, path)).isFile()) throw new Error(`The update is missing ${path}.`);
    for (const name of [...LIBRARY_FILES, ...UNIT_FILES, 'accel-radius-update']) {
      const info = lstatSync(join(directory, 'deploy/update', name));
      if (!info.isFile() || info.isSymbolicLink() || info.size === 0 || info.size > 2 * 1024 * 1024 || (info.mode & 0o444) !== 0o444) throw new Error(`The update helper ${name} is not a readable regular file of the expected size.`);
    }
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    if (pkg.name !== 'nexus-radius' || pkg.type !== 'module' || compareVersions(pkg.version, tag) !== 0 || Object.keys(pkg.dependencies || {}).length) throw new Error('The release package identity, version or dependency model is unsupported.');
    const tests = readdirSync(join(directory, 'tests')).filter(name => name.endsWith('.test.mjs')).sort();
    if (!tests.length) throw new Error('A release must contain its regression tests.');
    let validation = 0;
    const validate = args => command('/usr/bin/systemd-run', sandboxArguments({ unit: `nexus-radius-validate-${process.pid}-${Date.now()}-${++validation}`, source: directory, node: NODE, args }), { cwd: directory, timeout: 615000, quiet: true });
    validate(['scripts/check.mjs']);
    validate(['--test', ...tests.map(name => `tests/${name}`)]);
    validate(['--test', 'deploy/update/core.test.mjs']);
    validate(['--test', 'deploy/update/broker-contract.test.mjs']);
    return directory;
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
}
// Called under the updater lock only after successful startup or by the daily check.
function snapshotIdentity(file){
  const st=lstatSync(file,{bigint:true});
  return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':');
}
function verifyCopy(path,file,safe){
  const marker=join(path,'.verified-sqlite-v1.json'),identity=snapshotIdentity(file);
  if(existsSync(marker)){
    safe(marker);
    const proof=JSON.parse(readFileSync(marker,'utf8'));
    const age=Date.now()-proof.checked;
    if(proof.identity===identity&&age>=0&&age<7*86400000)return identity;
  }
  // Immutable is restricted to detached snapshots without a live WAL.
  const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true,allowExtension:false});
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-32768');
    if(db.prepare('PRAGMA quick_check(1)').get().quick_check!=='ok')throw Error('Snapshot check failed');
    db.prepare('SELECT 1 FROM subscribers LIMIT 1').get();
  }finally{db.close();}
  if(identity!==snapshotIdentity(file))throw Error('Snapshot changed during verification');
  writeJson(marker,{identity,checked:Date.now()});
  return identity;
}

export function rotateUpdateBackups(root, repository, installed, uid = 0, commit=fn=>fn()) {
  const safe = (path, dir=false) => {
    const st=lstatSync(path);
    if ((dir ? !st.isDirectory() : !st.isFile()) || st.uid!==uid || (process.platform!=='win32' && (st.mode & 0o022)) ||
        (!dir && (!st.size || st.nlink!==1)) || realpathSync(path)!==resolve(path)) throw Error('Unsafe recovery path');
    return st;
  };
  safe(root,true);
  const copies=[];
  for(const name of readdirSync(root)){
    if(!/^github-update-[A-Za-z0-9]{6}$/.test(name))continue;
    const path=join(root,name);
    try {
      const st=safe(path,true);
      if(process.platform!=='win32' && st.mode&0o077)continue;
      // Only superseded health timeouts qualify. Other recovery failures stay protected.
      const marker=join(path,'public-startup-error.json');
      if(existsSync(marker)){
        safe(marker);
        if(path===installed || JSON.parse(readFileSync(marker,'utf8')).error!=='Updated services did not become healthy: Health request timed out.')continue;
      }
      const manifest=join(path,'release.json');
      safe(manifest);
      const meta=JSON.parse(readFileSync(manifest,'utf8'));
      const date=Date.parse(meta.created_at);
      if(meta.repository!==repository || !Number.isFinite(date) || !/^[a-f0-9]{64}$/.test(meta.sha256))continue;
      copies.push({path,date,meta});
    } catch { continue; }
  }
  copies.sort((a,b)=>b.date-a.date);
  if(copies.length<=3)return 0;
  const keep=copies.slice(0,3),identities=new Map();
  if(keep[0].path!==installed)throw Error('Installed recovery path outside retention set');
  for(const {path,meta} of keep){
    for(const file of ['source/package.json','source/src/server.mjs','freeradius/radiusd.conf','nexus.sqlite'])safe(join(path,file));
    if(JSON.parse(readFileSync(join(path,'source/package.json'),'utf8')).version!==meta.from)throw Error('Backup source version mismatch');
    const file=join(path,'nexus.sqlite');
    if(['-wal','-journal','-shm'].some(ext=>existsSync(file+ext) && (lstatSync(file+ext).isSymbolicLink() || (ext!=='-shm' && lstatSync(file+ext).size))))throw Error('Snapshot has sidecars');
    identities.set(file,verifyCopy(path,file,safe));
  }
  return commit(()=>{
    for(const [file,identity] of identities){
      safe(file);
      if(snapshotIdentity(file)!==identity||['-wal','-journal'].some(ext=>existsSync(file+ext)&&lstatSync(file+ext).size))throw Error('Recovery copy changed');
    }
    for(const {path} of copies.slice(3)){
      safe(path,true);
      rmSync(path,{recursive:true});
    }
    return copies.length-3;
  });
}

export function verificationArgs(){
  return ['--quiet','--collect','--unit=nexus-radius-verify-backups','--on-active=90s',
    '--timer-property=RemainAfterElapse=no','--property=Nice=19','--property=IOSchedulingClass=idle',
    '--property=CPUQuota=50%','--property=IOReadBandwidthMax=/var/backups/accel-radius 32M',
    '--property=IOWeight=10','--property=RuntimeMaxSec=4h','--property=NoNewPrivileges=yes',
    '--property=ProtectSystem=strict','--property=ProtectHome=yes','--property=PrivateTmp=yes',
    '--property=ReadWritePaths=/var/backups/accel-radius /run/lock',
    '--property=InaccessiblePaths=-/var/lib/accel-radius','--property=RestrictAddressFamilies=AF_UNIX',
    NODE,'/usr/local/lib/accel-radius-updater/accel-radius-update.mjs','verify-rotation'];
}
function scheduleVerification(){
  try{command('/usr/bin/systemd-run',verificationArgs(),{timeout:15000,quiet:true});}
  catch{console.error('Could not schedule backup verification or it is already pending. Keeping all backups.');}
}
function pruneAfterSuccess(config){
  try{
    const installed=jsonFile(join(STATE,'installed.json'),null);
    if(!installed?.backup || installed.health || installed.repository!==config.repository)return;
    // Long read-only verification must never hold the dashboard update lock.
    const removed=rotateUpdateBackups(BACKUPS,config.repository,installed.backup,0,remove=>{
      mkdirSync(LOCK,{mode:0o700});
      try{
        const latest=jsonFile(join(STATE,'installed.json'),null);
        if(latest?.health||latest?.backup!==installed.backup||latest?.repository!==config.repository)return 0;
        return remove();
      }finally{rmSync(LOCK,{recursive:true,force:true});}
    });
    if(removed)console.log('Removed '+removed+' older update backups after verifying three recovery copies.');
  }catch(error){console.error('Backup rotation stopped: '+error.message);}
}
async function snapshotDatabase(path, destination) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { await sqliteBackup(db, destination, {rate:2048}); chmodSync(destination, 0o600); } finally { db.close(); }
}
function makeReadableCopy(path) {
  const info = lstatSync(path); if (info.isSymbolicLink()) return;
  if (info.isDirectory()) { chmodSync(path, 0o755); for (const name of readdirSync(path)) makeReadableCopy(join(path, name)); }
  else if (info.isFile()) chmodSync(path, 0o644);
  else throw new Error('Unsupported candidate seed file.');
}
function candidateProbation(staged, backupDirectory, env) {
  const seedBase = '/var/lib/nexus-radius-update-seeds'; mkdirSync(seedBase, { recursive: true, mode: 0o700 }); chmodSync(seedBase, 0o700);
  const seed = mkdtempSync(join(seedBase, 'seed-'));
  const stateName = `nexus-radius-probe-${process.pid}-${Date.now()}`, alias = `/var/lib/${stateName}`;
  try {
    cpSync(join(backupDirectory, 'nexus.sqlite'), join(seed, 'nexus.sqlite'), {mode:constants.COPYFILE_FICLONE});
    copyRadiusTree(join(backupDirectory, 'freeradius'), join(seed, 'freeradius'));
    cpSync(ENVIRONMENT, join(seed, 'environment'));
    if (!env.TLS_CERT_PATH || !env.TLS_KEY_PATH) throw new Error('HTTPS credentials are required for isolated candidate probation.');
    cpSync(env.TLS_CERT_PATH, join(seed, 'tls.crt')); cpSync(env.TLS_KEY_PATH, join(seed, 'tls.key'));
    // Seed contents are readable only through the unit's read-only bind mount.
    // Their containing seedBase remains root-only throughout their lifetime.
    makeReadableCopy(seed);
    const args = sandboxArguments({ unit: stateName, source: staged, node: NODE, args: ['/usr/local/lib/accel-radius-updater/probe-release.mjs', staged], probeSeed: seed, stateName });
    command('/usr/bin/systemd-run', args, { timeout: 375000, quiet: true });
  } finally {
    if (existsSync(alias)) {
      const actual = realpathSync(alias);
      if (![alias, `/var/lib/private/${stateName}`].includes(actual)) throw new Error('Unexpected candidate state path; refusing cleanup.');
      const log = join(actual, 'probe.log');
      if (existsSync(log)) { const info = lstatSync(log); if (info.isFile() && !info.isSymbolicLink() && info.size <= 256000) { cpSync(log, join(backupDirectory, 'candidate-probe.log')); chmodSync(join(backupDirectory, 'candidate-probe.log'), 0o600); } }
      rmSync(actual, { recursive: true, force: true }); if (actual !== alias) rmSync(alias, { force: true });
    }
    rmSync(seed, { recursive: true, force: true });
  }
}
async function health(env) {
  const tls = Boolean(env.TLS_CERT_PATH && env.TLS_KEY_PATH), port = Number(env.PORT || (tls ? 443 : 8080));
  if (!tls || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('HTTPS must be configured for release health verification.');
  const url = new URL(env.PUBLIC_ORIGIN || `https://127.0.0.1:${port}`); url.pathname = '/healthz'; url.search = ''; url.hash = '';
  if (url.protocol !== 'https:') throw new Error('Update health verification requires HTTPS.');
  const ca = readFileSync(env.TLS_CERT_PATH), until = Date.now() + 120000;
  let lastError;
  while (Date.now() < until) {
    try {
      await new Promise((accept, reject) => {
        const request = https.get(url, { ca, rejectUnauthorized: true, agent: false, timeout: 10000 }, response => {
          let body = ''; response.on('data', chunk => { body += chunk; if (body.length > 4096) request.destroy(new Error('Oversized health response.')); });
          response.on('end', () => { try { if (response.statusCode !== 200 || JSON.parse(body).status !== 'ok') throw new Error('Application health is not ready.'); accept(); } catch (error) { reject(error); } });
          response.on('error', reject);
        }); request.on('error', reject); request.on('timeout', () => request.destroy(new Error('Health request timed out.')));
      });
      command('/usr/bin/systemctl', ['is-active', ...SERVICES], { quiet: true }); return;
    } catch (error) { lastError = error; await new Promise(accept => setTimeout(accept, 500)); }
  }
  throw new Error(`Updated services did not become healthy: ${lastError?.message || 'unknown error'}`);
}
async function apply(config, info) {
  if (!info.available) return;
  phase('downloading');
  const assetUrl = asset => {
    if (!config.token) return asset.browser_download_url;
    if (!Number.isSafeInteger(asset.id) || asset.id <= 0) throw new Error('The private GitHub release is missing an asset ID.');
    return `https://api.github.com/repos/${config.repository}/releases/assets/${asset.id}`;
  };
  const options = { token: config.token, binary: true };
  const checksums = await download(assetUrl(info.assets.checksums), 65536, options);
  if (info.assets.checksums.digest && sha256(checksums) !== info.assets.checksums.digest.slice(7).toLowerCase()) throw new Error('GitHub checksum-asset digest mismatch.');
  const expected = parseChecksum(checksums.toString('utf8')), archive = await download(assetUrl(info.assets.archive), MAX_ARCHIVE_BYTES, options);
  if (archive.length !== info.assets.archive.size || sha256(archive) !== expected || info.assets.archive.digest && expected !== info.assets.archive.digest.slice(7).toLowerCase()) throw new Error('Release archive checksum or size mismatch.');
  phase('verifying');
  const entries = inspectArchive(archive), staged = stageRelease(entries, info.release.tag_name);
  let previous, backupDirectory;
  try {
    const targetInfo = lstatSync(TARGET); if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink() || targetInfo.uid !== 0 || targetInfo.mode & 0o022) throw new Error('The installed source directory must be root-owned and not writable by other accounts.');
    for (const name of ['.env', 'data', 'node_modules']) if (existsSync(join(TARGET, name))) throw new Error(`The installed source contains ${name}. Move persistent configuration/data out of the application tree before updating.`);
    const env = parseEnv(protectedFile(ENVIRONMENT)), databasePath = resolve(env.DATABASE_PATH || '');
    if (dirname(databasePath) !== '/var/lib/accel-radius' || lstatSync(databasePath).isSymbolicLink()) throw new Error('The updater requires a regular database in /var/lib/accel-radius.');
    const databaseOwner = statSync(databasePath);
    mkdirSync(BACKUPS, { recursive: true, mode: 0o700 });
    backupDirectory = mkdtempSync(join(BACKUPS, 'github-update-')); chmodSync(backupDirectory, 0o700);
    previous = `/opt/.accel-radius-previous-${basename(backupDirectory)}`;
    const source = sourceSwitcher(TARGET, staged, previous);
    const stop = () => { phase('maintenance'); command('/usr/bin/systemctl', ['stop', ...SERVICES], { quiet: true }); };
    const restart = () => { phase('restarting'); command('/usr/bin/systemctl', ['start', 'nexus-radius', 'nexus-freeradius'], { quiet: true }); };
    console.log(`Applying ${info.release.tag_name}; a brief maintenance interruption starts now. Backup: ${backupDirectory}`);
    await updateTransaction({
      stop,
      backup: async () => {
        phase('backup');
        await snapshotDatabase(databasePath, join(backupDirectory, 'nexus.sqlite'));
        cpSync(TARGET, join(backupDirectory, 'source'), { recursive: true, preserveTimestamps: true, dereference: false });
        copyRadiusTree('/etc/accel-radius/freeradius', join(backupDirectory, 'freeradius'));
        writeJson(join(backupDirectory, 'release.json'), { repository: config.repository, from: info.current.version, to: info.release.tag_name, sha256: expected, database: databasePath, created_at: new Date().toISOString() });
      },
      probation: () => { phase('probation'); candidateProbation(staged, backupDirectory, env); },
      activate: () => { phase('installing'); source.activate(); },
      migrate: () => {
        command(NODE, [`--env-file=${ENVIRONMENT}`, join(TARGET, 'scripts/render-radius.mjs'), '/etc/accel-radius/freeradius'], { quiet: true });
        command('/usr/bin/chown', ['-R', 'root:freerad', '/etc/accel-radius/freeradius'], { quiet: true });
        command('/usr/sbin/freeradius', ['-C', '-l', 'stdout', '-d', '/etc/accel-radius/freeradius'], { quiet: true });
      },
      expose: restart,
      publicHealth: () => { phase('health'); return health(env); },
      commit: () => { phase('tools'); refreshUpdateTools(config); writeJson(join(STATE, 'installed.json'), { version: info.release.tag_name.replace(/^v/, ''), tag: info.release.tag_name, repository: config.repository, release_id: info.release.id, sha256: expected, installed_at: new Date().toISOString(), backup: backupDirectory }); },
      retain: error => {
        writeJson(join(STATE, 'installed.json'), { version: info.release.tag_name.replace(/^v/, ''), tag: info.release.tag_name, repository: config.repository, release_id: info.release.id, sha256: expected, installed_at: new Date().toISOString(), backup: backupDirectory, health: 'needs-operator-attention' });
        writeJson(join(backupDirectory, 'public-startup-error.json'), { at: new Date().toISOString(), error: error.message, action: 'Newest source/database retained; never restore the pre-start snapshot over newly accepted transactions.' });
      },
      rollback: () => {
        const restored = mkdtempSync('/etc/accel-radius/.freeradius-restore-'), displaced = `${restored}-previous`;
        try {
          // Validate and prepare the complete backup before touching the live
          // configuration. Internal links stay valid after this directory move.
          copyRadiusTree(join(backupDirectory, 'freeradius'), restored);
          command('/usr/bin/chown', ['-R', 'root:freerad', restored], { quiet: true });
          source.rollback();
          if (existsSync(displaced)) throw new Error('RADIUS restore destination already exists.');
          renameSync('/etc/accel-radius/freeradius', displaced);
          try { renameSync(restored, '/etc/accel-radius/freeradius'); }
          catch (error) { renameSync(displaced, '/etc/accel-radius/freeradius'); throw error; }
          rmSync(displaced, { recursive: true, force: true });
        } finally { rmSync(restored, { recursive: true, force: true }); }
        for (const suffix of ['', '-wal', '-shm']) rmSync(databasePath + suffix, { force: true });
        cpSync(join(backupDirectory, 'nexus.sqlite'), databasePath); chmodSync(databasePath, 0o600); chownSync(databasePath, databaseOwner.uid, databaseOwner.gid);
      },
      restartOld: async () => { restart(); await health(env); }
    });
    try { source.discardPrevious(); } catch { console.error('The update is committed; its previous source tree also remains in /opt for administrator cleanup.'); }
    scheduleVerification();
    console.log(`Installed ${info.release.tag_name}. Previous source/database are retained at ${backupDirectory}.`);
  } catch (error) {
    console.error(`Update verification failed. ${backupDirectory ? `Protected recovery files: ${backupDirectory}.` : ''}`); throw error;
  } finally { if (existsSync(staged)) rmSync(staged, { recursive: true, force: true }); }
}
function usage() {
  console.log('Usage:\n  sudo accel-radius-update configure OWNER/REPOSITORY --mode manual|check\n  sudo accel-radius-update check\n  sudo accel-radius-update apply [--tag v1.2.3]\n  sudo accel-radius-update status\n\nModes: manual disables the timer; check checks daily and leaves installation manual. Automatic installation is disabled. The repository must publish the documented release assets.');
}
export async function main(args = process.argv.slice(2)) {
  if (!args.length || args[0] === '--help') { usage(); return; }
  if (process.platform !== 'linux' || process.getuid?.() !== 0) throw new Error('Run this command with sudo on the installed Linux RADIUS server.');
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node 24 or newer is required.');
  if(args.length===1&&args[0]==='verify-rotation'){
    if(existsSync(LOCK))return;
    return pruneAfterSuccess(readConfig());
  }
  stateDirectory();
  if (args[0] === 'configure') {
    if (args.length !== 4 || args[2] !== '--mode' || !['manual', 'check'].includes(args[3])) throw new Error('Use: configure OWNER/REPOSITORY --mode manual|check; automatic installation is disabled.');
    const repository = repositoryName(args[1]), mode = args[3];
    writeJson(CONFIG, { schema: 1, repository, mode });
    command('/usr/bin/systemctl', ['daemon-reload'], { quiet: true });
    command('/usr/bin/systemctl', mode === 'manual' ? ['disable', '--now', 'nexus-radius-update.timer'] : ['enable', '--now', 'nexus-radius-update.timer'], { quiet: true });
    console.log(`GitHub repository: ${repository}; mode: ${mode}. Configuration saved; no release was installed.`); return;
  }
  if (args[0] === 'status') { console.log(JSON.stringify({ configuration: jsonFile(CONFIG, null), status: jsonFile(join(STATE, 'status.json'), null), installed: jsonFile(join(STATE, 'installed.json'), null) }, null, 2)); return; }
  if (!['check', 'apply', 'scheduled'].includes(args[0])) throw new Error('Unknown command. Use --help.');
  const tag = args.length === 3 && args[1] === '--tag' && args[0] === 'apply' ? args[2] : null;
  if (args.length !== 1 && !tag) throw new Error('Unexpected updater arguments.');
  const config = readConfig(); if (args[0] === 'scheduled' && config.mode === 'manual') return;
  try { mkdirSync(LOCK, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Another updater holds the lock. If a previous process crashed, inspect /run/lock/accel-radius-update.lock before removing it.'); throw error; }
  writeFileSync(join(LOCK, 'pid'), String(process.pid) + '\n', { mode: 0o600 });
  try {
    if(args[0]==='scheduled')scheduleVerification();
    phase('checking');
    const info = await check(config, tag);
    if (args[0] === 'apply') await apply(config, info);
  } finally { rmSync(LOCK, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(`Update error: ${error.message}`); if (error instanceof AggregateError) for (const cause of error.errors) console.error(cause.message); process.exitCode = 1; });

