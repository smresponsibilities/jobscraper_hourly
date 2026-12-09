// tests for T5 owner-token reaping selection (pure logic)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  extractOwnerToken,
  recordOwnerToken,
  loadOwnerTokens,
  liveOwnerTokens,
  selectOwnedOrphans,
} from './owner-token.js';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'owner-token-'));
}

const chrome = (pid: number, ppid: number, commandLine: string) => ({ pid, parentPid: ppid, name: 'chrome.exe', commandLine });

test('T5: token-bearing orphan of a dead worker is reapable; live-worker token is protected', () => {
  const deadWorker = chrome(101, 99999999, '"chrome.exe" --headless=new --autoapply-owner=aaaaaaaa-1111-2222-3333-444444444444 --user-data-dir=C:\\tmp\\p1');
  const liveWorker = chrome(102, 99999999, '"chrome.exe" --headless=new --autoapply-owner=bbbbbbbb-1111-2222-3333-444444444444 --user-data-dir=C:\\tmp\\p2');
  const decision = selectOwnedOrphans([deadWorker, liveWorker], new Set([5000]), new Set(['bbbbbbbb-1111-2222-3333-444444444444']), new Set(['aaaaaaaa-1111-2222-3333-444444444444']));
  assert.deepEqual(decision.reapable, [101]);
  assert.deepEqual(decision.protectedLiveOwner, [102]);
});

test('T5: PID reuse fails safe — a reused owner pid protects the tree', () => {
  // Registry says worker pid 500 owned the token; 500 is dead as a worker but
  // the pid is live again (some other process). The reaper must not kill.
  const reused = chrome(103, 99999999, '"chrome.exe" --autoapply-owner=cccccccc-1111-2222-3333-444444444444 --user-data-dir=C:\\tmp\\p3');
  const decision = selectOwnedOrphans([reused], new Set([500]), new Set(['cccccccc-1111-2222-3333-444444444444']));
  assert.deepEqual(decision.reapable, []);
  assert.deepEqual(decision.protectedLiveOwner, [103]);
});

test('T5: untracked browsers survive even with automation markers', () => {
  const untrackedOurs = chrome(201, 99999999, '"chrome.exe" --headless=new --user-data-dir=D:\\Jobscraper-next\\state\\autoapply\\browser-profile-lane-1');
  const unrelated = chrome(202, 99999999, '"chrome.exe" --headless=new --selenium-grid-tool=C:\\other-app');
  const personal = chrome(203, 99999999, '"chrome.exe" --profile-directory="Default" --homepage=https://mail.google.com');
  const child = chrome(204, 201, '"chrome.exe" --type=renderer');
  const decision = selectOwnedOrphans([untrackedOurs, unrelated, personal, child], new Set([201, 202, 203]), new Set());
  assert.equal(decision.reapable.length, 0);
  assert.deepEqual(decision.protectedLiveParent, [204]);
  assert.deepEqual(decision.protectedPersonalProfile, [203]);
  assert.ok(!decision.reapable.includes(202), 'unrelated headless chrome must survive');
  assert.ok(!decision.reapable.includes(203), 'personal default-profile chrome must survive');
});

test('T5: registry round-trip — record, load latest, live filter', () => {
  const root = tempRoot();
  try {
    const registry = path.join(root, 'browser-owner-registry.jsonl');
    const t1a = 'aaaaaaaa-0000-0000-0000-000000000001';
    const t2 = 'bbbbbbbb-0000-0000-0000-000000000002';
    const t1b = 'cccccccc-0000-0000-0000-000000000003';
    recordOwnerToken(registry, { token: t1a, workerPid: 111, at: new Date().toISOString() });
    recordOwnerToken(registry, { token: t2, workerPid: 222, at: new Date().toISOString() });
    recordOwnerToken(registry, { token: t1b, workerPid: 333, at: new Date().toISOString() }); // relaunch wins
    const tokens = loadOwnerTokens(registry);
    assert.equal(tokens.get(t1a), 111);
    assert.equal(tokens.get(t2), 222);
    const live = liveOwnerTokens(registry, pid => pid === 222);
    assert.deepEqual([...live].sort(), [t2]);
    assert.equal(extractOwnerToken(`chrome --autoapply-owner=${t1b} --x`), t1b);
    assert.equal(extractOwnerToken('chrome --nothing'), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unknown token is not a registered dead owner; live owner always wins', () => {
  const token = 'dddddddd-0000-0000-0000-000000000004';
  const browser = chrome(401, 999999, 'chrome --autoapply-owner=' + token);
  assert.deepEqual(selectOwnedOrphans([browser], new Set(), new Set()).reapable, []);
  assert.deepEqual(selectOwnedOrphans([browser], new Set(), new Set([token]), new Set([token])).reapable, []);
  assert.deepEqual(selectOwnedOrphans([browser], new Set(), new Set(), new Set([token])).reapable, [401]);
});
