# A8: per-project `githubAccount` and `agentGitCredentials` with a fine-grained PAT

**Answer: yes, with limits. H-05a is not required.** Code read at `63323e647`, not run. Paths are
under `apps/emdash-desktop/src/` unless they start with `packages/`.

## How a PAT gets in

The overrides choose among connected accounts; they do not take a token
(`core/primitives/project-settings/api/project-settings.ts`: `githubAccount` is
`{kind:'account', accountId} | {kind:'none'}`; `agentGitCredentials` is
`effective-account | system | none`).

GitHub accounts connect by OAuth, device flow or **`gh` CLI import**
(`packages/plugins/src/integrations/impl/github/index.ts`). There is no paste-a-token field. The
import (`core/features/github/node/accounts/github-cli-account-import.ts`) runs
`gh auth status --json hosts --show-token`, checks each token with `GET /user`, and stores it as is,
with no token-type or scope check. A fine-grained PAT passes.

So for U-1 step 4: `gh auth login --with-token` with the builder PAT, **Import from GitHub CLI** in
the app, then `gh auth logout --user nb-bot`; same for the work PAT (which stays logged in). Accounts
are keyed `host:userId`, so `nb-bot` and `zordhalo` are separate, and importing the work PAT
**replaces** the OAuth token stored for `zordhalo`. `gh`'s own manual warns that fine-grained PATs
with `--with-token` "may cause confusing behaviour"; not tried here.

## What the credential server serves

- `core/features/github/node/services/git-credential-server.ts` resolves the account on every
  request and calls `getToken(host, {accountId})`. A dangling or host-mismatched pin returns 404,
  never another account (`github-api-auth-service.ts`, `resolveAccount`).
- The session env resets the host's helper list before adding ours
  (`packages/core/src/primitives/git-credentials/api/env.ts`, `injectEmdashHelper`), so no system
  helper answers for that host behind it.
- There is no fallback to the app's OAuth token.

## Limits (the helper is not everywhere)

1. **Only TUI agent sessions and terminals get it**
   (`conversations/node/tui-conversation-provider.ts`, `terminals/node/wire-controller.ts`). ACP
   chat sessions, their terminals (`packages/core/src/runtimes/acp/node/agent-ports/terminal-port.ts`),
   lifecycle scripts and `exec-runs` pass no `gitCredentials`, so git uses whatever the macOS user
   has configured. After U-1 step 3 that is the work PAT or nothing, never an admin token.
2. **No account resolved means native behavior**: `resolveSessionSpec` returns `undefined`
   (no pin and no default, or a broken pin). Pin every project; do not rely on inference.
3. **Remote (SSH) hosts** never get the helper.
4. **`gh` is not covered.** It uses its own login (the work PAT), so a ninebrains lane cannot open a
   PR with `gh` (U-1 step 11). Use the API with `git credential fill`, or the web UI as `nb-bot`.
5. A process of the same macOS user can read another session's port and nonce and fetch that
   project's PAT. Both PATs are allowed on that user, so this matches the design's boundary.

U-1 step 4's `git credential fill` check proves the TUI path only.
