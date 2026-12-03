import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeOvernightLaneCount,
  DEFAULT_OVERNIGHT_CONFIG,
  OvernightSafetyGuard,
  parseAllowedOvernightAtsSet,
  parseDisabledAtsSet,
  writeOvernightDigest,
  writeOvernightHeartbeat,
  type OvernightSummary,
} from './overnight-controller.js';

void test('TKT-1004: computeOvernightLaneCount scales between 1 and 2 lanes around 1500 MB threshold', () => {
  assert.equal(computeOvernightLaneCount(DEFAULT_OVERNIGHT_CONFIG, 950).lanes, 1);
  assert.equal(computeOvernightLaneCount(DEFAULT_OVERNIGHT_CONFIG, 1_499).lanes, 1);
  assert.equal(computeOvernightLaneCount(DEFAULT_OVERNIGHT_CONFIG, 1_500).lanes, 2);
  assert.equal(computeOvernightLaneCount(DEFAULT_OVERNIGHT_CONFIG, 2_800).lanes, 2);
  assert.deepEqual([...parseDisabledAtsSet('Amazon, smartrecruiters ,')], ['amazon', 'smartrecruiters']);
  assert.deepEqual([...parseAllowedOvernightAtsSet('Greenhouse, lever')], ['greenhouse', 'lever']);
  assert.ok(parseAllowedOvernightAtsSet('').has('greenhouse'));
});

void test('TKT-1004 & TKT-1102: writeOvernightDigest and writeOvernightHeartbeat write reports cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt-1004-digest-'));
  try {
    const mdPath = path.join(tmpDir, 'overnight-report.md');
    const summary: OvernightSummary = {
      startedAt: '2026-12-03T17:30:00.000Z',
      endedAt: '2026-12-04T01:30:00.000Z',
      durationMinutes: 480,
      preFlightClosedPruned: 34,
      attempted: 60,
      applied: 42,
      netEligibleSubmitRatePct: 70,
      pausedHumanOnly: 6,
      deferredCaptcha: 8,
      failedValidation: 3,
      failedTimeout: 1,
      llmCalls: 19,
      llmCacheHits: 142,
      llmProvider: 'groq/openai/gpt-oss-120b',
      minAvailableRamMb: 1_240,
      haltedReason: null,
      shedAts: ['breezy'],
      appliedJobs: [{ ats: 'lever', company: 'Acme', title: 'SDE-1', elapsedSec: 52 }],
      topHumanOnlyQuestions: [{ question: 'Share a Loom video link', count: 4 }],
      topErrors: [{ reason: 'overnight_job_wallclock_timeout', count: 3 }],
    };

    writeOvernightDigest(summary, mdPath);
    assert.ok(fs.existsSync(mdPath));
    assert.ok(fs.existsSync(path.join(tmpDir, 'overnight-report.json')));
    const md = fs.readFileSync(mdPath, 'utf8');
    assert.match(md, /\*\*42\*\* \/ 60 attempted/);
    assert.match(md, /Acme \| SDE-1 \| 52s/);
    assert.match(md, /Share a Loom video link/);
    assert.match(md, /overnight_job_wallclock_timeout/);
    assert.match(md, /Shed ATS:\*\* breezy/);

    const hbPath = path.join(tmpDir, 'overnight-heartbeat.json');
    writeOvernightHeartbeat(
      {
        consecutiveZeroApplyRuns: 2,
        consecutiveSameError: { timeout: 2 },
        quarantinedAtsForShift: ['breezy'],
        lastHeartbeatAt: '2026-12-03T18:00:00.000Z',
        autoPausedReason: null,
        attempted: 10,
        applied: 2,
        llmCalls: 4,
        llmCacheHits: 12,
      },
      hbPath
    );
    assert.ok(fs.existsSync(hbPath));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test('TKT-1102: OvernightSafetyGuard sheds broken ATS at 8 misses and halts shift at 20 global misses', () => {
  const guard = new OvernightSafetyGuard(20, 8);
  assert.deepEqual(guard.recordAttemptOutcome('lever', 'skipped_closed'), {});

  for (let i = 0; i < 7; i++) {
    const res = guard.recordAttemptOutcome('lever', 'failed', 'timeout');
    assert.equal(res.shedAts, undefined);
    assert.equal(res.haltShiftReason, undefined);
  }
  const eighth = guard.recordAttemptOutcome('lever', 'failed', 'timeout');
  assert.equal(eighth.shedAts, 'lever');
  assert.equal(guard.isAtsShedForShift('lever'), true);

  // One successful apply resets global zero streak.
  assert.deepEqual(guard.recordAttemptOutcome('greenhouse', 'applied'), {});
  assert.equal(guard.getHealthState().consecutiveZeroApplyRuns, 0);

  for (let i = 0; i < 19; i++) {
    assert.equal(guard.recordAttemptOutcome('ashby', 'paused_for_review', 'validation').haltShiftReason, undefined);
  }
  const twentieth = guard.recordAttemptOutcome('ashby', 'failed', 'timeout');
  assert.match(twentieth.haltShiftReason ?? '', /ZERO_PROGRESS_BREAKER: 20/);
});
