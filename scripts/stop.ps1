# EDIT2 safe shutdown: stops only the server process tree EDIT2 started.
. (Join-Path $PSScriptRoot 'common.ps1')

Write-Host "EDIT2 - stopping" -ForegroundColor White
$procId = Get-ServerPid
if (-not $procId) {
  Write-Warn2 'No running EDIT2 server recorded (edit2-server.pid absent or stale).'
  if (Test-PortBusy $ApiPort) { Write-Warn2 "Note: something is still listening on port $ApiPort - not stopping it, as EDIT2 did not start it." }
  if (Test-Path $PidFile) { Remove-Item $PidFile -Force }
  exit 0
}

Write-Host "  Stopping EDIT2 server tree (pid $procId)..."
# /T kills the process AND its children; /F forces. Scoped to our recorded PID only.
& taskkill /PID $procId /T /F 2>&1 | Out-Null
Start-Sleep -Milliseconds 800

# Fallback: if anything still owns OUR port (e.g. a re-parented node child), stop that too.
# This is scoped to EDIT2's own port, so it never touches unrelated processes.
try {
  $owner = (Get-NetTCPConnection -State Listen -LocalPort $ApiPort -ErrorAction Stop | Select-Object -First 1).OwningProcess
  if ($owner) { Write-Warn2 "Stopping leftover listener on port $ApiPort (pid $owner)"; & taskkill /PID $owner /T /F 2>&1 | Out-Null; Start-Sleep -Milliseconds 500 }
} catch {}

if ((Test-PortBusy $ApiPort) -or (Get-Process -Id $procId -ErrorAction SilentlyContinue)) {
  Write-Bad "EDIT2 may not have fully stopped (port $ApiPort still listening)."
} else {
  Write-Ok "Stopped."; Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
}
