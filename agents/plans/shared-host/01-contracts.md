# Contracts

Job **C0** lands these types. After it merges they are frozen: a lane that needs a change files a
request with the orchestrator and waits. Names marked *(new)* do not exist yet.

## 1. Protocol

`packages/core/src/workspace-server/versions/index.ts`: `PROTOCOL_VERSION` `9.0.0` → `9.1.0`. Every
change here is additive. New fields on existing schemas are `.optional()`.

```ts
// packages/core/src/workspace-server/versions/features.ts (new)
export const SHARED_HOST_MIN_MINOR = 1;
export function supportsSharedHost(agreedMinor: number): boolean {
  return agreedMinor >= SHARED_HOST_MIN_MINOR;
}
```

- `wireHealthSchema` gains `connectedClients: z.number().int().nonnegative().optional()`, counting
  open socket sessions, including the caller's.
- `catalog` mounts directly on `workspaceWireContract`, beside `portForwards`. It is **not** added
  to `hostRuntimesDefinitions`, so local desktop workers are unaffected.

## 2. Catalog

Location *(new)*: `packages/core/src/runtimes/catalog/{api,node}`. Copy the shape of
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
  hostId: z.string().uuid(), // created once, stored with the data
  projects: z.record(z.string(), catalogProjectSchema),
  tasks: z.record(z.string(), catalogTaskSchema),
  terminals: z.record(z.string(), catalogTerminalSchema),
  conversationLinks: z.record(z.string(), catalogConversationLinkSchema),
});

export const catalogErrorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('not-found'), kind: z.string(), id: z.string() }),
  z.object({ type: z.literal('deleted'), kind: z.string(), id: z.string() }),
  z.object({ type: z.literal('conflict'), kind: z.string(), id: z.string(), field: z.string() }),
  z.object({ type: z.literal('io'), message: z.string() }),
]);
```

```ts
export const catalogContract = defineContract({
  records: liveModel({
    key: z.void().optional(),
    states: { snapshot: liveState({ data: catalogSnapshotSchema }) },
  }),
  importBatch: fallible({ input: importBatchInput, data: importBatchResult, error: catalogErrorSchema }),
  createProject: fallible({ input: createProjectInput, data: catalogProjectSchema, error: catalogErrorSchema }),
  updateProject: fallible({ input: updateProjectInput, data: catalogProjectSchema, error: catalogErrorSchema }),
  createTask: fallible({ input: createTaskInput, data: catalogTaskSchema, error: catalogErrorSchema }),
  updateTask: fallible({ input: updateTaskInput, data: catalogTaskSchema, error: catalogErrorSchema }),
  createTerminal: fallible({ input: createTerminalInput, data: catalogTerminalSchema, error: catalogErrorSchema }),
  updateTerminal: fallible({ input: updateTerminalInput, data: catalogTerminalSchema, error: catalogErrorSchema }),
  linkConversation: fallible({ input: catalogConversationLinkSchema, data: catalogConversationLinkSchema, error: catalogErrorSchema }),
  remove: fallible({ input: removeInput, data: z.void(), error: catalogErrorSchema }),
});
```

| Input | Shape |
|---|---|
| `create*Input` | The record without `updatedAt` and `revision`. `createTaskInput` adds `conversationLinks: catalogConversationLinkSchema[]`, written in the same transaction |
| `updateProjectInput` | `{ id, patch: { name? } }` |
| `updateTaskInput` | `{ id, patch: { name?, status?, isPinned?, archivedAt?, linkedIssue?, workspaceId? } }` |
| `updateTerminalInput` | `{ id, patch: { name? } }` |
| `removeInput` | `{ kind: 'project' \| 'task' \| 'terminal' \| 'conversation-link', id }` |
| `importBatchInput` | `{ projects, tasks, terminals, conversationLinks }`, arrays of create shapes |
| `importBatchResult` | `{ projectIds: Record<string, string>, skippedDeleted: { kind, id }[] }` |

Semantics:

- **Create is idempotent.** Same id and same immutable fields returns the current record. A
  different immutable field returns `conflict`. A tombstoned id returns `deleted`. Immutable:
  `repositoryWorkspaceId`, `projectId`, `taskId`, `type`, `automationRunId`, `shellId`.
- **`createProject` is canonical.** If a live project already has that `repositoryWorkspaceId`, it
  returns that one, possibly with a different id. Callers must use the returned id.
- **Updates change only fields present in `patch`.** The host sets `statusChangedAt` when `status`
  changes. An identical patch is a no-op and keeps `revision`.
- **`remove` is idempotent**, cascades to children, and writes tombstones for everything it removes.
  It never touches sessions, worktrees or conversations.
- **`importBatch` is one transaction.** Existing records win over imported ones. Tombstoned items
  are reported in `skippedDeleted`.
- Missing parents return `not-found`. Every mutation commits to disk before the snapshot publishes.

## 3. Session control

Location *(new)*: `packages/core/src/primitives/session-control/api`. It is a pure primitive,
because runtimes may not depend on each other.

```ts
export const sessionViewerSchema = z.object({
  viewerId: z.string().min(1).max(128), // the desktop's persistent client id
  label: z.string().min(1).max(64), // "MacBook Pro"
});

export const sessionControllerSchema = sessionViewerSchema.extend({
  since: z.number().int(),
});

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
// resize and start inputs
viewer: sessionViewerSchema.optional(),
// new procedure; the key is each runtime's existing session key
takeControl: fallible({
  input: sessionKey.extend({
    viewer: sessionViewerSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  data: z.void(),
  error: existingNotFoundError,
}),
```

`takeControl` sets the controller and resizes as one step. `sendInput` is unchanged and unchecked,
because prompt injection and automation use it. Gating keystrokes is the renderer's job.

## 4. Terminal identity

Desktops send different `workspace.host` values for the same machine. The **host** ignores it:

```ts
// packages/core/src/runtimes/terminals/api/session-key.ts (new)
/** Stable for a terminal on this host, whichever desktop asks. */
export function terminalSessionKey(key: TerminalKey): string;
```

- It is computed from the workspace path and the last segment of `key.id` (the terminal id), never
  from the host ref, project id or task id.
- Live `sessions` and `devServers` maps use it. Desktop code looks up by this function and must not
  build keys by hand.
- New tmux identities are `terminal:<terminalId>` and `conversation:<conversationId>`. Before
  creating a session, resolution also matches an existing identity whose last `:` segment is the
  same id, so sessions started before the upgrade are found.

## 5. Desktop gateway

Location *(new)*: `apps/emdash-desktop/src/core/features/catalog/api/node/catalog-gateway.ts`. Lane C
implements it and lane F calls it. C0 ships the port and an in-memory fake.

```ts
export type CatalogGatewayError =
  | { type: 'host-unreachable' }
  | { type: 'already-deleted'; kind: CatalogKind; id: string }
  | { type: 'rejected'; message: string };

export interface CatalogGateway {
  /** 'local': desktop-owned. 'unsupported': older server. Both keep today's behavior. */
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
