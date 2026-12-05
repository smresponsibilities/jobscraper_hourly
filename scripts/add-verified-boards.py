# scripts/add-verified-boards.py
# PASS-3 (2026-12-05): adds the live-verified boards (scripts/verify-boards.py
# output) to companies.json. Dedupe by (ats, token) — the registry may already
# carry some. source tag marks the provenance for future audits.
import json

path = 'companies.json'
registry = json.load(open(path, encoding='utf-8'))
existing = {(c.get('ats'), (c.get('token') or '').lower()) for c in registry}
verified = json.load(open('out/resume-research/verified-boards.json', encoding='utf-8'))
added = []
for board in verified:
    key = (board['ats'], board['token'].lower())
    if key in existing:
        continue
    registry.append({
        'name': board['token'].capitalize(),
        'ats': board['ats'],
        'industry': 'tech',
        'source': 'verified-20261205',
        'token': board['token'],
    })
    existing.add(key)
    added.append(f"{board['ats']}/{board['token']}")
tmp = path + '.tmp'
open(tmp, 'w', encoding='utf-8').write(json.dumps(registry, indent=2) + '\n')
import os
os.replace(tmp, path)
print(f'added {len(added)}: {added}; registry now {len(registry)} boards')