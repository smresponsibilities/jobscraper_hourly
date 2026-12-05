# Application, résumé and interview audit — 5 December 2026

## Scope and evidence

Audit prompt: RESUME-FLOW-AUDIT-PROMPT.md. Code baseline: 907158c with working-tree changes. Counts below describe local snapshots from an active workspace. The audit read local records and implementation paths. It did not read live email, open employer portals, send applications, or contact recruiters. Local file retention biases the sample toward failed and handed-off sessions.

| Boundary | Evidence and finding |
|---|---|
| Supply → jobs | Bulk, news and YC discovery feed the employer registry. Hunt outputs postings, then hourly sync filters and deduplicates into queue.sqlite. Office directory supplies enrichment, outreach has its own lead funnel, and Scrapling supplies health checks. Registry sync formerly ignored array-shaped registries. The pillar regression covers merge identity. Individual remote workflow executions and loss rates across snapshots still need reconciliation. |
| Queue → attempt | prove-100-jobs.ts selects by queue state, supported ATS and host rules. Its target counts evaluations. A saved Breezy IT Systems Engineer (India Office) attempt, autoaply_1794681941562_h32coc:1796464668842, ended in review with zero fields found or filled and no dispatch or receipt. Intake alone does not establish that a usable application form loaded. |
| Job → document | runner.ts obtains live description or fallback text, scores an archetype, sets the initial document to the profile résumé if supplied, then attempts a runtime build. On failure it again prefers the supplied profile résumé. The active profile supplies resume-current.pdf. The failure log says archetype fallback even when the configured résumé wins. |
| Document → browser | Generic upload compares SHA-256 when bytes can be read back. Later fallbacks include any visible preview/remove button on the page. Workday also has a separate setInputFiles path. Across 198 retained partial reports, 194 contained a document hash. Of 225 hashed actions, 205 matched the file at the recorded path and 20 paths were unavailable. Actions include documents and repeated attempts. Example autoaply_1793387453451_g4uxk1 had a matching file in a run-specific directory and 13/15 counted fields. This does not establish receipt or recruiter access. |
| Browser → review → receipt | Counts can represent only discovered fields. The cited Trackmind one-job dry run reached review at 2/2. Persist the distinct review, submit-attempted and verified-receipt states. Prior audit found the non-struck cleanup precedes the applied-state write. The prior ten uncertain dispatches cannot be counted as accepted without additional evidence. |
| Schedule → drain → disposition | The saved Cline spec and two timer-triggered reports recorded free-inference/glm-5.3-flash at half-hour cadence. Watchdog also launches drain. maxParallel=1 only serializes schedules within Cline. park() can replace detailed handhold outcomes with a shorter verdict. The latest previously inspected poll parked a missing cover letter. |
| Runtime → cleanup | Separate gate and drain processes consume one machine's memory. Earlier snapshot found 355 MiB free and two drain Chrome trees around 700 MiB each. Age, working set and child-process count alone do not establish an orphan. Parentless Camoufox can match on executable name. No process was killed for this audit. |
| Mail → digest | The local inbox ledger spans Nov 10 through Dec 2 UTC. Of 190 events, 141 are confirmation, 26 rejection, 14 direct reply, five bounce and four combined interview/OA. The latter four contain one INTERVIEW_INVITE, one OA_ASSESSMENT and two APPLICATION_ACK. One lacks company; none of the four has a requisitionId field. Company inference can match a sender slug or company mentioned in a snippet. The daily digest counts the broad stage. These are historical message classifications, not a conversion funnel. |

## Résumé findings and revisions

The configured PDF is one page with 315 extracted words. All 11 PDF variants also yielded selectable text on one page. Base/backend/backend-distributed share extracted text, as do data/data-engineering and fullstack/fullstack-react. The paired backend PDF and Word source disagree on project content and section order. Hand-editing a Word variant alone will not guarantee the next application receives the revision.

The configured résumé opens the experience section with release orchestration, then switches between ETL, identity APIs and internal frontend work. A recruiter looking for one specialty has to assemble that story. The backend PDF spends a project entry restating the same employer's CIAM pipeline. Its 5M figure appears twice without a time window or personal contribution boundary. The AI variant cites code-originality accuracy above 95% without identifying the evaluation set or baseline. The systems variant combines unrelated tools in one project entry. Keep those specialties only for postings that match the demonstrated work. DevOps has credible CI/CD and monitoring evidence; avoid implying on-call or infrastructure ownership without support.

Three revised PDF/Word pairs in out/resume-review/20261205 lead with apprenticeship experience, reorder projects for the role, and reduce unsupported precision and repetitive metrics. Backend leads with Spring Boot identity APIs; data with PySpark and ClickHouse; full-stack with internal interfaces and Shopify Insights. The 500-player / 31-ms figure is explicitly a load-test result. Verify the measurement and permission to disclose before publication. These are candidate review copies. No active path was changed. Employer ATS parsing and recruiter preference were not tested.

## Implementation tickets for GLM 5.3 Flash

Execute one ticket per change. Start with a failing fixture on a temporary directory or database, capture the failing assertion, implement at the owning boundary, then rerun it plus the nearest existing suite. Use synthetic documents and mail. A dry run must never issue an employer submission. Preserve existing user changes and report exact test results, remaining failures and changed files.

### P0-1 — Durable outcome and duplicate prevention
* Reproduce: simulate a verified report, then fail the SQLite write after runJob returns. Inspect whether the gate already removed its session. Repeat with a dispatch and no receipt.
* Subtasks: store minimal outcome, artifact hash, canonical requisition and attempt ID durably before cleanup; make queue transition idempotent; ensure gate and drain consult the same pending/terminal record. Retain detailed handhold outcome separately from park disposition.
* Regression: crash before/after each persistence step and restart twice. A confirmed job stays terminal, ambiguous stays held, an unsubmitted failure can resume. No second simulated dispatch. Verify historic records remain readable.

### P0-2 — Verify the correct attachment
* Reproduce: put a successful cover-letter chip and a stale Remove button beside an empty résumé input. Exercise generic and Workday upload paths. Record the existing verification reason.
* Subtasks: scope fallback evidence to the selected control; record selected-byte hash, widget acknowledgment, and employer receipt as separate facts. Treat mismatched bytes as failure even if a filename matches. Use candidate-appropriate upload names.
* Regression: right file, wrong bytes with same filename, detached input after successful upload, stale chip in another field, DOCX-only field, upload error after selection. Expected outcomes: correct bytes pass local verification; unrelated UI never proves success; uncertainty pauses before dispatch.

### P1-3 — Make résumé selection reproducible
* Reproduce: distinct title/JD fixtures for backend, data, full-stack, with a configured default and runtime compiler deliberately failing. Compare the actual selected bytes and the fallback log.
* Subtasks: specify profile override versus default semantics; trace role, selection source and hash into the attempt record; derive PDF and DOCX from one approved revision. Add a dry-run preview of the document choice.
* Regression: explicit override, no JD, unsupported archetype, generation timeout, missing PDF, DOCX-only form. Compare normalized PDF and DOCX sections. Verify dates and employer history are unchanged; unknown claims require candidate evidence. Never silently upload another candidate's fallback.

### P1-4 — Measure interview outcomes accurately
* Reproduce: feed acknowledgment containing “next steps”, plain rejection, direct human reply, real interview invite and coding assessment into the lifecycle classifier and digest. Replay the two conflicting event shapes without private mail.
* Subtasks: reconcile detailed category with broad stage; separate interview, OA, ordinary reply and acknowledgment; deduplicate message IDs; match receipt/requisition before using company hints. When two requisitions share a company, leave ambiguous events unattributed.
* Regression: repeated IMAP fetch, reply quoting an earlier invite, generic ATS sender for two employers, reschedule and rejection after interview. One acknowledgment yields zero interviews. Report distinct interviewed requisitions over confirmed applications with a stated observation window; show unlinked events and recent applications separately.

### P1-5 — One handhold owner and responsible cleanup
* Reproduce: start watchdog and poller claims simultaneously on a synthetic strike. Sample process tree at claim, during rendering, on close and after worker crash.
* Subtasks: single atomic claim in gate/drain coordination; poller provides grounded escalation; retain original failure; require a material change before retry; enforce memory budget across worker types; verify ownership and creation time before terminating any browser.
* Regression: two launchers, dead parent with PID reuse, unrelated Camoufox, active sibling with shared cache, timeout during PDF render. Exactly one worker claims the job. Unrelated processes and receipt evidence survive. Collect owner tree and private bytes before/after; run existing audit-cline-poller.ps1 and browser-memory.ps1.

### P1-6 — Verify intake, role fit and the 90% cohort
* Reproduce: trace a discovery row through registry, snapshot, deduplication and SQLite. Compare posted qualifications with apprenticeship dates, location, authorization and role skills. Record why the Breezy attempt saw zero controls. Do not infer years of paid experience from skills or projects.
* Subtasks: freeze 100 distinct eligible requisitions before fill; publish source-to-queue losses, duplicate reasons, platform mix, role family, seniority and freshness; replay closed-page failures in Recruitee, Workable and Ashby; verify required fields against the actual page after blur and advance.
* Regression: duplicate postings, title mismatch, unavailable JD, closed posting after selection, challenge, zero fields, required unknown answer, stale page. All post-selection failures remain visible. Accept at 90 distinct review-ready jobs out of 100, zero unresolved required fields for each success, zero model calls and zero submissions during dry-run. Report separately per-role and per-platform results.

### P2-7 — Test whether résumé revisions help
* Reproduce: produce the three revised PDFs, extract text and inspect all pages. Record content hashes, role match and revision IDs in a local manifest before activating any revision.
* Subtasks: confirm project claims with candidate evidence; add direct public project/demo links only when verified; retain a control revision; compare equivalent role/seniority/location cohorts over the same follow-up window. Do not apply twice to the same requisition for comparison.
* Regression: one-page render, readable text, clickable intended links, matching PDF/DOCX projects, no private material in generated public reports. Publish counts of confirmed applications, matched replies, interviews and OAs, plus unmatched events. Small samples are inconclusive. Reporting success is accurate attribution, not an assumed increase in interviews.
