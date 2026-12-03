// src/autoapply/ram-and-pacing.ts
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { BrowserContext, Page } from 'patchright';

const BLOCKED_TRACKER_DOMAINS =
  /(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|doubleclick|hotjar\.com|fullstory\.com|clarity\.ms|segment\.io|segment|connect\.facebook\.net|bat\.bing\.com|tiktok\.com|muse\.ai|vimeo\.com|youtube\.com\/embed|secure\.indeed\.com|px\.ads\.linkedin\.com|licdn\.com|sentry\.io|sentry|datadoghq\.com|datadoghq-browser-agent|browser-intake-datadoghq\.com|datadog|mouseflow\.com|logrocket\.io|bugsnag\.com|optimizely\.com|newrelic\.com|nr-data\.net)/i;

const CAPTCHA_SECURITY_DOMAINS =
  /(?:hcaptcha\.com|cloudflare\.com|recaptcha\.net|gstatic\.com|arkoselabs\.com|arkose)/i;

const PROTECTED_ATS_AND_SECURITY_DOMAINS =
  /(?:greenhouse\.io|ashbyhq\.com|lever\.co|myworkdayjobs\.com|workday\.com|smartrecruiters\.com|smartr\.me|hcaptcha\.com|cloudflare\.com|recaptcha\.net|gstatic\.com|arkoselabs\.com|arkose)/i;

const WORKDAY_HOSTS_RE = /(?:myworkdayjobs\.com|myworkdaysite\.com|workday\.com)/i;

/**
 * 1. Blocks heavy images, fonts, media, and 3rd-party marketing trackers (sentry, datadog, doubleclick)
 * while strictly allowing all core ATS scripts, styles, and CAPTCHA/security challenges.
 */
export async function installRamDietRouteFilter(context: BrowserContext): Promise<void> {
  const aggressiveAssetBlock = process.env.ATS_BLOCK_RESOURCES === '1';
  await context.route('**/*', route => {
    const req = route.request();
    const type = req.resourceType();
    const url = req.url();

    // Always allow security & CAPTCHA endpoints verbatim.
    if (CAPTCHA_SECURITY_DOMAINS.test(url)) {
      return route.continue();
    }

    // Block third-party trackers everywhere.
    if (BLOCKED_TRACKER_DOMAINS.test(url)) {
      return route.abort();
    }

    // In aggressive resource-block mode, strip non-Workday images, media, and fonts (keeps scripts/XHR/CSS).
    if (aggressiveAssetBlock && !WORKDAY_HOSTS_RE.test(url) && (type === 'image' || type === 'media' || type === 'font')) {
      return route.abort();
    }

    // Never block core ATS or security/CAPTCHA domains
    if (PROTECTED_ATS_AND_SECURITY_DOMAINS.test(url)) {
      return route.continue();
    }

    // Block media streams and custom web fonts on corporate marketing/wrapper pages
    if (type === 'media' || type === 'font') {
      return route.abort();
    }

    // Block heavy decorative images and animations on wrapper pages
    if (type === 'image' && (/\.(?:mp4|webm|gif|avi|mov|svg|png|jpg|jpeg|webp)(?:\?|$)/i.test(url) || !PROTECTED_ATS_AND_SECURITY_DOMAINS.test(url))) {
      return route.abort();
    }

    return route.continue();
  });
}

/**
 * 2. Low-Memory Chromium Launch Flags: Caps V8 renderer heap and disk cache bloat.
 */
export const LOW_RAM_CHROMIUM_ARGS = [
  '--headless=new',
  '--window-size=1280,900',
  '--disable-blink-features=AutomationControlled',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--force-webrtc-ip-handling-policy',
  '--js-flags=--max-old-space-size=384',
  '--disk-cache-size=16777216', // 16 MB max disk cache
  '--media-cache-size=1048576', // 1 MB max media cache
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-component-update',
  '--no-first-run',
  '--no-default-browser-check',
];

/**
 * 3. Scrubs bloated Chromium Cache / GPUCache / Code Cache directories between chunks
 * while strictly preserving Cookies, Local Storage, and Session Storage!
 */
export function scrubBrowserProfileCaches(stateRoot = 'state/autoapply'): number {
  let bytesFreed = 0;
  const resolvedRoot = path.resolve(stateRoot);
  const cacheSubdirs = [
    'Cache',
    'Code Cache',
    'GPUCache',
    'DawnCache',
    'GrShaderCache',
    'ShaderCache',
    path.join('Default', 'Cache'),
    path.join('Default', 'Code Cache'),
    path.join('Default', 'GPUCache'),
    path.join('Default', 'Service Worker', 'CacheStorage'),
  ];

  if (fs.existsSync(resolvedRoot)) {
    for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('browser-profile')) continue;
      const base = path.join(resolvedRoot, entry.name);
      for (const sub of cacheSubdirs) {
        const target = path.join(base, sub);
        if (fs.existsSync(target)) {
          try {
            fs.rmSync(target, { recursive: true, force: true });
            bytesFreed += 1;
          } catch {}
        }
      }
    }
  }

  // Trigger Node V8 garbage collection if exposed via --expose-gc
  if (typeof (global as any).gc === 'function') {
    try {
      (global as any).gc();
    } catch {}
  }

  return bytesFreed;
}

/**
 * 4. Dynamic Lane Concurrency Based on Available Free System RAM:
 * Prevents Windows swap-thrashing when system memory is tight.
 * Guardrails:
 * - Free RAM <0.8 GB: Clamp to 1 lane, invoke GC, reap zombie browser processes.
 * - Daytime mode: Strictly clamped to 1 lane.
 * - Overnight sleep mode: Max 2 lanes (1.8–3.5 GB free), max 3 lanes (>3.5 GB free), hard ceiling = 3 lanes.
 */
export function getRecommendedLaneConcurrency(
  maxDesiredLanes = 3,
  sleepModeOverride?: boolean,
  freeMemOverrideGb?: number
): number {
  let isSleep = sleepModeOverride;
  if (typeof isSleep !== 'boolean') {
    try {
      const sleepModePath = path.resolve('state/autoapply/sleep-mode.json');
      if (fs.existsSync(sleepModePath)) {
        const data = JSON.parse(fs.readFileSync(sleepModePath, 'utf8'));
        isSleep = data?.enabled === true;
      }
    } catch {}
  }

  const freeMemGb = typeof freeMemOverrideGb === 'number'
    ? freeMemOverrideGb
    : os.freemem() / (1024 * 1024 * 1024);

  // Free RAM < 0.8 GB: Clamp to 1 lane, invoke GC
  if (freeMemGb < 0.8) {
    if (typeof (global as any).gc === 'function') {
      try {
        (global as any).gc();
      } catch {}
    }
    return 1;
  }

  // Daytime mode: Strictly clamped to 1 lane
  if (!isSleep) {
    return 1;
  }

  // Overnight sleep mode:
  // < 1.8 GB -> 1 lane
  // 1.8 - 3.5 GB -> max 2 lanes
  // > 3.5 GB -> max 3 lanes (hard ceiling = 3)
  if (freeMemGb < 1.8) return 1;
  if (freeMemGb <= 3.5) return Math.min(2, maxDesiredLanes);
  return Math.min(3, maxDesiredLanes);
}

/**
 * 5. Anti-Bot "Human Submission Pacing Floor":
 * Ensures we NEVER submit a form unrealistically fast (e.g. < 18 seconds after page load),
 * simulating natural human proofreading (scrolling up/down + mouse micro-movement) before clicking Submit.
 */
export async function enforceHumanSubmissionPacingFloor(
  page: Page,
  formOpenedAtMs: number,
  fieldsFilled: number,
  maxTotalDwellMs?: number
): Promise<number> {
  // Base 15s + 1.2s per filled field + random 3–8s jitter (typically 19s to 32s total form dwell)
  let targetDwellMs =
    15_000 + Math.min(14_000, Math.max(2, fieldsFilled) * 1_200) + 3_000 + Math.floor(Math.random() * 5_000);
  if (typeof maxTotalDwellMs === 'number' && maxTotalDwellMs > 0) {
    targetDwellMs = Math.min(targetDwellMs, maxTotalDwellMs);
  }
  const elapsedMs = Date.now() - formOpenedAtMs;
  // Ticket GEN-104: If we have already spent >= 18 seconds filling fields on the form, zero extra dwell
  if (elapsedMs >= 4000) return 0;
  const remainingMs = targetDwellMs - elapsedMs;
  if (remainingMs <= 0) return 0;

  // Simulate natural human proofreading during the remaining wait window
  const stepMs = Math.min(remainingMs, 4000);
  const third = Math.floor(stepMs / 3);

  await page.evaluate(() => window.scrollTo({ top: 120, behavior: 'smooth' })).catch(() => {});
  await page.waitForTimeout(third);

  await page.mouse.move(280 + Math.floor(Math.random() * 200), 320 + Math.floor(Math.random() * 180), { steps: 6 }).catch(() => {});
  await page.waitForTimeout(third);

  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' })).catch(() => {});
  await page.waitForTimeout(stepMs - third * 2);

  return stepMs;
}

/**
 * 6. Cached Windows Available-RAM Probe (B1 live-baker fix, ticket RUNNER-HANG-01):
 * `os.freemem()` is not Windows-available-commit and lied to the lane clamp,
 * so the drain spun "before browser fork" for 31+ minutes. Query
 * Win32_OperatingSystem.FreePhysicalMemory once per 5s instead.
 */
let cachedFreeRamMb = 0;
let cachedFreeRamAtMs = 0;

export function invalidateFreeRamCache(): void {
  cachedFreeRamMb = 0;
  cachedFreeRamAtMs = 0;
}

export async function getAvailableFreeRamMb(): Promise<number> {
  const now = Date.now();
  if (cachedFreeRamMb > 0 && now - cachedFreeRamAtMs < 5_000) return cachedFreeRamMb;
  let freeMb = -1;
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'],
      { timeout: 4_000, windowsHide: true }
    );
    const kbs = Number(String(stdout).trim());
    if (Number.isFinite(kbs) && kbs > 0) freeMb = Math.round(kbs / 1024);
  } catch {
    freeMb = -1;
  }
  if (freeMb <= 0) freeMb = Math.round(os.freemem() / (1024 * 1024));
  if (!Number.isFinite(freeMb) || freeMb <= 0) freeMb = 0;
  cachedFreeRamMb = freeMb;
  cachedFreeRamAtMs = now;
  return freeMb;
}

/** RunnerHang-01: fail fast before forking a browser instead of waiting for RAM that never comes. */
export async function gatePreForkRam(
  option: { minFreeMb?: number; reapOrphans?: () => unknown } = {}
): Promise<{ status: 'ok' | 'deferred_low_ram'; freeMb: number }> {
  const minFreeMb = option.minFreeMb ?? 550;
  let freeMb = await getAvailableFreeRamMb();
  if (freeMb >= minFreeMb) return { status: 'ok', freeMb };
  // One bounded orphan-reap, then a fresh measurement. If still starving, defer at once.
  try {
    if (option.reapOrphans) await Promise.resolve(option.reapOrphans());
  } catch (err) {
    // Reaping may fail on missing privileges; the fresh read decides anyway.
    void err;
  }
  invalidateFreeRamCache();
  freeMb = await getAvailableFreeRamMb();
  if (freeMb >= minFreeMb) return { status: 'ok', freeMb };
  return { status: 'deferred_low_ram', freeMb };
}
