#!/usr/bin/env node
/**
 * scripts/audit-system.mjs
 * Single exhaustive invariant & anomaly auditor across DB, ledger, fills.jsonl, qa-cache,
 * runtime logs, and test debt. Exits non-zero when any LIVE invariant fails.
 * Usage: node scripts/audit-system.mjs [--strict]
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const QA_DB_PATH = path.join(REPO_ROOT, 'state/autoapply/qa-cache.sqlite');
const LEDGER_PATH = path.join(REPO_ROOT, 'out/manual-cu/ledger.jsonl');
const FILLS_PATH = path.join(REPO_ROOT, 'out/manual-cu/fills.jsonl');
const SELFTEST_PATH = path.join(REPO_ROOT, 'scratch/cu-selftest.mjs');

const strict = process.argv.includes('--strict');
const failures = [];
const warnings = [];
const report = { at: new Date().toISOString(), db: {}, ledger: {}, qaCache: {}, fillsV2: {}, fillsLegacy200: {}, logs: {}, testDebt: {} };

// 1. SQLite queue invariants
const db = new DatabaseSync(DB_PATH, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000;');
const nowMs = Date.now();
report.db = {
  invalidJson: db.prepare('SELECT COUNT(*) n FROM applications WHERE NOT json_valid(payload)').get().n,
  appliedNoReceipt: db.prepare("SELECT COUNT(*) n FROM applications WHERE status='applied' AND payload NOT LIKE '%\"receipt\"%' AND payload NOT LIKE '%\"submittedAt\"%'").get().n,
  nonAppliedWithReceipt: db.prepare("SELECT COUNT(*) n FROM applications WHERE status!='applied' AND payload LIKE '%\"receipt\"%'").get().n,
  appliedWithError: db.prepare("SELECT COUNT(*) n FROM applications WHERE status='applied' AND last_error IS NOT NULL AND trim(last_error) != ''").get().n,
  staleLeases: db.prepare("SELECT COUNT(*) n FROM applications WHERE owner IS NOT NULL AND trim(owner)!='' AND expires < ?").get(nowMs).n,
  queuedWithReceipt: db.prepare("SELECT COUNT(*) n FROM applications WHERE status='queued' AND payload LIKE '%\"receipt\"%'").get().n,
  dupAppliedKeys: db.prepare("SELECT COUNT(*) n FROM (SELECT canonical_key FROM applications WHERE status='applied' AND canonical_key IS NOT NULL GROUP BY canonical_key HAVING COUNT(*) > 1)").get().n,
  legacyParkedStatus: db.prepare("SELECT COUNT(*) n FROM applications WHERE status='parked'").get().n,
  failedStatus: db.prepare("SELECT COUNT(*) n FROM applications WHERE status='failed'").get().n,
};
if (report.db.invalidJson > 0) failures.push(`db.invalidJson:${report.db.invalidJson}`);
if (report.db.appliedNoReceipt > 0) failures.push(`db.appliedNoReceipt:${report.db.appliedNoReceipt}`);
if (report.db.nonAppliedWithReceipt > 0) failures.push(`db.nonAppliedWithReceipt:${report.db.nonAppliedWithReceipt}`);
if (report.db.staleLeases > 0) failures.push(`db.staleLeases:${report.db.staleLeases}`);
if (report.db.queuedWithReceipt > 0) failures.push(`db.queuedWithReceipt:${report.db.queuedWithReceipt}`);
if (report.db.dupAppliedKeys > 0) failures.push(`db.dupAppliedKeys:${report.db.dupAppliedKeys}`);
if (report.db.legacyParkedStatus > 0) failures.push(`db.legacyParkedStatus:${report.db.legacyParkedStatus}`);
if (report.db.failedStatus > 0) failures.push(`db.failedStatus:${report.db.failedStatus}`);
if (report.db.appliedWithError > 0) warnings.push(`db.appliedWithError:${report.db.appliedWithError}`);

// 2. Ledger vs recent applied receipts
const ledgerIds = new Set();
let ledgerParseErrors = 0;
if (fs.existsSync(LEDGER_PATH)) {
  for (const l of fs.readFileSync(LEDGER_PATH, 'utf8').split(/\r?\n/)) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (r.rowId || r.id) ledgerIds.add(r.rowId || r.id);
    } catch { ledgerParseErrors++; }
  }
}
const recentApplied = db.prepare("SELECT id, json_extract(payload,'$.receipt') rec FROM applications WHERE status='applied' AND payload LIKE '%\"2027-01-%'").all();
db.close();
let recentMissingLedger = 0;
let recentMissingShot = 0;
for (const r of recentApplied) {
  if (!ledgerIds.has(r.id)) recentMissingLedger++;
  try {
    const rec = typeof r.rec === 'string' ? JSON.parse(r.rec) : r.rec;
    if (rec?.screenshot && rec.screenshot !== 'none' && !fs.existsSync(path.join(REPO_ROOT, rec.screenshot))) recentMissingShot++;
  } catch {}
}
report.ledger = { ledgerIds: ledgerIds.size, parseErrors: ledgerParseErrors, recentApplied: recentApplied.length, recentMissingLedger, recentMissingShot };
if (ledgerParseErrors > 0) failures.push(`ledger.parseErrors:${ledgerParseErrors}`);
if (recentMissingShot > 0) failures.push(`ledger.recentMissingShot:${recentMissingShot}`);
if (recentMissingLedger > 0) warnings.push(`ledger.recentMissingLedger:${recentMissingLedger}`);

// 3. QA cache poisoning
let qaTotal = 0;
let qaPoisonRows = 0;
if (fs.existsSync(QA_DB_PATH)) {
  const qdb = new DatabaseSync(QA_DB_PATH, { readOnly: true });
  qdb.exec('PRAGMA busy_timeout = 5000;');
  qaTotal = qdb.prepare('SELECT COUNT(*) n FROM qa_cache').get().n;
  qaPoisonRows = qdb.prepare(`
    SELECT COUNT(*) n FROM qa_cache
    WHERE lower(decision_json) LIKE '%do not have a linkedin%'
       OR lower(decision_json) LIKE '%do not have a github%'
       OR lower(decision_json) LIKE '%do not have a portfolio%'
       OR lower(decision_json) LIKE '%do not have a resume%'
       OR lower(decision_json) LIKE '%as an ai%'
       OR lower(decision_json) LIKE '%lorem ipsum%'
       OR lower(decision_json) LIKE '%[insert%'
       OR lower(decision_json) LIKE '%[your name]%'
  `).get().n;
  qdb.close();
}
report.qaCache = { qaTotal, qaPoisonRows };
if (qaPoisonRows > 0) failures.push(`qaCache.poisonRows:${qaPoisonRows}`);

// 4. Full fills.jsonl value-integrity scan (v2 live + legacy last 200)
const scanFills = (subset) => {
  const s = {
    window: subset.length,
    nanOrUndef: 0,
    letterInNumber: 0,
    badPhone: 0,
    addrLine2Dup: 0,
    ifYesTextFilledBool: 0,
    selectLabelReq: 0,
    reqUnresolvedNotAttempted: 0,
    reqUnresolvedIndexCollision: 0,
    missingAbstainDiag: 0,
    http428Unconfirmed: 0,
    failedItems: 0,
    topFailReasons: [],
  };
  const failReasons = {};
  for (const r of subset) {
    if (/SUBMIT_UNCONFIRMED/i.test(String(r.submitReason || '')) && (r.submitPosts || []).some((p) => p.s === 428)) {
      s.http428Unconfirmed++;
    }
    const items = Array.isArray(r.items) ? r.items : [];
    const byKey = new Map();
    const byIdx = new Map();
    const labels = new Set();
    let addr1 = '';
    let addr2 = '';
    for (const it of items) {
      if (it.fieldKey) byKey.set(String(it.fieldKey), it);
      byIdx.set(it.index, it);
      const lbl = String(it.label || '').trim();
      const typ = String(it.type || '').toLowerCase();
      const val = String(it.value ?? '').trim();
      labels.add(lbl.toLowerCase());
      if (it.ok === false) {
        s.failedItems++;
        const fk = `${r.ats || 'unknown'}:${typ || '?'}:${String(it.reason || 'none').slice(0, 45)}`;
        failReasons[fk] = (failReasons[fk] || 0) + 1;
        continue;
      }
      if (/^(?:nan|undefined|null|\[object Object\])$/i.test(val)) s.nanOrUndef++;
      if (typ === 'number' && val && !/^-?\d+(?:\.\d+)?$/.test(val.replace(/,/g, ''))) s.letterInNumber++;
      if ((typ === 'tel' || /^(?:phone|mobile|phone number)\*?\s*$/i.test(lbl)) && val && (val.replace(/\D/g, '').length < 7 || /^[A-Z]{5}\d{4}[A-Z]$/i.test(val))) s.badPhone++;
      if (/\baddress\s*line\s*1\b/i.test(lbl)) addr1 = val.toLowerCase();
      if (/\baddress\s*line\s*2\b/i.test(lbl)) addr2 = val.toLowerCase();
      if (/^(?:if\s+(?:you\s+)?(?:answered|selected|checked)\s+['"]?yes['"]?|if\s+yes\b)/i.test(lbl) && /^(?:text|textarea)$/.test(typ) && /^(?:yes|no|true|false)$/i.test(val)) s.ifYesTextFilledBool++;
    }
    if (addr1 && addr2 && addr1.length >= 12 && addr1 === addr2) s.addrLine2Dup++;
    for (const u of (r.reqUnresolved || [])) {
      const ulbl = String(u.label || '').trim();
      if (/^select\.{0,3}$/i.test(ulbl)) s.selectLabelReq++;
      const matched = (u.fieldKey && byKey.has(String(u.fieldKey))) || labels.has(ulbl.toLowerCase());
      if (!matched) {
        s.reqUnresolvedNotAttempted++;
        if (!u.abstainReason) s.missingAbstainDiag++;
      }
      if (!u.fieldKey) {
        const bi = byIdx.get(u.index);
        if (bi && String(bi.label || '').trim().toLowerCase() !== ulbl.toLowerCase()) s.reqUnresolvedIndexCollision++;
      }
    }
  }
  s.topFailReasons = Object.entries(failReasons).sort((a, b) => b[1] - a[1]).slice(0, 6);
  return s;
};
if (fs.existsSync(FILLS_PATH)) {
  const rows = [];
  for (const l of fs.readFileSync(FILLS_PATH, 'utf8').split(/\r?\n/)) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (!r.rowId && (!r.url || /^about:blank|^chrome:|^edge:/i.test(String(r.url)))) continue;
      rows.push(r);
    } catch {}
  }
  report.fillsLegacy200 = scanFills(rows.slice(-200));
  report.fillsV2 = scanFills(rows.filter((r) => Number(r.auditVersion || 0) >= 2).slice(-100));
  const conv = {};
  for (const r of rows) {
    const a = r.ats || 'unknown';
    conv[a] ||= { ok: 0, n: 0 };
    conv[a].n++;
    if (r.submitted) conv[a].ok++;
  }
  report.atsZeroConversion = Object.entries(conv)
    .filter(([a, v]) => a !== 'other' && a !== 'unknown' && v.n >= 5 && v.ok === 0)
    .map(([a, v]) => `${a}:0/${v.n}`);
  if (report.atsZeroConversion.length) warnings.push(`atsZeroConversion:${report.atsZeroConversion.join(',')}`);
  for (const k of ['nanOrUndef', 'letterInNumber', 'badPhone', 'addrLine2Dup', 'ifYesTextFilledBool', 'selectLabelReq', 'reqUnresolvedNotAttempted', 'reqUnresolvedIndexCollision', 'missingAbstainDiag']) {
    if (report.fillsV2[k] > 0) failures.push(`fillsV2.${k}:${report.fillsV2[k]}`);
  }
  if (report.fillsV2.http428Unconfirmed > 0) warnings.push(`fillsV2.http428Unconfirmed:${report.fillsV2.http428Unconfirmed}`);
}

// 5. Runtime log timeout / crash scan
let clineTimeouts = 0;
let clineNetErrs = 0;
const clineLog = 'D:\\cline-auto-resume\\cline_auto_continue.log';
if (fs.existsSync(clineLog)) {
  for (const l of fs.readFileSync(clineLog, 'utf8').split(/\r?\n/).slice(-250)) {
    if (/timed out after \d+s/i.test(l)) clineTimeouts++;
    if (/ENOTFOUND|ECONNREFUSED|network error/i.test(l)) clineNetErrs++;
  }
}
report.logs = { clineTimeoutsLast250: clineTimeouts, clineNetErrsLast250: clineNetErrs };

// 6. Track static source-string assertions so fake-test debt cannot grow silently
let sourceStringAssertions = 0;
if (fs.existsSync(SELFTEST_PATH)) {
  sourceStringAssertions = fs.readFileSync(SELFTEST_PATH, 'utf8')
    .split(/\r?\n/)
    .filter((l) => /Src\.includes\(/.test(l)).length;
}
report.testDebt = { sourceStringAssertions };
if (sourceStringAssertions > 0) failures.push(`testDebt.sourceStringAssertions:${sourceStringAssertions}`);

console.log(JSON.stringify({ ...report, failures, warnings }, null, 2));
if (failures.length > 0 || (strict && warnings.length > 0)) process.exit(1);
