# Adds a Trio shortcut to the Desktop and the Start menu. Run it again if you move this folder.
$shell = New-Object -ComObject WScript.Shell
foreach ($dir in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
  $link = $shell.CreateShortcut("$dir\Trio.lnk")
  $link.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
  $link.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSScriptRoot\launch.ps1`""
  $link.WorkingDirectory = $PSScriptRoot
  $link.IconLocation = "$PSScriptRoot\trio.ico"
  $link.Description = 'Claude, GPT and Gemini in one chat'
  $link.Save()
  Write-Output "Added $dir\Trio.lnk"
}
