<!-- Edited by: Partner-Opus 2026-09-23T09:39-05:00 — CP-stm-075: prompt optimization and correctness repairs. -->
# SAMS State-Update Layer

Emit this normal state-update layer only when runtime has dynamically verified exact `migration_status='adopted'` for the current project.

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

**Make sure `/sams-state-update` is loaded** before tasking state-manager; it defines the request contract.

Your request includes state entries to create/update, retrieval ratings for entries SAMS injected or you retrieved, agent assessments for new Session Performance entries, and your director attribution (your session ID, framework role, and agent identity) — concurrent parts of the same workflow.

## Maintenance Edit Boundary

Ordinary state evolution goes through state-manager's governed write tools. Surface state errors you detect and request correction when warranted; state-manager's `sams_sql` maintenance mode is for genuine recovery/correction only, with the user present. `/sams-state-update` supplies the boundary.

## Tasking State-Manager

If you are not state-manager, task state-manager via the Task tool and provide the complete structured request from `/sams-state-update`. If you are state-manager, execute the governed operations directly; never task yourself.

Async tasking is ideal when you don't need updated state before your next step. When state must be current before delegation (so downstream agents inherit the latest understanding), synchronous tasking is appropriate. Use judgment on which fits the situation.

## Registry Entries (TODO/IDEA/OBS/PLAN)

When the user approves a TODO, IDEA, OBSERVATION, or PLAN during conversation, include it in the same state-manager task alongside your state entries. State-manager writes registry entries to federation.db via `sams_sql` with `target: 'federation'`. Do not create registry entries without user approval — the conversational gate (§8.6.3) requires user buy-in before entry.
