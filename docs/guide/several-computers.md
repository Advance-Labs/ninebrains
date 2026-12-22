---
title: Work from several computers
description: >-
  Run agents and terminals on one always-on machine and use the same live sessions from every
  computer you connect.
---

Put your projects on one machine that stays on, and connect each computer to it over SSH. Every
computer then shows the same projects, tasks, terminals and agent sessions, live. Closing Ninebrains
or turning off a computer does not stop anything running on that machine.

The machine can be Linux, or Windows with WSL2. To prepare one, follow `docs/zephyr-host.md` in the
Ninebrains repository. No machine of your own? [Rent a cloud server](cloud-host.md).

## Connect your computers

1. Update Ninebrains on every computer, then update the server on the machine.
2. On each computer, add the machine and turn on tmux for it. Check that the host key shown matches
   the machine's.
3. Add a project from the machine on one computer. It appears on the others.

A project that lives on your own computer's disk is not shared. Existing projects on the machine are
combined the first time each computer connects: the same repository becomes one project with the
tasks from every computer.

## Who is in control

One computer at a time controls a terminal and sets its size. The others see it live, scaled to fit,
with a bar that says which computer is in control.

- **Type, click once, or press Take over** to take control. Dragging to select text and
  double-clicking do not.
- If the bar says **Cannot tell which computer is in control**, typing is paused so it cannot reach
  the wrong session. It tries again by itself, or press **Retry**.
- Text that could not be sent is discarded with a message. It is never sent later.

This prevents accidents. It is not a security boundary: every connected computer has full access to
the account on that machine.

## What applies to everyone

| Action | Effect |
|---|---|
| Rename, pin, archive, restore or delete a task | Everywhere. Archiving or deleting also stops its sessions |
| Close a terminal | Ends it on every computer. Ninebrains asks first |
| Close a project, or quit Ninebrains | Only this computer. Sessions keep running |
| Remove a project | Hides it on this computer only. Nothing on the machine changes |
| Remove a project with **Delete it for everyone** checked | Removes it from every computer, with its tasks, running agents and worktrees |

Archived tasks on a shared machine are not cleaned up automatically. Delete them yourself.

## When the machine is offline

You can still read the lists. Creating, renaming, archiving and deleting are disabled until it is
back, and nothing is queued. If the connection drops while you create a task, the task may still have
been created, so look for it before trying again.

## Limits

- The Brain and lanes run only on your own computer. They do not use projects on the machine.
- Custom default branches are set per computer.
- Shells on the machine keep running until you close them, even with one computer.
- Two edits to the same field: the last one wins.
- Back up the machine's `catalog.db` yourself. After restoring an older copy, newer tasks come back
  from your computers, but renames made since then are undone and deleted items return.
