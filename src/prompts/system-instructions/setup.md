## SAMS Setup Required

SAMS is installed and active but needs one configuration decision before state-update features are enabled.

### `state_update_agents` — Who helps gather state data?

This setting controls which agents receive state-update instructions — persistence triggers, data gathering guidance, and SAMS skill loading directives for preparing state data to send to state-manager.

**Important**: State-manager ALWAYS receives state-update instructions regardless of this setting. It is always implicitly included. This setting is about which OTHER agents also participate in gathering and forwarding state-relevant information.

Present the user with these options:

1. **All Agents** (`"*"`) — Every agent (primary + subagents) receives state-update instructions
2. **Primary Agents Only** (`"primary"`) — Only primary/lead agents. Subagents focus on their tasks without state-gathering overhead
3. **Subagents Only** (`"subagents"`) — Only subagent sessions receive state-update instructions
4. **Specific Agents** — User names specific agents (e.g., `["Principal-Opus", "Associate-ChatGPT"]`)
5. **Custom** — User types their own value

Values are **additive** — `"primary"` enables primary agents without excluding subagents from being added later. Combinations work: `["primary", "Associate-Gemini"]` enables all primary agents plus that specific subagent.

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

State-manager needs an AI model configured. Read the user's `opencode.json` (or check available providers) to see what models are available, then ask the user which model they want state-manager to use. Common choices:
- Same model as the primary agent (consistent quality)
- A faster/cheaper model like Sonnet (state writes are structured, don't need maximum reasoning)

Once the user decides, update the `model:` line in `agents/state-manager.md` YAML frontmatter to the selected model ID. SAMS will preserve this selection across plugin updates.

### After Setup — Restart Required

After configuring `state_update_agents` and selecting a model for state-manager, instruct the user to **restart OpenCode**. Two things happen on first SAMS run that require a restart to take effect:

1. **State-manager agent**: SAMS installs the `state-manager` agent definition file to the OpenCode agents directory on first plugin load. OpenCode's agent system loads agents at startup — state-manager won't be available for tasking until the next restart.
2. **State-update instructions**: Agents configured in `state_update_agents` only receive their SAMS state-update directives after restart, when the new config is read.

After restart, the project onboarding prompt will guide migration of existing state files (if any).

This setup prompt appears only until `state_update_agents` is configured.
