# scripts/open-faang-shortlist.ps1
# Opens up to -Top roles from out/manual-cu/faang-quant-manual-shortlist.json
# filtered by -Company (e.g. Google, Microsoft, PhonePe, Quadeye, Millennium, Rippling).
# Never opens Quadeye roles gated on numeric JEE Advanced Rank unless -IncludeJeeGate is set.
param(
    [string]$Company = '',
    [int]$Top = 3,
    [switch]$IncludeJeeGate,
    [switch]$ListOnly
)
$ErrorActionPreference = 'Stop'
$Path = 'D:\Jobscraper-next\out\manual-cu\faang-quant-manual-shortlist.json'
if (-not (Test-Path $Path)) {
    Push-Location 'D:\Jobscraper-next'
    npx tsx scripts/harvest-amazon-quant.ts --add-boards | Select-Object -Last 20
    Pop-Location
}
$Data = Get-Content $Path -Raw | ConvertFrom-Json
$Jobs = @($Data.jobs | Where-Object {
    ($Company -eq '' -or $_.company -match $Company) -and
    ($IncludeJeeGate -or $_.source -notmatch 'jee_gate')
} | Select-Object -First $Top)
$Idx = 1
foreach ($j in $Jobs) {
    Write-Host ("{0}. [{1}] {2} | {3} | {4}" -f $Idx, $j.company, $j.title, $j.location, $j.source)
    Write-Host ("   {0}" -f $j.url)
    if (-not $ListOnly) {
        Start-Process $j.url
        Start-Sleep -Milliseconds 400
    }
    $Idx++
}
