import fs from 'node:fs';
import path from 'node:path';
import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { CredentialVault } from '../src/autoapply/vault.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { AtsEgressGate } from '../src/autoapply/guardrails/ats-rate-limiter.js';
import { shouldUseCamoufoxForUrl, resolveCamoufoxProfileDir } from '../src/autoapply/browser-launcher.js';
import type { BotRunReport } from '../src/autoapply/types.js';

try {
  process.loadEnvFile();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

interface CanaryTenant {
  name: string;
  ats: 'workday' | 'greenhouse' | 'ashby' | 'lever' | 'breezy';
  url: string;
  company?: string;
}

interface CanaryRunResult {
  name: string;
  ats: string;
  status: string;
  reason?: string;
  fieldsFound: number;
  fieldsFilled: number;
  fillRate: number;
  duplicateRowsCreated: number;
  circuitBreaks: number;
  elapsedMs: number;
  failureBundleDir?: string;
}

const MANIFEST_PATH = path.resolve(
  process.cwd(),
  process.env.CANARY_MANIFEST ?? 'tests/canaries/tenants.local.json'
);
const STATE_ROOT = path.resolve(process.cwd(), 'state/autoapply/portal-review');
const PROFILE_PATH = path.resolve(
  process.cwd(),
  process.env.AUTOAPPLY_PROFILE ?? path.join(STATE_ROOT, 'candidate.json')
);
const SCORECARD_PATH = path.resolve(process.cwd(), 'out/canary-scorecard.json');

const MIN_OVERALL_FILL_RATE = 85;
const MIN_WORKDAY_FILL_RATE = 85;
const PER_CANARY_TIMEOUT_MS = 480_000;

const PROFILE_SKIP_NAMES = new Set([
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
  'Crashpad',
  'Cache',
  'Code Cache',
  'GPUCache',
  'GPUPersistentCache',
  'GrShaderCache',
  'GraphiteDawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
]);

function copyDirResilient(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (PROFILE_SKIP_NAMES.has(entry.name) || entry.name.startsWith('BrowserMetrics')) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    try {
      if (entry.isDirectory()) {
        copyDirResilient(srcPath, dstPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
      }
    } catch (err) {
      console.warn(`[canary] skipped locked/unreadable profile entry ${srcPath}: ${(err as Error).message}`);
    }
  }
}

function seedWorkdayBrowserProfile(browserProfileDir: string): void {
  const defaultDir = path.join(browserProfileDir, 'Default');
  const warmWorkdayDir = path.join(STATE_ROOT, 'browser-profile-lane-workday');
  if (!fs.existsSync(defaultDir) && fs.existsSync(warmWorkdayDir)) {
    console.error(`[canary] seeding warm Workday browser profile into ${browserProfileDir}`);
    copyDirResilient(warmWorkdayDir, browserProfileDir);
  }
}

async function runSingleCanary(
  tenant: CanaryTenant,
  profile: ReturnType<typeof loadProfile>,
  vault: CredentialVault,
  mailbox: ReturnType<typeof mailboxFromEnvironment>
): Promise<CanaryRunResult> {
  const started = Date.now();
  const reportOut = path.resolve(process.cwd(), `out/canary-${tenant.name}.json`);
  const sessionDir = path.resolve(process.cwd(), `out/canary-sessions/${tenant.name}`);
  const useCamoufox = shouldUseCamoufoxForUrl(tenant.url);
  const browserProfileDir = useCamoufox
    ? resolveCamoufoxProfileDir('workday', STATE_ROOT)
    : path.join(sessionDir, 'browser-profile');
  fs.mkdirSync(path.dirname(reportOut), { recursive: true });
  fs.mkdirSync(browserProfileDir, { recursive: true });
  if (tenant.ats === 'workday' && !useCamoufox) {
    seedWorkdayBrowserProfile(browserProfileDir);
  }

  process.env.WORKDAY_STEP_ROUTER = 'true';
  process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
  const runner = new AutoApplyRunner();
  const timer = setTimeout(() => {
    console.error(`[canary:${tenant.name}] hard timeout reached (${PER_CANARY_TIMEOUT_MS}ms), closing runner`);
    void runner.close();
  }, PER_CANARY_TIMEOUT_MS);

  let rawReport: BotRunReport | null = null;
  try {
    rawReport = await Promise.race([
      runner.run({
        url: tenant.url,
        company: tenant.company ?? tenant.name.replace(/^(?:workday|greenhouse|lever|ashby|breezy)-/i, ''),
        profile,
        submit: false,
        headless: true,
        mode: 'stealth',
        sessionDir,
        browserProfileDir,
        applicationCountry: 'India',
        vault,
        mailbox,
        requisition: canonicalRequisition(tenant.url),
        timeoutMs: 450_000,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Canary ${tenant.name} timed out after ${PER_CANARY_TIMEOUT_MS}ms`)), PER_CANARY_TIMEOUT_MS)
      ),
    ]);
    fs.writeFileSync(reportOut, JSON.stringify(rawReport, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.error(`[canary:${tenant.name}] failed:`, (err as Error).message);
  } finally {
    clearTimeout(timer);
    await Promise.race([runner.close(), new Promise((r) => setTimeout(r, 5000))]);
  }

  const elapsedMs = Date.now() - started;
  if (!rawReport) {
    return {
      name: tenant.name,
      ats: tenant.ats,
      status: 'missing_report',
      fieldsFound: 0,
      fieldsFilled: 0,
      fillRate: 0,
      duplicateRowsCreated: 0,
      circuitBreaks: 1,
      elapsedMs,
    };
  }

  const fieldsFound = Number(rawReport.fieldsFound ?? 0);
  const fieldsFilled = Number(rawReport.fieldsFilled ?? 0);
  const fillRate = fieldsFound > 0 ? Number(((fieldsFilled / fieldsFound) * 100).toFixed(1)) : 0;

  return {
    name: tenant.name,
    ats: tenant.ats,
    status: String(rawReport.status ?? 'unknown'),
    reason: rawReport.reason,
    fieldsFound,
    fieldsFilled,
    fillRate,
    duplicateRowsCreated: Number(rawReport.duplicateRowsCreated ?? 0),
    circuitBreaks: rawReport.status === 'blocked_circuit_break' ? 1 : 0,
    elapsedMs,
    failureBundleDir: typeof rawReport.failureBundleDir === 'string' ? rawReport.failureBundleDir : undefined,
  };
}

async function main(): Promise<void> {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(
      `[FAIL] Canary manifest not found at ${MANIFEST_PATH}. Copy tests/canaries/tenants.example.json and fill real job URLs.`
    );
    process.exit(1);
  }
  if (!fs.existsSync(PROFILE_PATH)) {
    console.error(`[FAIL] Candidate profile not found at ${PROFILE_PATH}. Set AUTOAPPLY_PROFILE or create candidate.json.`);
    process.exit(1);
  }

  const profile = loadProfile(PROFILE_PATH);
  const canaryVaultDir = path.resolve(process.cwd(), 'out/canary-sessions/vault');
  const prodVaultDir = path.join(STATE_ROOT, 'vault');
  if (!fs.existsSync(canaryVaultDir) && fs.existsSync(prodVaultDir)) {
    fs.cpSync(prodVaultDir, canaryVaultDir, { recursive: true });
  }
  const vault = new CredentialVault(canaryVaultDir);
  const mailbox = mailboxFromEnvironment();
  const rawTenants = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as CanaryTenant[];
  const wdTenants = rawTenants.filter((t) => t.ats === 'workday');
  const otherTenants = rawTenants.filter((t) => t.ats !== 'workday');
  const tenants: CanaryTenant[] = [];
  const maxLen = Math.max(wdTenants.length, otherTenants.length);
  for (let i = 0; i < maxLen; i++) {
    if (wdTenants[i]) tenants.push(wdTenants[i]);
    if (otherTenants[i]) tenants.push(otherTenants[i]);
  }

  const usingIsolatedProxy = Boolean(process.env.WORKDAY_PROXY_URL);
  const workdayGate = new AtsEgressGate('workday');
  if (!usingIsolatedProxy && wdTenants.length > 0) {
    const lock = workdayGate.acquireExclusiveLock('canary-soak');
    if (!lock.acquired) {
      console.error(`[FAIL] Workday egress lock is held by ${lock.holder}. Stop the background daemon first.`);
      process.exit(1);
    }

    const check = workdayGate.checkAllowed();
    if (!check.allowed && check.reason === 'cooldown_active') {
      const mins = Math.ceil(check.waitMs / 60_000);
      workdayGate.releaseExclusiveLock();
      console.error(
        `[FAIL] Workday IP is in cooldown (${check.state.lastBlockReason}, ~${mins}m left). Wait for cooldown or set WORKDAY_PROXY_URL.`
      );
      process.exit(1);
    }
  }

  const results: CanaryRunResult[] = [];

  try {
    for (const tenant of tenants) {
      if (tenant.ats === 'workday' && !usingIsolatedProxy) {
        const pace = workdayGate.checkAllowed();
        if (!pace.allowed && pace.reason === 'cooldown_active') {
          const mins = Math.ceil(pace.waitMs / 60_000);
          console.error(`[canary:${tenant.name}] Workday entered cooldown (${pace.state.lastBlockReason}, ~${mins}m); stopping Workday sweep.`);
          results.push({
            name: tenant.name,
            ats: tenant.ats,
            status: 'deferred_cooldown',
            reason: `Workday egress cooldown active (${pace.state.lastBlockReason})`,
            fieldsFound: 0,
            fieldsFilled: 0,
            fillRate: 0,
            duplicateRowsCreated: 0,
            circuitBreaks: 0,
            elapsedMs: 0,
          });
          continue;
        }
        if (!pace.allowed && pace.reason === 'min_interval_pacing') {
          const sleepMs = workdayGate.computeJitteredWaitMs(pace.waitMs);
          console.error(`[canary] Pacing Workday egress for ${Math.ceil(sleepMs / 1000)}s...`);
          await new Promise((r) => setTimeout(r, sleepMs));
        }
        workdayGate.recordRunStart();
      }
      console.error(`\n[canary] Running ${tenant.name} (${tenant.ats}): ${tenant.url}`);
      const res = await runSingleCanary(tenant, profile, vault, mailbox);
      results.push(res);
      console.error(
        `[canary:${tenant.name}] status=${res.status} filled=${res.fieldsFilled}/${res.fieldsFound} (${res.fillRate}%) reason=${res.reason ?? ''}`
      );
    }
  } finally {
    if (!usingIsolatedProxy && wdTenants.length > 0) {
      workdayGate.releaseExclusiveLock();
    }
    await mailbox?.close().catch(() => {});
  }

  const totalFound = results.reduce((s, r) => s + r.fieldsFound, 0);
  const totalFilled = results.reduce((s, r) => s + r.fieldsFilled, 0);
  const overallFillRate = totalFound > 0 ? Number(((totalFilled / totalFound) * 100).toFixed(1)) : 0;

  const wd = results.filter((r) => r.ats === 'workday');
  const wdFound = wd.reduce((s, r) => s + r.fieldsFound, 0);
  const wdFilled = wd.reduce((s, r) => s + r.fieldsFilled, 0);
  const workdayFillRate = wdFound > 0 ? Number(((wdFilled / wdFound) * 100).toFixed(1)) : 0;

  const totalDuplicates = results.reduce((s, r) => s + r.duplicateRowsCreated, 0);
  const totalCircuitBreaks = results.reduce((s, r) => s + r.circuitBreaks, 0);

  const scorecard = {
    generatedAt: new Date().toISOString(),
    overallFillRate,
    workdayFillRate,
    totalDuplicates,
    totalCircuitBreaks,
    results,
  };

  fs.mkdirSync(path.dirname(SCORECARD_PATH), { recursive: true });
  fs.writeFileSync(SCORECARD_PATH, JSON.stringify(scorecard, null, 2) + '\n', 'utf8');

  console.log('\n=== TKT-501 Canary Dry-Run Scorecard ===');
  console.table(results);
  console.log(
    `Overall fill rate: ${overallFillRate}% (target >= ${MIN_OVERALL_FILL_RATE}%) | Workday: ${workdayFillRate}% (target >= ${MIN_WORKDAY_FILL_RATE}%)`
  );

  const failures: string[] = [];
  if (overallFillRate < MIN_OVERALL_FILL_RATE) failures.push(`Overall fill rate ${overallFillRate}% < ${MIN_OVERALL_FILL_RATE}%`);
  if (wd.length > 0 && workdayFillRate < MIN_WORKDAY_FILL_RATE) {
    failures.push(`Workday fill rate ${workdayFillRate}% < ${MIN_WORKDAY_FILL_RATE}%`);
  }
  if (totalDuplicates > 0) failures.push(`Duplicate work-experience rows created: ${totalDuplicates}`);
  if (totalCircuitBreaks > 0) failures.push(`Circuit-break aborts: ${totalCircuitBreaks}`);

  if (failures.length > 0) {
    console.error('\n[FAIL] TKT-501 sign-off blocked:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }

  console.log('[PASS] TKT-501 Canary Dry-Run Soak passed. Safe to proceed to TKT-502 monolith deletion.');
  process.exit(0);
}

main().catch((err) => {
  console.error('[ERROR]', err);
  process.exit(1);
});
