import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { appendJobRunHistory, readJobRunHistory, resetRunHistoryCache, type JobRunHistoryEntry } from './run-history.js';
import { getDashboardTelemetry } from '../../scripts/dashboard-server.js';

test('GEN-46: appendJobRunHistory and readJobRunHistory record and read job telemetry', () => {
  const testEntry: JobRunHistoryEntry = {
    jobId: `test_job_${Date.now()}`,
    company: 'TestCorp',
    title: 'Senior Distributed Engineer',
    provider: 'greenhouse',
    lane: 'greenhouse',
    url: 'https://job-boards.greenhouse.io/testcorp/jobs/12345',
    status: 'applied',
    reason: 'Application submitted successfully',
    fieldsFilled: 12,
    startedAt: new Date(Date.now() - 25000).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 25000,
    receiptVerified: true,
  };

  appendJobRunHistory(testEntry);

  const history = readJobRunHistory(50);
  assert.ok(history.length > 0);
  const found = history.find(h => h.jobId === testEntry.jobId);
  assert.ok(found, 'Appended job must be found in run history');
  assert.equal(found?.company, 'TestCorp');
  assert.equal(found?.durationMs, 25000);
  assert.equal(found?.status, 'applied');

  // Verify getDashboardTelemetry incorporates the history entry
  const telemetry = getDashboardTelemetry();
  assert.ok(telemetry.window1h.totalProcessed >= 1);
  assert.ok(telemetry.window24h.totalProcessed >= 1);
  assert.ok(telemetry.providerStats.greenhouse);
  assert.ok(telemetry.providerStats.greenhouse.runs >= 1);
  assert.ok(telemetry.providerStats.greenhouse.fastestSec);
  assert.ok(telemetry.providerStats.greenhouse.slowestSec);
  assert.ok(telemetry.providerStats.greenhouse.p95Sec);
  assert.ok(typeof telemetry.verifiedReceipts === 'number');
  assert.ok(typeof telemetry.outreachLeads === 'number');
  assert.ok(Array.isArray(telemetry.activeLanes));
  assert.ok(telemetry.activeLanes.includes('greenhouse'));
  assert.ok(telemetry.recentRuns.some((r: { jobId?: string }) => r.jobId === testEntry.jobId));
});

test('AP-MEASURE-01: Terminal outcome deduplication ensures exactly one entry per attemptId', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-hist-dedup-'));
  const tempFile = path.join(tempDir, 'run-history.jsonl');
  try {
    const attemptId = 'job_123:1794500000000';
    const entry1: JobRunHistoryEntry = {
      attemptId,
      jobId: 'job_123',
      company: 'Acme',
      title: 'Backend Engineer',
      provider: 'greenhouse',
      lane: 'greenhouse',
      url: 'https://job-boards.greenhouse.io/acme/jobs/123',
      status: 'applied',
      reason: 'Application submitted successfully',
      fieldsFilled: 10,
      fieldsFound: 10,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: true,
      isFullyCompleted: true,
      startedAt: '2026-11-20T10:00:00Z',
      finishedAt: '2026-11-20T10:01:00Z',
      durationMs: 60000,
      receiptVerified: true,
    };

    // Duplicate terminal event emitted for the same attempt ID
    const entry2: JobRunHistoryEntry = {
      ...entry1,
      status: 'paused_for_review',
      reason: 'Duplicate event from late watcher',
    };

    appendJobRunHistory(entry1, tempFile);
    appendJobRunHistory(entry2, tempFile);

    const lines = fs.readFileSync(tempFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, 'run-history.jsonl must contain only 1 deduplicated entry for the attempt ID');
    const parsed = JSON.parse(lines[0]!);
    assert.equal(parsed.attemptId, attemptId);
    assert.equal(parsed.status, 'applied');
    assert.equal(parsed.isFullyCompleted, true);

    // Verify deduplication persists even if cache is reset (e.g. process restart)
    resetRunHistoryCache(tempFile);
    appendJobRunHistory(entry2, tempFile);

    const linesAfterRestart = fs.readFileSync(tempFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(linesAfterRestart.length, 1, 'run-history.jsonl must still contain only 1 entry after cache reset/restart');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('AP-MEASURE-01: True Required-Field Completion Metric calculates isFullyCompleted strictly', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-hist-metric-'));
  const tempFile = path.join(tempDir, 'run-history.jsonl');
  try {
    // (A) 1 field filled out of 20 required -> isFullyCompleted must be false
    const appA: JobRunHistoryEntry = {
      attemptId: 'job_a:1',
      jobId: 'job_a',
      company: 'CorpA',
      title: 'Dev',
      provider: 'greenhouse',
      lane: 'greenhouse',
      url: 'https://job-boards.greenhouse.io/corpa/jobs/1',
      status: 'paused_for_review',
      reason: 'Validation or field errors require review',
      fieldsFilled: 1,
      fieldsFound: 20,
      unmappedRequiredFields: 19,
      validationErrors: 0,
      reachesReviewStep: false,
      startedAt: '2026-11-20T10:00:00Z',
      finishedAt: '2026-11-20T10:01:00Z',
      durationMs: 60000,
    };
    appendJobRunHistory(appA, tempFile);

    // (B) 25 fields filled with 0 unmapped required fields at review -> isFullyCompleted must be true
    const appB: JobRunHistoryEntry = {
      attemptId: 'job_b:1',
      jobId: 'job_b',
      company: 'CorpB',
      title: 'Dev',
      provider: 'greenhouse',
      lane: 'greenhouse',
      url: 'https://job-boards.greenhouse.io/corpb/jobs/2',
      status: 'applied',
      reason: 'Application submitted successfully',
      fieldsFilled: 25,
      fieldsFound: 25,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: true,
      receiptVerified: true,
      startedAt: '2026-11-20T10:05:00Z',
      finishedAt: '2026-11-20T10:06:00Z',
      durationMs: 60000,
    };
    appendJobRunHistory(appB, tempFile);

    // (C) 0 fields filled due to timeout -> isFullyCompleted must be false
    const appC: JobRunHistoryEntry = {
      attemptId: 'job_c:1',
      jobId: 'job_c',
      company: 'CorpC',
      title: 'Dev',
      provider: 'greenhouse',
      lane: 'greenhouse',
      url: 'https://job-boards.greenhouse.io/corpc/jobs/3',
      status: 'failed',
      reason: 'Job timed out or runner closed',
      fieldsFilled: 0,
      fieldsFound: 0,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: false,
      startedAt: '2026-11-20T10:10:00Z',
      finishedAt: '2026-11-20T10:15:00Z',
      durationMs: 300000,
    };
    appendJobRunHistory(appC, tempFile);

    const lines = fs.readFileSync(tempFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 3);
    const parsedA = JSON.parse(lines[0]!);
    const parsedB = JSON.parse(lines[1]!);
    const parsedC = JSON.parse(lines[2]!);

    assert.equal(parsedA.isFullyCompleted, false, 'Partial fill (A) must have isFullyCompleted === false');
    assert.equal(parsedB.isFullyCompleted, true, 'Complete fill (B) must have isFullyCompleted === true');
    assert.equal(parsedC.isFullyCompleted, false, 'Timeout (C) must have isFullyCompleted === false');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
