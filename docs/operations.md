# Maintenance, backup and restore

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md).*

## Maintenance

- **Automatic.** About every 20th session start, SAMS runs bounded maintenance that needs no language model: a database checkpoint, embedding of entries and files still waiting for it, removal of orphaned index rows, and removal of long-absent projects from the federation database.
- **Curation by state-manager.** The `sams_status` tool lists candidates for review — entries waiting for a summary, oversized entries, identical entries, clusters of small fragments on one subject, entries re-merged many times — and state-manager decides what, if anything, to do. It also combines fragments into lasting models and does proportionate upkeep after each request.
- **Recovery mode.** The `sams_sql` tool has a maintenance mode for correcting metadata and other recoverable data. It refuses content edits (those go through the write tools) and refuses to touch the audit trail, version history, identity or schema; every operation is logged with a copy of what it changed. Whether it runs, asks you first or is refused follows your OpenCode permission rule for `sams_sql:maintenance`.
- **Heavier operations**, such as applying migrations offline or rebuilding the keyword index, run through standalone scripts in the `scripts/` folder, not agent tools.

## Backup

Backups are on by default.

- **When:** SAMS checks when a primary session (one you start, not a subagent's) first starts: a first backup if none is recorded and the project has current entries; after that, every 5th new primary session, or when the last backup is more than 7 days old (a resumed session can trigger this age check), and only if backup-relevant data has changed since.
- **What:** an integrity-checked copy of the project database, compacted when possible and Brotli-compressed when the cleaned copy is at most 100 MiB and there is room (otherwise kept uncompressed). Rotation normally keeps the 10 newest dated periodic backups (`backup_max_count`) and never removes the one just written, a backup taken before an upgrade or a restore's safety copy. Entries, history, audit, lineage, links, ratings and the keyword index over entries are kept; the file and conversation indexes and the embeddings are normally left out because they can be regenerated (a vector table that cannot be dropped can remain). The federation database is backed up separately, in `<workspace>/.sams/backups/`.
- **Where:** `<project>/.state/backups/`, or, when `backup_path` is set in the home's `sams.json`, a folder for each project under that path. The backup folder must lie inside your project roots ([Plugin options](requirements-and-setup.md#plugin-options)).
- **How:** in a background worker, so the session is not held up.
- **Settings** (in the home's `sams.json`): `backup_enabled` (`true`), `backup_session_interval` (`5`), `backup_max_age_days` (`7`), `backup_max_count` (`10`) and `backup_path` (none). `backup_enabled: false` stops periodic backups only; the backup before an upgrade still runs.

With the default backup folder, each project's state and its backups live in its project folder, so backing up the folder with your usual backup tool backs up its state too.

## Backups before an upgrade

When an update changes the database schema, SAMS backs up each project's database before upgrading it, the first time it opens that project after the update. This runs even with `backup_enabled: false`. The backup and the upgrade run on one connection that holds the database's exclusive lock, and upgrades run one at a time in each OpenCode service. In one test with a warm disk cache, making and checking the backup of a database of about 3.3 GB took 18.5 seconds; a project's wait also includes any upgrades queued ahead of it and the migration itself. Meanwhile that project's window can report "Location plugins did not finish activating" for its model, provider and agent lists, and a prompt sent then waits until SAMS is ready. Projects that are not waiting for their own upgrade continue.

- **The backup** is `sams-premigration-<time>-v<from>-v<to>-<random>.db.br` (`.db` for a large database) in the project's backup folder. It becomes a recovery point only once SAMS has re-read it and confirmed its bytes; SAMS then writes `<backup name>.approval.json` beside it. A restore offers it only to the project it was taken of, and installs only the bytes SAMS approved. Keep the two files together: move or copy both, and keep both names.
- **SAMS never deletes these backups.** Each upgrade attempt that publishes a backup can leave one, about the size of the project's own records (in one example, about 280 MB for a 3.3 GB database, because the file and conversation indexes and the embeddings are normally left out). To free space, remove an older backup and its `.approval.json` only once you are sure you no longer need that recovery point. "Not offered for restore" in the restore script's `--list` says why that run did not offer a file, for example a missing approval or a project it could not identify; it does not mean the file is bad or safe to delete. Keep the file and any approval while you resolve the reason, and look for a missing approval before discarding a backup.
- **If the backup cannot be made** (for example, not enough free space in the backup folder), or another program keeps the database open, SAMS stays off in that project and applies no schema migration (it may first give a database that has no project ID one), and its warning says what is needed. Fix the cause and restart OpenCode; the next start backs up and then upgrades. If a migration fails after the backup, the migrations completed before it stay committed, and the warning names the backup if it can still be restored. If the backup or its approval changed during the upgrade, SAMS reports that it no longer offers that backup as a recovery point.
- **Cross-project writes wait for the upgrade.** A cross-project write never creates or upgrades its target. If the target project's database is missing or still on an older schema, the write is refused and nothing is written; open that project on the new release, which creates a missing database or backs up and upgrades an older one, and retry the write once that start has succeeded.

## Restore

Restoring is deliberately not an agent tool. The script `scripts/restore-backup.ts`, run with Bun from the SAMS clone, restores a chosen backup; `--help` lists every option, and the `sams-backup-restore` skill that SAMS gives agents explains it in detail.

1. **Stop everything that can have the database open, and start none of it until the restore finishes.** On OpenCode v2 the shared service keeps databases open after its windows close, so stop the service (`acf-update stop` under acf-opencode's launcher), and close any other program using the database. The script refuses if it cannot get exclusive access to an existing database; a database not in WAL mode (SAMS always uses WAL) also needs `--confirm-closed`, because the script cannot see an idle connection to it. Keep everything stopped until the script exits: it releases its lock before the final replacement, and a check after the replacement can still fail.
2. **Choose and check a backup**, naming the project folder (without `--project`, the script uses the current folder):

   ```bash
   bun scripts/restore-backup.ts --project <project folder> --list
   bun scripts/restore-backup.ts --project <project folder> --verify <backup file name>
   bun scripts/restore-backup.ts --project <project folder> --backup <backup file name>
   ```

   `--list` reads names, approvals and sizes only; `--verify` checks the backup's bytes by a restore's rules without installing it. Verify a backup before relying on it.
3. **What the script checks.** Before it touches the live database it checks the backup's integrity and schema and which project it belongs to. A default restore installs only a backup that carries this project's ID: one with no ID, or another project's, is refused. To restore such a backup anyway, name its folder with `--backup-dir <folder>`; that makes an ordinary backup an explicit import, checked for integrity and schema only (a backup taken before an upgrade still needs its approval). Use `--backup-dir` too when the backups are no longer in the folder SAMS recorded, for example after the folder was moved or `backup_path` changed: the script does not follow a recorded folder that now leads elsewhere.
4. **The safety copy.** For an existing database, the script first writes a safety copy, `sams-pre-restore-<time>-<random>.db`, into the backup folder, and prints its name and the folder it is in; `--list` does not show it. Leave it there until the script exits. To undo a restore, verify the copy and restore it by name, naming that folder with `--backup-dir` (for the federation database, with the same `--federation --federation-root`). If the script says it made a raw copy, that is salvage of a damaged database, not a checked image: keep it with its `-wal`, `-shm` and `-journal` files. A restore into an empty path, or with `--no-safety-copy`, makes no copy. If `.state/sams.db` is a file link, the script restores the file it points to and keeps the link.

- **A damaged database.** If the live database is damaged so badly that the script cannot tell which project it belongs to, move it, with its `-wal`, `-shm` and `-journal` files, out of `.state` to a safe place and keep them: a restore into the empty path makes no safety copy, so they are the only copy of it. Then run the script again: if one of the project's backups recorded it (in `.state/backup-location.json`), that record identifies the project. Otherwise `--backup-dir` can import an ordinary backup; a backup taken before an upgrade still needs its approval for an identified project.
- **An interrupted restore** can leave its working folder, `<database>.restore` (`.state/sams.db.restore`); the next restore refuses and names it. Remove it only once you have checked that no restore is running, that it is a real folder (not a link or junction) left by an earlier restore, as its `restore.json` shows, and that it holds only that restore's staging files (`restore.json`, `staged.db` and SQLite's files beside it); if anything is unexpected, leave it.
- **After a restore,** keyword search over entries works once SAMS starts on the restored database; the file and conversation indexes rebuild in the background from the project's files and OpenCode's conversation history, and embeddings refill when the model is available, which on a large project can take hours. A restore returns the project to the backup point: changes made after it are lost.
- **The federation database** is restored with `--federation --federation-root <workspace>`; every OpenCode process using any project of that workspace must be stopped first.

### Going back to an older release

A release that changes the database schema backs up and migrates a project's database when it first opens it; an older release then refuses that database. To go back, install the older release first, then restore the backup taken before the upgrade, `sams-premigration-…-v<from>-v<to>-…`, by its file name. Open no window on the project in between: a release whose schema is newer than the backup backs the restored database up and upgrades it again.

## Logs

Debug logging is off by default. The embedding service's operational log is designed to contain no text content. Even with debug logging off, SAMS can log database calls on its instrumented connections, including some off the main thread, that take longer than one second, to find slow work; long work on the service's main thread delays every session in the OpenCode service. It records up to 200 characters of each such statement (not its bound values or results), which can include stored text or file paths, so treat it like the database. SAMS's logs are in `opencode/logs/sams/` under the configuration folder (`XDG_CONFIG_HOME`, otherwise `~/.config`; under acf-opencode's launcher, `<launcher home>/config/opencode/logs/sams/`): `sams-slow-statements.log` and the embedding service's `embedding-operational.log`.

When SAMS is off in a folder, it records the folder and the reason in OpenCode's own service log ([Plugin options](requirements-and-setup.md#plugin-options)).
