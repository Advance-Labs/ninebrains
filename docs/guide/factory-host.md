---
title: Host
description: >-
  The optional always-on machine behind the phone and the monitor: what it is, how to finish its
  setup, upgrade it, back it up and rebuild it.
---

> **Not in a released build.** The image has booted in an emulator. Nothing here has run on a real
> Windows host yet.

The host runs the [monitor](monitor.md), the phone's gateway and notifications. The factory itself
runs on your Mac and works without it.

**It is not a custom Linux distribution.** It is a pinned Ubuntu 24.04 cloud image plus a generated
seed that sets it up on first boot. Ubuntu then ships the security updates, and the same seed works
in VirtualBox and on a rented server; a distribution of our own would mean building and signing every
update ourselves. If you want more, such as an immutable system or your own installer, open an issue
that says what the image cannot do.

| Where | Support |
|---|---|
| A VirtualBox VM on Windows | The one it is built for |
| WSL | Best effort: the factory would run as the same user as the agents |
| macOS | Not built |

## Set it up

Follow `docs/zephyr-host.md` in the repository, then `apps/workspace-server/docs/host-image.md` for
every detail. Four things the image does **not** do for you, as `admin` after the first boot:

1. Add these lines to `/etc/ninebrains/factory.env` (`sudoedit`), then
   `sudo systemctl restart ninebrains-factory`:

   ```sh
   EMDASH_WS_GATEWAY_LISTEN=/run/ninebrains-factory/gateway.sock
   EMDASH_WS_VAPID_SUBJECT=mailto:<you@example.com>
   EMDASH_WS_SENTINEL_APP_ID=<your GitHub App's id>
   ```

   Without the first there is no gateway; without the second, no notifications; without the third, no
   GitHub source.
2. `sudo tailscale serve --bg --https=443 unix:/run/ninebrains-factory/gateway.sock`. If Tailscale
   refuses a socket, use `127.0.0.1:844` in the file and `http://127.0.0.1:844` here.
3. On the Mac, under **Machines → your host → Devices**, enter `https://<GATEWAY_HOST>`. It shows this
   Mac's key. On the host, run
   `sudo /opt/ninebrains/versions/current/bin/emdash-workspace-server authorize-desktop <key>`. The
   key in `host.env` is stored but not used yet.
4. Enter the secrets (the [monitor](monitor.md) page lists them).

## Upgrade and roll back

Verify the archive **on your Mac**, and give the host only the hash:

```sh
version=<version>
archive=emdash-workspace-server-$version-linux-x64.tar.gz
gh release download "workspace-server/$version" --repo Advance-Labs/ninebrains --pattern "$archive"
gh attestation verify "$archive" --repo Advance-Labs/ninebrains \
  --signer-workflow Advance-Labs/ninebrains/.github/workflows/release-workspace-server.yml \
  --source-ref refs/heads/main &&
  shasum -a 256 "$archive"
```

Then on the host, as `admin`:

```sh
ws=/opt/ninebrains/versions/current/bin/emdash-workspace-server
sudo $ws doctor
sudo $ws upgrade <version> --sha256 <hash>
sudo $ws rollback     # only if you need to go back
```

A failed upgrade goes back by itself. A rollback expires every open request and may lose what was
written since; it says so.

## Backups, disaster, alarms

- **Backup.** Only `catalog.db` (projects and tasks), daily, 14 kept, on the same Windows computer.
  Each quarter, do the restore drill in `apps/workspace-server/docs/catalog-backup.md`.
- **Rebuild.** `factory.db` starts **empty**: authorize the desktop, pair every phone and allow
  sending again. Always make a new triage token and revoke the old one. The steps are under
  "Disaster recovery" in `host-image.md`.
- **Dead-man check.** The host pings a check of yours every 5 minutes. Host trouble reaches you
  **only by that service's email**, never on the phone.
- **Tailscale down.** `ssh nb-host-admin` goes through the Windows computer instead. Set it up while
  everything works ("Break-glass SSH" in `host-image.md`).

Something wrong? [Runbook](factory-runbook.md).
