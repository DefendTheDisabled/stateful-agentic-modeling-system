---
name: sams-calibrated-sqlite-migration
description: "MUST load BEFORE designing, implementing, reviewing, rehearsing, or executing any SAMS or SQLite data migration, rekey, backfill, identity correction, repair, or coordinated multi-database data change. Use it to minimize the data objective, classify unique versus regenerable state, calibrate backup and verification to actual risk, and build exact resumable evidence-bound execution."
---

# SAMS Calibrated SQLite Migration
Author: Partner-GPT 2026-07-14T21:21:20-06:00
Edited by: Partner-GPT 2026-07-14T22:21:36-06:00 — clarify identity, post-commit inverse recovery, and assurance scaling

## 1. Purpose and Authority Boundary

Use this skill for **data-changing** work in SAMS or SQLite: bounded corrections, rekeys, backfills, repairs, identity corrections, and coordinated changes across databases. Load it before the design is fixed; verification and recovery must follow from the data objective, not be bolted on afterward.

This skill teaches reasoning and assurance. It grants no production-write authority, no direct SAMS state-write authority, and no approval to bypass project-specific governance. Obtain the human, repository, writer-pause, and production authorities required by the actual task.

Do not confuse this skill with `/state-migration`, which governs initial ingestion/bootstrap of state into SAMS. CP-060's one-time identity migration is complete; its history and no-rerun boundary are preserved in the archived CP and committed evidence, not in an active skill.

## 2. Model the Data Before the Migration

Classify every affected and recovery-relevant surface by **recoverability**, not by table size or familiarity.

| Class | Typical examples | Recovery implication |
|---|---|---|
| Unique or irreplaceable state | state entries, lineage, audit/history, retrieval feedback, human/model assessments, user-authored registry data, unsourced runtime state | Preserve exact bytes/rows or a database-level recoverable copy before exposing them to material risk. |
| Authoritative external source | OpenCode session records, project files, other databases that SAMS only reads | Protect only if the migration can modify or invalidate that source. Otherwise record its identity and treat it as the rebuild source. |
| Regenerable derived data | FTS indexes, file/session chunks, embeddings, caches, materialized search data | Prefer deterministic rebuild verification over copying gigabytes of derived state. |
| Mixed or uncertain | tables containing both authored facts and derived columns, unavailable external sources | Split the surface or conservatively treat the uncertain portion as unique until recovery is proven. |

“Regenerable” is a proven property: identify the source, rebuild mechanism, expected time, and validation check. If the source is missing, mutable without versioning, or operationally inaccessible, the derived copy may be irreplaceable in practice.

Map dependencies: foreign keys, triggers, collations, views, FTS/vec synchronization, attached databases, WAL state, application writers, and cross-database ordering. Reason from what the system can change, not from the apparent simplicity of the SQL statement.

## 3. Define the Smallest Data Objective

Write the objective before choosing tools:

> Change exactly **[rows/cells]** in **[databases/tables]** from **[exact preimage]** to **[exact afterimage]**; preserve **[enumerated fields/rows/tables]**; change no schema, cognitive state, external source, or unrelated data.

Specify:

1. exact databases, canonical paths, stable database identity, expected schema versions, and project UUID only where applicable;
2. exact tables, row locators, source and target values, case semantics, and counts;
3. the allowlisted columns that may change;
4. affected-row invariants and cross-database order;
5. protected rows and fields that must remain exact;
6. trigger, cascade, foreign-key, index, and WAL consequences;
7. acceptable intermediate states and maximum interruption window;
8. completion, precommit transaction-abort, postcommit compensation, and stop conditions.

If the objective cannot be stated this precisely, do not compensate with a larger backup package. Investigate until the mutation is bounded, split it into smaller migrations, or choose a governed higher-level mechanism.

## 4. Separate Mechanics from Cognition

A mechanical migration applies an already-decided mapping: exact rekey, normalization, copied value, deterministic backfill, or schema-derived correction. A cognitive change decides what information means: rewriting narrative, synthesizing a profile, choosing current truth, changing confidence, or resolving conflicting evidence.

Never smuggle cognitive evolution into a mechanical packet because both mention the same identity or records. Complete and verify the mechanical data correction independently. Route later semantic, narrative, or profile evolution through ordinary state-manager governance with current evidence, lineage, and the normal `/sams-state-update` protocol.

If a migration action requires a model to interpret meaning at execution time, the objective is not fully mechanical. Stop and move the interpretation before the immutable plan, or use governed state operations instead of raw migration SQL.

## 5. Build an Exact Plan and Guard Set

Prefer a create-only, canonical, hash-identified plan. It should contain enough information to classify and reverse every affected row without consulting mutable prose.

For each database and row, record:

- canonical real path and expected file/topology constraints;
- project UUID where applicable; otherwise an equivalent stable database identity, schema digest, and/or file digest;
- stable row key;
- exact preimage for every field needed to prove identity and preservation;
- exact afterimage;
- allowed changed-column set;
- protected-row preimages;
- expected source, target, affected, and protected counts;
- transaction and cross-database order;
- plan format/version and canonical SHA-256.

Fail closed on:

- exact-case or NOCASE source/target count drift;
- duplicate, missing, extra, overlapping, or partially matching rows;
- canonical-path, link, stable database identity (including project UUID where applicable), schema, table, column, index, or trigger drift;
- unexpected foreign-key/cascade behavior;
- any non-allowlisted field change;
- a plan digest or artifact path that is not the approved one;
- any state that is neither the exact preimage nor exact afterimage.

Capture protected rows because proving targets changed correctly does not prove neighbors stayed untouched. Bind all fields when row identity or an “unchanged” claim depends on them.

## 6. Choose Proportionate Backup and Recovery

Backup scope follows **unique-data exposure and failure blast radius**, not an automatic “copy the whole universe” rule.

### Tier A — Exact preimage recovery

Use an immutable row/cell plan when the mutation is small, every target and protected invariant is exact, and unrelated unique data is not exposed to plausible corruption. Transaction rollback protects only failures detected **before commit**. Recovery after a committed change requires a separately authorized, independently tested exact compensating inverse built from the captured preimages; do not describe transaction rollback as post-commit recovery.

### Tier B — Unique-database backup

Add a WAL-safe SQLite backup of the database’s unique/irreplaceable contents when a bug could affect unrelated unique rows, the operation is broad/destructive, exact inverse recovery is incomplete, or the database/file operation itself carries corruption risk. Verify that the backup opens and represents the intended prestate.

### Tier C — Broader whole-system proof

Include external source databases, project files, derived indexes, or multi-gigabyte copies only when they are themselves mutation targets, their exact joint snapshot is required for restore consistency, their rebuild source is unavailable, or a legal/regulatory/release requirement demands that proof.

Do not copy regenerable sessions, files, indexes, and embeddings merely because they are large and nearby. Record their authoritative source and prove rebuildability instead. Conversely, do not use “regenerable” to avoid backing up unique state embedded in the same database.

## 7. Rehearse on Disposable Copies

For production or irreplaceable data, full rehearsal is the baseline and must exercise the approved mechanism, not a simplified imitation. A low-risk disposable/local-only change may scale rehearsal down only with explicit written rationale, a bounded blast radius, and proof that no unique state is at risk.

1. Create disposable copies or fixtures that cannot resolve to production paths.
2. Bind rehearsal to the exact plan digest and expected source version.
3. Prove the normal transition and preservation invariants.
4. Prove precommit transaction rollback and separately authorized postcommit compensation from captured preimages.
5. Prove idempotent re-entry and interruption behavior.
6. Inject representative drift and confirm it becomes `CONFLICT` before writes.
7. Confirm evidence publication does not turn a failed transaction into a false PASS.

For resumable multi-database work, exercise `PENDING → APPLIED → PENDING → APPLIED`, including interruption after each database boundary. Use a representative real copy when fixtures cannot reproduce triggers, collation, WAL, extensions, or schema behavior.

After a physical restore, install compatible or fixed application code before opening the restored older database. Built-in versioned schema migrations may then run normally at startup. Physical restore proves restored prestate and integrity only; it does not establish custom/manual/calibrated migration PASS or retry authority. Any new forward attempt requires fresh objective-specific preflight and authority.

## 8. Execute as a Resumable State Machine

Classify each database from exact plan-bound rows:

- `PENDING`: every target equals the preimage and all protected invariants hold;
- `APPLIED`: every target equals the afterimage and all protected invariants hold;
- `CONFLICT`: anything else, including mixed rows or preservation drift.

For one database, perform the mutation in a transaction. Check exact affected-row count and plan-bound poststate before commit; rollback on any mismatch.

SQLite cannot provide one atomic transaction across independently opened project databases. For coordinated multi-database work:

1. define an explicit order;
2. transact per database;
3. persist create-only results after each committed boundary;
4. accept only an `APPLIED` prefix followed by a `PENDING` suffix for forward resume;
5. skip already verified `APPLIED` members;
6. stop on every other topology as `CONFLICT`.

Post-commit reversal is an explicit, separately authorized **compensating migration**, not transaction rollback and not an automatic reflex. It must be independently rehearsed against captured preimages before production. Apply exact preimages in reverse database order, classify exact state after each transaction, and accept only the inverse valid prefix/suffix topology. Never edit an approved plan in place to “repair” a conflict.

## 9. Minimize Writer Freeze

Do reviews, plan inspection, approvals, and disposable rehearsal while normal writers continue **when exact final preconditions can detect drift**. Prefer a brief final writer pause. Immediately before production:

1. pause only writers capable of touching the target databases;
2. re-open through existing-only/no-create paths;
3. rerun exact `PENDING` and authority guards;
4. apply and verify while the pause remains;
5. release after accepted `APPLIED` evidence or an explicit stop decision.

A long pre-review freeze is justified only when a stable plan cannot be regenerated, drift cannot be detected exactly, or the operation needs a cross-system snapshot that writers would invalidate. Freeze duration is operational risk; do not lengthen it for ceremony.

## 10. Verify Poststate and Preserve Evidence

Start with the claims needed for acceptance, then choose the lightest checks that establish them. The full evidence list below is the baseline for production or irreplaceable data. A low-risk disposable/local-only change may omit items only when the record states why, bounds the blast radius, and proves no unique state is exposed.

Minimum bounded poststate evidence normally includes:

- approved plan digest and exact source revision;
- canonical paths, stable database identity, schema authority, and project UUID only where applicable;
- prestate classification;
- transaction/result record and exact affected-row counts;
- poststate classification with exact preimage/afterimage comparison;
- non-allowlisted target-field preservation;
- all-field protected-row preservation;
- exact/NOCASE source and target counts;
- read-only `PRAGMA query_only = 1`, `PRAGMA quick_check`, and `PRAGMA foreign_key_check` results where applicable;
- create-only stdout/stderr or failure evidence;
- operator approvals and writer-pause boundaries.

Use `integrity_check` instead of or in addition to `quick_check` when corruption risk, SQLite/file-level operations, release policy, or restore acceptance warrants the extra cost. Verify result payload hashes from canonical bytes. Distinguish a fresh-plan census command from a post-apply verifier; similar output is not interchangeable authority.

Evidence artifacts should be immutable or create-only, ordered, and self-identifying. A success artifact may be published only after its transaction and required checks succeed. Preserve failure evidence honestly; never overwrite it with a retry.

## 11. Stop or Pivot When Assurance Becomes the Larger Hazard

Assurance machinery can create more risk than the mutation: long writer outages, bespoke launchers, broad filesystem traversal, multi-gigabyte copies, manual package recreation, raw access to unrelated databases, or a verifier more complex than the correction.

At each design expansion ask:

1. Which failure does this new mechanism detect or recover?
2. Is that failure plausible under the exact transaction and guard set?
3. Does the mechanism expose more unique data, authority, downtime, or code paths?
4. Can the objective be split or proven more directly?

Stop and simplify when added machinery has higher operational risk than the bounded mutation. Pivot to a smaller objective, per-database steps, governed state-manager operations, an existing backup/restore path, or human-supervised maintenance. More ceremony is not more assurance.

## 12. When Stronger Whole-DB Proof Is Warranted

Escalate beyond row-level plans and bounded checks when one or more of these hold:

- DDL, page-level repair, VACUUM/file replacement, bulk delete, or broad transformation can affect unrelated data;
- triggers, cascades, collations, extensions, or generated content cannot be fully bounded;
- exact row identity/preimages cannot be captured;
- postcommit compensation or restore cannot reconstruct all unique state;
- a database contains substantial unique data and the tool’s failure mode could corrupt the file;
- multiple databases require a logically consistent point-in-time restore, not just resumable ordered application;
- the authoritative rebuild sources are unavailable or unversioned;
- restore readiness itself is the acceptance claim;
- regulation, litigation hold, release policy, or explicit user direction requires stronger proof.

Escalation may mean a verified full SQLite backup, WAL-consistent snapshot set, `integrity_check`, restore rehearsal, independent review, or a longer coordinated pause. Choose the mechanism tied to the actual failure model.

## 13. Worked Lesson — CP-060 Rev12

CP-060 is a lesson in calibration, **not a rigid template**.

The final objective was only 138 `session_agents.agent_id` cells: `principal-partner` → `partner-opus` across four databases (`22/3/78/35`). Rev12 removed the earlier semantic/profile package from migration acceptance. Its create-only row plan captured target preimages and all-nine-field protected Partner-Opus/Partner-GPT/Fresh rows; guarded case, count, path, UUID, schema, trigger, and topology; rehearsed on disposable copies; used per-project transactions and `PENDING/APPLIED/CONFLICT`; allowed exact-prefix resume and a separately authorized compensating migration; and paused target writers only for live precheck/apply/postcheck.

Production plan `358bfe53ab77c58a9cf057fe351f91947893f54441346919ccafa6b793b80a29` passed preapply `PENDING`, changed exactly `22/3/78/35`, and passed postapply `APPLIED`. Bounded read-only checks then recorded `quick_check=ok`, zero foreign-key violations, exact UUIDs/counts, migrated eight-field preservation, and protected all-nine-field preservation. Evidence is committed at parent `1389457` under `Artifacts_Agents/migration/cp-060/structured-only/production-evidence/cp060-rev12-20260714-215646-8fb42390`. No rollback was indicated.

What generalizes is the reasoning: smallest objective, exact preimages, protected invariants, disposable rehearsal, short pause, resumable states, proportionate recovery, and evidence tied to claims. The CP-060 paths, digests, counts, order, and runner do not generalize and MUST NOT be reused.

## 14. Completion Checklist

- [ ] Data classes and rebuild sources are explicit.
- [ ] Objective and unchanged invariants are smaller than the proposed machinery.
- [ ] Mechanical and cognitive work are separated.
- [ ] Plan captures exact target and protected preimages and has an approved digest.
- [ ] Stable database identity/path/schema/case/count/trigger/FK guards are defined; project UUID is required only where applicable.
- [ ] Recovery substrate matches unique-data exposure.
- [ ] Disposable rehearsal proves apply, precommit rollback, separately authorized postcommit compensation, idempotence, and conflict rejection.
- [ ] Writer pause is limited to the final live boundary unless stronger need is proven.
- [ ] Transactions, affected-row checks, and `PENDING/APPLIED/CONFLICT` resume are exact.
- [ ] Poststate and bounded SQLite checks produce create-only evidence.
- [ ] Stronger whole-DB proof is used only where the failure model warrants it.
- [ ] Success, failure, no-rollback, and later cognitive-work boundaries are reported plainly.
