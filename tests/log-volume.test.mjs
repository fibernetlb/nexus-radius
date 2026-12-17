import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { inspectLogVolume } from '../src/log-volume.mjs';

const parent = '/var/lib/accel-radius', db = parent + '/nexus.sqlite', path = parent + '/logs';
const root = '1 0 8:1 / / ro,relatime - ext4 /dev/sda1 rw\n';
const log = '48 1 8:17 / ' + path + ' rw,nosuid shared:2 - ext4 /dev/sdb1 rw,errors=remount-ro\n';
const GiB = 1024 ** 3;

function fixture() {
  const state = {
    mounts: root + log, rootDev: 0x801, parentDev: 0x802, resolved: path,
    dir: { dev: 0x811, ino: 2, uid: 993, mode: 0o40700, isDirectory: () => true },
    disk: { rdev: 0x811, isBlockDevice: () => true },
    stats: { bsize: 4096, blocks: 16 * GiB / 4096, bavail: 3 * GiB / 4096, bfree: 4 * GiB / 4096 },
    calls: []
  };
  const fs = {
    readFileSync(file) {
      state.calls.push(file);
      assert.equal(file, '/proc/self/mountinfo');
      return state.mounts;
    },
    lstatSync(file) {
      state.calls.push(file);
      assert.equal(file, state.resolved);
      return { ...state.dir };
    },
    realpathSync: () => state.canonical || state.resolved,
    statSync(file) {
      if (file === '/') return { dev: state.rootDev };
      if (file === '/dev/sdb1') return state.disk;
      assert.equal(file + '/logs', state.resolved);
      return { dev: state.parentDev };
    },
    accessSync(file, mask) {
      assert.equal(file, state.resolved);
      assert.equal(mask, constants.R_OK | constants.W_OK | constants.X_OK);
      if (state.denied) throw Object.assign(Error(), { code: 'EACCES' });
    },
    statfsSync(file) {
      assert.equal(file, state.resolved);
      return state.stats;
    }
  };
  state.inspect = (file = db) => inspectLogVolume(file, { fs, platform: 'linux', uid: 993 });
  return state;
}

test('no log drive, hot mount, and removal are detected on each inspection without creating files', () => {
  const f = fixture();
  f.mounts = root;
  assert.deepEqual(f.inspect(), {
    ready: false, path, reason: 'not_mounted', free_bytes: null, total_bytes: null, device: null
  });
  assert.deepEqual(f.calls, ['/proc/self/mountinfo']);
  f.mounts += log;
  // No directory listing or access to ext4 lost+found is needed.
  assert.deepEqual(f.inspect(), {
    ready: true, path, reason: null, free_bytes: 3 * GiB, total_bytes: 16 * GiB, device: '/dev/sdb1'
  });
  f.mounts = root;
  assert.equal(f.inspect().reason, 'not_mounted');
  assert.equal(f.inspect(':memory:').reason, 'unavailable');
  assert.equal(inspectLogVolume(db, { platform: 'win32' }).reason, 'unsupported');
});

test('requires the exact mountpoint and handles escaped paths and optional mountinfo fields', () => {
  const f = fixture();
  f.mounts = root + log.replace(path, path + '/child');
  assert.equal(f.inspect().reason, 'not_mounted');
  f.mounts = root + log.replace(path, '/var/lib/my\\040app/logs').replace('ext4', 'xfs');
  f.resolved = '/var/lib/my app/logs';
  assert.equal(f.inspect('/var/lib/my app/app.sqlite').ready, true);
});

test('rejects remote, virtual, subdirectory, stacked and non-block mounts', () => {
  for (const line of [
    log.replace('ext4', 'nfs4'), log.replace('ext4', 'tmpfs'), log.replace('ext4', 'overlay'),
    log.replace('/dev/sdb1', 'server:/logs'), log.replace('/dev/sdb1', '/dev/loop0'),
    log.replace(' / ', ' /some/folder '), log + log
  ]) {
    const f = fixture();
    f.mounts = root + line;
    assert.equal(f.inspect().reason, 'unsupported', line);
    assert.deepEqual(f.calls, ['/proc/self/mountinfo']);
  }
  const f = fixture();
  f.disk.isBlockDevice = () => false;
  assert.equal(f.inspect().reason, 'unsupported');
});

test('compares the mount identity with the app state, root, and block device', () => {
  for (const key of ['rootDev', 'parentDev']) {
    const f = fixture();
    f[key] = f.dir.dev;
    assert.equal(f.inspect().reason, 'not_mounted');
  }
  const f = fixture();
  f.mounts = root + log.replace('8:17', '8:18');
  assert.equal(f.inspect().reason, 'unavailable');
  f.mounts = root + log;
  f.disk.rdev = 0x812;
  assert.equal(f.inspect().reason, 'unavailable');
  f.mounts = root + log.replace('ext4', 'btrfs');
  assert.equal(f.inspect().ready, true);
  f.mounts += '49 1 0:39 /state /var/lib rw - btrfs /dev/sdb1 rw\n';
  assert.equal(f.inspect().reason, 'unsupported');
});

test('requires a private, service-owned, writable directory without symlinks', () => {
  for (const patch of [{ uid: 0 }, { mode: 0o40750 }, { mode: 0o40500 }, { isDirectory: () => false }]) {
    const f = fixture();
    Object.assign(f.dir, patch);
    assert.equal(f.inspect().reason, 'unsafe_permissions');
  }
  const f = fixture();
  f.canonical = '/elsewhere/logs';
  assert.equal(f.inspect().reason, 'unsafe_permissions');
  f.canonical = path;
  f.denied = true;
  assert.equal(f.inspect().reason, 'unsafe_permissions');
  f.denied = false;
  for (const option of ['rw,nosuid', 'rw,errors']) {
    f.mounts = root + log.replace(option, 'ro');
    assert.equal(f.inspect().reason, 'unsafe_permissions');
  }
});

test('requires more than 2 GiB available to the service and fails closed on invalid or changing data', () => {
  const f = fixture();
  f.stats.bavail = 2 * GiB / 4096;
  assert.deepEqual(f.inspect(), {
    ready: false, path, reason: 'low_space', free_bytes: 2 * GiB, total_bytes: 16 * GiB, device: '/dev/sdb1'
  });
  f.stats.bavail++;
  assert.equal(f.inspect().ready, true);
  f.stats.bavail = NaN;
  assert.equal(f.inspect().reason, 'unavailable');
  f.stats = { get bsize() { f.dir.dev = f.parentDev; return 4096; }, blocks: 1e6, bavail: 9e5 };
  assert.equal(f.inspect().reason, 'unavailable');
  f.mounts = 'incomplete';
  assert.equal(f.inspect().reason, 'unavailable');
});
