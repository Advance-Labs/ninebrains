# F: task, project and terminal operations

Route every shared change through `CatalogGateway`. `local` and `unsupported` keep today's code
path exactly. `unreachable` returns a typed error the UI can show, such as "Zephyr is offline".

**F-01 Tasks and conversations.** Create (with initial conversation), rename, status, pin, linked
issue, archive, restore, delete, the workspace id assigned after creation, extra conversations,
manual linking, and automation-run tasks. Find every writer with a search; do not trust a list.
Follow the write order in contracts section 5 and compensate on failure.

**F-02 Terminals.** Create, rename and delete. Look up live sessions with `terminalSessionKey`.

**F-03 Projects.** Create must adopt the returned canonical id. Rename and delete go through the
catalog. Split removal into "Remove from this computer" (local hide) and "Delete for everyone".
Closing a project on a shared host always detaches, whatever the tmux setting. Local projects keep
today's behavior.

Deleting a task stays the confirming desktop's job: it stops sessions and removes the worktree, as
today, then removes the catalog record. The check for other tasks using the same worktree must see
tasks created by the other computer.

**Done when:** tests use the fake gateway for shared, local, unsupported and unreachable modes; a
failure after the catalog write compensates; insert tolerates a row that already arrived; project
close on a shared host kills nothing.
