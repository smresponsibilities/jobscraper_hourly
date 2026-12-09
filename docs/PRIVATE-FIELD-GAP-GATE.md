# Required private field-gap release gate

The public CI runner does not possess the original private corpus. The gate
must remain blocked, not green, until genuine evidence is available. The
existing quality workflow still runs the original 91% benchmark unchanged.
The launcher below is an additional local procedure, not a substitute or
a waiver. Its unit test uses synthetic metadata only.

## Exact local procedure (PowerShell, Node 22.16+)

1. Stop the local log writers or locate the original immutable December 1
   snapshot. Use a private location outside the checkout, with restricted
   access. Never upload the corpus or raw application logs.
2. Check out the exact reviewed PR commit with a clean tracked and untracked
   worktree. Install dependencies with npm ci. Keep the corpus outside Git.
3. From the repository root:

```powershell
node scripts/certify-private-field-gaps.cjs "D:\private\field-gaps-frozen.jsonl" "D:\private\field-gap-evidence.json"
node scripts/verify-private-field-gap-evidence.cjs "D:\private\field-gap-evidence.json"
```

Use a new output filename for each run; no overwrite is allowed. The launcher
checks the original hash and clean commit before and after replay, invokes the
offline evidence-only path with exactly 91%, captures stdout/stderr privately,
and writes only validated aggregate JSON after successful exit. It does not
freeze a new corpus, run a baseline batch, use an LLM or dispatch applications.

Original frozen acceptance contract: SHA-256
25d084af1f21af51407d9fe77efd01950fd994239d39d91bcfa37055dfbeaa52,
130 rows, 315 required failures, original 39 recovered. At least 287 of 315
must recover (91.11%), without regression or detected fabrication.
A later appended or redacted log is NOT the frozen corpus.

If the original bytes cannot be recovered, a separately reviewed real corpus
and explicit baseline change are required. Do not synthesize or silently
replace the original. Do not use --freeze merely to pass the release gate.

The report includes only commit, source digest, counts, rate and verdict.
Review it before sharing. Its verifier checks consistency and commit binding,
not authenticity: owner-observed execution or independent trusted-runner
attestation remains required. Do not mark this PR merge-ready on a report
alone. If any code changes after replay, rerun against the final commit.
