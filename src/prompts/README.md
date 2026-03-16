# SAMS System Instruction Templates

Modular template files composed at runtime by the system.transform hook.
Each file contains instruction text for one injection layer.

## Files (to be populated during deployment config phase)
- base.md — Base layer: context awareness, read tools, ICM boundary
- state-update.md — State-update layer: directives, persistence triggers
- setup.md — Setup prompt when state_update_agents not configured

## Architecture

The system.transform hook (`src/plugin/system-instructions.ts`) currently holds
placeholder instruction text as inline constants (`BASE_INSTRUCTIONS`,
`STATE_UPDATE_INSTRUCTIONS`, `SETUP_INSTRUCTIONS`). During the deployment
configuration phase, these constants will be externalized into the template
files listed above, loaded at plugin initialization, and composed per-agent
based on the layered injection model:

1. **Excluded agents** (via `sams_excluded_agents` config): No injection, no tools
2. **Base layer**: All non-excluded agents receive context awareness instructions
3. **State-update layer**: Configured agents (per `state_update_agents` + state-manager) receive additional directives
4. **Setup prompt**: Shown when `state_update_agents` is not yet configured
