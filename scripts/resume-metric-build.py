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
'Streamed 5M+ customer identity events into Snowflake on Azure through 4 PySpark workflows spanning 20+ Spark jobs. Reconciled row counts with 0% tolerance for discrepancies.',
'Automated 135 role-based grants across 7+ Snowflake schemas with Liquibase and Jenkins, deploying changes through a 3-tier architecture.',
'Increased Python ETL throughput 3.9× across 4 data types. Load-tested to 1M simulated users and identified contention at 140 workers.',
'Maintained Java REST APIs serving 500K+ users across 4 environments, enforcing role-based access control on identity endpoints.']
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
'MASTER':('Software Engineer',[0,1,2,3],['dex','android','chain'],'Java, Python, SQL, TypeScript, Kotlin | Spring Boot, PySpark, Kafka, Snowflake, Jenkins, React, Node.js | System Design, Distributed Systems, Microservices'),
'BACKEND_DISTRIBUTED':('Backend Software Engineer',[3,0,2,1],['quiz','chain','jobscraper'],'Java, Python, SQL | Spring Boot, REST APIs, OAuth 2.0, mTLS, RBAC, Kafka, Node.js, WebSockets | Distributed Systems, Concurrency, System Design'),
'DATA_ENGINEERING':('Data Engineer',[0,2,1,3],['click','shop','ml'],'Python, SQL, Scala | Apache Spark, PySpark, Kafka, Hive, Snowflake, ETL, Liquibase, Jenkins | Data Modeling, OLAP, Pipeline Orchestration'),
'DEVOPS_CLOUD_PLATFORM':('Platform & DevOps Engineer',[1,3,2,0],['dex','jobscraper','api'],'Jenkins, GitHub Actions, Maven, Liquibase, Linux, Git | RBAC, OAuth 2.0, mTLS, Splunk, Grafana | CI/CD, Observability, Infrastructure Automation'),
'FULLSTACK_REACT':('Full-stack Software Engineer',[3,2,0,1],['dex','chain','shop'],'TypeScript, JavaScript, Java, SQL | React, Next.js, Node.js, Express, PostgreSQL, WebSockets, REST APIs | Component Architecture, API Design'),
'AI_ML_SYSTEMS':('Machine Learning Systems Engineer',[2,0,3,1],['ml','chain','click'],'Python, SQL | XGBoost, scikit-learn, Flask, Spark, Kafka, Snowflake, Pandas, NumPy, REST APIs | Model Serving, Feature Engineering'),
'SYSTEMS_LOWLEVEL':('Systems Software Engineer',[2,3,0,1],['word','quiz','api'],'C, C++, Python, Java | WebAssembly, Emscripten, Linux, Concurrency, Load Testing, Hashing, WebSockets | Low-Level Optimization'),
'GENERAL_SWE':('Software Engineer',[3,0,1,2],['android','chain','jobscraper'],'Java, Python, TypeScript, Kotlin, SQL | Spring Boot, Android, React, REST APIs, CI/CD, Git | System Design, OOP, TDD'),
'ANDROID':('Android Software Engineer',[3,2,1,0],['android','dex','quiz'],'Kotlin, Java, SQL | Android Telecom, Jetpack Compose, MVVM, Hilt, Room, Firebase Analytics, Unit Testing | Material Design, Performance')}
def link(p,label,url):
 el=OxmlElement('w:hyperlink');el.set(qn('r:id'),p.part.relate_to(url,RT.HYPERLINK,is_external=True));r=OxmlElement('w:r');pr=OxmlElement('w:rPr');co=OxmlElement('w:color');co.set(qn('w:val'),'155872');pr.append(co);r.append(pr);t=OxmlElement('w:t');t.text=label;r.append(t);el.append(r);p._p.append(el)
for role,(target,order,projects,skills) in roles.items():
 d=Document();sec=d.sections[0];sec.left_margin=sec.right_margin=Inches(.6);sec.top_margin=sec.bottom_margin=Inches(.4)
 n=d.styles['Normal'];n.font.name='Calibri';n.font.size=Pt(10.5);n.paragraph_format.space_after=Pt(2);n.paragraph_format.line_spacing=1.0
 def para(text='',bold=False,size=None):
  p=d.add_paragraph();r=p.add_run(text);r.bold=bold
  if size:r.font.size=Pt(size)
  return p
 def heading(s):
  p=para(s,True,12);p.runs[0].font.color.rgb=RGBColor.from_string('155872');p.paragraph_format.space_before=Pt(5)
 seen=set()
 def bullet(s):
  verb=s.split()[0].lower();assert verb not in seen and re.search(r'\d',s),(role,s);seen.add(verb);assert not slop(s),(role,slop(s),s)
  p=para('•  '+s);p.paragraph_format.left_indent=Inches(.16);p.paragraph_format.first_line_indent=Inches(-.15)
 para('Shivam Mahajan',True,20);para(target+'  |  Bengaluru, India',True)
 p=para(os.environ.get('CANDIDATE_EMAIL','')+'  |  '+os.environ.get('CANDIDATE_PHONE','')+'  |  ');link(p,'LinkedIn','https://www.linkedin.com/in/mahajanshivam');p.add_run('  |  ');link(p,'GitHub','https://github.com/smresponsibilities');p.add_run('  |  ');link(p,'Portfolio','https://shivammahajan.com/projects/')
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
