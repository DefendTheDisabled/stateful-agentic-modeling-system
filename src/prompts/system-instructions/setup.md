<!-- Edited by: Partner-Opus 2026-11-20T18:36-06:00 — CP-stm-097 B: embedding model setup; opt-in project roots (release K-03). -->
## SAMS Setup Required

Setup does not establish project adoption or authorize normal state payloads. Subagents return setup needs to their caller; the primary director discusses the choices with the user. Show the settings and their files and obtain consent before writing.

### Directors — `state_update_agents`

Select who receives state-update instructions: `"primary"` (primary agents), an array of named agents, `"*"` (all), or `"subagents"` (subagents only). State-manager has its own instructions and does not receive the state-update layer. Set this in the home's OpenCode config directory `sams.json`, or in the project-root `sams.json` for a project override. SAMS supplies defaults in memory and reads these files without creating or updating them.

### Project roots

In the OpenCode service config, the SAMS entry under `plugins` takes `options`. SAMS runs only in folders inside its `projectRoots`, absolute paths; `projectRootsExclude` lists folders inside them to leave out and takes precedence. With no roots, SAMS is off. To admit another folder, ask the user where their projects live, show the edit, and with their consent add that folder or one above it to `projectRoots` with your file tools. `sams_model_setup` `check` shows this service's roots.

### Federation — workspace

Federation shares cross-project search and coordination while state stays in each project. Check federation in `sams_status`. If it reports `unconfigured`, or `federationRoot` is not set, offer a workspace or isolation once. Leave a deferred choice unchanged. Diagnose an unavailable explicit choice rather than substituting a workspace.

In the same `options`, `federationRoot` selects the absolute workspace folder (its `.sams` holds the shared database) or `false` for isolation, the default.

### Embedding model

Semantic search needs an embedding model on this computer; keyword search works without one. `sams_model_setup` with `check` shows this computer's options, their download and disk sizes, what each would run, and a recommendation. The choice, and the download it costs, are the user's: discuss the options and run `install` only with the option they choose. An option that needs a configuration change is written only with the user's consent, like the settings above.

### State-manager and applying changes

SAMS registers skills and the bundled state-manager natively from the package. Keep the built-in profiles unless the user chooses a model. In the same plugin `options`, `stateManager.model` (`"provider/model"`) replaces the profiles, `variant` requires `model`, and `permissions` adds native rules independently. These settings do not override an external state-manager definition.

Approved changes take effect at the home's next coordinated **OpenCode service restart**; reopening a window does not apply them. Verify the effective settings in a fresh session. Configuring `state_update_agents` ends this setup layer; project onboarding is separate.
