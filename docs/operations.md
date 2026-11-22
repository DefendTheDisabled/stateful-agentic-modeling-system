# Maintenance, backup and restore

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md).*

## Maintenance

- **Automatic.** About every 20th session start, SAMS runs bounded maintenance that needs no language model: a database checkpoint, embedding of entries and files still waiting for it, removal of orphaned index rows, and removal of long-absent projects from the federation database.
- **Curation by state-manager.** `sams_status` lists candidates for review — entries waiting for a summary, oversized entries, identical entries, clusters of small fragments on one subject, entries re-merged many times — and state-manager decides what, if anything, to do. It also combines fragments into lasting models and does proportionate upkeep after each request.
- **Recovery mode.** `sams_sql` has a maintenance mode for correcting metadata and other recoverable data. It refuses content edits (those go through the write tools) and refuses to touch the audit trail, version history, identity or schema; every operation is logged with a copy of what it changed. Whether it runs, asks you first or is refused follows your OpenCode permission rule for `sams_sql:maintenance`.
- **Heavier operations**, such as applying migrations offline or rebuilding the keyword index, run through standalone scripts in the `scripts/` folder, not agent tools.

## Backup

Backups are on by default.

- **When:** a first backup when a project has none; then every 5th session you start (subagent sessions do not count), or when the last backup is more than 7 days old, and only if state has changed since.
- **What:** a compacted, integrity-checked, Brotli-compressed copy of the project database, keeping the 10 most recent (a copy over 100 MB is kept uncompressed). Entries, history, audit, lineage, links and ratings are kept; search indexes and embeddings are left out because they can be regenerated. The federation database is backed up separately, in `<workspace>/.sams/backups/`.
- **Where:** `<project>/.state/backups/`, or, when `backup_path` is set in the home's `sams.json`, a folder for each project under that path. The backup folder must lie inside your project roots ([Plugin options](requirements-and-setup.md#plugin-options)).
- **How:** in a background worker, so the session is not held up.
- **Settings** (in the home's `sams.json`): `backup_enabled` (`true`), `backup_session_interval` (`5`), `backup_max_age_days` (`7`), `backup_max_count` (`10`) and `backup_path` (none). `backup_enabled: false` stops periodic backups only; the backup before an upgrade still runs.

With the default backup folder, each project's state and its backups live in its project folder, so backing up the folder with your usual backup tool backs up its state too.

## Backups before an upgrade

When an update changes the database schema, SAMS backs up each project's database before upgrading it, the first time it opens that project after the update, one project at a time. This runs even with `backup_enabled: false`. The backup and the upgrade run on one connection that holds the database's exclusive lock. For a large database they take tens of seconds (about 20 seconds for a 3 GB database); a small one is much quicker. Meanwhile that project's window can report "Location plugins did not finish activating" for its model, provider and agent lists, and a prompt sent then waits until SAMS is ready. Other projects are not affected.

- **The backup** is `sams-premigration-<time>-v<from>-v<to>-<random>.db.br` (`.db` for a large database) in the project's backup folder. It becomes a recovery point only once SAMS has re-read it and confirmed its bytes; SAMS then writes `<backup name>.approval.json` beside it. A restore offers it only to the project it was taken of, and installs only the bytes SAMS approved. Keep the two files together: move or copy both, and keep both names.
- **SAMS never deletes these backups.** Each schema upgrade adds one, about the size of the project's own records (for a 3.3 GB database, about 280 MB, because search indexes and embeddings are left out). To free space, delete older ones yourself, each with its `.approval.json`, once you will not need to go back to that version; keep the newest. Files that the restore script's `--list` shows under "Not offered for restore" come from a backup that failed its check or that an upgrade withdrew; delete them once you have looked at why.
- **If the backup cannot be made** (for example, not enough free space in the backup folder), or another program keeps the database open, SAMS stays off in that project and changes nothing, and its warning says what is needed. Fix the cause and restart OpenCode; the next start backs up and then upgrades.
- **Cross-project writes wait for the upgrade.** After such an update, state-manager cannot write into another project until that project has been opened once on the new release; the write is refused with a message saying so, and nothing is written.

## Restore

Restoring is deliberately not an agent tool. The script `scripts/restore-backup.ts`, run with Bun from the SAMS clone, restores a chosen backup; `--help` lists every option, and the `sams-backup-restore` skill that SAMS gives agents explains it in detail.

1. **Stop everything that can have the database open, and start none of it until the restore finishes.** On OpenCode v2 the shared service keeps databases open after its windows close, so stop the service (`acf-update stop` under acf-opencode's launcher), and close any other program using the database. The script refuses while any connection holds the database.
2. **Choose and check a backup**, naming the project folder (without `--project`, the script uses the current folder):

   ```bash
   bun scripts/restore-backup.ts --project <project folder> --list
   bun scripts/restore-backup.ts --project <project folder> --verify <backup file name>
   bun scripts/restore-backup.ts --project <project folder> --backup <backup file name>
   ```

   `--list` reads names, approvals and sizes only; `--verify` checks the backup's bytes by a restore's rules without installing it. Verify a backup before relying on it.
3. **What the script checks.** Before it touches the live database it checks the backup's integrity and schema and which project it belongs to. A default restore installs only a backup that carries this project's ID: one with no ID, or another project's, is refused. To restore such a backup anyway, name its folder with `--backup-dir <folder>`; that makes an ordinary backup an explicit import, checked for integrity and schema only (a backup taken before an upgrade still needs its approval). Use `--backup-dir` too when the backups are no longer in the folder SAMS recorded, for example after the folder was moved or `backup_path` changed: the script does not follow a recorded folder that now leads elsewhere.
4. **The undo.** The script first writes a safety copy of the current database, `sams-pre-restore-<time>-<random>.db`, into the backup folder, and prints its name and the folder it is in. To go back, restore that copy by name, naming that folder with `--backup-dir`. Leave the copy where it is until the restore finishes. `--no-safety-copy` leaves no undo.

- **A damaged database.** If the live database is damaged so badly that the script cannot tell which project it belongs to, move it, with its `-wal`, `-shm` and `-journal` files, out of `.state` to a safe place and keep them: a restore into the empty path makes no safety copy, so they are the only copy of it. Then run the script again; SAMS's record of the project, written by its backups, then identifies it. Otherwise `--backup-dir` can import an ordinary backup.
- **An interrupted restore** leaves its working folder, `<database>.restore` (`.state/sams.db.restore`); the next restore refuses and names it. Remove it once you have checked that no restore is running.
- **After a restore,** keyword search over state works at once; the file and conversation indexes and the embeddings rebuild in the background, which on a large project can take hours. A restore returns the project to the backup point: changes made after it are lost.
- **The federation database** is restored with `--federation --federation-root <workspace>`; every OpenCode process using any project of that workspace must be stopped first.

### Going back to an older release

A release that changes the database schema backs up and migrates a project's database when it first opens it; an older release then refuses that database. To go back, install the older release first, then restore the backup taken before the upgrade, `sams-premigration-…-v<from>-v<to>-…`, by its file name. Open no window on the project in between: a release whose schema is newer than the backup backs the restored database up and upgrades it again.

## Logs

Debug logging is off by default. The embedding service's operational log is designed to contain no text content. A log of database statements that take longer than one second is always on, to find slow work that would delay every session in the OpenCode service; it records the first 200 characters of each such statement, which can include fragments of stored text or file paths, so treat it like the database.

When SAMS is off in a folder, it records the folder and the reason in OpenCode's own service log ([Plugin options](requirements-and-setup.md#plugin-options)).
