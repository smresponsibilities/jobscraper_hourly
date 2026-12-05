# scripts/resume-research-scrape.py
# PASS-3 utility (2026-12-05): pulls resume references from many sources with
# Scrapling (TLS impersonation beats the 403s that block plain fetch). Sources:
# Indeed per-role samples, Naukri Indian fresher guides, Bing-RSS searches for
# action-verb / slop lists. Output: out/resume-research/<key>.txt (BS4-extracted
# text). Add sources to SOURCES and rerun; 404s are logged and skipped.
from scrapling.fetchers import Fetcher
import time, re
from bs4 import BeautifulSoup

INDEED = 'https://www.indeed.com/career-advice/'
SOURCES = {
    'indeed_software_developer': INDEED + 'resume-samples/software-developer',
    'indeed_software_engineer': INDEED + 'resume-samples/software-engineer',
    'indeed_software_architect': INDEED + 'resume-samples/software-architect',
    'indeed_devops_engineer': INDEED + 'resume-samples/devops-engineer',
    'indeed_android_developer': INDEED + 'resume-samples/android-developer',
    'indeed_front_end_developer': INDEED + 'resume-samples/front-end-developer',
    'indeed_data_scientist': INDEED + 'resume-samples/data-scientist',
    'naukri_fresher': 'https://www.naukri.com/blog/resume-format-for-freshers/',
    'naukri_mistakes': 'https://www.naukri.com/blog/common-resume-mistakes/',
    'bing_verbs': 'https://www.bing.com/search?q=resumes+action+verbs+list+engineering&format=rss',
    'bing_slop': 'https://www.bing.com/search?q=%22ai+slop%22+resume+words+delve+meticulous+list&format=rss',
}

def extract(html):
    soup = BeautifulSoup(html, 'html.parser')
    for tag in soup(['script', 'style', 'nav', 'header', 'footer', 'svg', 'form']):
        tag.decompose()
    return re.sub(r'\n{3,}', '\n\n', soup.get_text('\n'))

for key, url in SOURCES.items():
    try:
        r = Fetcher.get(url, impersonate='chrome')
        text = extract(r.html_content) if r.status == 200 else ''
        out = f'out/resume-research/{key}.txt'
        open(out, 'w', encoding='utf-8').write(text)
        print(key, r.status, len(text))
    except Exception as e:
        print(key, 'ERR', str(e)[:90])
    time.sleep(2)