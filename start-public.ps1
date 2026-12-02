$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$env:AI_ADMIN_EMAIL = ""
$env:CLOUDFLARE_ACCESS_ENABLED = "false"

$nodePath = (Get-Command node -ErrorAction Stop).Source
$cloudflaredPath = Join-Path ${env:ProgramFiles(x86)} "cloudflared\cloudflared.exe"
if (-not (Test-Path -LiteralPath $cloudflaredPath)) {
  throw "cloudflared.exe not found at $cloudflaredPath"
}

$logDirectory = Join-Path $env:LOCALAPPDATA "JapaneseVocabularyApp\logs"
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null

$appListener = Get-NetTCPConnection -LocalPort 4173 -State Listen -ErrorAction SilentlyContinue
if ($appListener) {
  $appStatus = Invoke-RestMethod -Uri "http://127.0.0.1:4173/api/settings" -TimeoutSec 10
  if ($appStatus.canEdit -ne $true) {
    throw "Port 4173 is occupied by a service that is not the expected local app."
  }
  Write-Output "App is already running."
} else {
  Start-Process -FilePath $nodePath -ArgumentList "server.mjs" -WorkingDirectory $PSScriptRoot -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logDirectory "app.log") `
    -RedirectStandardError (Join-Path $logDirectory "app-error.log")
  Write-Output "Started the app."
}

$tunnelProcess = Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" |
  Where-Object { $_.CommandLine -match "tunnel run japanese-vocabulary-app" } |
  Select-Object -First 1
if ($tunnelProcess) {
  Write-Output "Cloudflare Tunnel is already running."
} else {
  Start-Process -FilePath $cloudflaredPath -ArgumentList "tunnel run japanese-vocabulary-app" `
    -WorkingDirectory $PSScriptRoot -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logDirectory "tunnel.log") `
    -RedirectStandardError (Join-Path $logDirectory "tunnel-error.log")
  Write-Output "Started Cloudflare Tunnel."
}

Write-Output "Public URL: https://jpapp.augmentproxy.eu.cc"
Write-Output "Logs: $logDirectory"
