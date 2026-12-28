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
| Another x86-64 VM | The same image, with `HYPERVISOR=none` in `host.env` |
| WSL, or `setup-linux.sh` on your own Linux | Runs your sessions only. The setup scripts install no factory, gateway or notifications |
| macOS | Not built |

## Set it up

Follow `docs/zephyr-host.md` in the repository, then `apps/workspace-server/docs/host-image.md` for
every detail. What the host runs comes from `host.env`, and the build refuses a value it does not
expect:

| Field | What it does |
|---|---|
| `GATEWAY_HOST` | The host's full Tailscale name, in lower case |
| `GATEWAY_LISTEN` | Where the gateway listens: `127.0.0.1:844` (default) or `/run/ninebrains-factory/gateway.sock`. Never a network address |
| `VAPID_SUBJECT` | `mailto:<you@example.com>`. Empty: no notifications |
| `SENTINEL_APP_ID` | Your GitHub App's number. Empty: no GitHub source |
| `DESKTOP_FACTORY_KEY` | This Mac's key. The first boot authorizes it. Empty: authorize it by hand |

For the key, add the host under **Machines** on the Mac before you build. Open its **Devices** tab and
enter `https://<GATEWAY_HOST>`. While no host answers, the page shows this Mac's key.

The image does **not** do two things. Do them as `admin` after the first boot:

1. Publish the gateway inside your tailnet:
   `sudo tailscale serve --bg --https=443 http://127.0.0.1:844`. For the socket, end the line with
   `unix:/run/ninebrains-factory/gateway.sock`.
2. Enter the secrets (the [monitor](monitor.md) page lists them).

**To change a field later**, edit its line in `/etc/ninebrains/factory.env` (`sudoedit`), then
`sudo systemctl restart ninebrains-factory`. The lines are `EMDASH_WS_GATEWAY_LISTEN`,
`EMDASH_WS_VAPID_SUBJECT` and `EMDASH_WS_SENTINEL_APP_ID`.

**To let in another desktop**, open its Devices page and run the command it shows. The key in
`host.env` counts once: changing a file on the host later authorizes nobody, and a desktop that you
revoked stays revoked.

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
