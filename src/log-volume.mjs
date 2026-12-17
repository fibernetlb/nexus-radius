import nodeFs, { constants } from 'node:fs';
import nativePath, { posix } from 'node:path';

const MIN_FREE = 2 * 1024 ** 3;
const LOCAL_FILESYSTEMS = new Set(['ext4', 'xfs', 'btrfs']);

// Linux escapes whitespace and backslashes inside mountinfo fields.
function unescapeField(value) {
  return value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

function readMounts(fs) {
  return fs.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => {
    const fields = line.split(' ');
    const separator = fields.indexOf('-', 6);
    if (separator < 6 || fields.length < separator + 4) throw Error('Invalid mount record');
    return {
      id: fields[2], root: unescapeField(fields[3]), path: unescapeField(fields[4]),
      options: fields[5].split(','), type: fields[separator + 1],
      source: unescapeField(fields[separator + 2]), superOptions: fields[separator + 3].split(',')
    };
  });
}

// Linux dev_t stores the upper bits of the minor number above the major number.
function deviceId(dev) {
  return ((dev >>> 8) & 0xfff) + ':' + ((dev & 0xff) | ((dev >>> 12) & 0xfff00));
}

// This is a fresh, read-only probe. Never create a fallback folder on the app volume.
export function inspectLogVolume(dbPath, {
  fs = nodeFs, platform = process.platform, uid = process.geteuid?.()
} = {}) {
  const paths = platform === 'linux' ? posix : nativePath;
  const hasDb = typeof dbPath === 'string' && dbPath.length > 0 && dbPath !== ':memory:';
  const parent = hasDb ? paths.dirname(paths.resolve(dbPath)) : '/var/lib/accel-radius';
  const path = hasDb ? paths.join(parent, 'logs') : '/var/lib/accel-radius/logs';
  const unavailable = reason => ({ ready: false, path, reason, free_bytes: null, total_bytes: null, device: null });
  if (!hasDb) return unavailable('unavailable');
  if (platform !== 'linux') return unavailable('unsupported');

  try {
    const mounts = readMounts(fs);
    const matches = mounts.filter(entry => entry.path === path);
    if (!matches.length) return unavailable('not_mounted');
    const [mount] = matches;
    if (matches.length !== 1 || mount.root !== '/' || !LOCAL_FILESYSTEMS.has(mount.type) ||
        !mount.source.startsWith('/dev/') || posix.normalize(mount.source) !== mount.source ||
        /^\/dev\/(?:loop|nbd|ram|zram|rbd)\d/.test(mount.source)) return unavailable('unsupported');
    if (!mount.options.includes('rw') || !mount.superOptions.includes('rw')) return unavailable('unsafe_permissions');

    const dir = fs.lstatSync(path);
    if (!dir.isDirectory() || fs.realpathSync(path) !== path) return unavailable('unsafe_permissions');
    if (dir.dev === fs.statSync(parent).dev || dir.dev === fs.statSync('/').dev) return unavailable('not_mounted');
    if (deviceId(dir.dev) !== mount.id) return unavailable('unavailable');
    const device = fs.statSync(mount.source);
    if (!device.isBlockDevice()) return unavailable('unsupported');
    // Btrfs subvolumes can have distinct st_dev values on the same filesystem.
    if (mount.type === 'btrfs') {
      if (mounts.some(other => other.source === mount.source && other.path !== path)) return unavailable('unsupported');
    } else if (device.rdev !== dir.dev) return unavailable('unavailable');

    if (dir.uid !== uid || (dir.mode & 0o7777) !== 0o700) return unavailable('unsafe_permissions');
    fs.accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
    const { bsize, bavail, blocks } = fs.statfsSync(path);
    const free_bytes = bsize * bavail, total_bytes = bsize * blocks;
    if (!Number.isSafeInteger(free_bytes) || !Number.isSafeInteger(total_bytes) ||
        free_bytes < 0 || total_bytes <= 0 || free_bytes > total_bytes) return unavailable('unavailable');
    const current = fs.lstatSync(path);
    if (current.dev !== dir.dev || current.ino !== dir.ino) return unavailable('unavailable');
    const ready = free_bytes > MIN_FREE;
    return { ready, path, reason: ready ? null : 'low_space', free_bytes, total_bytes, device: mount.source };
  } catch (error) {
    return unavailable(['EACCES', 'EPERM', 'EROFS', 'ELOOP'].includes(error.code) ? 'unsafe_permissions' : 'unavailable');
  }
}
