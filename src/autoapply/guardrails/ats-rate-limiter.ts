import fs from 'node:fs';
import path from 'node:path';

export type EgressBlockReason = 'http_429' | 'cloudflare_turnstile' | 'captcha_interstitial';

export interface AtsEgressState {
  ats: string;
  consecutiveBlocks: number;
  cooldownUntilMs: number;
  lastBlockReason: EgressBlockReason | null;
  lastRequestStartedAtMs: number;
  recentRunTimestampsMs: number[];
  recentCaptchaTimestampsMs?: number[];
}

export interface EgressPolicy {
  minIntervalMs: number;
  jitterMs: number;
  maxRunsPerHour: number;
  baseCooldownMs: number;
  maxCooldownMs: number;
  staleLockMs: number;
}

export const WORKDAY_EGRESS_POLICY: EgressPolicy = {
  minIntervalMs: 45_000,       // At least 45s between Workday tenant starts
  jitterMs: 30_000,            // +0..30s randomized jitter
  maxRunsPerHour: 10,          // Hard ceiling per IP across ALL *.myworkdayjobs.com hosts
  baseCooldownMs: 15 * 60_000, // 15m initial cooldown on 429 / Turnstile
  maxCooldownMs: 120 * 60_000, // Cap exponential backoff at 2h
  staleLockMs: 10 * 60_000,    // Reclaim lock if owner crashed >10m ago
};

export const SMARTRECRUITERS_EGRESS_POLICY: EgressPolicy = {
  minIntervalMs: 30_000,       // Space SmartRecruiters runs to avoid DataDome bursts
  jitterMs: 15_000,
  maxRunsPerHour: 15,
  baseCooldownMs: 10 * 60_000, // 10m cooldown after CAPTCHA / DataDome interstitial
  maxCooldownMs: 60 * 60_000,
  staleLockMs: 10 * 60_000,
};

export const GREENHOUSE_EGRESS_POLICY: EgressPolicy = {
  minIntervalMs: 5_000,
  jitterMs: 3_000,
  maxRunsPerHour: 60,
  baseCooldownMs: 5 * 60_000,
  maxCooldownMs: 30 * 60_000,
  staleLockMs: 10 * 60_000,
};

export function resolveDefaultEgressPolicy(ats: string): EgressPolicy {
  const norm = ats.toLowerCase();
  if (norm === 'smartrecruiters') return SMARTRECRUITERS_EGRESS_POLICY;
  if (norm === 'greenhouse') return GREENHOUSE_EGRESS_POLICY;
  return WORKDAY_EGRESS_POLICY;
}

export interface EgressCheckResult {
  allowed: boolean;
  waitMs: number;
  reason?: 'cooldown_active' | 'hourly_cap_reached' | 'min_interval_pacing';
  state: AtsEgressState;
}

export class AtsEgressGate {
  private readonly statePath: string;
  private readonly lockPath: string;
  private readonly policy: EgressPolicy;

  constructor(
    private readonly ats: string,
    stateDir = path.resolve(process.cwd(), 'state/autoapply/egress'),
    policy: Partial<EgressPolicy> = {}
  ) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.statePath = path.join(stateDir, `${ats}-egress-state.json`);
    this.lockPath = path.join(stateDir, `${ats}-egress.lock`);
    this.policy = { ...resolveDefaultEgressPolicy(ats), ...policy };
  }

  readState(nowMs = Date.now()): AtsEgressState {
    const empty: AtsEgressState = {
      ats: this.ats,
      consecutiveBlocks: 0,
      cooldownUntilMs: 0,
      lastBlockReason: null,
      lastRequestStartedAtMs: 0,
      recentRunTimestampsMs: [],
    };
    if (!fs.existsSync(this.statePath)) return empty;

    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as Partial<AtsEgressState>;
      const oneHourAgo = nowMs - 3_600_000;
      return {
        ...empty,
        ...parsed,
        recentRunTimestampsMs: (parsed.recentRunTimestampsMs ?? []).filter((ts) => ts >= oneHourAgo),
      };
    } catch (err) {
      console.warn(`[egress:${this.ats}] corrupt state file reset: ${(err as Error).message}`);
      return empty;
    }
  }

  private writeState(state: AtsEgressState): void {
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.statePath);
  }

  /** Evaluates cooldown, hourly cap, and minimum spacing without mutating state. */
  checkAllowed(nowMs = Date.now()): EgressCheckResult {
    const state = this.readState(nowMs);

    if (state.cooldownUntilMs > nowMs) {
      return {
        allowed: false,
        waitMs: state.cooldownUntilMs - nowMs,
        reason: 'cooldown_active',
        state,
      };
    }

    if (state.recentRunTimestampsMs.length >= this.policy.maxRunsPerHour) {
      const oldest = state.recentRunTimestampsMs[0] ?? nowMs;
      return {
        allowed: false,
        waitMs: Math.max(1_000, oldest + 3_600_000 - nowMs),
        reason: 'hourly_cap_reached',
        state,
      };
    }

    const elapsed = nowMs - state.lastRequestStartedAtMs;
    if (state.lastRequestStartedAtMs > 0 && elapsed < this.policy.minIntervalMs) {
      return {
        allowed: false,
        waitMs: this.policy.minIntervalMs - elapsed,
        reason: 'min_interval_pacing',
        state,
      };
    }

    return { allowed: true, waitMs: 0, state };
  }

  /** Marks the start of a new tenant run (counts against hourly cap & min interval). */
  recordRunStart(nowMs = Date.now()): void {
    const state = this.readState(nowMs);
    state.lastRequestStartedAtMs = nowMs;
    state.recentRunTimestampsMs.push(nowMs);
    this.writeState(state);
  }

  /** Call after a clean run with 0 429s and 0 Turnstile challenges to reset backoff. */
  recordCleanRun(nowMs = Date.now()): void {
    const state = this.readState(nowMs);
    state.consecutiveBlocks = 0;
    state.cooldownUntilMs = 0;
    state.lastBlockReason = null;
    state.recentCaptchaTimestampsMs = [];
    this.writeState(state);
  }

  /** Records a CAPTCHA interstitial and quarantines the whole ATS for 12h once threshold (default 3) is hit. */
  recordCaptchaChallenge(
    nowMs = Date.now(),
    threshold = 3,
    quarantineMs = 12 * 60 * 60_000
  ): AtsEgressState {
    const state = this.readState(nowMs);
    const windowCutoff = nowMs - 24 * 60 * 60_000;
    const recent = [...(state.recentCaptchaTimestampsMs ?? []).filter((ts) => ts >= windowCutoff), nowMs].slice(-5);
    state.recentCaptchaTimestampsMs = recent;
    state.consecutiveBlocks += 1;
    state.lastBlockReason = 'captcha_interstitial';
    if (recent.length >= threshold) {
      state.cooldownUntilMs = Math.max(state.cooldownUntilMs, nowMs + quarantineMs);
    } else {
      const fallbackCooldown = Math.min(this.policy.maxCooldownMs, this.policy.baseCooldownMs);
      state.cooldownUntilMs = Math.max(state.cooldownUntilMs, nowMs + fallbackCooldown);
    }
    this.writeState(state);
    return state;
  }

  /**
   * Call immediately on HTTP 429 or Cloudflare Turnstile interstitial.
   * Trips a host-wide cooldown across daemon + canary so the IP stops getting hammered.
   */
  recordBlock(reason: EgressBlockReason, retryAfterSeconds?: number, nowMs = Date.now()): AtsEgressState {
    const state = this.readState(nowMs);
    state.consecutiveBlocks += 1;
    state.lastBlockReason = reason;

    const expBackoff = Math.min(
      this.policy.maxCooldownMs,
      this.policy.baseCooldownMs * Math.pow(2, state.consecutiveBlocks - 1)
    );
    const retryAfterMs =
      typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? retryAfterSeconds * 1_000
        : 0;

    const durationMs = Math.max(expBackoff, retryAfterMs);
    state.cooldownUntilMs = Math.max(state.cooldownUntilMs, nowMs + durationMs);
    this.writeState(state);
    return state;
  }

  /** Computes pacing delay including randomized jitter. */
  computeJitteredWaitMs(baseWaitMs: number): number {
    const jitter = Math.floor(Math.random() * (this.policy.jitterMs + 1));
    return Math.max(0, baseWaitMs) + jitter;
  }

  /** Cross-process exclusive lock: ensures daemon and canary never hit Workday concurrently. */
  acquireExclusiveLock(ownerLabel: string, nowMs = Date.now()): { acquired: boolean; holder?: string } {
    if (fs.existsSync(this.lockPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as {
          pid?: number;
          owner?: string;
          acquiredAtMs?: number;
        };
        const isStale = !raw.acquiredAtMs || nowMs - raw.acquiredAtMs > this.policy.staleLockMs;
        let pidAlive = false;
        if (typeof raw.pid === 'number') {
          try {
            process.kill(raw.pid, 0);
            pidAlive = true;
          } catch (killErr) {
            const code = (killErr as NodeJS.ErrnoException).code;
            pidAlive = code === 'EPERM';
          }
        }
        if (!isStale && pidAlive) {
          return { acquired: false, holder: `${raw.owner ?? 'unknown'} (pid=${raw.pid})` };
        }
        fs.unlinkSync(this.lockPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          console.warn(`[egress:${this.ats}] lock inspection fallback: ${(err as Error).message}`);
        }
      }
    }

    try {
      fs.writeFileSync(
        this.lockPath,
        JSON.stringify({ pid: process.pid, owner: ownerLabel, acquiredAtMs: nowMs }) + '\n',
        { flag: 'wx', encoding: 'utf8' }
      );
      return { acquired: true };
    } catch (err) {
      return { acquired: false, holder: `concurrent-writer (${(err as Error).message})` };
    }
  }

  releaseExclusiveLock(): void {
    try {
      if (!fs.existsSync(this.lockPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as { pid?: number };
      if (raw.pid === process.pid) {
        fs.unlinkSync(this.lockPath);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.warn(`[egress:${this.ats}] release lock warning: ${(err as Error).message}`);
      }
    }
  }
}

export interface PlaywrightProxyConfig {
  server: string;
  username?: string;
  password?: string;
}

/** Parses `http://user:pass@host:port` into Playwright's `{ server, username, password }` shape. */
export function parseProxyUrl(rawProxy: string): PlaywrightProxyConfig | undefined {
  const trimmed = rawProxy.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const server = `${parsed.protocol}//${parsed.host}`;
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    return username || password ? { server, username, password } : { server };
  } catch (err) {
    console.warn(`[egress] invalid proxy URL omitted: ${(err as Error).message}`);
    return undefined;
  }
}
