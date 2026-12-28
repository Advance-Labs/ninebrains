---
title: Your merge flow
description: >-
  Agents open pull requests as a separate GitHub account. You review, approve and merge as yourself,
  on your phone or in a separate macOS user.
---

> **Not in a released build.** This is the flow for the [software factory](software-factory.md), and
> it holds only after the account setup below.

An agent must never be able to approve its own work. So agents push and open pull requests as a
machine account, `nb-bot`, and your own GitHub session is not on the macOS user where agents run.

## Every pull request

1. In [Mission Control](mission-control.md), look at **Ready for review**. Trust the tier and CI
   shown there, not the pull request's text: any agent with the token could have edited that. There
   is no separate "verified" badge. A change the gates could not verify is in **Needs you**, with the
   reason.
2. Open the pull request **as yourself**: in **GitHub Mobile** on your phone, or by fast user
   switching to the separate macOS user when the diff is too big for a phone.
3. Start with **What you need to read in this PR**, the first paragraph. Then read the diff.
4. Approve and merge. Ninebrains never merges.

Tiers are `low`, `standard` and `human_only`. Read `human_only` ones closely: they touch tests,
dependencies, build files or code that guards something.

## Other cases

| Change | Do |
|---|---|
| Your own change to a repository `nb-bot` works in | Push it and open the pull request as `nb-bot`, then approve it as yourself. GitHub does not let you approve your own |
| Workflow files (`.github/workflows/`) | `nb-bot`'s token may not push them. Open the pull request without them, add that commit in GitHub's web editor as yourself, then approve |
| A private client repository | Read it on your phone, or with `gh pr view <number>` and `gh pr diff <number>`. Never sign GitHub in to a browser on the agents' macOS user |
| Any other repository | As before, with your work token |

## The setup this needs

- `nb-bot`, with a fine-grained token for one repository and no workflow or administration
  permission. Its password and web session stay off the agents' macOS user too: with them an agent
  could make itself a stronger token.
- A work token that cannot reach the repository `nb-bot` works in.
- No GitHub login of yours on the agents' macOS user: no `gh` login beyond the work token, no
  browser session, no authorized app.
- Nothing an agent can load acts as you on GitHub, in any project. Disconnect each of these, or give
  it the work token: claude.ai's GitHub connector, Composio, Claude Code plugins and
  `GITHUB_PERSONAL_ACCESS_TOKEN`, MCP servers in `~/.claude.json` and `~/.codex/config.toml`. In
  Linear's GitHub integration, remove the repository.
- A ruleset on `main` that requires a code owner's approval, dismisses it when new commits arrive,
  requires CI, and lets nobody bypass it.

Then test it: ask a Claude agent in another project, and a Codex agent, to approve a pull request
from `nb-bot`. Both must fail.

Without these, an agent can approve a pull request as you, and nothing in Ninebrains stops it.
The remaining risks are in [known limits](factory-limits.md).
