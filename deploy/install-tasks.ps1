# Registers two Windows scheduled tasks that start the server and the bridge at boot, restart them if they crash,
# and keep them running without anyone being logged in. Run from an ADMINISTRATOR PowerShell:
#   powershell -ExecutionPolicy Bypass -File deploy\install-tasks.ps1            (install)
#   powershell -ExecutionPolicy Bypass -File deploy\install-tasks.ps1 -Uninstall (remove)
# Nothing here is run automatically. It changes system settings, so read it first.
param([switch]$Uninstall)

$names = @{ server = 'Sahayogi Server'; bridge = 'Sahayogi Bridge' }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($Uninstall) {
  foreach ($n in $names.Values) { Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction SilentlyContinue; "removed: $n" }
  return
}

$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

function Register($name, $script, $delaySeconds) {
  $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$here\$script`""
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $trigger.Delay = "PT${delaySeconds}S"   # bridge starts after the server
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  "registered: $name"
}
Register $names.server 'start-server.cmd' 10
Register $names.bridge 'start-bridge.cmd' 40
"Start them now with:  Start-ScheduledTask -TaskName 'Sahayogi Server'; Start-ScheduledTask -TaskName 'Sahayogi Bridge'"
