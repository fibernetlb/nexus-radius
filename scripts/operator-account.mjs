// Change an operator login/password without putting the password in command arguments.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { hashPassword, normalizeOperatorLogin, randomId } from '../src/security.mjs';

const current = process.argv[2];
if (!current) throw Error('Usage: node --env-file=/etc/accel-radius/environment scripts/operator-account.mjs CURRENT_LOGIN [NEW_LOGIN] < /secure/password-file');
const next = normalizeOperatorLogin(process.argv[3] ?? current);
const source = process.env.DATABASE_PATH;
if (!source || !existsSync(source)) throw Error('DATABASE_PATH must refer to an existing application database.');
let input = '';
for await (const chunk of process.stdin) { input += chunk; if (input.length > 1024) throw Error('Password is too long.'); }
const password = input.replace(/\r?\n$/, '');
const db = new DatabaseSync(source);
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
try {
  const operator = db.prepare('SELECT id,role,reseller_id FROM operators WHERE email=? COLLATE NOCASE').get(current);
  if (!operator) throw Error('Operator not found.');
  const minimum = operator.role === 'admin' ? 8 : 12;
  if (password.length < minimum || password.length > 256 || /[\u0000-\u001f\u007f]/.test(password)) throw Error(`Use a password of ${minimum} to 256 characters without control characters.`);
  const digest = hashPassword(password);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE operators SET email=?,password_hash=? WHERE id=?').run(next, digest, operator.id);
    db.prepare('DELETE FROM login_sessions WHERE operator_id=?').run(operator.id);
    db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?)').run(randomId(), operator.id, operator.reseller_id, 'Operator credentials changed', `Login updated to ${next}; previous sessions revoked`, new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    if (/UNIQUE constraint/.test(error.message)) throw Error('The requested login is already assigned to another operator.');
    throw error;
  }
  console.log('Operator credentials updated. All previous sessions for this account were revoked.');
} finally { db.close(); }
