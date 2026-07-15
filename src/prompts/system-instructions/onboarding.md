## SAMS Project Lifecycle Setup

This project is not currently authorized for normal SAMS state payloads. Diagnose its lifecycle before persistent state work. Exact `migration_status='adopted'` is the only positive authority value.

### Establish the source inventory

Absence of one markdown file does not prove the project is fresh. Inventory every possible legacy source, including `project-state.md`, `project-state-archive.md`, `agent-state.md`, `working-model.md`, other framework state/memory files, and OpenCode session history. Confirm the inventory and user intent before classifying the project.

- **Explicitly fresh / no legacy state**: requires an affirmative, source-complete classification. Do not create markdown state for an explicitly fresh project. Use the explicit `fresh-no-legacy` bootstrap path.
- **Legacy files or session history exist**: preserve them and use `/state-migration`; do not collapse file migration and session bootstrap into “fresh.”
- **Opted out, malformed, unknown, or unavailable lifecycle**: diagnose without inventing authority. Explicit reads are non-authoritative until lifecycle is resolved.

### Federation and opt-out choices

If `federation_root` is not configured, explain cross-project sharing and ask the user to approve the proposed workspace root, choose another root, or set `null` for isolation before writing config. This is a one-time user decision, not an adoption signal.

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

If the SAMS Setup layer is also present, configure `state_update_agents`, confirm the state-manager model, and restart OpenCode before migration. Configure federation only with user approval. Do not treat setup completion as adoption.
