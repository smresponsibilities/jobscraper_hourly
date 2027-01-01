# scripts/open-amazon-shortlist.ps1
# Lists top fresh Amazon India tech roles (SDE/DE/ML/Applied Scientist) from
# out/manual-cu/amazon-india-shortlist.json and optionally opens them in Chrome
# for manual apply under your logged-in Amazon.jobs session.
param(
    [int]$Top = 5,
    [int]$Skip = 0,
    [switch]$ListOnly
)
$ErrorActionPreference = 'Stop'
$Path = 'D:\Jobscraper-next\out\manual-cu\amazon-india-shortlist.json'
if (-not (Test-Path $Path)) {
    Write-Host 'Shortlist missing. Generating now...'
    Push-Location 'D:\Jobscraper-next'
    npx tsx scripts/harvest-amazon-quant.ts --apply-db | Select-Object -Last 30
    Pop-Location
}
$Data = Get-Content $Path -Raw | ConvertFrom-Json
$Slice = @($Data.jobs | Select-Object -Skip $Skip -First $Top)
$Idx = $Skip + 1
foreach ($j in $Slice) {
    Write-Host ("{0}. [score={1} yoe={2}] {3} | {4}" -f $Idx, $j.score, ($(if ($null -ne $j.minYears) { $j.minYears } else { '?' })), $j.title, $j.location)
    Write-Host ("   {0}" -f $j.url)
    if (-not $ListOnly) {
        Start-Process $j.url
        Start-Sleep -Milliseconds 400
    }
    $Idx++
}
