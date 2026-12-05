import json, os, sys
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

path = 'out/pass-1-handheld.jsonl'
parked = []
for line in open(path, encoding='utf-8'):
    line = line.strip()
    if not line:
        continue
    try:
        r = json.loads(line)
    except json.JSONDecodeError:
        continue
    if not isinstance(r, dict):
        continue
    if r.get('verdict') == 'PARKED_UNRESOLVED':
        parked.append(r)

print(f'PARKED_UNRESOLVED: {len(parked)}')

# Group by gap type
gap_types = {}
for p in parked:
    ev = p.get('evidence', '')[:200].lower()
    if 'no failed actions' in ev:
        gap_types.setdefault('no_failed_actions', []).append(p)
    elif 'required answer is missing' in ev:
        gap_types.setdefault('required_missing', []).append(p)
    elif 'value_not_retained' in ev:
        gap_types.setdefault('value_not_retained', []).append(p)
    elif 'field_timeout' in ev or 'quarantined' in ev:
        gap_types.setdefault('field_timeout', []).append(p)
    elif 'consent' in ev or 'checkbox' in ev:
        gap_types.setdefault('consent_checkbox', []).append(p)
    else:
        gap_types.setdefault('other', []).append(p)

for gtype, entries in sorted(gap_types.items(), key=lambda x: -len(x[1])):
    print(f'\n{gtype}: {len(entries)}')
    for p in entries[:5]:
        c = p.get('company', '?')
        e = p.get('evidence', '')[:120]
        print(f'  {c}: {e}')

# Rerunnable sessions
print('\n--- RERUNNABLE (PARKED_UNRESOLVED outcomes) ---')
rerunnable = []
for root, dirs, files in os.walk('out/prove-100-sessions'):
    if 'HANDHELD-OUTCOME.json' not in files:
        continue
    try:
        oc = json.load(open(os.path.join(root, 'HANDHELD-OUTCOME.json'), encoding='utf-8-sig'))
    except (json.JSONDecodeError, UnicodeDecodeError):
        continue
    if oc.get('verdict') != 'PARKED_UNRESOLVED':
        continue
    rerunnable.append({'dir': root, 'company': oc.get('company', '?'), 'ev': oc.get('evidence', '')[:150], 'path': os.path.join(root, 'HANDHELD-OUTCOME.json')})

for r in rerunnable[:20]:
    print(f"  {r['company']}: {r['ev'][:120]}")
print(f'Total rerunnable: {len(rerunnable)}')
json.dump(rerunnable, open('out/parked-rerunnable.json', 'w', encoding='utf-8'), indent=2, ensure_ascii=False)