## SAMS Project Onboarding

This project has SAMS installed but no state data has been migrated yet.

**Prerequisites — complete these before proceeding with migration:**
1. **Setup complete?** If you also see a SAMS Setup prompt above, complete that FIRST — configure `state_update_agents` and ask the user to select a model for state-manager. Migration cannot proceed until setup is done.
2. **Restart done?** State-manager must be available as a taskable agent. If setup was just completed in this session, the user needs to restart OpenCode before state-manager becomes available.
3. **State-manager available?** Verify state-manager can be tasked. If not, ask the user to restart.

Once prerequisites are met, help the user set up project state by discussing these options:

### Option 1: Migrate Existing Files
If the user has existing state, memory, or context files (e.g., `project-state.md`, `working-model.md`, `agent-state.md`, or files from other frameworks):

**YOU (the primary agent) orchestrate migration in batches:**

1. **Segment the file**: Run the segmentation script to split the file into batch files:
   ```bash
   bun run tests/integration/segment-file.ts <path-to-state-file>
   ```
   This creates a `.migration-batches/` directory with individual batch files (`batch-01.json`, `batch-02.json`, etc.), each containing ~20 segments.

2. **Task state-manager for ALL batches IN PARALLEL**: For each batch file, task state-manager in a SINGLE message with MULTIPLE Task tool calls — one per batch file. All batches run simultaneously. Each task:
   - "Load /state-migration. Read the batch file at `<path>/.migration-batches/batch-NN.json`. Classify each segment and call `sams_write` for each one. Verbatim content — do not summarize. Report entries written vs segments received."
   - State-manager reads the JSON file directly — no need to paste content into the prompt.
   - Parallel execution is safe: batches are independent, SQLite WAL handles concurrent writes, AUDN dedup works regardless of ordering.

3. **After all batches**: Task state-manager one final time to run the verification gate and set `migration_status = 'adopted'`.

This batch approach is necessary because large files have 100+ heading sections, and no model can reliably make 100+ sequential tool calls in a single task without trying to shortcut.

### Option 2: Bootstrap from Session History
If no state files exist but the project has OpenCode session history, offer to bootstrap state entries from recent sessions. Ask the user how many sessions to process (minimum 5 recommended). Task **state-manager** with `/state-migration` skill for session-based distillation.

### Option 3: Start Fresh / Opt Out
- **Start fresh**: If this is a new project with nothing to migrate, task **state-manager** to mark the project as adopted (sets `migration_status = 'adopted'` in the SAMS database). SAMS will begin accumulating state from this point forward.
- **Opt out**: If the user doesn't want SAMS active for this project, create a project-level `sams.json` with `"hook_enabled": false`. This disables SAMS injection and activation for this project only.

### After Migration
Once state-manager completes migration and sets `migration_status`, this onboarding prompt will stop appearing. The user should restart OpenCode after migration so agents receive properly injected state from the newly populated database.