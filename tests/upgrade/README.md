# Upgrade tests

These tests check that a project database made by an earlier SAMS release upgrades cleanly to this build. They run
with the rest of the suite (`bun run test`), or alone:

```
bun --no-env-file tests/isolation/supervisor.ts tests/upgrade/upgrade.test.ts
```

## What runs

`upgrade.test.ts` checks:

- **A fresh install at this build**: SAMS's own startup creates the database. Its migration stamps match this build's
  manifest, and it takes no pre-migration backup.
- **Each saved fixture, upgraded to this build** through the same startup path OpenCode uses. Each one must pass
  these checks:
  - the result's schema equals a fresh install's;
  - every seeded entry, history row, lineage row, rating and link survives unchanged;
  - when the fixture is older than this build, SAMS took exactly one pre-migration backup (`sams-premigration-…`), and
    that backup holds the fixture's own schema and state.
- **Refusals**:
  - a database stamped newer than this build is refused and left untouched;
  - a database with tables but no migration stamps is refused before any backup or change;
  - when the pre-migration backup cannot be written, the upgrade is refused and the database is left at its old
    schema; SAMS stays off in that project and its warning names the cause, the remedy and the exact `sams.json`.
- **Recovery**: the oldest fixture's pre-migration backup, restored with `scripts/restore-backup.ts` over another
  database, upgrades again to the same state. (Startup's restore repair re-creates the session and file index
  tables with its own DDL, so those tables are compared by name only; everything else must equal a fresh install.)
- **First start**: a fresh install has `project_files`' query indexes straight away, not only after a second start.
- **Negative controls**: the same checks must report a failure when links are lost, when a history row is lost, and
  when there is no backup. An upgrade without its backup (`initializePlugin` alone) is now refused by the migration
  gate (`src/core/migration-gate.ts`), which `tests/lifecycle/migration-gate.test.ts` covers.

## Fixtures

`fixtures/<label>-s<schema>.db.br` is a Brotli-compressed SQLite database. `fixtures/<label>-s<schema>.json`
records where it came from:

- the commit and Bun version that made it;
- its migration stamps;
- the SHA-256 of both the compressed file and the database;
- its row counts.

Every fixture is synthetic. A fresh project in a temporary folder is created by SAMS's own startup and filled with
made-up content (`seed.ts`, a garden irrigation planner) through SAMS's own write paths. The generation folder is
replaced by `<fixture-root>` wherever SAMS stored it, then SQLite rebuilds the scrubbed database into a fresh file.
A privacy screen (`fixture-tools.ts`) checks the live rows and all decompressed bytes, including unallocated space,
for paths, addresses and private names. The tests repeat the screen and check each file against its recorded SHA-256.

**Never copy anything from a real `sams.db` into a fixture.**

| Fixture | Schema | Made at | Why it exists |
|---|---|---|---|
| `pre-3.0.0-s22` | 22 | `c5cb9206` | The last sealed production build before schema 23 (CP-stm-128). A `VACUUM INTO` derivative made on 2026-11-23 removes unallocated bytes without changing the fixture's logical contents. Exercises a real migration before any post-3.0.0 migration exists. |
| `3.0.0-s23` | 23 | `f2af8102` | The first public release fixture, made with the release's product code at `3dae9b2c`. Checks an already-current store and supplies a baseline for later upgrades. |

## Adding a fixture for a release

At each release whose schema differs from the last saved fixture's (3.0.0 adds the first public one):

1. Check out the release commit, with `src` committed and clean.
2. From the package root, run `bun --no-env-file tests/upgrade/make-fixture.ts --label <version>`, for example
   `--label 3.0.0`.
3. Commit the two new files in `tests/upgrade/fixtures/`, unchanged, and add a row to the table above.

The script refuses to overwrite a saved fixture. Never edit or regenerate one: an older fixture stands for databases
that already exist. The only exception is a byte-level privacy scrub that leaves its logical contents equal and
records the original identity, method and comparison in the fixture's JSON record.

To make a fixture for an earlier build after the fact:

1. Copy `make-fixture.ts`, `seed.ts` and `fixture-tools.ts` into that commit's checkout.
2. Run the script there with `--out <this repository>/tests/upgrade/fixtures`.

`seed.ts` must keep working on older builds. It feature-tests what they lack (links arrived with schema 23).

## Supported upgrades

SAMS supports upgrading from any public release (3.0.0 onward). The oldest saved fixture, at schema 22, is the floor
these tests prove. Databases from before schema 22 exist only in the developers' own projects and backups. The
migration runner still upgrades them, under each migration's own tests, but no fixture covers them.

## Known limits

- The fixtures leave the session and file indexes empty. Those tables are regenerable: a backup drops them and
  startup rebuilds them.
- Vectors are in the default (nomic) space only, not per-space families of other embedding models.
