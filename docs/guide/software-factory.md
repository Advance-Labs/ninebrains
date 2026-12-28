---
title: Run the factory
description: >-
  Label a GitHub issue and get a draft pull request that passed the gates. What starts a job, what
  stops one, what it costs, and what is left for you.
---

> **Not in a released build.** The factory is compiled in but switched off, and has run only
> against test doubles.

The factory turns a labeled GitHub issue into a pull request. Your Mac does the work: it must be on
and awake, with Ninebrains open. You [review and merge](merge-flow.md).

## Start a job

1. In **Settings → Factory**, add a repository as `owner/name` and the GitHub logins of its
   maintainers. The repository must be open as a project.
2. Label an issue `factory:ready`. Issues are checked every two minutes.

The job starts on its own only if a listed maintainer, who is an admin of the repository right now,
added the label, and only maintainers edited the issue since. Anything else is a **proposal** in the
digest that waits for your **Start**. Linear issues and the [monitor](monitor.md)'s ideas are always
proposals.

If someone else edits the issue later, the job stops with "spec changed". Remove the label or close
the issue to drop a job that has not started.

## What comes out

The [gates](gates.md) run on a checkout the agent cannot touch. The result is one commit on
`factory/<job>`, scanned for secrets, in a draft pull request by `nb-bot`. It becomes ready for review
when CI is green. Red CI or a conflict sends the job back to the agent; at the attempt limit, or when
the gates could not verify the change, it goes to **Needs you**.

**Nothing merges by itself.**

## What stops it

| Rule | Value |
|---|---|
| Jobs at once | 1 (Advanced) |
| Open factory pull requests | 3 (Advanced) |
| List-price dollars a day | 25 (Advanced) |
| Jobs a day, minutes per job | 10, 30 |
| Also | Red CI on the base branch, 3 blocked jobs in a row, under 20 GB of free disk |

Reaching any of these **pauses** the factory until you press **Resume**; it does not resume when the
number drops. A running job may finish past a limit. A day ends at midnight in Toronto.

**Billing.** Jobs run the `claude` CLI on the login it already has. Ninebrains never adds an API key.
Dollars are list prices, used as a brake: they are not your bill. Run `/status` in `claude` to see
which account pays.

## Keep the Mac awake

On AC power run `caffeinate -s`. It does not keep a closed laptop awake without an external display. A
job that sleep interrupts goes back in the queue.

## While the factory is on

It limits **every** project: Chat UI works only for your own tasks on this Mac, automations do not run,
and `gh` looks signed out to agents unless they have a fine-grained token.

When something is wrong: [runbook](factory-runbook.md). What it does not protect:
[known limits](factory-limits.md).
