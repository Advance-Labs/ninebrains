# Pester 5 tests for setup-vbox.ps1. Run: Invoke-Pester -Path apps/workspace-server/host-setup -CI
# VBoxManage and every Windows-only command are faked, so this runs on Linux.

BeforeAll {
  $script:Setup = Join-Path $PSScriptRoot 'setup-vbox.ps1'

  function global:Fake-VBox {
    $global:VBox.Calls.Add(($args -join ' '))
    $global:LASTEXITCODE = 0
    $name = $args[1]
    switch ($args[0]) {
      'list' { $global:VBox.Machines.Keys | ForEach-Object { "`"$_`" {00000000-0000-0000-0000-000000000000}" } }
      'showvminfo' { $global:VBox.Machines[$name] }
      'createvm' { $global:VBox.Machines['nb-host'] = @('VMState="poweroff"') }
    }
  }

  # Stubs so Pester can mock commands that only exist on Windows.
  function global:Get-ScheduledTask { param($TaskPath, $ErrorAction) }
  function global:Register-ScheduledTask { param($TaskName, $Description, $Action, $Trigger, $Settings, $Principal, [switch]$Force) }
  function global:Start-ScheduledTask { param($TaskName) }
  function global:Unregister-ScheduledTask { param($InputObject, [switch]$Confirm) }
  function global:New-ScheduledTaskAction { param($Execute, $Argument) @{ Execute = $Execute; Arguments = $Argument } }
  function global:New-ScheduledTaskTrigger { param([switch]$AtStartup) @{ AtStartup = [bool]$AtStartup } }
  function global:New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) @{ UserId = $UserId; LogonType = $LogonType; RunLevel = $RunLevel } }
  function global:New-ScheduledTaskSettingsSet { param([switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, $ExecutionTimeLimit) @{ Limit = $ExecutionTimeLimit } }
  function global:whoami {
    if ($args -contains '/user') { '"zephyr\admin","S-1-5-21-1-2-3-1001"' } else { 'zephyr\admin' }
  }
  function global:Get-Acl { param($LiteralPath) }
  function global:icacls.exe {
    $global:VBox.Calls.Add("icacls $($args -join ' ')")
    $global:LASTEXITCODE = $global:IcaclsExit
  }

  # The two members of a DirectorySecurity that the installer reads.
  function New-FakeAcl([string]$Owner = 'S-1-5-32-544', [string[]]$Allow = @('S-1-5-21-1-2-3-1001', 'S-1-5-32-544', 'S-1-5-18')) {
    $rules = @($Allow | ForEach-Object { [pscustomobject]@{ AccessControlType = 'Allow'; IdentityReference = [pscustomobject]@{ Value = $_ } } })
    [pscustomobject]@{ Owner = $Owner; Rules = $rules } |
      Add-Member -PassThru -MemberType ScriptMethod -Name GetOwner -Value { [pscustomobject]@{ Value = $this.Owner } } |
      Add-Member -PassThru -MemberType ScriptMethod -Name GetAccessRules -Value { $this.Rules }
  }
  function global:powercfg.exe {
    $global:PowerCalls.Add(($args -join ' '))
    'Current AC Power Setting Index: 0x00000000'
    'Current DC Power Setting Index: 0x00000708'
  }

  function New-Image {
    $dir = Join-Path $TestDrive ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path $dir | Out-Null
    $sums = foreach ($file in 'nb-host-1.2.0.vdi', 'nb-host-state-1.2.0.vdi', 'seed.iso') {
      Set-Content -Path (Join-Path $dir $file) -Value $file
      "$((Get-FileHash (Join-Path $dir $file) -Algorithm SHA256).Hash.ToLower())  $file"
    }
    Set-Content -Path (Join-Path $dir 'SHA256SUMS') -Value $sums
    return $dir
  }

  function Invoke-Setup([hashtable]$Extra = @{}) {
    $options = @{ VmRoot = $script:Root; VBoxManage = 'Fake-VBox' }
    foreach ($key in $Extra.Keys) { $options[$key] = $Extra[$key] }
    & $script:Setup @options 3>&1 | Out-String
  }

  function Get-Changes { @($global:VBox.Calls | Where-Object { $_ -notmatch '^(list|showvminfo) ' }) }
}

AfterAll {
  Remove-Item function:Fake-VBox, function:powercfg.exe, function:whoami, function:Get-Acl, function:icacls.exe -ErrorAction SilentlyContinue
  Remove-Variable VBox, PowerCalls, IcaclsExit -Scope Global -ErrorAction SilentlyContinue
}

Describe 'setup-vbox.ps1' {
  BeforeEach {
    $global:VBox = @{ Calls = [Collections.Generic.List[string]]::new(); Machines = @{} }
    $global:PowerCalls = [Collections.Generic.List[string]]::new()
    $script:Root = Join-Path $TestDrive ([guid]::NewGuid().ToString())
    $script:Image = New-Image
    $script:VmDir = Join-Path $script:Root 'nb-host'
    $global:IcaclsExit = 0
    Mock Get-Acl { New-FakeAcl }
    Mock Get-ScheduledTask { }
    Mock Register-ScheduledTask { }
    Mock Start-ScheduledTask { }
    Mock Unregister-ScheduledTask { }
    Mock Get-ItemProperty { [pscustomobject]@{ NoAutoRebootWithLoggedOnUsers = 1 } }
  }

  Context 'arguments' {
    It 'needs -ImageDir for a first install' {
      { Invoke-Setup } | Should -Throw '*-ImageDir*'
      Get-Changes | Should -BeNullOrEmpty
    }
    It 'refuses -DetachSeed together with -Uninstall' {
      { Invoke-Setup @{ DetachSeed = $true; Uninstall = $true } } | Should -Throw '*not both*'
    }
    It 'refuses a CPU cap outside 1-100' {
      { Invoke-Setup @{ ImageDir = $script:Image; CpuExecutionCap = 0 } } | Should -Throw
    }
    It 'refuses a file that does not match SHA256SUMS' {
      Set-Content -Path (Join-Path $script:Image 'nb-host-1.2.0.vdi') -Value 'tampered'
      { Invoke-Setup @{ ImageDir = $script:Image } } | Should -Throw '*SHA-256*'
      Get-Changes | Should -BeNullOrEmpty
    }
    It 'refuses when another VM already forwards port 2228' {
      $global:VBox.Machines['ninebrains'] = @('Forwarding(0)="ssh,tcp,127.0.0.1,2228,,22"')
      { Invoke-Setup @{ ImageDir = $script:Image } } | Should -Throw '*ninebrains*2228*'
      Get-Changes | Should -BeNullOrEmpty
    }
  }

  Context 'first install' {
    It 'creates the VM, both disks, the seed and the shared folder' {
      Invoke-Setup @{ ImageDir = $script:Image }
      $changes = Get-Changes
      $changes | Should -Contain "createvm --name nb-host --ostype Ubuntu_64 --basefolder $($script:Root) --register"
      $changes | Should -Contain 'storagectl nb-host --name SATA --add sata --controller IntelAhci --portcount 3'
      $attach = 'storageattach nb-host --storagectl SATA --device 0 --port'
      $changes | Should -Contain "$attach 2 --type dvddrive --medium $(Join-Path $script:VmDir 'seed.iso')"
      $changes | Should -Contain "$attach 1 --type hdd --medium $(Join-Path $script:VmDir 'nb-host-state-1.2.0.vdi')"
      $changes | Should -Contain "$attach 0 --type hdd --medium $(Join-Path $script:VmDir 'nb-host-1.2.0.vdi')"
      $changes | Should -Contain "sharedfolder add nb-host --name nb-backups --hostpath $(Join-Path $script:Root 'nb-host-backups')"
      Join-Path $script:Image 'nb-host-1.2.0.vdi' | Should -Exist
    }
    It 'sets 10 GB, 2 CPUs and an 80 percent cap' {
      Invoke-Setup @{ ImageDir = $script:Image }
      $modify = Get-Changes | Where-Object { $_ -like 'modifyvm nb-host --memory*' }
      $modify | Should -BeLike '*--memory 10240 --cpus 2 --cpuexecutioncap 80 *--nic1 nat*'
    }
    It 'takes -MemoryMB and -CpuExecutionCap' {
      Invoke-Setup @{ ImageDir = $script:Image; MemoryMB = 8192; CpuExecutionCap = 50 }
      Get-Changes | Where-Object { $_ -like '*--memory 8192 --cpus 2 --cpuexecutioncap 50 *' } | Should -Not -BeNullOrEmpty
    }
    It 'forwards only 127.0.0.1:2228 to 22' {
      Invoke-Setup @{ ImageDir = $script:Image }
      $forwards = @(Get-Changes | Where-Object { $_ -match '--nat-?pf' })
      $forwards | Should -Be @('modifyvm nb-host --natpf1 ssh,tcp,127.0.0.1,2228,,22')
    }
    It 'registers the S4U startup task and starts the VM through it' {
      Invoke-Setup @{ ImageDir = $script:Image }
      Should -Invoke Register-ScheduledTask -Times 1 -Exactly -ParameterFilter {
        $TaskName -eq 'Start nb-host VM' -and
        $Action.Execute -eq 'Fake-VBox' -and $Action.Arguments -eq 'startvm "nb-host" --type headless' -and
        $Trigger.AtStartup -and
        $Principal.UserId -eq 'zephyr\admin' -and $Principal.LogonType -eq 'S4U' -and $Principal.RunLevel -eq 'Highest' -and
        $Settings.Limit -eq [TimeSpan]::Zero
      }
      Should -Invoke Start-ScheduledTask -Times 1 -Exactly
    }
    It 'reports power settings and changes none' {
      $output = Invoke-Setup @{ ImageDir = $script:Image }
      $output | Should -BeLike '*Sleep on AC power:*never*'
      $output | Should -BeLike '*NoAutoRebootWithLoggedOnUsers:*1*'
      $global:PowerCalls | Should -Not -BeNullOrEmpty
      $global:PowerCalls | ForEach-Object { $_ | Should -BeLike '/query *' }
      Get-Content -Raw $script:Setup | Should -Not -Match '(?i)powercfg(\.exe)?\s+[-/](?!query)|Set-ItemProperty|New-ItemProperty'
    }
    It 'changes nothing with -DryRun' {
      $output = Invoke-Setup @{ ImageDir = $script:Image; DryRun = $true }
      Get-Changes | Should -BeNullOrEmpty
      Should -Invoke Register-ScheduledTask -Times 0
      Should -Invoke Start-ScheduledTask -Times 0
      $script:Root | Should -Not -Exist
      $output | Should -BeLike '*would: *createvm*'
    }
  }

  Context 'run again' {
    BeforeEach {
      New-Item -ItemType Directory -Path $script:VmDir | Out-Null
      $global:VBox.Machines['nb-host'] = @(
        'VMState="poweroff"', 'storagecontrollername0="SATA"', '"SATA-0-0"="/x/nb-host-1.0.0.vdi"',
        'Forwarding(0)="ssh,tcp,127.0.0.1,2228,,22"', 'Forwarding(1)="web,tcp,,8080,,80"',
        'SharedFolderNameMachineMapping1="nb-backups"'
      )
    }
    It 'leaves disks and seed alone and needs no image' {
      Invoke-Setup
      Get-Changes | Where-Object { $_ -match '^(createvm|storagectl|storageattach|sharedfolder)' } | Should -BeNullOrEmpty
    }
    It 'removes every other forward' {
      Invoke-Setup
      $changes = Get-Changes
      $changes | Should -Contain 'modifyvm nb-host --natpf1 delete ssh'
      $changes | Should -Contain 'modifyvm nb-host --natpf1 delete web'
      @($changes | Where-Object { $_ -like '*--natpf1 *,*' }).Count | Should -Be 1
    }
    It 'does not touch a running VM' {
      $global:VBox.Machines['nb-host'] = @('VMState="running"')
      Invoke-Setup | Should -BeLike '*running*'
      Get-Changes | Should -BeNullOrEmpty
      Should -Invoke Start-ScheduledTask -Times 0
    }
    It 'keeps a matching task' {
      Mock Get-ScheduledTask {
        [pscustomobject]@{
          TaskName = 'Start nb-host VM'
          Actions = @([pscustomobject]@{ Execute = 'Fake-VBox'; Arguments = 'startvm "nb-host" --type headless' })
          Principal = [pscustomobject]@{ UserId = 'admin'; LogonType = 'S4U' }
          Settings = [pscustomobject]@{ Enabled = $true }
        }
      }
      Invoke-Setup
      Should -Invoke Register-ScheduledTask -Times 0
    }
    It 'reuses disks left by -Uninstall' {
      $global:VBox.Machines = @{}
      Set-Content (Join-Path $script:VmDir 'nb-host-1.0.0.vdi') 'dev data'
      Set-Content (Join-Path $script:VmDir 'nb-host-state-1.0.0.vdi') 'state'
      Invoke-Setup @{ ImageDir = $script:Image }
      Get-Changes | Where-Object { $_ -like "* --port 0 *$(Join-Path $script:VmDir 'nb-host-1.0.0.vdi')" } | Should -Not -BeNullOrEmpty
      Join-Path $script:VmDir 'nb-host-1.2.0.vdi' | Should -Not -Exist
    }
  }

  Context '-DetachSeed' {
    BeforeEach {
      New-Item -ItemType Directory -Path $script:VmDir | Out-Null
      $script:Seed = Join-Path $script:VmDir 'seed.iso'
      Set-Content $script:Seed 'seed'
      $global:VBox.Machines['nb-host'] = @('VMState="running"', "`"SATA-2-0`"=`"$($script:Seed)`"")
    }
    It 'ejects and deletes the seed, also while running' {
      Invoke-Setup @{ DetachSeed = $true }
      Get-Changes | Should -Be @(
        'storageattach nb-host --storagectl SATA --device 0 --port 2 --type dvddrive --medium emptydrive --forceunmount',
        "closemedium dvd $($script:Seed)"
      )
      $script:Seed | Should -Not -Exist
    }
    It 'is safe to repeat' {
      Remove-Item $script:Seed
      $global:VBox.Machines['nb-host'] = @('VMState="running"', '"SATA-2-0"="emptydrive"')
      Invoke-Setup @{ DetachSeed = $true }
      Get-Changes | Should -BeNullOrEmpty
    }
    It 'changes nothing with -DryRun' {
      Invoke-Setup @{ DetachSeed = $true; DryRun = $true }
      Get-Changes | Should -BeNullOrEmpty
      $script:Seed | Should -Exist
    }
  }

  Context '-Uninstall' {
    BeforeEach {
      New-Item -ItemType Directory -Path $script:VmDir | Out-Null
      $script:Disk = Join-Path $script:VmDir 'nb-host-1.0.0.vdi'
      Set-Content $script:Disk 'dev data'
      $global:VBox.Machines['nb-host'] = @('VMState="poweroff"', "`"SATA-0-0`"=`"$($script:Disk)`"", '"SATA-1-0"="/x/state.vdi"')
      Mock Get-ScheduledTask { [pscustomobject]@{ TaskName = 'Start nb-host VM' } }
    }
    It 'removes the task and the VM but keeps the disks' {
      Invoke-Setup @{ Uninstall = $true }
      Should -Invoke Unregister-ScheduledTask -Times 1 -Exactly
      Get-Changes | Should -Be @(
        'storageattach nb-host --storagectl SATA --device 0 --port 0 --medium none',
        'storageattach nb-host --storagectl SATA --device 0 --port 1 --medium none',
        'unregistervm nb-host --delete'
      )
      $script:Disk | Should -Exist
    }
    It 'refuses a VM with snapshots before changing anything' {
      # "--delete" would take the base disks a snapshot references.
      $global:VBox.Machines['nb-host'] += 'SnapshotName="before upgrade"'
      { Invoke-Setup @{ Uninstall = $true } } | Should -Throw '*snapshot*'
      Get-Changes | Should -BeNullOrEmpty
      Should -Invoke Unregister-ScheduledTask -Times 0
      $script:Disk | Should -Exist
    }
    It 'never powers a running VM off hard' {
      $global:VBox.Machines['nb-host'] = @('VMState="running"')
      { Invoke-Setup @{ Uninstall = $true; ShutdownTimeoutSec = 0 } } | Should -Throw '*still running*'
      Get-Changes | Should -Be @('controlvm nb-host acpipowerbutton')
    }
    It 'changes nothing with -DryRun' {
      Invoke-Setup @{ Uninstall = $true; DryRun = $true }
      Get-Changes | Should -BeNullOrEmpty
      Should -Invoke Unregister-ScheduledTask -Times 0
    }
  }

  Context 'folder permissions on Windows' {
    BeforeEach {
      $script:Os = $env:OS
      $env:OS = 'Windows_NT'
      $script:Backups = Join-Path $script:Root 'nb-host-backups'
      $script:Grants = '/inheritance:r /grant:r *S-1-5-21-1-2-3-1001:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-18:(OI)(CI)F'
    }
    AfterEach { $env:OS = $script:Os }

    It 'restricts both new folders before createvm and before any copy' {
      Invoke-Setup @{ ImageDir = $script:Image }
      $changes = Get-Changes
      $changes[0] | Should -Be "icacls $($script:VmDir) $($script:Grants)"
      $changes[1] | Should -Be "icacls $($script:Backups) $($script:Grants)"
      $changes[2] | Should -BeLike 'createvm *'
    }
    It 'stops before createvm when icacls fails, and leaves no open folder behind' {
      $global:IcaclsExit = 5
      { Invoke-Setup @{ ImageDir = $script:Image } } | Should -Throw '*icacls*'
      Get-Changes | Where-Object { $_ -notlike 'icacls *' } | Should -BeNullOrEmpty
      $script:VmDir | Should -Not -Exist
    }
    It 'refuses disks in a folder owned by someone else' {
      New-Item -ItemType Directory -Path $script:VmDir -Force | Out-Null
      Set-Content (Join-Path $script:VmDir 'nb-host-1.0.0.vdi') 'planted'
      Mock Get-Acl { New-FakeAcl -Owner 'S-1-5-21-1-2-3-1002' }
      { Invoke-Setup @{ ImageDir = $script:Image } } | Should -Throw '*owned by*'
      Get-Changes | Should -BeNullOrEmpty
    }
    It 'refuses a folder others can reach, and never changes its permissions' {
      New-Item -ItemType Directory -Path $script:VmDir -Force | Out-Null
      Mock Get-Acl { New-FakeAcl -Allow 'S-1-5-32-544', 'S-1-5-11' }
      { Invoke-Setup @{ ImageDir = $script:Image } } | Should -Throw '*S-1-5-11*'
      Get-Changes | Should -BeNullOrEmpty
    }
    It 'refuses a reused disk that others can write' {
      New-Item -ItemType Directory -Path $script:VmDir -Force | Out-Null
      Set-Content (Join-Path $script:VmDir 'nb-host-1.0.0.vdi') 'planted'
      Mock Get-Acl { New-FakeAcl -Owner 'S-1-5-21-1-2-3-1002' } -ParameterFilter { $LiteralPath -like '*.vdi' }
      { Invoke-Setup @{ ImageDir = $script:Image } } | Should -Throw '*owned by*'
      Get-Changes | Should -BeNullOrEmpty
    }
    It 'refuses a broad existing -BackupDir before changing anything' {
      $broad = Join-Path $TestDrive ([guid]::NewGuid().ToString())
      New-Item -ItemType Directory -Path $broad | Out-Null
      Mock Get-Acl { New-FakeAcl -Allow 'S-1-1-0' }
      { Invoke-Setup @{ ImageDir = $script:Image; BackupDir = $broad } } | Should -Throw '*S-1-1-0*'
      Get-Changes | Should -BeNullOrEmpty
    }
    It 'reuses a private folder without rewriting its permissions' {
      New-Item -ItemType Directory -Path $script:VmDir, $script:Backups -Force | Out-Null
      Invoke-Setup @{ ImageDir = $script:Image }
      Get-Changes | Where-Object { $_ -like 'icacls *' } | Should -BeNullOrEmpty
    }
  }
}
