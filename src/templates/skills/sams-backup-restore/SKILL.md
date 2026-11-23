---
name: sams-backup-restore
description: "SAMS backup status, recovery procedures, and restores. Load when asked about these; covers metadata queries, filenames, restore prerequisites, and recovery scenarios."
---

# SAMS Backup & Recovery
Edited by: Partner-Opus 2026-11-21T10:56-06:00 — CP-stm-107 / release item D: pre-migration backups and their approvals, current file names, default restore versus --backup-dir, the restore's working folder, where the undo copy goes; earlier history is in Git.

## Purpose

On-demand reference for inspecting SAMS backup state and guiding users through database recovery. Agents do not carry recovery procedures in normal context — load this skill when backup or restore help is needed.

---

## Backup Architecture Summary

SAMS creates automated rotating full-snapshot backups of **irreplaceable SAMS-unique data** only:
- State entries, metadata, scores, lineage, retrieval feedback, co-activation pairs
- Session and file source indexes are **excluded** and rebuild from OpenCode's database and the project files (CP-stm-086 B1). File source readiness resets after derived-table recreation; a previous first-reconciliation flag remains history, not permission to admit old-writer rows. CP-stm-111 re-establishes current scope/layout and reports source exceptions separately. File vector backfill runs only while the source is `ready`; pending source work and vector coverage are different progress measures. A ready-with-exceptions source is not complete source coverage. Inspect `sams_status.file_index` for the distinction.

Backup files are **Brotli compressed** (`.db.br` extension) for efficient storage. A typical 24MB uncompressed backup compresses to ~1.3MB (95% reduction). A copy over 100 MB, or one without room to compress it, is kept uncompressed (`.db`). Stored at `{project_root}/.state/backups/`, or, under a configured `backup_path`, in the project's own subfolder there (see Backup Configuration).

**Triggers**: Every 5th primary session (when changes exist) + calendar ceiling (7 days max gap), plus a first backup when none exists. Federation triggers are checked independently.
**Execution**: the periodic copy runs in a background Worker launched after a primary session's first selection; nothing waits for it, and on a large database it takes minutes (CP-stm-086). A file ending `.<job id>.tmp` in the backups folder belongs to a running or interrupted job; later jobs remove such files once they are 24 hours old.
**Rotation**: the newest `backup_max_count` (10) periodic backups (`sams-backup-…`) are kept, ordered by when each was made; older ones are deleted. Rotation never removes the file just written, a name it cannot date, a pre-migration backup or a restore's safety copy. Legacy uncompressed `.db` backups are also recognized during rotation for backward compatibility.

### Pre-migration backups

Before SAMS upgrades an existing project database to a newer schema, it backs it up: when SAMS starts in a project whose database is at an older schema than the build, before it serves that project, and in the operator CLI `scripts/apply-migrations.ts`. This runs even with `backup_enabled: false`. The backup and the migrations run on one connection holding SQLite's exclusive lock, so nothing else can use the database meanwhile; for a large database this takes tens of seconds.

- The backup is `sams-premigration-<time>-v<from>-v<to>-<random>.db[.br]` in the project's backup folder (the operator CLI uses `.state/backups` for a project database and prints the path it wrote). It becomes a recovery point only once SAMS has re-read it and confirmed its bytes; SAMS then writes its approval beside it, `<backup file name>.approval.json`, naming the file, its size, its digests and the project's UUID. A restore offers it only to that project. The backup and its approval are a pair: move or copy both together and keep both names.
- SAMS never deletes a pre-migration backup. Each upgrade attempt that reaches a published backup adds one, about the size of the project's unique state. Remove old ones by hand, each with its approval, keeping the newest you may still need to go back to.
- If the backup cannot be made (for example, too little free space), nothing is migrated and SAMS stays off in that project with a warning naming the cause and remedy (see Common Recovery Scenarios). A database without a project UUID is given one first, the one write before the backup. If the backup or its approval changed during the upgrade, SAMS stops reporting that backup as a recovery point, tries to remove its approval and record, and the CLI or the host reports it, with anything it could not remove.

---

## Inspecting Backup State

### Query backup metadata via `sams_sql`

```sql
-- Current backup status
SELECT key, value FROM project_meta
WHERE key IN (
  'last_backup_at', 'last_backup_session_index',
  'last_backup_change_counter', 'backup_change_counter',
  'backup_count', 'primary_session_counter',
  'backup_started_at', 'backup_attempt_at',
  'last_premigration_backup'
);
```

**Key interpretation**:
| Key | Meaning |
|-----|---------|
| `last_backup_at` | ISO timestamp of most recent backup |
| `last_backup_session_index` | Global session index when last backup ran |
| `backup_change_counter` | Current change counter (incremented on writes) |
| `last_backup_change_counter` | Counter snapshot at last backup time |
| `backup_count` | Lifetime total backups created |
| `primary_session_counter` | Count of primary (non-subagent) sessions seen |
| `backup_started_at` | `{"job_id","started_at"}` of the last launched job; removed when that job succeeds or finds nothing to copy, kept if it failed or was interrupted, ignored once 30 minutes old |
| `backup_attempt_at` | Time of the last launch; a new job waits until it is 30 minutes old unless a backup has succeeded since |
| `last_premigration_backup` | JSON of the last approved pre-migration backup: `path` (the file under the backup folder's physical path, links and junctions followed), `from_version`, `to_version`, `created_at`, size, digests and `approval` (its approval file). On withdrawal SAMS tries to delete it; it is a record, not proof the pair is still eligible |

The other keys describe periodic backups; a pre-migration backup records only `last_premigration_backup`.

**Changes pending backup**: If `backup_change_counter > last_backup_change_counter`, backup-relevant changes, including search/fetch observations, `file_search` call records and file-search retention rollups, even without a state edit, have not reached a recorded backup. Normal due/rotation rules still apply, not one backup per search.

**Last launch without a new backup**: `backup_attempt_at` later than `last_backup_at` means the last job is still running, failed, was interrupted, or found nothing to copy. A job that found nothing to copy removes its `backup_started_at`; one still present long after launch points to a failure or interruption — check the SAMS debug log.

### Find and list backup files

A project's backups are in `{project_root}/.state/backups/`, or in the folder SAMS recorded in `.state/backup-location.json` when it last backed this project up (the way to find a project's subfolder under a configured `backup_path`). List the folder with filesystem tools, or run `restore-backup.ts --list` (below), which prints the folder it chose and why. A backup folder can hold:
```
sams-backup-20260418T153012345Z-s142-k3x9qa.db.br             # periodic: 2026-04-18 15:30:12.345 UTC, session 142 [brotli]
sams-premigration-20260420T091500000Z-v22-v23-p4m2ze.db.br    # taken before the upgrade from schema 22 to 23
sams-premigration-20260420T091500000Z-v22-v23-p4m2ze.db.br.approval.json   # its approval
sams-pre-restore-20260421T101500000Z-a1b2c3.db                # a restore's safety copy of the database it replaced
sams-backup-000132-20260415.db.br                             # older periodic form: session 132, April 15 2026
sams-backup-000086-20260422.db                                # older periodic form, uncompressed
```

### Federation backups

Federation backups are at `{selected_workspace_root}/.sams/backups/`, beside the federation database selected by that window. A nearer marker does not redirect them:
```
federation-backup-20260418T143022.db.br
```

**Misplaced older backups (CP-stm-094 C)**: before CP-stm-094, a window could write federation backups to the nearest `.sams/backups` above its project instead of its selected workspace. Before relocating or deleting any such files, inventory the named folders (path, name, size, modification time) and protect them; location or name alone does not prove which federation a file came from. SAMS never moves, merges or rotates files in a folder other than the selected one. Copying or staging an old backup in the correct workspace for an explicit restore is separately approved, manifest-bound operator work, never an overwrite by file name.

Federation metadata is in `user_preferences` table:
```sql
-- Run against federation.db
SELECT key, value FROM user_preferences
WHERE key LIKE 'federation_backup%';
```

---

## Backup Filename Interpretation

- `sams-backup-{UTC time}-s{session index}-{random}.db[.br]`: periodic. The time is `YYYYMMDDTHHMMSSmmmZ`, to the millisecond; the session index is the global session counter then; the six random characters keep names made the same millisecond apart.
- `sams-premigration-{UTC time}-v{from}-v{to}-{random}.db[.br]`: taken just before an upgrade from schema `from` to `to`; restorable only with `{its name}.approval.json` beside it.
- `sams-backup-{SESSION_INDEX}-{YYYYMMDD}.db[.br]`: the older periodic form (index zero-padded to six digits).
- `sams-pre-restore-{UTC time}-{random}.db`: a restore's safety copy (see What the script does). SAMS never deletes it.
- `.db.br`: SQLite database, Brotli compressed; `.db` is uncompressed.
- A resumed session keeps a low session index, so the index does not order backups. Rotation and a project `--list` order them by the time in the name; older-form names by day, then index, ahead of current names of the same day. A name they cannot date is never rotated and is listed last. The newest backup is not necessarily one from before the damage you are recovering from.

---

## What's in a Backup vs. What Gets Re-Indexed

Periodic and pre-migration backups are made by the same copy-and-clean procedure.

| In Backup (irreplaceable) | Excluded (generated data) |
|---------------------------|---------------------------------------|
| `state_entries` + `state_entries_fts` | `vec_state_entries` (embedding vectors) |
| `project_meta` | `session_message_embeddings` |
| `retrieval_feedback` | `session_content_fts` |
| `coactivation_pairs` | `project_file_manifest` |
| `injection_log` | `project_files` + `project_files_fts` |
| `delegation_events` | `vec_project_files` |
| `state_edges` | `vec_session_messages` |
| `vector_consumers` (each consumer's embedding space, pin and retention; CP-stm-108) | Every other embedding space's family (`vec_*__<space8>`, `vec_state_pieces__<space8>`) and its fill claims |
| `state_history` | |
| `session_index_directories` (session ownership and source; CP-stm-094 E) | |
| `search_observations` + `search_observation_meta`; `search_cov_state` disable intent and the word-match hooks | `search_cov_term`/`search_cov_posting` contents (generated word coverage; the copy marks every entry pending in `search_cov_dirty`) |
| `file_search_observations` + `file_search_observation_meta` + `file_search_observation_days` (CP-stm-113 file-search call facts, counters and retention rollups; kept as recorded, like the `search_observations` set above) | |

**After restore**: State entry keyword search (FTS5) works immediately. Word coverage stays exact but slower (uncached) until rebuilt. The owning Principal uses the approved release's external `bun --no-env-file run scripts/apply-migrations.ts` with the required database/project/version/UUID guards: `--build-search-coverage`, then `--verify-search-coverage` (READY), confirming with sams_status. A backup older than the word-match index gains it only through a writable migration (run the guarded migration first); a stamped partial or incompatible index needs separately approved `--reinstall-search-coverage`. These steps grant no authority: data-only permission does not cover reinstall, and retained disabled intent needs separately authorized `--reactivate-search-coverage`. Preserve unique observations; startup and tools never full-build or reinstall. Session and file search recover as re-indexing progresses; restored own sessions continue under the kept ownership catalog, including history from before a project move. State semantic recovery follows the backfill scope below. Completion time depends on corpus size and provider availability.

---

## Restore Procedure

### Prerequisites

1. **Stop everything that can have the database open, and start none of it until the script exits.** For a project restore, that is every OpenCode process running SAMS for this project, and any other program that opens the database (a database browser). On OpenCode v2 the windows are clients of a shared service, which keeps running, and can keep the database open, after they close: stop the service. A process working in another project of the workspace can also hold it, through cross-project writes. For `--federation`, it is every OpenCode process using any project of the workspace, because each one keeps the federation open. An agent session served by such a process therefore cannot run the restore itself. The script refuses, changing nothing, while a connection holds the database in WAL mode (the mode SAMS always uses). Its exclusive lock is held from Step 2 through the WAL fold (released while a raw safety copy is made), not for the final replacement or the checks after it, and it cannot reliably see a process that starts while it runs: on Linux and macOS such a process can undo the restore.
2. Identify the correct backup: `--list`, then `--verify <filename>` (for `federation.db`, in the backups folder of the workspace you name with `--federation-root`; the script prints the target and folder it uses)
3. The restore script handles everything else (including decompression of `.db.br` files)

### Which backups a restore accepts

For a project restore, the script decides two things before it changes the live database, and prints both (`Backup folder: …`; `Project: …` or `Project not identified: …`):

- **The backup folder.** `--backup-dir <folder>` when given; otherwise the folder recorded in `.state/backup-location.json`, used only when that record was written for this project folder and names this project; otherwise `.state/backups`. It does not follow a recorded folder that now leads somewhere other than where SAMS wrote the backups (moved, or a junction re-pointed): it stops and asks for `--backup-dir`. The record names the folder of the last backup; backups left in an earlier folder (after `backup_path` changed or the project moved) are reached with `--backup-dir`. `--backup` and `--verify` take a file name in that folder, not a path.
- **The project.** A live database at `.state/sams.db` that can be read gives its project UUID; SAMS's record gives the UUID only when no database is at that path. A live database that cannot be read (damaged, but also locked or not permitted; the script prints why), or has no UUID, identifies no project: a default restore then installs nothing, and where the record names a project the script stops before listing. It also stops when the live database and the record name different projects. Its message gives the choice: `--backup-dir` naming the live database's own backup folder, or moving the live database out of `.state` so that the record identifies the project (see Database corruption). A copy of a project's database keeps its UUID, so a copy's backups count as this project's.

What it accepts then depends on the backup and on how its folder was chosen:

| Backup | Default restore (folder chosen by the script) | Explicit import (`--backup-dir`) |
|---|---|---|
| Ordinary backup (periodic, safety copy, any other file) | Only if the database inside carries this project's UUID: one without a UUID (an old backup), of another project, or for a project the script cannot identify is refused | No project check, even for the usual folder; the script prints a note when it cannot show the backup is this project's |
| Pre-migration backup (`sams-premigration-…`) | Only with its approval, approved for this project, and only if the bytes it reads or stages have the approved digest | The same: it still needs its approval for this project |

Every backup must also pass integrity and the schema check, which refuses the wrong kind (a federation backup offered as a project backup, or the reverse) and stamps that are not an unbroken run of this build's migrations from 1 (unstamped, newer, foreign or skipped). An older run is accepted: SAMS backs it up and upgrades it at its next start. A raw backup with a non-empty `-wal` or `-journal` beside it is refused. With `--federation` there is no project or approval check, and `--backup-dir` is not accepted.

- `--list` is a screen of names, approvals and sizes; `--verify` checks the backup's bytes by a restore's rules without installing it, reading the live database only to identify the project. Verify a backup, with the same `--project` and `--backup-dir` as the restore, before relying on it.
- `--list` names the pre-migration backups it does not offer under **Not offered for restore**, each with its reason, and says to remove them once you have looked; that is not a finding that a file is worthless. A file without its approval may have failed its check, had its approval withdrawn by the upgrade, or been moved or copied without it; find the approval first. A reason saying SAMS cannot tell which project it belongs to, or that it belongs to another project, describes this restore's identification, not a fault in the file. Keep the file, and any approval, while its reason is unresolved.
- Two refusals name a deliberate way past their check, and each skips what that check protects, so take it only once the file is known to be the one wanted: `--backup-dir` installs an ordinary backup without the project check; copying a pre-migration backup to a name not starting with `sams-premigration-` and restoring that copy installs it as an ordinary backup, with neither its approval nor the approved-bytes check.

### Restore Script

Run it from the project's folder, the default `--project`; `<sams>` is the folder SAMS is in.

```bash
# List available backups (shows both .db.br and legacy .db)
bun run <sams>/scripts/restore-backup.ts --list

# Verify a specific backup (decompresses .db.br automatically)
bun run <sams>/scripts/restore-backup.ts --verify sams-backup-20260418T153012345Z-s142-k3x9qa.db.br

# Restore from backup
bun run <sams>/scripts/restore-backup.ts --backup sams-backup-20260418T153012345Z-s142-k3x9qa.db.br

# Restore with custom project path
bun run <sams>/scripts/restore-backup.ts --project /path/to/project --backup sams-backup-20260418T153012345Z-s142-k3x9qa.db.br

# Explicit import from a folder you name (see Which backups a restore accepts)
bun run <sams>/scripts/restore-backup.ts --backup-dir /path/to/backup/folder --backup sams-backup-000086-20260422.db

# Federation: name the one workspace explicitly (required for list, verify and restore)
bun run <sams>/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --list
bun run <sams>/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --verify federation-backup-20260418.db.br

# Restore federation.db (see Prerequisites: every process using that workspace stopped)
bun run <sams>/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --backup federation-backup-20260418.db.br

# Restore legacy uncompressed backup (still supported)
bun run <sams>/scripts/restore-backup.ts --backup sams-backup-000086-20260422.db

# Skip safety copy (not recommended)
bun run <sams>/scripts/restore-backup.ts --backup sams-backup-20260418T153012345Z-s142-k3x9qa.db.br --no-safety-copy
```

### What the script does

A restore (`--backup`), in the order the script prints its steps:

- **Before Step 0** it reserves its own working folder beside the database, `<database>.restore` (`.state/sams.db.restore`), ahead of every decision about the target. A second restore of the same database refuses while that folder exists. Each restore tries to remove it as it exits; one interrupted before then (its process killed, the machine stopped) leaves it, and the next restore refuses and names it. Remove it only when it is a real folder (not a link or junction) left by a restore that is no longer running (its `restore.json` names that restore's process and start time) and it holds nothing but `restore.json`, `staged.db` and SQLite's files beside `staged.db`; if its origin or contents are uncertain, leave it in place. It never holds the live database. It then decides the backup folder and the project (above) and prints the plan: `Backup`, `From:` (the backup folder's physical path, links and junctions followed) and `Target`. A project database that is a file link is restored as the file the link points to; the link keeps pointing at it and is not checked again afterwards.
- **Step 0** stages the selected backup's exact bytes (a `.db.br` decompressed) in that working folder, read from the file selected in the folder as chosen: a folder re-pointed afterwards does not change what is installed. A pre-migration backup's staged bytes must have the approved digest.
- **Step 1** checks the staged copy: integrity, then the schema and project rules above. Every refusal up to here leaves the live database as it was.
- **Step 2** opens the live database with an exclusive lock and refuses, changing nothing, if any connection has it open in WAL mode, idle or active. A database not in WAL mode (SAMS always uses WAL) needs `--confirm-closed`, because an idle window cannot be seen there. A file that cannot be read as a database is refused with instructions to move it aside together with its `-wal`, `-shm` and `-journal` files. A missing database whose `-wal`, `-shm` or `-journal` files remain is refused until they are moved with it; with nothing at the path, the restore makes no safety copy and puts the backup there without replacing a file that appears meanwhile.
- **Step 3** writes a safety copy of the live database, `sams-pre-restore-<time>-<random>.db`, via `VACUUM INTO` (if the data is damaged but the schema reads, a raw copy of the file with its `-wal`, `-shm` and `-journal` files). It goes into the backup folder as it was when the restore chose it; the script prints the copy's name and, on the next line, `in <physical folder>`. That file is the undo, and `--list` does not show it: to go back, restore it by name, naming that folder with `--backup-dir` (with `--federation`, the same `--federation --federation-root` instead, since the copy is in that workspace's backup folder). A raw copy (printed `(raw copy)`) is a salvage copy, not a checked image: it may hold damaged pages, and with a non-empty `-wal` or `-journal` beside it a restore refuses it; keep its files together. Leave the safety copy where it is until the restore finishes: if it is moved or replaced before the replacement, the restore stops and replaces nothing. `--no-safety-copy`, or a restore into an empty path, leaves no undo.
- **Step 4** folds the live database's WAL into it and removes its `-wal` and `-shm`. Before the replacement, the restore refuses if a `-wal` or `-shm` has appeared (another process opened the database), and removes a `-journal` only when it is inactive, refusing otherwise.
- **Step 5** flushes the staged file to disk and replaces the live database with it in one rename, checking before each attempt that the target and the safety copy are still the ones it checked. On Windows, if a window opens the file at that moment, the rename fails (after brief retries) and the live database is not replaced, though its WAL may already be folded into it. On Linux and macOS the rename succeeds, and that window can overlay the restored database.
- **Step 6** verifies the restored database: fails if a `-wal`, `-shm` or `-journal` file has appeared beside it (another process wrote during the restore), then checks the integrity and schema of the file it installed. A failure here comes after the replacement and does not undo it; the database replaced survives only in a safety copy, if one was made. Keep everything stopped and establish what is now at the target before retrying or starting SAMS. A clean result does not prove that no window opened during the restore.

### After restore

Install compatible or fixed code before opening the restored older database. On next SAMS startup:
- Built-in versioned schema migrations may then run normally at startup if the backup is from an older version: SAMS first takes a pre-migration backup of the restored database and migrates it only once that backup is approved. If the backup cannot be made, SAMS stays off in that project and migrates nothing.
- Before the migrations, startup finds the session- and file-index tables missing (the backup drops them), re-creates them in one transaction and resets the session cursor (CP-stm-086 B1); this also lets an older backup migrate. If the backup kept a vector table (sqlite-vec failed while it was made), that table is replaced empty in the same transaction. A window without sqlite-vec leaves such an index alone; the first window with it does the work. An older backup (migration stamps 1-2) that kept its vector tables cannot finish its migrations in such a window either: startup stops with a message to start SAMS where sqlite-vec loads, and that window rebuilds the tables and completes the migrations (code audit B-F03). The background session run then re-indexes all session history, off the reply path, and file reconciliation re-indexes the selected scope only; file vector backfill runs only while the source is `ready`. Session and file search return more as the rebuild proceeds; nothing waits for it, and a large history takes a while.
- `sams_status` shows `index_tables_recreated` (when, which tables were created or deferred) and anomalies while an index waits for sqlite-vec or the session index is still rebuilding from all history.
- Embedding backfill regenerates vec0 vectors for current entries of active types. After normal vector-table cleanup, invalidated entries retain state/keyword data but do not regain vectors automatically.
- A project switched to another embedding space (CP-stm-108): the backup drops that space's families too. On restore the consumer stays in the space it was active in; its family is re-created empty at the next open and refills in the background, including superseded and invalidated entries, and `sams_status` shows it catching up. Retention of the earlier space ends, so `scripts/vector-space.ts rollback` has nothing to return to, and a family that was still filling starts again.
- SAMS's graceful degradation (§3.9) ensures all tools work during re-indexing
- Word coverage follows the authorized external maintenance procedure above, not automatic startup repair. Until ready, sams_status reports pending work and search stays exact uncached. Disabled intent is preserved.

A physical restore proves restored prestate and integrity only. It never proves a failed custom/manual/calibrated migration passed and never grants automatic retry authority. Any new forward attempt requires fresh objective-specific preflight and authority under `/sams-calibrated-sqlite-migration`.

### Recovery point truth

A restore returns SAMS to the selected backup point; later state is not guaranteed by markdown mirroring. Sessions, artifacts, exports, and frozen legacy files may provide evidence for governed reconstruction, but they are not RPO guarantees.

---

## Common Recovery Scenarios

### Database corruption
1. Stop everything that can open the database (see Prerequisites)
2. List backups: `--list`
3. Verify the most recent from before the damage: `--verify <filename>`
4. Restore: `--backup <filename>`
5. If the script cannot identify the project because the live database is damaged (not merely locked or unreadable to you), move that database, with its `-wal`, `-shm` and `-journal` files, out of `.state` to a safe place and keep them: a restore into the empty path makes no safety copy, so they are the only copy of it. Then run the script again: SAMS's record then identifies the project, if one of its backups recorded it. Otherwise `--backup-dir` can import an ordinary backup; a pre-migration backup stays ineligible while the project is unidentified.
6. If most recent is also corrupt, try older backups

### Bad migration
1. **First**: Revert or fix the SAMS codebase to a compatible version, and open no window on the project until it is installed: a build whose schema is newer than the backup backs the restored database up and upgrades it again at its next start.
2. Then restore from a pre-migration backup: the `sams-premigration-…-v<from>-v<to>-…` file taken just before that upgrade, shown by `--list` when approved for this project. Pass its file name to `--backup`, not the path a warning or `last_premigration_backup` names; if it is not in the folder the script prints, add `--backup-dir <its folder>` (it still needs its approval there).
3. Open the restored database only with compatible/fixed code. Built-in schema migrations may run normally; do not rerun a failed custom/manual/calibrated migration without fresh preflight and authority.

### SAMS is off after an update
When an update changes the schema and the pre-migration backup cannot be made, or another program keeps the database open so it cannot be locked, SAMS stays off in that project and migrates nothing. Its warning names the cause and the remedy (free space in the backup folder, or a `backup_path` with room, in the settings file it names; close the other program). Fix that, then restart OpenCode: the next start backs the database up and then upgrades it. If the migrations themselves failed after the backup, the migrations that finished stay, and the warning names that backup when it is still offered. While the upgrade is still pending, restarting the same build backs up again and retries the failed step, so unless the cause was transient, install a fixed build or restore that backup first (see Bad migration).

When SAMS sees that another program moved, replaced or re-pointed the database or `.state`, or replaced or overwrote its WAL, while SAMS upgraded the database, it stops with `SOURCE_MOVED` and stays off in that project until OpenCode restarts; a change seen before the backup began is reported as `MIGRATION_NOT_STARTED`, with nothing changed. If the database's path no longer leads to the database it held, SAMS does not upgrade or write the file now at that path. Its warning says what reached the database it held and names the approved pre-migration backup when one is still offered; when the change was seen before any migration ran, the backup just made is not offered, because nothing was migrated. When the warning says the migrations are in the WAL beside that database, keep the database and that WAL together. If the database now in `.state` is not the project's own, put the project's own back, with its `-wal` and `-shm` files if any, then restart. If it is the project's own, restart: the next start opens it if the upgrade reached it, or backs it up and upgrades it again. If the warning says the database may be damaged, or SAMS cannot open it afterwards, restore the backup the warning names (see Bad migration). SQLite cannot protect a database whose files are moved, replaced or re-pointed while a connection holds them, and SAMS does not see every such change, so close OpenCode (on v2, stop the service) before moving, replacing or re-pointing `.state` or its files.

### Accidental state deletion
1. Restore from the most recent backup before the deletion
2. Entries created after the backup are not guaranteed. Use available sessions/artifacts/exports/frozen files only as evidence for a separately governed reconstruction.

### Want to inspect a backup without restoring
```bash
# Verify integrity (handles .db.br decompression automatically)
bun run <sams>/scripts/restore-backup.ts --verify sams-backup-20260418T153012345Z-s142-k3x9qa.db.br

# For manual decompression without the restore script:
#   - 7-Zip (v21+): supports .br on all platforms
#   - brotli CLI: brotli -d sams-backup-20260418T153012345Z-s142-k3x9qa.db.br
#   - Node/Bun: zlib.brotliDecompressSync(readFileSync('file.db.br'))
# Then open the resulting .db file directly in any SQLite viewer
```

---

## Backup Configuration

All settings configurable via `sams.json`:

```json
{
  "backup_enabled": true,
  "backup_session_interval": 5,
  "backup_max_age_days": 7,
  "backup_max_count": 10,
  "backup_path": null
}
```

To disable automatic backup: `"backup_enabled": false` (periodic backups only; pre-migration backups still run)
To change backup directory: `"backup_path": "/path/to/custom/backup/dir"`. Each project then writes to its own subfolder there, `<project UUID>-<8 hex>` (`project-<16 hex>` for a database without a UUID), so projects sharing it never rotate each other's backups; a moved or copied project starts a new subfolder. Backups already written stay where they were; reach them with `--backup-dir`.
