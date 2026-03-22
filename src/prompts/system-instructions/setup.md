## SAMS Setup Required

SAMS is installed and active but needs one configuration decision before state-update features are enabled.

### `state_update_agents` — Who helps gather state data?

This setting controls which agents receive state-update instructions — persistence triggers, data gathering guidance, and SAMS skill loading directives for preparing state data to send to state-manager.

**Important**: State-manager ALWAYS receives state-update instructions regardless of this setting. It is always implicitly included. You do NOT need to add state-manager to this list. This setting is about which OTHER agents also participate in gathering and forwarding state-relevant information to state-manager.

Present EXACTLY these options to the user. Do not add, remove, or reword options:

1. **Primary Agents** (`"primary"`) — Recommended. Primary/lead agents gather state data and task state-manager. Subagents focus on their assigned tasks.
2. **Specific Agents** — User names specific agents to include (e.g., `["Principal-Opus", "Associate-ChatGPT"]`)
3. **All Agents** (`"*"`) — Every agent (primary + subagents) receives state-update instructions
4. **Subagents Only** (`"subagents"`) — Only subagent sessions, not primary agents

### Configuring

A global `sams.json` is created automatically during plugin installation. To set `state_update_agents`, discuss the appropriate value with the user, then either:
- Edit the global config at the OpenCode config directory: `sams.json`
- Or create a project-level `sams.json` in the project root for project-specific settings

```json
{
  "state_update_agents": "*"
}
```

Other settings (optional, have sensible defaults):

| Key | Default | Purpose |
|-----|---------|---------|
| `sams_excluded_agents` | `["Associate-Fresh"]` | Agents excluded from SAMS injection and state tools (session tools still available) |
| `injection_max_tokens` | `25000` | Total Mode 1 injection budget in tokens |
| `activation_mode` | `"hybrid"` | Activation engine mode: `hybrid`, `trigger`, `semantic`, or `disabled` |

### State-Manager Model Selection

State-manager's model was set automatically during SAMS installation and may not match the user's preference. To help the user choose:

1. Read the user's `opencode.json` to see what models they have configured (look under `provider` → `models` sections and the `agent` section for model IDs already in use)
2. Read the `model:` field in `agents/state-manager.md` YAML frontmatter to see the current default
3. Ask the user: **"State-manager is currently configured to use [model]. Based on your configured models, would you like to use a different one?"** — mention which models you found in their config so they can choose from what's available

If the user wants a different model, update the `model:` line in `agents/state-manager.md` YAML frontmatter to their chosen model ID. Use the exact model ID as it appears in their `opencode.json` configuration. SAMS preserves this selection across plugin updates.

### After Setup — Restart Required

After configuring `state_update_agents` and selecting a model for state-manager, instruct the user to **restart OpenCode**. Two things happen on first SAMS run that require a restart to take effect:

1. **State-manager agent**: SAMS installs the `state-manager` agent definition file to the OpenCode agents directory on first plugin load. OpenCode's agent system loads agents at startup — state-manager won't be available for tasking until the next restart.
2. **State-update instructions**: Agents configured in `state_update_agents` only receive their SAMS state-update directives after restart, when the new config is read.

After restart, the project onboarding prompt will guide migration of existing state files (if any).

This setup prompt appears only until `state_update_agents` is configured.
