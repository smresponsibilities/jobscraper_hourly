"""Check final DOCX/PDF pairs. --seal records hashes only after every check passes."""
import argparse
import os
import hashlib
import json
import re
import unicodedata
from pathlib import Path
from docx import Document
try:
    import pypdfium2 as pdf
except ImportError:
    pdf = None
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1] / "state/autoapply/resumes/metric-edition"
ROLES = "MASTER GENERAL_SWE BACKEND_DISTRIBUTED DATA_ENGINEERING DEVOPS_CLOUD_PLATFORM FULLSTACK_REACT SYSTEMS_LOWLEVEL AI_ML_SYSTEMS ANDROID".split()
def normalized(text):
    return "".join(unicodedata.normalize("NFKC", text).split()).casefold()

def read_pdf_pages(final: Path) -> list[str]:
    if pdf is not None:
        with pdf.PdfDocument(final) as rendered:
            return [rendered[i].get_textpage().get_text_range() for i in range(len(rendered))]
    reader = PdfReader(str(final))
    return [page.extract_text() or "" for page in reader.pages]

def inspect(root):
    hashes = {}
    for role in ROLES:
        word, final = (root / (role + ext) for ext in (".docx", ".pdf"))
        doc = Document(word)
        pages = read_pdf_pages(final)
        if len(pages) != 1: raise ValueError(f"{role}: expected one page (got {len(pages)})")
        text = normalized(pages[0])
        if any(marker in text for marker in ("â€","ã©","ã—","�")):
            raise ValueError(f"{role}: corrupted punctuation or text encoding in exported PDF")
        section = ""
        verbs = set()
        counts = {}
        for paragraph in doc.paragraphs:
            line = paragraph.text.strip()
            if normalized(line) not in text: raise ValueError(f"{role}: missing exported text: {line[:55]}")
            if line in ("EXPERIENCE","PROJECTS","EDUCATION","SKILLS","ACHIEVEMENTS"): section = line
            if line.startswith("•"):
                body = line[1:].strip()
                verb = body.split()[0].casefold()
                if verb in verbs or not re.search(r"\d",body): raise ValueError(f"{role}: repeated opening or missing metric: {body}")
                verbs.add(verb)
                counts[section] = counts.get(section,0)+1
        cand_email = os.environ.get("CANDIDATE_EMAIL", "").strip()
        if not cand_email:
            cand_path = ROOT.parents[1] / "portal-review" / "candidate.json"
            if cand_path.exists():
                cand_email = json.loads(cand_path.read_text(encoding="utf8")).get("personal", {}).get("email", "").strip()
        if not cand_email:
            raise ValueError(f"{role}: missing candidate email for verification")
        if counts.get("EXPERIENCE",0)<4 or counts.get("PROJECTS",0)<3 or normalized(cand_email) not in text:
            raise ValueError(f"{role}: incomplete résumé")
        for f in (word, final): hashes[f.name]=hashlib.sha256(f.read_bytes()).hexdigest()
    return hashes

if __name__ == "__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("--seal",action="store_true")
    args=cli.parse_args()
    checked=inspect(ROOT)
    manifest=ROOT/"verified.json"
    if args.seal:
        tmp=manifest.with_suffix(".tmp")
        tmp.write_text(json.dumps(checked,indent=2),encoding="utf8")
        tmp.replace(manifest)
    elif checked!=json.loads(manifest.read_text(encoding="utf8")): raise SystemExit("Files changed since validation")
    print(f"Passed {len(ROLES)} roles, {len(checked)} files")
