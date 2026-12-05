from pypdf import PdfReader
t=' '.join(p.extract_text() for p in PdfReader('state/autoapply/resumes/metric-edition/MASTER.pdf').pages)
fixed=t.encode('latin-1','ignore').decode('utf-8','ignore')
lines=[l.strip() for l in fixed.split('\n') if l.strip()]
b=[l for l in lines if l.startswith('\u2022')]
print('mojibake fixed bullets:',len(b))
print('first:',repr(b[0][:60]) if b else 'NONE')
