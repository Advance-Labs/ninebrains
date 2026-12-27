#Requires -Version 5.1
<#
.SYNOPSIS
Creates the nb-host VirtualBox VM on Windows from a built Ninebrains host image.

.DESCRIPTION
Copies both disks and the seed ISO into the VM folder, creates the VM, shares a backup folder, adds
one SSH forward on the loopback address and registers a task that starts the VM at Windows startup.
Power settings are reported and never changed. Safe to run again: existing disks are never replaced.
Guide: apps/workspace-server/docs/host-image.md

.PARAMETER ImageDir
Folder with build.sh's output: nb-host-<ver>.vdi, nb-host-state-<ver>.vdi, seed.iso and SHA256SUMS.
Needed for the first install only. The files there are not modified.

.PARAMETER VmRoot
VirtualBox machine folder. The VM goes in <VmRoot>\nb-host.

.PARAMETER BackupDir
Host folder shared with the VM as "nb-backups". Default: <VmRoot>\nb-host-backups.

.PARAMETER DetachSeed
Run once, after the first boot has finished: ejects the seed ISO and deletes the VM's copy.

.PARAMETER Uninstall
Remove the startup task and the VM. The disks and backups are kept.

.PARAMETER DryRun
Print every change without making it.
#>
[CmdletBinding()]
param(
  [string]$ImageDir,
  [string]$VmRoot = 'C:\VMs',
  [string]$BackupDir,
  [ValidateRange(2048, 65536)][int]$MemoryMB = 10240,
  [ValidateRange(1, 100)][int]$CpuExecutionCap = 80,
  [string]$VBoxManage = 'C:\Program Files\Oracle\VirtualBox\VBoxManage.exe',
  [ValidateRange(0, 3600)][int]$ShutdownTimeoutSec = 120,
  [switch]$DetachSeed,
  [switch]$Uninstall,
  [switch]$DryRun
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$vm = 'nb-host'
$sshPort = 2228
$shareName = 'nb-backups'
$taskName = 'Start nb-host VM'
$taskArguments = "startvm `"$vm`" --type headless"
# SATA ports. The system disk is attached last, so its presence means the media are complete.
$systemPort = 0
$statePort = 1
$seedPort = 2
$vmDir = Join-Path $VmRoot $vm
if (-not $BackupDir) { $BackupDir = Join-Path $VmRoot "$vm-backups" }

function Invoke-VBox([string[]]$Arguments) {
  & $VBoxManage @Arguments
  if ($LASTEXITCODE -ne 0) { throw "VBoxManage $($Arguments -join ' ') failed with exit code $LASTEXITCODE" }
}

function Invoke-Change([string]$Description, [scriptblock]$Action) {
  if ($DryRun) {
    Write-Output "would: $Description"
  } else {
    Write-Output "+ $Description"
    & $Action
  }
}

function Set-Vm([string[]]$Arguments) {
  Invoke-Change "VBoxManage $($Arguments -join ' ')" { Invoke-VBox $Arguments | Out-Null }
}

function Get-MachineNames {
  @(Invoke-VBox @('list', 'vms')) | ForEach-Object { if ($_ -match '^"(.+)" \{') { $Matches[1] } }
}

# "showvminfo --machinereadable" as a hashtable, or $null when the VM is not registered.
function Get-MachineInfo([string]$Name) {
  if (@(Get-MachineNames) -notcontains $Name) { return $null }
  $info = @{}
  foreach ($line in @(Invoke-VBox @('showvminfo', $Name, '--machinereadable'))) {
    if ($line -match '^"?([^"=]+)"?="?(.*?)"?$') { $info[$Matches[1]] = $Matches[2] }
  }
  return $info
}

function Get-Value($Info, [string]$Key) {
  if ($null -ne $Info -and $Info.ContainsKey($Key)) { return $Info[$Key] }
  return $null
}

function Get-Medium($Info, [int]$Port) {
  $medium = Get-Value $Info "SATA-$Port-0"
  if ($medium -eq 'none') { return $null }
  return $medium
}

# Each forwarding rule is "name,tcp,hostip,hostport,guestip,guestport".
function Get-Forwards($Info) {
  if ($null -eq $Info) { return }
  foreach ($key in @($Info.Keys)) {
    if ($key -like 'Forwarding(*)') {
      $fields = $Info[$key].Split(',')
      @{ Name = $fields[0]; HostPort = $fields[3] }
    }
  }
}

function Test-Running($Info) {
  return @($null, 'poweroff', 'aborted') -notcontains (Get-Value $Info 'VMState')
}

function Get-StartTask {
  return Get-ScheduledTask -TaskPath '\' -ErrorAction SilentlyContinue |
    Where-Object { $_.TaskName -eq $taskName }
}

# The source image in ImageDir that matches a pattern, checked against SHA256SUMS.
function Get-ImageFile([string]$Pattern) {
  if (-not $ImageDir) { throw "The first install needs -ImageDir, the folder with build.sh's output." }
  $files = @(Get-ChildItem -Path $ImageDir -File | Where-Object { $_.Name -match $Pattern })
  if ($files.Count -ne 1) { throw "Expected one file matching '$Pattern' in $ImageDir, found $($files.Count)." }
  $file = $files[0]
  $expected = Get-Content -Path (Join-Path $ImageDir 'SHA256SUMS') |
    ForEach-Object { if ($_ -match '^([0-9a-fA-F]{64})\s+\*?(.+)$' -and $Matches[2] -eq $file.Name) { $Matches[1] } }
  if (-not $expected -or $expected -ne (Get-FileHash -Path $file.FullName -Algorithm SHA256).Hash) {
    throw "$($file.Name) does not match its SHA-256 in SHA256SUMS."
  }
  return $file.FullName
}

# A disk already in the VM folder holds live data and is used as it is. Otherwise, the image to copy.
function Resolve-Disk([string]$Pattern) {
  $existing = @()
  if (Test-Path $vmDir) { $existing = @(Get-ChildItem -Path $vmDir -File | Where-Object { $_.Name -match $Pattern }) }
  if ($existing.Count -gt 1) { throw "More than one disk matching '$Pattern' in $vmDir. Keep one." }
  if ($existing.Count -eq 1) { return @{ Path = $existing[0].FullName; Source = $null } }
  $source = Get-ImageFile $Pattern
  return @{ Path = Join-Path $vmDir (Split-Path $source -Leaf); Source = $source }
}

# The VM folder holds disk images and the backup folder holds their contents, so only this user,
# Administrators and SYSTEM may reach them. Only a folder created here has its permissions changed:
# an existing one may be a drive root or a home folder, so it is checked and refused instead.
function Get-TrustedSids {
  $user = (@(whoami /user /fo csv /nh) -join '') -replace '^.*,"(S-[0-9-]+)"\s*$', '$1'
  if ($user -notlike 'S-1-*') { throw 'Could not read the SID of the current user from "whoami /user".' }
  return @($user, 'S-1-5-32-544', 'S-1-5-18')
}

function Assert-Private([string]$Path) {
  if ($env:OS -ne 'Windows_NT') { return }
  $trusted = Get-TrustedSids
  $acl = Get-Acl -LiteralPath $Path
  $sidType = [Security.Principal.SecurityIdentifier]
  $owner = $acl.GetOwner($sidType).Value
  if ($trusted -notcontains $owner) {
    throw "$Path is owned by $owner, not by you, Administrators or SYSTEM. Check what is in it, then delete it or fix its owner."
  }
  $others = @($acl.GetAccessRules($true, $true, $sidType) |
    Where-Object { "$($_.AccessControlType)" -eq 'Allow' -and $trusted -notcontains $_.IdentityReference.Value } |
    ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique)
  if ($others.Count) {
    $grants = ($trusted | ForEach-Object { "`"*$($_):(OI)(CI)F`"" }) -join ' '
    throw "$Path is open to $($others -join ', '). Use a folder of its own, or check what is in it and run: icacls `"$Path`" /inheritance:r /grant:r $grants (then remove the other entries)."
  }
}

function Protect-Directory([string]$Path) {
  if (Test-Path -LiteralPath $Path) {
    Assert-Private $Path
    return
  }
  Invoke-Change "create $Path for this user, Administrators and SYSTEM only" {
    New-Item -ItemType Directory -Path $Path | Out-Null
    if ($env:OS -ne 'Windows_NT') { return }
    $grants = @(Get-TrustedSids | ForEach-Object { "*$($_):(OI)(CI)F" })
    & icacls.exe $Path /inheritance:r /grant:r @grants | Out-Null
    if ($LASTEXITCODE -ne 0) {
      $code = $LASTEXITCODE
      Remove-Item -LiteralPath $Path
      throw "icacls failed on $Path with exit code $code"
    }
  }
}

# Copy under a temporary name first, so an interrupted copy is never taken for a disk.
function Copy-Image($Disk) {
  if (-not $Disk.Source) { return }
  Invoke-Change "copy $($Disk.Source) to $($Disk.Path)" {
    Copy-Item -Path $Disk.Source -Destination "$($Disk.Path).partial" -Force
    Move-Item -Path "$($Disk.Path).partial" -Destination $Disk.Path -Force
  }
}

# Read only. The installer never changes power or update settings.
function Show-HostSettings {
  foreach ($setting in @(@('Sleep', 'STANDBYIDLE'), @('Hibernate', 'HIBERNATEIDLE'))) {
    # powercfg prints localized labels, so read the last two hex values: AC, then battery.
    $values = @(powercfg.exe /query SCHEME_CURRENT SUB_SLEEP $setting[1] |
      Select-String -Pattern ':\s*0x([0-9a-fA-F]{8})\s*$' |
      ForEach-Object { [Convert]::ToUInt32($_.Matches[0].Groups[1].Value, 16) })
    $text = 'not available on this PC'
    if ($values.Count -ge 2) {
      $seconds = $values[$values.Count - 2]
      $text = 'never'
      if ($seconds -ne 0) {
        $text = "after $([math]::Round($seconds / 60)) minutes"
        Write-Warning "The VM stops answering while this PC sleeps. $($setting[0]) on AC power is on."
      }
    }
    Write-Output "$($setting[0]) on AC power: $text"
  }
  $policy = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' -ErrorAction SilentlyContinue
  $value = 'not set'
  if ($null -ne $policy -and $policy.PSObject.Properties['NoAutoRebootWithLoggedOnUsers']) {
    $value = $policy.NoAutoRebootWithLoggedOnUsers
  }
  Write-Output "NoAutoRebootWithLoggedOnUsers: $value"
}

if ($DetachSeed -and $Uninstall) { throw 'Use -DetachSeed or -Uninstall, not both.' }

# The task needs an administrator. The check does not exist outside Windows, where only tests run.
if ([Environment]::OSVersion.Platform -eq 'Win32NT') {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    if (-not $DryRun) { throw 'Run this from an elevated PowerShell (Run as administrator).' }
    Write-Warning 'Not elevated. Fine for a dry run; the real run needs an administrator.'
  }
}

$info = Get-MachineInfo $vm

if ($DetachSeed) {
  if ($null -eq $info) { throw "No VM named $vm." }
  $medium = Get-Medium $info $seedPort
  if ($medium -and $medium -ne 'emptydrive') {
    # A DVD can be ejected while the VM runs.
    Set-Vm @('storageattach', $vm, '--storagectl', 'SATA', '--device', '0', '--port', "$seedPort",
      '--type', 'dvddrive', '--medium', 'emptydrive', '--forceunmount')
  }
  $seed = Join-Path $vmDir 'seed.iso'
  if (Test-Path $seed) {
    Set-Vm @('closemedium', 'dvd', $seed)
    Invoke-Change "delete $seed" { Remove-Item -Path $seed -Force }
  }
  Write-Output 'The seed.iso in the image folder still holds the one-off Tailscale key. Delete it when you no longer need it.'
  return
}

if ($Uninstall) {
  # A snapshot still references the base disks after they are detached, so "--delete" would take them.
  if ($null -ne $info -and @($info.Keys | Where-Object { $_ -like 'SnapshotName*' }).Count) {
    throw "$vm has snapshots, and removing it would delete its disks. Delete the snapshots in VirtualBox (this merges them), then try again."
  }
  $task = Get-StartTask
  if ($null -ne $task) {
    Invoke-Change "remove the task '$taskName'" { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
  }
  if ($null -ne $info) {
    if (Test-Running $info) {
      Set-Vm @('controlvm', $vm, 'acpipowerbutton')
      if (-not $DryRun) {
        $deadline = (Get-Date).AddSeconds($ShutdownTimeoutSec)
        while (Test-Running (Get-MachineInfo $vm)) {
          if ((Get-Date) -ge $deadline) { throw "$vm is still running. Run 'sudo poweroff' inside it, then try again." }
          Start-Sleep -Seconds 2
        }
      }
    }
    # Detach first: "unregistervm --delete" deletes whatever is still attached.
    foreach ($port in $systemPort, $statePort) {
      if (Get-Medium $info $port) {
        Set-Vm @('storageattach', $vm, '--storagectl', 'SATA', '--device', '0', '--port', "$port", '--medium', 'none')
      }
    }
    Set-Vm @('unregistervm', $vm, '--delete')
  }
  $seed = Join-Path $vmDir 'seed.iso'
  if (Test-Path $seed) { Invoke-Change "delete $seed" { Remove-Item -Path $seed -Force } }
  Write-Output "Disks are kept in $vmDir and backups in $BackupDir. Delete them by hand if you want them gone."
  return
}

# Checks that can fail run before the first change.
foreach ($other in @(Get-MachineNames)) {
  if ($other -eq $vm) { continue }
  if (@(Get-Forwards (Get-MachineInfo $other) | Where-Object { $_.HostPort -eq "$sshPort" }).Count) {
    throw "VM '$other' already forwards host port $sshPort. Power it off and remove that forward first."
  }
}

$running = $null -ne $info -and (Test-Running $info)
if ($running) {
  Write-Warning "$vm is running or saved, so its settings, disks and shared folder were not checked. Shut it down and run again to apply them."
} else {
  $needsMedia = -not (Get-Medium $info $systemPort)
  if ($needsMedia) {
    $system = Resolve-Disk "^$vm-(?!state-).+\.vdi$"
    $state = Resolve-Disk "^$vm-state-.+\.vdi$"
    # A system disk already in the VM folder needs no seed: it booted, or the seed went in before it.
    $seed = $null
    if ($system.Source) { $seed = @{ Path = Join-Path $vmDir 'seed.iso'; Source = Get-ImageFile '^seed\.iso$' } }
  }

  $shares = @()
  if ($null -ne $info) { $shares = @($info.Keys | Where-Object { $_ -like 'SharedFolderName*' } | ForEach-Object { $info[$_] }) }
  $needsShare = $shares -notcontains $shareName

  # Both folders are private before createvm or any copy.
  if (Test-Path -LiteralPath $vmDir) {
    Assert-Private $vmDir
    foreach ($file in @(Get-ChildItem -LiteralPath $vmDir -File | Where-Object { $_.Extension -eq '.vdi' })) {
      Assert-Private $file.FullName
    }
  }
  if ($needsShare -and (Test-Path -LiteralPath $BackupDir)) { Assert-Private $BackupDir }
  Protect-Directory $vmDir
  if ($needsShare) { Protect-Directory $BackupDir }

  if ($null -eq $info) {
    Set-Vm @('createvm', '--name', $vm, '--ostype', 'Ubuntu_64', '--basefolder', $VmRoot, '--register')
  }
  # Ubuntu cloud images expect a serial port; its log also shows a boot that never reached SSH.
  Set-Vm @('modifyvm', $vm, '--memory', "$MemoryMB", '--cpus', '2', '--cpuexecutioncap', "$CpuExecutionCap",
    '--ioapic', 'on', '--rtcuseutc', 'on', '--boot1', 'disk', '--nic1', 'nat',
    '--uart1', '0x3F8', '4', '--uartmode1', 'file', (Join-Path $vmDir 'console.log'))
  foreach ($forward in @(Get-Forwards $info)) {
    Set-Vm @('modifyvm', $vm, '--natpf1', 'delete', $forward.Name)
  }
  Set-Vm @('modifyvm', $vm, '--natpf1', "ssh,tcp,127.0.0.1,$sshPort,,22")

  if ($needsMedia) {
    if ((Get-Value $info 'storagecontrollername0') -ne 'SATA') {
      Set-Vm @('storagectl', $vm, '--name', 'SATA', '--add', 'sata', '--controller', 'IntelAhci', '--portcount', '3')
    }
    $attach = @('storageattach', $vm, '--storagectl', 'SATA', '--device', '0', '--port')
    if ($seed) {
      Copy-Image $seed
      Set-Vm ($attach + @("$seedPort", '--type', 'dvddrive', '--medium', $seed.Path))
    }
    Copy-Image $state
    Set-Vm ($attach + @("$statePort", '--type', 'hdd', '--medium', $state.Path))
    Copy-Image $system
    Set-Vm ($attach + @("$systemPort", '--type', 'hdd', '--medium', $system.Path))
  }

  if ($needsShare) {
    Set-Vm @('sharedfolder', 'add', $vm, '--name', $shareName, '--hostpath', $BackupDir)
  }
}

# VirtualBox VMs belong to one Windows user, so the task runs as whoever ran the installer.
# "whoami", not USERDOMAIN, which reads WORKGROUP for a local account over SSH.
$userId = "$(whoami)"
$task = Get-StartTask
$current = $null -ne $task -and @($task.Actions).Count -eq 1 -and
  $task.Actions[0].Execute -eq $VBoxManage -and
  $task.Actions[0].Arguments -eq $taskArguments -and
  "$($task.Principal.LogonType)" -eq 'S4U' -and
  "$($task.Settings.Enabled)" -eq 'True' -and
  ($task.Principal.UserId -eq $userId -or $task.Principal.UserId -eq $userId.Split('\')[-1])

if ($current) {
  Write-Output "Task '$taskName' is already registered."
} else {
  Invoke-Change "register the task '$taskName' as $userId (S4U), at startup: $VBoxManage $taskArguments" {
    Register-ScheduledTask -TaskName $taskName -Description 'Starts the Ninebrains host VM. v1' -Force `
      -Action (New-ScheduledTaskAction -Execute $VBoxManage -Argument $taskArguments) `
      -Trigger (New-ScheduledTaskTrigger -AtStartup) `
      -Principal (New-ScheduledTaskPrincipal -UserId $userId -LogonType S4U -RunLevel Highest) `
      -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero)) | Out-Null
  }
}

# Started through the task, so the VM does not belong to this (possibly SSH) session.
if (-not $running) {
  Invoke-Change "start the task '$taskName'" { Start-ScheduledTask -TaskName $taskName }
}

Show-HostSettings
if ($DryRun) { Write-Output 'Dry run: nothing was changed.' }
