import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface OvernightConfig {
  durationHours: number;
  maxSinglePageLanes: number;
  recycleBrowserEveryNJobs: number;
  minFreeRamForTwoLanesMb: number;
  emergencyClampRamMb: number;
  maxWorkdayRunsPerHour: number;
  reportPath: string;
}

export interface OvernightSummary {
  startedAt: string;
  endedAt: string;
  durationMinutes: number;
  preFlightClosedPruned: number;
  attempted: number;
  applied: number;
  netEligibleSubmitRatePct: number;
  pausedHumanOnly: number;
  deferredCaptcha: number;
  failedValidation: number;
  failedTimeout: number;
  llmCalls: number;
  llmCacheHits: number;
  llmProvider?: string | null;
  minAvailableRamMb: number;
  haltedReason?: string | null;
  shedAts?: string[];
  appliedJobs: Array<{ ats: string; company: string; title: string; elapsedSec: number }>;
  topHumanOnlyQuestions: Array<{ question: string; count: number }>;
  topErrors?: Array<{ reason: string; count: number }>;
}

export interface OvernightHealthState {
  consecutiveZeroApplyRuns: number;
  consecutiveSameError: Record<string, number>;
  quarantinedAtsForShift: string[];
  lastHeartbeatAt: string;
  autoPausedReason: string | null;
}

export const DEFAULT_OVERNIGHT_CONFIG: OvernightConfig = {
  durationHours: Number(process.env.OVERNIGHT_HOURS ?? '8'),
  maxSinglePageLanes: 2,
  recycleBrowserEveryNJobs: 8,
  minFreeRamForTwoLanesMb: 1_500,
  emergencyClampRamMb: 900,
  maxWorkdayRunsPerHour: Number(process.env.WORKDAY_MAX_RUNS_PER_HOUR ?? '8'),
  reportPath: path.resolve(process.cwd(), 'out/overnight-report.md'),
};

/** Returns currently available host RAM in MiB without spawning subprocesses. */
export function getAvailableRamMb(): number {
  return Math.round(os.freemem() / (1024 * 1024));
}

/** Dynamically chooses 1 or 2 non-Workday Chromium lanes based on available RAM. */
export function computeOvernightLaneCount(
  cfg: OvernightConfig = DEFAULT_OVERNIGHT_CONFIG,
  availableRamMbOverride?: number
): {
  lanes: number;
  availableRamMb: number;
} {
  const availableRamMb = availableRamMbOverride ?? getAvailableRamMb();
  if (availableRamMb >= cfg.minFreeRamForTwoLanesMb) {
    return { lanes: cfg.maxSinglePageLanes, availableRamMb };
  }
  return { lanes: 1, availableRamMb };
}

/** Parses `DISABLED_ATS` comma-separated ATS names (e.g. `amazon,smartrecruiters`). */
export function parseDisabledAtsSet(raw = process.env.DISABLED_ATS ?? ''): Set<string> {
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

const DEFAULT_OVERNIGHT_ATS = ['greenhouse', 'lever', 'ashby', 'breezy', 'workday'];

/** Parses `OVERNIGHT_ATS` allowlist (defaults to greenhouse,lever,ashby,breezy,workday). */
export function parseAllowedOvernightAtsSet(raw = process.env.OVERNIGHT_ATS ?? ''): Set<string> {
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return new Set(parsed.length > 0 ? parsed : DEFAULT_OVERNIGHT_ATS);
}

/**
 * Tracks consecutive zero-apply runs globally and per ATS during an overnight shift
 * so broken platforms are shed automatically and a systemic failure halts cleanly.
 */
export class OvernightSafetyGuard {
  private consecutiveZeroApplies = 0;
  private readonly atsZeroStreak = new Map<string, number>();
  private readonly quarantinedAtsForShift = new Set<string>();
  private readonly sameErrorStreak = new Map<string, number>();
  private autoPausedReason: string | null = null;
  private lastHeartbeatAt = new Date().toISOString();

  constructor(
    private readonly maxGlobalZeroStreak = 20,
    private readonly maxPerAtsZeroStreak = 8
  ) {}

  isAtsShedForShift(ats: string): boolean {
    return this.quarantinedAtsForShift.has(ats.toLowerCase());
  }

  getShedAtsList(): string[] {
    return [...this.quarantinedAtsForShift];
  }

  recordAttemptOutcome(
    ats: string,
    status: string,
    errorReason?: string
  ): {
    shedAts?: string;
    haltShiftReason?: string;
  } {
    this.lastHeartbeatAt = new Date().toISOString();
    const key = (ats || 'unknown').toLowerCase();
    if (status === 'applied' || status === 'submitted') {
      this.consecutiveZeroApplies = 0;
      this.atsZeroStreak.set(key, 0);
      return {};
    }

    if (status === 'skipped_closed' || status === 'skipped' || status === 'queued') {
      return {};
    }

    this.consecutiveZeroApplies += 1;
    const atsCount = (this.atsZeroStreak.get(key) ?? 0) + 1;
    this.atsZeroStreak.set(key, atsCount);

    if (errorReason) {
      const errKey = errorReason.slice(0, 120);
      this.sameErrorStreak.set(errKey, (this.sameErrorStreak.get(errKey) ?? 0) + 1);
    }

    let shedAts: string | undefined;
    if (atsCount >= this.maxPerAtsZeroStreak && !this.quarantinedAtsForShift.has(key)) {
      this.quarantinedAtsForShift.add(key);
      shedAts = key;
    }

    if (this.consecutiveZeroApplies >= this.maxGlobalZeroStreak) {
      this.autoPausedReason = `ZERO_PROGRESS_BREAKER: ${this.consecutiveZeroApplies} consecutive non-applied runs (shed ATS: ${[...this.quarantinedAtsForShift].join(', ') || 'none'})`;
      return {
        shedAts,
        haltShiftReason: this.autoPausedReason,
      };
    }

    return { shedAts };
  }

  getHealthState(): OvernightHealthState {
    const errRecord: Record<string, number> = {};
    for (const [k, v] of this.sameErrorStreak.entries()) {
      errRecord[k] = v;
    }
    return {
      consecutiveZeroApplyRuns: this.consecutiveZeroApplies,
      consecutiveSameError: errRecord,
      quarantinedAtsForShift: [...this.quarantinedAtsForShift],
      lastHeartbeatAt: this.lastHeartbeatAt,
      autoPausedReason: this.autoPausedReason,
    };
  }
}

/** Writes crash-safe JSON heartbeat for live overnight monitoring. */
export function writeOvernightHeartbeat(
  state: OvernightHealthState & { attempted: number; applied: number; llmCalls: number; llmCacheHits: number },
  heartbeatPath = path.resolve(process.cwd(), 'out/overnight-heartbeat.json')
): void {
  fs.mkdirSync(path.dirname(heartbeatPath), { recursive: true });
  fs.writeFileSync(heartbeatPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

/** Writes the morning briefing markdown + JSON report at end of shift. */
export function writeOvernightDigest(
  summary: OvernightSummary,
  reportPath = DEFAULT_OVERNIGHT_CONFIG.reportPath
): void {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const topErrorsSection =
    summary.topErrors && summary.topErrors.length > 0
      ? ['', '## Top Failure Reasons', ...summary.topErrors.map((e) => `- (${e.count}x) ${e.reason}`)]
      : [];
  const haltBanner = summary.haltedReason ? [`- **Safety Breaker Halted Shift:** ${summary.haltedReason}`] : [];
  const shedBanner =
    summary.shedAts && summary.shedAts.length > 0 ? [`- **Shed ATS:** ${summary.shedAts.join(', ')}`] : [];
  const lines: string[] = [
    '# Overnight Autoapply Report',
    '',
    `- **Window:** ${summary.startedAt} -> ${summary.endedAt} (${summary.durationMinutes} min)`,
    `- **Applied (Receipt Verified):** **${summary.applied}** / ${summary.attempted} attempted (**${summary.netEligibleSubmitRatePct}%** of eligible jobs)`,
    `- **Pre-Flight Closed Pruned (0 Browser RAM):** ${summary.preFlightClosedPruned}`,
    `- **Deferred / Parked:** CAPTCHA=${summary.deferredCaptcha} | Human-Only=${summary.pausedHumanOnly} | Validation=${summary.failedValidation} | Timeout=${summary.failedTimeout}`,
    `- **LLM Resolver:** ${summary.llmCalls} API calls | ${summary.llmCacheHits} SQLite cache hits ($0)${summary.llmProvider ? ` | Last provider: ${summary.llmProvider}` : ''}`,
    `- **Lowest Available RAM:** ${summary.minAvailableRamMb} MB`,
    ...shedBanner,
    ...haltBanner,
    '',
    `## Applied Jobs (${summary.appliedJobs.length})`,
    '| ATS | Company | Title | Time |',
    '|---|---|---|---|',
    ...summary.appliedJobs.map((j) => `| ${j.ats} | ${j.company} | ${j.title} | ${j.elapsedSec}s |`),
    '',
    '## Top Human-Only Questions to Review in 2 Minutes',
    ...summary.topHumanOnlyQuestions.map((q) => `- (${q.count}x) ${q.question}`),
    ...topErrorsSection,
    '',
  ];
  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
  fs.writeFileSync(reportPath.replace(/\.md$/i, '.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
}
