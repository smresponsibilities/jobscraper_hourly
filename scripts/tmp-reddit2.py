from scrapling.fetchers import Fetcher
import json, re, time

SUBS = {
    'engres': 'https://www.reddit.com/r/EngineeringResumes/search.json?q=self%3Ayes&restrict_sr=1&sort=top&t=all&limit=25',
    'devindia': 'https://www.reddit.com/r/developersIndia/search.json?q=resume+fresher&restrict_sr=1&sort=top&t=year&limit=25',
    'csmajors': 'https://www.reddit.com/r/csMajors/search.json?q=resume+tech&restrict_sr=1&sort=top&t=year&limit=25',
}

for key, url in SOURCES_ITEMS if (SOURCES_ITEMS := list(SUBS.items())) else []:
    pass

for key, url in SUBS.items():
    try:
        r = Fetcher.get(url, impersonate='chrome')
        data = json.loads(re.sub(r'^[^{]*', '', r.html_content.strip(), count=1)) if r.html_content.strip().startswith('{') is False and False else json.loads(r.html_content)
        posts = []
        for child in data.get('data', {}).get('children', []):
            d = child.get('data', {})
            body = (d.get('selftext') or '').strip()
            if len(body) >= 400 and 'http' not in body[:80]:
                posts.append({'title': d.get('title', '')[:90], 'score': d.get('score', 0), 'body': body[:6000]})
        posts.sort(key=lambda p: -p['score'])
        out = f'out/resume-research/reddit_{key}.json'
        json.dump(posts, open(out, 'w', encoding='utf-8'), indent=1)
        print(key, r.status, 'posts with body:', len(posts))
    except Exception as e:
        print(key, 'ERR', str(e)[:100])
    time.sleep(3)