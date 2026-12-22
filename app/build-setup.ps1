# Makes dist\TrioSetup.exe: one file with everything Trio needs on a PC, Node.js included. Trio may keep running meanwhile.
# The three agents' own programs are not in it: Trio's Agents screen installs them from their makers.
param([string]$Out = "$PSScriptRoot\..\dist\TrioSetup.exe")
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$work = Join-Path ([IO.Path]::GetTempPath()) "trio-setup-$PID"
$files = "$work\files"
New-Item -ItemType Directory -Force "$files\app", "$files\public", (Split-Path $Out) | Out-Null
function Build { powershell -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\build.ps1" @args; if ($LASTEXITCODE) { throw "Couldn't build: $args" } }
try {
  Build -Out "$files\app\Trio.exe"
  Build -Source Setup.cs -Out "$files\app\Uninstall.exe"
  Copy-Item "$PSScriptRoot\*.dll", "$PSScriptRoot\*-LICENSE.txt" "$files\app"
  Copy-Item "$root\LICENSE" "$files\app\LICENSE.txt"
  Copy-Item "$root\server.js", "$root\lib.js", "$root\package.json", "$root\trio.ico" $files
  Copy-Item "$root\public\index.html" "$files\public"
  Copy-Item (Get-Command node.exe).Source $files
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::CreateFromDirectory($files, "$work\payload.zip", 'Optimal', $false)
  Build -Source Setup.cs -Out $Out -Payload "$work\payload.zip"
  "Made $((Resolve-Path $Out).Path), $([Math]::Round((Get-Item $Out).Length / 1MB)) MB"
} finally { Remove-Item -Recurse -Force $work }
