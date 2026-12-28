---
title: Factory runbook
description: >-
  What to do when no notification came, the phone cannot reach the host, the dead-man check emails
  you or the monitor goes quiet. Every row starts with doctor.
---

> **Not in a released build.** No row has been tried on a real host yet.

Always start with `doctor`, on the [host](factory-host.md) as `admin`:

```sh
ssh admin@nb-host
sudo /opt/ninebrains/versions/current/bin/emdash-workspace-server doctor
```

It changes nothing and prints one line per check. `FAIL` needs you, `warn` can wait. If
`ssh admin@nb-host` does not connect, Tailscale is down: use `ssh nb-host-admin`, which goes through
the Windows computer.

| What you see | After `doctor` |
|---|---|
| **No ping came** | `factory` must say `running`, not `paused`. `push` must show at least 1 subscription and 0 failures; none means pair the phone again or turn on notifications there. Then rule out the normal reasons: quiet hours, 5 a day, 3 an hour, you were using the Mac, or it was a draft or host problem, which never ping. In **Devices**, "not confirmed yet" means the weekly check has not come back from the phone |
| **Phone: "Can't reach nb-host"** | All `ok`? Then it is the phone: Tailscale is off, or VPN On Demand is off. If `tailscale serve` says `no mapping`, publish the gateway again |
| **Phone: "Host offline"** | `sudo tailscale status`, then `journalctl -u ninebrains-factory -n 100`. No SSH either way? On the Windows computer: `VBoxManage list runningvms`, and start the VM |
| **Dead-man email** | Look up the reason in the next table |
| **Monitor looks quiet** | Read the `github`, `linear`, `slack` and `triage` lines. `auth_expired`: enter that secret again. `config`: check that the secret is there and is the [right kind](monitor.md#who-it-is) (Slack: an `xoxb-` token; Linear: the whole JSON token reply, not a bare token), then the names in Settings → Factory. `rate_limited` and `network` clear by themselves. `paused`: resume on the Mac |
| **Host unreachable for days** | `doctor` cannot run. On the Mac, **Machines → host → Devices → Detach host**. The factory goes on without it. The host still trusts its phones: revoke them when it is back |
| **"upgrade … did not finish"** | Run the exact `rollback` command that `doctor` prints |

## Reasons in a dead-man email

The host adds them to the ping's address, `/fail?reason=…`. Your check's log shows them. Each must
fail for two periods (10 minutes) first.

| Reason | Do |
|---|---|
| None, the ping stopped | The VM, its network or the factory is down: see "Host offline" |
| `tailnet_down` | `sudo tailscale status` and `sudo tailscale serve status`. Sign in or publish the gateway again |
| `disk_low` | Free space: under 10 GB on the system disk or 1 GB on the state disk |
| `credential_rejected:<name>` | Make a new one and enter it again |
| `push_broken` | For a day no phone was subscribed, or the weekly check was not confirmed. Open the app on the phone, then pair again |
| `source_silent` | A source had no good poll for an hour: see "Monitor looks quiet" |

If the state disk is missing, the factory does not run, so you get the email without a reason.

For a reboot, a rebuild or a restore, see "Runbooks" in `apps/workspace-server/docs/host-image.md`.
Pause the dead-man check first.
