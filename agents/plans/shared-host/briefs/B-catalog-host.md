# B: catalog runtime

Replace C0's in-memory storage with SQLite, following `runtimes/conversations/node/`.

- Generate migrations with a new `drizzle-catalog.config.ts` and the matching package script. Do not
  write them by hand.
- Store `hostId` in the same database, so data and identity are lost together.
- Keep tombstones permanently: kind, id, time.
- Publish the snapshot only after the transaction commits.
- Count open socket sessions in `src/wire/serve-socket.ts` and report `connectedClients` in health.

**Done when:** every semantic in contracts section 2 has a test, including canonical project,
immutable-field conflict, deleted id, cascade, no-op patch keeping its revision, atomic import, and
data plus `hostId` surviving a restart. A test has two clients on one server where one sees the
other's change through the live model.
