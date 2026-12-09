import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { JobActivityWatchdog, MAX_ADAPTIVE_ATTEMPT_MS } from './watchdog-timer.js';
import { appendJobRunHistory, readJobRunHistory, resetRunHistoryCache } from './run-history.js';
import { AttemptTimeoutError, evaluateAttemptEvidence } from './attempt-deadline.js';
import type { BotRunReport } from './types.js';

test('AP-TIMEOUT-02: mock 40-field multi-page heartbeat dynamically extends ceiling past 180s', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  // Start with 180s OTP-safe Fast-ATS ceiling and 90s idle cutoff
  const watchdog = new JobActivityWatchdog(180_000, 90_000, MAX_ADAPTIVE_ATTEMPT_MS);
  watchdog.observeForm(40, 0);

  // Initial remaining budget without fills cannot exceed 180s
  assert.ok(watchdog.remainingMs() <= 90_000, 'Initial idle remainingMs clamped by 90s idle limit');
  assert.equal(watchdog.getElapsedMs(), 0);

  // Simulate filling 40 fields across multi-step wizard, 1 field every 8 seconds (total 320 seconds)
  for (let field = 1; field <= 40; field++) {
    context.mock.timers.tick(8_000);
    if (field % 10 === 0) {
      watchdog.heartbeat(`advanced_step_${field / 10}`);
    }
    // Each newly filled field extends total ceiling by 5,000ms and resets idle timer
    watchdog.observeForm(40, field);
    watchdog.heartbeat(`filled_field_${field}`);

    assert.ok(watchdog.remainingMs() > 0, `Watchdog must retain runway at field ${field}`);
    assert.doesNotThrow(() => watchdog.checkOrThrow());
  }

  // 40 fields * 8s = 320s elapsed, which is well past initial 180s ceiling
  assert.equal(watchdog.getElapsedMs(), 320_000);
  assert.ok(watchdog.getElapsedMs() > 180_000, 'Run progressed past 180s without stall');
  assert.doesNotThrow(() => watchdog.checkOrThrow(), 'Actively progressing form must not be aborted before idle cutoff');
});

test('AP-TIMEOUT-02: idle form with 0 fields filled terminates immediately at 91s cutoff', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const watchdog = new JobActivityWatchdog(300_000, 90_000, MAX_ADAPTIVE_ATTEMPT_MS);
  watchdog.observeForm(40, 0);

  // At 89 seconds: no timeout yet
  context.mock.timers.tick(89_000);
  assert.equal(watchdog.getIdleMs(), 89_000);
  assert.doesNotThrow(() => watchdog.checkOrThrow(), 'Should not throw at 89s (under 90s maxIdleMs)');

  // At 91 seconds: exceeds 90s idle stall cutoff
  context.mock.timers.tick(2_000);
  assert.equal(watchdog.getIdleMs(), 91_000);
  assert.equal(watchdog.remainingMs(), 0, 'remainingMs must drop to 0 after 91s idle');

  // Verify immediate termination with WATCHDOG_IDLE_TIMEOUT / WATCHDOG_IDLE_STALL
  assert.throws(
    () => watchdog.checkOrThrow(),
    /WATCHDOG_IDLE_TIMEOUT/,
    'Must terminate with WATCHDOG_IDLE_TIMEOUT'
  );
  assert.throws(
    () => watchdog.checkOrThrow(),
    /WATCHDOG_IDLE_STALL/,
    'Must match legacy WATCHDOG_IDLE_STALL guard'
  );
});

test('AP-TIMEOUT-02: endless loop terminates strictly at the 15-minute hard limit', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const watchdog = new JobActivityWatchdog(300_000, 90_000, MAX_ADAPTIVE_ATTEMPT_MS);
  watchdog.observeForm(1000, 0);

  // Fill a field every 10 seconds to constantly reset idle timer
  // 15 minutes = 900,000ms = 90 intervals of 10s
  for (let i = 1; i <= 89; i++) {
    context.mock.timers.tick(10_000);
    watchdog.observeForm(1000, i);
    watchdog.heartbeat(`filled_field_${i}`);
    assert.doesNotThrow(() => watchdog.checkOrThrow());
  }

  // 890 seconds elapsed
  assert.equal(watchdog.getElapsedMs(), 890_000);

  // Advance to 899,999 ms (just 1ms before 15-minute ceiling)
  context.mock.timers.tick(9_999);
  watchdog.observeForm(1000, 90);
  watchdog.heartbeat('filled_field_90');
  assert.doesNotThrow(() => watchdog.checkOrThrow());

  // Cross 15-minute (900,000ms) ceiling
  context.mock.timers.tick(2);
  assert.ok(watchdog.getElapsedMs() > MAX_ADAPTIVE_ATTEMPT_MS);
  assert.throws(
    () => watchdog.checkOrThrow(),
    /WATCHDOG_TOTAL_TIMEOUT/,
    'Strict termination at global 15-minute attempt ceiling'
  );
  assert.equal(watchdog.remainingMs(), 0);
});

test('AP-TIMEOUT-02: phase micro-timings and lastVerifiedProgress eliminate opaque timeouts in run-history', () => {
  const tmpDir = path.resolve('state/autoapply/portal-review/test-timeout-' + Date.now());
  const historyFile = path.join(tmpDir, 'run-history.jsonl');
  resetRunHistoryCache(historyFile);

  try {
    // 1. Append a run with opaque "Job timed out" reason, but with phase and lastVerifiedProgress telemetry
    appendJobRunHistory(
      {
        attemptId: 'job_test_timeout_1:1700000000000',
        jobId: 'job_test_timeout_1',
        company: 'Acme Corp',
        title: 'Backend Engineer',
        provider: 'workday',
        lane: '1',
        url: 'https://acme.myworkdayjobs.com/en-US/careers/job/123',
        status: 'failed',
        reason: 'Job timed out',
        fieldsFilled: 12,
        fieldsFound: 35,
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 120_000,
        phaseOfFailure: 'fill',
        lastVerifiedProgress: 'filled:personal.email',
        setupMs: 1500,
        navigationMs: 3200,
        authMs: 4500,
        formEntryMs: 2100,
        fillMs: 85000,
        validationMs: 1200,
      },
      historyFile
    );

    const history = readJobRunHistory(10, historyFile);
    assert.equal(history.length, 1);
    const entry = required(history[0]);

    // Verify opaque "Job timed out" is eliminated and replaced with phase attribution
    assert.notEqual(entry.reason, 'Job timed out', 'Opaque "Job timed out" must be eliminated');
    assert.ok(entry.reason.includes('fill'), 'Reason must attribute failure to fill phase');
    assert.ok(entry.reason.includes('filled:personal.email'), 'Reason must attribute lastVerifiedProgress');
    assert.equal(entry.phaseOfFailure, 'fill');
    assert.equal(entry.lastVerifiedProgress, 'filled:personal.email');

    // Verify micro-timings are recorded
    assert.equal(entry.setupMs, 1500);
    assert.equal(entry.navigationMs, 3200);
    assert.equal(entry.authMs, 4500);
    assert.equal(entry.formEntryMs, 2100);
    assert.equal(entry.fillMs, 85000);
    assert.equal(entry.validationMs, 1200);
  } finally {
    resetRunHistoryCache(historyFile);
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('AP-TIMEOUT-02: evaluateAttemptEvidence and AttemptTimeoutError include phase and last progress', () => {
  // Test AttemptTimeoutError
  const err = new AttemptTimeoutError('auth', 30_000, 30_500, 'auth_progress:workday');
  assert.equal(err.isTimeout, true);
  assert.equal(err.phase, 'auth');
  assert.equal(err.lastVerifiedProgress, 'auth_progress:workday');
  assert.ok(err.message.includes('auth timed out'));
  assert.ok(err.message.includes('last progress: auth_progress:workday'));

  // Test evaluateAttemptEvidence timeout reason formatting
  const assessment = evaluateAttemptEvidence({
    checkpointReport: { submissionAttempted: false },
    isCheckpointReadable: true,
    isCheckpointMissing: false,
    hasPersistedSubmitEvents: false,
    partialReport: {
      fieldsFound: 40,
      fieldsFilled: 22,
      lastVerifiedProgress: 'filled:experience.title',
      phaseOfFailure: 'fill',
    },
    isNetworkDrop: false,
  });

  assert.equal(assessment.status, 'failed');
  assert.equal(assessment.isConfirmedReceipt, false);
  assert.ok(assessment.reason.includes('fill'), 'Must state phase of failure');
  assert.ok(assessment.reason.includes('22 filled of 40'), 'Must state filled vs found fields');
  assert.ok(assessment.reason.includes('last progress: filled:experience.title'), 'Must state lastVerifiedProgress');
});

test('FIX 4: watchdog allows 120s idle runway when filledFields > 0, keeping 90s before any fields filled', context => {
  context.mock.timers.enable({ apis: ['Date'] });
  const watchdog = new JobActivityWatchdog(600_000, 90_000, MAX_ADAPTIVE_ATTEMPT_MS);
  watchdog.observeForm(10, 0);

  // Before any fields filled: idle timeout is 90s. At 91s it must throw.
  context.mock.timers.tick(91_000);
  assert.throws(() => watchdog.checkOrThrow(), /WATCHDOG_IDLE_TIMEOUT/);

  // Reset activity and simulate 1 field filled
  const activeWatchdog = new JobActivityWatchdog(600_000, 90_000, MAX_ADAPTIVE_ATTEMPT_MS);
  activeWatchdog.observeForm(10, 1);
  assert.equal(activeWatchdog.getFilledFields(), 1);

  // At 100s idle (> 90s, but <= 120s): must NOT throw!
  context.mock.timers.tick(100_000);
  assert.doesNotThrow(() => activeWatchdog.checkOrThrow());
  assert.ok(activeWatchdog.remainingMs() > 0);

  // At 121s idle (> 120s): must throw idle stall!
  context.mock.timers.tick(21_000);
  assert.throws(() => activeWatchdog.checkOrThrow(), /WATCHDOG_IDLE_TIMEOUT/);
});

function required<T>(value: T | undefined | null): T {
  assert.ok(value !== undefined && value !== null, 'Expected fixture value to exist');
  return value;
}
