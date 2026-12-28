---
title: Monitor
description: >-
  The host can watch GitHub, Linear and Slack for you, put what matters in the digest and draft
  replies. It never sends anything or starts work by itself.
---

> **Not in a released build.** It has run only against fake GitHub, Linear and Slack servers.

The monitor runs on the [host](factory-host.md) and polls about every two minutes. Turn on each
source in **Settings → Factory → What the host watches**. It starts from now: older messages are never
read.

## What it does with an event

| Event | Goes to |
|---|---|
| Someone asks for your review | Digest, at the top |
| Assigned to you, CI failed, a pull request untouched for 48 hours | Digest |
| You are mentioned, or get a direct message | Triage: a model reads it and picks ignore, digest, draft a reply, propose a job, or flag it at the top of the digest |
| Bots, yourself, everything else | Ignored |

A Linear issue labeled `factory:ready` becomes a proposal. Nothing here notifies your phone.

Triage is a `claude` run with no tools, under its own user, at most 20 an hour and $1 a day (list
price). Past that, events go straight to the digest.

## Who it is

It never uses an account of yours.

| Source | Identity | Secret on the host |
|---|---|---|
| GitHub | Your own GitHub App: Checks, Metadata and Pull requests read, Issues read and write | `github-sentinel-app.pem` |
| Linear | An OAuth app with exactly `read` and `comments:create` | `linear-api-key` |
| Slack | A bot token (`xoxb-`) | `slack-bot-token` |
| Triage | A token from `claude setup-token` | `claude-triage-token` |
| Dead-man check | Its ping address | `dead-man-url` |

For Linear, install the OAuth app as itself (`actor=app` in the authorize link) and store the whole
JSON reply to the token request, not only the token inside it:

```json
{ "access_token": "…", "scope": "read comments:create" }
```

With a bare token the host can read Linear but never send.

Enter each as `admin`: paste the value, then press Ctrl-D.

```sh
sudo install -m 0600 -o nbfactory -g nbfactory /dev/stdin /var/lib/ninebrains-factory/secrets/<name>
sudo install -m 0600 -o nbtriage -g nbtriage /dev/stdin /var/lib/ninebrains-triage/secrets/claude-triage-token
sudo systemctl restart ninebrains-factory ninebrains-triage
```

## What it may not do

- **Send without you.** Each reply waits as a draft that shows exactly what goes out. **Allow
  sending** is off per source until you turn it on.
- **Choose where.** A reply goes to the thread the message came from. The model never names a target.
- **Send twice.** After a crash a reply can be lost, not repeated.
- **Post as you.** If the token turns out to be a person's, sending is refused for that source.
- **Start work, merge, or edit issues.** It proposes; you press Start.

What it reads is written by strangers and reaches a model, so a message can try to mislead it. Read a
draft, and the links listed under it, before you send. If the host itself were taken over, the GitHub
App's Issues permission could change issues: see [known limits](factory-limits.md).

**Pause factory** also stops polling and triage.
