# Application pipeline audit, 5 December 2026

## Scope and counting rules

The saved December 4 live report covers 102 distinct URLs. Its target counts evaluated jobs. A fill counts when fieldsFound is positive, fieldsFilled reaches fieldsFound, and both validationErrors and unmappedRequiredFields are zero. This is the runner's observation. A receipt is separate evidence of submission. A zero in the Ready column alone establishes neither zero fill nor zero submissions. The historical handoff describes other cohorts and cannot serve as a baseline without matching job IDs and run modes.

## Seven upstream workflows

| Pillar | Input → operation → output | Finding and verification |
|---|---|---|
| Hunt | Registered boards → hunt and filter postings → jobs.json → hourly ingest → queue.sqlite | Latest local pillar marker (Dec 3) says fetched=true and inserted=0. Zero inserts may reflect duplicates or freshness filters. Compare distinct snapshot requisitions with eligible queue inserts for the same sync before attributing a shortage. |
| Outreach | Published lead state → static outreach generation → published outreach data | Separate lead channel. Static generation does not verify candidate submissions. Exclude its rows from application counts. |
| Board discovery | Bulk import and India domain detection → companies.json → future hunts | Reproduced local sync rejecting the actual array format. Fixed merge by ATS, token and site. Preserve existing local records, skip unusable remote identities, and fail visibly on malformed registry shapes. |
| News discovery | News discovery → companies.json → same sync and future hunts | Shares the registry fix. New boards still need a successful hunt and an eligible posting. Verify a new board through its first snapshot. |
| YC discovery | India YC domains → ATS detection → companies.json | Shares registry fix. A domain without a detected board cannot produce a queued job through this path. Five local records use board instead of token. Their repair requires validating the intended tenant. |
| Office directory | Office generation → map tests → offices.json → local office data | Enrichment. The marker says officesSynced=false. Insufficient to establish a failed application or a missing board. |
| Scrapling check | Rendered-page tests, browser-worker tests and debug probe → workflow diagnostics | Health signal. It does not insert jobs or prove the actual form accepted input. |

Workflow definitions and the local sync implementation were inspected. Remote workflow executions and production ingestion after the patch were not verified.

## Form outcomes by platform

| ATS | Evaluated | Field fill | Fully filled | Attempted submit | Receipt |
|---|---:|---:|---:|---:|---:|
| Greenhouse | 51 | 93.9% | 12 | 5 | 0 |
| Ashby | 22 | 87.2% | 9 | 6 | 1 |
| Lever | 12 | 88.9% | 10 | 0 | 0 |
| Breezy | 17 | 80.0% | 3 | 0 | 0 |
| Workday | 0 | — | — | — | — |

Across platforms, 13 jobs recorded zero fields filled. Larger forms (six or more discovered fields) reached full fill on 20 of 69. The report flags 32 long attempts and one fabrication. The AMBIGUOUS_DISPATCH bucket contains 18 rows while the ambiguousDispatch flag is true on seven. These metrics cannot be interchanged. Reconcile the individual events before replaying any possible dispatch.

## Fix order and acceptance

1. Investigate the flagged fabricated answer first. Compare the question, proposed value and authorized profile evidence. An unsupported required answer must pause. Keep live submission disabled during this check.
2. On Greenhouse, replay one recorded validation failure with submission disabled. Inspect the selected option or committed control value after blur, then the employer page's validation on advance. A typed string alone is insufficient. Require an accepted value and cleared validation. Preserve genuine required-field errors.
3. On Lever, compare the ten fully filled rows with their next transition and any challenge. Verify one non-challenge form reaches review. On Breezy, start before submission and identify the first required input still missing in one recorded failure. Add a fixture for the observed control before changing shared filling logic.
4. On Ashby, reconcile possible dispatches against existing receipts. Keep unknown outcomes pending manual confirmation. Never replay based solely on a missing receipt.
5. Track progress by stable requisition ID across runs. Report distinct fully filled jobs, zero-fill jobs, reviewed jobs and verified submissions separately. A hundred evaluated rows cannot satisfy a hundred completed applications. A fresh run should follow evidence that a specific failing transition now passes. No new batch was launched in this audit.

## Evidence

Local artifacts: out/prove-100-report.json (results and per-ATS metrics), out/prove-100-report.md, state/autoapply/portal-review/last-pillar-sync.json, docs/PASS-1-RUN-NOTES.md. Code: scripts/prove-100-jobs.ts, scripts/sync-github-actions-pillars.ts and .github/workflows. Focused regression: tests/pillar-registry-sync.test.ts. No evidence yet that the registry fix changes downstream form completion.
