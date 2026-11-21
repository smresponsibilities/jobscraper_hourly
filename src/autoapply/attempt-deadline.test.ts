import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { chromium } from 'patchright';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AttemptDeadline,
  AttemptTimeoutError,
  runStepWithDeadline,
  runWithHardTimeout,
  evaluateAttemptEvidence,
} from './attempt-deadline.js';
import { buildTailoredResumePair } from '../resume/deterministic-builder.js';

test('deadline: hung setup returns under deadline', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const deadline = new AttemptDeadline(80);
  let aborted = false;
  const pending = runStepWithDeadline(deadline, 'HangingSetupPhase', async signal => {
    signal.addEventListener('abort', () => { aborted = true; });
    return new Promise<string>(() => {});
  });
  await Promise.resolve();
  context.mock.timers.tick(80);
  await assert.rejects(pending, AttemptTimeoutError);
  assert.equal(aborted, true);
  assert.equal(deadline.remainingMs(), 0);
});

test('deadline: no next phase after timeout', async () => {
  const deadline = new AttemptDeadline(60);
  let phase1Executed = false;
  let phase2Executed = false;

  await assert.rejects(
    async () => {
      await runStepWithDeadline(
        deadline,
        'Phase1',
        async () => {
          phase1Executed = true;
          await new Promise((r) => setTimeout(r, 200));
          return 'phase1_done';
        }
      );
    },
    AttemptTimeoutError
  );

  assert.equal(phase1Executed, true);
  assert.equal(deadline.isExpired(), true);

  // Attempting to run Phase 2 must throw immediately without executing Phase 2 callback
  await assert.rejects(
    async () => {
      await runStepWithDeadline(
        deadline,
        'Phase2',
        async () => {
          phase2Executed = true;
          return 'phase2_done';
        }
      );
    },
    (err: any) => {
      assert.equal(err instanceof AttemptTimeoutError, true);
      assert.equal(err.phase, 'Phase2');
      return true;
    }
  );

  assert.equal(phase2Executed, false, 'Phase 2 action must never execute after deadline expired');
});

test('deadline: consumed setup reduces run budget', async () => {
  const deadline = new AttemptDeadline(300);
  let phase1Budget = 0;
  let phase2Budget = 0;

  await runStepWithDeadline(
    deadline,
    'Phase1_Setup',
    async (_signal, budget) => {
      phase1Budget = budget;
      await new Promise((r) => setTimeout(r, 100)); // consume ~100ms
      return 'ok';
    }
  );

  await runStepWithDeadline(
    deadline,
    'Phase2_Run',
    async (_signal, budget) => {
      phase2Budget = budget;
      return 'ok';
    }
  );

  assert.ok(phase1Budget >= 250 && phase1Budget <= 300);
  assert.ok(phase2Budget <= 210, `Phase 2 budget (${phase2Budget}ms) must be reduced by Phase 1 duration`);
  assert.ok(phase2Budget > 0);
  assert.ok(deadline.remainingMs() <= phase2Budget);
});

test('deadline: hanging onTimeout callback cannot hang deadline', async () => {
  const start = Date.now();
  let onTimeoutInvoked = false;
  let hangingCleanupStarted = false;

  const hangingTask = new Promise<string>(() => {});

  await assert.rejects(
    async () => {
      await runWithHardTimeout(
        hangingTask,
        70,
        'HangingCleanupJob',
        async () => {
          onTimeoutInvoked = true;
          hangingCleanupStarted = true;
          // Hanging cleanup must not prevent immediate rejection
          await new Promise<void>(() => {});
        }
      );
    },
    /HangingCleanupJob timed out after 70ms/
  );

  const duration = Date.now() - start;
  assert.equal(onTimeoutInvoked, true, 'onTimeout should have been called');
  assert.equal(hangingCleanupStarted, true, 'hanging cleanup was initiated');
  assert.ok(duration >= 60 && duration < 400, `Expected rejection in ~70ms, got ${duration}ms`);
});

test('deadline: late resource disposal does not leak and isolates cleanup', async () => {
  const deadline = new AttemptDeadline(50);
  let lateResourceClosed = false;

  let resolveLateResource!: (res: { close: () => void }) => void;
  const latePromise = new Promise<{ close: () => void }>((resolve) => {
    resolveLateResource = resolve;
  });

  await assert.rejects(
    async () => {
      await runStepWithDeadline(
        deadline,
        'LateFork',
        async () => latePromise,
        {
          onLateResource: (late) => {
            late.close();
          },
        }
      );
    },
    AttemptTimeoutError
  );

  // Late resource arrives after timeout
  resolveLateResource({
    close: () => {
      lateResourceClosed = true;
    },
  });

  // Give microtasks time to execute the .then on latePromise
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lateResourceClosed, true, 'Late resource arriving after deadline must be disposed via onLateResource');
});

test('resume builder: AbortSignal cancellation prevents work and closes browser', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'resume-cancel-test-'));
  try {
    const controller = new AbortController();
    controller.abort(); // already aborted

    await assert.rejects(
      async () => {
        await buildTailoredResumePair(
          { title: 'Backend Engineer', description: 'Kafka, Go, distributed', company: 'TestCo' },
          undefined,
          tempDir,
          { signal: controller.signal }
        );
      },
      /Resume generation aborted/
    );

    const files = readdirSync(tempDir);
    assert.equal(files.length, 0, 'No output files should remain when aborted before starting');
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
});


test('evidence assessment requires explicit no-submit state and preserves only trusted receipts', () => {
  const evidence = { isCheckpointReadable: true, isCheckpointMissing: false, hasPersistedSubmitEvents: false };
  assert.equal(evaluateAttemptEvidence({ ...evidence, checkpointReport: {} }).status, 'paused_for_review');
  assert.equal(evaluateAttemptEvidence({ ...evidence, checkpointReport: { submissionAttempted: false } }).status, 'failed');
  assert.equal(evaluateAttemptEvidence({ ...evidence, hasPersistedSubmitEvents: true, checkpointReport: { submissionAttempted: false } }).status, 'paused_for_review');
  const receipt = { url: 'https://example.test/thanks', text: 'Application received', verifiedAt: new Date().toISOString() };
  const confirmed = evaluateAttemptEvidence({ ...evidence, checkpointReport: { receipt } });
  assert.equal(confirmed.status, 'submitted');
  assert.deepEqual(confirmed.receipt, receipt);
  assert.equal(evaluateAttemptEvidence({ ...evidence, isCheckpointReadable: false, checkpointReport: { receipt } }).status, 'paused_for_review');
});


test('resume cancellation preserves previous artifacts and closes only its owned browser', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'resume-preserve-'));
  const pdf = path.join(root, 'resume_testco_backend.pdf');
  const docx = path.join(root, 'resume_testco_backend.docx');
  writeFileSync(pdf, 'previous verified PDF');
  writeFileSync(docx, 'previous verified DOCX');
  const controller = new AbortController();
  let closed = false;
  const launch = mock.method(chromium, 'launch', async () => {
    controller.abort();
    return { close: async () => { closed = true; } } as any;
  });
  try {
    const profile = { personal: { firstName: 'Shivam', lastName: 'Mahajan', email: 'fixture@example.test' }, professional: {}, experience: [], education: [], workAuthorization: {}, eeo: {} } as any;
    await assert.rejects(buildTailoredResumePair({ title: 'Backend Engineer', company: 'TestCo' }, profile, root, { signal: controller.signal }), /aborted/);
    assert.equal(closed, true);
    assert.equal(readFileSync(pdf, 'utf8'), 'previous verified PDF');
    assert.equal(readFileSync(docx, 'utf8'), 'previous verified DOCX');
    assert.equal(readdirSync(root).length, 2);
  } finally {
    launch.mock.restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test('FIX 3: 0-ms initBrowser timeout with bootstrap checkpoint evaluates to status failed (safe to retry) instead of paused_for_review', () => {
  const withoutBootstrap = evaluateAttemptEvidence({
    checkpointReport: null,
    isCheckpointReadable: false,
    isCheckpointMissing: true,
    hasPersistedSubmitEvents: false,
    partialReport: undefined,
  });
  assert.equal(withoutBootstrap.status, 'paused_for_review');
  assert.equal(withoutBootstrap.isAmbiguous, true);

  const bootstrapCheckpointReport = {
    url: 'https://example.myworkdayjobs.com/Careers/job/123',
    status: 'applying',
    submissionAttempted: false,
    fieldsFound: 0,
    fieldsFilled: 0,
    startTime: new Date().toISOString(),
    logs: [],
  };
  const withBootstrap = evaluateAttemptEvidence({
    checkpointReport: bootstrapCheckpointReport,
    isCheckpointReadable: true,
    isCheckpointMissing: false,
    hasPersistedSubmitEvents: false,
    partialReport: undefined,
  });
  assert.equal(withBootstrap.status, 'failed');
  assert.equal(withBootstrap.isAmbiguous, false);
  assert.equal(withBootstrap.submissionAttempted, false);
  assert.match(withBootstrap.reason, /safe to retry/i);
});
