# Core concepts

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md).*

## Entry types, status and confidence

Every entry has one of eight types, a title, a body, an optional short summary, a section (a heading-like path that groups related entries), tags (free labels) and optional trigger phrases (words that bring the entry up in search when they appear in a query). Searches can be limited to a section or to tags, and merge suggestions compare only entries of the same type and section.

| Type | Holds, for example |
|---|---|
| `project_state` | The project's identity and purpose; its current status and open workstreams |
| `working_model` | Synthesized understanding of how a system, process or problem works |
| `decision` | A choice made, with its rationale, the alternatives weighed and what would reverse it |
| `constraint` | A rule that limits the work (a standing limit) and the kinds of work it applies to |
| `guide` | How to do something in this project |
| `observation` | A dated finding or measurement |
| `todo` | Open work or a reminder |
| `agent_state` | Records about agents, such as older performance profiles kept as history (current performance assessments are kept separately, outside entries; see `sams_assessment` in [Tools](tools-and-workflow.md#tools)) |

Two separate fields describe the claim itself:

- **Status** (its *epistemic status*: how far the claim is established) is one of `asserted` (stated), `hypothesis` (proposed, to be tested), `verified` (confirmed by evidence), `disputed` (challenged by conflicting evidence), `eliminated` (ruled out) or `superseded` (replaced). "Retries cause the duplicate orders" can be held with high confidence and still be a `hypothesis` until someone tests it.
- **Confidence** (0–1) says how certain the claim is, with its source recorded: confirmed by the user, inferred by an agent, derived from a synthesis of other entries, or adjusted automatically (for example, raised when the same claim is written again).

Each entry also has a *priority*, set by state-manager, that in effect controls where it is shown: pinned (shown in every session-start state), searchable (the default), or archived (kept, and searchable on request, but left out of the session-start state). Changes to a pinned entry are announced to sessions already under way; marking an entry *foundational* gives an entry that is not pinned the same change notices, without a place in every session-start state (see [Change notices](#change-notices)). Entry IDs take the form `<project-name>:<number>`, so entries can be cited across projects.

## How entries change: update, supersede and merge

**Entries are revised, not erased.** SAMS's write tools never delete an entry: replacing one keeps the old version, and every change is kept in the entry's history and in an append-only audit log.

- **Each write is checked first.** Content that matches an existing entry once whitespace and ISO-style dates (such as 2026-11-19 or 2026-11-19T14:30) are ignored *reinforces* that entry (records that the claim was made again, which can raise its confidence) and stores nothing new. Content closely similar to an existing entry of the same type and section returns a *merge suggestion* with up to three similar entries, and creates nothing, so the agent can decide whether to update one, supersede one, or deliberately create a separate entry. Otherwise a new entry is created.
- **Update** changes an entry in place when its subject is unchanged; the version history keeps each changed field, with full old and new text for content changes.
- **Supersede** replaces an entry whose understanding has changed: the old entry is marked no longer current, with a timestamp, and linked to its successor; both remain readable.
- **Merge** combines several entries about one subject into one synthesis, for example several observations into one explanation, so that understanding is not left scattered across fragments; it records the chain back to every source. A counter flags entries that have been re-synthesized three or more times, a sign that they may have drifted from the original evidence.
- **Time.** Each entry records two kinds of date: when its claim applies to the project, as given by whoever recorded it (from when, and until when once it stops applying; either can be left unset), and when SAMS recorded it. What the project held to be true at a given date, and what had been recorded by then, can both be reconstructed; neither date verifies the claim itself.
- **Work in progress.** A director can ask state-manager to mark an entry as part of an analysis still under way, which keeps it out of merges (state-manager can combine several entries into one) until a stated time, so the findings of an unfinished investigation are not folded into a summary too early.

## Provenance and attribution

Each entry records which agent wrote it, the session that made the write, the session that requested it, and creation and modification times (stored in UTC). Entries that state-manager writes into another project (see item 9 of [Session-start state](#session-start-state)) carry their origin project and session. *Who wrote* an entry is kept separate from *what it is about* (its subject): an assessment of one agent is about that agent but written by another.

## Links between entries

An entry can record what it **relies on** and what it **conflicts with**. A link's target is another entry (in any project), a file in the project, or a citation of an outside source such as a paper or web page; a link can add where in the target, a quoted passage, when it was checked and a short note. Links are recorded deliberately, as the director requests or as state-manager judges; SAMS never infers them from text. Links are carried through revisions and merges, and any write that drops one says so in its result.

The `sams_links` tool follows links in either direction — what an entry rests on, or what rests on a given entry or file — lists gaps (entries recording nothing they rely on, entries recording a conflict, links carried over from the entry's previous version but not confirmed for its current text), so an agent can review entries whose grounds are missing, contested or unconfirmed; and it can check quoted words against the current files. Links supplement an entry's text; search, ranking and the session-start state do not use them. Links are new in SAMS 3.x and in early use.

## Session-start state

**In an adopted project, a session normally begins with a session-start state: a selection from the whole project's entries, composed by fixed rules, not just the results of a query.** When a new session of an agent that receives SAMS's state (every agent except those the `sams_excluded_agents` setting names; see [The agent workflow](tools-and-workflow.md#the-agent-workflow)) gets its first message, SAMS composes the session-start state from the database and stores it in the conversation as a message, in this order. A subagent's session is a new session like any other: its first message is the task it was given, and its session-start state is composed from the records as they stand at that moment.

1. **Entries named in the opening message** — a user, or an agent handing work over, can name entries by ID in a session's first message to point the new session at them. For entries of this project named by ID, a line each saying whether the entry is still current (and its successor or location, where recorded) and, as space allows, a summary and its size, so the agent can fetch what it needs; a standing limit named there is shown in full when it applies to the work.
2. **The project** — identity and purpose; current status and open workstreams.
3. **Standing decisions and limits** — each with its scope and origin (a user decision, a proposal the user approved, or a rule agents derived from work the user directed, where the user's intent was clear). Limits that apply only to particular work appear as one-line pointers naming the kinds of work they apply to.
4. **How the project works** — pinned working models (explanations of how things work), in full or as summary lines when space is short.
5. **Collaborators** — for each collaborating agent role configured in OpenCode (Principal agents and state-manager are not shown), a summary of recorded performance assessments by AI model, so a director can choose which agent and AI model to give a task.
6. **Kept in view** — other pinned entries: reminders, known risks and open items.
7. **Recent changes** — the most recently changed entries.
8. **Index** — further entries ranked for this session, each line saying why it is listed: it matches the opening message, is named by ID in an entry shown above, was recently revised, or was recently rated useful.
9. **Notifications** — when state-manager, working for an agent in another project, records something in this project (for example, that a shared library's interface changed), the next session-start state here says so.

By default the opening-message entries and the index share a fixed limit of 8,000 tokens, and the other sections an allowance of about 25,000 tokens; both are configurable. The allowance is a target, not a cap: identity, status and standing limits are never shortened, so those sections can exceed it, and the session-start state's last lines report any overage. This context is spent by design: the aim is to equip complex reasoning, not to minimize tokens.

The session-start state is stored in the conversation, so resuming a session does not recompose it. SAMS composes a fresh one after the conversation is compacted (OpenCode summarizes a long conversation to free space), after it is rewound (the user returns to an earlier message) to a point before it, or, on a best-effort basis, after the agent reloads its instructions; a fresh one supersedes the earlier one, which stays in the conversation. The rule that some entries are never shortened applies when SAMS composes the session-start state; once it is in the conversation, a context manager such as ACF's ICM can summarize or remove it like any other content.

## Change notices

During a session SAMS adds a short notice when a foundational or pinned entry is created or changes, and when an entry this session received at its start is updated, replaced or marked no longer current. Notices name the change; the agent fetches the current entry if it matters to its work. SAMS sends no notices about entries read from other projects.

A mode that would surface entries mid-session by their similarity to the conversation is built but **off by default**, and its thresholds have not been tuned.

## Use ratings, and why exposure is not use

SAMS keeps four properties of an entry apart: how often it is *shown*, whether it was *useful*, whether it *matches* a query, and whether it is *currently in force* (not replaced or ruled out). None proves another.

- **Ratings are the use signal.** Agents report when an entry actually contributed to their work, with a usefulness score from 0 to 1; state-manager records it. Ratings are sparse by design: no quotas, and no rating means missing evidence, not non-use.
- **Exposure is not use.** Being shown in the session-start state, appearing in search results or being fetched does not count as use. Counting those would reward whatever is already shown, whether or not it helped.
- **Ratings follow the subject.** A rating says a subject was useful; editing the entry does not cancel it, and a successor inherits its predecessor's ratings unless it is about something else. Ratings age out with time rather than being reset by edits. There is no negative rating.
- **What ratings do.** Recent ratings (on a 0–1 scale) of 0.4 or more can list an entry in the session-start state's index with the reason "rated useful", and, when space is short, help decide which pinned reminders and open items keep their full text. They do not raise its search rank.

## Reporting stale or misleading entries

When an entry misled an agent, turned out to be out of date, or could not be found by search though it existed (the agent reached it another way, for example through its ID in another entry), SAMS's instructions ask the agent to report it at the end of its work, and the director passes the report to state-manager. State-manager records the report and, where the evidence supports it, corrects the entry through an ordinary revision or, for an entry search missed, revises how it is described so that later searches are more likely to find it; it records the outcome. Reports not yet resolved are shown to state-manager again in later sessions.
