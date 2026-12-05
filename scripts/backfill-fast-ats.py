# scripts/backfill-fast-ats.py
# PASS-3 (2026-12-05): scans all greenhouse/lever boards in companies.json via
# their public APIs, finds open non-senior postings, and inserts them into
# queue.sqlite as status=queued. Dedupes against existing normalized_url.
# Usage: python scripts/backfill-fast-ats.py [--limit=200] [--dry-run]
import sys, time, json, sqlite3, requests, hashlib

LIMIT = 200
DRY = '--dry-run' in sys.argv
for a in sys.argv:
    if a.startswith('--limit='):
        LIMIT = int(a.split('=')[1])

db = sqlite3.connect('state/autoapply/portal-review/queue.sqlite')
registry = json.load(open('companies.json', encoding='utf-8'))
existing = {r[0] for r in db.execute('SELECT normalized_url FROM applications').fetchall()}
scan_ats = {'greenhouse', 'lever'}
boards = []
seen = set()
for c in registry:
    if c.get('ats') not in scan_ats or not c.get('token'):
        continue
    key = (c['ats'], c['token'].lower())
    if key in seen:
        continue
    seen.add(key)
    boards.append(c)
print(f'scanning {len(boards)} greenhouse+lever boards (limit {LIMIT})...')
results = []
scanned = 0
for c in boards:
    if scanned >= LIMIT * 3 or len(results) >= LIMIT:
        break
    ats, token, name = c['ats'], c['token'], c.get('name', c['token'])
    try:
        if ats == 'greenhouse':
            r = requests.get(f'https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=false', timeout=8)
            if r.status_code == 200:
                for j in r.json().get('jobs', []):
                    if len(results) >= LIMIT: break
                    u = j.get('absolute_url', '')
                    title = j.get('title', '')
                    if not u or u in existing: continue
                    if any(w in title.lower() for w in ['senior','staff','principal','director','vp','head of','manager','intern']): continue
                    results.append({'url':u,'company':name,'title':title,'ats':ats,'loc':j.get('location',{}).get('name','') if isinstance(j.get('location'),dict) else ''})
                    existing.add(u)
        elif ats == 'lever':
            r = requests.get(f'https://api.lever.co/v0/postings/{token}?mode=json', timeout=8)
            if r.status_code == 200:
                for j in r.json():
                    if len(results) >= LIMIT: break
                    jid = j.get('id','')
                    title = j.get('text','')
                    u = f'https://jobs.lever.co/{token}/{jid}'
                    if not jid or u in existing: continue
                    if any(w in title.lower() for w in ['senior','staff','principal','director','vp','head of','manager','intern']): continue
                    results.append({'url':u,'company':name,'title':title,'ats':ats,'loc':j.get('categories',{}).get('location','')})
                    existing.add(u)
    except Exception:
        pass
    scanned += 1
    if scanned % 100 == 0:
        print(f'scanned {scanned}, jobs {len(results)}')

print(f'scan done: {scanned} boards, {len(results)} jobs')
if not DRY and results:
    now = time.strftime('%Y-%m-%d %H:%M:%S')
    cur = db.cursor()
    cand_id = '2e533f7f49798b955338'
    for e in results:
        h = hashlib.md5(e['url'].encode()).hexdigest()[:8]
        aid = f'autoaply_{int(time.time()*1000)}_{h}'
        ck = f"{e['ats']}:{e['company'].lower().replace(' ', '')}:{h}"
        payload = json.dumps({'canonicalKey': ck, 'id': aid, 'jobUrl': e['url'], 'company': e['company'], 'title': e['title'], 'ats': e['ats'], 'externalJobId': '', 'location': e['loc']})
        cur.execute("INSERT OR IGNORE INTO applications (id, candidate_id, canonical_key, normalized_url, status, payload) VALUES (?, ?, ?, ?, 'queued', ?)", (aid, cand_id, ck, e['url'], payload))
    db.commit()
    print(f'inserted {len(results)} rows into queue')
db.close()
