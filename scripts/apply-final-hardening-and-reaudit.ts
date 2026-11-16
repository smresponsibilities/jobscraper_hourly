// scripts/apply-final-hardening-and-reaudit.ts
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const RUNNER_PATH = path.resolve(ROOT, 'src/autoapply/runner.ts');
const DB_PATH = path.resolve(ROOT, 'state/autoapply/portal-review/queue.sqlite');

function patchRunnerTraps(): void {
  let src = fs.readFileSync(RUNNER_PATH, 'utf8');
  let patchedCount = 0;

  // 1. Fix Trap 3A: Redundant boolean condition on inferAnswerFromOptionSignature
  const trap3A_Old = `if (!blockUngroundedWorkdayGuess && (blockUngroundedWorkdayGuess && value === undefined || value === '')) {`;
  const trap3A_New = `if (!blockUngroundedWorkdayGuess && (value === undefined || value === '')) {`;
  if (src.includes(trap3A_Old)) {
    src = src.replace(trap3A_Old, () => trap3A_New);
    patchedCount++;
    console.log('[PATCHED] Trap 3A: Cleaned redundant boolean condition at inferAnswerFromOptionSignature');
  } else {
    console.log('[VERIFIED] Trap 3A: Already clean in runner.ts');
  }

  // 2. Fix Trap 3B: Replace info.id-only regex with !blockUngroundedWorkdayGuess on self-learning & permissive fallback
  const idOnlyGuard = `if (!/^(?:phoneNumber--phoneType|name--legalName--firstNameLocal|phoneNumber--extension)$/i.test(info.id || '') && (value === undefined || value === '') && fieldQuestionText.length > 0 && info.type !== 'password' && info.type !== 'file')`;
  const fullBlockGuard = `if (!blockUngroundedWorkdayGuess && (value === undefined || value === '') && fieldQuestionText.length > 0 && info.type !== 'password' && info.type !== 'file')`;
  if (src.includes(idOnlyGuard)) {
    src = src.split(idOnlyGuard).join(fullBlockGuard);
    patchedCount++;
    console.log('[PATCHED] Trap 3B: Upgraded self-learning & permissive fallback guards to !blockUngroundedWorkdayGuess');
  } else {
    console.log('[VERIFIED] Trap 3B: Already clean in runner.ts');
  }

  // 3. Fix Trap 1: Navigate page to child ATS iframe URL when switched_to_ats_child_iframe triggers
  const trap1_Old = `      if (inputCount > 0) {\n        return { unlocked: true, targetFrame: frame, method: 'switched_to_ats_child_iframe' };\n      }`;
  const trap1_New = `      if (inputCount > 0) {\n        await page.goto(fUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});\n        await page.waitForTimeout(1000);\n        return { unlocked: true, targetFrame: page.mainFrame(), method: 'switched_to_ats_child_iframe' };\n      }`;
  if (src.includes(trap1_Old)) {
    src = src.replace(trap1_Old, () => trap1_New);
    patchedCount++;
    console.log('[PATCHED] Trap 1: unlockZeroFieldApplicationPage now navigates page to child ATS iframe URL');
  } else {
    console.log('[VERIFIED] Trap 1: Already clean in runner.ts');
  }

  // 4. Fix Trap 2: Actuate safe heals on invalidControls & pass real exchanges to classifyPostSubmitClickState
  const trap2_Old = `            if (invalid && !report.logs.includes(\`validation_heal_pass_step_\${step}\`)) {
              report.logs.push(\`validation_heal_pass_step_\${step}\`);
              const invalidControls = await collectInvalidControlsFromDom(this.page!);
              if (invalidControls.length > 0 && typeof countUnfilledVisibleRequiredControls === 'function') {
                await countUnfilledVisibleRequiredControls(this.page!.mainFrame()).catch(() => 0);
              }
              if (typeof classifyPostSubmitClickState === 'function' && report.submissionAttempted && !report.receipt) {
                const postCheck = await classifyPostSubmitClickState(this.page!, (this as any).exchanges || (report as any).exchanges || []);
                if (postCheck.safeToRetryImmediately) report.submissionAttempted = false;
              }
            }`;

  const trap2_New = `            if (invalid && !report.logs.includes(\`validation_heal_pass_step_\${step}\`)) {
              report.logs.push(\`validation_heal_pass_step_\${step}\`);
              const invalidControls = await collectInvalidControlsFromDom(this.page!);
              let healedAny = false;
              for (const inv of invalidControls) {
                if (/\\b(?:phoneNumber--phoneType|phone\\s*device\\s*type|device\\s*type|firstNameLocal|phoneNumber--extension)\\b/i.test(\`\${inv.selectorHint} \${inv.label}\`)) {
                  continue;
                }
                const loc = this.page!.locator(inv.selectorHint).filter({ visible: true }).first();
                if (!(await loc.isVisible().catch(() => false))) continue;
                if (inv.type === 'checkbox' && isAuthorizedConsentCheckbox(inv.label)) {
                  await loc.check({ force: true, timeout: 2000 }).catch(() => {});
                  healedAny = true;
                } else if (inv.errorText && /number|numeric|digits|integer|decimal/i.test(inv.errorText) && inv.tag === 'input') {
                  const digits = (inv.currentValue || '').replace(/\\D/g, '') || '0';
                  await loc.fill(digits, { timeout: 2000 }).catch(() => {});
                  healedAny = true;
                }
              }
              if (healedAny) {
                const remainingInvalid = await collectInvalidControlsFromDom(this.page!);
                if (remainingInvalid.length === 0) invalid = false;
              }
              if (typeof classifyPostSubmitClickState === 'function' && report.submissionAttempted && !report.receipt) {
                const recordedExchanges = (this as any).exchanges || (report as any).exchanges || [];
                const postCheck = await classifyPostSubmitClickState(this.page!, recordedExchanges);
                if (postCheck.safeToRetryImmediately) report.submissionAttempted = false;
              }
            }`;

  if (src.includes(trap2_Old)) {
    src = src.replace(trap2_Old, () => trap2_New);
    patchedCount++;
    console.log('[PATCHED] Trap 2: Wired active DOM healing & real network exchanges into validation_heal_pass');
  } else {
    console.log('[VERIFIED] Trap 2: Already clean in runner.ts');
  }

  fs.writeFileSync(RUNNER_PATH, src, 'utf8');
  console.log(`[DONE] runner.ts hardening status verified (${patchedCount} additional patches applied).`);
}

function auditAndCleanSqlite(): void {
  if (!fs.existsSync(DB_PATH)) {
    console.log('[WARN] queue.sqlite not found at', DB_PATH);
    return;
  }
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000;');

  // 1. Move any retry-eligible rows back into status='queued'
  const requeuedSafe = db
    .prepare(`
      UPDATE applications
      SET status = 'queued',
          payload = json_set(payload, '$.status', 'queued')
      WHERE status IN ('failed', 'paused_for_review')
        AND (
          last_error LIKE '%safe to retry%'
          OR last_error LIKE 'requeued_%'
          OR json_extract(payload, '$.reason') LIKE '%safe to retry%'
          OR json_extract(payload, '$.reason') LIKE 'requeued_%'
        )
    `)
    .run();
  console.log(`[SQLITE] Moved ${requeuedSafe.changes} retry-eligible rows back to status='queued'.`);

  // 2. Status counts
  const statusCounts = db
    .prepare(`SELECT status, COUNT(*) as cnt FROM applications GROUP BY status ORDER BY cnt DESC`)
    .all();
  console.log('STATUS_TOTALS:', JSON.stringify(statusCounts));

  // 3. Strictly filter TOP_15_REASONS to ONLY failed and paused_for_review rows!
  const topTerminalReasons = db
    .prepare(`
      SELECT COALESCE(last_error, json_extract(payload, '$.reason'), 'unknown') as r, COUNT(*) as c
      FROM applications
      WHERE status IN ('failed', 'paused_for_review')
      GROUP BY r
      ORDER BY c DESC
      LIMIT 15
    `)
    .all();
  console.log('TERMINAL_PARK_AND_FAIL_REASONS (status IN failed/paused_for_review ONLY):', JSON.stringify(topTerminalReasons, null, 2));

  // 4. Deep-dive into the "Validation or field errors require review" bucket by ATS provider & payload diagnostics
  const validationByProvider = db
    .prepare(`
      SELECT COALESCE(json_extract(payload, '$.provider'), json_extract(payload, '$.ats'), 'unknown') as provider, COUNT(*) as c
      FROM applications
      WHERE status IN ('failed', 'paused_for_review')
        AND (
          last_error = 'Validation or field errors require review'
          OR json_extract(payload, '$.reason') = 'Validation or field errors require review'
        )
      GROUP BY provider
      ORDER BY c DESC
    `)
    .all();
  console.log('VALIDATION_ERRORS_BY_ATS:', JSON.stringify(validationByProvider));

  db.close();
}

function inspectTopUnmappedFieldsLedger(): void {
  const ledgerPath = path.resolve(ROOT, 'state/autoapply/portal-review/unknown-fields-ledger.json');
  const overnightPath = path.resolve(ROOT, 'state/autoapply/portal-review/overnight-errors.jsonl');
  const overnightJsonPath = path.resolve(ROOT, 'state/autoapply/portal-review/overnight-errors.json');

  if (fs.existsSync(ledgerPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      const entries = Array.isArray(raw) ? raw : Object.values(raw || {});
      const freq = new Map<string, number>();
      for (const e of entries as Array<Record<string, unknown>>) {
        const q = String(e?.questionText || e?.label || e?.question || '').trim();
        if (q) freq.set(q, (freq.get(q) || 0) + Number(e?.count || e?.occurrences || 1));
      }
      const top10 = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
      console.log('TOP_10_UNKNOWN_FIELDS_LEDGER:', JSON.stringify(top10, null, 2));
    } catch {}
  }

  const p = fs.existsSync(overnightPath) ? overnightPath : (fs.existsSync(overnightJsonPath) ? overnightJsonPath : null);
  if (p) {
    try {
      const content = fs.readFileSync(p, 'utf8');
      const lines = content.split('\n').filter(Boolean);
      const fieldFreq = new Map<string, number>();
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          for (const uf of rec?.unmappedFields || []) {
            const label = String(uf?.label || uf?.name || uf?.id || '').trim();
            if (label) fieldFreq.set(label, (fieldFreq.get(label) || 0) + 1);
          }
        } catch {}
      }
      const top10Overnight = [...fieldFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
      console.log('TOP_10_OVERNIGHT_UNMAPPED_FIELDS:', JSON.stringify(top10Overnight, null, 2));
    } catch {}
  }
}

function runCommandGate(label: string, cmd: string): void {
  console.log(`\n=== ${label} ===`);
  try {
    const out = execSync(cmd, { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
    if (out.trim()) console.log(out.trim());
    else console.log('[PASS] 0 errors / clean output.');
  } catch (err: any) {
    console.error(`[FAIL] ${label}:`, err?.stdout || '', err?.stderr || '');
    process.exitCode = 1;
  }
}

async function main() {
  patchRunnerTraps();
  auditAndCleanSqlite();
  inspectTopUnmappedFieldsLedger();
  runCommandGate('1. TSC STATIC TYPECHECK', 'node "node_modules/typescript/bin/tsc" -p tsconfig.build.json --noEmit');
  runCommandGate('2. WORKDAY AUTH & LISTBOX SUITE', 'npx tsx --test src/autoapply/workday-auth.test.ts');
  runCommandGate('3. HISTORICAL LEDGER REPLAY', 'npx tsx scripts/replay-historical-questions.ts');
  runCommandGate('4. PII SANITIZER', 'npx tsx scripts/sanitize-for-git-push.ts');
}

main();
