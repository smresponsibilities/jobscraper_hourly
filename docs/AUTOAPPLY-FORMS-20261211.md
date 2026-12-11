## Wave-27 additions (2026-12-11, from the smartsheet/sporty runs)
- The full conversion stack for the "hard" react-embed row: (1) scrollBehavior fix, (2) real-click the
  control, (3) keydown-type, (4) scan the option, (5) IF the option rect is offscreen (menus open
  upward/downward outside the viewport): scroll it into view with the same auto-behavior trick, THEN
  real-mouse the option. Smartsheet (22 success) = the canonical walk-through.
- Name vs ID traps: sporty fields are ID-keyed (probe name||id fallback) - fill by id. The
  Q-labelled selects (English/notice/hear-about) are react-selects - never trust a "Yes" next to the
  label; verify via the menu open + real click.
- Hidden-but-real fields to watch: gdpr_demographic_data_consent checkbox (name-based scans miss it
  on smartsheet - click by row coords), the second veteran/gender EEO pair.
- Scan pollution: generic 'li' scans pick up job-description bullets - restrict to select__option
  classes + verify the menu actually opened (options' y inside the viewport).
# AUTOAPPLY-FORMS â€” form-class matrix for the LLM-free autoapply pipeline (2026-12-11)

Source: the 25-wave manual computer-use campaign (481 -> 502 applied; 25+ forms dissected).
Every rule below is deterministic and codeable â€” no LLM needed for ANY of it (vision only for
image captchas).

## 0. Golden rules (apply before anything else)
- Scroll: `document.scrollingElement.style.scrollBehavior='auto'` BEFORE setting scrollTop, or
  the smooth-scroll animation reverts every assignment (this was the #1 hidden blocker).
- React-select commits bind MOUSEDOWN: synthetic `el.click()` sets the display ONLY. Real
  `Input.dispatchMouseEvent` press+release on the option is mandatory for the STATE. (qube/GLG
  proved both paths.)
- Typeahead typing needs KEYDOWN events (per-char `Input.dispatchKeyEvent` with text) â€” plain
  insertText is ignored by jQuery-UI/remix menus. Clear the input first (residue mangles).
- Probe filters must NOT drop width<4 inputs (they are the real typeahead targets) NOR the
  `remix-css-*-requiredInput` holders.
- Never poll: screenshot->OCR->decide; every CDP call capped 12s; batches under 25s.

## 1. Form classes (detectable via Probe 0)
| Class | Signal | Fill | Submit |
|---|---|---|---|
| Plain embed (prolific/joblogic family) | ids first_name/country/candidate-location, `.suggestion` menus | native value setter + input/change | text 'Submit application' DOM click; success = /confirmation or thank-you page |
| React-select (select__input/select__option) | `selOpts` in DOM | real-click control -> keydown type -> real-click the option (takyr) | same; verify no 'required' |
| Remix-holder (qube/GLG/quantbox/sporty/IMC) | `remix-css-1a0ro4n-requiredInput` | visible fields take values; HOLDERS refuse native sets | SILENT re-render = Submit-Noop (open item: find the holder commit) |
| Shared-menu ghost (IMC/GLG country) | one suggestion DOM feeds many rows | click the row's width<4 input explicitly (row-index, not id) | - |
| Squished typeahead (IMC location) | width 2-4px inputs | taky with the FULL option text | - |
| Verification gate (DiDi/cognite/GLG) | 'A verification code was sent to...' | form may be 100%; gate = email code (IMAP restore) | - |
| Dead slug | /apply redirects to tenant home | skip after URL probe | - |
| Application-limit | ashby 'This job has application limits' | skip, cap may reset | - |
| Honesty-wall | cert-only options (Norima PC/BC/CC) | park, never fake | - |

## 2. Per-ATS checklist (no LLM)
- greenhouse: identity id-keyed; country/location typeaheads via taky 'India +91'/'Bengaluru, Karnataka, India'; salary as LOCALE numbers; GDPR-referral selects via their EXACT option texts ('Listing on a Job Board' etc.); education select rows (school--0/degree--0/discipline--0) via taky; months = INPUTs expecting '8' (but their required-flag is holder-bound â€” open item).
- lever: identity by name attrs; location #location-input type + 2.5s wait + .dropdown-location click; cards answered from the answer bank by label-fuzzy; submits #btn-submit or text; success = /thanks redirect; already-received = duplicate class.
- breezy: identity cName/cEmail/cPhoneNumber + #fullAddress; radios commit via input.click()+change; YES to notice-period 'Yes' then N/A fields; gender radio required on some; resume must finish uploading; success = /apply/submitted.
- ashby: _systemfield_* identity + resume id; uuid-name questions by label-block text; radios SHARE one name (index by question order); yn = button._option_1svni_32 (data-option); error links = _errorFieldLink (click = no-op); location = Start-typing input + _floatingContainer suggestion; success = in-page 'Success - Your application was successfully submitted.'; limits screen != success.
- workday/smartrecruiters: still camo/DataDome-gated (unchanged).

## 3. The two open items (what the no-LLM pipeline should solve next)
1. REMIX-HOLDER COMMIT: the remix-css-requiredInput holders refuse value-sets AND the visible-input commit is display-only for them. Candidates already proven elsewhere: real-mouse mousedown (taky) on the CONTROL then the OPTION; if that fails, the holders' underlying React state needs the raw pointer events on the row.
2. SUBMIT-NOOP: forms that re-render silently after validation (valgenesis/protegrity/qube). Next hypothesis: the submit button's handler checks an unbeknownst async condition; try: real-mouse click on the button (takyr), wait, repeat x3 (bjak needed 3).

## 4. Utilities (scratch/) the pipeline can reuse as-is
cu-cdp-apply.mjs (shot/fields/click/type/key/scroll/ta/taky/takyr/evalf/file/upload),
ocr.ps1 (-Words for coords), captcha-solve.mjs (vision -> tile coords; gemini-3-flash-preview),
lv-scan-all.js, record-manual-confirm.mjs, undo-record.mjs, mark-duplicate.mjs,
gh-base.js/gh-fill-generic.js (label->answer fuzzy), probe-fast/fresh/manual-queue.mjs,
settle-scroll*.js, vision-test/models.mjs.

## Wave-50 addendum (no-LLM matrix): paused-pool + school-Other + ashby cap classes
- PAUSED_POOL ADMISSION MATRIX: a paused_for_review row is driveable iff phase matches
  /^q02_pre_submit/, no submissionAttempted, no receipt, no real dispatchAt. This admitted 22
  previously-audited rows (8 converted). The run-2 "do not requeue" rule is wrapper-scoped.
- SCHOOL "OTHER" ESCAPE: check the school menu for the literal "Other" option BEFORE parking on
  a DB gap - tenants with it: worldquant (has name box), imc (no name box needed), konradgroup.
  Without: astspacemobile, spacexglobal, sonicwall, stage/KKR, digicert, fivetran.
- ASHBY CAP SCREEN: "We couldn't submit your application. You have reached the maximum..." =
  applications-limit (server-side); indistinguishable from a no-op click until OCR - park with
  "cap may reset" note (sarvam case).
- ASHBY RADIO DISCIPLINE: click one group per eval+click pair (fresh coords), then re-read the
  checked flags; OCR-pinned text rows are the ground truth when positions drift.
- BREEZY DUPLICATE GUARD: mark-duplicate refuses paused_for_review rows (leave-alone - they
  carry dispatch evidence by design; transak case).

## Wave-49 addendum (rubrik; third verification gate)
## Wave-43 addendum (vonage / doordash high-volume / northpoint verification gate)
- MANGLE-TEXT OPTIONS: several tenants (vonage, doordash high-volume, northpoint, gersonlehrmangroup)
  render react-select option innerText with corrupted glyphs ('s' -> space) when read inside long
  eval strings, while short driver evals read clean text. NO-LLM RULE: for these tenants, match
  options by INDEX (#N mode in cu-pick-option) or read the option rect via a short eval then
  real-click the coords. Chip readbacks are always clean - trust the chip, not the menu text.
- cu-pick-option #N mode: the index-pick fixes the earlier JSON-stringify bug; '#0' picks the
  first listbox child (verified on eligibility/race/privacy).
- VERIFICATION GATE (northpoint live case): filled+valid form with a DISABLED submit button =
  suspect an email-code gate; enabling the button surfaced "enter the 8-character code sent to
  your email to confirm you're a human". Class rule: check for a Security-code input + flash
  notice before fighting the disabled button; park and let the operator type the code (mailbox
  restore is the unlock).
- DoorDash high-volume template: sentence-options (haven't-worked, unrestricted-rights), EEO
  gender/race selects with "Man"/"Asian - Indian" first options, SMS consent honest No, privacy
  ack Yes, education section optional.

## Wave-42/43 addendum (jibble / gersonlehrmangroup / capco x2 / school-DB parks)
## Wave-42/43 addendum (jibble / gersonlehrmangroup / capco x2 / school-DB parks)
- SCHOOL-DB GAP CLASS: tenant education DBs are inconsistent - sigmoid had full Chitkara; AST /
  SpaceX / SonicWall are US-centric subsets (only IITs/IIITs flagged "Indian"). Preflight rule:
  fetch /v1/boards/<tenant>/education/schools?term=Chitkara&page=1 -> total_count 0 => the row is
  unsubmittable HONESTLY (no option = holder never commits; fabricating an IIT is forbidden) ->
  park. capco has no education section (template win).
- PARK MECHANISM: scratch/parked-manual-rows.txt (idSuffix|reason per line); manual-next-row.mjs
  excludes them - keeps the eligible pool honest without re-probing dead rows.
- CAPCO TEMPLATE (the historical validation re-strike tenant, now twice-converted):
  - Per-question year buckets (0-8yrs overall / 0-2 API); Yes/No for tools (Selenium/Playwright,
    TestComplete -> honest No); Functional+SIT+Regression+UAT -> Yes via SIT=integration testing;
    EMEA-shift readiness -> Yes; hybrid-3-days-WFO -> Yes (profile maxDays 5); preferred-location
    options ONLY Pune/Others -> honest "Others"; F2F-round options are sentences (exact
    "Bangalore (Electronic City / Sarjapura) - Monday to Friday"); join "Immediate"; privacy-ack
    option is exactly "Acknowledge"; UAN-discrepancy -> No; holding-offer -> "No offer in hand";
    job-change reason -> apprenticeship-completed sentence; payroll -> Morgan Stanley.
  - Holder classes on capco: BOTH '-required' and '-requiredInput' variants exist - sweep both.
  - Misfire tells: picker "no-menu" + className=input input__single-line = plain text (setter,
    not picker); a committed chip with unbound holder = native-setter display-only -> re-pick.
- BREEZY note (jibble): honeypot hp_7f2b stays empty; radios via click()+change; resume on hidden
  cResume input via DOM.setFileInputFiles; success = /apply/submitted.
- GLG note: gersonlehrmangroup tenant = full plain embed (legal names, consent "Yes", hear-about
  "Listing on a Job Board" - NOT the blocked 'glg' iframe class).

## Wave-41 addendum (sambanova / sigmoid / netradyne / interviewengineering / astspacemobile)
## Wave-41 addendum (sambanova / sigmoid / netradyne / interviewengineering / astspacemobile)
- REMIX-HOLDER COMMIT IS NOW CLOSED for react-selects: a REAL option click binds the holder and the
  holder element VANISHES from the DOM ("holders: []" == committed). The native setter is display-
  only ALWAYS. Use cu-pick-option.mjs (the whole dance in one call) for every select__input row.
  Uncommitted-holder detection: querySelectorAll('.remix-css-1a0ro4n-requiredInput') + row text.
- MONTH HOLDERS (start-month--0/end-month--0) bind via TRUSTED keydown + Tab: focus+select ->
  Backspace -> key char:8 -> Tab -> holder gone. Native setter does NOT bind (this closed the
  section-2 "months holder-bound open item").
- Remote option lists (country/location/education on remix embeds) resolve SLOWLY: the geocode-proxy
  response is a 200 but the menu mounts after 1.1-3s. Pattern: clear the input (residue mangles the
  fetch), type, wait for the menu; if n=0 on first attempt the SECOND attempt commits
  (connection warm). cu-pick-option's 8x700ms wait loop absorbs this.
- Hidden required checkbox/option groups surface at SUBMIT (validation error reveals them) -
  aria-invalid=true is the tell (Netradyne database-technologies; the SambaNova office preference).
  Answer honestly; on US-only lists a literal "N/A" option usually exists.
- Sentence options: some tenants render full sentences as options ("I am currently in India, and
  have no plans to move.") - open the menu and READ before picking; exact-match required.
- Generic fill misfire classes to re-audit on EVERY form: yes/no react-selects (18+, fluent-english,
  commit-hours, background-check), one-word questions, "Did you know about X", hear-about options
  (options are CATEGORIES: pick "Job Boards", not "LinkedIn").
- Honesty pre-submit: JD location via boards-api.greenhouse.io vs candidate city decides on-site
## Wave-52 additions (2026-12-11, session cont.: +4 conversions quantbox/ABACUS/zetaglobal/IMC at applied=554; 2 PARKS on a NEW wall class)
- REMIX-SUBMIT-WALL CLASS (instawork publications q8692855006 + telnyx language-skills q32774953003): the
  form REFUSES plain-text fields that are DOM-correct. Symptoms, reproducible: field shows the right
  value (set via native setter AND via trusted CDP per-char keydown AND insertText), aria-invalid=false
  after blur, .label--error absent, form.checkValidity() false with the checkbox groups the ONLY
  :invalid (groups are any-of, satisfied). Real-click submit auto-scrolls to the text field, renders
  "This field is required." next to it, fires ZERO network requests (cu-net-inspect verified). JS
  .click() on the submit = no-op. Fields passed on the SAME-window forms elsewhere (salary, notice,
  base-comp) — the wall hits only specific questions (wording demands links/publications content).
  DETERMINISTIC HANDLING FOR THE LLM-FREE PIPELINE: (1) after any text-field edit, submit-prep exactly
  once; (2) watch Network for the POST (cu-net-inspect); (3) POST fired -> receipt watch; NO POST +
  "required." re-render -> classify wall, park with the question id, NEVER record applied; (4) do not
  retry the same row without checking parked-manual-rows.txt.
- DIAL-CODE COUNTRY SELECTS on remix embeds (quantbox/instawork/ABACUS/zetaglobal/IMC): the Country
  field's option list = country+dial ("British Indian Ocean Territory +246", "India +91"). Filter
  'India' then pick #1 (BIOT is #0 — contains 'India' too). Chip +91 readback = India committed.
- #0 IS NOT SAFE ON EEO/SENSITIVE SELECTS: IMC gender "index 0" pick committed FEMALE (option order
  Female first). ALWAYS chip-verify; re-pick with an explicit 'Male'/'Man' filter. Same for any
  identity-option list.
- iti PHONE-COUNTRY (intl-tel-input, inline-dropdown mode): coordinate clicking the flag opens the
  dropdown at a DIFFERENT position (elementFromPoint = the input itself); the ONLY reliable commit is
  `el.iti.setCountry('in')` + native-set the number. element.iti expando exists.
- SCROLLBEHAVIOR note: 'auto' must be set on EVERY tab after EVERY nav (job-boards embeds reset it);
  scroll+measure in one eval still races -> set before all flows.
- MANGLE-PROOF INDEX PICKS: "#N" = listbox child N; works when option innerText renders as
  "Bachelor'  Degree". Chip readback is the ONLY trustworthy commit signal (input stays '' by design).
- EU boards (job-boards.eu.greenhouse.io) = same remix class as job-boards; /embed/job_app dodge works
  (ABACUS redirected the tenant page; dodge -> job-boards.greenhouse.io/embed -> redirect to
## Wave-52b additions (same session cont.: +15 conversions to applied=565; 20+ new parks; pool exhausted at 0 eligible)
- UPLOAD-REMOUNT WALL (new remix build on job-boards.greenhouse.io for particle41/doordash/supplyhouse):
  DOM.setFileInputFiles works at set-time (chip shows the filename + X), but the file input REMOUNTS
  (input[type=file] count drops) and the validator keeps "Resume/CV is required." / cover-letter
  required. Detection: after set, count inputs[type=file] — 0 = the remount happened. DoorDash FIX: set
  the file on the input that SURVIVES (e.g. #cover_letter) — that committed and submitted. particle41
  stayed walled (park). NO-LLM RULE: assert file-input presence after every set; if 0 -> set the
  surviving input, resubmit once; still required -> park, never record.
- SUPPLYHOUSE TEMPLATE (60 fields): education school via "Other" escape, degree "Bachelor's Degree",
  discipline Computer Science, end-year 2026; India/legal Yes; notice #0 "Immediate joiner"; degree
## Wave-53 additions (same session): lever location wall - the SOLUTION PATH (drivetrain-verified)
- THE WALL IS NOT THE KEYUP: CDP `Input.insertText`/`dispatchKeyEvent` (synthetic) don't engage
  lever's location search; the desktop MCP `press_key` (real OS VK) DOES. Verified end-to-end:
  "Bengaluru, Bengaluru Urban, Karnataka, IND" dropdown row rendered with the typed text.
- REQUIRED SEQUENCE (each part proven): (1) `cu-cdp-apply focus <tab>` before ANY MCP call (the MCP
  targets the window's ACTIVE TAB - the #1 silent failure); (2) CDP scroll+real-click #location-input;
  (3) `mcp-type.cjs <city> --chars --element "Current location"` (fresh UIA tree, per-char press_key);
  (4) wait 2-6s for the geocode dropdown (cold proxy: retry once); (5) click the suggestion - prefer
  UIA click_window on the (listitem) node; the "Current location..."-label container = dead zone.
- VALUE-CLEAR TRAP: unselected typed text clears on ANY blur/re-render (hcaptcha frames, native
  validation bubbles, repeat MCP activate). Dismiss bubbles/open dialogs first; re-type after
  interruption; never poll the UIA tree while the dropdown is open (each poll can blur it).
- LEVER HCAPTCHA: engages after a failed submit (2 enclave iframes). Solve order = location ->
  submit -> hcaptcha grid -> captcha-agent chain (GEMINI_API_KEY live in .env; drive the MAIN window
  with --title-hint, not just the HITL popup).
- BREEZY DUPLICATE SCREEN = RECONCILIATION EVIDENCE: "It looks like maybe you've already applied to
  this job?" on a paused AMBIGUOUS_DISPATCH row = employer received the submit (Transak
  autoaply_1795145247512_toje0d converted via reconcile-transak.cjs,
  receipt.source=employer_duplicate_screen_confirmation).
  select = [No, Yes] -> #1 = Yes; SDLC-role honest #3 "independently owned features end to end";
  SQL "Schema design and complex queries, with some tuning"; AI-ship % "30-60%" (honest, AI-tool-heavy
  workflow); complex-project #0 internal-tool; React #1 no-professional-interest-in-growing; SMS No;
  salary-ack Yes; desired-salary plain TEXT; hear-about checkbox group REQUIRED (LinkedIn); cover
  letter REQUIRED (attach resume PDF); resume input remounts like doorDash (cover_letter survives).
- BJAK ASHBY SUBMIT-MYSTERY: SOLVED 2026-12-12 (row converted). The "Missing entry for required field: "
  panel showed EMPTY field names because ashby RESETS its y/n button-pairs (aria-pressed) on every
  failed-submit re-render, and the validator cannot name a group whose state emptied - so the missing
  fields are the y/n groups, not text/checkbox answers. The successful commit = one group at a time:
  fresh coords via _yn-one.js (scrollIntoView block:nearest - NOT center, which collides coords) -> real
  CDP click -> aria-pressed readback -> next group. After a failed submit, re-verify ALL y/n groups
  before resubmitting (they reset silently). Element-dispatch alone does NOT commit; stale-coordinate
  clicks hit the wrong pair member (BUTTON-PAIR INVERSE).
- AI-PROVIDER CHECKBOX PATTERN (ashby): provider options render input[type=checkbox] inside
  div._option_xxx; labels are NOT in closest('label') — walk `cb.parentElement.parentElement.innerText`.
- BUTTON-PAIR INVERSE BUG (ashby): a click at measured coords can hit the OTHER button of the pair
  (toggle off). The ONLY safe ashby y/n commit = element-dispatch (mousedown/mouseup/click on the
  exact button by label lookup) + aria-pressed readback; meaning: real-coordinate clicking pairs is
  unreliable when rows shift after collisions.
- CONVERTED-ROW TABLE this block: quantbox (EU embed, school Other), ABACUS-PS (/embed dodge),
  zetaglobal QA, IMC Java SWE (gender #0=Female caught), icapitalnetwork (Jaipur checkbox required,
  referral conditional "N/A" required), Protegrity ashby (error-panel loop: Email + "What color is the
  sky"=Blue), modulrfinance (exp checkbox groups), Bitwarden (embed dodge, Noida relocation Yes,
  regression years 0), schrdinger (old re-strike tenant now one-shot), xometry (night-shift Yes,
  pronouns he/him), konovo (option-input embed: tabulation-tools checkbox group + Acknowledge-and-
  confirm checkbox at submit), Netskope (cookie banner dismissed + embed dodge beats the 180s timeout),
  particle41-ES (comp-band checkbox groups: desired #3 11-15L, current #2 7-10L), DoorDash Data Eng
  (all template #0 picks + cover_letter upload fix), supplyhouse (60-field marathon above).
  job-boards.../embed/job_app/confirmation on success).
- GENERIC FILL MISFIRE RE-CHECK (this wave): salary-expectation questions matched essay answers
  ("Manual loops that everyone accepts...") on ABACUS/non-compete/gender, and "Are you able to work
  EST" matched the wrong alias. Rule: after gh-fill-generic, grep all inputs for essay-bank phrases
  and question-answer swaps; fix via fieldsel.
- PICKER SUPPLY BUG FIXED: manual-next-row.mjs scanned only the newest 2500 rows (LIMIT) — 41 eligible
  rows were invisible. LIMIT 20000 now. Re-run manual-gate-audit.mjs to see where supply sits
  (retryOver/attempted/blocked buckets).
  answers; conditional "If referred..." fields can still be *required (answer "N/A").
- Multi-selects render chips as .select__multi-value (hear-about on AST) - verify both value classes.

## Wave-33 addendum (quantbox school/discipline)
- The no-option school/discipline fields (curated lists without our entries): takyr finds no option;
  keyboard Enter path also failed; the remix required-holder stays empty. The only green paths
  proven so far: a REAL entry pick (degree Bachelor's Degree worked because the degree list HAS it).
  Forholds: fields WITHOUT the right option = the holder never commits - next idea: submit the form
  with the DISPLAY value set (the display-only + the submit-noop interplay may flip once the rest
  passes). quantbox = the reference case (all else green).
- TAKYR scan fix (implement in the driver): multi-word hints must match startsWith, never contains.

