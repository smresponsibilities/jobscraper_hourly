export type CircuitBreakReason =
  | 'NEXT_CLICK_BUDGET_EXCEEDED'
  | 'SECOND_CLICK_WITHOUT_VERIFIED_HEAL'
  | 'STEP_TIMEOUT_EXCEEDED'
  | 'STEP_IDLE_STALL'
  | 'FILL_FRAME_STALE_CONVERGENCE'
  | 'ADDITIVE_ROW_CAP_EXCEEDED'
  | 'UNHYDRATED_EMPTY_STEP';

export class CircuitBreakError extends Error {
  constructor(
    public readonly reason: CircuitBreakReason,
    message: string,
    public readonly snapshot: StepGuardSnapshot
  ) {
    super(`[CIRCUIT_BREAK:${reason}] ${message}`);
    this.name = 'CircuitBreakError';
  }
}

export interface StepGuardConfig {
  maxNextClicksPerStep: number;
  maxStepDurationMs: number;
  /** Progress-aware budget: kill the step only when no recordFieldProgress() advance resumes it. */
  stepBudgetBaseMs: number;
  /** Extra budget per discovered field while progress keeps advancing. */
  perFieldBudgetMs: number;
  /** Hard ceiling for a single page pass (non-Workday 180s, Workday 240s per live-baker spec). */
  stepBudgetCapMs: number;
  /** Optional ceiling for extra time earned by completed fields on this step. */
  progressingStepCapMs?: number;
  /** Kill the step after this many ms with zero field progress (STEP_IDLE_STALL). */
  idleStallMs: number;
  maxStaleFillIterations: number;
  maxTouchesPerField: number;
  maxAdditiveRowBuffer: number;
}

export interface StepGuardSnapshot {
  stepIndex: number;
  stepHash: string;
  elapsedMs: number;
  nextClicks: number;
  lastHealMutated: boolean;
  staleIterations: number;
  quarantinedFields: string[];
  fieldTouches: Record<string, number>;
  events: Array<{ ts: number; event: string; detail?: string }>;
}

export class FieldDeadlineError extends Error {
  constructor(
    public readonly fieldKey: string,
    public readonly timeoutMs: number
  ) {
    super(`[FIELD_TIMEOUT] Field "${fieldKey}" exceeded ${timeoutMs}ms budget`);
    this.name = 'FieldDeadlineError';
  }
}

/**
 * Enforces a hard wall-clock ceiling on a single field interaction so one stuck
 * combobox/dropdown cannot consume the entire step budget.
 */
export async function withFieldDeadline<T>(
  fieldKey: string,
  timeoutMs: number,
  action: () => Promise<T>
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await action();
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      action(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new FieldDeadlineError(fieldKey, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const DEFAULT_CONFIG: StepGuardConfig = {
  maxNextClicksPerStep: 2,
  maxStepDurationMs: 45_000,
  stepBudgetBaseMs: 90_000,
  perFieldBudgetMs: 4_000,
  stepBudgetCapMs: 180_000,
  idleStallMs: 30_000,
  maxStaleFillIterations: 5,
  maxTouchesPerField: 3,
  maxAdditiveRowBuffer: 1,
};

export class StepCircuitBreaker {
  private readonly cfg: StepGuardConfig;
  private stepIndex = 0;
  private stepHash = '';
  private stepStartedAt = Date.now();
  private lastProgressAt = Date.now();
  private fieldsFound = 0;
  private fieldsFilled = 0;
  private initialFilled?: number;
  private verifiedProgressAt = 0;
  private nextClicks = 0;
  private lastHealMutated = false;
  private staleIterations = 0;
  private lastUnprocessedSignature = '';
  private readonly fieldTouches = new Map<string, number>();
  private readonly quarantined = new Set<string>();
  private readonly events: Array<{ ts: number; event: string; detail?: string }> = [];

  constructor(config: Partial<StepGuardConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
  }

  beginStep(stepIndex: number, stepHash: string): void {
    this.stepIndex = stepIndex;
    this.stepHash = stepHash;
    this.stepStartedAt = Date.now();
    this.lastProgressAt = Date.now();
    this.fieldsFound = 0;
    this.fieldsFilled = 0;
    this.initialFilled = undefined;
    this.verifiedProgressAt = 0;
    this.nextClicks = 0;
    this.lastHealMutated = false;
    this.staleIterations = 0;
    this.lastUnprocessedSignature = '';
    this.fieldTouches.clear();
    this.quarantined.clear();
    this.events.length = 0;
    this.record('step_begin', `idx=${stepIndex} hash=${stepHash}`);
  }

  record(event: string, detail?: string): void {
    this.events.push({ ts: Date.now() - this.stepStartedAt, event, detail });
  }

  /**
   * Progress-aware step watchdog: `recordFieldProgress()` must keep advancing
   * or the step dies after `idleStallMs` with a STEP_IDLE_STALL kill. While it
   * advances, the budget grows to `base + 4s * fieldsFound`, capped at
   * `stepBudgetCapMs`. A static kill can no longer murder a healthy form.
   */
  recordFieldProgress(fieldsFound: number, fieldsFilled = 0): void {
    if (!Number.isSafeInteger(fieldsFound) || fieldsFound < 0 || !Number.isSafeInteger(fieldsFilled) || fieldsFilled < 0) return;
    const advanced = fieldsFound > this.fieldsFound || fieldsFilled > this.fieldsFilled;
    this.initialFilled ??= fieldsFilled;
    if (fieldsFilled > Math.max(this.fieldsFilled, this.initialFilled)) this.verifiedProgressAt = Date.now();
    this.fieldsFound = Math.max(this.fieldsFound, fieldsFound);
    if (advanced) {
      this.fieldsFilled = Math.max(this.fieldsFilled, fieldsFilled);
      this.lastProgressAt = Date.now();
    }
  }

  /** Explicitly quarantine a field (e.g. after a FieldDeadlineError) so the step skips it. */
  quarantineField(refKey: string): void {
    if (this.quarantined.has(refKey)) return;
    this.quarantined.add(refKey);
    this.record('field_timeout_quarantined', refKey);
  }

  /**
   * Active fill work renews the idle deadline without growing the budget:
   * a form that is fighting one stubborn field (bounded 5s attempts +
   * quarantine rotation) must not be murdered by STEP_IDLE_STALL; a form
   * that truly hangs (zero attempts) still dies at idleStallMs.
   */
  noteFieldAttempt(): void {
    this.lastProgressAt = Date.now();
  }

  checkStepTimeout(): void {
    const elapsed = Date.now() - this.stepStartedAt;
    const idleElapsed = Date.now() - this.lastProgressAt;
    if (idleElapsed > this.cfg.idleStallMs) {
      throw new CircuitBreakError(
        'STEP_IDLE_STALL',
        `Step ${this.stepIndex} stalled ${idleElapsed}ms without field progress (fieldsFound=${this.fieldsFound}, last progress ${idleElapsed}ms ago).`,
        this.snapshot()
      );
    }
    // Legacy static ceiling: a caller that configures maxStepDurationMs alone
    // (no progress-aware fields) keeps the old kill semantics.
    const progressBudget = this.cfg.stepBudgetBaseMs + this.cfg.perFieldBudgetMs * this.fieldsFound;
    const completedHere = Math.max(0, this.fieldsFilled - (this.initialFilled ?? this.fieldsFilled));
    const earnedCap = this.cfg.stepBudgetCapMs + completedHere * this.cfg.perFieldBudgetMs;
    const cap = Math.min(this.cfg.progressingStepCapMs ?? this.cfg.stepBudgetCapMs, earnedCap);
    const progressDeadline = this.cfg.progressingStepCapMs !== undefined && this.verifiedProgressAt
      ? Math.min(this.cfg.progressingStepCapMs, this.verifiedProgressAt - this.stepStartedAt + this.cfg.idleStallMs)
      : 0;
    const effectiveBudget = Math.max(progressDeadline, Math.min(cap, Math.max(this.cfg.maxStepDurationMs, progressBudget)));
    if (elapsed > effectiveBudget) {
      throw new CircuitBreakError(
        'STEP_TIMEOUT_EXCEEDED',
        `Step ${this.stepIndex} exceeded ${effectiveBudget}ms (${elapsed}ms) at ${this.fieldsFound} fields.`,
        this.snapshot()
      );
    }
  }

  recordHealResult(mutated: boolean, filledCount: number): void {
    this.lastHealMutated = mutated && filledCount > 0;
    this.record('heal_result', `mutated=${this.lastHealMutated} filled=${filledCount}`);
  }

  assertCanClickNext(): void {
    this.checkStepTimeout();
    if (this.nextClicks >= this.cfg.maxNextClicksPerStep) {
      throw new CircuitBreakError(
        'NEXT_CLICK_BUDGET_EXCEEDED',
        `Refusing Next click #${this.nextClicks + 1} on step ${this.stepIndex} (max ${this.cfg.maxNextClicksPerStep}).`,
        this.snapshot()
      );
    }
    if (this.nextClicks >= 1 && !this.lastHealMutated) {
      throw new CircuitBreakError(
        'SECOND_CLICK_WITHOUT_VERIFIED_HEAL',
        `Refusing retry Next click on step ${this.stepIndex} because recovery made 0 verified mutations.`,
        this.snapshot()
      );
    }
    this.nextClicks++;
    this.lastHealMutated = false; // Must re-earn permission before any subsequent click
    this.record('next_click', `count=${this.nextClicks}`);
  }

  /**
   * Returns true if the field is quarantined for thrashing and must be skipped this step.
   */
  touchField(refKey: string): boolean {
    if (this.quarantined.has(refKey)) return true;
    const count = (this.fieldTouches.get(refKey) ?? 0) + 1;
    this.fieldTouches.set(refKey, count);
    if (count > this.cfg.maxTouchesPerField) {
      this.quarantined.add(refKey);
      this.record('field_quarantined', `${refKey} after ${count - 1} touches`);
      return true;
    }
    return false;
  }

  /**
   * Returns true when fillFrame should break early due to stale non-convergence.
   */
  recordFillIteration(unprocessedKeys: string[]): boolean {
    this.checkStepTimeout();
    const sig = [...unprocessedKeys].sort().join('|');
    if (sig.length > 0 && sig === this.lastUnprocessedSignature) {
      this.staleIterations++;
      if (this.staleIterations >= this.cfg.maxStaleFillIterations) {
        this.record('fill_stale_break', `keys=${unprocessedKeys.length}`);
        return true;
      }
    } else {
      this.staleIterations = 0;
      this.lastUnprocessedSignature = sig;
    }
    return false;
  }

  assertAdditiveRowAllowed(sectionName: string, currentRowCount: number, profileRowCount: number): void {
    const cap = Math.max(1, profileRowCount) + this.cfg.maxAdditiveRowBuffer;
    if (currentRowCount >= cap) {
      throw new CircuitBreakError(
        'ADDITIVE_ROW_CAP_EXCEEDED',
        `Refusing to add "${sectionName}" row: current=${currentRowCount} reached cap=${cap} (profile=${profileRowCount}).`,
        this.snapshot()
      );
    }
  }

  snapshot(): StepGuardSnapshot {
    return {
      stepIndex: this.stepIndex,
      stepHash: this.stepHash,
      elapsedMs: Date.now() - this.stepStartedAt,
      nextClicks: this.nextClicks,
      lastHealMutated: this.lastHealMutated,
      staleIterations: this.staleIterations,
      quarantinedFields: [...this.quarantined],
      fieldTouches: Object.fromEntries(this.fieldTouches.entries()),
      events: [...this.events],
    };
  }
}
