# Lane briefs

Give an agent this page's preamble plus its lane page. If a brief and
[`01-contracts.md`](../01-contracts.md) disagree, the contracts page wins.

## Preamble for every lane

Read first: [`00-design.md`](../00-design.md), [`01-contracts.md`](../01-contracts.md),
[`02-execution.md`](../02-execution.md), the repo's `AGENTS.md`, and your lane page.

- Work only in the worktree you were given and only on the paths your lane owns.
- Write a failing test first for each behavior listed under "Done when".
- Run focused tests while working. Before handing off, run typecheck, lint and tests for every
  package you touched, and `pnpm run format`.
- Log each edited file inherited from Emdash in `docs/UPSTREAM-PATCHES.md`.
- Commit with sign-off. Do not push, publish, merge, or touch Zephyr or real user data.
- Do not ask the user anything. If blocked, finish what you can and report exactly what is missing.

Hand off with: what changed; how it was verified, with commands and results; what it does not
establish; risks; follow-ups for other lanes.

| Brief | Lane |
|---|---|
| [`C0-contracts.md`](C0-contracts.md) | Contracts, fakes and wiring |
| [`A-host.md`](A-host.md) | Host service, packaging, Windows and WSL setup |
| [`B-catalog-host.md`](B-catalog-host.md) | Catalog runtime |
| [`C-catalog-desktop.md`](C-catalog-desktop.md) | Desktop mirror, import, gateway |
| [`D-sessions-host.md`](D-sessions-host.md) | Shared sessions on the host |
| [`E-sessions-ui.md`](E-sessions-ui.md) | Shared sessions in the app |
| [`F-operations.md`](F-operations.md) | Task, project and terminal operations |
| [`G-machines.md`](G-machines.md) | SSH trust and Machines UI |
| [`I-integration.md`](I-integration.md) | Two-client tests and fixes |
| [`M-phone.md`](M-phone.md) | Phone client (held) |
