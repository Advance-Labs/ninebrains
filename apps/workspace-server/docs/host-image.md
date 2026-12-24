# Host image

## Windows with VirtualBox

`host-setup/setup-vbox.ps1` creates the `nb-host` VM from a built image (`-ImageDir`). Run it in an
elevated PowerShell on the Windows host, as the user that owns the VirtualBox VMs. Try it with
`-DryRun` first.

```powershell
powershell -ExecutionPolicy Bypass -File .\setup-vbox.ps1 -ImageDir C:\VMs\image -DryRun
powershell -ExecutionPolicy Bypass -File .\setup-vbox.ps1 -ImageDir C:\VMs\image
```

| Option | Effect |
|---|---|
| `-MemoryMB`, `-CpuExecutionCap` | VM memory (default 10240) and CPU cap in percent (default 80) |
| `-DetachSeed` | Run once the first boot has finished. Removes the VM's seed ISO |
| `-Uninstall` | Removes the startup task and the VM. Keeps the disks and backups. Refuses a VM that has snapshots: delete them in VirtualBox first |
| `-DryRun` | Prints every change and makes none |

- The VM gets one forward, `127.0.0.1:2228` to its SSH port. The installer stops if another VM
  already forwards 2228.
- `dev`'s backups go to the shared folder `nb-backups` (`C:\VMs\nb-host-backups`).
- The installer reports sleep and update-restart settings and changes neither.
- Windows 10 Home is past end of support, and it is what the reference host runs. A forced Windows
  restart stops the VM until the startup task brings it back.
- Running it again never replaces a disk. To rebuild from a new image, uninstall and move the old
  disks out of `C:\VMs\nb-host`.
- The VM folder and the backup folder are created for your user, Administrators and SYSTEM only. A
  folder that already exists is never changed: the installer refuses it when anyone else owns it or
  can reach it.

The tests (`host-setup/setup-vbox.Tests.ps1`, Pester 5 or later) fake VirtualBox and Windows, so they
run on Linux. The installer has not been run on a Windows host.
