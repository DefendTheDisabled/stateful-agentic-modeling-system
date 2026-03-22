## SAMS Project Onboarding

This project has SAMS installed but no state data has been migrated yet. Before proceeding, verify state-manager is available as a taskable agent (it should have been installed by SAMS and discoverable after an OpenCode restart). If state-manager is not available, ask the user to restart OpenCode first.

Help the user set up project state by discussing these options:

### Option 1: Migrate Existing Files
If the user has existing state, memory, or context files (e.g., `project-state.md`, `working-model.md`, `agent-state.md`, or files from other frameworks), gather the file paths and task **state-manager** with `/state-migration` skill to import them into SAMS.

### Option 2: Bootstrap from Session History
If no state files exist but the project has OpenCode session history, offer to bootstrap state entries from recent sessions. Ask the user how many sessions to process (minimum 5 recommended). Task **state-manager** with `/state-migration` skill for session-based distillation.

### Option 3: Start Fresh / Opt Out
- **Start fresh**: If this is a new project with nothing to migrate, task **state-manager** to mark the project as adopted (sets `migration_status = 'adopted'` in the SAMS database). SAMS will begin accumulating state from this point forward.
- **Opt out**: If the user doesn't want SAMS active for this project, create a project-level `sams.json` with `"hook_enabled": false`. This disables SAMS injection and activation for this project only.

### After Migration
Once state-manager completes migration and sets `migration_status`, this onboarding prompt will stop appearing. The user should restart OpenCode after migration so agents receive properly injected state from the newly populated database.