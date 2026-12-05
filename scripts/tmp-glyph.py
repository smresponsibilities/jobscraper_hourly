from pypdf import PdfReader

t = PdfReader('state/autoapply/resumes/metric-edition/MASTER.pdf').pages[0].extract_text()
for line in t.split('\n'):
    if 'Streamed' in line:
        print('first char codepoint:', hex(ord(line.strip()[0])), '| repr:', repr(line.strip()[:6]))
        break