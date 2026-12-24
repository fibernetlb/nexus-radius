import { randomBytes, scryptSync, timingSafeEqual, createHash, createCipheriv, createDecipheriv } from 'node:crypto';

export const randomId = () => randomBytes(16).toString('hex');
export const tokenHash = value => createHash('sha256').update(String(value)).digest('hex');
export function normalizeOperatorLogin(value) {
  const login = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const valid = login.includes('@') ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(login) : /^[a-z0-9][a-z0-9._-]{0,63}$/.test(login);
  if (!valid || login.length > 254) throw Object.assign(new Error('Use a username or a valid email address.'), {status:400});
  return login;
}
export function resellerPassword(value) {
  if (typeof value !== 'string' || !value.length || value.length > 1024 ||
      /[\x00-\x1f\x7f]/.test(value) || !value.isWellFormed())
    throw Object.assign(new Error('Use 1–1024 characters without control characters.'), {status:400});
  return value;
}
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `scrypt:${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
export function verifyPassword(password, encoded) {
  try {
    const [scheme, salt, hash] = encoded.split(':');
    if (scheme !== 'scrypt' || !/^[a-f0-9]{128}$/.test(hash)) return false;
    return timingSafeEqual(Buffer.from(hash, 'hex'), scryptSync(String(password), salt, 64));
  } catch { return false; }
}
export function secretBox(key) {
  if (!/^[a-fA-F0-9]{64}$/.test(key ?? '')) throw new Error('ENCRYPTION_KEY must contain exactly 64 hexadecimal characters');
  const raw = Buffer.from(key, 'hex');
  return {
    encrypt(value) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', raw, iv);
      const data = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
      return ['v1', iv.toString('hex'), cipher.getAuthTag().toString('hex'), data.toString('hex')].join(':');
    },
    decrypt(value) {
      const [version, iv, tag, data] = value.split(':');
      if (version !== 'v1') throw new Error('Unsupported encrypted secret');
      const cipher = createDecipheriv('aes-256-gcm', raw, Buffer.from(iv, 'hex'));
      cipher.setAuthTag(Buffer.from(tag, 'hex'));
      return Buffer.concat([cipher.update(Buffer.from(data, 'hex')), cipher.final()]).toString('utf8');
    }
  };
}
