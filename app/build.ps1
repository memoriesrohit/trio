# Builds app\Trio.exe with the C# compiler that ships with Windows. Quit Trio first, or give another -Out.
param([string]$Source = 'Trio.cs', [string]$Out = "$PSScriptRoot\Trio.exe", [string]$Payload)
$ErrorActionPreference = 'Stop'
$more = if ($Payload) { "/resource:$Payload,payload.zip" }
$work = Join-Path ([IO.Path]::GetTempPath()) "trio-build-$PID"
$made = Join-Path $work (Split-Path $Out -Leaf)
New-Item -ItemType Directory -Force $work | Out-Null
try {
  $version = (Get-Content "$PSScriptRoot\..\package.json" -Raw | ConvertFrom-Json).version
  $about = @{ Version = "$version.0"; Product = 'Trio'; Company = 'Rohit Biradar'; Copyright = "Copyright $([char]169) 2026 Rohit Biradar" } # what Windows shows under Properties > Details
  $about.Keys | ForEach-Object { "[assembly: System.Reflection.Assembly$_(`"$($about[$_])`")]" } | Set-Content "$work\version.cs" -Encoding utf8
  & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize `
    "/out:$made" "/win32icon:$PSScriptRoot\..\trio.ico" "/win32manifest:$PSScriptRoot\Trio.manifest" `
    "/r:$PSScriptRoot\Microsoft.Web.WebView2.Core.dll" "/r:$PSScriptRoot\Microsoft.Web.WebView2.WinForms.dll" `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:Microsoft.CSharp.dll $more "$work\version.cs" "$PSScriptRoot\$Source"
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
  # antivirus programs hold a program file for up to a minute after it ran or changed
  for ($i = 0; ; $i++) { try { Copy-Item $made $Out -Force; break } catch { if ($i -eq 90) { throw }; Start-Sleep 1 } }
} finally { Remove-Item -Recurse -Force $work }
