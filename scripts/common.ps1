# Shared helpers for EDIT2 start/stop/status scripts.
# Dot-sourced by start.ps1 / stop.ps1 / status.ps1.

$ErrorActionPreference = 'Stop'

# Repo root = parent of this scripts\ folder.
$Script:Root    = Split-Path -Parent $PSScriptRoot
$Script:DataDir = Join-Path $Root 'data'
$Script:LogDir  = Join-Path $Root 'logs'
$Script:PidFile = Join-Path $DataDir 'edit2-server.pid'
$Script:WebDist = Join-Path $Root 'apps\web\dist\index.html'

# Network / identity. Override by setting env vars before launching.
$Script:ApiPort  = if ($env:PORT) { [int]$env:PORT } else { 8799 }
$Script:ApiHost  = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$Script:BaseUrl  = "http://$ApiHost`:$ApiPort"
$Script:HealthUrl = "$BaseUrl/api/health"

# Before the first account exists, the server writes a one-time setup code; the browser opens with it so the
# person at this machine creates the administrator account.
function Get-OpenUrl {
  $setup = Join-Path $DataDir 'setup-code.txt'
  if (Test-Path $setup) { return "$BaseUrl/?setup=$((Get-Content $setup -Raw).Trim())" }
  return $BaseUrl
}

function Write-Head($t) { Write-Host ""; Write-Host "== $t ==" -ForegroundColor Cyan }
function Write-Ok($t)   { Write-Host "  [ OK ] $t" -ForegroundColor Green }
function Write-Warn2($t){ Write-Host "  [WARN] $t" -ForegroundColor Yellow }
function Write-Bad($t)  { Write-Host "  [FAIL] $t" -ForegroundColor Red }

function Test-PortBusy([int]$port) {
  try { $null = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop; return $true }
  catch { return $false }
}

function Get-ServerPid {
  if (-not (Test-Path $PidFile)) { return $null }
  $raw = (Get-Content $PidFile -Raw).Trim()
  if ($raw -match '^\d+$') {
    $procId = [int]$raw
    if (Get-Process -Id $procId -ErrorAction SilentlyContinue) { return $procId }
  }
  return $null
}

function Get-HealthJson {
  try {
    $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
    return ($r.Content | ConvertFrom-Json)
  } catch { return $null }
}

# Returns a hashtable about the claude CLI: Found, Version, Path, Authenticated, Detail.
function Test-ClaudeCli([switch]$RunTask) {
  $result = @{ Found = $false; Version = $null; Path = $null; Authenticated = $false; Detail = '' }
  $cmd = $null
  if ($env:CLAUDE_CLI_PATH -and (Test-Path $env:CLAUDE_CLI_PATH)) { $cmd = $env:CLAUDE_CLI_PATH }
  else { $g = Get-Command claude -ErrorAction SilentlyContinue; if ($g) { $cmd = $g.Source } }
  if (-not $cmd) { $result.Detail = 'claude not found on PATH (set CLAUDE_CLI_PATH)'; return $result }
  $result.Found = $true; $result.Path = $cmd
  try { $result.Version = (& $cmd --version 2>$null | Select-Object -First 1).Trim() } catch {}
  if ($RunTask) {
    try {
      $env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
      $out = & $cmd -p 'Reply with exactly the word READY and nothing else.' --output-format json 2>$null | ConvertFrom-Json
      if ($out -and -not $out.is_error -and $out.result -match 'READY') {
        $result.Authenticated = $true
        $result.Detail = "subscription auth OK (expires $($out.credential_expires_at))"
      } else { $result.Detail = 'CLI ran but did not pass the controlled task; run `claude` once to sign in' }
    } catch { $result.Detail = "controlled task failed: $($_.Exception.Message)" }
  }
  return $result
}
