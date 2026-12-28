---
title: Mission Control
description: >-
  One screen that lists every agent and job by who has to act next, with one banner for problems and
  a digest for everything that can wait.
---

> **Not in a released build.** Mission Control is compiled in but switched off. The pages about it
> describe the code as it is today.

Mission Control answers one question: does anything need me? Open it from the sidebar, or press
**⌘⇧M** (Ctrl+Shift+M). The same keys go back, also from inside a terminal.

## The groups

| Group | What is in it |
|---|---|
| **Needs you** | A permission prompt or question, an agent that failed, a blocked or failed job, a session that has been quiet for 30 minutes. Oldest first |
| **Ready for review** | Factory pull requests with green CI, then sessions where it is **your turn**: the agent finished and you have not looked yet |
| **Working** | Everything that runs |
| **Done / idle** | Collapsed |

A row shows its state, the diff size, the pull request, CI and, for a factory job, its risk tier.
**Open PR** shows you the full address before it opens. "No signal" means nothing was heard for a
minute, so do not trust the state next to it.

Click a row in Needs you to answer without opening the task. **Later** stops the phone's reminders
for that request. The request itself stays open.

## The digest

The digest is what can wait: proposals, drafts, events, sessions quiet for 15 minutes. It never
interrupts you, has one line per subject, and folds after 15 lines. **Start** on a proposal and
**Send** on a draft ask for your fingerprint or password. Read the text first: someone else may have
written it.

## Pause and the one banner

**Pause factory** stops new factory jobs on this computer, and polling and triage on the host. It never
holds your own jobs, and agents that already run keep running. **Resume** asks for your fingerprint or
password.

There is at most one banner. It says why the factory is paused, or that several things need
attention, and lists them.

## Limits

- An agent that asks through a form (Claude Code's elicitation dialog) shows up as "your turn" in
  Ready for review, and nothing notifies you.
- Pause, the host's requests and drafts appear only when the [factory](software-factory.md) is on.

Next: [your merge flow](merge-flow.md), [the phone](phone.md).
