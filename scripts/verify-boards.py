# scripts/verify-boards.py
# PASS-3 outreach utility (2026-12-05): verifies candidate ATS board tokens
# against the public board APIs before adding them to companies.json.
# Greenhouse: boards-api /v1/boards/<token>/jobs. Lever: api.lever.co /v0/postings.
# Ashby: jobs.ashbyhq.com/<org> page. Verified entries go to the registry.
import requests
import json

CANDIDATES = [
    ('greenhouse', 'postman'), ('greenhouse', 'innovaccer'), ('greenhouse', 'browserstack'),
    ('greenhouse', 'chargebee'), ('greenhouse', 'whatfix'), ('greenhouse', 'databricks'),
    ('greenhouse', 'gitlab'), ('greenhouse', 'mindtickle'), ('greenhouse', 'netlify'),
    ('lever', 'cred'), ('lever', 'razorpay'), ('lever', 'groww'), ('lever', 'smallcase'),
    ('lever', 'jupiter'), ('lever', 'meesho'), ('lever', 'carousell'), ('lever', 'glide'),
    ('ashby', 'hasura'), ('ashby', 'coingecko'), ('ashby', 'deel'), ('ashby', 'zetwerk'),
    ('ashby', 'supabase'), ('ashby', 'railway'),
]

verified = []
for ats, token in CANDIDATES:
    try:
        if ats == 'greenhouse':
            r = requests.get(f'https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=false', timeout=10)
            ok = r.status_code == 200
            n = len(r.json().get('jobs', [])) if ok else 0
        elif ats == 'lever':
            r = requests.get(f'https://api.lever.co/v0/postings/{token}?mode=json', timeout=10)
            ok = r.status_code == 200
            n = len(r.json()) if ok else 0
        elif ats == 'ashby':
            r = requests.get(f'https://jobs.ashbyhq.com/{token}', timeout=10)
            ok = r.status_code == 200
            n = -1
        else:
            continue
        state = 'OK' if ok else 'dead'
        print(f'{ats}/{token}: {state} jobs={n}')
        if ok and n != 0:
            verified.append({'ats': ats, 'token': token, 'openings': n})
    except Exception as e:
        print(f'{ats}/{token}: ERR {str(e)[:60]}')

print('VERIFIED:', json.dumps(verified))
json.dump(verified, open('out/resume-research/verified-boards.json', 'w'), indent=2)