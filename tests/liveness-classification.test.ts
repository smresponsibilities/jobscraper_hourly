// tests/liveness-classification.test.ts
// P4/T6 acceptance matrix: only definitive closures may set skipped_closed;
// HTTP 429 / 503 are temporary (row stays retryable), experience/portal/board
// rejections are policy skips with their own reason. Pure classifier test —
// no network, no queue writes. Run:
//   node --import tsx --test tests/liveness-classification.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyLivenessOutcome } from '../src/autoapply/guardrails/liveness-sweeper.js';

test('P4: definitive closures are exactly the closed set (410/404/marker/job_closed)', () => {
  for (const reason of ['http_410', 'http_404', 'closed_posting_marker', 'job_closed']) {
    assert.equal(classifyLivenessOutcome('skipped', reason), 'definitive_closed', reason);
    assert.equal(classifyLivenessOutcome('not-live-check', reason), 'definitive_closed', reason);
  }
});

test('P4: HTTP 429 and 503 are temporary failures — never a closure', () => {
  // MDN HTTP semantics: 410 Gone is permanent and cacheable; 429 Too Many
  // Requests is transient rate limiting. The classifier must keep 429/503 rows
  // retryable (temporary_failure), unlike 410.
  assert.equal(classifyLivenessOutcome('retry', 'http_429'), 'temporary_failure');
  assert.equal(classifyLivenessOutcome('retry', 'service_temporarily_unavailable'), 'temporary_failure');
  assert.equal(classifyLivenessOutcome('retry', 'http_503'), 'temporary_failure');
  // A 429 that a preflight maps to `skipped` (not a closed reason) is still a policy skip, not closed.
  assert.equal(classifyLivenessOutcome('skipped', 'http_429'), 'policy_skip');
});

test('P4: open-but-ineligible rows are policy skips with their own disposition', () => {
  for (const reason of ['exceeds_max_experience', 'unsupported_proprietary_portal', 'board_root_not_requisition', 'invalid_url']) {
    assert.equal(classifyLivenessOutcome('skipped', reason), 'policy_skip', reason);
  }
});

test('P4: a live URL classifies as live', () => {
  assert.equal(classifyLivenessOutcome('live', undefined), 'live');
  assert.equal(classifyLivenessOutcome('live', 'browser_verification_required'), 'live');
});
