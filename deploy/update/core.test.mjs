import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, existsSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ARCHIVE_NAME, createArchive, inspectArchive, extractArchive, githubDownloadUrl, githubHeaders, repositoryName, releaseVersion, compareVersions, parseChecksum, releaseAssets, safeProjectPath, sha256, sourceSwitcher, sandboxArguments, probeRadiusConfig, updateTransaction } from './core.mjs';

const fixture = () => [{ path: 'package.json', data: Buffer.from('{"name":"nexus-radius","version":"1.0.1"}') }, { path: 'src/server.mjs', data: Buffer.from('export const answer = 42;\n') }];
const release = () => ({ id: 12, tag_name: 'v1.0.1', draft: false, prerelease: false, assets: [ARCHIVE_NAME, 'SHA256SUMS'].map(name => ({ name, size: name === ARCHIVE_NAME ? 1024 : 96, browser_download_url: `https://github.com/owner/project/releases/download/v1.0.1/${name}`, digest: 'sha256:' + 'a'.repeat(64) })) });
function malformedArchive(change) {
  const bytes = gunzipSync(createArchive(fixture())); change(bytes);
  bytes.fill(32, 148, 156); const sum = bytes.subarray(0, 512).reduce((value, byte) => value + byte, 0);
  bytes.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return gzipSync(bytes);
}

test('repository and stable semantic-version rules reject URL/option/path injection and downgrades compare correctly', () => {
  assert.equal(repositoryName('Example-Org/radius.server'), 'Example-Org/radius.server');
  for (const value of ['https://github.com/owner/repo', 'owner/repo/extra', '../repo', 'owner/..', 'owner/repo\n', '-o/repo', 'owner/repo?token=x']) assert.throws(() => repositoryName(value));
  assert.deepEqual(releaseVersion('v24.3.11'), [24, 3, 11]);
  for (const version of ['v1.0.0-beta.1', '1.02.0', '1.0', '$(id)', 'v1.0.0/../../etc']) assert.throws(() => releaseVersion(version));
  assert.equal(compareVersions('v1.10.0', '1.9.99'), 1); assert.equal(compareVersions('1.0.0', 'v1.0.1'), -1); assert.equal(compareVersions('v1.0.1', '1.0.1'), 0);
});
test('GitHub download allowlist rejects insecure redirects and never forwards a private token to asset CDNs', () => {
  for (const url of ['http://github.com/a', 'https://github.com.evil.example/a', 'https://user:password@api.github.com/a', 'https://api.github.com:444/a', 'file:///etc/passwd']) assert.throws(() => githubDownloadUrl(url));
  const token = 'github_pat_' + 'a'.repeat(30);
  assert.equal(githubHeaders('https://api.github.com/repos/owner/repo/releases/latest', { token }).Authorization, `Bearer ${token}`);
  assert.equal(githubHeaders('https://api.github.com/repos/owner/repo/releases/assets/1', { token, binary: true }).Accept, 'application/octet-stream');
  for (const host of ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']) assert.ok(!('Authorization' in githubHeaders(`https://${host}/asset`, { token })));
});
test('release assets must belong to the exact configured repository, release tag and stable published release', () => {
  assert.equal(releaseAssets(release(), 'owner/project').archive.name, ARCHIVE_NAME);
  const wrong = release(); wrong.assets[0].browser_download_url = 'https://github.com/attacker/project/releases/download/v1.0.1/' + ARCHIVE_NAME;
  assert.throws(() => releaseAssets(wrong, 'owner/project'));
  for (const field of ['draft', 'prerelease']) { const value = release(); value[field] = true; assert.throws(() => releaseAssets(value, 'owner/project')); }
  const duplicate = release(); duplicate.assets.push(duplicate.assets[0]); assert.throws(() => releaseAssets(duplicate, 'owner/project'));
  const huge = release(); huge.assets[0].size = 33 * 1024 * 1024; assert.throws(() => releaseAssets(huge, 'owner/project'));
  const digest = release(); digest.assets[0].digest = 'md5:' + 'f'.repeat(32); assert.throws(() => releaseAssets(digest, 'owner/project'));
});
test('checksum manifests require one exact asset and never accept a checksum for a similarly named archive', () => {
  const hash = sha256(Buffer.from('release'));
  assert.equal(parseChecksum(`${hash}  ${ARCHIVE_NAME}\n`), hash);
  assert.equal(parseChecksum(`${hash} *${ARCHIVE_NAME}\r\n`), hash);
  assert.throws(() => parseChecksum(`${hash}  ../${ARCHIVE_NAME}\n`));
  assert.throws(() => parseChecksum(`${hash}  ${ARCHIVE_NAME}\n${hash}  ${ARCHIVE_NAME}\n`));
  assert.throws(() => parseChecksum('f'.repeat(63) + '  ' + ARCHIVE_NAME));
  assert.throws(() => parseChecksum('x'.repeat(65537)));
});
test('archive paths reject traversal, runtime credentials, persistence and unexpected roots', () => {
  for (const path of ['../src/server.mjs', 'src/../../etc/passwd', '/etc/passwd', 'C:/file', 'src\\server.mjs', 'src//x', 'src/./x', 'src/.env', 'data/nexus.sqlite', 'src/private.key', 'public/.git/config', 'public/node_modules/evil.js', 'nexus.sqlite', 'unrelated/readme', 'src/a\0b', 'deploy/iso/__pycache__/build.pyc', 'src/editor.tmp', 'public/app.js~']) assert.throws(() => safeProjectPath(path), path);
  for (const path of ['.env.example', 'public/fonts/manrope.woff2', 'tests/fixtures/service-catalogue.json', 'deploy/update/core.mjs']) assert.equal(safeProjectPath(path), path);
});
test('deterministic USTAR round trip preserves exact source bytes without executable archive metadata', () => {
  const first = createArchive(fixture()), second = createArchive(fixture()); assert.deepEqual(first, second);
  const entries = inspectArchive(first); assert.deepEqual(entries.map(item => item.path), ['package.json', 'src/server.mjs']);
  const root = mkdtempSync(join(tmpdir(), 'nexus-update-test-'));
  try { extractArchive(entries, root); assert.equal(readFileSync(join(root, 'src/server.mjs'), 'utf8'), fixture()[1].data.toString()); assert.throws(() => extractArchive(entries, root)); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
test('extraction under umask 077 makes every new nested source directory/file readable without changing the caller umask', () => {
  const parent = mkdtempSync(join(tmpdir(), 'nexus-update-umask-')), root = join(parent, 'source');
  mkdirSync(root, { mode: 0o700 });
  const files = [
    { path: 'public/ui/deep/widget.js', data: Buffer.from('export const widget = "example";\n') },
    { path: 'deploy/update/nested/probe.mjs', data: Buffer.from('export const probe = 1;\n') },
    { path: 'public/ui/app.js', data: Buffer.from('export const app = 2;\n') },
    { path: 'package.json', data: Buffer.from('{"name":"nexus-radius"}\n') }
  ];
  const entries = [...inspectArchive(createArchive(files)),
    { path: 'deploy/update/', directory: true, data: Buffer.alloc(0) },
    { path: 'public', directory: true, data: Buffer.alloc(0) }];
  const previous = process.umask(0o077);
  const effectiveMask = process.umask();
  try {
    extractArchive(entries, root);
    assert.equal(process.umask(), effectiveMask);
    for (const file of files) assert.deepEqual(readFileSync(join(root, file.path)), file.data);
    if (process.platform !== 'win32') {
      assert.equal(effectiveMask, 0o077);
      for (const path of ['', 'public', 'public/ui', 'public/ui/deep', 'deploy', 'deploy/update', 'deploy/update/nested']) assert.equal(statSync(join(root, path)).mode & 0o777, 0o755, path || 'destination');
      for (const file of files) assert.equal(statSync(join(root, file.path)).mode & 0o777, 0o644, file.path);
      assert.equal(statSync(parent).mode & 0o777, 0o700, 'An ancestor outside the new destination is untouched');
    }
  } finally { process.umask(previous); rmSync(parent, { recursive: true, force: true }); }
});
test('extraction refuses a nonempty destination before changing its permissions or existing bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-update-existing-'));
  chmodSync(root, 0o700); writeFileSync(join(root, 'operator-file'), 'keep');
  try {
    assert.throws(() => extractArchive(inspectArchive(createArchive(fixture())), root), /new, empty/);
    assert.equal(readFileSync(join(root, 'operator-file'), 'utf8'), 'keep');
    if (process.platform !== 'win32') assert.equal(statSync(root).mode & 0o777, 0o700);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('archive inspection rejects links, devices, corrupt headers, unsafe member names and injected tail data', () => {
  for (const type of [49, 50, 51, 52, 54, 120, 76]) assert.throws(() => inspectArchive(malformedArchive(bytes => { bytes[156] = type; })));
  assert.throws(() => inspectArchive(malformedArchive(bytes => { bytes.fill(0, 0, 100); bytes.write('../etc/passwd', 0); })));
  const corrupt = gunzipSync(createArchive(fixture())); corrupt[100] ^= 1; assert.throws(() => inspectArchive(gzipSync(corrupt)));
  const tail = gunzipSync(createArchive(fixture())); tail[tail.length - 1] = 1; assert.throws(() => inspectArchive(gzipSync(tail)));
  assert.throws(() => inspectArchive(Buffer.from('not gzip')));
});
test('archive inspection rejects duplicate members and file/parent collisions before extraction', () => {
  assert.throws(() => createArchive([...fixture(), fixture()[0]]));
  assert.throws(() => createArchive([{ path: 'src/x', data: Buffer.from('a') }, { path: 'src/x/child', data: Buffer.from('b') }]));
});
function transactionFixture(failure) {
  const events = [];
  const steps = Object.fromEntries(['stop', 'backup', 'probation', 'activate', 'migrate', 'expose', 'publicHealth', 'commit', 'retain', 'rollback', 'restartOld'].map(name => [name, async () => { events.push(name); if (name === failure) throw new Error(name + ' failed'); }]));
  return { events, steps };
}
test('transaction validates isolated probation before activation and public exposure', async () => {
  const { events, steps } = transactionFixture(); await updateTransaction(steps);
  assert.deepEqual(events, ['stop', 'backup', 'probation', 'activate', 'migrate', 'expose', 'publicHealth', 'commit']);
});
test('pre-exposure migration/activation failures restore source and data before restarting old services', async () => {
  for (const failure of ['activate', 'migrate']) {
    const { events, steps } = transactionFixture(failure); await assert.rejects(updateTransaction(steps), new RegExp(failure));
    assert.deepEqual(events.slice(-3), ['stop', 'rollback', 'restartOld']); assert.ok(!events.includes('expose'));
  }
});
test('failed isolated probation leaves the original database/source in place and restarts old services', async () => {
  const { events, steps } = transactionFixture('probation'); await assert.rejects(updateTransaction(steps), /probation/);
  assert.deepEqual(events, ['stop', 'backup', 'probation', 'stop', 'restartOld']);
});
test('after any public start attempt, failures retain accepted writes and never restore the older database', async () => {
  for (const failure of ['expose', 'publicHealth', 'commit']) {
    const { events, steps } = transactionFixture(failure), acceptedPayments = [];
    const originalExpose = steps.expose;
    steps.expose = async () => { acceptedPayments.push('newly-accepted-payment'); await originalExpose(); };
    steps.rollback = async () => { events.push('rollback'); acceptedPayments.length = 0; };
    await assert.rejects(updateTransaction(steps), /newest source\/database were retained/);
    assert.deepEqual(acceptedPayments, ['newly-accepted-payment']); assert.equal(events.at(-1), 'retain'); assert.ok(!events.includes('rollback')); assert.ok(!events.includes('restartOld')); assert.equal(events.filter(name => name === 'stop').length, 1);
  }
});
test('backup failure restarts old services without attempting a nonexistent snapshot restore', async () => {
  const { events, steps } = transactionFixture('backup'); await assert.rejects(updateTransaction(steps), /backup/);
  assert.deepEqual(events, ['stop', 'backup', 'stop', 'restartOld']);
});
test('a partial stop or source activation failure still attempts old-service recovery', async () => {
  const { events, steps } = transactionFixture(); let stops = 0;
  steps.stop = async () => { events.push('stop'); if (++stops === 1) throw new Error('partial stop'); };
  await assert.rejects(updateTransaction(steps), /partial stop/); assert.deepEqual(events, ['stop', 'stop', 'restartOld']);
  const next = transactionFixture('activate'); await assert.rejects(updateTransaction(next.steps), /activate/);
  assert.deepEqual(next.events.slice(-3), ['stop', 'rollback', 'restartOld']);
});
test('rollback failure is surfaced alongside the original error and never claims successful recovery', async () => {
  const { events, steps } = transactionFixture('migrate'); steps.rollback = async () => { events.push('rollback'); throw new Error('restore failed'); };
  await assert.rejects(updateTransaction(steps), error => error instanceof AggregateError && error.errors.length === 2 && /operator/.test(error.message));
  assert.equal(events.at(-1), 'rollback'); assert.ok(!events.includes('restartOld'));
});
test('real directory promotion rolls back the old tree and tolerates a failed second rename', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-source-switch-'));
  const target = join(root, 'current'), staged = join(root, 'staged'), previous = join(root, 'previous');
  try {
    mkdirSync(target); writeFileSync(join(target, 'version'), 'old'); mkdirSync(staged); writeFileSync(join(staged, 'version'), 'new');
    const source = sourceSwitcher(target, staged, previous); source.activate(); assert.equal(readFileSync(join(target, 'version'), 'utf8'), 'new'); source.rollback(); assert.equal(readFileSync(join(target, 'version'), 'utf8'), 'old'); assert.ok(!existsSync(previous));
    const missing = sourceSwitcher(target, staged, previous); assert.throws(() => missing.activate()); assert.ok(!existsSync(target)); missing.rollback(); assert.equal(readFileSync(join(target, 'version'), 'utf8'), 'old');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('successful source commit removes only the previous tree while retaining the new source', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-source-commit-'));
  try {
    const target = join(root, 'current'), staged = join(root, 'staged'), previous = join(root, 'previous');
    mkdirSync(target); writeFileSync(join(target, 'version'), 'old'); mkdirSync(staged); writeFileSync(join(staged, 'version'), 'new');
    const source = sourceSwitcher(target, staged, previous); source.activate(); source.discardPrevious(); assert.ok(!existsSync(previous)); assert.equal(readFileSync(join(target, 'version'), 'utf8'), 'new');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('stage validation uses a separate DynamicUser/network namespace and masks all live application state', () => {
  const args = sandboxArguments({ unit: 'nexus-radius-validate-123-1', source: '/opt/.accel-radius-stage-abcdef', node: '/usr/local/bin/accel-radius-node', args: ['--test', 'tests/service.test.mjs'] });
  for (const property of ['DynamicUser=yes', 'PrivateNetwork=yes', 'PrivateTmp=yes', 'ProtectSystem=strict', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=']) assert.ok(args.includes(property));
  const mask = args.find(value => value.startsWith('InaccessiblePaths=')); assert.match(mask, /\/etc\/accel-radius/); assert.match(mask, /\/var\/lib\/accel-radius/); assert.match(mask, /\/var\/backups\/accel-radius/);
  const unset = args.find(value => value.startsWith('UnsetEnvironment=')); for (const key of ['ADMIN_PASSWORD', 'ENCRYPTION_KEY', 'DATABASE_PATH', 'RADIUS_API_TOKEN']) assert.ok(unset.includes(key));
  assert.ok(!args.includes('accel-radius')); assert.ok(!args.some(value => value.startsWith('--setenv=HOME=/var/lib')));
  assert.throws(() => sandboxArguments({ unit: 'evil\nUser=root', source: '/opt/.accel-radius-stage-abcdef', node: '/usr/local/bin/accel-radius-node', args: [] }));
});
test('candidate sandbox reads only a bound private seed and writes its separate private StateDirectory', () => {
  const args = sandboxArguments({ unit: 'nexus-radius-probe-123-1', source: '/opt/.accel-radius-stage-abcdef', node: '/usr/local/bin/accel-radius-node', args: ['/usr/local/lib/accel-radius-updater/probe-release.mjs', '/opt/.accel-radius-stage-abcdef'], probeSeed: '/var/lib/nexus-radius-update-seeds/seed-Abc123', stateName: 'nexus-radius-probe-123-1' });
  assert.ok(args.includes('BindReadOnlyPaths=/var/lib/nexus-radius-update-seeds/seed-Abc123:/run/nexus-update-seed')); assert.ok(args.includes('StateDirectory=nexus-radius-probe-123-1')); assert.ok(args.includes('StateDirectoryMode=0700'));
  assert.ok(!args.some(value => /^ReadWritePaths=.*\/var\/lib\/accel-radius(?:\s|$)/.test(value)));
  assert.throws(() => sandboxArguments({ unit: 'nexus-radius-probe-123-1', source: '/opt/.accel-radius-stage-abcdef', node: '/usr/local/bin/accel-radius-node', args: [], probeSeed: '/etc', stateName: 'nexus-radius-probe-123-1' }));
});
test('candidate FreeRADIUS configuration rewrites only its copy to sandbox paths and identity', () => {
  const original = 'raddbdir = /etc/freeradius/3.0\nconfdir = ${raddbdir}\nlogdir = /var/log/freeradius\nrun_dir = /run/freeradius\nsecurity {\n  user = freerad\n  group = freerad\n}\n';
  const state = '/var/lib/nexus-radius-probe-123-1', value = probeRadiusConfig(original, { directory: `${state}/probe-radius`, state, identity: 'nexus-radius-probe-123' });
  assert.ok(value.includes(`raddbdir = ${state}/probe-radius`)); assert.ok(value.includes(`confdir = ${state}/probe-radius`)); assert.ok(value.includes(`logdir = ${state}/radius-log`)); assert.ok(value.includes(`run_dir = ${state}/radius-run`)); assert.ok(value.includes('user = nexus-radius-probe-123')); assert.ok(value.includes('group = nexus-radius-probe-123'));
  assert.ok(original.includes('user = freerad'));
});
