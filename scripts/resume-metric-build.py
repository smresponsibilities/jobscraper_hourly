import os
from pathlib import Path
from docx import Document
from docx.shared import Inches,Pt,RGBColor
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
import re,json
SLOP=['responsible for','duties included','team player','hard worker','detail oriented','results driven','self starter','go getter','think outside the box','leverage','leveraged','synergy','utilize','utilized','spearheaded','delve','tapestry','meticulous','intricate','robust','seamless','elevate','elevating','foster','showcase','showcasing','underscore','testament','pivotal','realm','landscape','passionate','proven track record','dynamic professional','maximize roi','enterprise grade','successfully','extensively','effectively']
def slop(s):
  low=' '+re.sub(r'[^a-z0-9%&+×. ]',' ',s.lower())+' '
  return [w for w in SLOP if ' '+w+' ' in low]
out=Path('state/autoapply/resumes/metric-edition')
exp=[
'Streamed 5M+ customer identity events across Kafka, PySpark, Hive, and Azure Snowflake through 4 workflows spanning 20+ Spark jobs, validating source-to-warehouse counts at 0% discrepancy.',
'Automated 135 role-based grants across 7+ Snowflake schemas with Liquibase, Jenkins CI/CD, and Git across a 3-tier architecture.',
'Boosted Python ETL throughput 3.9× across 4 data types by resolving 140-worker contention during 1M-user load tests.',
'Secured Java Spring Boot CIAM REST APIs serving 500K+ users across 4 environments, enforcing OAuth 2.0, mTLS, and RBAC with Splunk and Grafana observability.']
P={
'dex':("SM’s DEX","Astro, TypeScript, SVG","https://shivammahajan.com/projects/sm-dex/",["Designed 9 device-themed Pokédex interfaces around a shared SVG renderer and state reducer, with keyboard navigation and device-specific animations.","Published 1,246+ daily engineering logs and onboarded 10 community profiles through Astro builds, JSON Schema validation and GitHub Actions."]),
'android':("Productivity Caller","Kotlin, Jetpack Compose, Hilt, Room","https://shivammahajan.com/projects/productivity-caller/",["Implemented full-screen call reminders with Android Telecom and reactive Compose UI state; tracked 192 sessions from 49 internal testers over 28 days.","Tested reminder scheduling, UI state and persistence with 425+ unit and integration tests across MVVM, Hilt and Room."]),
'chain':("Chaincode","React, TypeScript, Node.js, Solidity","https://shivammahajan.com/projects/chaincode/",["Connected 15+ REST APIs across 7 protected routes with Axios token authentication and HTTP 401 recovery.","Led a 4-person team to 3rd place among 200+ teams at HackIndia Regionals. The Monaco editor took submissions through 3 stages: execution, Gemini verification and NFT minting."]),
'quiz':("QuizDeck","React, Node.js, WebSockets","https://github.com/smresponsibilities/QuizDeck",["Benchmarked multiplayer quiz sessions at 500 concurrent players and 31 ms average response latency over WebSockets."]),
'click':("ClickHouse ingestion tool","TypeScript, SQL, ClickHouse","https://github.com/smresponsibilities/Ingestion-Tool",["Mapped schemas and validated types for 2 transfer directions: CSV batch imports into ClickHouse and table exports back to CSV."]),
'shop':("Shopify Insights","Next.js, PostgreSQL, Recharts","https://xeno2-df3z.vercel.app",["Tracked 2 customer measures, cohort retention and lifetime value, in a React dashboard backed by Supabase PostgreSQL."]),
'word':("Terminal Wordle","C99, WebAssembly, Emscripten","https://shivammahajan.com/projects/wordle/",["Compiled a C99 word-game engine to a 2.4 KB WebAssembly module; handled duplicate letters in 2 passes and indexed the dictionary with a rolling hash."]),
'api':("Postie","JavaScript, Fetch API, LocalStorage","https://shivammahajan.com/projects/postie/",["Shipped a browser REST client with 0 runtime dependencies, editable request headers and query parameters, and locally saved request history."]),
'ml':("Fertilizer recommendation API","Python, XGBoost, Flask","https://fertilizertypebysm.onrender.com/",["Served XGBoost predictions through Flask using 3 soil nutrient measurements (nitrogen, phosphorus and potassium), moisture and climate inputs."]),
'jobscraper':("JobScraper Hourly","TypeScript, Node.js, Cron","https://shivammahajan.com/projects/jobscraper-hourly/",["Crawls company ATS boards hourly (24 alert cycles a day), emailing entry-level and remote software roles without paid proxies or database overhead."])}
roles={
'MASTER':('Software Engineer',[0,1,2,3],['dex','android','chain'],'Languages: Java, Python, TypeScript, JavaScript, SQL, Kotlin, C++  |  Frameworks & Data: Spring Boot, React, Node.js, Express.js, Django, PySpark, Kafka, Azure Snowflake, PostgreSQL, MongoDB  |  Cloud & Security: Azure, GCP, Jenkins, Git, CI/CD, OAuth 2.0, mTLS, RBAC, Unix/Linux, Unit Testing'),
'BACKEND_DISTRIBUTED':('Backend Software Engineer',[3,0,2,1],['quiz','chain','jobscraper'],'Languages: Java, Python, SQL, TypeScript, JavaScript, Kotlin  |  Frameworks & Data: Spring Boot, Node.js, Express.js, Django, Flask, REST APIs, Kafka, WebSockets, PostgreSQL, MongoDB, MySQL  |  Cloud & Security: Azure, GCP, OAuth 2.0, mTLS, RBAC, Jenkins, Git, Splunk, Grafana, Distributed Systems'),
'DATA_ENGINEERING':('Data Engineer',[0,2,1,3],['click','shop','ml'],'Languages: Python, SQL, Scala, Java  |  Data & Streaming: Apache Spark, PySpark, Kafka, Hive, Snowflake, Azure, GCP, PostgreSQL, MySQL, MongoDB, Pandas, NumPy  |  Orchestration & Tools: ETL, Liquibase, Jenkins, Git, Power BI, Data Modeling, OLAP'),
'DEVOPS_CLOUD_PLATFORM':('Platform & DevOps Engineer',[1,3,2,0],['dex','jobscraper','api'],'CI/CD & Build: Jenkins, GitHub Actions, Maven, Liquibase, Git  |  Platforms & Data: Azure, GCP, Snowflake, PySpark, Kafka, Unix/Linux  |  Security & Observability: RBAC, OAuth 2.0, mTLS, Splunk, Grafana  |  Languages: Python, Java, SQL, TypeScript'),
'FULLSTACK_REACT':('Full-stack Software Engineer',[3,2,0,1],['dex','chain','shop'],'Languages: TypeScript, JavaScript, Java, Python, SQL  |  Frontend: React, Next.js, Angular, Astro  |  Backend & Data: Node.js, Express.js, Spring Boot, Django, Flask, PostgreSQL, MongoDB, MySQL, WebSockets, REST APIs  |  Tools: Git, OAuth 2.0, RBAC, CI/CD'),
'AI_ML_SYSTEMS':('Machine Learning Systems Engineer',[2,0,3,1],['ml','chain','click'],'Languages: Python, SQL, Java, TypeScript, C++  |  ML & Data: XGBoost, TensorFlow, scikit-learn, Pandas, NumPy, PySpark, Kafka, Snowflake, PostgreSQL  |  Serving & Backend: Flask, Django, REST APIs, GCP, Azure, Git, LLM API Integration'),
'SYSTEMS_LOWLEVEL':('Systems Software Engineer',[2,3,0,1],['word','quiz','api'],'Languages: C, C++, Python, Java, TypeScript, SQL  |  Systems & Concurrency: WebAssembly, Emscripten, Unix/Linux, Multithreading, Load Testing, Hashing, WebSockets  |  Storage & Tools: PostgreSQL, SQLite, REST APIs, Git, Profiling'),
'GENERAL_SWE':('Software Engineer',[3,0,1,2],['android','chain','jobscraper'],'Languages: Java, Python, TypeScript, JavaScript, Kotlin, SQL, C++  |  Frameworks & Data: Spring Boot, React, Node.js, Express.js, Android, PySpark, Kafka, Snowflake, PostgreSQL, MongoDB  |  Engineering: REST APIs, OAuth 2.0, RBAC, Jenkins, Git, CI/CD, Unix/Linux, Unit Testing'),
'ANDROID':('Android Software Engineer',[3,2,1,0],['android','dex','quiz'],'Languages: Kotlin, Java, SQL, TypeScript  |  Android: Android Telecom, Jetpack Compose, MVVM, Hilt, Room, Firebase Analytics, Unit Testing  |  Backend & Tools: REST APIs, OAuth 2.0, SQLite, MySQL, WebSockets, Git, CI/CD, Performance')}
def _cand_contact():
 email,phone=os.environ.get('CANDIDATE_EMAIL',''),os.environ.get('CANDIDATE_PHONE','')
 if email and phone: return email,phone
 cand_file=Path('state/autoapply/portal-review/candidate.json')
 if cand_file.exists():
  p=json.loads(cand_file.read_text(encoding='utf8')).get('personal',{})
  email=email or p.get('email','');phone=phone or p.get('phone','')
 return email,phone
CAND_EMAIL,CAND_PHONE=_cand_contact()
def link(p,label,url,sz_pt=None):
 el=OxmlElement('w:hyperlink');el.set(qn('r:id'),p.part.relate_to(url,RT.HYPERLINK,is_external=True));r=OxmlElement('w:r');pr=OxmlElement('w:rPr');co=OxmlElement('w:color');co.set(qn('w:val'),'155872');pr.append(co)
 if sz_pt:
  hp=str(int(sz_pt*2))
  for tag in ('w:sz','w:szCs'): s=OxmlElement(tag);s.set(qn('w:val'),hp);pr.append(s)
 r.append(pr);t=OxmlElement('w:t');t.text=label;r.append(t);el.append(r);p._p.append(el)
def add_bottom_rule(p):
 pPr=p._p.get_or_add_pPr();pBdr=OxmlElement('w:pBdr');b=OxmlElement('w:bottom');b.set(qn('w:val'),'single');b.set(qn('w:sz'),'4');b.set(qn('w:space'),'1');b.set(qn('w:color'),'B8CBD4');pBdr.append(b);pPr.append(pBdr)
for role,(target,order,projects,skills) in roles.items():
 d=Document();sec=d.sections[0];sec.left_margin=sec.right_margin=Inches(.52);sec.top_margin=sec.bottom_margin=Inches(.35)
 n=d.styles['Normal'];n.font.name='Calibri';n.font.size=Pt(10.0);n.paragraph_format.space_after=Pt(1.5);n.paragraph_format.line_spacing=1.0
 def para(text='',bold=False,size=None):
  p=d.add_paragraph();r=p.add_run(text);r.bold=bold
  if size:r.font.size=Pt(size)
  return p
 def heading(s):
  p=para(s,True,11.5);p.runs[0].font.color.rgb=RGBColor.from_string('155872');p.paragraph_format.space_before=Pt(4);add_bottom_rule(p)
 seen=set()
 def bullet(s):
  verb=s.split()[0].lower();assert verb not in seen and re.search(r'\d',s),(role,s);seen.add(verb);assert not slop(s),(role,slop(s),s)
  p=para('•  '+s);p.paragraph_format.left_indent=Inches(.15);p.paragraph_format.first_line_indent=Inches(-.14)
 para('Shivam Mahajan',True,19);para(target+'  |  Bengaluru, India',True,10.5)
 p=para(CAND_EMAIL+' | '+CAND_PHONE+' | ',size=9.0);link(p,'linkedin.com/in/mahajanshivam','https://www.linkedin.com/in/mahajanshivam',9.0);p.add_run(' | ').font.size=Pt(9.0);link(p,'github.com/smresponsibilities','https://github.com/smresponsibilities',9.0);p.add_run(' | ').font.size=Pt(9.0);link(p,'shivammahajan.com','https://shivammahajan.com/projects/',9.0)
 for run in p.runs: run.font.size=Pt(9.0)
  # PASS-3 (ResumeGenius CS-fresher research, 2026-12-05): freshers rank a
 # 2-line summary right after contact. Ours is facts-only — role target,
 # Morgan Stanley year, CGPA, DSA count, MediaWiki PR — slop-checked before
 # rendering so no "detail-oriented/passionate" filler can ever appear.
 heading('SUMMARY')
 sum1=f'{target} with a completed 1-year Morgan Stanley apprenticeship (data engineering) and a 9.35/10 CGPA in Computer Science.'
 sum2='Built data pipelines, Android apps and web platforms end to end; 2,600+ algorithm problems solved and a merged MediaWiki pull request.'
 bad=slop(sum1+sum2);assert not bad,(role,'SUMMARY SLOP',bad)
 para(sum1);para(sum2)
 heading('EXPERIENCE');para('Morgan Stanley  |  Technology Apprentice',True);para('Bengaluru, India  |  Aug 2025 – Aug 2026')
 for i in order:bullet(exp[i])
 heading('PROJECTS')
 for key in projects:
  name,stack,url,lines=P[key];p=para(name,True);p.add_run('  |  '+stack+'  |  ');link(p,'Project',url)
  for s in lines:bullet(s.replace(';',' and') if ';' in s else s)
 heading('EDUCATION');para('Chitkara University  |  B.E., Computer Science and Engineering',True);para('Punjab, India  |  Aug 2022 – Aug 2026  |  CGPA 9.35/10  |  Dean’s List, 2022–2026')
 heading('SKILLS');para(skills)
 heading('ACHIEVEMENTS');bullet('Merged a pull request into MediaWiki after selection for Wikimedia’s Road to Wiki Cohort 1 from 260+ applicants.');bullet('Solved 2,600+ algorithm problems across LeetCode (1,900+) and Codeforces (700+).');bullet('Co-founded the 1,001 Days of Code challenge; the public log has passed 2,000 days with a 1,246+ day documented streak.')
 d.save(out/(role+'.docx'))
import subprocess,hashlib
from pypdf import PdfReader
soffice='C:/Program Files/LibreOffice/program/soffice.exe'
for role in roles:
  subprocess.run([soffice,'--headless','--convert-to','pdf','--outdir',str(out),str(out/(role+'.docx'))],check=True,capture_output=True,timeout=120)
  pages=PdfReader(str(out/(role+'.pdf'))).pages
  assert len(pages)==1,(role,len(pages))
  text=' '.join(p.extract_text() for p in pages)
  assert 'Morgan Stanley' in text and 'Shivam Mahajan' in text,(role,'core content missing from PDF')
  assert not slop(text),(role,slop(text),'slop in rendered PDF')
  hashes={f.name:hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(out.iterdir()) if f.suffix in ('.pdf','.docx') and f.name!='preview.png'}
  (out/'verified.json').write_text(json.dumps(hashes,indent=2))
print('rebuilt',len(roles),'editions; all single-page; verified.json regenerated')
