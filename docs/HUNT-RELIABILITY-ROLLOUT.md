# Hunt reliability rollout (draft)

Do not merge until the private storage is configured and tested. The source repository is PUBLIC. Create a separate initialized PRIVATE repository, grant a fine-grained token contents read/write only there, set repository variable HUNT_STATE_REPO to owner/name, and secret HUNT_STATE_TOKEN to that token. Set HUNT_STATE_BOOTSTRAP=1 only for the first intentional migration, then unset it. Never publish the DB or pending outbox via public branches or artifacts.

The SQLite snapshot holds the existing JSON state (migration bridge), the alert outbox and a harvested public-postings staging table. The local autoapply application DB is not uploaded or replaced; a private staging-to-local intake integration is still required. Checkpoints before SMTP and after acknowledgement ensure at-least-once delivery; an ambiguous SMTP result or failure to persist acknowledgement can duplicate a digest, but cannot guarantee exactly-once via SMTP.

The scheduler bounds board tasks (not every underlying adapter HTTP request), screens on completion, and keeps compact live IDs for catalogue closure. Receipt memory metrics are sampled, not a measured high-water RSS. Conditional fetching requires a durable per-board posting-ID baseline and adapter-specific 304 semantics; not implemented. Tier-0 pinned selection and ATS circuit breaker/backoff are follow-up work. Do not expand the registry or shard before 24 verified production runs, live peak RSS and rotation SLA, and delivery failure injection pass.

The new PR checks do not run live crawls, send mail, or push data branches. Production hunt is main-only. No board list changes in this PR. Existing discovery schedules are not changed by this draft; pause them if a production freeze is needed.
