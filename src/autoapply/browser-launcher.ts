import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'patchright';
import type { PlaywrightProxyConfig } from './guardrails/ats-rate-limiter.js';

export type WorkdayBrowserEngine = 'camoufox' | 'patchright';
export type DetectedAts = 'workday' | 'smartrecruiters' | 'greenhouse' | 'lever' | 'ashby' | 'other';

export function detectAtsForUrl(url: string): DetectedAts {
  const u = url.toLowerCase();
  if (/myworkdayjobs\.com|myworkdaysite\.com/.test(u)) return 'workday';
  if (/smartrecruiters\.com|smartr\.me/.test(u)) return 'smartrecruiters';
  if (/greenhouse\.io/.test(u)) return 'greenhouse';
  if (/lever\.co/.test(u)) return 'lever';
  if (/ashbyhq\.com/.test(u)) return 'ashby';
  return 'other';
}

export function resolveWorkdayBrowserEngine(): WorkdayBrowserEngine {
  return process.env.WORKDAY_BROWSER_ENGINE?.toLowerCase() === 'patchright' ? 'patchright' : 'camoufox';
}

/**
 * TKT-705: Resolves which ATS platforms route through Camoufox via `CAMOUFOX_ATS`
 * (e.g. `workday,smartrecruiters`). Defaults to `workday` unless disabled.
 */
export function resolveCamoufoxAtsSet(): Set<DetectedAts> {
  const raw = process.env.CAMOUFOX_ATS?.trim();
  if (raw) {
    const out = new Set<DetectedAts>();
    if (/^(?:none|off|false|0)$/i.test(raw)) return out;
    for (const token of raw.split(',')) {
      const norm = token.trim().toLowerCase() as DetectedAts;
      if (['workday', 'smartrecruiters', 'greenhouse', 'lever', 'ashby'].includes(norm)) {
        out.add(norm);
      }
    }
    return out;
  }
  return resolveWorkdayBrowserEngine() === 'camoufox' ? new Set<DetectedAts>(['workday']) : new Set<DetectedAts>();
}

export function shouldUseCamoufoxForUrl(url: string): boolean {
  const ats = detectAtsForUrl(url);
  if (ats === 'workday' && resolveWorkdayBrowserEngine() !== 'camoufox') {
    return false;
  }
  return resolveCamoufoxAtsSet().has(ats);
}

/**
 * TKT-602: Shared persistent Camoufox profile per lane so daemon and canary
 * reuse authenticated Workday sessions instead of cold-starting every run.
 */
export function resolveCamoufoxProfileDir(
  lane = 'workday',
  stateRoot = path.resolve(process.cwd(), 'state/autoapply/portal-review')
): string {
  const norm = lane.replace(/^lane-?/i, '').toLowerCase() || 'workday';
  return path.join(stateRoot, `browser-profile-camoufox-${norm}`);
}

export interface CamoufoxLaunchParams {
  userDataDir: string;
  headless: boolean;
  proxy?: PlaywrightProxyConfig;
}

/**
 * TKT-503: Launches a persistent Camoufox (anti-detect Gecko) context when
 * WORKDAY_BROWSER_ENGINE=camoufox is enabled for Workday lanes.
 */
export async function launchCamoufoxPersistentContext(params: CamoufoxLaunchParams): Promise<BrowserContext> {
  mkdirSync(params.userDataDir, { recursive: true });
  const { Camoufox } = await import('camoufox');
  const ctx = await Camoufox({
    persistent_context: true,
    user_data_dir: params.userDataDir,
    headless: params.headless,
    os: 'windows',
    humanize: 0.25,
    geoip: Boolean(params.proxy),
    firefox_user_prefs: {
      'browser.cache.memory.enable': false,
      'browser.cache.disk.enable': false,
      'browser.sessionhistory.max_entries': 2,
      'dom.ipc.processCount': 2,
    },
    ...(params.proxy ? { proxy: params.proxy } : {}),
  });
  return ctx as unknown as BrowserContext;
}

let sharedPdfBrowser: Browser | null = null;
let pdfIdleTimer: NodeJS.Timeout | null = null;

export function isPdfBrowserActive(): boolean {
  return Boolean(sharedPdfBrowser?.isConnected?.());
}

export async function closePdfBrowser(): Promise<void> {
  if (pdfIdleTimer) {
    clearTimeout(pdfIdleTimer);
    pdfIdleTimer = null;
  }
  const active = sharedPdfBrowser;
  sharedPdfBrowser = null;
  if (!active) return;
  try {
    await active.close();
  } catch (err) {
    console.warn('[pdf-browser] close warning:', err instanceof Error ? err.message : String(err));
  }
}

export async function getPdfBrowser(launchFn?: () => Promise<Browser>): Promise<Browser> {
  if (!sharedPdfBrowser || !sharedPdfBrowser.isConnected()) {
    sharedPdfBrowser = launchFn
      ? await launchFn()
      : await chromium.launch({
          channel: 'chrome',
          headless: true,
          args: ['--headless=new', '--disable-dev-shm-usage'],
        });
  }
  return sharedPdfBrowser;
}

/**
 * TKT-801: Borrows the decoupled PDF Chromium helper and disposes it cleanly
 * after idleMs (default 20s) so idle Chromium never pins host RAM alongside Camoufox.
 */
export async function withPdfBrowser<T>(
  fn: (browser: Browser) => Promise<T>,
  options?: { idleMs?: number; launchFn?: () => Promise<Browser> }
): Promise<T> {
  if (pdfIdleTimer) {
    clearTimeout(pdfIdleTimer);
    pdfIdleTimer = null;
  }
  const browser = await getPdfBrowser(options?.launchFn);
  try {
    return await fn(browser);
  } finally {
    const delayMs = options?.idleMs ?? 20_000;
    pdfIdleTimer = setTimeout(() => {
      void closePdfBrowser();
    }, delayMs);
    pdfIdleTimer.unref?.();
  }
}
