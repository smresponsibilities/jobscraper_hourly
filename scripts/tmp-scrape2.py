from scrapling.fetchers import Fetcher
import time
URLS={'rg_index':'https://resumegenius.com/resume-examples','zety_swe':'https://zety.com/blog/software-engineer-resume-example','indeed_samples':'https://www.indeed.com/career-advice/resume-samples','novo':'https://novoresume.com/career-blog/resume-examples','zety_fresher':'https://zety.com/blog/fresher-resume'}
for k,u in URLS.items():
 try:
  r=Fetcher.get(u,impersonate='chrome')
  print(k,r.status,len(r.html_content))
  if r.status==200: open(f'out/resume-research/{k}.html','w',encoding='utf-8').write(r.html_content)
 except Exception as e: print(k,'ERR',str(e)[:90])
 time.sleep(2)
