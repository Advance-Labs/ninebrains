# C0: contracts, fakes and wiring

Everyone else builds on this, so it lands first and alone.

1. Add everything in [`01-contracts.md`](../01-contracts.md): protocol 9.1.0, `features.ts`, the
   catalog API, the session-control primitive, the session contract additions,
   `terminalSessionKey`, and the desktop gateway port with an in-memory fake.
2. Define an upload procedure on `tuiAgentsContract` and `terminalsContract` for images pasted into
   a remote terminal. Reuse the existing Wire file-upload mechanism (see ACP attachments). It
   returns the absolute host path. Document its final shape in `01-contracts.md`.
3. Make the desktop able to read the negotiated minor per host, through the host runtime service.
4. Wire the catalog worker into the server: package exports, build entries, worker manifest, worker
   graph, state path, controller. Give the runtime an in-memory implementation with correct
   semantics; lane B replaces its storage.
5. Stub new procedures so everything typechecks: `takeControl` and upload may return a typed error.

**Done when:** schema round-trip tests pass; `decideResize` covers every row of its table;
`terminalSessionKey` is equal for two different host refs; an old client without the new fields
still parses; workspace-server tests and repo typecheck pass.
