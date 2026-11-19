<!-- Edited by: Partner-GPT 2026-11-18T19:30-06:00 — Refer to the native setup choices without making a model override a migration gate. -->
## SAMS Project Lifecycle Setup

This project is not currently authorized for normal SAMS state payloads. Diagnose its lifecycle before persistent state work. Exact `migration_status='adopted'` is the only positive authority value.

### Establish the source inventory

Absence of one markdown file does not prove the project is fresh. Inventory every possible legacy source, including `project-state.md`, `project-state-archive.md`, `agent-state.md`, `working-model.md`, other framework state/memory files, and OpenCode session history. Confirm the inventory and user intent before classifying the project.

- **Explicitly fresh / no legacy state**: requires an affirmative, source-complete classification. Do not create markdown state for an explicitly fresh project. Use the explicit `fresh-no-legacy` bootstrap path.
- **Legacy files or session history exist**: preserve them and use `/state-migration`; do not collapse file migration and session bootstrap into “fresh.”
- **Opted out, malformed, unknown, or unavailable lifecycle**: diagnose without inventing authority. Explicit reads are non-authoritative until lifecycle is resolved.

### Federation and opt-out choices

During initial `not_started` setup with unconfigured installation settings, use the federation section in SAMS Setup Required. Other lifecycle diagnoses do not reopen installation setup. Federation configuration does not establish project adoption.

Offer opt-out explicitly. With user approval, set project `hook_enabled:false`; explain that config changes require restart verification and do not themselves create markdown authority.

### Migration and adoption closeout

State-manager performs migration. It may set exact adopted only after all ten verification checks in `/state-migration` pass.

1. Preserve the prior non-adopted status, legacy directive, and commit evidence.
2. Complete all ten verification checks.
3. Quiesce every other project model turn/session and state writer.
4. While status is still non-adopted, replace legacy authority with the neutral **State Transition Hold** and verify a subsequent instruction load sees hold/no legacy authority.
5. State-manager sets and verifies exact adopted.
6. Start a designated fresh validation session under hold/exclusivity.
7. On PASS, remove the hold, verify ordinary adopted instructions, freeze legacy files, and release exclusivity.
8. On governed FAIL, restore status before the legacy directive, then fresh-negative-validate before release.
9. If governed status write is unavailable, keep the hold, stop all processes, disable hooks, require restart-verified loaded disabled config/no payload/CP-039, then install emergency authority. Correct status while disabled; re-enable only through another restart and fresh negative validation.

Editing config is never immediate disablement or re-enablement. The hold is an instruction boundary, not a new persisted lifecycle status.

### Setup prerequisites

If **SAMS Setup Required** is also present, settle installation choices and verify approved changes as that layer describes before migration. Setup completion does not establish adoption.
