import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialVault } from './vault.js';

test('recovery derives a fresh compliant secret instead of reusing configured credentials', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'recovery-vault-'));
  const key = randomBytes(32);
  const originalEmail = process.env.AUTOAPPLY_EMAIL;
  const originalPassword = process.env.AUTOAPPLY_PASSWORD;
  process.env.AUTOAPPLY_EMAIL = 'fixture@example.test';
  process.env.AUTOAPPLY_PASSWORD = 'ConfiguredFixture!93';
  try {
    const vault = new CredentialVault(directory, key);
    const tenant = 'workday:fixture';
    const previous = vault.ensure(tenant, 'fixture@example.test').credential;
    assert.equal(previous.password, process.env.AUTOAPPLY_PASSWORD);
    const pending = vault.requestRecovery(tenant, previous.email)!;
    assert.notEqual(pending.password, previous.password);
    assert(pending.password.length >= 12);
    assert(/[A-Z]/.test(pending.password) && /[a-z]/.test(pending.password) && /[0-9]/.test(pending.password) && /[!@#]/.test(pending.password));
    assert(!/(.)\1/.test(pending.password));
    const reopened = new CredentialVault(directory, key);
    assert.equal(reopened.requestRecovery(tenant, previous.email)?.password, pending.password, 'Pending revision retains its secret across restart');
    assert.equal(reopened.get(tenant)?.password, previous.password, 'Request does not replace the usable credential');
    assert(reopened.reserveRecoverySubmit(tenant));
    assert.equal(new CredentialVault(directory, key).reserveRecoverySubmit(tenant), false);
    reopened.confirmRecovery(tenant);
    assert.equal(new CredentialVault(directory, key).get(tenant)?.password, pending.password);
    for (const name of readdirSync(directory)) assert(!readFileSync(path.join(directory, name), 'utf8').includes(pending.password));
  } finally {
    if (originalEmail === undefined) delete process.env.AUTOAPPLY_EMAIL; else process.env.AUTOAPPLY_EMAIL = originalEmail;
    if (originalPassword === undefined) delete process.env.AUTOAPPLY_PASSWORD; else process.env.AUTOAPPLY_PASSWORD = originalPassword;
    rmSync(directory, { recursive: true, force: true });
  }
});
