"""
Harvest high-signal India & Remote SWE / Backend / AI / Quant jobs via JobSpy
(Naukri, Indeed, Google, LinkedIn) into a JSON artifact for TypeScript fit
filtering, direct-ATS unwrapping, and queue ingestion.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import re
import sys
import urllib.request
from pathlib import Path
from typing import Any

JOBSPY_ROOT = Path(r"D:\Jobscraper-refs\JobSpy")
if str(JOBSPY_ROOT) not in sys.path:
    sys.path.insert(0, str(JOBSPY_ROOT))

from jobspy import scrape_jobs  # noqa: E402


DEFAULT_QUERIES = [
    {"search_term": "Software Engineer", "location": "Bengaluru, Karnataka, India", "country_indeed": "India"},
    {"search_term": "Backend Engineer", "location": "Bengaluru, Karnataka, India", "country_indeed": "India"},
    {"search_term": "AI Engineer", "location": "India", "country_indeed": "India"},
    {"search_term": "Quantitative Developer", "location": "India", "country_indeed": "India"},
    {"search_term": "Machine Learning Engineer", "location": "Bengaluru, Karnataka, India", "country_indeed": "India"},
]


def _clean_str(val: Any) -> str:
    if val is None:
        return ""
    s = str(val).strip()
    return "" if s.lower() in ("nan", "none", "nat") else s


DIRECT_ATS_LINK_RE = re.compile(
    r"https?://(?:(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io/[^\s\"'<>]+|"
    r"jobs\.lever\.co/[^\s\"'<>]+|jobs\.ashbyhq\.com/[^\s\"'<>]+|"
    r"jobs\.smartrecruiters\.com/[^\s\"'<>]+|[a-z0-9-]+\.breezy\.hr/[^\s\"'<>]+|"
    r"[a-z0-9-]+\.wd\d+\.myworkday(?:jobs|site)\.com/[^\s\"'<>]+|"
    r"[a-z0-9-]+\.teamtailor\.com/jobs/[^\s\"'<>]+|[a-z0-9-]+\.recruitee\.com/o/[^\s\"'<>]+|"
    r"apply\.workable\.com/[^\s\"'<>]+|[^\s\"'<>]+\?[^\s\"'<>]*\bgh_jid=\d+[^\s\"'<>]*)",
    re.I,
)


def _unwrap_career_page_to_ats(url: str, timeout_s: float = 3.5) -> str:
    if not url or DIRECT_ATS_LINK_RE.search(url):
        return ""
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0"},
        )
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            final_url = str(getattr(resp, "url", "") or "")
            if DIRECT_ATS_LINK_RE.search(final_url):
                return final_url
            raw = resp.read(250_000).decode("utf-8", "ignore")
            m = DIRECT_ATS_LINK_RE.search(raw)
            return m.group(0).rstrip(").,'\"") if m else ""
    except Exception:
        return ""


def main() -> int:
    parser = argparse.ArgumentParser(description="Harvest best SWE/AI/Quant roles via JobSpy")
    parser.add_argument("--out", default="out/harvest/jobspy-latest.json", help="Output JSON path")
    parser.add_argument("--sites", default="naukri,indeed,google,linkedin", help="Comma-separated JobSpy sites")
    parser.add_argument("--results-per-query", type=int, default=15, help="Results per query per site")
    parser.add_argument("--hours-old", type=int, default=72, help="Max posting age in hours")
    parser.add_argument("--no-unwrap", action="store_true", help="Skip secondary career-page ATS link unwrapping")
    args = parser.parse_args()

    sites = [s.strip() for s in args.sites.split(",") if s.strip()]
    seen_urls: set[str] = set()
    rows: list[dict[str, Any]] = []
    query_stats: list[dict[str, Any]] = []

    for q in DEFAULT_QUERIES:
        q_count = 0
        q_errors: dict[str, Any] = {}
        try:
            df = scrape_jobs(
                site_name=sites,
                search_term=q["search_term"],
                google_search_term=f'{q["search_term"]} jobs in {q["location"]}',
                location=q["location"],
                results_wanted=args.results_per_query,
                hours_old=args.hours_old,
                country_indeed=q["country_indeed"],
                fetch_description=True,
                verbose=0,
            )
            q_errors = dict(df.attrs.get("errors") or {}) if hasattr(df, "attrs") else {}
            for rec in df.to_dict(orient="records"):
                job_url = _clean_str(rec.get("job_url"))
                direct_url = _clean_str(rec.get("job_url_direct"))
                dedup_key = direct_url or job_url
                if not dedup_key or dedup_key in seen_urls:
                    continue
                seen_urls.add(dedup_key)
                desc = _clean_str(rec.get("description"))
                if (not direct_url or not DIRECT_ATS_LINK_RE.search(direct_url)) and desc:
                    m_desc = DIRECT_ATS_LINK_RE.search(desc)
                    if m_desc:
                        direct_url = m_desc.group(0).rstrip(").,'\"")
                rows.append({
                    "site": _clean_str(rec.get("site")),
                    "title": _clean_str(rec.get("title")),
                    "company": _clean_str(rec.get("company")),
                    "location": _clean_str(rec.get("location")),
                    "jobUrl": job_url,
                    "directUrl": direct_url,
                    "datePosted": _clean_str(rec.get("date_posted")),
                    "isRemote": bool(rec.get("is_remote")) if rec.get("is_remote") is not None else False,
                    "descriptionSnippet": desc[:800],
                    "query": q["search_term"],
                })
                q_count += 1
        except Exception as exc:
            q_errors["exception"] = str(exc)

        query_stats.append({
            "query": q["search_term"],
            "location": q["location"],
            "uniqueAdded": q_count,
            "errors": {k: str(v)[:180] for k, v in q_errors.items()},
        })

    if not args.no_unwrap:
        unwrapped_count = 0
        cands = [
            row for row in rows
            if (row.get("directUrl") or row.get("jobUrl"))
            and not DIRECT_ATS_LINK_RE.search(row.get("directUrl") or row.get("jobUrl") or "")
        ][:60]
        with ThreadPoolExecutor(max_workers=8) as pool:
            futs = {
                pool.submit(_unwrap_career_page_to_ats, row.get("directUrl") or row.get("jobUrl") or ""): row
                for row in cands
            }
            for fut in as_completed(futs):
                row = futs[fut]
                try:
                    ats_url = fut.result()
                except Exception:
                    ats_url = ""
                if ats_url:
                    row["directUrl"] = ats_url
                    unwrapped_count += 1

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "sites": sites,
        "totalUniqueRows": len(rows),
        "directAtsCandidateCount": sum(1 for r in rows if r["directUrl"]),
        "queryStats": query_stats,
        "rows": rows,
    }
    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(json.dumps({
        "out": str(out_path),
        "totalUniqueRows": payload["totalUniqueRows"],
        "directAtsCandidateCount": payload["directAtsCandidateCount"],
        "queryStats": query_stats,
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
