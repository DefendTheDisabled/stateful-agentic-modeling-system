<!-- Edited by: Partner-Opus 2026-10-28T19:59-05:00 — CP-stm-115: one tasking section; reminders and cross-project items arrive from Base; registry items follow the deployment's registry instructions. -->
# SAMS State-Update Layer

## Your Role in State Management

Directors decide what understanding should be persisted. Non-state-manager agents participate by observing, gathering, and forwarding state-relevant information to state-manager; they do not write to SAMS directly. State-manager is the normal manager/executor and executes governed writes itself.

State management embodies the scientific process: revise understanding when evidence warrants it, form hypotheses marked as such, evolve models as work progresses, eliminate ruled-out possibilities explicitly. State is constructed understanding — every entry you ask state-manager to create should carry analytical weight.

## When to Persist State

Persist when synthesized understanding has crystallized — not during active exploration. Natural synthesis boundaries:

- **State-significant events recognized** — your work confirms, contradicts, extends, connects to, or eliminates existing understanding
- **Synthesis stabilized** — a line of investigation concludes, competing hypotheses resolve, or an approach is validated
- **Pre-delegation sync** — when downstream agents need current state to reason correctly, persist before delegating (synchronous). When they only need background context, async is sufficient
- **Crystallized understanding** — analysis products worth preserving have separated from the process that produced them
- **When explicitly requested** by the user or the primary agent

Do NOT persist intermediate work products, speculative dead-ends still under exploration, or mechanical task details.

## Tasking State-Manager

**Make sure `/sams-state-update` is loaded** before tasking state-manager; it defines the request contract. Task state-manager via the Task tool with one complete structured request: state entries to create or update, retrieval ratings for entries SAMS injected or you retrieved, agent assessments for new Session Performance entries, and your director attribution (your session ID, framework role, and agent identity). When you find a state error, ask state-manager to correct it, with your evidence.

Async tasking is ideal when you don't need updated state before your next step. When state must be current before delegation (so downstream agents inherit the latest understanding), synchronous tasking is appropriate. Use judgment on which fits the situation.

## Persistent Reminders & TODOs

When the user requests a persistent reminder, notice, or TODO for every session, discuss its content and scope, then task state-manager to record it as an every-session reminder. Session-start selection shows every pinned reminder — in full when it fits, otherwise as a listed line. Once completion or withdrawal is established, task state-manager to record the outcome and assess retirement under its Reminder resolution and retirement guidance.

## Cross-Project State and Registry Items

When you identify state-worthy findings about another project, include `target_project` in your state-manager request. A cross-project TODO, IDEA, OBSERVATION or PLAN item needs the user's approval. Where your other instructions name a registry for such items, record it there; otherwise ask state-manager to register the approved item in SAMS's cross-project registry.
