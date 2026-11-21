import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { readHalfHourProgress, readCohortProgress, isAttemptFullyCompleted } from './report-live-status.mjs';

test('half-hour report separates filled jobs, confirmed submissions and repeated attempts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-'));
  try {
    const databasePath = path.join(root, 'queue.sqlite');
    const db = new DatabaseSync(databasePath);
    db.exec("CREATE TABLE applications(status TEXT); INSERT INTO applications VALUES('applied'),('queued'),('queued'),('applying');");
    db.close();
    const originalDatabase = fs.readFileSync(databasePath);
    const now = Date.parse('2026-11-18T10:00:00Z');
    const attempt = (jobId, status, minute, fieldsFilled, receiptVerified = false, unmappedRequiredFields = 0) => ({
      jobId, status, startedAt: `2026-11-18T09:${minute}:00Z`, finishedAt: `2026-11-18T09:${minute}:30Z`, fieldsFilled, receiptVerified, unmappedRequiredFields
    });
    const filled = attempt('a', 'paused_for_review', '35', 4);
    const rows = [
      filled, filled,
      attempt('a', 'applied', '45', 6, true),
      attempt('b', 'applied', '50', 2, false),
      attempt('c', 'failed', '55', 0, false, 1),
      attempt('old', 'applied', '20', 9, true),
      { ...attempt('future', 'applied', '59', 9, true), finishedAt: '2026-11-18T10:01:00Z' },
      { ...attempt('invalid', 'failed', '58', 1), finishedAt: 'invalid' },
    ];
    fs.writeFileSync(path.join(root, 'run-history.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\nnot-json\n');
    const snapshot = await readHalfHourProgress(root, now);
    assert.deepEqual(snapshot.queue, { applied: 1, queued: 2, applying: 1 });
    assert.equal(snapshot.completedAttempts, 4);
    assert.equal(snapshot.jobsFilled, 2);
    assert.equal(snapshot.fieldsFilled, 12);
    assert.equal(snapshot.confirmedSubmissions, 1);
    assert.equal(snapshot.failedAttempts, 1);
    assert.equal(snapshot.reviewAttempts, 1);
    assert.equal(snapshot.lastCompletedAt, '2026-11-18T09:55:30.000Z');
    assert.equal(snapshot.malformedLines, 1);
    assert.deepEqual(fs.readFileSync(databasePath), originalDatabase);
    fs.unlinkSync(path.join(root, 'run-history.jsonl'));
    const absent = await readHalfHourProgress(root, now);
    assert.equal(absent.historyAvailable, false);
    assert.equal(absent.completedAttempts, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('half-hour report never creates a missing production database', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-missing-'));
  try {
    await assert.rejects(readHalfHourProgress(root));
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cohort accounting: 3 applications with partial, complete, and timeout - only complete increments jobsFilled and cohort rate is 33.3%', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-eval-'));
  try {
    const databasePath = path.join(root, 'queue.sqlite');
    const db = new DatabaseSync(databasePath);
    db.exec("CREATE TABLE applications(status TEXT); INSERT INTO applications VALUES('applied'),('queued'),('failed');");
    db.close();

    const now = Date.parse('2026-11-18T12:00:00Z');
    // Simulate 3 applications per Ticket 1:
    // (A) 1 field filled out of 20 required
    const appA = {
      attemptId: 'requisition_a:1794500000001',
      jobId: 'requisition_a',
      url: 'https://job-boards.greenhouse.io/corp/jobs/101',
      status: 'paused_for_review',
      reason: 'Validation or field errors require review',
      startedAt: '2026-11-18T11:10:00Z',
      finishedAt: '2026-11-18T11:12:00Z',
      fieldsFound: 20,
      fieldsFilled: 1,
      unmappedRequiredFields: 19,
      validationErrors: 0,
      reachesReviewStep: false,
      receiptVerified: false,
    };
    // (B) 25 fields filled with 0 unmapped required fields at review
    const appB = {
      attemptId: 'requisition_b:1794500000002',
      jobId: 'requisition_b',
      url: 'https://job-boards.greenhouse.io/corp/jobs/102',
      status: 'applied',
      reason: 'Application submitted successfully',
      startedAt: '2026-11-18T11:40:00Z',
      finishedAt: '2026-11-18T11:45:00Z',
      fieldsFound: 25,
      fieldsFilled: 25,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: true,
      receiptVerified: true,
    };
    // (C) 0 fields filled due to timeout
    const appC = {
      attemptId: 'requisition_c:1794500000003',
      jobId: 'requisition_c',
      url: 'https://job-boards.greenhouse.io/corp/jobs/103',
      status: 'failed',
      reason: 'Job timed out or runner closed',
      startedAt: '2026-11-18T11:30:00Z',
      finishedAt: '2026-11-18T11:35:00Z',
      fieldsFound: 0,
      fieldsFilled: 0,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: false,
      receiptVerified: false,
    };

    fs.writeFileSync(path.join(root, 'run-history.jsonl'), [appA, appB, appC].map(row => JSON.stringify(row)).join('\n') + '\n');

    const cohort = await readCohortProgress(root, now);
    assert.equal(cohort.totalRequisitions, 3, 'Total requisitions in cohort must be 3');
    assert.equal(cohort.jobsFilled, 1, 'Only (B) must increment jobsFilled');
    assert.equal((cohort.cohortRate).toFixed(3), '0.333', 'Cohort rate must be 1/3 (0.333)');
    assert.equal(cohort.cohortRatePct, '33.3%', 'Calculated cohort rate must be 33.3%');
    assert.equal(cohort.confirmedSubmissions, 1, 'Only (B) has receiptVerified === true');

    // Also verify in half-hour progress window that only (B) increments jobsFilled
    const halfHour = await readHalfHourProgress(root, now);
    assert.equal(halfHour.jobsFilled, 1, 'Only (B) must count toward jobsFilled in half-hour progress');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
