import * as fs from 'node:fs';
import * as path from 'node:path';

export interface JobRunHistoryEntry {
  jobId: string;
  company: string;
  title: string;
  provider: string;
  lane: string;
  url: string;
  status: 'applied' | 'failed' | 'paused_for_review' | 'skipped' | 'queued';
  reason: string;
  fieldsFilled: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  receiptVerified?: boolean;
  receiptSource?: 'network_post' | 'dom_confirmation' | 'url_redirect' | 'none';
  attemptId?: string;
  fieldsFound?: number;
  unmappedRequiredFields?: number;
  validationErrors?: number;
  reachesReviewStep?: boolean;
  isFullyCompleted?: boolean;
  canonicalKey?: string;
  phaseOfFailure?: string;
  lastVerifiedProgress?: string;
  setupMs?: number;
  navigationMs?: number;
  authMs?: number;
  formEntryMs?: number;
  fillMs?: number;
  validationMs?: number;
}

export const HISTORY_FILE = path.resolve('state/autoapply/portal-review/run-history.jsonl');

const seenAttemptIdsByFile = new Map<string, Set<string>>();

export function resetRunHistoryCache(filePath?: string): void {
  if (filePath) {
    seenAttemptIdsByFile.delete(path.resolve(filePath));
  } else {
    seenAttemptIdsByFile.clear();
  }
}

function getSeenAttemptIds(filePath: string): Set<string> {
  const resolved = path.resolve(filePath);
  let seen = seenAttemptIdsByFile.get(resolved);
  if (!seen) {
    seen = new Set<string>();
    seenAttemptIdsByFile.set(resolved, seen);
    if (fs.existsSync(resolved)) {
      try {
        const content = fs.readFileSync(resolved, 'utf8');
        const lines = content.split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed.attemptId === 'string' && parsed.attemptId) {
              seen.add(parsed.attemptId);
            }
          } catch {}
        }
      } catch {}
    }
  }
  return seen;
}

let lastAppendedJobId = '';
let lastAppendedTime = 0;

/**
 * Sanitizes any corrupted entries with durationMs > 360,000 in run-history.jsonl
 */
export function sanitizeRunHistoryFile(filePath = HISTORY_FILE): number {
  if (!fs.existsSync(filePath)) return 0;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    let sanitizedCount = 0;
    const lines = content.split(/\r?\n/);
    const newLines = lines.map(line => {
      if (!line.trim()) return line;
      try {
        const parsed = JSON.parse(line);
        if (parsed) {
          if (typeof parsed.durationMs === 'number' && parsed.durationMs > 360_000) {
            parsed.durationMs = 360_000;
            sanitizedCount++;
          }
          return JSON.stringify(parsed);
        }
      } catch {}
      return line;
    });
    if (sanitizedCount > 0) {
      fs.writeFileSync(filePath, newLines.join('\n'), 'utf8');
    }
    return sanitizedCount;
  } catch {
    return 0;
  }
}

export function appendJobRunHistory(entry: JobRunHistoryEntry, filePath = HISTORY_FILE): void {
  // Prevent test fixtures and local servers from polluting production history file
  if (filePath === HISTORY_FILE && (
    (entry.url && (entry.url.includes('127.0.0.1') || entry.url.includes('localhost') || entry.url.includes('fixture.example'))) ||
    (entry.jobId && (entry.jobId.startsWith('workday:fixture') || entry.jobId.startsWith('workday:abb')))
  )) {
    return;
  }

  // AP-MEASURE-01: Terminal Outcome Deduplication
  // Guarantee exactly one terminal outcome write per attempt in run-history.jsonl
  if (entry.attemptId) {
    const seen = getSeenAttemptIds(filePath);
    if (seen.has(entry.attemptId)) {
      return;
    }
    seen.add(entry.attemptId);
  } else {
    // Ticket GEN-70: Deduplicate rapid consecutive calls for the same job
    const now = Date.now();
    if (entry.jobId && entry.jobId === lastAppendedJobId && now - lastAppendedTime < 5000) {
      return;
    }
    lastAppendedJobId = entry.jobId;
    lastAppendedTime = now;
  }

  // AP-MEASURE-01: True Required-Field Completion Metric
  // isFullyCompleted = (fieldsFound > 0) && (unmappedRequiredFields === 0) && (validationErrors === 0) && (reachesReviewStep === true)
  if (entry.isFullyCompleted === undefined) {
    const fieldsFound = Number(entry.fieldsFound ?? entry.fieldsFilled ?? 0);
    const unmappedReq = entry.unmappedRequiredFields !== undefined ? Number(entry.unmappedRequiredFields) : undefined;
    const valErrors = Number(entry.validationErrors ?? 0);
    const reachesReview = entry.reachesReviewStep === true;
    entry.isFullyCompleted = (fieldsFound > 0) && (unmappedReq === 0) && (valErrors === 0) && reachesReview;
  }

  // Ticket GEN-75: Clamp durationMs to max 360,000 ms (6 min)
  entry.durationMs = Math.min(360_000, Math.max(0, entry.durationMs || 0));

  // Ticket GEN-70: Never mark jobs applied if fieldsFilled === 0 or reason indicates failure/timeout
  if (entry.status === 'applied') {
    if ((entry.fieldsFilled || 0) === 0 || /timed out|runner closed|failed|error|exception/i.test(entry.reason || '')) {
      entry.status = 'failed';
    }
  }

  // AP-TIMEOUT-02: Ensure 100% of timeouts state the exact phase of failure and lastVerifiedProgress
  if (/timed\s*out|timeout|watchdog/i.test(entry.reason || '') || entry.phaseOfFailure) {
    const phase = entry.phaseOfFailure || 'form_filling';
    const progress = entry.lastVerifiedProgress || 'none';
    if (/^Job timed out(?: after \d+ms)?$|^Job timed out or runner closed$/i.test(entry.reason.trim())) {
      entry.reason = `Job timed out in ${phase} phase (last progress: ${progress})`;
    } else if (!entry.reason.includes('last progress') && entry.lastVerifiedProgress) {
      entry.reason = `${entry.reason} (last progress: ${entry.lastVerifiedProgress})`;
    }
  }

  // Narrative text cannot establish an employer receipt.
  if (entry.status === 'applied' && entry.receiptVerified !== true) entry.status = 'paused_for_review';

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf8');
}

export function readJobRunHistory(maxLines = 2000, filePath = HISTORY_FILE): JobRunHistoryEntry[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return [];

    // Fast tail-read: read at most 512KB from the end of the file
    const bytesToRead = Math.min(stat.size, 512 * 1024);
    const buffer = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(filePath, 'r');
    try { fs.readSync(fd, buffer, 0, bytesToRead, stat.size - bytesToRead); }
    finally { fs.closeSync(fd); }

    const text = buffer.toString('utf8');
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    const validLines = bytesToRead < stat.size ? lines.slice(1) : lines;

    return validLines
      .slice(-maxLines)
      .map(l => {
        try {
          const item = JSON.parse(l) as JobRunHistoryEntry;
          if (item && item.durationMs > 360_000) {
            item.durationMs = 360_000;
          }
          return item;
        } catch {
          return null;
        }
      })
      .filter((x): x is JobRunHistoryEntry => x !== null)
      .reverse();
  } catch {
    return [];
  }
}
