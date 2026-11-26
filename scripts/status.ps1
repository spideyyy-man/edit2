# EDIT2 status: frontend/backend, DB, ffmpeg, Claude CLI + auth, storage, ports.
. (Join-Path $PSScriptRoot 'common.ps1')

Write-Host "EDIT2 - status" -ForegroundColor White

Write-Head 'Process & ports'
$procId = Get-ServerPid
if ($procId) { Write-Ok "Server process running (pid $procId)" } else { Write-Warn2 'Server process not running (no live PID recorded)' }
if (Test-PortBusy $ApiPort) { Write-Ok "Port $ApiPort listening" } else { Write-Warn2 "Port $ApiPort not listening" }

Write-Head 'Backend / frontend / database'
$h = Get-HealthJson
if ($h -and $h.ok) {
  Write-Ok "Backend API healthy at $BaseUrl"
  Write-Ok "Database: $($h.db)"
  Write-Ok "Inline worker: $($h.worker)"
  if (Test-Path $WebDist) { Write-Ok "Frontend built and served at $BaseUrl" } else { Write-Warn2 'Frontend bundle not found (run START to build)' }
} else {
  Write-Warn2 "Backend not responding at $HealthUrl"
}

Write-Head 'Media tooling'
foreach ($bin in 'ffmpeg','ffprobe') {
  $g = Get-Command $bin -ErrorAction SilentlyContinue
  if ($g) { Write-Ok "${bin}: $($g.Source)" } else { Write-Bad "${bin}: not found" }
}

Write-Head 'Claude Code (local AI engine)'
$claude = Test-ClaudeCli -RunTask
if (-not $claude.Found) { Write-Bad "Not found: $($claude.Detail)" }
elseif ($claude.Authenticated) { Write-Ok "v$($claude.Version) authenticated - $($claude.Detail)" }
else { Write-Warn2 "v$($claude.Version) found but not verified - $($claude.Detail)" }

Write-Head 'Storage'
$storage = Join-Path $DataDir 'storage'
if (Test-Path $storage) {
  $sz = (Get-ChildItem $storage -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
  Write-Ok ("Local storage at {0} ({1:N1} MB)" -f $storage, (($sz)/1MB))
} else { Write-Warn2 "Storage dir not created yet ($storage)" }

Write-Host ""
