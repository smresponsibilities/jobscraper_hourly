import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JobActivityWatchdog } from './watchdog-timer.js';
import { runWithHardTimeout } from './attempt-deadline.js';
import { StepCircuitBreaker } from './guardrails/circuit-breaker.js';

test('long forms extend only after fill progress, with a finite hard cap', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const watchdog = new JobActivityWatchdog(300_000, 90_000, 900_000);
  watchdog.observeForm(80, 0);
  context.mock.timers.tick(60_000);
  watchdog.observeForm(80, 1);
  assert.equal(watchdog.remainingMs(), 120_000);
  for (let index = 0; index < 8; index++) {
    context.mock.timers.tick(60_000);
    watchdog.observeForm(80, index + 2);
  }
  assert.doesNotThrow(() => watchdog.checkOrThrow());
  watchdog.observeForm(200, 20);
  for (let index = 0; index < 5; index++) {
    context.mock.timers.tick(60_000);
    watchdog.observeForm(200, index + 21);
  }
  context.mock.timers.tick(60_001);
  assert.throws(() => watchdog.checkOrThrow(), /WATCHDOG_TOTAL_TIMEOUT/);
  watchdog.observeForm(10_000, 1000);
  watchdog.heartbeat('filled_late');
  assert.equal(watchdog.remainingMs(), 0, 'late progress cannot revive an expired total budget');
});

test('login loops, discovery and unchanged fills do not renew idle time', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const watchdog = new JobActivityWatchdog(300_000, 90_000, 900_000);
  context.mock.timers.tick(60_000);
  watchdog.heartbeat('step_1');
  watchdog.observeForm(200, 0);
  context.mock.timers.tick(30_001);
  watchdog.heartbeat('before_next_step_1');
  assert.equal(watchdog.remainingMs(), 0);
  assert.throws(() => watchdog.checkOrThrow(), /WATCHDOG_IDLE_STALL/);
  watchdog.observeForm(200, 1);
  watchdog.heartbeat('filled_late');
  assert.equal(watchdog.remainingMs(), 0, 'late fills cannot revive idle expiry');
});

test('observed form size and each new fill grant a bounded total budget', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const watchdog = new JobActivityWatchdog(300_000, 90_000, 900_000);
  watchdog.observeForm(80, 1);
  for (let step = 0; step < 8; step++) {
    context.mock.timers.tick(60_000);
    watchdog.heartbeat(`advanced_step_${step}`);
  }
  context.mock.timers.tick(64_999);
  assert.doesNotThrow(() => watchdog.checkOrThrow());
  context.mock.timers.tick(2);
  assert.throws(() => watchdog.checkOrThrow(), /WATCHDOG_TOTAL_TIMEOUT/);
});

test('unchanged form values cannot authorize another progress runway', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const watchdog = new JobActivityWatchdog(100_000, 90_000, 900_000);
  watchdog.observeForm(1, 1);
  context.mock.timers.tick(80_000);
  watchdog.observeForm(1, 1);
  assert.equal(watchdog.remainingMs(), 40_000);
});

test('outer timer follows the shared progress deadline and cancels at idle expiry', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const watchdog = new JobActivityWatchdog(100, 100, 500);
  let cancelled = false;
  const pending = runWithHardTimeout(new Promise<never>(() => {}), 100, 'Adaptive fixture', () => { cancelled = true; }, () => watchdog.remainingMs());
  const rejection = assert.rejects(pending, /timed out/);
  context.mock.timers.tick(50);
  watchdog.observeForm(80, 1);
  context.mock.timers.tick(50);
  await Promise.resolve();
  assert.equal(cancelled, false, 'original fixed deadline must not cancel an active extended form');
  context.mock.timers.tick(51);
  await rejection;
  assert.equal(cancelled, true);
});

test('58 advancing fields survive 290 seconds, while discovery and inherited counts earn no extra time', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const guard = new StepCircuitBreaker({ progressingStepCapMs: 900_000 });
  guard.beginStep(1, 'large');
  guard.recordFieldProgress(58, 0);
  for (let filled = 1; filled <= 58; filled++) {
    context.mock.timers.tick(5_000);
    guard.checkStepTimeout();
    guard.recordFieldProgress(58, filled);
  }
  guard.beginStep(2, 'unchanged');
  guard.recordFieldProgress(58, 58);
  for (let i = 0; i < 6; i++) {
    context.mock.timers.tick(30_000);
    guard.noteFieldAttempt();
  }
  context.mock.timers.tick(1);
  assert.throws(() => guard.checkStepTimeout(), /STEP_TIMEOUT_EXCEEDED|exceeded 180000ms/);
});

test('slow large step earns time from retained fills beyond the 322-second estimate', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const guard = new StepCircuitBreaker({ progressingStepCapMs: 900_000 });
  guard.beginStep(1, 'slow-greenhouse');
  guard.recordFieldProgress(58, 0);
  for (let i = 1; i <= 58; i++) {
    context.mock.timers.tick(8_000);
    guard.checkStepTimeout();
    guard.recordFieldProgress(58, i);
  }
  context.mock.timers.tick(46_000);
  assert.throws(() => guard.checkStepTimeout(), /stalled/);
});
