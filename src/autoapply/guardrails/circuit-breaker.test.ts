import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CircuitBreakError, FieldDeadlineError, StepCircuitBreaker, withFieldDeadline } from './circuit-breaker.js';
import { FailureBundleRecorder } from './failure-bundle.js';

void test('StepCircuitBreaker allows first Next click and blocks second click without verified heal', () => {
  const breaker = new StepCircuitBreaker();
  breaker.beginStep(1, 'workday:https://example.test:step_1');
  breaker.assertCanClickNext();

  assert.throws(
    () => breaker.assertCanClickNext(),
    (err: unknown) => err instanceof CircuitBreakError && err.reason === 'SECOND_CLICK_WITHOUT_VERIFIED_HEAL'
  );
});

void test('StepCircuitBreaker allows second click after verified heal and blocks third click', () => {
  const breaker = new StepCircuitBreaker({ maxNextClicksPerStep: 2 });
  breaker.beginStep(1, 'workday:https://example.test:step_1');
  breaker.assertCanClickNext();
  breaker.recordHealResult(true, 2);
  breaker.assertCanClickNext();

  breaker.recordHealResult(true, 1);
  assert.throws(
    () => breaker.assertCanClickNext(),
    (err: unknown) => err instanceof CircuitBreakError && err.reason === 'NEXT_CLICK_BUDGET_EXCEEDED'
  );
});

void test('StepCircuitBreaker quarantines thrashing field and detects stale convergence', () => {
  const breaker = new StepCircuitBreaker({ maxTouchesPerField: 2, maxStaleFillIterations: 3 });
  breaker.beginStep(2, 'workday:step_2');

  assert.equal(breaker.touchField('ref_a'), false);
  assert.equal(breaker.touchField('ref_a'), false);
  assert.equal(breaker.touchField('ref_a'), true);
  assert.deepEqual(breaker.snapshot().quarantinedFields, ['ref_a']);

  assert.equal(breaker.recordFillIteration(['ref_b']), false);
  assert.equal(breaker.recordFillIteration(['ref_b']), false);
  assert.equal(breaker.recordFillIteration(['ref_b']), false);
  assert.equal(breaker.recordFillIteration(['ref_b']), true);
});

void test('StepCircuitBreaker enforces additive row cap', () => {
  const breaker = new StepCircuitBreaker({ maxAdditiveRowBuffer: 1 });
  breaker.beginStep(2, 'workday:step_2');
  breaker.assertAdditiveRowAllowed('workExperience', 1, 1);

  assert.throws(
    () => breaker.assertAdditiveRowAllowed('workExperience', 2, 1),
    (err: unknown) => err instanceof CircuitBreakError && err.reason === 'ADDITIVE_ROW_CAP_EXCEEDED'
  );
});

void test('FailureBundleRecorder dumps step-trace.json and dom-snapshot.json cleanly', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'epic0-bundle-'));
  try {
    const recorder = new FailureBundleRecorder(tmpOut);
    const breaker = new StepCircuitBreaker();
    breaker.beginStep(3, 'workday:step_3');

    const mockFrame = {
      name: () => 'main',
      url: () => 'http://127.0.0.1/workday/test',
      evaluate: () =>
        Promise.resolve({
          url: 'http://127.0.0.1/workday/test',
          header: 'My Experience',
          validationErrors: [{ tag: 'div', id: null, text: 'Required' }],
          fieldCount: 0,
          fields: [],
        }),
    };
    const mockPage = {
      url: () => 'http://127.0.0.1/workday/test',
      frames: () => [mockFrame],
      screenshot: () => Promise.resolve(Buffer.from('')),
    };
    const mockContext = {};

    const bundleDir = await recorder.dumpFailureBundle({
      runId: 'test-run-1',
      ats: 'workday',
      page: mockPage as never,
      context: mockContext as never,
      reason: 'NEXT_CLICK_BUDGET_EXCEEDED',
      error: new Error('boom'),
      stepGuard: breaker.snapshot(),
    });

    assert.ok(fs.existsSync(path.join(bundleDir, 'step-trace.json')));
    assert.ok(fs.existsSync(path.join(bundleDir, 'dom-snapshot.json')));
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

void test('TKT-1002: withFieldDeadline resolves fast work and rejects hung field past deadline', async () => {
  const okVal = await withFieldDeadline('fast_field', 200, () => Promise.resolve('done'));
  assert.equal(okVal, 'done');

  await assert.rejects(
    () =>
      withFieldDeadline('hung_combobox', 40, async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return 'late';
      }),
    (err: unknown) => err instanceof FieldDeadlineError && err.fieldKey === 'hung_combobox' && err.timeoutMs === 40
  );
});
