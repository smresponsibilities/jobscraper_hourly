import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferCaptcha } from './runner.js';
import type { BotRunReport } from './types.js';

test('captcha parks the application and preserves ambiguous submission review', () => {
  const before = { status: 'failed', submissionAttempted: false } as BotRunReport;
  deferCaptcha(before);
  assert.equal(before.status, 'paused_for_review');
  assert.equal(before.reviewKind, 'challenge');
  const after = { status: 'failed', submissionAttempted: true } as BotRunReport;
  deferCaptcha(after);
  assert.equal(after.status, 'paused_for_review');
  assert.equal(after.reviewKind, 'receipt');
});

test('PASS-2 Finding 14: deferCaptcha accepts an explicit recaptcha-enterprise 428 code', () => {
  const report = { status: 'failed', submissionAttempted: true } as BotRunReport;
  deferCaptcha(report, 'recaptcha_enterprise_428');
  assert.equal(report.status, 'paused_for_review');
  assert.equal(report.reviewKind, 'receipt');
  assert.equal(report.reason, 'captcha_deferred:recaptcha_enterprise_428');
});
