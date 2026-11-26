# EDIT2 launcher: preflight -> first-run setup -> start -> health-check -> open browser.
. (Join-Path $PSScriptRoot 'common.ps1')

Write-Host "EDIT2 - starting up" -ForegroundColor White
Write-Host "Root: $Root"

# ---- already running? ----
$existing = Get-ServerPid
if ($existing) {
  Write-Ok "EDIT2 is already running (pid $existing) at $BaseUrl"
  Start-Process $BaseUrl
  exit 0
}

# ---- preflight ----
Write-Head 'Preflight checks'
$fatal = $false

# Node
try {
  $nodeV = (node --version).TrimStart('v')
  $major = [int]($nodeV.Split('.')[0])
  if ($major -ge 20) { Write-Ok "Node $nodeV" } else { Write-Bad "Node $nodeV (need >= 20)"; $fatal = $true }
} catch { Write-Bad 'Node.js not found on PATH'; $fatal = $true }

# ffmpeg / ffprobe
foreach ($bin in 'ffmpeg','ffprobe') {
  $g = Get-Command $bin -ErrorAction SilentlyContinue
  if ($g) { Write-Ok "$bin ($($g.Source))" } else { Write-Bad "$bin not found on PATH (install FFmpeg or set FFMPEG_PATH/FFPROBE_PATH)"; $fatal = $true }
}

# Claude CLI (non-fatal: the manual editor works without it; AI features need it)
$claude = Test-ClaudeCli
if ($claude.Found) { Write-Ok "Claude Code CLI $($claude.Version) ($($claude.Path))" }
else { Write-Warn2 "Claude Code CLI not found - AI Production features will be unavailable. $($claude.Detail)" }

# Port
if (Test-PortBusy $ApiPort) {
  Write-Bad "Port $ApiPort is already in use. Stop the other process or set PORT to a free port, then retry."
  $fatal = $true
} else { Write-Ok "Port $ApiPort is free" }

if ($fatal) { Write-Host ""; Write-Bad 'Preflight failed. Fix the items above and run START_EDIT2.bat again.'; exit 1 }

# ---- first-run setup ----
Write-Head 'First-run setup'
New-Item -ItemType Directory -Force -Path $DataDir, $LogDir | Out-Null
Write-Ok "Data dir: $DataDir"
Write-Ok "Log dir:  $LogDir"

if (-not (Test-Path (Join-Path $Root 'node_modules'))) {
  Write-Warn2 'Dependencies missing - running npm install (one-time, may take a few minutes)...'
  Push-Location $Root; try { & npm install } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { Write-Bad 'npm install failed. See output above.'; exit 1 }
}
Write-Ok 'Dependencies installed'

if (-not (Test-Path $WebDist)) {
  Write-Warn2 'Web UI not built - running npm run build (one-time)...'
  Push-Location $Root; try { & npm run build } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { Write-Bad 'Web build failed. See output above.'; exit 1 }
}
Write-Ok 'Web UI built'

# ---- start server (API + inline worker + built UI on one port) ----
Write-Head 'Starting server'
$serverLog = Join-Path $LogDir 'server.log'
"[{0}] starting EDIT2 on {1}" -f (Get-Date -Format s), $BaseUrl | Out-File -FilePath $serverLog -Encoding utf8
$env:PORT = "$ApiPort"; $env:HOST = $ApiHost
# Run `npm start` (= tsx apps/server/src/main.ts) hidden, logging to logs\server.log.
$proc = Start-Process -FilePath 'cmd.exe' `
  -ArgumentList '/c', "npm start >> `"$serverLog`" 2>&1" `
  -WorkingDirectory $Root -WindowStyle Hidden -PassThru
$proc.Id | Out-File -FilePath $PidFile -Encoding ascii
Write-Ok "Launched (pid $($proc.Id)); logs -> $serverLog"

# ---- health check (first PGlite boot can take ~60s) ----
Write-Head 'Waiting for health'
$deadline = (Get-Date).AddSeconds(120)
$ready = $false
while ((Get-Date) -lt $deadline) {
  if (-not (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue)) {
    Write-Bad "Server process exited early. Last log lines:"; Get-Content $serverLog -Tail 20 | ForEach-Object { Write-Host "    $_" }; exit 1
  }
  $h = Get-HealthJson
  if ($h -and $h.ok) { $ready = $true; break }
  Start-Sleep -Milliseconds 1500
}

if (-not $ready) {
  Write-Bad "Server did not become healthy within 120s. Last log lines:"; Get-Content $serverLog -Tail 20 | ForEach-Object { Write-Host "    $_" }
  Write-Warn2 "It may still be initializing the database on first run - check EDIT2_STATUS.bat shortly."
  exit 1
}

$h = Get-HealthJson
# npm -> node can re-parent, so record the PID that actually owns the port (the real server).
try {
  $owner = (Get-NetTCPConnection -State Listen -LocalPort $ApiPort -ErrorAction Stop | Select-Object -First 1).OwningProcess
  if ($owner) { "$owner" | Out-File -FilePath $PidFile -Encoding ascii }
} catch {}
Write-Ok "Healthy. db=$($h.db) worker=$($h.worker)"
if ($h.providers.claude.available) { Write-Ok "Claude Code: available ($($h.providers.claude.reason))" }
else { Write-Warn2 "Claude Code: $($h.providers.claude.reason)" }

Write-Head 'Ready'
Write-Host "  EDIT2 is running at $BaseUrl" -ForegroundColor Green
Start-Process $BaseUrl
Write-Host ""
Write-Host "  Stop it with STOP_EDIT2.bat   |   Check it with EDIT2_STATUS.bat"
