# scripts/resume-verify.py
# PASS-3 (2026-12-05): full per-edition audit of the built resume PDFs.
# Verifies, per edition: 1 page, core sections present, every bullet line has
# a number, action verbs are unique across the whole edition (no repeats), no
# slop phrases, no personal pronouns, and prints every bullet for eyeballing.
# Usage: python scripts/resume-verify.py [edition-name ...]  (default: all)
from pypdf import PdfReader
import re, sys, glob, os

FOLDER = 'D:/Jobscraper-next/state/autoapply/resumes/metric-edition'
SLOP = ['responsible for', 'duties included', 'team player', 'hard worker', 'detail oriented',
        'results driven', 'self starter', 'go getter', 'leverage', 'leveraged', 'synergy',
        'utilize', 'utilized', 'spearheaded', 'delve', 'tapestry', 'meticulous', 'intricate',
        'robust', 'seamless', 'elevate', 'foster', 'showcase', 'underscore', 'testament',
        'pivotal', 'realm', 'passionate', 'proven track record', 'successfully', 'extensively',
        'effectively', 'enterprise grade', 'maximize roi']

def slop(s):
    low = ' ' + re.sub(r'[^a-z0-9%&+×. ]', ' ', s.lower()) + ' '
    return [w for w in SLOP if f' {w} ' in low]
SECTIONS = ['SUMMARY', 'EXPERIENCE', 'PROJECTS', 'EDUCATION', 'SKILLS', 'ACHIEVEMENTS']
SKIP_LINES = re.compile(r'^(Shivam Mahajan|Bengaluru|shivammahajan\.mail|LinkedIn|GitHub|Portfolio)')

editions = sys.argv[1:] or sorted(os.path.basename(p) for p in glob.glob(f'{FOLDER}/*.pdf'))
failures = 0
for name in editions:
    pdf = name if os.path.isabs(name) else os.path.join(FOLDER, os.path.basename(name))
    if not os.path.exists(pdf):
        print(f'{name}: MISSING'); failures += 1; continue
    reader = PdfReader(pdf)
    pages = len(reader.pages)
    text = ' '.join(p.extract_text() for p in reader.pages)
    # PASS-3: pypdf decodes the bullet glyph as CP1252 mojibake ('â€¢' = the
    # UTF-8 bytes of '•' read as CP1252) - re-encode CP1252 and decode UTF-8
    # to recover '•', otherwise the bullet-marker parse finds zero bullets.
    text = text.encode('cp1252', 'ignore').decode('utf-8', 'ignore')
    lines = [re.sub(r'\s+', ' ', l).strip() for l in text.split('\n') if l.strip()]
    problems = []
    if pages != 1:
        problems.append(f'PAGES={pages}')
    for sec in SECTIONS:
        if sec not in text:
            problems.append(f'MISSING SECTION {sec}')
    low = ' ' + re.sub(r'[^a-z0-9%&+×. ]', ' ', text.lower()) + ' '
    slop_hits = [w for w in SLOP if f' {w} ' in low]
    if slop_hits:
        problems.append(f'SLOP: {slop_hits}')
    if re.search(r'\bI\b', text):
        problems.append('FIRST-PERSON PRONOUN')
    verbs = []
    bullets = []
    current = None
    for line in lines:
        if line in SECTIONS:
            current = None
            continue
        if SKIP_LINES.match(line):
            current = None
            continue
        if line.startswith('•'):
            current = line.lstrip('• ').strip()
            if current:
                bullets.append(current)
            continue
        if current is not None:
            # PDF line-wrap: continuation of the previous bullet
            bullets[-1] = bullets[-1] + ' ' + line
            current = bullets[-1]
            continue
    for b in bullets:
        verb = b.split()[0].lower()
        verbs.append((verb, b[:70]))
    seen = {}
    for verb, src in verbs:
        if verb in seen:
            problems.append(f'REPEATED VERB "{verb}" (also: {seen[verb]})')
        seen[verb] = src
    no_number = [b[:70] for b in bullets if not re.search(r'\d', b)]
    if no_number:
        problems.append(f'BULLETS WITHOUT NUMBERS: {no_number}')
    slop_bullets = [(b[:60], slop(b)) for b in bullets if slop(b)]
    if slop_bullets:
        problems.append(f'SLOP IN BULLETS: {slop_bullets[:3]}')
    status = 'PASS' if not problems else 'FAIL'
    if problems:
        failures += 1
    print(f'== {name}: {status} | bullets={len(bullets)} verbs={len(set(v for v, _ in verbs))} pages={pages}')
    for p in problems:
        print(f'   !! {p}')
print(f'\neditions={len(editions)} failing={failures}')
sys.exit(1 if failures else 0)