# CHATGPT PROMPT — paste this into ChatGPT (built 2026-12-06)

You are reviewing the captcha-solving subsystem of an autonomous job-application
pipeline that runs unattended on a low-RAM Windows machine (1.5–2GB free). You
have no access to the machine — everything you need is in this prompt. Be
concrete and opinionated; flag anything that will not work in production.

## GOAL
100 receipt-verified job submissions via ATS forms (Greenhouse, Lever, Ashby,
Breezy). The blocker class: Lever forms render an hCaptcha image grid at submit
time ("select all images containing X, then verify"). Those rows park as
`captcha_deferred:visual_grid_unsolved`.

## CURRENT SOLVER CHAIN (in order)
1. Passive token check in the page DOM.
2. Humanized mouse click on the checkbox (5th-order minimum-jerk trajectory).
3. cfsolve — request-based Rust turnstile solver (no browser, no models), gated
   by env var; turnstile only.
4. Local patchright sidecar on 127.0.0.1:8088 — opens the URL, injects the
   turnstile widget, returns a token (TESTED: returns a token on Cloudflare's
   always-pass test sitekey in 15.3s). Turnstile only.
5. CapSolver HTTP API (HCaptchaTaskProxyless) — key optional, not configured.
6. HITL popup + desktop computer-use agent (the active path for hCaptcha grids):
   - The runner opens a VISIBLE Chrome popup (560x760) with the same session
     cookies, pre-fills the form with the main page's values, clicks submit —
     the hCaptcha grid then renders in the popup.
   - A detached Node agent finds that window by title (AUTOAPPLY-HITL), takes
     screenshots via a desktop MCP (Win32 UIA + GDI), sends each screenshot to
     Gemini flash-lite (free tier) with a strict-JSON prompt:
     {"clicks":[{"x":int,"y":int}],"done":boolean} — coordinates are
     window-relative pixels. It clicks them via the MCP, re-screenshots every
     6s, up to 8 rounds, 180s popup budget.
   - When a token appears in the popup DOM (h-captcha-response), the runner
     injects it into the MAIN page's hidden input (with the widget callback)
     and resubmits the main form.

## TONIGHT'S LIVE TEST EVIDENCE (10 captcha-locked jobs retried)
- 0 submissions, 0 agent-clicked solves — but every failure is now diagnosed:
  a) The popup launch was broken for weeks (bundled chromium missing from the
     playwright cache) — fixed to system Chrome; popups now open every time.
  b) The popup originally loaded a BLANK form — the grid never appeared. Fixed:
     the runner now serializes filled fields and the popup pre-fills + submits.
  c) After the popup submits, Lever NAVIGATES to a captcha/verify step — which
     wiped the window-title marker the agent uses to find the window. The agent
     went blind ("no window matching") mid-solve in 8 live engagements. Fixed:
     the popup re-tags its title after every navigation.
  d) Gemini free-tier reliability is the current weak point: during the batch,
     vision calls failed with HTTP 503 and repeated 20s timeouts (now 45s).
     In 15 popup engagements, zero rounds produced clicks>0 — every failure was
     either no-grid-yet, window-lost, or vision-timeout. The vision model has
     never actually been given a visible grid to solve.
- Round screenshots are saved to disk for every round, so misses are
  postmortem-able.

## QUESTIONS (answer these specifically)
1. Solve strategy: for hCaptcha image grids ("select all containing X"),
   is a single screenshot + one-shot coordinate JSON reliable, or should the
   prompt demand per-tile reasoning (grid coordinates, per-tile match, then
   click list)? What prompt structure maximizes click accuracy for a 3x3/4x4
   grid at ~540x680 px viewport with window-relative coordinates?
2. The agent sees the popup through a desktop screenshot (GDI), not an element
   tree. Are there hCaptcha anti-bot tells in how tiles highlight on hover vs
   programmatic clicks we should mimic (mouse movement, dwell, stagger)?
3. Token transfer: hCaptcha tokens generated in the popup's session are
   injected into the main page's form for resubmission. What invalidates that
   (IP binding, single-use, challenge-type mismatch), and how do operators
   handle the resubmit-rechallenge loop when a token is rejected?
4. Free-tier Gemini reliability: with 503s and 20-45s timeouts during load,
   what is the standard mitigation pattern (retry budget, backoff, fallback
   model like gemini-2.0-flash, or a second provider)?
5. We rejected local ONNX (onnxruntime+models ≈ 300-500MB RAM burst) because
   the box has 1.5-2GB free and runs browser lanes concurrently. The 2026
   alternative is small GGUF "pointer" VLMs (CaptchaKraken SunlightV2-0.8B
   q4 ≈ 0.7-1.5GB peak). Given the RAM math, is there any local option under
   ~300MB that genuinely solves image grids in 2026, or is API vision the only
   realistic path on this hardware?
6. Anything in this architecture that will predictably fail at scale (10-50
   captchas/day) that we should fix before trusting it?

## CONSTRAINTS
- No paid services (CapSolver/2captcha keys are not configured).
- No local model hosting while browser lanes run (RAM).
- Fabricating an answer is never acceptable; parking with evidence always is.
- Output: a prioritized fix list with concrete code-level suggestions.

---

## HOW TO USE (for the human)
1. Open ChatGPT (already running).
2. Paste everything above the line.
3. Optionally paste after it: the last ~40 lines of out/captcha-agent.log and
   1-2 screenshots from out/captcha-agent-shots/ (ChatGPT accepts images —
   drag the JPG into the chat). The screenshots show exactly what the vision
   model saw when it failed.
4. Bring the answer back to the Cline session to implement.
