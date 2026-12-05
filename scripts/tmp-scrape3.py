from scrapling.fetchers import Fetcher
import time,re,json
from bs4 import BeautifulSoup
ROLES={'swe':'https://resumegenius.com/resume-examples/software-engineer-resume-example','data':'https://resumegenius.com/resume-examples/data-engineer-resume','devops':'https://resumegenius.com/resume-examples/devops-resume','cs_fresher':'https://resumegenius.com/resume-examples/computer-science-resume-example','ml':'https://resumegenius.com/resume-examples/machine-learning-engineer-resume','fullstack':'https://resumegenius.com/resume-examples/full-stack-developer-resume','android':'https://resumegenius.com/resume-examples/android-developer-resume'} 
for k,u in ROLES.items():
 try:
  r=Fetcher.get(u,impersonate='chrome')
  soup=BeautifulSoup(r.html_content,'html.parser')
  for tag in soup(['script','style','nav','header','footer','svg']): tag.decompose()
  text=re.sub(r'\n{3,}','\n\n',soup.get_text('\n'))
  open(f'out/resume-research/role_{k}.txt','w',encoding='utf-8').write(text)
  print(k,r.status,len(text))
 except Exception as e: print(k,'ERR',str(e)[:80])
 time.sleep(2)
