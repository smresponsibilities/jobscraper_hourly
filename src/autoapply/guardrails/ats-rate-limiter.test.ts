import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AtsEgressGate, parseProxyUrl } from './ats-rate-limiter.js';

function makeTmpGate(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-gate-'));
  return { dir, gate: new AtsEgressGate('workday', dir, overrides) };
}

void test('TKT-504.1: enforces min interval and hourly cap across reads', () => {
  const { gate } = makeTmpGate({ minIntervalMs: 45_000, maxRunsPerHour: 2 });
  const t0 = 1_700_000_000_000;

  assert.equal(gate.checkAllowed(t0).allowed, true);
  gate.recordRunStart(t0);

  const tooSoon = gate.checkAllowed(t0 + 10_000);
  assert.equal(tooSoon.allowed, false);
  assert.equal(tooSoon.reason, 'min_interval_pacing');
  assert.equal(tooSoon.waitMs, 35_000);

  assert.equal(gate.checkAllowed(t0 + 50_000).allowed, true);
  gate.recordRunStart(t0 + 50_000);

  const capped = gate.checkAllowed(t0 + 120_000);
  assert.equal(capped.allowed, false);
  assert.equal(capped.reason, 'hourly_cap_reached');
});

void test('TKT-504.2: trips exponential cooldown on 429/Turnstile and resets after clean run', () => {
  const { gate } = makeTmpGate({ baseCooldownMs: 60_000, maxCooldownMs: 300_000 });
  const t0 = 1_700_000_000_000;

  const b1 = gate.recordBlock('http_429', undefined, t0);
  assert.equal(b1.consecutiveBlocks, 1);
  assert.equal(b1.cooldownUntilMs, t0 + 60_000);

  const b2 = gate.recordBlock('cloudflare_turnstile', undefined, t0 + 1_000);
  assert.equal(b2.consecutiveBlocks, 2);
  assert.equal(b2.cooldownUntilMs, t0 + 1_000 + 120_000);

  const blocked = gate.checkAllowed(t0 + 30_000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'cooldown_active');

  gate.recordCleanRun(t0 + 200_000);
  assert.equal(gate.checkAllowed(t0 + 200_000).allowed, true);
});

void test('TKT-504.1: exclusive lock blocks concurrent caller and releases cleanly', () => {
  const { gate } = makeTmpGate();
  const a = gate.acquireExclusiveLock('daemon');
  assert.equal(a.acquired, true);

  const b = gate.acquireExclusiveLock('canary-soak');
  assert.equal(b.acquired, false);
  assert.match(b.holder ?? '', /daemon/);

  gate.releaseExclusiveLock();
  assert.equal(gate.acquireExclusiveLock('canary-soak').acquired, true);
  gate.releaseExclusiveLock();
});

void test('TKT-504.4: parseProxyUrl extracts server and decoded credentials', () => {
  const parsed = parseProxyUrl('http://alice:p%40ss@proxy.example:8080');
  assert.deepEqual(parsed, {
    server: 'http://proxy.example:8080',
    username: 'alice',
    password: 'p@ss',
  });
});
