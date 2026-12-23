---
name: cline-handholds
description: Coordinate an N-job handhold in Jobscraper-next and reconcile the hourly Cline monitor without creating duplicate schedules or claims.
---

Use the canonical PowerShell working directory D:\Jobscraper-next. For an instant (<1.5s) full-stack status readout (goal, ledger wins, SQLite queue by ATS, active leases, running Cline sessions, watcher errors, Chrome 9333 tabs, and free RAM) or `--match <company>` row lookup, run `node scripts/ops-status.mjs [--since ISO] [--match <term>]`; for an instant 8-pillar health audit run `node scripts/pillar-audit.mjs`; for single-tab surgical CDP actions (`tabs`, `enum`, `fill`, `fillid`, `sel`, `checkid`, `upload`, `submit`, `shot`, `close`) use `node scratch/cu.mjs` instead of writing `scratch/tmp-*.mjs`. For hourly monitoring run scripts\ensure-hourly-cline-poller.ps1. It updates the existing ID, verifies settings, and refuses ambiguous inventories. Use scripts\cline-batch-status.ps1 for a wrapper-only read. Historical chat groups under slash variants of this path can coexist. To inspect the active batch, read its existing ledger. Never import its active candidates into a competing handhold run.

For a separate applicant-authorized handhold, freeze N distinct eligible queue IDs in a JSON array. N is the array length. Use one stable batch name and run the commands below. The utility coordinates work. The operator or agent performs the actual review.

1. Run node scripts/agent-handholds.mjs init BATCH manifest.json. Keep the same name and manifest across restarts.
2. Run node scripts/agent-handholds.mjs next BATCH. On handhold, save the returned token in the current task and review only that ID. On wait, yield to the owner. On complete, report status and stop.
3. Check queue, current worker ownership, prior dispatch and receipt evidence. Use the existing authorized single-job workflow. Escalate applicant verification to the user. If a previous send is uncertain, reconcile its receipt. A claim here coordinates participating agents only.
4. Run node scripts/agent-handholds.mjs finish BATCH TOKEN OUTCOME EVIDENCEFILE. Use review_ready, human_needed, uncertain, confirmed or failed. For confirmed inspect employer confirmation first. The utility checks file presence; the operator verifies its contents. Continue from step 2. A crashed owner retains its claim; recover its token from the original task or reconcile the persisted claim locally before acting. Never replay a send to recover a token.
5. Run node scripts/agent-handholds.mjs status BATCH. Report evidence-backed receipts and blocked jobs separately. Use one agent session per batch, with local commands between jobs.
