import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('NAS client apply validates staged config, serializes maintenance, preserves other files and rolls back failed activation', { skip: process.platform !== 'linux' }, () => {
  const result = spawnSync('/usr/bin/python3', ['-B', fileURLToPath(new URL('../deploy/update/nas-sync.test.py', import.meta.url))], { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
  assert.equal(result.status, 0, (result.stderr || result.stdout || result.error?.message || '').slice(-12000));
});
