// src/autoapply/watchdog-timer.ts

export const MAX_ADAPTIVE_ATTEMPT_MS = 15 * 60_000;

export class JobActivityWatchdog {
  private lastActivityAt = Date.now();
  private readonly startedAt = Date.now();
  private lastStage = 'init';
  private observedFields = 0;
  private filledFields = 0;
  private allowedTotalMs: number;
  public onHeartbeat?: (stage: string) => void;

  constructor(
    public readonly maxTotalMs = 300_000, // 300s default ceiling (GEN-112)
    public readonly maxIdleMs = 90_000,   // 90s max stall cutoff (AP-TIMEOUT-02)
    public readonly adaptiveHardLimitMs: number = MAX_ADAPTIVE_ATTEMPT_MS, // 15m global ceiling
  ) {
    this.allowedTotalMs = maxTotalMs;
  }

  public recordActivity(stage: string): void {
    this.lastActivityAt = Date.now();
    this.lastStage = stage;
    try {
      this.onHeartbeat?.(stage);
    } catch {}
  }

  public extendRunway(extraMs: number): void {
    this.allowedTotalMs = Math.min(
      this.adaptiveHardLimitMs ?? MAX_ADAPTIVE_ATTEMPT_MS,
      this.allowedTotalMs + extraMs
    );
    this.lastActivityAt = Date.now();
  }

  public heartbeat(stage: string): void {
    if (this.remainingMs() > 0 && /^(?:filled_|prefilled_|advanced_step_|submit_click$|inpage_otp$|auth_|step_transition|wait_controls|navigating|widget_fill|field_)/.test(stage)) {
      this.lastActivityAt = Date.now();
      if (/^filled_/.test(stage)) {
        this.filledFields++;
        this.allowedTotalMs = Math.min(
          this.adaptiveHardLimitMs ?? MAX_ADAPTIVE_ATTEMPT_MS,
          Math.max(
            this.allowedTotalMs + 5_000,
            Math.max(this.maxTotalMs, 60_000 + this.observedFields * 6_000) + this.filledFields * 5_000,
            Date.now() - this.startedAt + Math.min(this.getEffectiveMaxIdleMs(), 120_000),
          )
        );
      }
    }
    this.lastStage = stage;
    try {
      this.onHeartbeat?.(stage);
    } catch {}
  }

  public getElapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  public getIdleMs(): number {
    return Date.now() - this.lastActivityAt;
  }

  public getLastStage(): string {
    return this.lastStage;
  }

  public getFilledFields(): number {
    return this.filledFields;
  }

  public getObservedFields(): number {
    return this.observedFields;
  }

  public getAllowedTotalMs(): number {
    return this.allowedTotalMs;
  }

  public getEffectiveMaxIdleMs(): number {
    return this.filledFields > 0 && this.maxIdleMs >= 75_000 ? Math.max(this.maxIdleMs, 120_000) : this.maxIdleMs;
  }

  /** Form discovery alone is not progress and cannot renew an expired attempt. */
  public observeForm(fieldsFound: number, fieldsFilled: number): void {
    if (!Number.isSafeInteger(fieldsFound) || fieldsFound < 0 || !Number.isSafeInteger(fieldsFilled) || fieldsFilled < 0) return;
    this.observedFields = Math.max(this.observedFields, fieldsFound);
    if (fieldsFilled <= this.filledFields || this.remainingMs() <= 0) return;
    const newlyFilled = fieldsFilled - this.filledFields;
    this.filledFields = fieldsFilled;
    const now = Date.now();
    this.lastActivityAt = now;
    this.allowedTotalMs = Math.min(this.adaptiveHardLimitMs ?? MAX_ADAPTIVE_ATTEMPT_MS, Math.max(
      this.allowedTotalMs + newlyFilled * 5_000,
      Math.max(this.maxTotalMs, 60_000 + this.observedFields * 6_000) + this.filledFields * 5_000,
      now - this.startedAt + Math.min(this.getEffectiveMaxIdleMs(), 120_000),
    ));
  }

  public remainingMs(): number {
    const effectiveIdleLimit = this.getEffectiveMaxIdleMs();
    return Math.max(0, Math.min(this.totalCeilingMs() - this.getElapsedMs(), effectiveIdleLimit - this.getIdleMs()));
  }

  private totalCeilingMs(): number {
    if (this.adaptiveHardLimitMs !== undefined) return Math.min(this.adaptiveHardLimitMs, this.allowedTotalMs);
    return this.allowedTotalMs;
  }

  public checkOrThrow(): void {
    const now = Date.now();
    const totalElapsed = now - this.startedAt;
    const idleElapsed = now - this.lastActivityAt;
    const effectiveTotalCeiling = this.totalCeilingMs();
    if (totalElapsed > effectiveTotalCeiling) {
      throw new Error(`WATCHDOG_TOTAL_TIMEOUT: Exceeded ${effectiveTotalCeiling / 1000}s total budget (last stage: ${this.lastStage})`);
    }
    const effectiveMaxIdle = this.getEffectiveMaxIdleMs();
    if (idleElapsed > effectiveMaxIdle) {
      throw new Error(`WATCHDOG_IDLE_STALL: WATCHDOG_IDLE_TIMEOUT: No progress for ${effectiveMaxIdle / 1000}s at stage: ${this.lastStage}`);
    }
  }
}

export function getProviderTimeoutConfig(urlStr: string): { maxTotalMs: number; maxIdleMs: number } {
  const u = (urlStr || '').toLowerCase();
  // Fast single-page ATS start at 180s/75s idle and auto-extend up to 15m on real field fills
  const isFastAts = /greenhouse\.io|ashbyhq\.com|lever\.co|breezy\.hr|workable\.com|recruitee\.com/i.test(u);
  if (isFastAts) {
    return { maxTotalMs: 180_000, maxIdleMs: 75_000 };
  }
  // Multi-step ATS (Workday, SmartRecruiters) keep 300s/90s initial budget (auto-extends up to 15m on active fills)
  const isSlowAts = /myworkdayjobs\.com|myworkdaysite\.com|smartrecruiters\.com|smartr\.me/i.test(u);
  if (isSlowAts) {
    return { maxTotalMs: 300_000, maxIdleMs: 90_000 };
  }
  return { maxTotalMs: 240_000, maxIdleMs: 85_000 };
}
