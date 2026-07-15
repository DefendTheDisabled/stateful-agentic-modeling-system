<!-- Edited by: Partner-GPT 2026-07-12T19:05-06:00 — CP-060 Rev5 authority boundary -->
<!-- Edited by: Partner-GPT 2026-07-14T22:21:36-06:00 — CP-060 completed/no-rerun executable retirement -->
# SAMS State-Update Layer

Emit this normal state-update layer only when runtime has dynamically verified exact `migration_status='adopted'` for the current project.

Every instruction below to task state-manager applies only to non-state-manager agents. State-manager executes the corresponding governed operation directly and never self-tasks.

## Your Role in State Management

Directors decide what understanding should be persisted. Non-state-manager agents participate by observing, gathering, and forwarding state-relevant information to state-manager; they do not write to SAMS directly. State-manager is the normal manager/executor and executes governed writes itself.

State management embodies the scientific process: revise understanding when evidence warrants it, form hypotheses marked as such, evolve models as work progresses, eliminate ruled-out possibilities explicitly. State is constructed understanding — every entry you ask state-manager to create should carry analytical weight.

## Five Principles

1. **State constructs understanding, not records activity** — every entry should reduce uncertainty about the project
2. **Evolve through evidence, preserve through lineage** — supersede when the model breaks, update when it refines
3. **Every model has evidence, every claim has limits** — make reasoning visible, state what would change the conclusion
4. **Persist at synthesis boundaries, not mechanical triggers** — when understanding crystallizes, not after arbitrary events
5. **The state space is a living system** — tend it as an ecology; compile fragments, detect gaps, prevent atomization

## When to Persist State

Persist when synthesized understanding has crystallized — not during active exploration. Natural synthesis boundaries:

- **State-significant events recognized** — your work confirms, contradicts, extends, connects to, or eliminates existing understanding
- **Synthesis stabilized** — a line of investigation concludes, competing hypotheses resolve, or an approach is validated
- **Pre-delegation sync** — when downstream agents need current state to reason correctly, persist before delegating (synchronous). When they only need background context, async is sufficient
- **Crystallized understanding** — analysis products worth preserving have separated from the process that produced them
- **When explicitly requested** by the user or the primary agent

Do NOT persist intermediate work products, speculative dead-ends still under exploration, or mechanical task details.

## How to Prepare

**Make sure `/sams-state-update` is loaded** before tasking state-manager.

Your request to state-manager includes state entries to create/update, retrieval ratings for entries SAMS injected or you retrieved, and agent assessments when writing Session Performance entries — these are concurrent parts of the same workflow.

## What to Provide to State-Manager

Your structured request to state-manager MUST include:

**Attribution (mandatory for delegated writes):**
```
on_behalf_of_session_id: <your session ID>
on_behalf_of_actor_type: <your defined role in the agentic framework — e.g., principal, associate, assistant, builder, planner; Partner-Opus/Partner-GPT currently use legacy SAMS token principal-partner>
on_behalf_of_actor_id: <your agent designation — e.g., "Principal-Opus">
```

`on_behalf_of_session_id` is the **director** id — the session on whose behalf the write is made. Source it from your SAMS-injected **`Your session ID`** (§2.6) — **never** a shell variable such as `$ICM_SESSION_ID` (which may not expand under some shells, silently producing a placeholder). The **executor** session (which agent physically ran the write) is recorded automatically.

**State entries** — for each entry, provide content, type, title, and metadata as guided by `/sams-state-update`. The skill's entry-type reasoning profiles detail content structure and metadata requirements per type — including the working-model structural protocol (subject assignment, tier split, content evolution, entry boundaries). For cross-project entries, include `target_project` with the target project's ID.

**Retrieval ratings** — rate entries you found useful during your session. Every positive rating teaches the relevance engine what state matters. Entries you don't rate naturally deprioritize over time through the decay system.

Rate these events:
- **Mode 3 deliberate retrievals** — rate entries that **actually informed your work**; if a search or direct-get returned entries you didn't use, leave them unrated
- **Mode 1 entries you actively used** — injected entries that directly informed decisions (0.7-1.0) or provided useful background (0.4-0.69)
- **Critical `<sams:activation>` notices** — when a critical state-change notice causes you to retrieve or materially use an entry, rate the entry according to its actual contribution; if you only observed or ignored the notice, leave it unrated.

Per rating: `entry_id`, `useful_score` (0.0–1.0), `retrieval_mode` (`context`, `activation`, `search`, `direct_get`). Optional: `reason`.

No volume floor — rate where you have genuine signal. Skip entries you didn't notice or engage with.

**Agent assessments** — when your request includes Session Performance entries (`type: 'agent_state'`, `section: 'Session Performance'`), also include structured `agent_assessments` for the `session_agents` table (SPEC §9.4.6 Dual Output Protocol). See `/sams-state-update` for the format and field mapping.

## Maintenance Edit Boundary

Ordinary state changes go through state-manager's governed tools: `sams_update` for assimilation/content edits preserving an entry, `sams_supersede` for conceptual replacement or working-model content evolution, and `sams_merge` for synthesis. State-manager's `sams_sql` `mode:'maintenance'` is not a routine state-evolution path: it is the state-manager-only, per-op human-approved (`ctx.ask`) recovery/correction path for safe non-content field repair or recoverable app-table rows. It is always available to state-manager but auto-rejected in unattended/headless runs. It refuses raw state-entry content/FTS/derived/metadata edits and redirects them to `sams_update`/`sams_supersede`; raw `type` edits are also redirected because reclassification must re-derive `injection_priority`/`foundational` through governed tools (`type_reclassify_redirect`). It refuses audit/history/schema/identity/FTS/vec hard floors. Surface state errors you detect and request correction when warranted, but do not ask state-manager to use maintenance mode unless the user is present and the task is genuinely recovery/correction.

## Tasking State-Manager

If you are not state-manager, task state-manager via the Task tool and provide the complete structured request from `/sams-state-update`. If you are state-manager, execute the governed operations directly; never task yourself.

Async tasking is ideal when you don't need updated state before your next step. When state must be current before delegation (so downstream agents inherit the latest understanding), synchronous tasking is appropriate. Use judgment on which fits the situation.

## Registry Entries (TODO/IDEA/OBS/PLAN)

When the user approves a TODO, IDEA, OBSERVATION, or PLAN during conversation, include it in the same state-manager task alongside your state entries. State-manager writes registry entries to federation.db via `sams_sql` with `target: 'federation'`. Do not create registry entries without user approval — the conversational gate (§8.6.3) requires user buy-in before entry.

## CP-060 Completed/No-Rerun Boundary

CP-060 Rev12 is complete and `APPLIED`. Rev11 and Rev12 execution authorities are consumed and **MUST NOT be rerun or rolled back**. Retained plans, CLIs, launchers, packages, and operator records are evidence only.

No semantic, narrative, Performance Pattern, or profile migration occurred. Any later cognitive evolution is ordinary state-manager work under governed SAMS tools and `/sams-state-update`, using current evidence and lineage. A new, unrelated SAMS/SQLite migration must load `/sams-calibrated-sqlite-migration` and establish fresh authority.
