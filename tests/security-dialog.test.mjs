import test from 'node:test';
import assert from 'node:assert/strict';
import { factorInput, verificationRejected, showSecurityDialog } from '../public/security-dialog.js';

test('dashboard proof sends exactly one field and preserves leading zeroes',()=>{
  assert.deepEqual(factorInput(' 000042 '),{code:'000042'});
  assert.deepEqual(factorInput('  AABBCC-112233-445566-DDEEFF '),{recovery_code:'AABBCC-112233-445566-DDEEFF'});
});

test('a failed authenticator proof can be retried without suppressing session expiration',()=>{
  const endpoint='/reference/settings/two-factor-auth/confirm';
  for(const code of ['TOTP_PASSWORD_INVALID','TOTP_INVALID','TOTP_REQUIRED']) {
    assert.equal(verificationRejected(endpoint,code),true);
    assert.equal(verificationRejected('/auth/login',code),false);
    assert.equal(verificationRejected('/reference/settings/two-factor-auth',code),false);
  }
  assert.equal(verificationRejected(endpoint,undefined),false);
  assert.equal(verificationRejected(endpoint,'UNAUTHORIZED'),false);
});

test('server controls are only offered to signed-in administrators',()=>{
  for(const actor of [null,{role:'reseller'},{role:'reseller',read_only:true}]) {
    assert.throws(()=>showSecurityDialog({actor}),/Administrator access required/);
  }
});
