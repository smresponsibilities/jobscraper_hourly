// scratch/record-manual-confirm.mjs — record a MANUAL computer-use confirmation.
// Usage: node scratch/record-manual-confirm.mjs <rowIdOrSuffix> <jobUrl> <screenshot> [company] [title]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureTabScreenshot, DEFAULT_CDP_PORT } from './lib/cdp.mjs';
import { parseAtsUrl } from './lib/value-finder.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const LEDGER_PATH = path.join(REPO_ROOT, 'out/manual-cu/ledger.jsonl');
const RECEIPTS_DIR_REL = 'out/manual-cu/receipts';

/**
 * Derive stable cross-URL ATS identity key so embed/hosted/redirect URLs dedup cleanly
 * without cross-tenant collisions on per-tenant IDs (Teamtailor/Recruitee/SR/Workable/Workday/Breezy).
 */
export function canonicalJobIdentity(rawUrl = '', company = '', title = '') {
  const parsed = parseAtsUrl(rawUrl);
  if (parsed.ats !== 'other' && parsed.jobId) {
    const idClean = String(parsed.jobId).toLowerCase().replace(/\/(?:confirmation|thanks|success|applied|apply).*$/, '').trim();
    const slugClean = String(parsed.slug || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '');
    if (idClean && !/^(?:apply|applied|application|new|thanks|confirmation|success|c)$/i.test(idClean)) {
      const globalIds = parsed.ats === 'greenhouse' || parsed.ats === 'ashby' || parsed.ats === 'lever';
      if (globalIds) return `${parsed.ats}:${idClean}`;
      if (slugClean) return `${parsed.ats}:${slugClean}:${idClean}`;
      return `${parsed.ats}:${idClean}`;
    }
  }
  const co = String(company || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const ti = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return co && ti ? `ct:${co}|${ti}` : '';
}

function normalizeShotKey(rawShot, repoRoot = REPO_ROOT) {
  const s = String(rawShot || '').trim();
  if (!s || /^none$/i.test(s)) return '';
  const abs = path.isAbsolute(s) ? path.resolve(s) : path.resolve(repoRoot, s);
  const rel = path.relative(repoRoot, abs).replace(/\\/g, '/');
  return (rel && !rel.startsWith('..') ? rel : abs.replace(/\\/g, '/')).toLowerCase();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Record a verified manual submission receipt in queue.sqlite and out/manual-cu/ledger.jsonl.
 */
export function recordManualConfirmation(suffixOrId, jobUrl = '', shot = '', company = '', title = '', opts = {}) {
  if (!suffixOrId) throw new Error('rowId or suffix required');
  const dbPath = opts.dbPath || DB_PATH;
  const ledgerPath = opts.ledgerPath || LEDGER_PATH;
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 15000');
  try {
    // Try exact primary-key match first (<1ms); fall back to LIKE only for short suffixes.
    let row = db.prepare('SELECT id, status, normalized_url, payload FROM applications WHERE id = ?').get(suffixOrId);
    if (!row) {
      row = db.prepare('SELECT id, status, normalized_url, payload FROM applications WHERE id LIKE ?').get('%' + suffixOrId);
    }
    if (!row) return { ok: false, code: 2, message: 'ROW NOT FOUND ' + suffixOrId };

    let p = {};
    try { p = JSON.parse(row.payload); } catch {}
    if (row.status === 'applied' && p.receipt) {
      return { ok: true, alreadyApplied: true, id: row.id, message: 'ALREADY APPLIED ' + row.id };
    }
    if (p.submissionAttempted === true && !/^q02_pre_submit/.test(String(p.submissionPhase || ''))) {
      return { ok: false, code: 3, message: 'DISPATCH EVIDENCE EXISTS — refusing: ' + row.id };
    }

    const rawShot = String(shot || '').trim();
    const isNoShot = !rawShot || /^none$/i.test(rawShot);
    let recordedShot = 'none';
    if (isNoShot) {
      if (!opts.allowNoShot) {
        return {
          ok: false,
          code: 5,
          message: `SCREENSHOT REQUIRED: capture a unique per-job PNG (e.g. node scratch/cu-shot.mjs <tabId> ${RECEIPTS_DIR_REL}/${row.id}.png)`,
        };
      }
    } else {
      const absShot = path.isAbsolute(rawShot) ? path.resolve(rawShot) : path.resolve(repoRoot, rawShot);
      let stat = null;
      try { stat = fs.statSync(absShot); } catch {}
      if (!stat || !stat.isFile() || stat.size <= 0) {
        return { ok: false, code: 5, message: `SCREENSHOT MISSING OR EMPTY: ${rawShot}` };
      }
      const relShot = path.relative(repoRoot, absShot).replace(/\\/g, '/');
      recordedShot = relShot && !relShot.startsWith('..') ? relShot : absShot.replace(/\\/g, '/');
      const shotKey = normalizeShotKey(recordedShot, repoRoot);
      if (fs.existsSync(ledgerPath)) {
        const lines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          let rec;
          try { rec = JSON.parse(line); } catch { continue; }
          if (!rec?.id || rec.id === row.id) continue;
          if (normalizeShotKey(rec.screenshot, repoRoot) === shotKey) {
            return {
              ok: false,
              code: 5,
              message: `SCREENSHOT REUSE BLOCKED: ${recordedShot} already recorded for ${rec.id}; capture unique per-job PNG (${RECEIPTS_DIR_REL}/${row.id}.png)`,
            };
          }
        }
      }
    }

    const rawUrl = String(jobUrl || '').trim();
    const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : String(p.jobUrl || p.url || row.normalized_url || '').trim();
    const resolvedCompany = company || p.company || '';
    const resolvedTitle = title || p.title || '';
    const resumePdf = String(opts.resumePdf || p.resumePdf || '').trim();

    // Cross-row canonical duplicate guard (checks BOTH ledger.jsonl AND all DB applied/submitted rows,
    // preventing JFrog-class double-recording on embed/hosted URLs or the 476 DB-only historical applied rows)
    if (!opts.allowDuplicate) {
      const targetKey = canonicalJobIdentity(safeUrl || row.normalized_url || '', resolvedCompany, resolvedTitle);
      if (targetKey) {
        try {
          const dbApplied = db.prepare(`SELECT id, normalized_url, payload FROM applications WHERE status IN ('applied', 'submitted') AND id != ?`).all(row.id);
          for (const ar of dbApplied) {
            let ap = {};
            try { ap = JSON.parse(ar.payload || '{}'); } catch {}
            const aKey = canonicalJobIdentity(ap.jobUrl || ar.normalized_url || '', ap.company || '', ap.title || '');
            if (aKey && aKey === targetKey) {
              return {
                ok: false,
                duplicate: true,
                duplicateOf: ar.id,
                code: 6,
                message: `DUPLICATE APPLIED BLOCKED (${targetKey}): already applied in DB as ${ar.id}`,
              };
            }
          }
        } catch {}
        if (fs.existsSync(ledgerPath)) {
          const lines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/);
          for (const line of lines) {
            if (!line.trim()) continue;
            let rec;
            try { rec = JSON.parse(line); } catch { continue; }
            if (!rec?.id || rec.id === row.id) continue;
            const recKey = canonicalJobIdentity(rec.url || rec.confirmationUrl || '', rec.company || '', rec.title || '');
            if (recKey && recKey === targetKey) {
              return {
                ok: false,
                duplicate: true,
                duplicateOf: rec.id,
                code: 6,
                message: `DUPLICATE APPLIED BLOCKED (${targetKey}): already recorded in ledger as ${rec.id}`,
              };
            }
          }
        }
      }
    }

    const baseConfirm = safeUrl.replace(/\/?$/, '');
    const receipt = {
      source: 'manual_computer_use_confirmation',
      at: new Date().toISOString(),
      confirmationUrl: baseConfirm ? `${baseConfirm}/confirmation` : 'confirmed://dom-verified',
      screenshot: recordedShot,
      method: 'cdp-manual-computer-use',
      ...(resumePdf ? { resumePdf } : {}),
    };
    p.receipt = receipt;
    p.submissionAttempted = true;
    p.submissionPhase = 'q02_dispatch_sent';
    p.appliedAt = receipt.at;
    if (resumePdf) p.resumePdf = resumePdf;

    for (let i = 0; i < 6; i++) {
      try {
        db.exec('BEGIN IMMEDIATE');
        const cur = db.prepare('SELECT status, payload FROM applications WHERE id = ?').get(row.id);
        let cp = {};
        try { cp = JSON.parse(cur?.payload || '{}'); } catch {}
        if (cp.receipt && cur?.status === 'applied') {
          db.exec('COMMIT');
          return { ok: true, alreadyApplied: true, id: row.id, message: 'RACE: already applied' };
        }
        db.prepare('UPDATE applications SET status = ?, owner = NULL, expires = NULL, last_error = NULL, payload = ? WHERE id = ? AND status = ?')
          .run('applied', JSON.stringify(p), row.id, cur?.status || row.status);
        db.exec('COMMIT');
        fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
        let alreadyInLedger = false;
        if (fs.existsSync(ledgerPath)) {
          const existingLines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/);
          for (const eline of existingLines) {
            if (!eline.trim()) continue;
            try {
              const rec = JSON.parse(eline);
              if ((rec?.id || rec?.rowId) === row.id) { alreadyInLedger = true; break; }
            } catch {}
          }
        }
        if (!alreadyInLedger) {
          fs.appendFileSync(
            ledgerPath,
            JSON.stringify({
              at: receipt.at,
              id: row.id,
              company: resolvedCompany,
              title: resolvedTitle,
              url: safeUrl || jobUrl,
              confirmationUrl: receipt.confirmationUrl,
              screenshot: receipt.screenshot,
              ...(resumePdf ? { resumePdf } : {}),
              outcome: 'applied_confirmed',
              method: 'cdp-manual',
              lane: 0,
            }) + '\n',
            'utf8'
          );
        }
        return { ok: true, id: row.id, receiptAt: receipt.at, screenshot: receipt.screenshot, message: `RECORDED applied: ${row.id} receipt=${receipt.at}` };
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        if (i === 5) return { ok: false, code: 4, message: 'UPDATE FAILED: ' + (e?.message || String(e)) };
        sleepSync(400 + i * 350);
      }
    }
    return { ok: false, code: 4, message: 'UPDATE EXHAUSTED' };
  } finally {
    try { db.close(); } catch {}
  }
}

/**
 * Capture a unique per-job receipt PNG into out/manual-cu/receipts/<rowId>.png and record confirmation.
 */
export async function captureAndRecordConfirmation({
  rowId,
  jobUrl = '',
  company = '',
  title = '',
  resumePdf = '',
  port = DEFAULT_CDP_PORT,
  targetId = '',
  wsUrl = '',
  dbPath = DB_PATH,
  ledgerPath = LEDGER_PATH,
  repoRoot = REPO_ROOT,
} = {}) {
  const safeId = String(rowId || 'unknown').replace(/[^a-z0-9_-]/gi, '_');
  const shotRel = `${RECEIPTS_DIR_REL}/${safeId}.png`;
  const shotAbs = path.join(repoRoot, shotRel);
  const captured = await captureTabScreenshot(shotAbs, { port, targetId, wsUrl }).catch(() => false);
  return recordManualConfirmation(
    rowId,
    jobUrl,
    captured ? shotRel : 'none',
    company,
    title,
    { dbPath, ledgerPath, repoRoot, allowNoShot: !captured, resumePdf }
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const rawArgs = process.argv.slice(2);
  const allowNoShot = rawArgs.includes('--allow-no-shot');
  const pos = rawArgs.filter((a) => a !== '--allow-no-shot');
  const suffix = pos[0];
  if (!suffix) {
    console.log('usage: record-manual-confirm.mjs <id-suffix> <url> <shot> [company] [title] [--allow-no-shot]');
    process.exit(1);
  }
  const res = recordManualConfirmation(suffix, pos[1] || '', pos[2] || '', pos[3] || '', pos[4] || '', { allowNoShot });
  console.log(res.message);
  process.exit(res.ok ? 0 : (res.code || 1));
}
