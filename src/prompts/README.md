# SAMS Prompt Templates

Modular .md prompt files loaded at runtime by `loader.ts` via `fs.readFileSync`.
SAMS is not bundled (runs from source under Bun), so filesystem reads are reliable.

## Directory Layout

```
prompts/
  loader.ts             — fs.readFileSync loader with caching
  README.md             — This file
  system-instructions/
    base.md             — Base layer: context awareness, read tools, ICM boundary, write authority
    state-update.md     — State-update layer: persistence triggers, state-manager tasking, cross-project items
    setup.md            — Setup prompt when state_update_agents not configured
  compaction/
    sams-aware.md       — SAMS-aware 3-block compaction prompt (projects with .state/sams.db)
    standard-acf.md     — Standard ACF 3-block compaction prompt (markdown-only projects)
    fresh-perspective.md — Simplified compaction for fresh-perspective agents
```

## Architecture

The `system.transform` hook (`src/plugin/system-instructions.ts`) loads instruction
text from the .md files in `system-instructions/` at module initialization. The text
is cached — prompt files don't change at runtime. A file's leading HTML comment (its
provenance line) is removed before caching, so agents do not receive it.

Injection is layered (additive):
1. **Excluded agents** (via `sams_excluded_agents` config): No injection, no tools
2. **Base layer**: All non-excluded agents receive context awareness instructions
3. **State-update layer**: Configured agents (per `state_update_agents`) receive additional directives; state-manager does not (its own prompt covers its role)
4. **Setup prompt**: Shown when `state_update_agents` is not yet configured

Compaction prompts in `compaction/` are extracted from `acf-compaction.ts` for
maintainability. The standalone compaction hook plugin may reference these files
or contain its own copies.
