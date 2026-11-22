# Maintenance, backup and restore

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md). The code is not yet public; this page describes SAMS 3.x as it will be published.*

## Maintenance

- **Automatic.** About every 20th session start, SAMS runs bounded maintenance that needs no language model: a database checkpoint, embedding of entries and files still waiting for it, removal of orphaned index rows, and removal of long-absent projects from the federation database.
- **Curation by state-manager.** `sams_status` lists candidates for review — entries waiting for a summary, oversized entries, identical entries, clusters of small fragments on one subject, entries re-merged many times — and state-manager decides what, if anything, to do. It also combines fragments into lasting models and does proportionate upkeep after each request.
- **Recovery mode.** `sams_sql` has a maintenance mode for correcting metadata and other recoverable data. It refuses content edits (those go through the write tools) and refuses to touch the audit trail, version history, identity or schema; every operation is logged with a copy of what it changed. Whether it runs, asks you first or is refused follows your OpenCode permission rule for `sams_sql:maintenance`.
- **Heavier operations**, such as applying migrations offline or rebuilding the keyword index, run through standalone scripts, not agent tools.

## Backup

Backups are on by default.

- **When:** every 5th session you start (subagent sessions do not count), or when the last backup is more than 7 days old — and only if state has changed since.
- **What:** a compacted, integrity-checked, Brotli-compressed copy of the project database in `<project>/.state/backups/`, keeping the 10 most recent. Entries, history, audit, lineage, links and ratings are kept; search indexes and embeddings are left out because they can be regenerated. The federation database is backed up separately, in `<workspace>/.sams/backups/`.
- **How:** in a background worker, so the session is not held up.

Because each project's state lives in its project folder, backing up the folder with your usual backup tool backs up its state too.

## Restore

Restoring is deliberately not an agent tool. A standalone script restores a chosen backup:

- Close every OpenCode window using the project first. The script refuses while any connection holds the database, checks the backup's integrity before touching anything, and keeps a safety copy of the current database.
- After a restore, keyword search over state works at once; the file and conversation indexes and the embeddings rebuild in the background, which on a large project can take hours.
- A restore returns the project to the backup point: changes made after it are lost.

### Going back to an older release

A release that changes the database schema migrates a project's database automatically when it first opens it; an older release then refuses that database, so going back to the older release means restoring a backup taken before the migration.

## Logs

Debug logging is off by default. The embedding service's operational log is designed to contain no text content. A log of database statements that take longer than one second is always on, to find slow work that would delay every session in the OpenCode service; it records the first 200 characters of each such statement, which can include fragments of stored text or file paths, so treat it like the database.
