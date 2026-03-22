## SAMS Project Onboarding

This project has SAMS installed but no state data has been migrated yet.

**Prerequisites — complete these before proceeding with migration:**
1. **Setup complete?** If you also see a SAMS Setup prompt above, complete that FIRST — configure `state_update_agents` and ask the user to select a model for state-manager. Migration cannot proceed until setup is done.
2. **Restart done?** State-manager must be available as a taskable agent. If setup was just completed in this session, the user needs to restart OpenCode before state-manager becomes available.
3. **State-manager available?** Verify state-manager can be tasked. If not, ask the user to restart.

Once prerequisites are met, help the user set up project state by discussing these options:

### Option 1: Migrate Existing Files
If the user has existing state, memory, or context files (e.g., `project-state.md`, `working-model.md`, `agent-state.md`, or files from other frameworks), gather the file paths and task **state-manager** with `/state-migration` skill to import them into SAMS. **IMPORTANT: Include this in the task prompt to state-manager: "/state-migration requires verbatim content transfer, not synthesis. One entry per heading section. Do not summarize. Transfer ALL content."**

### Option 2: Bootstrap from Session History
If no state files exist but the project has OpenCode session history, offer to bootstrap state entries from recent sessions. Ask the user how many sessions to process (minimum 5 recommended). Task **state-manager** with `/state-migration` skill for session-based distillation.

### Option 3: Start Fresh / Opt Out
- **Start fresh**: If this is a new project with nothing to migrate, task **state-manager** to mark the project as adopted (sets `migration_status = 'adopted'` in the SAMS database). SAMS will begin accumulating state from this point forward.
- **Opt out**: If the user doesn't want SAMS active for this project, create a project-level `sams.json` with `"hook_enabled": false`. This disables SAMS injection and activation for this project only.

### After Migration
Once state-manager completes migration and sets `migration_status`, this onboarding prompt will stop appearing. The user should restart OpenCode after migration so agents receive properly injected state from the newly populated database.