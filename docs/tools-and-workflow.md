# The agent workflow and tools

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md).*

## The agent workflow

**Directors decide what is worth recording; one state-manager agent makes the writes; skills carry the longer procedures.**

- **Directors** are the agents that carry the project's substantive, long-horizon work and decide what is worth recording; in ACF, the Principal and Partner agents. The role matters because directors hold the working model their work builds, so they can judge what should persist, while one executor, state-manager, helps keep the records consistent. SAMS gives its state-update instructions to the agents named in the `state_update_agents` setting in `sams.json`: `"primary"` (agents in top-level sessions, those with no parent session: usually the session you talk to, but also one another session started, for example through ACF's Interlink tool), `"subagents"`, `"*"` (every agent) or a list of agent names, which can mix these. The setting has no default; until it is set, SAMS's setup instructions have your main agent talk the choice through with you. A director that is itself a subagent also needs OpenCode's permission to start state-manager. Directors recognize when understanding has settled and send state-manager one structured request: the understanding to record, the evidence for it, ratings of entries they used, and who is asking (so each change records who requested it).
- **State-manager** is a bundled subagent and the only agent with write tools. It does more than transcribe: it checks the request against existing state, decides how the new understanding relates to it, corrects errors its evidence shows, revises working models that a new decision makes untrue, and reports what it changed or did not change, and why, so the director can catch a mistake and have it corrected. Within the request's scope, which the director can narrow, it does small upkeep on the project's entries — closing to-do entries whose work is finished, correcting other entries where the evidence supports it — and raises with the director only what needs facts, direction or authority it lacks. Each request is a state-manager task, a subagent run that can take several calls to the AI model chosen for it; its cost per request has not been measured, but in one measured week of ACF's daily use state-manager accounted for about 6% of ACF's GPT usage, by a credit-weighted proxy ([Evidence so far](../README.md#evidence-so-far)).
- **Every other agent** reads state through the read tools, with instructions SAMS adds on when and how to use them.
- **Skills** carry the longer procedures: recognizing and writing up state-worthy understanding (`sams-state-update`), SQL schema and query patterns (`sams-schema`), backup and restore (`sams-backup-restore`), careful changes to SAMS's stored data, such as repairs and corrections (`sams-calibrated-sqlite-migration`), writing entries from a project's existing state files or conversation history (`state-migration`), and keeping a project's state in Markdown files where it is still kept there (not yet moved to SAMS, or kept alongside by explicit choice) or in an emergency when SAMS cannot be used (`fallback-state-update`).

**Setup and adoption.** You choose the director agents in `sams.json`, and whether projects join a federation (a workspace of projects that can be searched together) and which embedding model to use through the plugin entry and model setup; on a fresh installation, SAMS's instructions have your main agent walk you through those choices (see [Installing](requirements-and-setup.md#installing)). The state-manager agent comes with built-in model choices, which the plugin entry can replace. A project then needs *adopting*, that is, setting up to use SAMS. Your agent first takes stock with you of any earlier state: notes files, other frameworks' state files and relevant conversation history. If you choose to start empty, state-manager adopts the project with the `sams_adopt` tool, which refuses if the project's lifecycle, its database or known state files show earlier state; it does not search every source, which is why the agent takes stock first. To bring earlier state in, state-manager writes entries from it with the `state-migration` procedure and completes adoption there. Until a project is adopted, SAMS gives agents setup guidance instead of project state; once it is, project state applies from the next request.

**Which sessions receive the project's state.** While SAMS is on in an adopted project, sessions normally receive SAMS's system instructions, and the session-start state with their first message: a subagent's session, whose first message is the task it was given, as much as a session you talk to directly. The `sams_excluded_agents` setting in `sams.json` names the agents that SAMS leaves out, for example a reviewer meant to judge work without the project's accumulated view: they get no SAMS system instructions, no session-start state and no change notices. By default it names `associate-fresh` and `fresh` (ACF's fresh-perspective reviewer, Associate-Fresh); a non-empty list you set replaces that default. When OpenCode asks for a compaction summary instruction, SAMS supplies one even for a left-out agent's conversation, a fresh-perspective one for `associate-fresh`.

## Tools

SAMS adds 20 tools to OpenCode. Ten are available to every agent: nine that only read, and `sams_model_setup`, which installs embedding models after a permission check. Ten write and curation tools are reserved for state-manager, and SAMS removes them from the list of tools offered to every other agent. This separates roles; it is not a security boundary, since any program running as your user can open the database file.

**Tools for every agent**

| Tool | What it does |
|---|---|
| `sams_search` | Search and filter state entries in this project or selected projects; ranked by keyword and semantic match, or filtered by metadata. Results show each entry's status and, for a replaced entry, its successor. |
| `sams_get_state` | Fetch full entries by ID, including other projects' entries; optionally with version history, merge lineage and related entries. |
| `sams_links` | Follow `relies_on` and `conflicts_with` links from or to an entry or file, and list link gaps; optionally check quoted words against files. |
| `sams_status` | Read-only health report: embedding progress, index and maintenance state, configuration sources, curation candidates (entries that may need tidying, such as near-duplicates or oversized entries) and workspace membership; or, given a number of days, a summary of search and session-start activity. |
| `file_search` | Search indexed project files, in this project or across projects. |
| `session_list` | List OpenCode sessions with message counts, date ranges and agents. |
| `session_read` | Read messages from an OpenCode session. |
| `session_search` | Search conversation text: keyword and semantic search in this project's sessions, keyword only in other projects'. |
| `session_info` | Metadata and statistics for one session. |
| `sams_model_setup` | Embedding-model setup. `check` reads the computer and lists the models it can use, with their download and disk sizes and a recommendation; `install` downloads and verifies the chosen one in the background, after OpenCode's permission check for `sams_model_install`; `cancel` stops an install. See [Model setup](model-setup.md). |

`session_list`, `session_read` and `session_info` reach only conversations whose folders lie inside the home's project roots and outside its exclusions, and without a workspace only the current project's; other conversations in the OpenCode home are answered as if they did not exist. `session_search` searches SAMS's indexes instead, which reach differently. See [Which conversations the session tools reach](search.md#project-files-and-conversation-history).

**Write and curation tools — state-manager only**

| Tool | What it does |
|---|---|
| `sams_write` | Create an entry, after the duplicate check (create, reinforce or merge suggestion). Can write into another project. |
| `sams_update` | Change an entry in place, with a version check against concurrent edits and full history; can change an entry by replacing exact passages of its text instead of rewriting it whole. Can write into another project. |
| `sams_supersede` | Replace an entry with a successor when the understanding has changed; the old entry is kept and linked. Can write into another project. |
| `sams_merge` | Combine several entries of this project into one, recording where each part came from. |
| `sams_sql` | Controlled SQL, for questions the other tools cannot answer, such as counts across many entries: read-only queries on this project, another project or the federation database; restricted writes; and a maintenance mode for recovery (see [Maintenance](operations.md#maintenance)). |
| `sams_rate_retrieval` | Record how useful an entry was in one use. |
| `sams_citers` | Find current entries whose text cites given entry IDs (recorded links are followed with `sams_links`), to review what a change affects. |
| `sams_finding` | Record and resolve reports of stale or misleading entries. |
| `sams_assessment` | Record, correct or delete performance assessments of agents, with the AI model that did the work. Assessments are kept in their own records, separate from entries; unlike entries, they can be deleted. |
| `sams_adopt` | Adopt a project that starts with no earlier state, so that SAMS serves it project state from the next request. It refuses, changing nothing, where the project's lifecycle, its database or known state files show earlier state. |

Each tool's full description, as agents see it, is in [`src/plugin/tools.ts`](../src/plugin/tools.ts).
