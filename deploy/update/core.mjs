import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync, existsSync, renameSync, rmSync, chmodSync, lstatSync, readdirSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

export const ARCHIVE_NAME = 'nexus-radius-update.tar.gz';
export const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const MAX_TREE_BYTES = 128 * 1024 * 1024;
const DOWNLOAD_HOSTS = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const DOCUMENTS = new Set(['package.json', 'README.md', 'DEPLOYMENT.md', 'DESIGN.md', 'PRODUCT.md', 'CONTRACT.md', 'SERVICE_IMPORT.md', '.env.example', '.gitignore']);
const ROOTS = new Set(['src', 'public', 'scripts', 'tests', 'deploy']);
export const sha256 = data => createHash('sha256').update(data).digest('hex');

export function githubDownloadUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !DOWNLOAD_HOSTS.has(url.hostname)) throw new Error('An update download left the allowed GitHub HTTPS hosts.');
  return url;
}
export function githubHeaders(url, { token, binary } = {}) {
  const target = githubDownloadUrl(url);
  return { Accept: target.hostname === 'api.github.com' && !binary ? 'application/vnd.github+json' : 'application/octet-stream', 'User-Agent': 'Nexus-RADIUS-Updater/1', 'X-GitHub-Api-Version': '2026-03-10', ...(target.hostname === 'api.github.com' && token ? { Authorization: `Bearer ${token}` } : {}) };
}

export function repositoryName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(value) || value.split('/').some(part => part === '.' || part === '..')) throw new Error('Use a GitHub repository in owner/repository form.');
  return value;
}
export function releaseVersion(value) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(value));
  if (!match || match.slice(1).some(part => !Number.isSafeInteger(Number(part)))) throw new Error('Stable releases must use a tag such as v1.0.1.');
  return match.slice(1).map(Number);
}
export function compareVersions(left, right) {
  const a = releaseVersion(left), b = releaseVersion(right);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return Math.sign(a[i] - b[i]);
  return 0;
}
export function safeProjectPath(value, directory = false) {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\0') || /[\x00-\x1f\x7f]/.test(value) || value.startsWith('/') || /^[A-Za-z]:/.test(value)) throw new Error('Unsafe archive path.');
  const path = directory ? value.replace(/\/$/, '') : value;
  const segments = path.split('/');
  if (!path || segments.some(part => !part || part === '.' || part === '..') || posix.normalize(path) !== path) throw new Error('Unsafe archive path.');
  if (segments.some(part => ['.git', 'node_modules', '.env', 'data', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'].includes(part)) || /\.(?:sqlite|sqlite3|db|key|pem|log)(?:$|[-.])/.test(path) || /(?:\.py[co]|\.sw[op]|\.tmp|\.temp|~)$/.test(path)) throw new Error('A release cannot contain live data, credentials or generated temporary files.');
  if (segments.length === 1 ? directory ? !ROOTS.has(path) : !DOCUMENTS.has(path) : !ROOTS.has(segments[0])) throw new Error('Archive contains a path outside the application allowlist.');
  return path;
}
export function parseChecksum(text, name = ARCHIVE_NAME) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) throw new Error('Invalid checksum manifest.');
  const matches = text.split(/\r?\n/).filter(line => line.trim()).map(line => /^([a-fA-F0-9]{64})\s+\*?([^\s]+)$/.exec(line)).filter(Boolean).filter(match => match[2] === name);
  if (matches.length !== 1) throw new Error('The release must contain one checksum for the exact update archive.');
  return matches[0][1].toLowerCase();
}
export function releaseAssets(release, repository) {
  repositoryName(repository); releaseVersion(release?.tag_name);
  if (release.draft || release.prerelease || !Number.isSafeInteger(release.id) || !Array.isArray(release.assets)) throw new Error('Only a published stable GitHub release is accepted.');
  const expected = name => `https://github.com/${repository}/releases/download/${encodeURIComponent(release.tag_name)}/${name}`;
  const get = name => {
    const matches = release.assets.filter(asset => asset.name === name);
    if (matches.length !== 1 || matches[0].browser_download_url !== expected(name) || !Number.isSafeInteger(matches[0].size) || matches[0].size <= 0 || matches[0].size > (name === ARCHIVE_NAME ? MAX_ARCHIVE_BYTES : 65536)) throw new Error(`The release needs a valid ${name} asset from the configured repository.`);
    const asset = matches[0];
    if (asset.digest != null && !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) throw new Error('Unsupported GitHub asset digest.');
    return asset;
  };
  return { archive: get(ARCHIVE_NAME), checksums: get('SHA256SUMS') };
}
function octal(bytes, name) {
  const text = bytes.toString('ascii').replace(/\0.*$/, '').trim();
  if (text && !/^[0-7]+$/.test(text)) throw new Error(`Invalid tar ${name}.`);
  const value = text ? parseInt(text, 8) : 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid tar ${name}.`);
  return value;
}
function tarString(bytes) { return bytes.toString('utf8').replace(/\0.*$/, ''); }
export function inspectArchive(compressed) {
  if (!Buffer.isBuffer(compressed) || compressed.length > MAX_ARCHIVE_BYTES) throw new Error('The update archive is too large.');
  const tar = gunzipSync(compressed, { maxOutputLength: MAX_TREE_BYTES });
  const entries = [], paths = new Set(); let offset = 0, ended = false, total = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) { ended = true; break; }
    const checksum = octal(header.subarray(148, 156), 'checksum');
    let actual = 0; for (let i = 0; i < 512; i++) actual += i >= 148 && i < 156 ? 32 : header[i];
    if (checksum !== actual || tarString(header.subarray(257, 263)) !== 'ustar') throw new Error('Invalid USTAR header.');
    const type = header[156] || 48, directory = type === 53;
    if (type !== 48 && type !== 53) throw new Error('Links, devices and extended archive records are not accepted.');
    const name = tarString(header.subarray(0, 100)), prefix = tarString(header.subarray(345, 500));
    const path = safeProjectPath(prefix ? `${prefix}/${name}` : name, directory);
    if (paths.has(path) || paths.size > 10000) throw new Error('Duplicate or excessive archive entries.');
    paths.add(path);
    const size = octal(header.subarray(124, 136), 'size'), start = offset + 512, end = start + size;
    if (end > tar.length || (directory && size !== 0)) throw new Error('Truncated or invalid tar member.');
    total += size; if (total > MAX_TREE_BYTES) throw new Error('The extracted update is too large.');
    entries.push({ path, directory, data: tar.subarray(start, end) });
    offset = start + Math.ceil(size / 512) * 512;
  }
  if (!ended || !entries.length || tar.subarray(offset).some(byte => byte !== 0)) throw new Error('Archive footer is missing or contains unexpected data.');
  for (const entry of entries) {
    const segments = entry.path.split('/');
    for (let i = 1; i < segments.length; i++) {
      const parent = entries.find(candidate => candidate.path === segments.slice(0, i).join('/'));
      if (parent && !parent.directory) throw new Error('Archive member has a file as a parent.');
    }
  }
  return entries;
}
export function extractArchive(entries, destination) {
  // Only normalize the caller's new, empty source directory and descendants
  // created here. Explicit chmod avoids inheriting a secure caller umask (077)
  // that would otherwise prevent the separate DynamicUser from reading source.
  const root = resolve(destination), info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink() || readdirSync(root).length) throw new Error('Extract into a new, empty, regular source directory.');
  const checked = entries.map(entry => ({ ...entry, path: safeProjectPath(entry.path, entry.directory) }));
  chmodSync(root, 0o755);
  const createdDirectories = new Set([root]);
  const directory = parts => {
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      if (createdDirectories.has(current)) continue;
      mkdirSync(current, { mode: 0o755 });
      chmodSync(current, 0o755);
      createdDirectories.add(current);
    }
    return current;
  };
  for (const entry of checked) {
    const parts = entry.path.split('/');
    if (entry.directory) { directory(parts); continue; }
    const name = parts.pop(), path = join(directory(parts), name);
    writeFileSync(path, entry.data, { flag: 'wx', mode: 0o644 });
    chmodSync(path, 0o644);
  }
}
export function createArchive(files) {
  const chunks = [], seen = new Set();
  for (const { path, data } of files) {
    safeProjectPath(path); if (seen.has(path)) throw new Error('Duplicate project file.'); seen.add(path);
    const header = Buffer.alloc(512), buffer = Buffer.from(data);
    const parts = path.split('/'); let name = parts.pop(), prefix = parts.join('/');
    while (Buffer.byteLength(name) < 100 && prefix && Buffer.byteLength(`${parts.at(-1)}/${name}`) <= 100) { name = `${parts.pop()}/${name}`; prefix = parts.join('/'); }
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error('Project path is too long.');
    header.write(name, 0, 100); header.write('0000644\0', 100, 8); header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
    const field = (value, start, length) => { const text = value.toString(8).padStart(length - 1, '0') + '\0'; if (text.length !== length) throw new Error('Tar field overflow.'); header.write(text, start, length); };
    field(buffer.length, 124, 12); field(0, 136, 12); header.fill(32, 148, 156); header[156] = 48;
    header.write('ustar\0', 257, 6); header.write('00', 263, 2); header.write('root', 265); header.write('root', 297); header.write(prefix, 345, 155);
    const sum = header.reduce((value, byte) => value + byte, 0); header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    chunks.push(header, buffer, Buffer.alloc((512 - buffer.length % 512) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  const archive = gzipSync(Buffer.concat(chunks), { level: 9 }); inspectArchive(archive); return archive;
}
export function sourceSwitcher(target, staged, previous) {
  let moved = false, promoted = false;
  return {
    activate() { renameSync(target, previous); moved = true; renameSync(staged, target); promoted = true; },
    rollback() {
      if (!moved) return;
      if (!existsSync(previous)) throw new Error('Previous source tree is missing. Restore the protected source backup.');
      if (existsSync(target)) { if (!promoted) throw new Error('Unexpected source tree appeared during recovery.'); rmSync(target, { recursive: true, force: true }); }
      renameSync(previous, target); moved = false; promoted = false;
    },
    discardPrevious() { if (moved && promoted && existsSync(previous)) rmSync(previous, { recursive: true, force: true }); moved = false; }
  };
}
export function sandboxArguments({ unit, source, node, args, probeSeed, stateName }) {
  if (!/^nexus-radius-(?:validate|probe)-[a-z0-9-]{1,70}$/.test(unit) || !/^\/opt\/\.accel-radius-stage-[A-Za-z0-9]+$/.test(source) || node !== '/usr/local/bin/accel-radius-node' || !Array.isArray(args) || args.some(value => typeof value !== 'string' || /[\0\r\n]/.test(value))) throw new Error('Invalid updater sandbox invocation.');
  const properties = ['DynamicUser=yes', 'PrivateNetwork=yes', 'PrivateTmp=yes', 'PrivateDevices=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'RestrictSUIDSGID=yes', 'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectControlGroups=yes', 'ProtectProc=invisible', 'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX', 'InaccessiblePaths=-/etc/accel-radius -/var/lib/accel-radius -/var/backups/accel-radius -/var/lib/accel-radius-updates', 'UnsetEnvironment=ADMIN_USERNAME ADMIN_EMAIL ADMIN_PASSWORD ENCRYPTION_KEY RADIUS_API_TOKEN LOCAL_RADIUS_SECRET DATABASE_PATH TLS_CERT_PATH TLS_KEY_PATH PUBLIC_ORIGIN NODE_OPTIONS NODE_PATH', `WorkingDirectory=${source}`, 'RuntimeMaxSec=180'];
  if (probeSeed || stateName) {
    if (!/^\/var\/lib\/nexus-radius-update-seeds\/seed-[A-Za-z0-9]+$/.test(probeSeed || '') || !/^nexus-radius-probe-[a-z0-9-]{1,70}$/.test(stateName || '')) throw new Error('Invalid candidate sandbox paths.');
    properties.push(`BindReadOnlyPaths=${probeSeed}:/run/nexus-update-seed`, `StateDirectory=${stateName}`, 'StateDirectoryMode=0700');
  }
  return ['--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, ...properties.flatMap(value => ['--property', value]), '--setenv=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', '--setenv=HOME=/tmp', '--setenv=NODE_ENV=test', node, ...args];
}
export function probeRadiusConfig(config, { directory, state, identity }) {
  if (!/^[A-Za-z0-9_-]+$/.test(identity) || !/^\/var\/lib\/nexus-radius-probe-[a-z0-9-]+$/.test(state) || directory !== `${state}/probe-radius`) throw new Error('Invalid private RADIUS probe settings.');
  for (const [key, value] of [['raddbdir', directory], ['confdir', directory], ['logdir', `${state}/radius-log`], ['run_dir', `${state}/radius-run`], ['user', identity], ['group', identity]]) {
    const pattern = new RegExp(`^(\\s*${key}\\s*=).+$`, 'm');
    if (pattern.test(config)) config = config.replace(pattern, `$1 ${value}`);
  }
  return config;
}
export async function updateTransaction(steps) {
  let stopped = false, activated = false, exposed = false;
  try {
    stopped = true; await steps.stop();
    await steps.backup();
    await steps.probation();
    activated = true; await steps.activate();
    await steps.migrate();
    // This boundary is set BEFORE attempting any public start. Once a listener
    // may accept a payment/accounting packet, restoring an older DB is forbidden.
    exposed = true; await steps.expose();
    await steps.publicHealth();
    await steps.commit();
  } catch (error) {
    if (exposed) {
      try { await steps.retain(error); }
      catch (retainError) { throw new AggregateError([error, retainError], 'Public startup failed and release-state recording also failed. Newest source/database were retained; automatic database rollback is forbidden after exposure.'); }
      throw new Error('Public startup needs operator attention. The newest source/database were retained; no automatic database rollback was attempted.', { cause: error });
    }
    if (stopped) {
      try { await steps.stop(); if (activated) await steps.rollback(); await steps.restartOld(); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Update failed and recovery needs an operator; services remain stopped if recovery could not be completed.'); }
    }
    throw error;
  }
}
