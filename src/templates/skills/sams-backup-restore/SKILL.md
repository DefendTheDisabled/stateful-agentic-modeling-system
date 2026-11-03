---
name: sams-backup-restore
description: "SAMS backup status, recovery procedures, and restores. Load when asked about these; covers metadata queries, filenames, restore prerequisites, and recovery scenarios."
---

# SAMS Backup & Recovery
Edited by: Partner-Opus 2026-10-31T21:39-05:00 — CP-stm-108: per-space embedding families in backups and their refill after a restore; earlier history is in Git.

## Purpose

On-demand reference for inspecting SAMS backup state and guiding users through database recovery. Agents do not carry recovery procedures in normal context — load this skill when backup or restore help is needed.

---

## Backup Architecture Summary

SAMS creates automated rotating full-snapshot backups of **irreplaceable SAMS-unique data** only:
- State entries, metadata, scores, lineage, retrieval feedback, co-activation pairs
- Session and file source indexes are **excluded** and rebuild from OpenCode's database and the project files (CP-stm-086 B1). File source readiness resets after derived-table recreation; a previous first-reconciliation flag remains history, not permission to admit old-writer rows. CP-stm-111 re-establishes current scope/layout and reports source exceptions separately. File vector backfill runs only while the source is `ready`; pending source work and vector coverage are different progress measures. A ready-with-exceptions source is not complete source coverage. Inspect `sams_status.file_index` for the distinction.

Backup files are **Brotli compressed** (`.db.br` extension) for efficient storage. A typical 24MB uncompressed backup compresses to ~1.3MB (95% reduction). Stored at `{project_root}/.state/backups/`.

**Triggers**: Every 5th primary session (when changes exist) + calendar ceiling (7 days max gap), plus a first backup when none exists. Federation triggers are checked independently.
**Execution**: the copy runs in a background Worker launched after a primary session's first selection; nothing waits for it, and on a large database it takes minutes (CP-stm-086). A file ending `.<job id>.tmp` in the backups folder belongs to a running or interrupted job; later jobs remove such files once they are 24 hours old.
**Rotation**: 10 backups retained, oldest deleted. Legacy uncompressed `.db` backups are also recognized during rotation for backward compatibility.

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
  'backup_started_at', 'backup_attempt_at'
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

**Changes pending backup**: If `backup_change_counter > last_backup_change_counter`, backup-relevant changes, including search/fetch observations, `file_search` call records and file-search retention rollups, even without a state edit, have not reached a recorded backup. Normal due/rotation rules still apply, not one backup per search.

**Last launch without a new backup**: `backup_attempt_at` later than `last_backup_at` means the last job is still running, failed, was interrupted, or found nothing to copy. A job that found nothing to copy removes its `backup_started_at`; one still present long after launch points to a failure or interruption — check the SAMS debug log.

### List backup files

Use filesystem tools to list `{project_root}/.state/backups/`:
```
sams-backup-000142-20260418.db.br   # session 142, April 18 2026 [brotli]
sams-backup-000132-20260415.db.br   # session 132, April 15 2026 [brotli]
sams-backup-000086-20260422.db      # session 86, April 22 2026 [legacy uncompressed]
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

Pattern: `sams-backup-{SESSION_INDEX}-{YYYYMMDD}.db.br`

- **Session index**: 6-digit zero-padded global session counter at backup time. Higher = more recent.
- **Date**: Human-readable date for quick identification.
- **`.db.br`**: SQLite database, Brotli compressed. Legacy `.db` files are uncompressed.
- Files sort lexicographically in chronological order.

---

## What's in a Backup vs. What Gets Re-Indexed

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

1. **Close every OpenCode window that uses the database, and start none until the restore finishes.** For a project restore, that is every window open on this project. For `--federation`, it is every window in every project of the workspace, because each one keeps the federation open. The script refuses, changing nothing, while a window has the database open in WAL mode (the mode SAMS always uses). It cannot reliably see a window that starts while it runs: on Linux and macOS such a window can undo the restore.
2. Identify the correct backup to restore (for `federation.db`, in the backups folder of the workspace you name with `--federation-root`; the script prints the target and folder it uses)
3. The restore script handles everything else (including decompression of `.db.br` files)

### Restore Script

```bash
# List available backups (shows both .db.br and legacy .db)
bun run sams/scripts/restore-backup.ts --list

# Verify a specific backup (decompresses .db.br automatically)
bun run sams/scripts/restore-backup.ts --verify sams-backup-000142-20260418.db.br

# Restore from backup
bun run sams/scripts/restore-backup.ts --backup sams-backup-000142-20260418.db.br

# Restore with custom project path
bun run sams/scripts/restore-backup.ts --project /path/to/project --backup sams-backup-000142-20260418.db.br

# Federation: name the one workspace explicitly (required for list, verify and restore)
bun run sams/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --list
bun run sams/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --verify federation-backup-20260418.db.br

# Restore federation.db (close every window using that workspace)
bun run sams/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --backup federation-backup-20260418.db.br

# Restore legacy uncompressed backup (still supported)
bun run sams/scripts/restore-backup.ts --backup sams-backup-000086-20260422.db

# Skip safety copy (not recommended)
bun run sams/scripts/restore-backup.ts --backup sams-backup-000142-20260418.db.br --no-safety-copy
```

### What the script does

1. Decompresses `.db.br` backup to temporary file (if Brotli compressed)
2. Verifies decompressed backup integrity (`PRAGMA integrity_check`) — **before** replacing live DB
3. Takes an exclusive lock on the live database and refuses, changing nothing, if any window has it open in WAL mode, idle or active. A database not in WAL mode (SAMS always uses WAL) needs `--confirm-closed`, because an idle window cannot be seen there. A file that cannot be read as a database is refused with instructions to move it aside together with its `-wal`, `-shm` and `-journal` files. A missing database whose `-wal`, `-shm` or `-journal` files remain is refused until they are moved with it
4. Creates pre-restore safety copy via `VACUUM INTO` (if the database's data is damaged but its schema reads, falls back to a raw copy of the file with its `-wal`, `-shm` and `-journal` files)
5. Folds the live database's WAL into it and removes its WAL, SHM and inactive journal files, so nothing of the old database is left beside the new one
6. Replaces the live database with the decompressed backup in one rename (copied to `.restore-tmp` and flushed to disk first). On Windows, if a window opens the file at that moment, the rename fails and the live database stays as it was. On Linux and macOS the rename succeeds, and that window can overlay the restored database
7. Verifies the restored database: fails if a `-wal`, `-shm` or `-journal` file has appeared beside it (another process wrote during the restore), then checks its integrity. A clean result does not prove that no window opened during the restore
8. Cleans up temporary decompressed file

### After restore

Install compatible or fixed code before opening the restored older database. On next SAMS startup:
- Built-in versioned schema migrations may then run normally at startup if the backup is from an older version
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
1. List backups: `--list`
2. Verify the most recent: `--verify <filename>`
3. Restore: `--backup <filename>`
4. If most recent is also corrupt, try older backups

### Bad migration
1. **First**: Revert or fix the SAMS codebase to a compatible version
2. Then restore from a pre-migration backup
3. Open the restored database only with compatible/fixed code. Built-in schema migrations may run normally; do not rerun a failed custom/manual/calibrated migration without fresh preflight and authority.

### Accidental state deletion
1. Restore from the most recent backup before the deletion
2. Entries created after the backup are not guaranteed. Use available sessions/artifacts/exports/frozen files only as evidence for a separately governed reconstruction.

### Want to inspect a backup without restoring
```bash
# Verify integrity (handles .db.br decompression automatically)
bun run sams/scripts/restore-backup.ts --verify sams-backup-000142-20260418.db.br

# For manual decompression without the restore script:
#   - 7-Zip (v21+): supports .br on all platforms
#   - brotli CLI: brotli -d sams-backup-000142-20260418.db.br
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

To disable automatic backup: `"backup_enabled": false`
To change backup directory: `"backup_path": "/path/to/custom/backup/dir"`
