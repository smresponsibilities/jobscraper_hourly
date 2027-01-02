"""Zero-browser Scrapling client for sites without traditional public APIs:
  1. Instahyre REST API (/api/v1/candidate_opportunities/job_search/, 38k+ India jobs)
  2. HiringCafe SSR (__NEXT_DATA__.props.pageProps.ssrHits, bypasses fetch 403)
  3. Wellfound India Apollo SSR (StartupResult company names)
Extracts real hiring Indian tech companies, guesses/verifies their direct fast-ATS boards
(greenhouse/ashby/lever/smartrecruiters/workable), adds live boards to companies.json,
and prints a clean JSON summary.

Usage:
  C:\\Python312\\python.exe scripts\\harvest-scrapling-boards.py --add-boards --pages 5
"""
import argparse
import concurrent.futures
import json
import re
import sys
import time
import urllib.request
from pathlib import Path
from scrapling.fetchers import Fetcher

REPO_ROOT = Path(__file__).resolve().parent.parent
COMPANIES_PATH = REPO_ROOT / "companies.json"
DEAD_SLUGS_PATH = REPO_ROOT / "state" / "dead-board-slugs.json"
CURSOR_PATH = REPO_ROOT / "state" / "scrapling-cursor.json"
OUT_PATH = REPO_ROOT / "out" / "harvest" / "scrapling-boards-summary.json"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0"
ISOLATED = {"stripe", "avoca", "ssctech", "paypal", "agency", "invisible"}
DEAD_TTL_MS = 14 * 24 * 3600 * 1000
WELLFOUND_URLS = [
    "https://wellfound.com/role/l/software-engineer/india",
    "https://wellfound.com/role/l/backend-engineer/india",
    "https://wellfound.com/role/l/full-stack-engineer/india",
    "https://wellfound.com/role/l/machine-learning-engineer/india",
]


def load_json_dict(path: Path, default: dict) -> dict:
    try:
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return dict(default)


def slugify_company(name: str) -> list[str]:
    clean = re.sub(r"\b(?:pvt|private|ltd|limited|inc|llc|corp|india|technologies|technology|labs|software|solutions)\b", " ", name.lower())
    clean = re.sub(r"[^a-z0-9\s-]", "", clean).strip()
    compact = re.sub(r"[\s-]+", "", clean)
    dashed = re.sub(r"\s+", "-", clean).strip("-")
    out = []
    for s in (compact, dashed):
        if s and len(s) >= 3 and s not in ISOLATED and s not in out:
            out.append(s)
    return out


def fetch_instahyre_companies(pages: int = 8, start_page: int = 0) -> tuple[list[tuple[str, str]], int, int]:
    companies: dict[str, str] = {}
    total_count = 0
    pages_fetched = 0
    for i in range(pages):
        page = start_page + i
        offset = page * 20
        url = (
            f"https://www.instahyre.com/api/v1/candidate_opportunities/job_search/"
            f"?company_size=0&isLandingPage=true&job_categories=1&job_type=0&offset={offset}&limit=20"
        )
        try:
            r = Fetcher.get(url, impersonate="chrome", timeout=12)
            raw = r.html_content or ""
            s, e = raw.find("{"), raw.rfind("}")
            if s < 0 or e <= s:
                break
            data = json.loads(raw[s : e + 1])
            if total_count == 0:
                total_count = int(data.get("meta", {}).get("total_count", 0) or 0)
            objs = data.get("objects") or []
            if not objs:
                break
            pages_fetched += 1
            for obj in objs:
                co = str((obj.get("employer") or {}).get("company_name") or "").strip()
                if co and len(co) >= 2:
                    companies[co.lower()] = co
        except Exception:
            break
    next_page = 0 if (pages_fetched == 0 or (total_count > 0 and (start_page + pages_fetched) * 20 >= min(total_count, 3000))) else (start_page + pages_fetched)
    return [(v, "instahyre") for v in companies.values()], total_count, next_page


def fetch_hiringcafe_ssr_boards() -> tuple[list[tuple[str, str, str]], int]:
    boards: dict[str, tuple[str, str, str]] = {}
    hits_count = 0
    try:
        r = Fetcher.get("https://hiringcafe.com/classic", impersonate="chrome", timeout=14)
        m = re.search(r'<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)</script>', r.html_content or "")
        if not m:
            return [], 0
        nd = json.loads(m.group(1))
        hits = nd.get("props", {}).get("pageProps", {}).get("ssrHits") or []
        hits_count = len(hits)
        ats_map = {
            "greenhouse": "greenhouse",
            "lever": "lever",
            "ashby": "ashby",
            "smartrecruiters": "smartrecruiters",
            "workable": "workable",
        }
        for h in hits:
            ats = ats_map.get(str(h.get("source") or "").strip().lower())
            tok = str(h.get("board_token") or "").strip()
            co = str((h.get("v5_processed_job_data") or {}).get("company_name") or tok).strip()
            if ats and tok and tok.lower() not in ISOLATED and "/" not in tok:
                boards[f"{ats}:{tok.lower()}"] = (ats, tok, co)
    except Exception:
        pass
    return list(boards.values()), hits_count


def fetch_wellfound_companies(start_idx: int = 0) -> tuple[list[tuple[str, str]], int]:
    out: dict[str, str] = {}
    picks = [WELLFOUND_URLS[(start_idx + k) % len(WELLFOUND_URLS)] for k in range(2)]
    for wf_url in picks:
        try:
            r = Fetcher.get(wf_url, impersonate="chrome", timeout=12)
            m = re.search(r'<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)</script>', r.html_content or "")
            if not m:
                continue
            nd = json.loads(m.group(1))
            apollo = nd.get("props", {}).get("pageProps", {}).get("apolloState", {}).get("data", {})
            for k, v in apollo.items():
                if isinstance(v, dict) and v.get("__typename") in ("Startup", "StartupResult"):
                    name = str(v.get("name") or "").strip()
                    if name and len(name) >= 2:
                        out[name.lower()] = name
        except Exception:
            pass
    return [(v, "wellfound") for v in out.values()], (start_idx + 2) % len(WELLFOUND_URLS)


def probe_board_live(ats: str, slug: str, timeout: float = 4.0) -> tuple[int, bool]:
    if ats == "greenhouse":
        url = f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=false"
    elif ats == "ashby":
        url = f"https://api.ashbyhq.com/posting-api/job-board/{slug}"
    elif ats == "lever":
        url = f"https://api.lever.co/v0/postings/{slug}?mode=json&limit=5"
    elif ats == "smartrecruiters":
        url = f"https://api.smartrecruiters.com/v1/companies/{slug}/postings?limit=5"
    elif ats == "workable":
        url = f"https://apply.workable.com/api/v1/widget/accounts/{slug}"
    else:
        return 0, False
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return 0, False
            data = json.loads(resp.read().decode("utf-8", "ignore"))
            if isinstance(data, list):
                return len(data), False
            if isinstance(data, dict):
                for k in ("jobs", "content"):
                    if isinstance(data.get(k), list):
                        return len(data[k]), False
            return 0, False
    except urllib.error.HTTPError as e:
        return 0, (e.code == 404)
    except Exception:
        return 0, False


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pages", type=int, default=8)
    ap.add_argument("--add-boards", action="store_true")
    args = ap.parse_args()

    now_ms = int(time.time() * 1000)
    cursor = load_json_dict(CURSOR_PATH, {"instahyrePage": 0, "wellfoundIdx": 0})
    dead_slugs = load_json_dict(DEAD_SLUGS_PATH, {})
    ih_start = int(cursor.get("instahyrePage", 0) or 0)
    wf_start = int(cursor.get("wellfoundIdx", 0) or 0)

    ih_companies, ih_total, next_ih_page = fetch_instahyre_companies(args.pages, ih_start)
    hc_boards, hc_hits = fetch_hiringcafe_ssr_boards()
    wf_companies, next_wf_idx = fetch_wellfound_companies(wf_start)

    raw = json.loads(COMPANIES_PATH.read_text(encoding="utf-8"))
    is_wrapper = isinstance(raw, dict) and isinstance(raw.get("companies"), list)
    clist = raw["companies"] if is_wrapper else raw
    existing = {
        f"{str(c.get('ats') or c.get('provider') or '').lower()}:{str(c.get('token') or c.get('slug') or '').lower()}"
        for c in clist
    }

    candidates: dict[str, tuple[str, str, str, str]] = {}
    dead_skipped = 0
    for ats, tok, co in hc_boards:
        key = f"{ats}:{tok.lower()}"
        dead_ts = int(dead_slugs.get(key, 0) or 0)
        if dead_ts and now_ms - dead_ts < DEAD_TTL_MS:
            dead_skipped += 1
            continue
        if key not in existing:
            candidates[key] = (ats, tok, co, "hiringcafe_ssr")

    for name, src in ih_companies + wf_companies:
        # Check both compact and hyphenated slugs; never blind-guess Workable (triggers 404->429 IP block).
        for slug in slugify_company(name)[:2]:
            for ats in ("greenhouse", "ashby", "lever", "smartrecruiters"):
                key = f"{ats}:{slug}"
                dead_ts = int(dead_slugs.get(key, 0) or 0)
                if dead_ts and now_ms - dead_ts < DEAD_TTL_MS:
                    dead_skipped += 1
                    continue
                if key not in existing and key not in candidates:
                    candidates[key] = (ats, slug, name, src)

    probe_list = list(candidates.values())[:320]
    verified: list[dict] = []
    dead_recorded = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
        futs = {ex.submit(probe_board_live, ats, slug): (ats, slug, name, src) for ats, slug, name, src in probe_list}
        for fut in concurrent.futures.as_completed(futs):
            ats, slug, name, src = futs[fut]
            cnt, is_404 = 0, False
            try:
                cnt, is_404 = fut.result()
            except Exception:
                cnt, is_404 = 0, False
            if cnt > 0:
                verified.append({"ats": ats, "token": slug, "name": name, "source": src, "jobs": cnt})
            elif is_404 or cnt == 0:
                dead_slugs[f"{ats}:{slug.lower()}"] = now_ms
                dead_recorded += 1

    before = len(clist)
    if args.add_boards and verified:
        for v in verified:
            k = f"{v['ats']}:{v['token'].lower()}"
            if k in existing:
                continue
            existing.add(k)
            clist.append({"name": v["name"], "ats": v["ats"], "industry": "tech", "source": "discovered", "token": v["token"]})
        COMPANIES_PATH.write_text(json.dumps({**raw, "companies": clist} if is_wrapper else clist, indent=2), encoding="utf-8")

    CURSOR_PATH.parent.mkdir(parents=True, exist_ok=True)
    CURSOR_PATH.write_text(json.dumps({"instahyrePage": next_ih_page, "wellfoundIdx": next_wf_idx, "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, indent=2), encoding="utf-8")
    if dead_recorded > 0:
        DEAD_SLUGS_PATH.parent.mkdir(parents=True, exist_ok=True)
        DEAD_SLUGS_PATH.write_text(json.dumps(dead_slugs, indent=2), encoding="utf-8")

    summary = {
        "instahyreTotalAvailable": ih_total,
        "instahyrePageRange": [ih_start, ih_start + args.pages],
        "instahyreCompaniesSampled": len(ih_companies),
        "hiringCafeSsrHits": hc_hits,
        "hiringCafeBoardsFound": len(hc_boards),
        "wellfoundCompaniesSampled": len(wf_companies),
        "deadFilteredOut": dead_skipped,
        "deadNewlyRecorded": dead_recorded,
        "candidatesProbed": len(probe_list),
        "verifiedLiveBoardsAdded": len(verified),
        "companiesBefore": before,
        "companiesAfter": len(clist),
        "verifiedBoards": verified[:25],
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
