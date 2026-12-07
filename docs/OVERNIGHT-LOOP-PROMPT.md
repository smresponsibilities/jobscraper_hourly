# Overnight loop prompt

Work in D:\Jobscraper-next. Cooperate with the installed hourly jobscraper-handhold-poller. Use scripts\overnight-job-checkpoint.ps1 once on entry. It attaches to an existing worker or starts one receipt-aware continuation when idle. Yield to the owner. Use the existing hourly schedule for the next check. The user can sleep or close this chat. Follow out\overnight-checkpoints.log and out\submit-100-results.jsonl.

Goal: 100 distinct batch job IDs with employer receipts. Report uncertain sends separately and retain them for reconciliation. Respect out\submit-100.stop. Leave applicant verification for the applicant. If RAM or supply blocks the worker, record the blocker. In the morning report processed, confirmed, uncertain, latest completed employer and earliest unresolved blocker with evidence paths. Continue hourly until the goal or operator stop.

Design references: AWS Builders' Library, Making retries safe with idempotent APIs (https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/), for stable request identity and ambiguous outcomes. Kubernetes CronJob documentation (https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/), for overlapping scheduled executions and idempotent jobs. Neither guarantees that an employer deduplicates submissions.
