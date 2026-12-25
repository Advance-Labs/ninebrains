# S0: spikes for unverified assumptions

**Owns:** `agents/plans/software-factory/spikes/` _(new)_: one short markdown result per spike, plus
throwaway test files that never ship. **Heavy:** no. **Depends on:** approval (S0-a, stage A); I-B
(S0-b, first job of stage C; C0-C waits for it); R-C (S0-c, only for the best-effort macOS host).
S0-d and A11 were dropped (R5-18): Zephyr's S4U Task Scheduler task already autostarts its VMs.

Each spike answers one row of [Unverified assumptions](../00-design.md#unverified-assumptions) with
evidence, and says which lane changes if the answer is no.

**S0-a (agent, docs and code read only).** A supervised session with no `gh` write and no changes
beyond `spikes/`; it runs before U-1 because U-1 uses its answers. From the vendors' current docs (use
Context7 or the official pages;
cite URLs and the date read):

- A4: can a Slack **bot** token read `conversations.history` for DMs to it and in public and private
  channels it was invited to, without a user token? Rate-limit tier for `conversations.history` for a
  non-Marketplace app?
- A4 also: does the bot read need Socket Mode (an `xapp-` app token, then `slack-app-token` joins
  `secretNames`) or plain Web API polling?
- A5 is dropped (R5-19). Instead confirm the GraphQL `search(type: ISSUE, query: "involves:<login>")`
  and repo events read with an App installation token, and the conditional-request rate-limit rules.
- A13: can a fine-grained PAT with Metadata read call `GET /repos/{o}/{r}/collaborators/{u}/permission`
  and get `admin`? (J-03's live maintainer check, R5-4.)
- A14: is **delegated bypass** for push protection available to an org on the Free plan for a public
  repo? (U-1 step 9.)
- For U-1 step 9b: list every job in `.github/workflows/release*.yml` that reads an Apple, Azure,
  `CSC_*` or `NINEBRAINS_UPDATE_SIGNING_KEY` secret, with the exact `environment: release` line to add
  under each `jobs.<id>:`.
- A6: can a repository ruleset require Code Owners review with 0 other required approvals, and does
  the PR author's own approval count? Do installation access tokens accept a narrowed `permissions`
  and `repositories` parameter? Does "Dismiss stale approvals" plus 1 required approval stop a PAT
  holder from merging their own PR (F22)? Does GitHub's "Update branch" (a merge commit pushed by
  GitHub) dismiss an existing approval under "Dismiss stale approvals"? If yes, U-1 leaves "require
  branches to be up to date" off for v1.
- A7: which permission reads a ruleset's bypass actors through the API (for held K-04)? Can a
  fine-grained PAT with Contents read call `GET /repos/{o}/{r}/rules/branches/{b}`?
- A8 (code read, first job of wave A0, it gates U-1): do the per-project `githubAccount` and
  `agentGitCredentials` overrides accept a fine-grained PAT, and does the credential server then
  serve nothing else (no fallback to the app's OAuth token) for that project? If not, H-05a.
- A9: which Claude Code setting or flag stops claude.ai connectors loading in a session (alongside
  `--strict-mcp-config`)? If none, H-05 uses a separate `CLAUDE_CONFIG_DIR`.

**S0-b (User, on the phone; agent prepares).** Write a single static page plus service worker in
`spikes/s0b/` and a short Node script on the approved dependencies, **`@simplewebauthn/server` and
`web-push`** (the code N reuses; not hand-rolled `node:crypto`), that (1) registers a
WebAuthn platform credential with `userVerification: 'required'`, verifies one assertion, and prints
the `signCount` on registration and on each assertion and the BE/BS flags, and (2) subscribes to Web
Push and sends one encrypted push, then a `test` push the page shows as a **visible** notification
(record whether iOS keeps the subscription after it), and (3) logs the `Host` and `Origin` headers
the backend receives behind `tailscale serve`, and whether `tailscale serve` proxies to a Unix
socket backend (A10), and (4) records whether the node's ephemeral flag and key expiry are readable
from the host (`tailscale status --json` or `tailscale debug`), so `doctor` can check them (A12).
Also (5): a one-off script that counts, over Lucas's last 14 days of agent status records in
`emdash4.db` (read-only copy), how many `awaiting-input` blockers came from ACP sessions vs Claude
TUI sessions, and records the share in `STATUS.md` (R5-9). Write the exact steps Lucas runs: start it on a Linux box he owns
behind `tailscale serve`, add it to the iPhone home screen, lock the phone, trigger the push; then
restart the phone and confirm the PWA reaches the host with Tailscale **VPN On Demand** on. Record
his reported results.

**S0-c (User on the Mac; agent prepares).** A script that installs a LaunchAgent under a test label
with `AbandonProcessGroup`, starts a process that launches `tmux -L s0c new -d sleep 600`, stops the
agent, and checks the tmux session is still alive; then removes everything. Lucas runs it.

**Done when:** each of A1–A14 (except the dropped A5 and A11) has a result file stating yes, no or partial, with evidence (doc URL and
quote, or Lucas's reported output), and any "no" names the fallback from the design table.
