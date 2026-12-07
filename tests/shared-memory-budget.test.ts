// tests/shared-memory-budget.test.ts
// P8: one shared RAM budget across gate and drain. Run:
//   node --import tsx --test tests/shared-memory-budget.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  registerMemoryConsumer,
  releaseMemoryConsumer,
  summarizeSharedMemoryBudget,
} from '../src/autoapply/shared-memory-budget.js';

const alive = (pid: number): boolean => pid > 0;

test('P8: admission subtracts other live consumers, floors at 1, ignores self', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-budget-'));
  try {
    const registry = path.join(root, 'ram-consumers.json');
    registerMemoryConsumer(registry, 'gate-run', 101, 2);
    registerMemoryConsumer(registry, 'drain-run', 202, 1);

    // A third consumer admits what the machine recommends minus the others.
    const summary = summarizeSharedMemoryBudget(registry, 4, {
      registryPath: registry,
      isPidAlive: pid => pid === 101 || pid === 202,
      selfId: 'worker-3',
    });
    assert.equal(summary.activeLanesFromOtherConsumers, 3);
    assert.equal(summary.admittedLanes, 1, '4 recommended - 3 active elsewhere, floored at 1');
    assert.equal(summary.consumers.length, 2);

    // Self-exclusion: the gate registered 2 lanes and must not subtract itself.
    const selfSummary = summarizeSharedMemoryBudget(registry, 4, {
      registryPath: registry,
      isPidAlive: () => true,
      selfId: 'gate-run',
    });
    assert.equal(selfSummary.activeLanesFromOtherConsumers, 1, 'only the drain counts as "other"');
    assert.equal(selfSummary.admittedLanes, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P8: dead consumers are ignored; release removes; floor never drops below 1', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-budget-'));
  try {
    const registry = path.join(root, 'ram-consumers.json');
    registerMemoryConsumer(registry, 'dead-worker', 99999999, 4);
    const summary = summarizeSharedMemoryBudget(registry, 2, {
      registryPath: registry,
      isPidAlive: () => false,
    });
    assert.equal(summary.admittedLanes, 2, 'a dead consumer must not shrink the budget');
    assert.equal(summary.consumers.length, 0, 'stale dead entries are pruned');

    registerMemoryConsumer(registry, 'live-worker', process.pid, 4);
    const overSubscribed = summarizeSharedMemoryBudget(registry, 1, {
      registryPath: registry,
      isPidAlive: pid => pid === process.pid,
      selfId: 'someone-else',
    });
    assert.equal(overSubscribed.admittedLanes, 1, 'floor of 1: admission never reaches 0');

    releaseMemoryConsumer(registry, 'live-worker');
    const released = summarizeSharedMemoryBudget(registry, 3, {
      registryPath: registry,
      isPidAlive: pid => pid === process.pid,
    });
    assert.equal(released.consumers.length, 0, 'released + dead entries are not live consumers');
    assert.equal(released.admittedLanes, 3);

    // Re-registering the same id refreshes instead of double-counting.
    registerMemoryConsumer(registry, 'refresh', process.pid, 1);
    registerMemoryConsumer(registry, 'refresh', process.pid, 3);
    const refreshed = summarizeSharedMemoryBudget(registry, 4, {
      registryPath: registry,
      isPidAlive: pid => pid === process.pid,
      selfId: 'other',
    });
    assert.equal(refreshed.activeLanesFromOtherConsumers, 3, 'refresh replaces the lane count');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
