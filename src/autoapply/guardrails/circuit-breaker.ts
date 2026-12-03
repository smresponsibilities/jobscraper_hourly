export type CircuitBreakReason =
  | 'NEXT_CLICK_BUDGET_EXCEEDED'
  | 'SECOND_CLICK_WITHOUT_VERIFIED_HEAL'
  | 'STEP_TIMEOUT_EXCEEDED'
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
  maxStaleFillIterations: 5,
  maxTouchesPerField: 3,
  maxAdditiveRowBuffer: 1,
};

export class StepCircuitBreaker {
  private readonly cfg: StepGuardConfig;
  private stepIndex = 0;
  private stepHash = '';
  private stepStartedAt = Date.now();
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

  checkStepTimeout(): void {
    const elapsed = Date.now() - this.stepStartedAt;
    if (elapsed > this.cfg.maxStepDurationMs) {
      throw new CircuitBreakError(
        'STEP_TIMEOUT_EXCEEDED',
        `Step ${this.stepIndex} exceeded ${this.cfg.maxStepDurationMs}ms (${elapsed}ms).`,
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
