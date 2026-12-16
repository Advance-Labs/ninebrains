# Contracts

Job **C0** landed these types. They are frozen: a lane that needs a change files a request with the
orchestrator and waits. The code is authoritative; this page explains it.

Import from `@emdash/core/workspace-server`, `@emdash/core/primitives/session-control/api`,
`@emdash/core/runtimes/catalog/{api,node}` and `@emdash/core/runtimes/{terminals,tui-agents}/api`.

## 1. Protocol

`packages/core/src/workspace-server/versions/index.ts`: `PROTOCOL_VERSION` `9.0.0` → `9.1.0`. Every
change here is additive. New fields on existing schemas are `.optional()`.

```ts
// packages/core/src/workspace-server/versions/features.ts
export const SHARED_HOST_MIN_MINOR = 1;
export function supportsSharedHost(agreedMinor: number): boolean {
  return agreedMinor >= SHARED_HOST_MIN_MINOR;
}
```

- `wireHealthSchema` gains `connectedClients: z.number().int().nonnegative().optional()`, counting
  open socket sessions, including the caller's. C0 adds the field only; lane B fills it in. Absent
  means unknown, not zero.
- `catalog` mounts directly on `workspaceWireContract`, beside `portForwards`. It is **not** added
  to `hostRuntimesDefinitions`, so local desktop workers are unaffected.

**Reading the negotiated minor per host:** `hosts.get(host)?.runtime.agreedMinor()`, on
`HostRuntimeAccess` in `apps/emdash-desktop/src/core/services/hosts/api/node/host-runtime.ts`.

| Result | Meaning |
|---|---|
| `hosts.get(host)` is undefined, and the host is local | `local` |
| `agreedMinor()` is undefined, and this desktop has sent the host an import | Not ready: `unreachable`, never `local` |
| `agreedMinor()` is undefined, and it never has | `unsupported`: today's local behavior, until the first import |
| A number | `supportsSharedHost(minor)` decides between `shared` and `unsupported` |

## 2. Catalog

Location: `packages/core/src/runtimes/catalog/{api,node}`, shaped like
`packages/core/src/runtimes/conversations/`. Timestamps are Unix milliseconds. Desktop SQLite stores
text timestamps, so lane C owns the conversion.

```ts
const base = {
  id: z.string().min(1),
  createdAt: z.number().int(),
  updatedAt: z.number().int(), // host clock
  revision: z.number().int().positive(), // +1 on each accepted change
};

export const catalogProjectSchema = z.object({
  ...base,
  repositoryWorkspaceId: z.string().min(1), // unique among live projects
  name: z.string().min(1),
});

export const catalogTaskSchema = z.object({
  ...base,
  projectId: z.string().min(1),
  name: z.string().min(1),
  status: z.string().min(1), // opaque to the host
  statusChangedAt: z.number().int(),
  isPinned: z.boolean(),
  archivedAt: z.number().int().nullable(),
  linkedIssue: z.unknown().nullable(), // opaque versioned JSON
  workspaceId: z.string().nullable(), // null until the worktree exists
  type: z.string().min(1), // 'task' | 'automation-run' today
  automationRunId: z.string().nullable(),
});

export const catalogTerminalSchema = z.object({
  ...base,
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  name: z.string().min(1),
  shellId: z.string().min(1),
});

export const catalogConversationLinkSchema = z.object({
  conversationId: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  isInitialConversation: z.boolean(),
});

// One state, so a reader never sees a task without its project.
export const catalogSnapshotSchema = z.object({
  hostId: z.uuid(), // created once, stored with the data
  projects: z.record(z.string(), catalogProjectSchema),
  tasks: z.record(z.string(), catalogTaskSchema),
  terminals: z.record(z.string(), catalogTerminalSchema),
  conversationLinks: z.record(z.string(), catalogConversationLinkSchema),
});

export const catalogKindSchema = z.enum(['project', 'task', 'terminal', 'conversation-link']);

export const catalogErrorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('not-found'), kind: catalogKindSchema, id: z.string() }),
  z.object({ type: z.literal('deleted'), kind: catalogKindSchema, id: z.string() }),
  z.object({ type: z.literal('conflict'), kind: catalogKindSchema, id: z.string(), field: z.string() }),
  z.object({ type: z.literal('io'), message: z.string() }),
]);
```

```ts
export const catalogContract = defineContract({
  records: liveModel({
    key: z.void().optional(),
    states: { snapshot: liveState({ data: catalogSnapshotSchema }) },
  }),
  importBatch: fallible({ input: importBatchInputSchema, data: importBatchResultSchema, error: catalogErrorSchema }),
  createProject: fallible({ input: createProjectInputSchema, data: catalogProjectSchema, error: catalogErrorSchema }),
  updateProject: fallible({ input: updateProjectInputSchema, data: catalogProjectSchema, error: catalogErrorSchema }),
  createTask: fallible({ input: createTaskInputSchema, data: catalogTaskSchema, error: catalogErrorSchema }),
  updateTask: fallible({ input: updateTaskInputSchema, data: catalogTaskSchema, error: catalogErrorSchema }),
  createTerminal: fallible({ input: createTerminalInputSchema, data: catalogTerminalSchema, error: catalogErrorSchema }),
  updateTerminal: fallible({ input: updateTerminalInputSchema, data: catalogTerminalSchema, error: catalogErrorSchema }),
  linkConversation: fallible({ input: catalogConversationLinkSchema, data: catalogConversationLinkSchema, error: catalogErrorSchema }),
  remove: fallible({ input: removeInputSchema, data: z.void(), error: catalogErrorSchema }),
});
```

Types drop the `Schema` suffix: `CreateTaskInput`, `CatalogTask`, `CatalogError`.

| Input | Shape |
|---|---|
| `create*Input` | The record without `updatedAt` and `revision`. `createTaskInput` adds `conversationLinks: catalogConversationLinkSchema[]`, written in the same transaction |
| `updateProjectInput` | `{ id, patch: { name? } }` |
| `updateTaskInput` | `{ id, patch: { name?, status?, isPinned?, archivedAt?, linkedIssue?, workspaceId? } }` |
| `updateTerminalInput` | `{ id, patch: { name? } }` |
| `removeInput` | `{ kind: 'project' \| 'task' \| 'terminal' \| 'conversation-link', id }` |
| `importBatchInput` | `{ projects, tasks, terminals, conversationLinks }`, arrays of create shapes. Tasks carry no `conversationLinks` of their own |
| `importBatchResult` | `{ projectIds: Record<string, string>, skippedDeleted: { kind, id }[] }` |

Semantics:

- **Create is idempotent.** Same id and same immutable fields returns the current record. A
  different immutable field returns `conflict`. A tombstoned id returns `deleted`, as does a
  tombstoned parent. Immutable:
  `repositoryWorkspaceId`, `projectId`, `taskId`, `type`, `automationRunId`, `shellId`.
- **`createProject` is canonical.** If a live project already has that `repositoryWorkspaceId`, it
  returns that one, possibly with a different id. Callers must use the returned id.
- **Updates change only fields present in `patch`.** The host sets `statusChangedAt` when `status`
  changes. An identical patch is a no-op and keeps `revision`.
- **`remove` is idempotent**, cascades to children, and writes tombstones for the projects, tasks and
  terminals it removes. It never touches sessions, worktrees or conversations.
- **A cascade does not tombstone conversation links.** Deleting a task can keep its conversations,
  which may then be linked to another task. A late link to the deleted task still returns `deleted`
  for the task. Removing a link directly does write a tombstone.
- **`linkConversation` moves** a conversation that is linked elsewhere.
- **`importBatch` is one transaction.** Existing records win over imported ones. Children follow
  their project to its canonical id. `projectIds` maps every accepted project, unchanged ids
  included. Items that were deleted, or whose parent was, are reported in `skippedDeleted`.
- Missing parents return `not-found`; in `importBatch` that fails the whole batch. A child whose
  `projectId` differs from its task's returns `conflict` on `projectId`.
- Every mutation commits to disk before the snapshot publishes.

These rules are pure functions in `api/operations.ts`: each takes `CatalogData` (snapshot plus
tombstones), an input and the time, and returns the result with a `CatalogChange` to write, or null.
`CatalogRuntime` commits that change through a `CatalogStore` and then publishes.

**Lane B** replaces `createInMemoryCatalogStore()` in `node/component.ts` with a SQLite
`CatalogStore` (`load`, `commit`, `close`) at `config.databasePath`, which is
`<state>/catalog.db`. Until then every server start has a new `hostId` and an empty catalog.

## 3. Session control

Location: `packages/core/src/primitives/session-control/api`. It is a pure primitive,
because runtimes may not depend on each other.

```ts
export const sessionViewerSchema = z.object({
  viewerId: z.string().min(1).max(128), // the desktop's persistent client id
  label: z.string().min(1).max(64), // "MacBook Pro"
});

export const sessionControllerSchema = sessionViewerSchema.extend({
  since: z.number().int(),
});

/** Makes `viewer` the controller; one that already holds control keeps its record. */
export function claimControl(
  controller: SessionController | null,
  viewer: SessionViewer,
  now: number
): SessionController;

/** Null when the request should be ignored. */
export function decideResize(
  controller: SessionController | null,
  viewer: SessionViewer | undefined,
  now: number
): { controller: SessionController | null } | null;
```

| Current controller | Request from | Result |
|---|---|---|
| None | Viewer A | Apply; A becomes controller |
| None | No viewer id (old client) | Apply; still none |
| A | A | Apply |
| A | B, or no viewer id | Ignore; return success |

Added to **both** `terminalsContract` and `tuiAgentsContract`:

```ts
// session state
controller: sessionControllerSchema.nullable().optional(),
// resize and start inputs (and resume, which shares the start input)
viewer: sessionViewerSchema.optional(),
// new procedures; the key is `{ key: TerminalKey }` or `{ conversationId }`
takeControl: fallible({
  input: sessionKey.extend({
    viewer: sessionViewerSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  data: z.void(),
  error, // terminals: not-found | terminal-runtime-error; TUI: not-found | runtime-unavailable
}),
uploadImage: uploadFile({
  input: sessionKey,
  accept: SESSION_IMAGE_MIME_TYPES, // png, jpeg, gif, webp
  maxSize: SESSION_IMAGE_MAX_BYTES, // 25 MiB
  result: z.object({ path: z.string().min(1) }), // absolute path on the host
  error: sessionImageUploadErrorSchema,
}),
```

`takeControl` sets the controller and resizes as one step. `sendInput` is unchanged and unchecked,
because prompt injection and automation use it. Gating keystrokes is the renderer's job.

- **`controller` has three states.** A record: that viewer is in control. `null`: nobody yet.
  Absent: this host has no session control, as with a local worker or an older server. When it is
  absent the app must behave as before and call neither `takeControl` nor `uploadImage`, which an
  older server does not have. Lane D must therefore publish `null`, not omit it, and only on the
  server, so local sessions stay absent.
- **`viewer` on start** makes that viewer the controller only if the call spawns the session.
  It is dropped from persisted TUI intents.
- **Upload errors:** `not-found`, `upload-unavailable` (no upload directory, as in local workers),
  `upload-rejected` (the bytes are not an accepted image) and `io`. A wrong declared type or an
  oversized file fails earlier, as a `WireError`. The client's file name is never used in the path.
- **Stubs:** until lane D lands, both controllers return `terminal-runtime-error` or
  `runtime-unavailable` for `takeControl`, and `upload-unavailable` for `uploadImage`.

### Viewer identity and the renderer

`(await getHostClient()).getViewerIdentity()` returns this desktop's `SessionViewer`. `viewerId` is
the persistent desktop client id already sent in the host handshake; `label` is the computer name.
Both are constant for the life of the process, so fetch once. The **renderer passes `viewer`
explicitly**; the desktop controllers forward it unchanged and never add one, so a hidden pane or a
background start can leave it out.

| Desktop procedure | Addition |
|---|---|
| `terminals.create`, `terminals.hydrate` | `viewer?` in; `sessionKey` out, beside `key` |
| `terminals.resize` | `viewer?` |
| `terminals.takeControl`, `terminals.uploadImage` | New, keyed by `{ workspaceId, terminalId }` |
| `terminals.sessions` | New live model, keyed by `{ workspaceId }`, listing the whole host's sessions |
| `conversations.createConversation`, `conversations.hydrateConversation` | `viewer?` |
| `conversations.tui.start`, `.resume`, `.resize` | `viewer?` |
| `conversations.tui.takeControl`, `conversations.tui.uploadImage` | New, keyed by `{ conversationId }` |

Find a terminal's state with `findTerminalSession(list, sessionKey)`. Conversation state is already
in `conversations.tui.sessions`, keyed by conversation id.

## 4. Terminal identity

Desktops send different `workspace.host` values for the same machine. The **host** ignores it:

```ts
// packages/core/src/runtimes/terminals/api/session-key.ts
/** Stable for a terminal on this host, whichever desktop asks. */
export function terminalSessionKey(key: TerminalKey): string;

/** Also works when the list is indexed by an older server's key. */
export function findTerminalSession(
  sessions: Readonly<Record<string, TerminalSessionState>>,
  sessionKey: string
): TerminalSessionState | undefined;
```

- It is computed from the workspace path and the last segment of `key.id` (the terminal id), never
  from the host ref, project id or task id.
- Lane D switches the live `sessions` and `devServers` maps to it. C0 leaves the runtime's own keying
  alone. Desktop code looks up with `findTerminalSession` and must not build keys by hand.
- `key` inside a session or dev server still names the desktop that started it. Never resolve a host
  from it. The dev-server bridge now uses its own connection instead, so previews work on both
  desktops.
- New tmux identities are `terminal:<terminalId>` and `conversation:<conversationId>`. Before
  creating a session, resolution also matches an existing identity whose last `:` segment is the
  same id, so sessions started before the upgrade are found.

## 5. Desktop gateway

Location: `apps/emdash-desktop/src/core/features/host-catalog/api/node/catalog-gateway.ts`. The slice
is `host-catalog` because `catalog` is already the skills and MCP catalog. Lane C implements the port
and lane F calls it.

- `toCatalogGatewayError(error: CatalogError)` is the one mapping from host errors.
- `createInMemoryCatalogGateway(now?)` in `in-memory-catalog-gateway.ts` is the fake. It applies the
  real catalog rules per host and adds `setMode(host, mode)`, `failNext(error)` and `snapshot(host)`.
  By default the local host is `local` and any other host is `shared`.
- Call mutations only in `shared` mode. The fake returns `rejected` in `local` and `unsupported`.

```ts
export type CatalogGatewayError =
  | { type: 'host-unreachable' }
  | { type: 'already-deleted'; kind: CatalogKind; id: string }
  | { type: 'rejected'; message: string };

export interface CatalogGateway {
  /** 'local': desktop-owned. 'unsupported': older server, or offline and never shared. Both keep today's behavior. */
  modeFor(host: HostRef): Promise<'shared' | 'local' | 'unsupported' | 'unreachable'>;
  createProject(host: HostRef, input: CreateProjectInput): Promise<Result<CatalogProject, CatalogGatewayError>>;
  updateProject(host: HostRef, input: UpdateProjectInput): Promise<Result<CatalogProject, CatalogGatewayError>>;
  createTask(host: HostRef, input: CreateTaskInput): Promise<Result<CatalogTask, CatalogGatewayError>>;
  updateTask(host: HostRef, input: UpdateTaskInput): Promise<Result<CatalogTask, CatalogGatewayError>>;
  createTerminal(host: HostRef, input: CreateTerminalInput): Promise<Result<CatalogTerminal, CatalogGatewayError>>;
  updateTerminal(host: HostRef, input: UpdateTerminalInput): Promise<Result<CatalogTerminal, CatalogGatewayError>>;
  linkConversation(host: HostRef, input: CatalogConversationLink): Promise<Result<CatalogConversationLink, CatalogGatewayError>>;
  remove(host: HostRef, input: RemoveInput): Promise<Result<void, CatalogGatewayError>>;
}
```

**Write order for a shared host:** catalog first, then the local row. The live snapshot can arrive
before the local write, so local inserts must tolerate the row already existing. If a later host
step fails, compensate with `remove`.

`unreachable` must never be treated as `local`. That would create a task the other computer cannot
see.

An offline host is `unreachable` only once this desktop has sent it an import, which is when a row
for it appears in `host_catalog_state`. Before that the host cannot hold a newer copy of anything
here, and the first import uploads the rows as they are by then: offline edits and creates arrive,
deleted rows are not offered. The row is written just before the request, not after the answer,
because the host can keep the rows even when its answer is lost.
