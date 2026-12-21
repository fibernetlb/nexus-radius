import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync, existsSync, renameSync, rmSync, chmodSync, lstatSync, readdirSync, readlinkSync, symlinkSync, realpathSync, openSync, closeSync, fstatSync, fchmodSync, futimesSync, readSync, writeSync, utimesSync, lutimesSync, constants } from 'node:fs';
import { join, posix, resolve, relative, dirname, basename, isAbsolute, sep } from 'node:path';

export const ARCHIVE_NAME = 'nexus-radius-update.tar.gz';
export const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const MAX_TREE_BYTES = 128 * 1024 * 1024;
const DOWNLOAD_HOSTS = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const DOCUMENTS = new Set(['package.json', 'README.md', 'DEPLOYMENT.md', 'DESIGN.md', 'PRODUCT.md', 'CONTRACT.md', 'SERVICE_IMPORT.md', '.env.example', '.gitignore', 'docs/REFERENCE-INTERFACE.md']);
const ROOTS = new Set(['src', 'public', 'scripts', 'tests', 'deploy']);
export const sha256 = data => createHash('sha256').update(data).digest('hex');

// RADIUS uses links between directories inside its own configuration tree.
// fs.cpSync's default symlink rewriting can retain references to the live tree.
// Plan and validate the entire physical tree first, then copy without following
// links. Absolute internal links become relative links in the independent copy.
export function copyRadiusTree(source, destination) {
  const sourceRoot = resolve(source), destinationRoot = resolve(destination);
  const inside = (root, path) => { const value = relative(root, path); return value === '' || (!isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`)); };
  const optionalStat = path => { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } };
  const sourceInfo = lstatSync(sourceRoot), destinationInfo = optionalStat(destinationRoot);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink() || dirname(sourceRoot) === sourceRoot) throw new Error('RADIUS source must be a real, non-root directory.');
  if (destinationInfo && (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink() || readdirSync(destinationRoot).length)) throw new Error('RADIUS destination must be a new, empty real directory.');
  const sourceCanonical = realpathSync(sourceRoot);
  if (dirname(sourceCanonical) === sourceCanonical) throw new Error('RADIUS source cannot resolve to a filesystem root.');
  const destinationCanonical = destinationInfo ? realpathSync(destinationRoot) : join(realpathSync(dirname(destinationRoot)), basename(destinationRoot));
  if (inside(sourceRoot, destinationRoot) || inside(destinationRoot, sourceRoot) || inside(sourceCanonical, destinationCanonical) || inside(destinationCanonical, sourceCanonical)) throw new Error('RADIUS source and destination must be separate, non-nested trees.');
  const entries = new Map();
  const visit = (key, info) => {
    const path = key ? join(sourceRoot, ...key.split('/')) : sourceRoot;
    const kind = info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : undefined;
    if (!kind) throw new Error('RADIUS configuration contains a nonregular entry.');
    const entry = { key, path, info, kind }; entries.set(key, entry);
    if (kind === 'directory') {
      entry.children = readdirSync(path).sort();
      for (const name of entry.children) visit(key ? `${key}/${name}` : name, lstatSync(join(path, name)));
    } else if (kind === 'link') entry.link = readlinkSync(path);
  };
  visit('', sourceInfo);
  const tokens = value => value.split(process.platform === 'win32' ? /[\\/]/ : /\//);
  const absoluteTail = value => {
    for (const root of [sourceRoot, sourceCanonical]) {
      const prefix = root.endsWith(sep) ? root : root + sep;
      const comparable = process.platform === 'win32' ? value.toLowerCase() : value;
      if (comparable === (process.platform === 'win32' ? root.toLowerCase() : root)) return '';
      if (comparable.startsWith(process.platform === 'win32' ? prefix.toLowerCase() : prefix)) return value.slice(prefix.length);
    }
    throw new Error('RADIUS configuration links must remain inside their source tree.');
  };
  const resolveLink = (entry, active = new Set()) => {
    if (entry.resolved !== undefined) return entry.resolved;
    if (active.has(entry.key)) throw new Error('RADIUS configuration contains a cyclic link.');
    const next = new Set(active); next.add(entry.key);
    const absolute = isAbsolute(entry.link), tail = absolute ? absoluteTail(entry.link).replace(process.platform === 'win32' ? /^[\\/]+/ : /^\/+/, '') : entry.link;
    let cursor = absolute ? [] : entry.key.split('/').slice(0, -1);
    for (const part of tokens(tail)) {
      if (!part) continue;
      if (cursor.length && entries.get(cursor.join('/'))?.kind !== 'directory') throw new Error('RADIUS link traverses a non-directory entry.');
      if (part === '.') continue;
      if (part === '..') {
        if (!cursor.length) throw new Error('RADIUS configuration links must remain inside their source tree.');
        cursor.pop(); continue;
      }
      const key = [...cursor, part].join('/'), target = entries.get(key);
      if (!target) throw new Error('RADIUS configuration contains a dangling link.');
      cursor = (target.kind === 'link' ? resolveLink(target, next) : key).split('/');
    }
    const key = cursor.join('/');
    if (!key) throw new Error('RADIUS links cannot target the configuration root.');
    if ((tail.endsWith(sep) || (process.platform === 'win32' && tail.endsWith('/'))) && entries.get(key).kind !== 'directory') throw new Error('RADIUS link requires a directory target.');
    entry.resolved = key;
    // Keep relative links verbatim, including link/../ paths. For absolute
    // links, retain the same path components after rebasing to the copy root.
    entry.copyLink = absolute ? `${(`..${sep}`).repeat(entry.key.split('/').length - 1)}${tail}` : entry.link;
    return key;
  };
  for (const entry of entries.values()) if (entry.kind === 'link') resolveLink(entry);
  const same = (left, right) => left.dev === right.dev && left.ino === right.ino && left.mode === right.mode && left.size === right.size && left.mtimeMs === right.mtimeMs;
  const unchanged = entry => {
    const current = lstatSync(entry.path);
    if (!same(entry.info, current) || (entry.kind === 'link' && readlinkSync(entry.path) !== entry.link) || (entry.kind === 'directory' && JSON.stringify(readdirSync(entry.path).sort()) !== JSON.stringify(entry.children))) throw new Error('RADIUS source changed while preparing its copy.');
  };
  for (const entry of entries.values()) unchanged(entry);
  // No destination writes (including permissions) precede this complete plan.
  if (destinationInfo) {
    const current = lstatSync(destinationRoot);
    if (!same(destinationInfo, current) || !current.isDirectory() || current.isSymbolicLink() || readdirSync(destinationRoot).length) throw new Error('RADIUS destination changed before copying.');
  } else mkdirSync(destinationRoot, { mode: 0o700 });
  const copyFile = (entry, target) => {
    let sourceFd, destinationFd;
    try {
      // Check physical ancestors before opening a file; O_NOFOLLOW also guards
      // the final component. Only bytes from the preflight inode are accepted.
      const parts = entry.key.split('/');
      for (let index = 0; index < parts.length; index++) unchanged(entries.get(parts.slice(0, index).join('/')));
      sourceFd = openSync(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      if (!same(entry.info, fstatSync(sourceFd))) throw new Error('RADIUS source file changed before copying.');
      destinationFd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
      const buffer = Buffer.allocUnsafe(1024 * 1024); let copied = 0, length;
      while ((length = readSync(sourceFd, buffer, 0, buffer.length, null)) !== 0) {
        let offset = 0;
        while (offset < length) { const written = writeSync(destinationFd, buffer, offset, length - offset); if (!written) throw new Error('Incomplete RADIUS file copy.'); offset += written; }
        copied += length;
      }
      if (copied !== entry.info.size || !same(entry.info, fstatSync(sourceFd))) throw new Error('RADIUS source file changed during copying.');
      fchmodSync(destinationFd, entry.info.mode & 0o7777); futimesSync(destinationFd, entry.info.atimeMs / 1000, entry.info.mtimeMs / 1000);
    } finally { if (destinationFd !== undefined) closeSync(destinationFd); if (sourceFd !== undefined) closeSync(sourceFd); }
  };
  for (const entry of entries.values()) {
    if (!entry.key) continue;
    const target = join(destinationRoot, ...entry.key.split('/'));
    if (entry.kind === 'directory') mkdirSync(target, { mode: 0o700 });
    else if (entry.kind === 'file') copyFile(entry, target);
  }
  for (const entry of entries.values()) if (entry.kind === 'link') {
    unchanged(entry);
    const target = join(destinationRoot, ...entry.key.split('/'));
    symlinkSync(entry.copyLink, target, entries.get(entry.resolved).kind === 'directory' ? 'dir' : 'file');
    lutimesSync(target, entry.info.atimeMs / 1000, entry.info.mtimeMs / 1000);
  }
  for (const entry of [...entries.values()].reverse()) if (entry.kind === 'directory') {
    const target = entry.key ? join(destinationRoot, ...entry.key.split('/')) : destinationRoot;
    chmodSync(target, entry.info.mode & 0o7777); utimesSync(target, entry.info.atimeMs / 1000, entry.info.mtimeMs / 1000);
  }
  return destinationRoot;
}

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
  const exactDocument=!directory&&DOCUMENTS.has(path),documentDirectory=directory&&path==='docs';
  if (!exactDocument&&!documentDirectory&&(segments.length === 1 ? directory ? !ROOTS.has(path) : true : !ROOTS.has(segments[0]))) throw new Error('Archive contains a path outside the application allowlist.');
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
  const properties = ['DynamicUser=yes', 'PrivateNetwork=yes', 'PrivateTmp=yes', 'PrivateDevices=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'RestrictSUIDSGID=yes', 'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectControlGroups=yes', 'ProtectProc=invisible', 'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX', 'InaccessiblePaths=-/etc/accel-radius -/var/lib/accel-radius -/var/backups/accel-radius -/var/lib/accel-radius-updates', 'UnsetEnvironment=ADMIN_USERNAME ADMIN_EMAIL ADMIN_PASSWORD ENCRYPTION_KEY RADIUS_API_TOKEN LOCAL_RADIUS_SECRET DATABASE_PATH TLS_CERT_PATH TLS_KEY_PATH PUBLIC_ORIGIN NODE_OPTIONS NODE_PATH', `WorkingDirectory=${source}`, unit.startsWith('nexus-radius-validate-') ? 'RuntimeMaxSec=600' : 'RuntimeMaxSec=180'];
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
