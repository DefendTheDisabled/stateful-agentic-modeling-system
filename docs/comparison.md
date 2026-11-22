# How SAMS compares

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md).*

**As of 2026-11-22 (first surveyed 2026-11-19; rechecked before the code release).** These products change quickly.

This page is the survey behind the README's [How SAMS compares](../README.md#how-sams-compares). It covers about sixty systems, product surfaces and research prototypes; some rows are separate surfaces of one product. It was made from their documentation, repositories, release notes and papers, accessed on 2026-11-19 and rechecked on 2026-11-22. Nothing was installed and no benchmark was rerun. "Documented" here means a source describes the behaviour, not that it is on by default; a feature missing from the sources read is not proof that it is impossible; and vendor-reported benchmark numbers are the vendors' claims. Sources, with dates, are listed at the end.

## SAMS, for comparison

Each project keeps a local SQLite database of typed entries (decisions, working models, constraints, observations and others), each with an epistemic status kept separate from its confidence, its origin and its history. Directors (the agents leading the work) request changes; one writing agent, state-manager, checks and writes them and reports changes to what entries claim. Entries are revised in place with their history kept, or superseded with the predecessor kept readable. In a project set up to use SAMS, every new session, a subagent's included, starts from a session-start state covering the whole project, plus a ranked index, unless its agent is configured to work without the project's records; resuming a session does not recompose it. Use is counted only from agents' explicit reports that an entry contributed. Embeddings are computed locally. SAMS runs only on ACF's build of OpenCode v2, for one user on one machine; version 3.0.0 is its first public release.

## Approaches

**Extracted memory.** A model extracts facts, preferences or summaries from conversations or work, and relevant items are selected for later requests.
- *Mem0* adds memories by running an extraction over the messages or text it is given, and also accepts explicit text. Its hosted platform's *Dream* feature supersedes contradicting memories with links to their successors and merges duplicates, keeping the records.
- *ChatGPT memory* keeps saved memories (requested by the user or saved automatically as useful context) and can draw on past chats; its "dreaming" is a background process that learns from many conversations and synthesizes the memory state to keep it fresh, and Memory can also draw on sources such as saved files and connected apps, depending on plan and region. Users can view, correct and delete memories.
- *Codex memories*, off by default, turn eligible past chats into local generated summaries after the session goes idle.
- *Honcho* derives and revises representations of users and agents ("peers") from messages, separating what was explicitly stated from deductive and inductive conclusions.
- *Supermemory* derives a memory graph from documents and messages, distinguishing updates, extensions and derivations; inferred items are flagged and can be approved or declined in a review queue.
- *Claude-Mem* (a third-party tool, not Anthropic's) captures the coding tool's events and uses a separate observer agent to distil typed observations and session summaries.

**Agent-maintained memory files and project notes.** The agent writes and reorganizes notes or knowledge files. Several of these load core files or an index at the start; others expose mounted or shared project notes for the agent to consult, or retrieve relevant facts when needed.
- *Letta Code* keeps an agent's knowledge as files (MemFS). Root files enter the system prompt every turn, a `MEMORY.md` index points to the rest, background "dreaming" subagents can curate, and every saved revision is a Git commit.
- *Claude Code* loads `CLAUDE.md` instructions and, with auto memory, writes typed Markdown notes (user, feedback, project, reference). A capped `MEMORY.md` index is loaded at the start and topic files are read on demand.
- *Claude Projects beta (cloud threads)* gives each cloud task thread the project instructions and an opening `MEMORY.md` index; Claude writes shared project memory, including requirements, decisions and pitfalls.
- *Claude Managed Agents* (memory in beta) mounts workspace documents read-only or read-write; successive versions are attributed to the session that wrote them and can be restored.
- *Cursor Projects* coordinates cloud agents around shared project files where workers record notes, decisions and research; a multiplayer beta shares them across a team.
- *GitHub Copilot Memory* stores repository facts with citations to code, checks the citations against the current branch before use, and lets facts expire (after 90 days by default) unless use validates them.

**Temporal knowledge graphs and knowledge pipelines.** An extraction pipeline turns supplied content into a graph or other derived knowledge.
- *Graphiti* extracts entities and facts from timestamped episodes and records both when a fact held in the world and when the system recorded it; contradictions close a fact's validity rather than delete it. SAMS adapted this two-clock model (one date for when a claim held, one for when it was recorded) from Graphiti.
- *Zep* is a managed context service built on Graphiti, with assembled context blocks and role- and attribute-based access control.
- *Cognee* turns data into entities, relationships and embedded, searchable chunks, with optional custom data models and ontologies. It can distil lessons, review conflicting claims, and learn graph weights from explicit feedback.
- *Hindsight* builds facts and observations from retained content, plus *mental models*: durable, evidence-attributed answers to chosen questions, with bounded version history. One coding-agent package recalls project decisions from git history and past conversations, puts them in front of the agent when it starts work, and keeps curated pages (architecture, conventions, in-flight initiatives) that future sessions start from.
- *MemOS* offers a memory platform for developers, and a local plugin that builds policies and "world models" from agent traces.
- *LangMem* and *LangGraph's store* are toolkits for building memory into applications: LangMem supplies typed extraction and consolidation of memories, and LangGraph's store supplies namespaced storage and retrieval; developers connect them in their applications.

**Instruction files.** Standing guidance written by people and agents, loaded at the start.
- *AGENTS.md* is an open convention, now under the Agentic AI Foundation, read by many agent tools.
- *CLAUDE.md* and *Cursor rules* do the same for their tools; Cursor rules can apply always, by relevance, by file path or on request, and teams can enforce them.

**Smaller project-memory tools for coding agents.** Several keep typed project knowledge locally and are the closest comparators on individual points:
- *Agent Memory MCP* keeps typed decisions, facts, procedures and dead ends with confidence, a lifecycle (draft, active, canonical, superseded, outdated), as-of reads and steward review.
- *MuninnDB* separates a trust level (verified, inferred, external, untrusted) from numeric confidence, with validity windows and supersession.
- *BaseMem* tracks typed facts, decisions, constraints and hypotheses with evidence, confidence, valid time, supersession and links, and assembles a compact project briefing.
- *Projectmem* keeps an append-only event log in the repository, supersedes decisions without deleting them, gives a start briefing, and reaches independent repositories through a registry.
- *Warpforge* keeps typed facts and decisions in a global database with optional in-project overlays.
- *MemoryLedger* records claims against immutable sources with exact-quote evidence, two time axes and hash-chained transitions.
- Also reviewed: Memorix, Vestige, ITHZ MCP, Beads, Basic Memory, Mnemoverse, mcp-memory-service, Caura, CrewAI memory, OpenCode Memory and the MCP reference memory server.

**Research systems.** A-MEM, MemoryOS, Mem-α, Memory-R1, MemRL, EverMemOS, ACE, EvoBelief, MemSkill, G-Memory, MemTrace, MemGovern and the AgentRunbook baselines study how memory is formed, revised, learned or used. Two study choosing collaborators from performance history: CADMAS-CTX and PeerMem.

## Where SAMS differs, and how distinct each point is

"Shared" means published systems already implement the idea; "uncommon" means a few systems do something close, usually with different defaults, authority or scope; "not found" means no counterexample turned up in this survey. None of these is a claim of priority or of better results.

| SAMS property | Verdict | Closest comparators |
|---|---|---|
| Typed, constructed project understanding (decisions, working models, constraints, hypotheses) rather than extracted facts or snippets | Shared | BaseMem, Agent Memory MCP, Projectmem and ITHZ store typed project knowledge; Cognee and Hindsight construct higher-level models; Claude Code and Claude Projects keep structured project notes |
| Epistemic status (hypothesis, verified, disputed, eliminated, superseded) kept separate from confidence | Uncommon | MuninnDB and Agent Memory MCP separate trust or verification from confidence; MemoryLedger records explicit claim states (superseded, disputed, expired); EvoBelief separates falsifiable hypotheses from rule authority |
| Revision with history, supersession that keeps the predecessor, two time axes | Shared | Two time axes: Graphiti and Zep (SAMS's source for the two-clock model), MemoryLedger (with hash-chained transitions) and MuninnDB. Supersession that keeps the predecessor: Projectmem's append-only log, Agent Memory MCP, and Mem0's platform, which links superseded memories. Valid and transaction time go back to temporal databases (Snodgrass and Ahn, 1985) |
| One writing agent (state-manager) writes; other agents are read-only; changes to claims are reported so the director can reverse a mistake | Uncommon | Claude Managed Agents can mount stores read-only for some sessions; CrewAI can restrict writers; Agent Memory MCP, Vestige, Memorix, ITHZ and Caura use review, promotion or quarantine, mostly with several writers or a human gate |
| A curated session-start state covering the whole project, plus a ranked index | Uncommon | Projectmem, BaseMem, Letta Code, Claude Code, Claude Projects beta, Claude-Mem and a Hindsight integration all load project context or an index at the start, with different contents |
| Use counted only from an agent's explicit report of contribution, never from display or retrieval | Uncommon | Mnemoverse, Caura and Cognee collect explicit per-item or outcome feedback (Mnemoverse also strengthens associations on reads); GitHub Copilot Memory upvotes memories it can validate and downvotes wrong or outdated ones, and retrieval alone does not reset a memory's expiry; the MemUse study measures actual use separately from delivery |
| Assessments, recorded for eligible collaborating agent roles and the models that did the work, of how they performed on the project's own work, kept in project state and shown to the lead | Not found | CADMAS-CTX and PeerMem use performance history to choose collaborators automatically, in research settings |
| Project state in the project folder, with search across selected projects' own databases | Uncommon | Projectmem (independent repositories through a registry) and Warpforge (global store plus in-project overlays) come closest |
| Agent-written links to what a claim relies on or conflicts with, with checks of quoted words against current files | Uncommon | MemoryLedger requires exact-quote evidence; ITHZ gates evidence-bound claims; GitHub Copilot Memory checks citations against the current branch; Agent Memory MCP (`drift_scan`) and Projectmem flag memories whose source files have changed (neither is documented as checking quoted words) |
| Local storage and local GPU embeddings, no telemetry or cloud component | Shared | Projectmem (local, no telemetry), mcp-memory-service and sqlite-memory (local embeddings), among others |
| The "state, not memory" framing | Shared idea | Letta's stateful agents, Hindsight's mental models, MemOS's world models, Anthropic's account of context engineering and the CoALA architecture frame memory as evolving or constructed; the wording and the Stateful System Thesis are Sean P. Smith's |

## What others offer that SAMS does not

- **Hosted services, team accounts and multi-user access control:** Zep (role- and attribute-based access control), Mem0's platform (organizations, projects, member roles), Cursor Projects (team multiplayer), GitHub Copilot Memory (repository, organization and enterprise controls).
- **Support for many agent tools:** Mem0, Hindsight, Honcho and Supermemory integrate with several AI coding tools and agent frameworks; AGENTS.md is read by many tools. SAMS runs only on ACF's build of OpenCode v2.
- **Automatic capture without an explicit request:** Mem0's extraction, Claude Code's auto memory, Codex memories (when enabled), Claude-Mem's observer.
- **Graph extraction and graph queries:** Graphiti, Zep and Cognee. SAMS's links are written by agents and are not used for search or ranking.
- **Published benchmark results:** Mem0, Zep, Honcho and Hindsight publish evaluations of their systems, and public suites such as FrontierMemory (run by Letta) rank memory-generation models and harnesses by how much the resulting memory helps agents solve later tasks. SAMS has published none.
- **Plain, portable files:** Letta Code's Git-versioned files and AGENTS.md are easy to read, move and share.
- **Learned or automated curation:** Letta Code's dreaming, Copilot's Dreaming preview and Cognee's feedback-learned weights curate or adapt without a request; several research systems learn memory policies from outcomes.

## Benchmarks

The field's common benchmarks measure different things, and their headline numbers should not be arranged into one leaderboard: results depend on the answering model, ingestion prompts, retrieval depth, dataset version and judge.

- **LoCoMo** asks questions about long two-person conversations.
- **LongMemEval** asks 500 questions over timestamped chat histories, covering extraction, multi-session and temporal reasoning, updates and abstention; a second version uses web and enterprise task trajectories.
- **BEAM** tests memory over generated conversations of up to ten million tokens, including contradictions and updates.
- **MemConflict** tests how systems handle replaced, contradicted and conditional information, scoring the evidence they retrieve separately from their answers.
- **MemoryAgentBench**, **FrontierMemory** and related suites test memory use within agent tasks.

These suites test parts of the problem: recall and use of information from conversations and task histories and, in some, how memory helps later tasks. We found no public benchmark that measures how well a system carries a project's complete working model (its purpose, standing limits and evolving understanding) across independent sessions and agents through long-running work. SAMS has not been evaluated on any of them, and the survey found no published matched comparison of SAMS with another system.

## Sources

External sources, accessed 2026-11-19 and rechecked 2026-11-22. A date in parentheses is the publication, update or release date the source gives; "n.d." means the page gives none.

| System or topic | Sources |
|---|---|
| Mem0 | [How Mem0 works](https://docs.mem0.ai/core-concepts/how-it-works) (n.d.); [Dream](https://docs.mem0.ai/platform/features/dream) (n.d.); [Platform vs open source](https://docs.mem0.ai/platform/platform-vs-oss) (n.d.); [paper](https://arxiv.org/abs/2504.19413) (2025-04-28) |
| ChatGPT memory | [Memory in ChatGPT](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) (n.d.); [memory dreaming](https://openai.com/index/chatgpt-memory-dreaming/) (2026-06-04) |
| Codex memories | [Memories](https://learn.chatgpt.com/docs/customization/memories) (n.d.) |
| Honcho | [representations](https://honcho.dev/docs/v3/documentation/core-concepts/representation) (n.d.); [reasoning](https://honcho.dev/docs/v3/documentation/core-concepts/reasoning) (n.d.); [evaluations](https://honcho.dev/evals) (n.d.); [releases](https://github.com/plastic-labs/honcho/releases) (v3.6.1, 2026-11-11) |
| Supermemory | [graph memory](https://supermemory.ai/docs/concepts/graph-memory) (n.d.); [memory review](https://supermemory.ai/docs/recall/memory-review) (n.d.) |
| Claude-Mem | [README, v16.0.3](https://github.com/thedotmack/claude-mem/tree/v16.0.3) (2026-11-21) |
| Letta Code | [MemFS](https://docs.letta.com/concepts/memfs) (n.d.); [release v0.34.68](https://github.com/letta-ai/letta-code/releases/tag/v0.34.68) (2026-11-21) |
| Claude Code memory | [Claude Code memory](https://code.claude.com/docs/en/memory) (n.d.) |
| Claude Projects beta | [Claude Projects](https://code.claude.com/docs/en/claude-projects) (n.d.) |
| Claude Managed Agents | [Managed Agents memory](https://platform.claude.com/docs/en/managed-agents/memory) (n.d.) |
| Cursor Projects and rules | [Projects](https://cursor.com/docs/agent/projects) (n.d.); [multiplayer](https://cursor.com/blog/projects-multiplayer) (2026-11-10); [rules](https://cursor.com/docs/rules) (n.d.) |
| GitHub Copilot Memory | [concepts](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory) (n.d.); [general availability and Dreaming](https://github.blog/changelog/2026-10-28-github-intelligence-puts-your-code-context-and-history-to-work/) (2026-10-28) |
| Graphiti | [repository](https://github.com/getzep/graphiti) (release v0.31.2, 2026-10-20) |
| Zep | [paper](https://arxiv.org/abs/2501.13956) (2025-01-20); [governance](https://help.getzep.com/v4/governance) (n.d.); [retrieving context](https://help.getzep.com/v4/retrieving-context) (n.d.) |
| Cognee | [improve](https://docs.cognee.ai/core-concepts/main-operations/improve) (n.d.); [feedback](https://docs.cognee.ai/guides/feedback-system) (n.d.); [release v1.6.10](https://github.com/topoteretes/cognee/releases/tag/v1.6.10) (2026-11-18) |
| Hindsight | [mental models](https://hindsight.vectorize.io/developer/mental-models) (n.d.); [coding agents](https://hindsight.vectorize.io/sdks/integrations/coding-agents) (n.d.); [mental models API](https://hindsight.vectorize.io/developer/api/mental-models) (n.d.); [paper](https://arxiv.org/abs/2512.12818) (Dec 2025) |
| MemOS | [paper](https://arxiv.org/abs/2507.03724) (2025-07-04); [local plugin](https://memos-docs.openmem.net/openclaw/local_plugin) (n.d.) |
| LangMem and LangGraph | [LangMem concepts](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/) (n.d.); [LangGraph stores](https://docs.langchain.com/oss/python/langgraph/stores) (n.d.) |
| AGENTS.md | [agents.md](https://agents.md/) (n.d.); [Agentic AI Foundation](https://openai.com/index/agentic-ai-foundation/) (2025-12-09) |
| Agent Memory MCP | [README, v0.19.0](https://github.com/ipiton/agent-memory-mcp/blob/v0.19.0/README.md) (2026-11-19); [lifecycle](https://github.com/ipiton/agent-memory-mcp/blob/v0.19.0/docs/concepts/lifecycle.md) (n.d.); [tools](https://github.com/ipiton/agent-memory-mcp/blob/v0.19.0/docs/MCP_TOOLS.md) (n.d.) |
| MuninnDB | [README, v0.13.0](https://github.com/scrypster/muninndb/blob/v0.13.0/README.md) (2026-11-18); [MCP tool schema](https://github.com/scrypster/muninndb/blob/v0.13.0/internal/mcp/tools.go) (n.d.); [feature reference](https://github.com/scrypster/muninndb/blob/v0.13.0/docs/feature-reference.md) (n.d.) |
| BaseMem | [README](https://github.com/ashvin-to/BaseMem/blob/main/README.md) (n.d.) |
| Projectmem | [repository](https://github.com/riponcm/projectmem) (n.d.); [paper](https://arxiv.org/abs/2606.12329) (2026-06-10, revised 2026-09-30) |
| Warpforge | [memory](https://warpforge.app/concepts/memory) (updated 2026-11-21) |
| MemoryLedger | [README](https://github.com/JiaXtian/MemoryLedger) (n.d.) |
| Other tools | [Memorix](https://github.com/AVIDS2/memorix) (n.d.; npm 1.10.4, 2026-11-18); [Vestige](https://github.com/conorluddy/Vestige) (n.d.); [ITHZ MCP](https://ithz.dev/mcp/) (n.d.; release 2026-09-28); [Beads](https://github.com/gastownhall/beads/tree/v1.3.4) (2026-11-04); [Basic Memory](https://github.com/basicmachines-co/basic-memory) (v1.0.0, 2026-10-29); [Mnemoverse feedback study](https://mnemoverse.com/docs/library/agent-memory-feedback-dilemma) (2026-08-12, updated 2026-10-01); [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service) (v13.0.0, 2026-11-20); [sqlite-memory](https://github.com/sqliteai/sqlite-memory) (n.d.); [Caura](https://github.com/caura-ai/caura) (n.d.); [CrewAI memory](https://docs.crewai.com/en/concepts/memory) (n.d.); [OpenCode Memory](https://github.com/tickernelz/opencode-mem) (n.d.); [MCP reference memory server](https://github.com/modelcontextprotocol/servers/tree/main/src/memory) (n.d.) |
| Research | [A-MEM](https://arxiv.org/abs/2502.12110) (2025-02-17); [MemoryOS](https://aclanthology.org/2025.emnlp-main.1318/) (2025-11); [Mem-α](https://arxiv.org/abs/2509.25911) (2025-09-30); [Memory-R1](https://arxiv.org/abs/2508.19828) (2025-08-27); [MemRL](https://arxiv.org/abs/2601.03192) (2026-01-06); [EverMemOS](https://aclanthology.org/2026.acl-long.2125/) (2026-07); [ACE](https://arxiv.org/abs/2510.04618) (2025-10); [EvoBelief](https://arxiv.org/abs/2610.12789) (2026-10-08); [MemSkill](https://arxiv.org/abs/2602.02474) (2026-02-02); [G-Memory](https://arxiv.org/abs/2506.07398) (2025-06-09); [MemTrace](https://arxiv.org/abs/2610.04838) (2026-10); [MemGovern](https://arxiv.org/abs/2601.06789) (2026-01-11); [AgentRunbook / LongMemEval-V2](https://arxiv.org/abs/2605.12493) (2026-05-12); [CADMAS-CTX](https://arxiv.org/abs/2604.17950) (2026-04-20); [PeerMem](https://arxiv.org/abs/2611.09990) (2026-11-02); [MemUse](https://arxiv.org/abs/2611.01718) (2026-11-01) |
| Framing and history | [Snodgrass and Ahn, A Taxonomy of Time in Databases](https://cs.arizona.edu/~rts/pubs/SIGMOD85.pdf) (1985); [Anthropic, effective context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) (2025-09-29); [CoALA](https://arxiv.org/abs/2309.02427) (2023-09-05) |
| Benchmarks | [LoCoMo](https://aclanthology.org/2024.acl-long.747/) (2024-08); [LongMemEval](https://arxiv.org/abs/2410.10813) (2024-10-14); [BEAM](https://arxiv.org/abs/2510.27246) (2025-10-31); [MemConflict](https://arxiv.org/abs/2605.20926) (2026-05-20); [MemoryAgentBench](https://arxiv.org/abs/2507.05257) (2025-07); [FrontierMemory](https://www.frontiermemory.com/) (updated 2026-11-20) |
