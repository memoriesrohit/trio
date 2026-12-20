# Opens Trio in its own window. Starts Trio in the background first if it isn't running.
# Trio then quits by itself 30 seconds after you close the window (see watch() in server.js).
$url = 'http://127.0.0.1:4317'
function Test-Trio { try { (Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 1).StatusCode -eq 200 } catch { $false } }

if (-not (Test-Trio)) {
  $env:TRIO_APP = '1'
  New-Item -ItemType Directory -Force "$PSScriptRoot\data" | Out-Null
  Start-Process node -ArgumentList 'server.js' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden `
    -RedirectStandardOutput "$PSScriptRoot\data\app.log" -RedirectStandardError "$PSScriptRoot\data\app-errors.log"
  for ($i = 0; $i -lt 50 -and -not (Test-Trio); $i++) { Start-Sleep -Milliseconds 200 }
}

# Edge comes with Windows 11; its app mode gives a window with no tabs or address bar
$edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") |
  Where-Object { Test-Path $_ } | Select-Object -First 1
if ($edge) { Start-Process $edge "--app=$url" } else { Start-Process $url }
