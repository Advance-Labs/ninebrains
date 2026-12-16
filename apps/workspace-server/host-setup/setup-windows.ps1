#Requires -Version 5.1
<#
.SYNOPSIS
Keeps a WSL distro running from boot, so the Ninebrains workspace server in it stays reachable.

.DESCRIPTION
Registers one scheduled task that holds a WSL session open. WSL stops a distro that has no open
session, even when systemd services are running in it. Safe to run again.
Guide: docs/zephyr-host.md

.PARAMETER Distro
Name of the distro, as shown by "wsl -l".

.PARAMETER Credential
Run the task with this stored Windows password instead of without one (S4U). Use it only if the
default does not start WSL before anyone signs in.

.PARAMETER DisableSleep
Turn off sleep and hibernation while on AC power. Without it, settings are only reported.

.PARAMETER Uninstall
Remove the task. Sleep settings and the distro are left alone.

.PARAMETER DryRun
Print every change without making it.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[A-Za-z0-9._-]+$')]
  [string]$Distro,
  [pscredential]$Credential,
  [switch]$DisableSleep,
  [switch]$Uninstall,
  [switch]$DryRun
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$taskName = "Ninebrains WSL keep-alive ($Distro)"
$description = 'Keeps the WSL distro that hosts the Ninebrains workspace server running. v1'
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
$arguments = "-d $Distro --exec sleep infinity"

function Invoke-Change([string]$Description, [scriptblock]$Action) {
  if ($DryRun) {
    Write-Output "would: $Description"
  } else {
    Write-Output "+ $Description"
    & $Action
  }
}

function Test-Administrator {
  $identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  return $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-KeepAliveTask {
  return Get-ScheduledTask -TaskPath '\' -ErrorAction SilentlyContinue |
    Where-Object { $_.TaskName -eq $taskName }
}

# powercfg prints localized labels, so read the last two hex values: AC, then battery.
function Get-SleepSeconds([string]$Setting) {
  $values = @(powercfg.exe /query SCHEME_CURRENT SUB_SLEEP $Setting |
    Select-String -Pattern ':\s*0x([0-9a-fA-F]{8})\s*$' |
    ForEach-Object { [Convert]::ToUInt32($_.Matches[0].Groups[1].Value, 16) })
  if ($values.Count -lt 2) { return $null }
  return $values[$values.Count - 2]
}

function Format-Timeout($Seconds) {
  if ($null -eq $Seconds) { return 'not available on this PC' }
  if ($Seconds -eq 0) { return 'never' }
  return "after $([math]::Round($Seconds / 60)) minutes"
}

if (-not (Test-Administrator)) {
  if (-not $DryRun) { throw 'Run this from an elevated PowerShell (Run as administrator).' }
  Write-Warning 'Not elevated. Fine for a dry run; the real run needs an administrator.'
}

$task = Get-KeepAliveTask

if ($Uninstall) {
  if ($null -eq $task) {
    Write-Output "Task '$taskName' is not registered."
  } else {
    Invoke-Change "stop and remove the task '$taskName'" {
      Stop-ScheduledTask -InputObject $task
      Unregister-ScheduledTask -InputObject $task -Confirm:$false
    }
  }
  Write-Output 'Sleep settings and the distro were left alone.'
  return
}

# Distros belong to one Windows user, so the task must run as that user.
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$shortUserId = $userId.Split('\')[-1]
$env:WSL_UTF8 = '1'
$distros = @(& $wsl --list --quiet | ForEach-Object { $_.Trim([char]0, ' ', "`r") } | Where-Object { $_ })
if ($distros -notcontains $Distro) {
  throw "$userId has no WSL distro named '$Distro'. Found: $($distros -join ', '). Elevate as the user that installed it."
}

$logonType = 'S4U'
if ($Credential) {
  if ($Credential.UserName -ne $userId -and $Credential.UserName -ne $shortUserId) {
    throw "The credential must be for $userId, the owner of the distro."
  }
  $logonType = 'Password'
}

$current = $false
if ($null -ne $task -and @($task.Actions).Count -eq 1) {
  $current = $task.Actions[0].Execute -eq $wsl -and
    $task.Actions[0].Arguments -eq $arguments -and
    $task.Description -eq $description -and
    "$($task.Principal.LogonType)" -eq $logonType -and
    "$($task.Settings.Enabled)" -eq 'True' -and
    ($task.Principal.UserId -eq $userId -or $task.Principal.UserId -eq $shortUserId)
}

if ($current) {
  Write-Output "Task '$taskName' is already registered."
} else {
  Invoke-Change "register the task '$taskName' as $userId ($logonType), at startup: $wsl $arguments" {
    $registration = @{
      TaskName    = $taskName
      Description = $description
      Action      = New-ScheduledTaskAction -Execute $wsl -Argument $arguments
      # The repeating trigger brings WSL back after "wsl --shutdown" or a crash. IgnoreNew makes it
      # a no-op while the first instance runs.
      Trigger     = @(
        (New-ScheduledTaskTrigger -AtStartup),
        (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5))
      )
      Settings    = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
      Force       = $true
    }
    if ($Credential) {
      $registration.User = $userId
      $registration.Password = $Credential.GetNetworkCredential().Password
    } else {
      $registration.Principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType S4U
    }
    Register-ScheduledTask @registration | Out-Null
  }
}

if ($null -eq $task -or "$($task.State)" -ne 'Running' -or -not $current) {
  Invoke-Change "start the task '$taskName'" { Start-ScheduledTask -TaskName $taskName }
}

$sleep = Get-SleepSeconds 'STANDBYIDLE'
$hibernate = Get-SleepSeconds 'HIBERNATEIDLE'
Write-Output "Sleep on AC power:     $(Format-Timeout $sleep)"
Write-Output "Hibernate on AC power: $(Format-Timeout $hibernate)"
$settings = @(
  @{ Name = 'standby-timeout-ac'; Seconds = $sleep },
  @{ Name = 'hibernate-timeout-ac'; Seconds = $hibernate }
)
foreach ($setting in $settings) {
  if ($null -eq $setting.Seconds -or $setting.Seconds -eq 0) { continue }
  $minutes = [math]::Round($setting.Seconds / 60)
  if ($DisableSleep) {
    Invoke-Change "powercfg /change $($setting.Name) 0   (undo: powercfg /change $($setting.Name) $minutes)" {
      powercfg.exe /change $setting.Name 0
      if ($LASTEXITCODE -ne 0) { throw "powercfg failed with exit code $LASTEXITCODE" }
    }
  } else {
    Write-Warning "Sessions pause while this PC sleeps. Run again with -DisableSleep to turn off $($setting.Name)."
  }
}

if ($DryRun) { Write-Output 'Dry run: nothing was changed.' }
