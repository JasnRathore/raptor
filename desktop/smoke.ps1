$env:RAPTOR_HOME = Join-Path $env:TEMP ("fc-smoke-" + [guid]::NewGuid())
$env:RAPTOR_NOTIFY = "off"
$app = Start-Process -PassThru "$PSScriptRoot\src-tauri\target\debug\raptor-desktop.exe"
Start-Sleep 10
$kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id) AND Name='node.exe'")
"app running: $(-not $app.HasExited); bridge children: $($kids.Count)"
Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
Start-Sleep 3
Remove-Item -Recurse -Force $env:RAPTOR_HOME -ErrorAction SilentlyContinue
