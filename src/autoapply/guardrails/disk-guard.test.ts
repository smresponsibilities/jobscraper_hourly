import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ARTIFACT_MAX_AGE_MS,
  assertSufficientDiskSpace,
  checkAndPruneDiskSpace,
  pruneStaleArtifacts,
} from './disk-guard.js';

void test('TKT-701: pruneStaleArtifacts removes entries older than 48h and preserves recent ones', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-guard-prune-'));
  try {
    const staleDir = path.join(root, 'playwright-old');
    const freshDir = path.join(root, 'playwright-fresh');
    const unrelatedOld = path.join(root, 'unrelated-keep');
    fs.mkdirSync(staleDir);
    fs.mkdirSync(freshDir);
    fs.mkdirSync(unrelatedOld);

    const nowMs = Date.now();
    const staleTime = new Date(nowMs - DEFAULT_ARTIFACT_MAX_AGE_MS - 60_000);
    const freshTime = new Date(nowMs - 60_000);
    fs.utimesSync(staleDir, staleTime, staleTime);
    fs.utimesSync(unrelatedOld, staleTime, staleTime);
    fs.utimesSync(freshDir, freshTime, freshTime);

    const res = pruneStaleArtifacts([{ dir: root, scopedPrefixesOnly: true }], nowMs);
    assert.equal(res.prunedPaths.includes(staleDir), true);
    assert.equal(fs.existsSync(staleDir), false);
    assert.equal(fs.existsSync(freshDir), true);
    assert.equal(fs.existsSync(unrelatedOld), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('TKT-701: assertSufficientDiskSpace aborts when free disk space is below threshold and passes when healthy', () => {
  const tmpTarget = os.tmpdir();
  const minBytes = 2 * 1024 ** 3;

  assert.throws(
    () =>
      assertSufficientDiskSpace({
        targetDirs: [tmpTarget],
        pruneTargets: [],
        minFreeBytes: minBytes,
        statfsSyncFn: () => ({ bavail: 100, bsize: 1024 * 1024 }), // 100 MB
      }),
    /ENOSPC_GUARD/
  );

  const okRes = checkAndPruneDiskSpace({
    targetDirs: [tmpTarget],
    pruneTargets: [],
    minFreeBytes: minBytes,
    statfsSyncFn: () => ({ bavail: 6 * 1024, bsize: 1024 * 1024 }), // 6 GB
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.belowThresholdPaths.length, 0);
});
