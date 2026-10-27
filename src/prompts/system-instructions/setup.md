## SAMS Setup Required

SAMS is installed, but this setup layer does not establish project adoption or authorize normal state payloads. Complete configuration without inferring lifecycle authority from database, config, or file presence.

Subagents return setup needs to their caller; the primary director handles installation choices.

### Federation — an installation choice

Federation enables cross-project search and shared coordination while each project keeps its own state. During this installation setup, inspect `sams_status`'s federation result. If it is unconfigured, offer one choice in this conversation: approve a grouping workspace (a folder containing the projects that should share search; its `.sams` folder holds the shared database), choose another existing workspace, or set `federation_root: null` for isolation. Show which config file would change and obtain consent before writing. If the user defers, leave the key unset and do not repeat the question in this conversation; completing the other installation settings ends this setup layer. Do not reopen it merely because another project has not been adopted.

A selected marker/config/environment or explicit isolation needs no question. An unavailable explicit selection needs correction or remounting, not another group chosen silently. Federation can be configured later on request; verify approved changes after restarting. No federation choice establishes project adoption.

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

The keyword forms (`"primary"`, `"*"`, `"subagents"`) may be written bare as shown above, or as single-element arrays (`["primary"]`, `["*"]`, `["subagents"]`) — both are accepted. To name multiple specific agents, use an array (option 2). `"*"` anywhere in an array means all agents.

Other settings (optional, have sensible defaults):

| Key | Default | Purpose |
|-----|---------|---------|
| `sams_excluded_agents` | `["Associate-Fresh"]` | Agents excluded from SAMS injection and state tools (session tools still available) |
| `injection_max_tokens` | `25000` | Advisory rendered-token allotment for the held model and recent changes |
| `index_token_budget` | `8000` | Separate firm rendered-token allotment for the session-start task block and the ranked index; 0 turns both off |
| `activation_mode` | `"disabled"` | Semantic Mode 2 push-activation: `disabled` (default — hibernated, CP-047), `trigger`, `semantic`, or `hybrid` |
| `critical_monitor_enabled` | `true` | State-change monitor (reports new or changed foundational/`ALWAYS_LOADED` entries and, where session-start state is stored in the conversation, changes to entries the session received). Orthogonal to `activation_mode`; set `false` to silence |

### State-Manager Model Selection

State-manager's model was set to a default during SAMS installation. Read the `model:` field in `agent/state-manager.md` YAML frontmatter, then ask the user: **"State-manager is currently configured to use [model]. Would you like to configure it to use a different model?"**

To help the user choose: check the user's `opencode.json` for custom model configurations — users often define their preferred models there with specific context windows, reasoning settings, and variants. If `opencode.json` has custom models defined, mention the relevant ones. If not, the user may be using default models from `/connect` providers, which is also fine — the user can specify any model ID their providers support.

If the user wants a different model, update the `model:` line in `agent/state-manager.md` YAML frontmatter to their chosen model ID. SAMS preserves this selection across plugin updates.

### After Setup — Restart Required

After configuring `state_update_agents` and selecting a model for state-manager, instruct the user to **restart OpenCode**. Two things happen on first SAMS run that require a restart to take effect:

1. **State-manager agent**: SAMS installs the `state-manager` agent definition file to the OpenCode agents directory on first plugin load. OpenCode's agent system loads agents at startup — state-manager won't be available for tasking until the next restart.
2. **State-update instructions**: Agents configured in `state_update_agents` only receive their SAMS state-update directives after restart, when the new config is read.

After restart, the project onboarding prompt will guide migration of existing state files (if any).

This setup prompt appears only until `state_update_agents` is configured.
