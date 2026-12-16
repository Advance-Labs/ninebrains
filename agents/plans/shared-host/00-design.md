# Design

## Why

The user works from a Windows desktop and a Mac and wants the same terminals and sessions on both.
Pane offers this by running sessions on one host and treating every other device as a view. We do
the same.

**Success:** start an agent on one computer, close it, open the other, and keep typing in the same
session without restarting or losing output.

**Failure, even if it technically works:**

- A second computer starts a duplicate agent instead of joining the running one.
- Closing or deleting something on one computer unexpectedly kills work on the other.
- The terminal flickers or garbles because two windows fight over its size.
- A reinstalled or empty host makes computers delete their own records.

## Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| **One always-on host** | Nothing stops when a computer closes; the host must stay awake | **Chosen by the user** |
| Every computer hosts its own sessions | Nothing moves, but sessions vanish when that computer sleeps; needs Windows and macOS servers | Not chosen; much larger |
| Sync desktop databases through a cloud service | Works offline; needs a hosted backend and conflict merging, and still cannot share a live process | Rejected |

For Zephyr itself:

| Approach | Trade-off | Outcome |
|---|---|---|
| **Linux server inside WSL2** | Uses the server as built; adds WSL start-up and keep-alive work | **Proposed** |
| Native Windows server | No WSL; needs ports of sockets, installer, paths and lifecycle, and has no tmux, so agents die on every server restart | Rejected for now |

## What exists and what is missing

Verified on 2026-12-16. `C` = `packages/core/src`, `D` = `apps/emdash-desktop/src`,
`F` = `D/core/features`, `WS` = `apps/workspace-server`.

| Area | Today | Gap |
|---|---|---|
| Several clients | Each socket gets its own session on one controller (`WS/src/wire/serve-socket.ts`) | No client identity |
| Worktrees, conversations | Host-owned and mirrored to every desktop | None |
| Projects, tasks, terminal names | Only in each desktop's SQLite (`D/core/services/app-db/node/schema.ts`) | **No shared copy** |
| Agent sessions | Keyed by `conversationId`; a second start attaches (`C/runtimes/tui-agents/node/runtime/runtime.ts`) | tmux identity includes desktop-local ids |
| Shell terminals | Key includes the desktop's own SSH connection id (`C/primitives/path/api/resource-key.ts`) | **Two desktops can never match** |
| Detached shells | Killed, tmux included, 5 minutes after the last viewer leaves (`WS/src/gateway/workspace-workers.ts`) | **Must persist** |
| Size | Last writer wins; published size resets to the spawn size on every output chunk | Needs an owner and a fix |
| Terminal queries | Every mounted xterm replies | Duplicate replies reach the program |
| Project close | `terminate` destroys sessions when tmux is off (`F/projects/api/node/project-provider.ts`) | Can kill the other computer's work |
| Server install | `install.sh` writes `~/.emdash`, the desktop reads `~/.ninebrains`; no artifact is published | **Install cannot succeed** |
| Host restart | No service unit; tmux off by default | Nothing returns after reboot |
| SSH host keys | No verification code found in `D` | Must be added |
| Image paste to remote | Types the local path into the remote terminal | Broken for remotes |
| Brain, lanes | Refuse SSH projects (`F/lanes/node/lane-service.ts`) | Out of scope |

## Architecture

```mermaid
flowchart LR
  Win[Windows desktop] -->|SSH over Tailscale| Sock
  Mac[Mac desktop] -->|SSH over Tailscale| Sock
  Phone[Phone web app, later] -->|HTTPS over Tailscale| Gate[Loopback gateway, later]
  subgraph WSL[Zephyr: WSL2 Ubuntu]
    Sock[Unix socket] --> Server[Workspace server, systemd user service]
    Gate --> Server
    Server --> Catalog[(Catalog: projects, tasks, terminals)]
    Server --> Existing[(Worktrees and conversations)]
    Server --> Tmux[tmux: agents and shells]
  end
```

### 1. Host

- WSL2 Ubuntu with systemd, its own `sshd` and its own `tailscaled`. Computers connect to the WSL
  machine's tailnet name, never to Windows' SSH server on port 22.
- Repos live on the Linux disk, not `/mnt/c`.
- `emdash-workspace-server service install` writes a systemd **user** unit with
  `KillMode=process`, so restarting the server leaves tmux running, and enables lingering.
- When the unit exists, the desktop's Start, Stop and Restart go through it.
- A Windows scheduled task starts WSL at boot and holds it open. The setup script reports sleep
  settings and changes them only with a flag.

**What survives**

| Event | Agents and shells |
|---|---|
| A computer closes, sleeps or loses network | Keep running |
| Server restart or update | Keep running in tmux; chat (ACP) sessions lose an in-flight turn |
| Zephyr reboots or WSL stops | Processes end. Tasks, names and conversations return; the user resumes an agent with one click |
| Zephyr sleeps | Everything pauses |

### 2. Catalog

A new host runtime, `catalog`, stores what is missing: projects, tasks, terminal names, and which
conversation belongs to which task. See [`01-contracts.md`](01-contracts.md).

Rules:

1. **The host is the only writer.** A desktop sends the change, waits for success, then updates its
   own row. Its SQLite is a mirror for remote projects and stays the authority for local ones.
2. **Updates are patches** containing only changed fields. Same-field conflicts are
   last-write-wins.
3. **IDs are shared.** Both desktops use the catalog's project, task and terminal ids.
4. **One project per repository.** The host matches on `repositoryWorkspaceId` and returns the
   existing project. A desktop holding a different id for it rewrites its local rows in one
   transaction.
5. **Deleted ids stay deleted.** The host keeps a tombstone, so a late create cannot revive one.
6. **Absence means deletion only from a trusted snapshot:** the same `hostId` as before, and the
   desktop has finished its first import. The host must also confirm it: the desktop offers the
   missing rows with `importBatch` and removes only those returned in `skippedDeleted`. A restored
   backup keeps the `hostId` but has lost rows; the host takes those back. Applying a deletion touches local rows only; it never
   kills a session or removes files.
7. **A new `hostId` means a wiped or different host.** The desktop keeps its rows and imports again.
8. **Worktrees and conversations stay where they are.** The catalog refers to them by id.

Shared: project name; task name, status, pin, archive, linked issue, workspace; terminal name and
shell. Per computer: sidebar order, open tabs, drafts, unread state, last-opened time, project
settings and automation definitions.

**First import.** On first connection, each desktop uploads its existing remote projects, tasks,
terminals and conversation links. The call can be repeated safely. The host's response maps any
project ids that changed.

### 3. Shared terminals

Every viewer sees the same output. One viewer is the **controller**:

| | Controller | Other viewers |
|---|---|---|
| Terminal size | Sets it | Render at the published size, scaled to fit, never larger than 100% |
| Keyboard and paste | Sent | First real input takes control, then is sent |
| Automatic terminal replies | Sent | Dropped |
| OSC 52 clipboard writes | Applied | Ignored |

- The first viewer gets control automatically. Taking over needs no approval.
- Control does not expire. If the controller disappears, the next person to type takes it.
- Background tabs never claim control or resize.
- A desktop that predates this feature sends no viewer id. It is accepted only while nobody holds
  control.
- This prevents accidents between one person's own devices. It is **not a security boundary**.

```
┌ claude · fix login ──────────────── ⌨ MacBook is typing · click to take over ┐
│ > running tests…                                                             │
└──────────────────────────────────────────────────────────────────────────────┘
```

Chat (ACP) sessions already share their queue and permission prompts. One fix is needed: attaching
from a second desktop must not overwrite the session's model and mode.

### 4. Safe teardown

- Closing a project or the app never stops a session on a shared host, whatever the tmux setting.
  Closing a terminal in the drawer is the exception: it closes on every computer and ends what is
  running, so the app asks first.
- Archive and delete apply to everyone. The delete dialog and a notice after archiving say so, and
  mention it when another computer is connected.
- While a shared host is offline its tasks cannot be created, renamed, pinned, archived or deleted.
  Those actions are disabled and give the reason.
- **Remove from this computer** hides a project locally. **Delete for everyone** removes it from
  the catalog. Neither deletes the repository folder.
- Stopping or updating the server warns when other clients are connected.

### 5. Versions

The catalog arrives in protocol **9.1.0**, an additive change. Desktops use it only when
`agreedMinor >= 1`; against an older server they behave as today. This is the first production use
of `agreedMinor`.

## Security

- **SSH host keys:** remember on first connection, block on change, and never offer a silent
  bypass. Ships before anyone is told to depend on a shared host.
- **Access to the socket is full access** to the host account, as today. The WSL user should hold
  only the credentials that agents need.
- **No new network listener** in the desktop build. The server stays on its Unix socket.
- **Agent credentials** live on Zephyr. Desktop GitHub tokens are not forwarded.
- **Hook endpoint:** its port and token become persistent so surviving agents can still report.
  The file is `0600`, the bind stays `127.0.0.1`, and the token is never logged.
- **Uploads** go to a server-chosen path under its state directory, with size and type limits. The
  client's filename is never used as a path.

### Phone client (held)

A loopback gateway in the workspace server, published with `tailscale serve`:

- Pair with a single-use QR code that expires in 10 minutes. The host stores only a hash of each
  device token, and any desktop can revoke a device.
- The gateway exposes an **allowlist**: the catalog, session status, output, input, control, and
  permission answers. It has no file, git, script, settings or lifecycle access.
- Browser WebSockets send `Origin`, which SEC-05 forbids for the Brain endpoint. The gateway
  therefore needs its own SEC entry with an exact origin allowlist.
- A phone can watch without taking control, so opening it does not shrink a desktop terminal.

The desktop build keeps this possible: viewers are generic, with an id and label, and shared state
already lives on the host.

## Non-goals

- Brain jobs and lanes on a remote host.
- macOS or native Windows as hosts.
- Moving running local agents onto Zephyr.
- Offline edits, or merging two edits to the same field.
- Several people sharing a host. This is one person with several devices.
- Syncing drafts, unread state, tab layout, project settings or automation definitions.
- Exactly one notification across devices. Both desktops may notify.

## Unverified assumptions

Job S0 tests these before lane A builds on them:

1. A scheduled task can start WSL before anyone signs in to Windows.
2. WSL stays up while only background services run.
3. `tailscaled` inside WSL works beside Tailscale on Windows.
4. `ssh2` socket forwarding works against WSL's `sshd`.
5. `KillMode=process` leaves tmux running.
6. The fork's server artifact builds and runs. No workflow run was found for it.
7. Claude and Codex stay logged in under a lingering user service.
