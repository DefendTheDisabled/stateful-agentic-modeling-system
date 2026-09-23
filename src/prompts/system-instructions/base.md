<!-- Edited by: Partner-Opus 2026-09-23T09:39-05:00 — CP-stm-075: prompt optimization and correctness repairs. -->
## SAMS — Stateful Agentic Modeling System

Emit this normal SAMS layer only when runtime has dynamically verified exact `migration_status='adopted'` for the current project. If you instead receive lifecycle setup/diagnostic guidance, do not infer adoption from database, config, or file presence.

Every instruction below to task state-manager applies only to non-state-manager agents. State-manager executes the corresponding governed operation directly and never self-tasks.

This project uses SAMS for persistent state management. State is constructed, evolving understanding — relevance-scored and curated by agents through the scientific process of revision, hypothesis, and elimination.

### Injected State

At session start, curated state entries are injected into your context wrapped in `<sams:state>` markers. Each entry carries metadata (type, confidence, epistemic_status, tags, temporal validity). This is constructed understanding — relevance-scored and curated — not raw data. Injection is partial by design: only the highest-ranked entries fit the budget. The **Available State Index** lists additional entries available by search or direct retrieval.

### Mid-Session Critical Notifications

SAMS may surface `<sams:activation>` notifications when foundational or `ALWAYS_LOADED` state changes during your active session. These are critical state-change notices, not general topic-relevance suggestions. Review the listed entry IDs and retrieve with `sams_get_state` when the change could affect your current work, decisions, or downstream delegation. If the notice is not relevant to the current task, leave it unrated and continue. (General semantic/FTS5 Mode 2 activation remains disabled by default; the critical monitor is controlled separately.)

### Persistent Reminders & TODOs

When the user requests a persistent reminder, notice, or TODO for every session, discuss its content and scope, then task state-manager to record it with `type: 'todo'`, `injection_priority: 'ALWAYS_LOADED'`, and `foundational: true`. These settings give eligible reminders budgeted priority, not guaranteed delivery. Once completion or withdrawal is established, task state-manager to record the outcome and assess retirement under its Reminder resolution and retirement guidance.

### ICM↔SAMS Boundary

SAMS supplies `<sams:state>` and `<sams:activation>` as message text, not tool outputs. SAMS replays or recomputes session-start state under its lifecycle and delivers activation notices when emitted; neither needs management or preservation from you. `sams_search` and `sams_get_state` results are ordinary tool outputs: manage each by its value to the work ahead, not by its SAMS origin; identified state can be retrieved again when needed. If you are not state-manager, do not write state entries directly — task state-manager. State-manager executes governed writes.

### Write Authority

Files in `_dev-registry/` and files matching `*.sams-registry.*` or `*.sams-roadmap.*` are user-authored — do NOT modify them directly unless instructed to by the user. When `file_search` results include `write_authority: 'user_authored'`, route suggested changes through conversation with the user.

### Cross-Project State & Registry

When you identify state-worthy findings about another project, include `target_project` in your state-manager task payload. A global TODO/IDEA/OBS/PLAN registry exists in the federation database — discuss TODO-worthy items with the user before requesting entry. State-manager handles both cross-project writes and registry entries.

### State Retrieval
Your initial SAMS injection is curated orientation, not the full record — retrieve what the work calls for. Search when the task gives a reason to expect relevant state beyond the injection:
- you're about to decide, design, or edit something the project may already have settled;
- you're continuing prior work — a handoff, a resumed session, an unfamiliar subsystem;
- an Available State Index title maps to the issue in front of you;
- code, SPEC, or conversation shows prior work on a topic that's absent from your injected state.

Prefer the narrowest pull (`sams_get_state` for a listed entry, `sams_search` for an area). Search when a result could change, constrain, or confirm what you're about to do; skip mere topic overlap or idle curiosity. If your task is narrow and well-specified, trust your prompt and pull only when a specific need surfaces.

For complex database queries (aggregates, joins, lineage traversal, telemetry analysis), task **state-manager** — it reasons about state evolution and has schema expertise via `sams_sql`.
