# catalog.db backups

Only `dev`'s `catalog.db` is backed up. `factory.db` and all trust state never are. The copies are
not encrypted or signed: they are `dev`-level data in a `dev`-level folder.

| Command (as `dev`) | What it does |
|---|---|
| `emdash-workspace-server backup [--keep 14]` | Online SQLite backup into `EMDASH_WS_BACKUP_TARGET`, keeping the newest copies. The folder must exist |
| `emdash-workspace-server restore <file>` | Puts a copy back. Refuses while the server answers on its socket. The old file is kept as `catalog.db.pre-restore-<time>` |

On `nb-host` the folder is `/mnt/nb-backups`, and `image/units/ninebrains-backup.timer` runs the backup
daily. `admin` sees the age of the newest copy in `sudo <full path> doctor`, which looks in that folder
unless `EMDASH_WS_BACKUP_TARGET` names another. sudo drops variables that are set before it, so put it
after: `sudo EMDASH_WS_BACKUP_TARGET=<folder> <full path> doctor`. Before a restore, stop
the server (`emdash-workspace-server stop`) and start it again afterwards.

A restore rolls the host's catalog back to the copy: projects and tasks created since are gone, and
connected desktops follow the host.

## Restore drill (quarterly)

This restores the newest copy into a temporary directory and leaves the live catalog alone. It
passes when `restore` prints `restored ...`: it opens the copy, checks it and reads its host id.

```sh
drill=$(mktemp -d)
newest=$(ls /mnt/nb-backups/catalog-*.db | tail -1)
EMDASH_WS_SOCKET_PATH="$drill/run/workspace.sock" emdash-workspace-server restore "$newest"
rm -rf "$drill"
```
