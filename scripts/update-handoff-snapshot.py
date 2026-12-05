# scripts/update-handoff-snapshot.py
# PASS-3: replaces the STATE SNAPSHOT section of the ChatGPT handoff doc with
# the current live state (avoids editor mojibake-matching issues on this file).
import re

path = 'docs/CHATGPT-AUDIT-HANDOFF-20261205.md'
doc = open(path, encoding='utf-8').read()
snapshot = '''## STATE SNAPSHOT (2026-12-05 ~19:55 IST - UPDATE THIS EVERY SESSION)

- **BACKLOG CLEARED**: all 145 struck entries have HANDHELD-OUTCOME.json
  (verified by the 19:18 poller run: "0 eligible of 145"). New handholds only
  happen when the gate produces NEW strikes from fresh queue rows.
- Gate: cycling normally - runs complete their clamped pool (~43-56 rows
  after prefilters), exit cleanly (exit code captured in out/gate-exits.log),
  watchdog relaunches within ~3 min. THIS IS NORMAL, not a failure. Pool size
  is hunt-refill-limited.
- Drain: cycles pending strikes; when it exits with "done.", the watchdog or
  the next poller restarts it if new strikes exist.
- Aggregate submits: 9 (3 ledger HANDHELD_SUBMITTED + Welo verified + baseline).
- Schedules: ONE (sched_86dad7a9, GLM glm-5.3-flash, every 30 min, no-kill
  rule in prompt). Watchdog: live, 1-min, hub keep-alive.
- Queue: 3,122 queued / 976 paused. Hunt refills hourly.
- Branch fix/job-filling-autopsy-20261204, 35+ commits today, tree clean,
  tsc + selftest + 156 unit tests green.
- RESOLVED: Morgan Stanley dates - user confirmed unemployed (Dec 2026, role
  ended Aug 2026); resume says "completed 1-year apprenticeship" (past tense
  correct); profile Unemployed correct; forms answer N/A for current company.
  No contradiction remains.
'''
doc = re.sub(r'## STATE SNAPSHOT.*', snapshot.rstrip() + '\n', doc, flags=re.S)
open(path, 'w', encoding='utf-8').write(doc)
print('snapshot updated; doc lines:', len(doc.splitlines()))