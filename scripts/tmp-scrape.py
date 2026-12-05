from scrapling.fetchers import Fetcher
r = Fetcher.get('https://resumegenius.com/resume-examples/software-engineer', impersonate='chrome')
print('status:', r.status)
print('title:', r.css_first('title::text'))
print('len:', len(r.html_content))
