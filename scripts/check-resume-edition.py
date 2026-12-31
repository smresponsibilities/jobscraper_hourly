"""Check final DOCX/PDF pairs. --seal records hashes only after every check passes."""
import argparse
import hashlib
import json
import os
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
ROLES = (
    "MASTER GENERAL_SWE BACKEND_DISTRIBUTED DATA_ENGINEERING "
    "DEVOPS_CLOUD_PLATFORM FULLSTACK_REACT SYSTEMS_LOWLEVEL AI_ML_SYSTEMS ANDROID"
).split()
SLOP = (
    "responsible for", "duties included", "team player", "hard worker",
    "detail oriented", "results driven", "self starter", "go getter",
    "think outside the box", "leverage", "leveraged", "synergy", "utilize",
    "utilized", "spearheaded", "delve", "tapestry", "meticulous", "intricate",
    "robust", "seamless", "elevate", "elevating", "foster", "showcase",
    "showcasing", "underscore", "testament", "pivotal", "realm", "landscape",
    "passionate", "proven track record", "dynamic professional", "maximize roi",
    "enterprise grade", "successfully", "extensively", "effectively",
    "cutting-edge", "world-class", "game-changing", "deep dive", "empower",
    "holistic", "fast-paced", "revolutionize",
)


def normalized(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).split()).casefold()


def find_slop(text: str) -> list[str]:
    low = " " + re.sub(r"[^a-z0-9%&+×.\- ]", " ", text.lower()) + " "
    return [phrase for phrase in SLOP if (" " + phrase + " ") in low]


def read_pdf_pages(final: Path) -> list[str]:
    if pdf is not None:
        with pdf.PdfDocument(final) as rendered:
            return [rendered[i].get_textpage().get_text_range() for i in range(len(rendered))]
    reader = PdfReader(str(final))
    return [page.extract_text() or "" for page in reader.pages]


def inspect(root: Path, check_portal_sync: bool = True) -> dict[str, str]:
    hashes: dict[str, str] = {}
    for role in ROLES:
        word, final = (root / (role + ext) for ext in (".docx", ".pdf"))
        if not word.exists() or not final.exists():
            raise ValueError(f"{role}: missing DOCX/PDF pair in {root}")
        doc = Document(word)
        pages = read_pdf_pages(final)
        if len(pages) != 1:
            raise ValueError(f"{role}: expected one page (got {len(pages)})")
        text = normalized(pages[0])
        if any(marker in text for marker in ("â€", "ã©", "ã—", "\ufffd", "ï¿½")):
            raise ValueError(f"{role}: corrupted punctuation or text encoding in exported PDF")
        pdf_slop = find_slop(pages[0])
        if pdf_slop:
            raise ValueError(f"{role}: AI slop phrase in PDF: {pdf_slop}")

        section = ""
        verbs: set[str] = set()
        counts: dict[str, int] = {}
        project_titles = 0
        current_project_bullets = 0
        min_project_bullets = 99
        seen_project_header = False

        for paragraph in doc.paragraphs:
            line = paragraph.text.strip()
            if not line:
                continue
            if normalized(line) not in text:
                raise ValueError(f"{role}: missing exported text: {line[:55]}")
            if find_slop(line):
                raise ValueError(f"{role}: AI slop phrase in DOCX: {find_slop(line)}")
            if "," in line and re.search(r",[A-Za-z]", line):
                raise ValueError(f"{role}: missing space after comma: {line[:65]}")
            if line in ("SUMMARY", "EXPERIENCE", "PROJECTS", "EDUCATION", "SKILLS", "ACHIEVEMENTS"):
                if section == "PROJECTS" and seen_project_header:
                    min_project_bullets = min(min_project_bullets, current_project_bullets)
                section = line
                continue
            if line.startswith("•"):
                body = line[1:].strip()
                verb = re.sub(r"[^a-z0-9-]", "", body.split()[0].casefold())
                if verb in verbs:
                    raise ValueError(f"{role}: repeated opening verb: {body}")
                if section in ("EXPERIENCE", "ACHIEVEMENTS") and not re.search(r"\d", body):
                    raise ValueError(f"{role}: missing metric in {section}: {body}")
                verbs.add(verb)
                counts[section] = counts.get(section, 0) + 1
                if section == "PROJECTS":
                    current_project_bullets += 1
            elif section == "PROJECTS":
                if seen_project_header:
                    min_project_bullets = min(min_project_bullets, current_project_bullets)
                seen_project_header = True
                project_titles += 1
                current_project_bullets = 0

        if section == "PROJECTS" and seen_project_header:
            min_project_bullets = min(min_project_bullets, current_project_bullets)

        cand_email = os.environ.get("CANDIDATE_EMAIL", "").strip()
        if not cand_email:
            cand_path = ROOT.parents[1] / "portal-review" / "candidate.json"
            if cand_path.exists():
                cand_email = json.loads(cand_path.read_text(encoding="utf8")).get("personal", {}).get("email", "").strip()
        if not cand_email:
            raise ValueError(f"{role}: missing candidate email for verification")
        if counts.get("EXPERIENCE", 0) < 4 or project_titles < 3 or counts.get("PROJECTS", 0) < 6 or normalized(cand_email) not in text:
            raise ValueError(f"{role}: incomplete résumé (exp={counts.get('EXPERIENCE', 0)}, projects={project_titles}, proj_bullets={counts.get('PROJECTS', 0)})")
        if min_project_bullets < 2:
            raise ValueError(f"{role}: weak project with <2 bullets (min={min_project_bullets})")

        for f in (word, final):
            hashes[f.name] = hashlib.sha256(f.read_bytes()).hexdigest()

    if check_portal_sync and root.resolve() == ROOT.resolve():
        portal_cur = ROOT.parents[1] / "portal-review" / "resume-current.pdf"
        if not portal_cur.exists():
            raise ValueError(f"missing portal-review/resume-current.pdf: {portal_cur}")
        cur_hash = hashlib.sha256(portal_cur.read_bytes()).hexdigest()
        if cur_hash != hashes["MASTER.pdf"]:
            raise ValueError("portal-review/resume-current.pdf is stale and does not match MASTER.pdf")
    return hashes


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("--seal", action="store_true")
    cli.add_argument("--root", type=Path, default=ROOT)
    args = cli.parse_args()
    target_root = args.root.resolve()
    checked = inspect(target_root, check_portal_sync=(not args.seal and target_root == ROOT.resolve()))
    manifest = target_root / "verified.json"
    if args.seal:
        tmp = manifest.with_suffix(".tmp")
        tmp.write_text(json.dumps(checked, indent=2), encoding="utf8")
        tmp.replace(manifest)
    elif checked != json.loads(manifest.read_text(encoding="utf8")):
        raise SystemExit("Files changed since validation")
    print(f"Passed {len(ROLES)} roles, {len(checked)} files")
