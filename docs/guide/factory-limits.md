---
title: Known limits of the factory
description: >-
  What the software factory does not protect, back up or do yet, stated plainly, so you can decide
  whether to turn it on.
---

> **Not in a released build.** These limits are known and accepted, or open, as of December 2026.

## Data

- **Only `catalog.db` is backed up**, on the same physical disk as the host. If that disk dies, both
  are gone.
- **`factory.db` starts empty after a rebuild**: no phones, no open requests, no permission to send.
- The host's disks are **not encrypted**. Whoever controls the Windows computer can read every secret
  on them. If that computer also runs other VMs, such as CI runners, they share that risk.

## The Windows computer

Windows 10 Home is out of support. A forced restart stops the host until a startup task brings it
back, and the host is down while the computer sleeps.

## If the host is taken over

- **It can mislead your phone.** The host serves the phone app, so it can show you one request and
  have you sign another. Only a request your Mac really published can be approved this way.
- **Pairing trusts the host.** If the host is compromised while you pair, it can register a key of
  its own, and the six digits will match.
- **It can change issues.** The monitor's GitHub App may write issues in the repositories you
  selected: edit, label or close them. It cannot push code.

## On your Mac

- **Your work token.** In repositories without a ruleset, an agent can still push and open pull
  requests as you with the work token. It must not have access to the repository `nb-bot` works in.
- **Agents may be able to read stored tokens.** Release builds let any program of the same user start
  Ninebrains' own runtime, which can probably read the app's encrypted secrets. This is not fixed.
- **Codex lanes you attend have no sandbox.**
- **The pre-push check is advisory.** An agent runs it on itself, so it catches mistakes, not intent.
  The real control is the [setup of your merge flow](merge-flow.md#the-setup-this-needs).

## On the phone

- Every Apple device in the same iCloud Keychain can approve. So can anyone who has the phone and its
  passcode, until you revoke it.
- You can answer permission prompts **only for Chat UI**. Waiting terminals only tell you to go to the
  Mac.
- While the factory is on, a chat gets the same limits on tokens, git and MCP servers as a terminal
  agent. Chat UI is refused where that is not possible: on another machine, in the task of an
  automation or a factory job, and for an agent with extra CLI arguments in its settings.
- A request that opens in the same instant as an earlier notification may expire without one.

## Not proven yet

Notifications and passkeys on a real iPhone through Tailscale, the Windows installer on a real
computer, a real reboot, rebuild and token expiry, and what GitHub itself refuses `nb-bot`. Until these
pass, treat the factory as an experiment.

More: the [threat model](../THREAT-MODEL.md).
