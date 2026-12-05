from scrapling.fetchers import Fetcher
import time,re
from bs4 import BeautifulSoup
URLS={'google':'https://resumegenius.com/resume-examples/google-resume','amazon':'https://resumegenius.com/resume-examples/amazon-resume','gfg_faang':'https://www.geeksforgeeks.org/how-to-write-a-resume-for-faang-companies/','gfg_fresher':'https://www.geeksforgeeks.org/resume-of-a-fresher-with-examples/'} 
for k,u in URLS.items():
 try:
  r=Fetcher.get(u,impersonate='chrome')
  soup=BeautifulSoup(r.html_content,'html.parser')
  for tag in soup(['script','style','nav','header','footer','svg']): tag.decompose()
  text=re.sub(r'\n{3,}','\n\n',soup.get_text('\n'))
  open(f'out/resume-research/faang_{k}.txt','w',encoding='utf-8').write(text)
  print(k,r.status,len(text))
 except Exception as e: print(k,'ERR',str(e)[:80])
 time.sleep(2)
