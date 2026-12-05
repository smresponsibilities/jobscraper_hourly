import re,json
from bs4 import BeautifulSoup
for name in ['rg_index','indeed_samples','novo']:
 html=open(f'out/resume-research/{name}.html',encoding='utf-8').read()
 soup=BeautifulSoup(html,'html.parser')
 for tag in soup(['script','style','nav','header','footer']): tag.decompose()
 text=re.sub(r'\n{3,}','\n\n',soup.get_text('\n'))
 open(f'out/resume-research/{name}.txt','w',encoding='utf-8').write(text)
 print(name,'text chars:',len(text))
 if name=='rg_index':
  links=sorted(set(a.get('href','') for a in soup.find_all('a',href=True) if '/resume-examples/' in a.get('href','')))
  print('rg links:',len(links)); print('\n'.join(links[:60]))
  json.dump(links,open('out/resume-research/rg_links.json','w'))

