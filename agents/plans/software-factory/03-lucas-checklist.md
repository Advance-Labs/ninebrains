# Lucas checklist

Only Lucas can do these. Agents must not change branch protection, rulesets, Environments, runner
groups, org settings, app installations, connectors or tokens, and must not do these steps for him.
Tick each box in the PR that updates `STATUS.md`. Each section says what it gates and roughly how
long it takes.

Identities after this checklist (decisions R1-6, R1-30, R2-5, R2-7, R3-2, R3-4, R4-3, R4-9, R5-2, R5-19):

| Identity                                                 | Holds                                                                                                                                                                                         | Used by                                                                                                                                                                       | Never                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Lucas admin                                              | `admin:org`, `repo`, `workflow`                                                                                                                                                               | The GitHub **web UI** only, from a **separate macOS user** or another device (a browser profile on this user is not enough: an unsandboxed Codex lane can start Chrome on it) | Any CLI, browser profile or keychain on the macOS user that runs agents, the host, the app, `agent-browser` |
| Lucas **work PAT**                                       | Fine-grained, selected **private** repos (buildcode and the others you work in), **never ninebrains**; Contents and Pull requests write, Metadata read; no Workflows, Administration, Secrets | `gh` and git on this Mac; the app's credential for non-ninebrains projects                                                                                                    | ninebrains; any repo where an approval by you is a control                                                  |
| `nb-bot` **web login** (password, 2FA, browser sessions) | Everything `nb-bot` can do, including minting tokens                                                                                                                                          | Creating and rotating its PATs, from the **separate macOS user** or another device only                                                                                       | The macOS user that runs agents: no password in its keychain, no session in any of its browser profiles     |
| `nb-bot` builder PAT                                     | Contents and Pull requests write, Issues read on **ninebrains only**; **no** Workflows, Administration, Secrets                                                                               | The app's credential for the ninebrains project (every agent lane type); desktop main for factory pushes and stage-B GitHub reads; build-swarm lanes                          | Factory job workers (they hold nothing)                                                                     |
| **Ninebrains Sentinel** App                              | Checks, Metadata, Pull requests read; Issues read and write (write only for comments, narrowed inside `send()`); installed on **selected** repos                                              | Host monitor only                                                                                                                                                             | The desktop, pushing, merging                                                                               |
| Linear **OAuth app actor**                               | `read` and `comments:create` only                                                                                                                                                             | Host monitor only                                                                                                                                                             | Your own Linear key, anywhere on the host                                                                   |

No token of yours is ever placed on the host (R5-19).

The work PAT leaves the other repos where they are today (no rulesets on a Free org's private repos):
an agent there can push and open PRs, as now, but nothing it can reach approves a ninebrains PR as
you. That residual risk is recorded in `STATUS.md`.

## U-1. Before anything is switched on (stage A, ~105 min)

The build itself does not wait for this: stages A–C are written by developer sessions like the ones
you run today, and you review and merge their PRs (R6-sec-B1). Finish U-1 **before you flip any flag
(R-A, R-B) or build `nb-host`**: until then every session can reach your admin `gh` token and the
app's OAuth grant, which is acceptable while you supervise them and not for unattended workers. Doing
it earlier is better. S0-a runs first and tells you whether the app takes a PAT per project (A8); if
it does not, apply H-05a's patch in step 4. Once the `main` ruleset (step 7) exists, merge or reopen
as `nb-bot` any build PR opened under your own login: you cannot approve your own PR.

1. [ ] **Create `nb-bot`** **from the separate macOS user or another device**, never this user: a
       machine user, org member with write on **ninebrains only**. Its password, 2FA and every web
       session stay there (R5-2). Create its
       fine-grained **builder PAT** (Contents and Pull requests read/write, Metadata read, Issues
       read; no Workflows, Administration, Secrets or Environments), limited to ninebrains. (15 min)
2. [ ] **Create your work PAT** (table above). Expiry 90 days; note the date in `STATUS.md`. (5 min)
3. [ ] **Take the admin identity off this macOS user.** Rotate the current `gho_` token; run
       `gh auth logout` for every host in the default config; delete `~/.config/gh-admin` if it
       exists; remove GitHub tokens from the login keychain (`security delete-internet-password -s
   github.com`); sign GitHub out of every browser profile on this user. Then `gh auth login
   --with-token` with the **work PAT**. Do admin work in the web UI from a separate macOS user
       (System Settings → Users & Groups → add a standard user) or another device. (20 min)
4. [ ] **Ninebrains app credentials.** In GitHub → Settings → Applications → Authorized OAuth Apps,
       revoke the app's grant. In the app, set the ninebrains project's GitHub credential to the
       builder PAT and every other project's to the work PAT (or apply the H-05a patch first, if
       S0-a said so). Run `git credential fill` from a ninebrains lane and from a buildcode lane and
       confirm each returns its PAT. (15 min)
5. [ ] **Everything that acts as you on GitHub, from any lane** (not only ninebrains lanes):
   - claude.ai → Settings → Connectors: disconnect GitHub (or reconnect it with the work PAT if
     a connector supports a token). Keep Linear (your tracker).
   - **Composio**: remove its GitHub and Slack connections, or reconnect GitHub with the work PAT.
   - **Claude Code plugins** with MCP servers (`/plugin` list): the github plugin reads
     `GITHUB_PERSONAL_ACCESS_TOKEN`; make sure that env var, wherever it is set (shell profile,
     `~/.claude/settings.json` `env`), holds only the work PAT, or disable the plugin.
   - `~/.claude.json` MCP servers and Codex's `~/.codex/config.toml` `[mcp_servers]`: remove any
     that hold a GitHub token or switch them to the work PAT.
   - Linear → Settings → Integrations → GitHub: remove ninebrains from the connected repos.
     Then ask a non-ninebrains lane and a Codex lane to approve a ninebrains PR; both must fail
     (F1). (20 min)
6. [ ] Add `* @zordhalo` as the first line of `.github/CODEOWNERS` with the web UI editor, committed
       straight to `main` (before the ruleset exists, so no review is needed). (3 min)
7. [ ] **Ruleset on `main`**: require a pull request with **1 approval**, **Require review from Code
       Owners**, **Dismiss stale approvals when new commits are pushed**; require status check
       `ci-ok` from **GitHub Actions**; require branches to be up to date (**leave this off** if
       S0-a found that GitHub's Update branch dismisses your approval); block force pushes and
       deletions; **bypass list empty** (you included). Leave "require approval of the most recent
       reviewable push" off so you can still approve after pushing a patch onto a lane PR. (10 min)
8. [ ] **Tag and release rulesets**: only you may create, update or delete `v*` and
       `workspace-server/*` tags; a ruleset restricting creation of `release/**` branches to you, with
       the same protections as `main`. Settings → General → Releases: turn on **immutable
       releases**. (7 min)
9. [ ] Settings → Actions → General: **Workflow permissions: read-only**; turn **off** "Allow GitHub
       Actions to create and approve pull requests". Settings → Code security: turn on **secret
       scanning** and **push protection**. Watch the bypass alerts they email you: anyone who can push,
       the builder PAT included, can bypass a block through the REST API, and delegated bypass needs
       paid Secret Protection (A14). So this catches mistakes; it does not stop a lane. (7 min)
       9b. [ ] **Release Environment** (moved here from U-2, R5-2; **do it before step 7**, right after
       step 6, so the workflow edit can go straight to `main`): create Environment **`release`** with
       deployment branches `main` and tags only and you as required reviewer. Move Apple, Azure,
       `CSC_*` and `NINEBRAINS_UPDATE_SIGNING_KEY` from repo secrets into it. Then, in the web UI
       editor, add `environment: release` to each job S0-a listed in `release.yml` (and the other
       release workflows) that reads those secrets, committed straight to `main`. A same-repo pull
       request run gets repo secrets (today's exposure); do this step first if you only have 15 min. (15 min)
10. [ ] **SSH keys that reach admin.** The `IdentityFile` for `Host zephyr` and the other `advlabs`
        hosts in `~/.ssh/config`, and the key for host `admin` on `nb-host`, must prompt every use: a
        FIDO `ed25519-sk` key, or a passphrase that is **not** loaded into `ssh-agent` (remove
        `AddKeysToAgent`/`UseKeychain` for those hosts). Check with `ssh -o BatchMode=yes zephyr
    true`, which must fail. The `dev` key may stay as it is. (15 min; do it before U-4)
11. [ ] **Record U-1** with a PR from `nb-bot` that you approve (R7-op-B1: the step 7 ruleset blocks a
        direct commit, and you cannot approve your own PR). Ask a ninebrains lane (it holds the builder
        PAT) to open a PR that sets the `STATUS.md` row to "U-1 done <date>" and notes the work PAT's
        expiry; or edit the file as `nb-bot` in the web UI on the separate user and propose the change.
        Then **approve and merge it yourself** in GitHub Mobile or the admin user. The proof is that
        merged PR carrying an APPROVED review by `zordhalo`, submitted after steps 1–5, when nothing on
        the agent user can review as you. A `STATUS.md` line without it changes nothing, and no flag
        flips until it exists. (3 min)

Your new daily merge flow (also in R-03's guide, R5-23): PRs from agents are authored by `nb-bot`.
This macOS user no longer has a GitHub web session, so read, approve and merge in **GitHub Mobile on
your phone** (sign in there as yourself; it is "another device"). For a diff too big for the phone,
fast-user-switch to the separate macOS user and use the web UI there. Budget ~12 minutes a PR
including the switch. PRs that touch security-sensitive paths say so at the top; read those closely.
Private client-repo PRs (buildcode and others): read them with `gh pr view` / `gh pr diff` (work PAT)
on this user, or on the phone; do not sign GitHub back in to a browser here. For a ninebrains change you wrote yourself, push it with the builder PAT and open
the PR as `nb-bot`, then approve it as yourself in the web UI. Workflow-file changes: open the PR as
`nb-bot` without them, then add the patch commit in the web UI's editor as yourself and approve.
Other repos: unchanged, with the work PAT.

## U-2. Protect releases (stage B, ~15 min)

- [ ] Apply H-07's patch files onto the lane's PR branch through the web UI after reading them. The
      PR stays `nb-bot`'s, so you can still approve it as code owner. (10 min)
- [ ] Org → Actions → Runner groups: `advlabs` available to **selected private repositories only**;
      ninebrains not on the list. Org → Actions: "Require approval for all outside collaborators".
      (3 min)
- [ ] Point the `~/.claude` heavy-job hook at `tooling/scripts/gated.mjs` once H-06 merges. (2 min)
- [ ] Merge or close PR #210 (`docs/cloud-host`); O-01 builds on its `cloud-init.yaml`. (5 min)

## U-3. Roadmap execution (stage B, ~5 min)

No Linear key on the desktop (R4-9): Linear issues reach the factory only as proposals from the host
monitor in stage C. Until then, start Linear work by hand.

- [ ] Confirm the builder PAT includes Issues read (intake reads issue timelines with it). (2 min)
- [ ] Mac: on AC power, `sudo pmset -c sleep 0` or run `caffeinate -s` while the factory works
      overnight (`caffeinate -s` does not stop clamshell sleep without an external display). Jobs the
      Mac's sleep interrupts are requeued, so this is about throughput, not safety. (2 min)

## U-4. Host, phone and monitor (stage C, ~60 min plus S0-b)

- [ ] S0-b on your phone first (it gates C0-C): install the throwaway test PWA, accept
      notifications, run the WebAuthn test, report push-while-locked, the visible weekly-check
      notification, `signCount` and the BE/BS flags. (30 min)
- [ ] SSH keys (U-1 step 10) if not done yet. (15 min)
- [ ] Create GitHub App **Ninebrains Sentinel**: Checks, Metadata, **Pull requests: read**;
      **Issues: read and write**; no Contents, no Pull requests write. All four reads are required:
      if one is missing GitHub refuses every token and the monitor stays at `auth_expired`.
      Install on **selected repositories**: ninebrains and the repos you want watched. Add a client repo (buildcode) only if you accept that its issue and PR
      text reaches triage on the host. Its Issues write could edit, label or close issues on those
      repos if the host were compromised (SEC-54). Its key goes **only** in the host secret store as
      `github-sentinel-app.pem`. (15 min)
- [ ] Slack: create an app in your work workspace with a **bot** token (`xoxb-`; scopes
      `channels:history`, `groups:history`, `im:history`, `im:read`, `chat:write`); invite it to the channels to
      watch. Host secret store: `slack-bot-token` (plus `slack-app-token` if S0-a picked Socket
      Mode). **If that workspace belongs to a client and app
      creation needs their admin, skip this box**: the Slack source stays off and R-C does not wait
      for it. (10 min)
- [ ] Linear: an **OAuth app** installed with `actor=app` and only the `read` and `comments:create`
      scopes (never your own key, never a bot user's API key, which has member write), with access to
      team `ADV`. Host secret store: `linear-api-key`. The monitor
      refuses to send if the key's viewer is you. Create the label `factory:ready` in `ADV`: an issue
      with it becomes a proposal in Mission Control. (5 min)
- [ ] Triage: `claude setup-token` with your subscription account; store it as
      `/var/lib/ninebrains-triage/secrets/claude-triage-token` on the host. If you had made one
      before (for S0-b or a test), revoke it first. Rotate it on every rebuild. (5 min)
- [ ] Dead-man: one healthchecks.io-compatible check, period 5 min, **grace 10 min**, alerts by
      **email only** (no phone integration); pause it during planned maintenance. Its ping URL in
      the host secret store as `dead-man-url`. Host problems reach you only this way; nothing about
      the host is pushed to the phone (R5-17). (5 min)
- [ ] Nothing to do for backups (R5-11): the installer mounts the shared folder for `dev`, which backs
      up `catalog.db` there daily (14 kept). `factory.db` is never backed up; after a rebuild it
      starts empty and you re-pair the phone.
- [ ] Server artifact: before each install or upgrade, run `gh attestation verify <file> --repo
    <org>/ninebrains` on your Mac and put the file's SHA-256 in `host.env` (or pass it to `upgrade
    --sha256`). The host trusts only that hash (R5-10). (3 min each time)
- [ ] Tailscale: - Tag `tag:nb-host` (owner: you). ACL: only your Mac may reach `nb-host` (443 and 22) and only
      your phone (443); **`tag:nb-host` may open no connection to any tailnet node**. - Confirm the `advlabs` runner VMs are not on the tailnet (or are tagged and denied). - Do not set a Tailscale operator on `nb-host` (or set it to `admin`, never `dev`). - The seed's auth key: **single-use, pre-approved, tagged `tag:nb-host`, not ephemeral**
      (an ephemeral node is deleted after it goes offline, so a reboot would mean re-pairing).
      Tagged nodes have key expiry off; check it in the admin console. - Use the `nb-host` name for nothing but the factory gateway. On the phone, turn on Tailscale
      **VPN On Demand** so the PWA reaches the host after a restart. (20 min)
- [ ] Zephyr: `setup-vbox.ps1` registers the S4U "Start nb-host VM" Task Scheduler task (as for the
      other four VMs) and the break-glass SSH forward `127.0.0.1:2228 → 22`; it changes no power
      setting and only reports Zephyr's current sleep state. Add `Host nb-host-admin` (HostName
      127.0.0.1, Port 2228, User admin, ProxyJump zephyr, your FIDO admin key) to `~/.ssh/config` and
      check `ssh nb-host-admin true` prompts and works. Note in `STATUS.md` that `nb-host`'s disks are
      not encrypted at rest on Zephyr, which also runs the CI runner VMs. (10 min)

## Every stage: merge lane PRs (~12 min each, ~17 in stage C)

- [ ] Read each diff and merge in GitHub Mobile, or the web UI on the separate macOS user. Never run a PR branch's `merge-pr.mjs`. No
      `security-reviewed` label in v1 (decision R3-25).

## Stage D. Before auto-land (H-02, H-04, H-08, H-09, K-04, K-05)

- [ ] At least 20 factory PRs on ninebrains with auto-land off; at least 80% merged unchanged
      (Mission Control stats).
- [ ] Browser tests either fixed or quarantined by you, with an owner and expiry (agents may not add
      quarantines).
- [ ] Say go for stage D. After K-04 merges, turn on Settings → Factory → "Land low-risk changes
      automatically" per repo. The app refuses if it cannot read a no-bypass ruleset requiring
      `ci-ok` on the target branch.
- [ ] Later, if you want the macOS host: run S0-c on the Mac and report whether tmux survived. (10 min)
