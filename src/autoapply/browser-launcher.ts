import { mkdirSync } from 'node:fs';
import type { BrowserContext } from 'patchright';
import type { PlaywrightProxyConfig } from './guardrails/ats-rate-limiter.js';

export type WorkdayBrowserEngine = 'camoufox' | 'patchright';

export function resolveWorkdayBrowserEngine(): WorkdayBrowserEngine {
  return process.env.WORKDAY_BROWSER_ENGINE?.toLowerCase() === 'patchright' ? 'patchright' : 'camoufox';
}

export function shouldUseCamoufoxForUrl(url: string): boolean {
  if (resolveWorkdayBrowserEngine() !== 'camoufox') return false;
  return /myworkdayjobs\.com|myworkdaysite\.com/i.test(url);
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
    ...(params.proxy ? { proxy: params.proxy } : {}),
  });
  return ctx as unknown as BrowserContext;
}
