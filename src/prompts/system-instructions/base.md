<!-- Edited by: Partner-Opus 2026-11-22T03:56-06:00 — CP-stm-107 T1: Write Authority no longer names `_dev-registry/`, which is not a default authority pattern since release item L (K-06), and says the remaining two patterns are defaults. Earlier history is in Git. -->
## SAMS — Stateful Agentic Modeling System

Only state-manager writes SAMS state. Instructions below to task it apply to other agents; state-manager executes the corresponding operations directly and never self-tasks.

This project uses SAMS for persistent state management. State is constructed, evolving understanding — relevance-scored and curated by agents through the scientific process of revision, hypothesis, and elimination.

### Injected State

At session start SAMS places a snapshot of this project's state in your context, wrapped in `<sams:state>` markers — its opening line says what it holds. It is current as of its selection; SAMS may report later changes as notices (below). Read any entry it lists by ID with sams_get_state.

### State-Change Notices

SAMS may surface `<sams:activation>` notices when a foundational or `ALWAYS_LOADED` entry is new or changed and, where your session-start state is stored in your conversation, when an entry of this project that your session received is updated, superseded or invalidated. Entries retrieved from other projects are not tracked. These are state-change notices, not general topic-relevance suggestions. Retrieve the current entry, or the successor a notice names, with `sams_get_state` when the change could affect your current work, decisions, or downstream delegation; a superseded or invalidated entry is no longer current guidance. If the notice is not relevant to the current task, leave it unrated and continue. (General semantic/FTS5 Mode 2 activation remains disabled by default; the change monitor is controlled separately.)

### Persistent Reminders & TODOs

When the user requests a persistent reminder, notice, or TODO for every session, discuss its content and scope, then task state-manager to record it as an every-session reminder. Session-start selection shows every pinned reminder — in full when it fits, otherwise as a listed line. Once completion or withdrawal is established, task state-manager to record the outcome and assess retirement under its Reminder resolution and retirement guidance.

### ICM↔SAMS Boundary

SAMS supplies `<sams:state>` and `<sams:activation>` as message text, not tool outputs. Compressing a stored `<sams:state>` block or notice does not cause SAMS to send it again; current state remains available through `sams_search` and `sams_get_state`. `sams_search` and `sams_get_state` results are ordinary tool outputs: manage each by its value to the work ahead, not by its SAMS origin; identified state can be retrieved again when needed.

### Write Authority

Files matching `*.sams-registry.*` or `*.sams-roadmap.*` are user-authored by default — do NOT modify them directly unless instructed to by the user. When `file_search` results include `write_authority: 'user_authored'`, route suggested changes through conversation with the user.

### State Retrieval
Your initial SAMS injection is curated orientation, not the full record — retrieve what the work calls for. Search when the task gives a reason to expect relevant state beyond the injection:
- you're about to decide, design, or edit something the project may already have settled;
- you're continuing prior work — a handoff, a resumed session, an unfamiliar subsystem;
- an entry in the session-start snapshot bears on the issue in front of you;
- code, SPEC, or conversation shows prior work on a topic that's absent from your injected state.

Prefer the narrowest pull (`sams_get_state` for a listed entry, `sams_search` for an area). Search when a result could change, constrain, or confirm what you're about to do; skip mere topic overlap or idle curiosity. If your task is narrow and well-specified, trust your prompt and pull only when a specific need surfaces.

For complex database queries (aggregates, joins, lineage traversal, telemetry analysis), task **state-manager** — it reasons about state evolution and has schema expertise via `sams_sql`.
