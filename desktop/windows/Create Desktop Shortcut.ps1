$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Resolve-Path (Join-Path $scriptDir "..\..")
$batPath = Join-Path $scriptDir "Kitchen Dashboard.bat"
$desktopDir = [Environment]::GetFolderPath("Desktop")
$shortcutPath = Join-Path $desktopDir "Kitchen Dashboard.lnk"

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $batPath
$shortcut.WorkingDirectory = $rootDir.Path
$shortcut.Description = "Kitchen Dashboard - AI Agent Workflow App"
$shortcut.Save()

Write-Host "Created Desktop shortcut: $shortcutPath"
