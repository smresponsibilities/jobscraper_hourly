# GH & ATS Local Autofill (Manifest V3)

Zero-dependency Chrome extension for fast manual filling on Greenhouse, Ashby, Lever, SmartRecruiters, and Workday tabs.
- Zero external requests. Zero hardcoded PII. Zero auto-submit.
- Profile stored strictly in `chrome.storage.local` (or import your local `candidate.json`).

## Load in Chrome (3 steps)
1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** -> select `D:\Jobscraper-next\extensions\gh-autofill`

## Use
1. Open any Greenhouse / Ashby / Lever / SR / Workday application tab.
2. Click the extension icon -> **Import candidate.json** once (or fill fields + Save).
3. Click **Fill Current Tab** (or press `Alt+Shift+F`), solve any CAPTCHA manually, review, and click Submit.
