---
title: Phone
description: >-
  Pair a phone with your factory host, know what each notification means, and know what you can and
  cannot do from it.
---

> **Not in a released build**, and not yet tried on a real iPhone through Tailscale.

The phone app is a web page that your [host](factory-host.md) serves inside your Tailscale network.
Nothing about your work goes through a Ninebrains server.

## Pair

You need Tailscale on the phone, with **VPN On Demand** on, and a connected host.

1. On the Mac: **Machines → your host → Devices → Pair a phone**. Confirm it is you. The QR code
   works once, for 10 minutes.
2. Scan it. On an iPhone: **Copy pairing code**, then Share → **Add to Home Screen**. Open
   Ninebrains from the Home Screen and paste the code.
3. **Set up with Face ID**.
4. Both screens show **six digits**. Confirm on the Mac only if they are the same. If they differ,
   cancel and start again.
5. On the phone, **Turn on notifications**.

## What a notification means

The text never says what it is about.

| Notification | Means |
|---|---|
| "N items need you" | An agent waits for an answer. Unlock to see it |
| "Digest ready" | Quiet hours ended. Off unless you turn it on |
| "Weekly check" | Proof that notifications work, Tuesdays at 11:00. Do nothing |

Only waiting agents notify you: never drafts, host problems or finished work. At most 3 an hour and 5
a day, none in quiet hours (21:45 to 08:00, Toronto time) and none while you use the Mac. Change quiet
hours and the daily number in **Settings → Factory**.

## What you can do

- **Permission prompt from a Chat UI agent:** Allow once, Deny or Later, within 10 minutes. If the
  command does not fit the screen, you can only allow it on the Mac. This is for chats you start
  yourself on this Mac ([which ones](factory-limits.md#on-the-phone)).
- **A Claude Code terminal that waits** for a permission or a dialog: the phone only says "Go to the Mac to answer this".
- **Reply drafted by the [monitor](monitor.md):** Send, Discard or Later, within 48 hours.
- **Pause factory**, even before you unlock. Resume only on the Mac.
- Read the fleet, the digest and the host's status. Proposals start on the Mac.

Each answer needs Face ID.

## Lost phone, new address

**Revoke** the phone under Devices; it is cut off at once. If the host's name changes, every phone
must be paired again, because the passkey belongs to the old name.

Any Apple device signed in to the same iCloud Keychain holds the same passkey. More in
[known limits](factory-limits.md).
