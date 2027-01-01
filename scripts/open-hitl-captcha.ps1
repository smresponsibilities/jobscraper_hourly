# scripts/open-hitl-captcha.ps1
# Sticky daily Human-in-the-Loop CAPTCHA queue helper (target: >= 10 human-completed/day).
# Never solves or bypasses CAPTCHAs; pre-fills safe fields and opens Chrome 9333 for manual solve.
param([switch]$StatusOnly)
$ErrorActionPreference = 'Continue'
Set-Location 'D:\Jobscraper-next'
if ($StatusOnly) {
    node scripts/hitl-captcha-queue.mjs --status
} else {
    node scripts/hitl-captcha-queue.mjs --next
}
