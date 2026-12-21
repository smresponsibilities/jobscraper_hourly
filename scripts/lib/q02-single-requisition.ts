// scripts/lib/q02-single-requisition.ts
// T4 / Q-02: one-requisition dispatch mode that preserves attempt history.
// The batch launcher (scripts/submit-verified-ready-jobs.ts) clears
// attempted-job records while building a 175-target pool — unusable as a
// single-job proof. This module is the isolated decision path:
//   - never mutates the attempted registry (history preserved byte-for-byte),
//   - refuses stale ready rows and rows with an uncertain prior dispatch,
//   - stops on any unapproved attestation,
//   - dispatches at most once and counts `submitted` only with employer
//     confirmation,
//   - persists dispatch intent after an unconfirmed send so a repeat run
//     cannot silently redispatch.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export interface Q02Requisition {
  jobId: string;
  url: string;
  company?: string;
  title?: string;
  ats?: string;
}

export interface Q02Receipt {
  url?: string;
  text?: string;
  verifiedAt?: string;
}

export interface Q02DispatchResult {
  receipt?: Q02Receipt | null;
  /** True only when the runner actually clicked a submit control on the main
   *  page (report.submissionAttempted). Undefined = unknown (fail-safe). */
  submissionAttempted?: boolean;
  /** Browser-level count of POST/PUT/PATCH/DELETE requests captured after the
   *  click (any endpoint; telemetry-only filtered). Zero with
   *  submissionAttempted=true proves a phantom click: client-side validation
   *  blocked the submit and nothing left the page. */
  networkDispatchCount?: number;
  /** True only when a HITL popup was actually opened this run — captcha
   *  defers WITHOUT a popup cannot have submitted (no send channel). */
  hitlPopupOpened?: boolean;
  /** Runner outcome status/reason, used to separate a run that parked before
   *  any submit click from an ambiguous send. */
  status?: string;
  reason?: string;
}

export interface Q02Options {
  dbPath: string;
  /** Fake in tests; the production wiring passes a single AutoApplyRunner run. */
  dispatch: (job: Q02Requisition) => Promise<Q02DispatchResult | void>;
  /** ISO timestamp carried from the dry-run result row; older than
   *  `freshnessDays` marks the ready row stale. */
  readyObservedAt?: string;
  freshnessDays?: number;
  requiresAttestation?: boolean;
  attestationApproved?: boolean;
  attemptedRegistryPath?: string;
  /** Dispatch-intent persistence. Default true (a dispatch must always leave
   *  its marker). A submission-disabled validation pass MUST set this false —
   *  a fill-only run is not a dispatch and must not mark the shared row. */
  persistIntent?: boolean;
}

export interface Q02Outcome {
  decision:
    | 'skipped_row_missing'
    | 'skipped_stale'
    | 'skipped_uncertain_dispatch'
    | 'skipped_unapproved_attestation'
    | 'skipped_already_applied'
    | 'validation_receipt_observed'
    | 'dispatched_confirmed'
    | 'dispatched_unconfirmed'
    /** Runner parked before any submit click (circuit break / validation park /
     *  form divergence / no submit control). NOT an uncertain send: the intent
     *  marker is rolled back so the row stays retryable after the named fix. */
    | 'pre_submit_blocked';
  sends: number;
  detail: string;
  historyUnchanged: boolean;
  /** True for a submission-disabled pass: `sends` counts runner executions,
   *  nothing was dispatched, and `decision` must be read as a validation
   *  outcome rather than a dispatch outcome. */
  validationOnly: boolean;
}

export async function runSingleRequisition(job: Q02Requisition, options: Q02Options): Promise<Q02Outcome> {
  const before = registrySnapshot(options.attemptedRegistryPath);
  const validationOnly = options.persistIntent === false;
  const finish = (decision: Q02Outcome['decision'], sends: number, detail: string): Q02Outcome => {
    const after = registrySnapshot(options.attemptedRegistryPath);
    return { decision, sends, detail, historyUnchanged: historyUnchanged(before, after), validationOnly };
  };

  let row: QueueRow | undefined;
  // SQLITE_BUSY (2026-12-09): the read-open at this site had no retry; under
  // concurrent Q-02 children + drain + gate writes it threw errcode 261 and
  // killed the whole row child (b6n44q evidence). Same bounded pattern as the
  // other lock-sensitive reads in this file — the row stays untouched on
  // failure and the wrapper-classified row simply retries next cycle.
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const read = new DatabaseSync(options.dbPath, { readOnly: true });
      try {
        row = read.prepare('SELECT id, status, payload FROM applications WHERE id = ? OR normalized_url = ? LIMIT 1').get(job.jobId, job.url) as QueueRow | undefined;
      } finally {
        read.close();
      }
      break;
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
  }
  if (row && row.status === 'applied') {
    return finish('skipped_already_applied', 0, 'queue row is already applied; zero outbound submissions');
  }
  let payload: Record<string, unknown> = {};
  try { payload = row ? JSON.parse(row.payload) as Record<string, unknown> : {}; } catch { payload = {}; }
  if (!row) {
    return finish('skipped_row_missing', 0, 'ready row has no current queue row (stale dry-run artifact)');
  }
  if (isUncertainPriorDispatch(payload)) {
    return finish('skipped_uncertain_dispatch', 0, 'a prior dispatch is recorded without a verified receipt; reconciliation required first');
  }
  if (isStale(payload, options)) {
    return finish('skipped_stale', 0, 'ready row is older than the freshness window or closed at source');
  }
  if (options.requiresAttestation && options.attestationApproved !== true) {
    return finish('skipped_unapproved_attestation', 0, 'job requires an attestation that is not approved; stopping');
  }

  // Dispatch at most once. Persist dispatch intent BEFORE trusting the result
  // so a crash after the send still leaves an uncertain-dispatch marker.
  // A submission-disabled (persistIntent=false) run writes nothing — fill-only
  // validation must leave the shared row untouched.
  const persistIntent = options.persistIntent !== false;
  const dispatchedAt = new Date().toISOString();
  if (persistIntent) {
    // SQLITE_BUSY fix (2026-12-08, same class as the applied-write fix): one
    // lock hit here refused the whole dispatch (Marlabs dv0u6b, 3s, sends=0).
    // Retry only on throw (lock); a claim change is a real lost race, no retry
    // helps, so it breaks out immediately.
    let claimLost = false;
    let intentErr: unknown;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const write = new DatabaseSync(options.dbPath);
        try {
          const claim = write.prepare("UPDATE applications SET payload = json_set(payload, '$.submissionAttempted', json('true'), '$.submissionPhase', 'q02_dispatch_sent', '$.dispatchedAt', ?) WHERE id = ? AND status = ? AND payload = ?").run(dispatchedAt, job.jobId, row.status, row.payload);
          if (Number(claim.changes) === 1) { intentErr = undefined; break; }
          claimLost = true;
          break;
        } finally {
          write.close();
        }
      } catch (err) {
        intentErr = err;
        if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    }
    if (claimLost) return finish('skipped_uncertain_dispatch', 0, 'claim lost or row changed since validation; no dispatch');
    if (intentErr) {
      return finish('dispatched_unconfirmed', 0, `dispatch-intent write failed before send; refusing to dispatch: ${intentErr instanceof Error ? intentErr.message : String(intentErr)}`);
    }
  }
  let receipt: Q02Receipt | null | undefined;
  let dispatched: Q02DispatchResult | undefined;
  try {
    const result = await options.dispatch(job);
    receipt = result?.receipt ?? null;
    dispatched = result ? { ...result } : undefined;
  } catch (err) {
    return finish('dispatched_unconfirmed', 1, `dispatch threw (${err instanceof Error ? err.message : String(err)}); intent marker left for reconciliation`);
  }
  if (receipt) {
    if (validationOnly) return finish('validation_receipt_observed', 1, 'receipt visible during validation; reconcile independently');
    try {
      const receiptJson = JSON.stringify({ ...receipt, verifiedAt: receipt.verifiedAt || dispatchedAt });
      const appliedAt = new Date().toISOString();
      // SQLITE_BUSY fix (2026-12-08): the drain's 60-row requeue transactions
      // and the gate hold write locks; a single attempt used to lose an
      // OBSERVED receipt to "database is locked" and misclassify the send as
      // unconfirmed (PressW zgu2v1 evidence). Bounded BUSY retry, same
      // pattern as scratch/reconcile-wisdom.cjs (4-5 × 2.5s).
      let savedChanges = 0;
      for (let attempt = 1; attempt <= 5 && savedChanges !== 1; attempt++) {
        try {
          const write = new DatabaseSync(options.dbPath);
          try {
            const saved = write.prepare("UPDATE applications SET status = 'applied', payload = json_set(payload, '$.status', 'applied', '$.appliedAt', ?, '$.receipt', json(?)) WHERE id = ?")
              .run(appliedAt, receiptJson, job.jobId);
            savedChanges = Number(saved.changes);
          } finally {
            write.close();
          }
        } catch (err) {
          if (attempt === 5) throw err;
          await new Promise((resolve) => setTimeout(resolve, 2500));
        }
      }
      if (savedChanges !== 1) throw new Error('receipt row missing');
    } catch (err) {
      // Applied write failed: the receipt stays uncommitted, the intent marker
      // keeps the row ineligible for another send (T1 semantics at the drain).
      return finish('dispatched_unconfirmed', 1, `dispatch sent and receipt observed, but the applied write failed (${err instanceof Error ? err.message : String(err)}); evidence retained, no second send`);
    }
    return finish('dispatched_confirmed', 1, 'dispatch sent once and counted submitted only with employer confirmation');
  }
  // P6: separate a run that parked BEFORE any submit click from an ambiguous
  // send. A submit click (main page) or a HITL popup submit / captcha-deferred
  // outcome is a possible send → uncertain, marker stays. A run with known
  // pre-submit evidence and no click never dispatched → pre_submit_blocked,
  // intent marker rolled back, row retryable. Unknown → fail-safe uncertain.
  const submitClicked = dispatched?.submissionAttempted === true;
  const outcomeText = `${dispatched?.status || ''} ${dispatched?.reason || ''}`;
  const captchaAmbiguous = /captcha|challenge|turnstile|hcaptcha|popup form submitted/i.test(outcomeText);
  // PHANTOM-CLICK (2026-12-08): observeSubmission captures every POST/PUT/
  // PATCH/DELETE on the application's pages at the browser level (any endpoint;
  // only analytics/telemetry filtered). A click with ZERO captured requests
  // never left the page — client-side validation blocked it (FORCE-SUBMIT with
  // unresolved required fields; Teachforall evidence: dispatchRequests=0, no
  // application was created). Counting it as a send stranded the row forever:
  // marked q02_dispatch_sent, T1-blocked from retry, waiting for acks that can
  // never come. Roll the intent back instead — the row retries with the
  // healer/radio fixes, and a real send stays impossible to double.
  const networkDispatchCount = Number(dispatched?.networkDispatchCount ?? -1);
  const phantomClick = submitClicked && networkDispatchCount === 0 && !captchaAmbiguous;
  // CAPTCHA-DEFER-NO-SEND (2026-12-08): a captcha/challenge defer with NO HITL
  // popup opened, NO click, and ZERO captured requests cannot have submitted
  // (workday entry fast-exit class: "Challenge interstitial intercepted
  // <500ms"). The old reason-text fail-safe classified these
  // dispatched_unconfirmed — same stranding as phantom clicks. Roll back.
  const hitlPopupOpened = dispatched?.hitlPopupOpened === true;
  const isHttp428Captcha = /recaptcha_enterprise_428/i.test(outcomeText);
  const captchaDeferredNoSend = captchaAmbiguous && !hitlPopupOpened && (
    (networkDispatchCount === 0 && !submitClicked) ||
    isHttp428Captcha
  );
  const writeUnconfirmedMarker = (): void => {
    if (!persistIntent) return;
    try {
      const write = new DatabaseSync(options.dbPath);
      try {
        write.prepare("UPDATE applications SET payload = json_set(payload, '$.reason', 'q02_dispatch_unconfirmed') WHERE id = ?").run(job.jobId);
      } finally {
        write.close();
      }
    } catch { /* marker best-effort; intent marker already prevents redispatch */ }
  };
  if (phantomClick) {
    if (persistIntent) {
      try {
        const write = new DatabaseSync(options.dbPath);
        try {
          write.prepare("UPDATE applications SET payload = json_set(payload, '$.submissionAttempted', json('false'), '$.submissionPhase', 'q02_pre_submit_phantom_click', '$.reason', ?) WHERE id = ?").run('q02_phantom_click_zero_network_requests', job.jobId);
        } finally {
          write.close();
        }
      } catch { /* rollback best-effort; the click evidence stays in the runner log */ }
    }
    return finish('pre_submit_blocked', 1, `phantom click: submit clicked but zero network requests left the page (client validation blocked it); intent rolled back, row retryable with healed fields`);
  }
  if (captchaDeferredNoSend) {
    if (persistIntent) {
      try {
        const write = new DatabaseSync(options.dbPath);
        try {
          write.prepare("UPDATE applications SET payload = json_set(payload, '$.submissionAttempted', json('false'), '$.submissionPhase', 'q02_pre_submit_captcha_deferred', '$.reason', ?) WHERE id = ?").run('captcha deferred before any send (no popup, zero requests)', job.jobId);
        } finally {
          write.close();
        }
      } catch { /* rollback best-effort */ }
    }
    return finish('pre_submit_blocked', 1, 'captcha deferred before any send (no popup opened, zero network requests); intent rolled back, row retryable');
  }
  if (submitClicked || captchaAmbiguous || !isPreSubmitOutcome(dispatched)) {
    writeUnconfirmedMarker();
    if (submitClicked) {
      return finish('dispatched_unconfirmed', 1, 'dispatch sent once without a verified receipt; row stays non-applied for manual reconciliation');
    }
    if (captchaAmbiguous) {
      return finish('dispatched_unconfirmed', 1, 'possible send (captcha/HITL popup path) without a verified receipt; row stays non-applied for manual reconciliation');
    }
    return finish('dispatched_unconfirmed', 1, 'dispatch outcome unknown without a verified receipt; row stays non-applied for manual reconciliation');
  }
  const runnerReason = String(dispatched?.reason || '').slice(0, 180) || 'q02_pre_submit_blocked';
  const isSkippedClosed = dispatched?.status === 'skipped' && /job_closed|ineligible_jd_experience|experience_gate|company_blocklist/i.test(runnerReason);
  if (persistIntent) {
    try {
      const write = new DatabaseSync(options.dbPath);
      try {
        if (isSkippedClosed) {
          write.prepare("UPDATE applications SET status = 'skipped', payload = json_set(payload, '$.submissionAttempted', json('false'), '$.submissionPhase', 'q02_pre_submit_skipped', '$.reason', ?) WHERE id = ?").run(runnerReason, job.jobId);
        } else {
          write.prepare("UPDATE applications SET payload = json_set(payload, '$.submissionAttempted', json('false'), '$.submissionPhase', 'q02_pre_submit_blocked', '$.reason', ?) WHERE id = ?").run(runnerReason, job.jobId);
        }
      } finally {
        write.close();
      }
    } catch { /* rollback best-effort; the pre-click evidence stays in the runner log */ }
  }
  return finish('pre_submit_blocked', 1, `runner parked before any submit click (${runnerReason}); no dispatch happened, intent rolled back, row retryable`);
}

/** Known runner outcomes that end the attempt before any submit click.
 *  Captcha/challenge/popup outcomes are excluded (ambiguous: the HITL popup
 *  may have submitted the form). */
function isPreSubmitOutcome(dispatched?: Q02DispatchResult): boolean {
  if (!dispatched) return false;
  const reason = String(dispatched.reason || '');
  if (/captcha|challenge|turnstile|hcaptcha|popup form submitted/i.test(reason)) return false;
  if (dispatched.status === 'blocked_circuit_break') return true;
  if (dispatched.status === 'skipped' && dispatched.submissionAttempted !== true && Number(dispatched.networkDispatchCount ?? 0) <= 0) return true;
  if (/Validation or field errors require review|form-state divergence|form state divergence|No supported submit control/i.test(reason)) return true;
  return false;
}

interface QueueRow {
  id: string;
  status: string;
  payload: string;
}

function registrySnapshot(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function historyUnchanged(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined) return true;
  return before === after;
}

function isUncertainPriorDispatch(payload: Record<string, unknown>): boolean {
  if (payload.submissionAttempted === true) return true;
  const phase = String((payload.submission as Record<string, unknown> | undefined)?.phase || '');
  if (/clicked|dispatched/i.test(phase)) return true;
  return /no receipt|unconfirmed|verify manually|verify the employer receipt|q02_dispatch_unconfirmed/i.test(
    String(payload.reason || payload.error || '')
  );
}

function isStale(payload: Record<string, unknown>, options: Q02Options): boolean {
  if (/job_closed|no longer accepting|expired|position.*closed/i.test(String(payload.reason || ''))) return true;
  const freshnessDays = options.freshnessDays ?? 7;
  const observed = options.readyObservedAt || String(payload.fitCheckedAt || payload.lastSeen || '');
  const observedMs = Date.parse(observed);
  if (!Number.isFinite(observedMs)) return false; // No timestamp: not provably stale; other guards decide.
  return observedMs < Date.now() - freshnessDays * 24 * 60 * 60 * 1000;
}
