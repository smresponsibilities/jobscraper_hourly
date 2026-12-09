import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDispatchEvidence as classify } from '../scripts/lib/dispatch-evidence-audit.js';

test('dispatch evidence requires structured intent or receipt, not a status substring', () => {
  assert.equal(classify('{"status":"applied","reason":"not submitted"}'),'no_dispatch_evidence');
  assert.equal(classify('{"submissionAttempted":true,"reason":"no receipt"}'),'uncertain_dispatch');
  assert.equal(classify('{"submissionPhase":"q02_dispatch_sent"}'),'uncertain_dispatch');
  assert.equal(classify('{"submissionAttempted":false,"submissionPhase":"q02_pre_submit_blocked"}'),'no_dispatch_evidence');
  assert.equal(classify('{"receipt":{"verifiedAt":"2026-12-09T10:00:00Z","applicationId":"fixture"}}'),'recorded_receipt_review');
  assert.equal(classify('{"receipt":{"verifiedAt":"invalid","text":"application submitted"}}'),'no_dispatch_evidence');
  assert.equal(classify('{"receipt":{"verifiedAt":"2026-12-09T10:00:00Z","text":"submit button detached"}}'),'no_dispatch_evidence');
  assert.equal(classify('{broken'),'malformed_payload');
});
