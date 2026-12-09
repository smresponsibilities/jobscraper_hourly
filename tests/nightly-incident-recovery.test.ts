import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gateAdmission, poolFingerprint, readGateCooldown, writeGateCooldown } from '../scripts/lib/gate-admission.js';
import { openQueueDatabase, isQueueBusy } from '../src/autoapply/queue-connection.js';

test('incident: gate admits zero when another worker owns the only lane', () => {
  assert.equal(gateAdmission(2 * 1024 ** 3, 1, 1, 3), 0);
  assert.equal(gateAdmission(4 * 1024 ** 3, 3, 1, 3), 2);
  assert.equal(gateAdmission(0.88 * 1024 ** 3, 4, 0, 2), 0);
  assert.equal(gateAdmission(NaN, 4, 0, 2), 0);
});

test('incident: unchanged pool cooldown persists; new eligible IDs or expiry permit fresh check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cooldown-'));
  try {
    const file = path.join(dir, 'cooldown.json');
    const a = poolFingerprint(['b','a'], ['lever','ashby'], 100);
    assert.equal(a, poolFingerprint(['a','b'], ['ashby','lever'], 100));
    const now = 123456;
    writeGateCooldown(file, {fingerprint:a, reason:'no_progress', untilMs:now+1800_000});
    assert.equal(readGateCooldown(file,a,now)?.reason,'no_progress');
    assert.equal(readGateCooldown(file,poolFingerprint(['a','b','c'], ['lever','ashby'], 100),now),undefined);
    assert.equal(readGateCooldown(file,a,now+1800_000),undefined);
    fs.writeFileSync(file,'broken');
    assert.equal(readGateCooldown(file,a,now),undefined);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('incident: busy timeout is applied to every queue connection; only lock errors are retryable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'queue-busy-'));
  const file = path.join(dir,'fixture.sqlite');
  try {
    const writer = openQueueDatabase(file,false,50);
    try {
      writer.exec('CREATE TABLE fixture(id INTEGER PRIMARY KEY)');
      assert.equal((writer.prepare('PRAGMA busy_timeout').get() as {timeout:number}).timeout,50);
      const reader = openQueueDatabase(file,true,100);
      try { assert.equal((reader.prepare('PRAGMA busy_timeout').get() as {timeout:number}).timeout,100); }
      finally {reader.close();}
      assert.equal(isQueueBusy(new Error('database is locked')),true);
      assert.equal(isQueueBusy(new Error('no such table')),false);
      assert.equal(isQueueBusy({errcode:517}),true);
    } finally {writer.close();}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
