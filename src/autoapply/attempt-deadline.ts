import type { BotRunReport } from './types.js';
import { hasObservedApplicationReceipt } from './daemon-control.js';

export class AttemptTimeoutError extends Error {
  readonly isTimeout = true;
  readonly phase: string;
  readonly budgetMs: number;
  readonly elapsedMs: number;
  readonly lastVerifiedProgress?: string;

  constructor(phase: string, budgetMs: number, elapsedMs: number, lastVerifiedProgress?: string) {
    const progressSuffix = lastVerifiedProgress ? ` (last progress: ${lastVerifiedProgress})` : '';
    super(`[DEADLINE] ${phase} timed out after ${elapsedMs}ms (budget: ${budgetMs}ms)${progressSuffix}`);
    this.name = 'AttemptTimeoutError';
    this.phase = phase;
    this.budgetMs = budgetMs;
    this.elapsedMs = elapsedMs;
    this.lastVerifiedProgress = lastVerifiedProgress;
  }
}

export class AttemptDeadline {
  readonly totalBudgetMs: number;
  readonly startMs: number;
  readonly deadlineMs: number;

  constructor(totalBudgetMs: number, startMs = Date.now()) {
    this.totalBudgetMs = Math.max(0, totalBudgetMs);
    this.startMs = startMs;
    this.deadlineMs = startMs + this.totalBudgetMs;
  }

  elapsedMs(): number {
    return Math.max(0, Date.now() - this.startMs);
  }

  remainingMs(): number {
    return Math.max(0, this.deadlineMs - Date.now());
  }

  isExpired(): boolean {
    return Date.now() >= this.deadlineMs;
  }

  checkExpired(phaseName = 'Operation'): void {
    if (this.isExpired()) {
      throw new AttemptTimeoutError(phaseName, this.totalBudgetMs, this.elapsedMs());
    }
  }
}

export interface StepDeadlineOptions<T> {
  clampMs?: number;
  onLateResource?: (resource: T) => void | Promise<void>;
  onTimeout?: () => void;
}

export async function runStepWithDeadline<T>(
  deadline: AttemptDeadline,
  phaseName: string,
  action: (signal: AbortSignal, remainingBudgetMs: number) => Promise<T>,
  options?: StepDeadlineOptions<T>
): Promise<T> {
  deadline.checkExpired(phaseName);

  let budget = deadline.remainingMs();
  if (options?.clampMs && options.clampMs > 0) {
    budget = Math.min(budget, options.clampMs);
  }
  if (budget <= 0) {
    throw new AttemptTimeoutError(phaseName, deadline.totalBudgetMs, deadline.elapsedMs());
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | null = null;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new AttemptTimeoutError(phaseName, deadline.totalBudgetMs, deadline.elapsedMs()));
      try {
        controller.abort();
      } catch {}
      try {
        options?.onTimeout?.();
      } catch {}
    }, budget);
  });

  const actionPromise = Promise.resolve().then(() => action(controller.signal, budget)).then(
    (result) => {
      if (timedOut) {
        if (options?.onLateResource) {
          try {
            const cleanup = options.onLateResource(result);
            if (cleanup && typeof (cleanup as Promise<void>).then === 'function') {
              cleanup.catch(() => {});
            }
          } catch {}
        }
      }
      return result;
    },
    (err) => {
      if (timedOut) {
        return undefined as unknown as T;
      }
      throw err;
    }
  );

  try {
    return await Promise.race([actionPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Hard timeout with immediate rejection at deadline.
 * Synchronously triggers cancellation (onTimeout) without awaiting cleanup,
 * preventing hanging cleanup handlers from removing the deadline or letting original run win.
 */
export async function runWithHardTimeout<T>(
  promise: Promise<T>,
  timeoutMs = 95_000,
  label = 'Job',
  onTimeout?: () => void | Promise<void>,
  remainingMs?: () => number,
  getLastProgress?: () => string | undefined,
): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const startedAt = Date.now();

  const timeoutPromise = new Promise<never>((_, reject) => {
    const expireOrRearm = () => {
      if (remainingMs) {
        let remaining = 0;
        try { remaining = remainingMs(); } catch {}
        if (Number.isFinite(remaining) && remaining > 0) {
          timer = setTimeout(expireOrRearm, remaining);
          return;
        }
      }
      const progress = getLastProgress ? getLastProgress() : undefined;
      const progressSuffix = progress ? ` (last progress: ${progress})` : '';
      reject(new Error(`${label} timed out after ${remainingMs ? Date.now() - startedAt : timeoutMs}ms${progressSuffix}`));
      if (onTimeout) {
        try {
          const res = onTimeout();
          if (res && typeof (res as Promise<void>).then === 'function') {
            void res.catch((err) => console.error(`[TIMEOUT] Background cleanup error for ${label}:`, err));
          }
        } catch (err) {
          console.error(`[TIMEOUT] Cancellation handler error for ${label}:`, err);
        }
      }
    };
    let initialTimeout = timeoutMs;
    if (remainingMs) {
      try { initialTimeout = Math.min(timeoutMs, Math.max(0, remainingMs())); } catch { initialTimeout = 0; }
    }
    timer = setTimeout(expireOrRearm, initialTimeout);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface AttemptEvidenceAssessment {
  isConfirmedReceipt: boolean;
  isAmbiguous: boolean;
  status: 'submitted' | 'paused_for_review' | 'failed';
  reason: string;
  reviewKind?: 'receipt' | 'answers';
  receipt?: BotRunReport['receipt'];
  submissionAttempted: boolean;
}

/**
 * Assesses evidence after a runner attempt interrupted or encountered error.
 * Unreadable or missing checkpoints after runner start are treated as ambiguous
 * unless trustworthy evidence proves no submission was attempted.
 */
export function evaluateAttemptEvidence(input: {
  checkpointReport?: any;
  isCheckpointReadable: boolean;
  isCheckpointMissing: boolean;
  hasPersistedSubmitEvents: boolean;
  partialReport?: {
    fieldsFound?: number;
    fieldsFilled?: number;
    actions?: Array<{ type?: string }>;
    lastVerifiedProgress?: string;
    phaseOfFailure?: string;
    currentPhase?: string;
  };
  isNetworkDrop?: boolean;
  phase?: string;
  lastVerifiedProgress?: string;
}): AttemptEvidenceAssessment {
  const {
    checkpointReport,
    isCheckpointReadable,
    isCheckpointMissing,
    hasPersistedSubmitEvents,
    partialReport,
    isNetworkDrop,
  } = input;

  // 1. Check if observed receipt is confirmed
  if (isCheckpointReadable && checkpointReport && hasObservedApplicationReceipt(checkpointReport)) {
    return {
      isConfirmedReceipt: true,
      isAmbiguous: false,
      status: 'submitted',
      reason: 'Application submitted and receipt verified',
      receipt: checkpointReport.receipt || checkpointReport,
      submissionAttempted: true,
    };
  }

  // 2. Check for explicit submission dispatch in checkpoint
  const submitDispatchedInCheckpoint =
    isCheckpointReadable &&
    (checkpointReport?.submissionAttempted === true ||
      ['clicked', 'dispatched', 'confirmed'].includes(checkpointReport?.submission?.phase));

  // 3. Check for submit action in partial report
  const submitActionInPartial = partialReport?.actions?.some((a) => a?.type === 'submit');

  // 4. Determine if outcome is ambiguous
  const isPreSubmitEarlyExit =
    !hasPersistedSubmitEvents &&
    !submitActionInPartial &&
    !submitDispatchedInCheckpoint &&
    (checkpointReport?.submissionAttempted === false ||
      (partialReport && ((partialReport.fieldsFilled ?? 0) === 0 || ['setup', 'navigation', 'auth'].includes(partialReport.currentPhase || ''))));

  const isAmbiguous =
    !isPreSubmitEarlyExit &&
    (submitDispatchedInCheckpoint ||
      submitActionInPartial ||
      hasPersistedSubmitEvents ||
      checkpointReport?.submissionAttempted !== false || // No explicit pre-submit state.
      !isCheckpointReadable || // corrupt checkpoint
      isCheckpointMissing); // missing checkpoint after runner start

  if (isAmbiguous) {
    let reason = 'Submit clicked but interrupted; verify employer receipt before retrying';
    if (isNetworkDrop) {
      reason = 'Network failure after submit click; verify employer receipt before retrying';
    } else if (isCheckpointMissing || !isCheckpointReadable) {
      reason = 'Runner interrupted with unconfirmed/missing checkpoint; verify employer receipt before retrying';
    }

    return {
      isConfirmedReceipt: false,
      isAmbiguous: true,
      status: 'paused_for_review',
      reason,
      reviewKind: 'receipt',
      submissionAttempted: true,
    };
  }

  // 5. Trustworthy evidence proves no submission was attempted
  const filled = partialReport?.fieldsFilled ?? checkpointReport?.fieldsFilled ?? 0;
  const found = partialReport?.fieldsFound ?? checkpointReport?.fieldsFound ?? 0;
  const phase = input.phase || input.partialReport?.phaseOfFailure || input.partialReport?.currentPhase || 'form_filling';
  const lastProgress = input.lastVerifiedProgress || input.partialReport?.lastVerifiedProgress;
  const progressText = lastProgress ? `, last progress: ${lastProgress}` : '';
  return {
    isConfirmedReceipt: false,
    isAmbiguous: false,
    status: 'failed',
    reason: `Runner timed out during ${phase} (${filled} filled of ${found}${progressText}); safe to retry`,
    reviewKind: 'answers',
    submissionAttempted: false,
  };
}
