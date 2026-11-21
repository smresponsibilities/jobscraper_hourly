# Failure canary plan — 20 November 2026

Read-only snapshot: 2026-11-20T08:55:22.932Z. All **1165** failed/review rows are classified (551 failed; 614 review). No jobs or mail were changed.

Start only after the verification-link repair passes. Revalidate current status, source fit, checkpoint identity and submission events immediately before each case. Representatives pass current title/company/location/direct-ATS filters; description and experience still need live preflight. Use one browser lane and submission disabled. Do not requeue the entire inventory.

| Failure cause | Rows | Explicit pre-submit | Receipt-only | Missing evidence | Representative |
|---|---:|---:|---:|---:|---|
| 2_STEP_OR_FILL_TIMEOUT | 468 | 184 | 39 | 245 | autoaply_1794783395469_gsk8bj |
| 5_AUTH_OR_LOGIN_BLOCKER | 269 | 269 | 0 | 0 | hunt_1794522136286_iz5r55 |
| 3_FORM_VALIDATION_ERROR | 162 | 109 | 18 | 35 | autoaply_1794861349338_i4m5sr |
| 1_AMBIGUOUS_OR_UNCONFIRMED | 106 | 0 | 28 | 78 | Evidence review first |
| 4_BROWSER_OP_TIMEOUT | 53 | 26 | 2 | 25 | autoaply_1794743625845_ig5o4i |
| 6_CAPTCHA_DEFERRED | 34 | 1 | 33 | 0 | autoaply_1793710803252_xm97yt |
| OTHER:SERVICE_TEMPORARILY_UNAVAILABLE | 32 | 32 | 0 | 0 | hunt_1794522235083_k0w6zv |
| REPEATED_SECTION_CONTROL | 17 | 17 | 0 | 0 | autoaply_1793777004254_lhnjc1 |
| EXPECTED_SOURCE_OR_ELIGIBILITY | 15 | 13 | 1 | 1 | autoaply_1794947398288_hlw5o3 |
| 8_ZERO_FIELDS_OR_NO_SUBMIT | 5 | 4 | 0 | 1 | autoaply_1793713852679_jzhhyi |
| 7_WIZARD_NEXT_STALLED | 3 | 1 | 0 | 2 | autoaply_1794681941563_mvufh0 |
| OTHER:IN_FLIGHT_REQUESTS_WAIT | 1 | 0 | 0 | 1 | Evidence review first |

## Controlled cases

For each potentially fixable cause below, inspect its saved evidence, perform one submission-disabled browser run, record fields found/filled and the exact blocker, and apply a narrow fix only when reproduced. Stop a case when fixed or when a specific external/missing-fact blocker is established. Preserve artifacts and previous field values.

- **2_STEP_OR_FILL_TIMEOUT**: KKR — Insurance Client Systems - Fast Engineer; job `autoaply_1794783395469_gsk8bj`; [public posting](https://boards.greenhouse.io/stage/jobs/6127332004); checkpoint `state/autoapply/portal-review/applications/67ba06390d3f6b15f873/checkpoint.json`. Recorded filled fields: 32.
- **5_AUTH_OR_LOGIN_BLOCKER**: Jade Global — SAP Full Stack Developer; job `hunt_1794522136286_iz5r55`; [public posting](https://jadeglobal.wd5.myworkdayjobs.com/en-US/jade_careers/job/Pune-Maharashtra/SAP-Full-Stack-Developer_R-106569); checkpoint `state/autoapply/portal-review/applications/5e66a431467bbaa3ed2a/checkpoint.json`. Recorded filled fields: 0.
- **3_FORM_VALIDATION_ERROR**: Amgen — Data Engineer; job `autoaply_1794861349338_i4m5sr`; [public posting](https://amgen.wd1.myworkdayjobs.com/en-US/careers/job/India---Hyderabad/Associate-Data-Engineer_R-249344); checkpoint `state/autoapply/portal-review/applications/6cba9c5774230b337109/checkpoint.json`. Recorded filled fields: 36.
- **4_BROWSER_OP_TIMEOUT**: Amazon — Data Engineer I, DSP Analytics; job `autoaply_1794743625845_ig5o4i`; [public posting](https://www.amazon.jobs/en/jobs/10601582/data-engineer-i-dsp-analytics); checkpoint `state/autoapply/portal-review/applications/b49649d0e4d5c5e9c380/checkpoint.json`. Recorded filled fields: 1.
- **6_CAPTCHA_DEFERRED**: Neuron 7 — Frontend Engineer; job `autoaply_1793710803252_xm97yt`; [public posting](https://jobs.lever.co/neuron7/1f8eb6df-042e-46ea-a687-9be7ba074028/apply); checkpoint `state/autoapply/portal-review/applications/45afc71905b663ac715c/checkpoint.json`. Recorded filled fields: 9.
- **OTHER:SERVICE_TEMPORARILY_UNAVAILABLE**: tiaa — Associate - Nuveen Data Quality; job `hunt_1794522235083_k0w6zv`; [public posting](https://tiaa.wd1.myworkdayjobs.com/en-US/Search/job/Pune-IND/Associate---Nuveen-Data-Quality_R260700031-1); checkpoint `state/autoapply/portal-review/applications/4852bcdb34bdc5829638/checkpoint.json`. Recorded filled fields: 0.
- **REPEATED_SECTION_CONTROL**: franklintempleton — Associate Software Engineer; job `autoaply_1793777004254_lhnjc1`; [public posting](https://franklintempleton.wd5.myworkdayjobs.com/en-US/Primary-External-1/job/Hyderabad-Telangana-India/Associate-Software-Engineer_869267); checkpoint `state/autoapply/portal-review/applications/7e243c99ceb052f0c5c1/checkpoint.json`. Recorded filled fields: 17.
- **8_ZERO_FIELDS_OR_NO_SUBMIT**: Mactores — AWS DevOps Engineer (Associate); job `autoaply_1793713852679_jzhhyi`; [public posting](https://jobs.lever.co/mactores/35e29122-3a7a-4851-a1f2-09e06457641d/apply); checkpoint `state/autoapply/portal-review/applications/ff4745aa919163d85dff/checkpoint.json`. Recorded filled fields: 6.
- **7_WIZARD_NEXT_STALLED**: YallaPlay — Mobile Games QA; job `autoaply_1794681941563_mvufh0`; [public posting](https://yallaplay.breezy.hr/p/0db094911afc-mobile-games-qa/apply); checkpoint `state/autoapply/portal-review/applications/018c0ed31af6ea25bb7e/checkpoint.json`. Recorded filled fields: 7.

## Limits and exclusions

- Closed/ineligible postings require source/fit verification, not forced filling.
- Receipt-only rows must be reconciled without another Submit; missing/untrusted checkpoints need evidence review before any application navigation.
- CAPTCHA and absent profile facts may require external input; record the exact blocker rather than fabricate answers or weaken verification.
- Authentication cases may contain earlier credential attempts; preserve their durable guards. A dry run disables application submission, not the need to inspect account state.

Full sanitized per-row coverage and machine-readable representatives: `out/failure-inventory-20261120.json`. Bucket counts sum to 1165; snapshot total is 1165.
