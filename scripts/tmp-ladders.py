from scrapling.fetchers import Fetcher
import re
from bs4 import BeautifulSoup
r=Fetcher.get('https://www.theladders.com/career-advice/eye-tracking-study',impersonate='chrome')
print('status',r.status)
text=re.sub(r'\n{3,}','\n\n',BeautifulSoup(r.html_content,'html.parser').get_text('\n'))
open('out/resume-research/ladders_eyetracking.txt','w',encoding='utf-8').write(text)
print('chars',len(text))
