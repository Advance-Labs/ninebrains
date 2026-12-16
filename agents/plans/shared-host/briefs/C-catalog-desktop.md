# C: desktop mirror, import and gateway

Models: `conversations/node/sync/` and `workspaces/node/sync/`. Read
`agents/risky-areas/database.md` first.

- **Schema.** Add the per-host state you need: last trusted `hostId`, import finished, and projects
  hidden on this computer. Use `pnpm run db:generate`, then update fixtures and migration tests.
- **Import before apply.** On connect: compare `hostId`; if new or unfinished, run `importBatch`,
  apply returned project ids, mark finished; only then apply snapshots.
- **Project id merge.** Move every table that references the old project id, in one transaction. List
  those tables from the schema, not from memory. Include settings and stored view state.
- **Apply snapshot.** Upsert projects, tasks, terminals and links. Remove local rows missing from a
  trusted snapshot, for that host only. Never call a host action from here. Respect hidden projects.
  A task may arrive before its workspace or conversation mirror does; tolerate either order.
- **Refresh.** Trigger the existing project, task and conversation update events so open windows
  change without a reload.
- **Gateway.** Implement `CatalogGateway`. Disconnected is `unreachable`, never
  `local`, unless the host was never shared; see the mode table in `01-contracts.md`.
- **Connecting a computer with no projects** must still load the catalog once Zephyr is connected.

**Done when:** DB tests cover first import, repeat import, merge, deletion, `hostId` change keeping
every row, local projects untouched, hidden projects staying hidden, and both arrival orders.
