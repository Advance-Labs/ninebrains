# F16, F17 and F18: by hand, for R-C

Lucas runs these on the real `nb-host`, after U-1. They stop the host, revoke tokens and destroy the
VM, so no agent runs them. Write the commit, date and result of each into
[`STATUS.md`](../../../../agents/plans/software-factory/STATUS.md).

The commands behind each step are in the
[host runbooks](../../../workspace-server/docs/host-image.md#runbooks) and
[catalog backups](../../../workspace-server/docs/catalog-backup.md). On the host, as `admin`:

```sh
ws=/opt/ninebrains/versions/current/bin/emdash-workspace-server
```

Before you start: `sudo $ws doctor` shows no `FAIL`, one phone is paired, the three monitor sources
poll, the dead-man check is green, and a task on `nb-host` has an owner. Note that task's name.

## F16: the host comes back, and can be built again

**Reboot, nobody signed in**

1. Restart Zephyr. Do not sign in to Windows.
2. Within 10 minutes the dead-man check is green again, and `sudo $ws doctor` has no `FAIL`.
3. The phone unlocks and lists the fleet, without pairing again.

**Off over a night**

4. Shut Zephyr down in the evening. The dead-man email arrives within 15 minutes.
5. Start it in the morning. Steps 2 and 3 hold again. Requests that expired in the night are gone and
   push nothing.

**Destroyed and built from the store**

6. Take a catalog backup as `dev`:
   `EMDASH_WS_BACKUP_TARGET=/mnt/nb-backups $ws backup --keep 14`. Leave one monitor draft open.
7. Follow [disaster recovery](../../../workspace-server/docs/host-image.md#disaster-recovery): shut the
   VM down, delete the old `nb-host` node, mint a new single-use, **not** ephemeral key.
8. Disconnect the build machine from the network, then run `build.sh` from the
   [store](../../../workspace-server/docs/host-image.md#keep-what-you-built). It must finish offline.
   Reconnect before the VM's first boot, which needs apt.
9. Finish disaster recovery: restore `catalog.db`, enter the secrets, authorize the desktop, pair.

- [ ] `sudo $ws doctor` has no `FAIL`: MagicDNS name, gateway host and RP ID agree, the node is tagged
- [ ] The Tailscale admin console shows the same name as before (`nb-host`, not `nb-host-1`), not
      ephemeral, key expiry off
- [ ] The noted task is there, with its owner
- [ ] Before pairing, the phone is refused. After it, it unlocks and lists the fleet
- [ ] No request from before is on the phone, and the draft of step 6 was not posted
- [ ] The monitor polls, and writes nothing about events older than the rebuild

**What `dev` reaches**

10. First the control, or the refusals below prove nothing. On the Mac turn on Remote Login (System
    Settings → General → Sharing) and run `nc -l 8099`. From a device the tailnet policy lets reach the
    Mac, not from `nb-host`, run `nc -vz -w 5 <mac tailnet ip> 8099` and the same for port 22: both must
    connect. The first one ends the Mac's `nc`, so start `nc -l 8099` again.

    Then on the host as `dev`, with the Mac's tailnet address:

    ```sh
    curl -m 5 http://<mac tailnet ip>:8099/; echo "curl $?"
    nc -vz -w 5 <mac tailnet ip> 8099; echo "nc $?"
    nc -vz -w 5 <mac tailnet ip> 22; echo "nc $?"
    ```

- [ ] Both controls connected
- [ ] All three fail, and the Mac's `nc` printed nothing. Turn Remote Login off again if it was off

**Break-glass**

11. Run `sudo tailscale down` from the VM's console, then `ssh nb-host-admin` from the Mac.

- [ ] You are signed in over port 2228. Run `sudo tailscale up` again

## F17: something stops, and somebody hears of it

Let `doctor` be clean between the parts. Note the time of each step and of each email.

| Do | Expect |
| --- | --- |
| Power the VM off | A dead-man email within 15 minutes |
| Revoke one monitor token at its service (Slack bot, Linear key or Sentinel App) | After two failing periods the check gets `/fail`, and one `host` request shows in the app. It is never pushed to the phone |
| `sudo systemctl stop tailscaled`, VM up. Again with only `sudo tailscale serve reset` | A dead-man email within 15 minutes, each time |
| Revoke the `claude setup-token` token of triage | `doctor` and the monitor status show it as degraded. No dead-man email. New events reach the digest as "Not triaged". After 24 hours one `host` request shows in the app, never pushed |

Afterwards: enter new tokens, `sudo systemctl start tailscaled`, and put the serve mapping back as the
host image sets it.

- [ ] All four, and each `host` request closed by itself once the cause was gone

## F18: one real day

Run ninebrains' own backlog for a working day, from the morning digest to the next one. Change nothing
to make the numbers better.

| Record | Limit | Value |
| --- | --- | --- |
| Pushes to the phone (the check's `pushesToday`, in the monitor status) | 3 | |
| Permission pushes | | |
| Pings per finished job | | |
| Requests approved / answered | | |
| Lines the digest shows | 15 | |
| Sends you cannot tie to an approval (`sudo $ws doctor --audit`) | 0 | |
| Agents, jobs or sessions that ended with no reason shown | 0 | |

- [ ] Every row within its limit. Above it: write down which rule sent what, and do not release
