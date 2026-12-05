# scripts/clear-parked-outcomes.py
# PASS-3: clears HANDHELD-OUTCOME.json for all PARKED_UNRESOLVED entries so
# the drain reruns them with the new rules (17 landed today). Each rerun has
# the corrected verified resumes, consent-group healing, location typeahead
# fix, and all preemptive rules. Only clears PARKED_UNRESOLVED verdicts.
import json, os, sys

count = 0
for root, dirs, files in os.walk('out/prove-100-sessions'):
    if 'HANDHELD-OUTCOME.json' not in files:
        continue
    outcome_path = os.path.join(root, 'HANDHELD-OUTCOME.json')
    try:
        oc = json.load(open(outcome_path, encoding='utf-8-sig'))
    except (json.JSONDecodeError, UnicodeDecodeError):
        continue
    if oc.get('verdict') != 'PARKED_UNRESOLVED':
        continue
    # skip captcha/wall rows — they need the captcha agent, not a rerun
    reason = (oc.get('evidence', '') or '').lower()
    if any(w in reason for w in ['captcha', 'turnstile', 'challenge', 'cloudflare', 'visual grid']):
        continue
    os.remove(outcome_path)
    count += 1
    company = oc.get('company', '?')
    print(f'cleared: {company} — {oc.get("evidence", "")[:80]}')

print(f'\ncleared {count} PARKED_UNRESOLVED outcomes; drain will rerun them')