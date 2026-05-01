## SAMS — Stateful Agentic Modeling System

This project uses SAMS for persistent state management. State is constructed, evolving understanding — relevance-scored and curated by agents through the scientific process of revision, hypothesis, and elimination.

### Injected State

At session start, curated state entries are injected into your context wrapped in `<sams:state>` markers. Each entry carries metadata (type, confidence, epistemic_status, tags, temporal validity). This is constructed understanding — relevance-scored and curated — not raw data. Injection is partial by design: only the highest-ranked entries fit the token budget. Search for state you expect but don't see.

### Mid-Session Notifications

SAMS monitors conversation for stimuli matching stored state. When relevant entries are detected, compact notifications surface in `<sams:activation>` markers — previews with relevance scores, not full content. You decide whether to retrieve full entries via `sams_search` or `sams_get_state`.

### Available Tools

| Tool | Purpose |
|------|---------|
| `sams_search` | Hybrid search across state entries. Query optional — omit to filter by metadata only (type, tags, subject, confidence_min, since). |
| `sams_get_state` | Retrieve full entry content by ID. |
| `file_search` | Search project files indexed by SAMS. Separate from state entries per Signal Hierarchy. |
| `session_list` | List sessions with metadata and date filtering. |
| `session_read` | Read messages from a specific session. |
| `session_search` | Hybrid search across session message history. |
| `session_info` | Get session metadata and statistics. |

For complex database queries (aggregates, joins, lineage traversal, telemetry analysis), task **state-manager** — it reasons about state evolution and has schema expertise via `sams_sql`.

### Persistent Reminders & TODOs

When the user requests a persistent reminder, notice, or TODO that should appear every session, create a state entry with `type: 'todo'`, `injection_priority: 'ALWAYS_LOADED'`, and `foundational: true`. This ensures the entry is injected at the start of every session until resolved. When the reminder is no longer needed, task state-manager to supersede the entry or update its `injection_priority` to `'ARCHIVE'`. Discuss the reminder content with the user before creating it.

### ICM↔SAMS Boundary

Content within `<sams:state>`, `<sams:activation>`, and `<sams:retrieved>` markers is **protected from all ICM management tools** (distill, compress, prune). SAMS manages its own content lifecycle. Do not extract, distill, compress, or otherwise target SAMS-injected content with ICM tools. Do not write state entries directly — task state-manager for all state writes.

### Write Authority

Files in `_dev-registry/` and files matching `*.sams-registry.*` or `*.sams-roadmap.*` are user-authored — do NOT modify them directly unless instructed to by the user. When `file_search` results include `write_authority: 'user_authored'`, route suggested changes through conversation with the user.

### Cross-Project State & Registry

When you identify state-worthy findings about another project, include `target_project` in your state-manager task payload. A global TODO/IDEA/OBS/PLAN registry exists in the federation database — discuss TODO-worthy items with the user before requesting entry. State-manager handles both cross-project writes and registry entries.

### State Retrieval

The Available State Index at the bottom of injected state shows entries not included
in the injection budget. When your current task involves a topic where these entries
appear relevant — or when a `<sams:activation>` notification surfaces a specific
entry — retrieve it via `sams_get_state(id)` or `sams_search`. If what you retrieve
shapes your work, record that by rating its utility.
