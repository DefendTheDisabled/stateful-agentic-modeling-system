# SAMS — Stateful Agentic Modeling System

> **Status:** released under the MIT licence; the [latest release](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/releases/latest) gives its version and the acf-opencode release it was tested on. SAMS runs as a plugin for [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), v2.2.5-acf.1 at minimum: the fork of OpenCode v2 that ACF runs on. It is developed and used on Windows; its Linux support is experimental, tested only under WSL2. [Installing](#installing) shows how to add it.

SAMS gives the AI agents working on a project a shared *working model* of it: their understanding of the work, its purpose, evidence, decisions and open questions. ACF (the Agentic Collaboration Framework, which SAMS is part of) and its parts share the term: its context manager, [ICM](https://github.com/DefendTheDisabled/intelligent-context-management) (Intelligent Context Management), uses it for what an agent holds in its context window during a session, and SAMS for what a project keeps across sessions. Agents model a problem as they work on it, and what an agent concludes in one session is not in another session's context window unless something records it and puts it there. SAMS keeps it: agents record what they conclude, each new session on the project starts from it, and agents revise it as they learn.

Many memory tools store snippets of past conversations, or facts an AI model has extracted from them, and fetch back the ones most similar to the current request. SAMS instead keeps, as the project's *state*, what the agents have concluded and why, in *entries*: decisions and their reasons, explanations of how parts of the project behave, hypotheses marked as hypotheses, approaches tried and ruled out, and the standing decisions and limits the user has set for the work. Each entry has a *type* (such as decision or observation); a *status* saying where its claim stands (for example hypothesis, verified, or eliminated, meaning ruled out); a confidence figure from 0 to 1; and a record of where it came from (where known) and how it has changed ([Core concepts](docs/concepts.md#provenance-and-attribution)).

Every agent can read SAMS's records wherever SAMS is on. Two roles decide what it records. *Directors* are the agents that carry the project's substantive, long-horizon work and can hand tasks to other agents (*subagents*): in a simple setup, the agent you talk to; in ACF, the Principal (the agent you work with) and the Partners it hands major work to. Because directors hold the working model their work builds, they decide what is worth recording. They ask *state-manager*, a subagent that comes with SAMS and the only agent that writes, to record it. State-manager checks the request against the relevant entries, makes the changes it judges warranted, and reports to the director what it changed or did not change, and why, so a director who spots a mistake can have it corrected without losing the entry's history. One writer helps keep the records consistent; the directors keep them tied to the work.

In a project set up to use SAMS (an *adopted* project; see [Installing](#installing)), when a new session gets its first message (your prompt, or a director's task for a subagent), SAMS normally selects a *session-start state* from the project's records as they stand then and stores it in the conversation before the agent's first response ([Session-start state](docs/concepts.md#session-start-state)). That new session can be any session working on the project: a subagent's as much as a later primary (top-level) session, so a subagent's session-start state can include what its director recorded minutes before. SAMS thus keeps agents on the same page within one primary session as well as across sessions, which is part of how ACF works as one system for agent collaboration. SAMS leaves out agents configured to work without the project's records: by default, ACF's fresh-perspective reviewer, Associate-Fresh ([details](docs/tools-and-workflow.md#the-agent-workflow)). The session-start state sets out the project's purpose, current work and standing decisions and limits, then an *index*: a list of further entries, each with the reason it is listed, so the agent can judge which to fetch. Its default budget is about 33,000 estimated tokens ([Cost to run](#will-sams-work-for-me)).

The design follows a premise that SAMS's designer, Sean P. Smith, sets out in his Stateful System Thesis (excerpt below): what a system knows is not a store of past events or facts to be fetched back, but a model it has built from them, which it uses in the present and whose usefulness depends on its accuracy.

SAMS is the state system of [ACF](https://github.com/DefendTheDisabled/agentic-collaboration-framework): the part that keeps each project's working model, in a framework where directors lead other agents through long-running projects. Both are published by [DefendTheDisabled](https://github.com/DefendTheDisabled), and the ACF README explains [why ACF exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists). SAMS is a plugin for [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), ACF's modified build of version 2 of OpenCode, the open-source AI coding agent; stock OpenCode is not supported. SAMS has been developed since March 2026 and is in daily use across ACF's projects, including the one that builds SAMS. Changes to SAMS are tested before ACF's own projects start using them, and [Evidence so far](#evidence-so-far) reports failed results beside the passes. Its designer has found in daily use that agents work clearly better with a record of project state than without one, first with the `project-state.md` files that ACF projects kept before SAMS existed and now with SAMS; this has not yet been quantitatively measured.

## Contents

- [An example](#an-example)
- [State, not memory](#state-not-memory)
- [What SAMS gives agents](#what-sams-gives-agents)
- [How SAMS compares](#how-sams-compares)
- [Evidence so far](#evidence-so-far)
- [How SAMS works](#how-sams-works)
- [Documentation](#documentation)
- [Will SAMS work for me?](#will-sams-work-for-me)
- [Installing](#installing)
- [Privacy and security](#privacy-and-security)
- [Known limits](#known-limits)
- [Project status](#project-status)
- [Contributing](#contributing) · [Contact](#contact) · [Licence](#licence)

## An example

**An entry** (illustrative, simplified):

```text
my-app:142 · decision · asserted · confidence 0.9
Title:    Cache API responses in the service layer, not the client
Section:  architecture/caching          Tags: caching, api
Summary:  Service-layer cache with a 5-minute expiry, cleared on role changes; client
          caching rejected because clients kept stale permissions.
Body:     Measurements (my-app:118) showed most API calls repeating within five minutes.
          A client-side cache was tried first and dropped: the server cannot clear it,
          so after a role change users kept seeing actions they were no longer allowed.
          Revisit if the API moves behind a CDN.
Links:    relies_on my-app:118 (latency measurements); relies_on docs/api-design.md
Replaces: my-app:97 (client-side cache plan), now marked superseded
```

The first line gives the entry's ID (the project's name and a number), type, status (asserted: stated, not marked verified) and the confidence recorded for it. Searches can be limited to a section (a topic path, like a folder) or tags. The links name what the decision rests on, so an agent about to revise the measurements entry or the design document can find this entry. The plan it replaced stays readable, marked superseded.

**A session-start state, trimmed** (illustrative):

```text
## The project
### my-app:3 · Project identity: My App · project_state · confidence 0.95
  What the project is for, who uses it, and how its work is organized …
### my-app:131 · Project status · project_state
  A written account of current workstreams, who owns each, what is waiting on the user …
## Standing decisions and limits
### my-app:56 · Keep the public API backward compatible · user decision
  …
## How the project works
- my-app:88 · Request pipeline and caching · working_model — summary line …
## Index
- my-app:142 · Cache API responses in the service layer … · decision · 2d ago — summary …
  (opening #1, revised 2d ago)
- my-app:118 · API latency measurements · observation · 9d ago — summary …
  (rated useful 4d ago)
```

Before doing anything, a new agent sees the project's identity and status (project_state entries, about the project as a whole); that the public API must stay backward compatible (a standing decision the user made; "user decision" marks its origin); and how the request pipeline works (a working_model entry, one piece of the project's working model, summarized in one line when space is short). The index says why each further entry is listed: the cache decision ranks first by semantic similarity to the session's first message ("opening #1") among the current entries not already shown above, and was created or revised two days ago; an agent rated the latency measurements useful four days ago.

## State, not memory

In practice, SAMS does store entries and find them by search, as memory tools do; but each entry is a piece of understanding meant to shape what the next agent does, written by an agent's judgment rather than extracted from transcripts, and revised as a body of research is. Agents can search past conversations and project files too, for what no entry records, but the session-start state's content comes from the project's own records, never from conversations or files; the session's first message can shape what is selected and how it is shown ([details](docs/concepts.md#session-start-state)). SAMS is not specific to software: though it runs in a coding tool, the same entries, statuses and links serve research or any other long-running work. The premise behind the difference, from the Stateful System Thesis:

> The term memory leads to an inaccurate perception - one remembers the past as an event or object.
>
> In reality there is only a system whose state constructs a model of prior stimulus it processed. This state-model can be activated to form a new experience of state in the present. The activation of state to produce new experience recursively modifies the state - state is always changing; it is an active system which undergoes modification and entropy. The accuracy of the state-model determines if it is an accurate representation of the 'past'. …
>
> One does not remember, one has state which enables process. …
>
> The divide between memory and reasoning is artificial - they are really part of the same process. …
>
> — Sean P. Smith, *The Stateful System Thesis* (2026). Full text: [docs/stateful-system-thesis.md](docs/stateful-system-thesis.md).

*The Dimensionality of Complex State Systems*, an essay on the same premise, puts the difference between memory and state this way:

> A rock sits there. Gravity, water, wind, temperature and organisms act upon it. It keeps a mark of each, in strata, erosion and fossils, and answers none of them. It does nothing. It is moved. To a rock, everything is weather.
>
> … Water has struck the rock for a million years; it has learned nothing of rivers. The rock is pure memory: marks kept, nothing answered. That is why I do not call a state system a memory, as AI tools commonly call theirs. Memory keeps marks. State answers. …
>
> — *The Dimensionality of Complex State Systems* (2026): concept by Sean P. Smith, written by ACF's AI agents in his voice. Full text: [docs/dimensionality-of-complex-state-systems.md](docs/dimensionality-of-complex-state-systems.md).

Writing to the AI agents developing SAMS, its designer applied this to SAMS itself:

> It's a state modeling system, not a memory system. It's meant to help agents collaborate. To help them build and share across sessions a working-model, developing hypotheses, theories, establishing facts and understanding. … In the same way scientific literature explores a subject, models it, and allows a scientist to better explore and build, to solve problems, sams as a state modelling system aims to achieve the same, for whatever it is we work on.
>
> — Sean P. Smith, in a message to the agents developing SAMS, October 2026

## What SAMS gives agents

SAMS's designer argued to the AI agents developing it, in October 2026, that the working model an agent holds shapes the quality of its reasoning, and so of its work: an agent that understands a field solves that field's problems better than one that does not. ACF therefore gives agents general methods for modeling a problem and deciding what to do, and gives them SAMS to keep what they learn, rather than a fixed script for each task. His notes on ACF's design, from August 2026, put it this way ("state" there is what SAMS keeps):

> … we avoid being prescriptive and we support agents' discretion and autonomy. We support them to be able to use process to figure out what to do in a wide range of problems. We give them the tools to persist those lessons in state so that they don't have to re-derive them constantly.
>
> — Sean P. Smith, in his unpublished notes on ACF's design, August 2026

Each feature below exists to solve a problem that long, multi-session work runs into.

- **The project's state at the start of every session.** *Problem:* an agent searches for what it thinks to ask about, so a search can miss a rule it has never heard of. *What SAMS does:* puts the project's purpose, current work, standing decisions and generally applicable limits in front of the agent, normally before its first response, whether the session is yours or a subagent's; limits that apply only to particular work usually appear as one-line pointers naming that work. *Why it matters:* in the example above, the agent learns that the API must stay backward compatible before proposing a breaking change. ([Session-start state](docs/concepts.md#session-start-state))
- **Status kept separate from confidence.** *Problem:* in ordinary notes, a guess and a tested finding look the same. *What SAMS does:* each entry has a status saying how far its claim is established (for example hypothesis, verified or eliminated) and, separately, a confidence figure recorded with its source. *Why it matters:* "The cache causes the stale reads" can be held at high confidence and still be marked a hypothesis, so the next agent can see that it is untested and test it before building on it. ([Statuses](docs/concepts.md#entry-types-status-and-confidence))
- **What was ruled out stays recorded.** *Problem:* a new agent retries an approach that already failed, because nothing says it was tried. *What SAMS does:* keeps the failed approach as an entry with the status *eliminated* and the reason. *Why it matters:* the next agent can tell an approach that failed from one nobody has tried.
- **History on two timelines.** *Problem:* an agent sees today's decision but not what it replaced, or what was known when it was made. *What SAMS does:* keeps each entry's earlier versions when it is edited, and when an entry is replaced, keeps the old one, linked to its successor with the reason. It records when each change was made and when a replaced or merged entry stopped being current, and a writer can also record when a claim began to apply (a *bi-temporal* record: when a claim held, and when it was recorded). *Why it matters:* from an entry's history and these dates, an agent can reconstruct what the records held at a past date, as far as they were recorded, and so judge whether a claim was wrong when it was made or right then and overtaken later. ([History](docs/concepts.md#how-entries-change-update-supersede-and-merge))
- **One agent writes, checks and reports.** *Problem:* when several agents write notes directly, the notes fill with duplicates and contradictions. *What SAMS does:* only state-manager writes, and SAMS normally checks the body of a proposed new entry for duplicates: an exact match reinforces the existing entry instead of adding another, and a close match can return similar entries for state-manager to revise or replace instead. State-manager also corrects entries that a director's evidence shows to be wrong, makes other warranted corrections within the request's scope, and reports what it changed and why. *Why it matters:* this helps keep the records consistent, and a mistaken change can be corrected without losing history. ([How entries change](docs/concepts.md#how-entries-change-update-supersede-and-merge), [The agent workflow](docs/tools-and-workflow.md#the-agent-workflow))
- **Reports of what helped and what misled.** *Problem:* an entry that misled one agent will mislead the next, and counting how often an entry is shown or fetched treats whatever is already shown as useful. *What SAMS does:* SAMS's instructions ask agents to rate an entry when it actually contributed to their work, and to report any entry that misled them, had gone out of date, or that search missed though they found it another way. Directors pass the ratings and reports to state-manager, which records the ratings and reviews each report, correcting the entry where the evidence warrants it. Only ratings of actual contribution count as use. *Why it matters:* errors found in use have a route to correction, and ratings are SAMS's evidence of what actually helps: today they let the index list an entry as "rated useful", and they are the use signal for later relevance work; they do not change search ranking. ([Use ratings](docs/concepts.md#use-ratings-and-why-exposure-is-not-use), [reporting](docs/concepts.md#reporting-stale-or-misleading-entries))
- **A record of how agents and AI models have performed.** *Problem:* a director handing out work must choose which agent, running which AI model, to give each task. *What SAMS does:* records directors' assessments of the work agents did in a session, with the AI model when SAMS can identify it, and at eligible session starts summarizes the ratings it can attribute by agent role and AI model (such as a reviewer on a given model; Principals and state-manager are not shown). *Why it matters:* the choice can rest on this project's own record; if you work with one agent and do not delegate, it adds little. ([Session-start state](docs/concepts.md#session-start-state))
- **Links to what a claim rests on.** *Problem:* when a design document or a decision changes, nobody knows which conclusions depended on it. *What SAMS does:* an entry can record what it relies on and what conflicts with it: another entry, a project file (down to a quoted passage) or an outside source. Links are recorded deliberately; SAMS never infers them from text. *Why it matters:* before changing something, an agent can ask SAMS's `sams_links` tool which entries rely on a given entry or file, list entries that record a conflict for review, and check that quoted passages are still in their files. ([Links](docs/concepts.md#links-between-entries))
- **Federated search across related projects.** *Problem:* understanding that one project's agents have modeled is needed in another, but copies drift apart. *What SAMS does:* projects in the same *federation* (a workspace named by the plugin's `federationRoot` option) can be searched together, each in its own database, with nothing copied between them. State-manager can also write an entry into another project of the federation, and SAMS tries to notify that project's next session-start state. *Why it matters:* an app's agents can search a library project's decisions, and the library's agents can record an interface change in the app's project. ([Across projects: federation](docs/search.md#across-projects-federation))

In a March 2026 request asking agents what kind of SAMS they need, SAMS's designer wrote that agents should build the system they need, since it is "the Stateful Agentic Modeling System - your model of your world for your work": the "you" is the agent. The AI agents that build SAMS, under its designer's direction, use it to do so.

## How SAMS compares

SAMS shares parts with many agent memory systems and does not set out to replace them; as its designer put it to the agents developing SAMS in October 2026, memory systems "can layer on top of a state modelling system, supplement it, but a state modelling system is most of what is needed." Most approaches fall into a few groups (as of November 2026; [docs/comparison.md](docs/comparison.md) gives the survey and its sources):

| Approach | Examples | What is kept | Who writes it | How a session starts |
|---|---|---|---|---|
| Extracted memory | Mem0; ChatGPT memory; OpenAI Codex memories (opt-in) | Facts, preferences and summaries an AI model extracts from conversations and work | An extraction step run by the tool; some also accept explicit writes | Relevant items picked for each request, by similarity search or the product's own selection |
| Agent-maintained memory files | Letta Code; Claude Code memory; Claude Projects beta, rolled out through Claude Code (cloud task threads) | Notes and knowledge files | The agent and the user; sometimes a background agent that reorganizes them | Core files or an index loaded at the start; details read when needed |
| Knowledge graphs | Graphiti and Zep; Cognee | Entities and facts extracted into a graph; Graphiti and Zep also record when each fact held | An extraction step run by the tool | Graph searches (semantic and keyword), or a summary of relevant facts |
| Instruction files | AGENTS.md; CLAUDE.md; Cursor rules | Standing instructions | The people and agents who edit them | Loaded at the start, or when the agent works on matching files |
| **SAMS** | | Typed entries about the project, each with its status, confidence, origin and history | Directors request; state-manager writes and reports each change | A session-start state covering the whole project, plus a ranked index of further entries |

**Where SAMS differs.** None of SAMS's parts is new on its own: typed records, version history, hybrid search (keyword search combined with semantic search over embeddings), and bi-temporal records of when a claim held and when it was recorded (an idea SAMS adapts from Graphiti) all exist elsewhere. A November 2026 survey by the SAMS project of about sixty systems, product surfaces and research prototypes (some are separate surfaces of one product), from their documentation, code and papers, found the following uncommon among what those sources document:

- **A session-start state covering the whole project, before the agent searches,** composed from typed entries with their status, plus a ranked list of further entries with the reason for each. Several tools load an index, core files or a project briefing at the start (Letta Code, Claude Code, Projectmem, BaseMem).
- **Status kept apart from confidence**, as in few surveyed systems (MuninnDB and Agent Memory MCP among them).
- **One accountable writer** that checks every change against the record and reports changes to claims. Write restrictions and review queues exist elsewhere, but few systems route every write through one checking agent.
- **Use counted only from agents' ratings of contribution,** never from an entry's being shown, found or fetched.
- **Assessments of agents and AI models** kept in a project's records and shown at the start. The survey found no other system that does this; research prototypes such as CADMAS-CTX and PeerMem use performance history to choose collaborators automatically.
- **Separate projects, searchable together.** Projectmem and Warpforge, two small coding-agent tools, come closest.

**What others offer that SAMS does not:** hosted services, team accounts and multi-user access control (Zep, Mem0's platform, Cursor Projects, GitHub Copilot Memory); support for many AI coding tools (Mem0, Hindsight, Honcho, Supermemory, AGENTS.md); automatic capture (Mem0, Claude Code, Codex); graph queries (Graphiti, Zep, Cognee); published benchmark results (Mem0, Zep, Honcho, Hindsight and others); and plain files that are easier to read, move and share (Letta Code, AGENTS.md). If a project needs one of these, one of those systems may fit it better.

## Evidence so far

**In use**, in ACF's own work on Windows, as of 19 November 2026:

- The project in which SAMS is built holds 824 current entries (excluding entries that are archived, ruled out, or marked no longer current) and, counted separately, 335 session-performance records, each an assessment of agents' work in one session. Its file index listed more than 8,000 project files, and its catalogue of its own conversations more than 4,700.
- In a two-week review ending 10 November 2026, agents in six active projects ran 965 searches of state entries and made 5,250 calls of the `sams_get_state` tool, each requesting one or more entries by ID. That is activity, not evidence of usefulness: a request does not show a successful fetch or a use, and SAMS counts an entry as used only when an agent rates it as having contributed.

**Observed.** In daily use, SAMS's designer has found that agents work clearly better with a record of project state than without one: before SAMS existed, with the `project-state.md` files that ACF projects kept, and now with SAMS. That is an observation from use, not a quantitative measurement.

**Measured.** These are internal tests. Many had pass criteria set before the test, and failed criteria are reported beside the passes.

- **Ranking quality.** An October 2026 revision of SAMS's search ranking (the ranking SAMS uses with the nomic-embed-text v1.5 embedding model; the next result tests the Qwen3-Embedding 8B model and its ranking) raised the judged relevance of results on 37 real searches of state entries from agents' work in two of ACF's projects from 0.52 to 0.71, measured by nDCG, a standard 0–1 score of how well a ranked list puts the most relevant results first. None of the searches was used to tune the ranking. AI agents, not people, graded each result without knowing which ranking produced it. The revision did better on 26 searches, worse on 3, and within 0.01 on the other 8.
- **Questions worded unlike their answers.** 120 questions were screened to share no content words (words other than ones like "the" or "of") with their intended answer material. With pass criteria set in advance, the GPU embedding model (Qwen3-Embedding 8B) and its ranking were tested together against the previous model (nomic-embed-text v1.5) and ranking, so the test cannot say which change produced the result. AI agents, not told which ranking produced a result, judged which entries were acceptable answers. The new pair returned an acceptable answer within its first 12 results (10 ranked results plus up to 2 extra rows for long entries; the old pair was scored on its own first 12) for 38 questions (32%), against 18 (15%) for the old pair: it found 22 that the old pair missed and missed 2 that the old pair found, a net gain of 16.7 percentage points. The timing check failed in one condition: in a test that also covered archived entries, the median extra time for search, rendering and recording the result, against a simpler ranking on the same 8B model, exceeded 10 ms in 79 of 100 blocks of 12 paired searches (an offline measure, not embedding time or live end-to-end latency). A check of whether the new ranking still showed state-manager the existing entries it needed to see before recording could not be evaluated: its unresolved judgments would have needed far more combinations checked than a limit set before the test. So the test supports a paired gain on these questions, not an overall improvement ([details](docs/evidence.md#questions-worded-unlike-their-answers)).
- **Availability.** In 56 hours of observed use in November 2026, none of 280 searches of projects set to use Qwen3-Embedding 8B was recorded as falling back to nomic vectors or to keywords because the 8B model was unavailable (state searches spanning projects that use different models were left out, and for conversation searches the model used was inferred from logs). The log recorded seven short periods in which the 8B model's embedding service reported a full queue or a timeout, and no search started during any of them, so this shows observed availability, not behaviour during an outage ([details](docs/evidence.md#availability)).
- **Session-start state stored.** In October 2026, on OpenCode v1, the session-start state was stored in the conversation in all 627 sessions eligible for it, across seven projects (sessions in projects set up to use SAMS, leaving out agents configured to work without the records). The count shows that it was stored, not that it was sent with a particular request or what the AI model or the agents did with it, and it was not measured on the released acf-opencode pairing.
- **State-manager's share of model usage.** In one week of ACF's daily use (24–31 October 2026), state-manager, running on OpenAI's GPT-6.1 Sol, accounted for about 6% of ACF's use of OpenAI's GPT models. The measure is a proxy computed from OpenCode's recorded token counts, weighting fresh input, cached input and output by credit rates used as a stand-in for subscription quota; it is not a bill, and it was not measured with the current default model, GPT-6.2 Sol. The agents doing the work used most of the rest, and ACF runs many agents at once, so this is a rough guide to proportion, not a cost per update ([details](docs/evidence.md#state-managers-share-of-model-usage)).
- **Tests also stop features.** A proposed extra section of the session-start state would have listed up to three more entries that closely match the session's first message. Re-running only its selection step on 203 past sessions showed it would have added 383 entry lines, in 163 of them. The same sessions made seven requests to fetch five distinct entries the section would have listed, all in sessions whose first messages named entries. The section would have cost context in most sessions without meeting a need the test could detect, so it was not built ([details](docs/evidence.md#tests-also-stop-features)).

**Not yet measured.**

- Whether starting from the session-start state makes agents reason, collaborate or avoid repeated work better on complex projects, by any quantitative measure: the claim SAMS is built on, observed in daily use but not yet tested by measurement.
- Public benchmarks: the survey found no public benchmark that measures how well a system carries a project's complete working model (its purpose, standing rules and evolving understanding) across independent sessions and agents through long-running work. Existing suites test parts of the problem; LoCoMo and LongMemEval, for example, mainly test answering questions about long conversation histories. A benchmark of one part would not test the system as a whole. SAMS has not been evaluated on any of them ([survey of benchmarks](docs/comparison.md#benchmarks)). SAMS's designer expects the most telling test to be the experience of people who use SAMS in their own work for a few weeks; reports of that experience, and any analytical report their ACF agents produce on how their work changed compared with the harness their projects used before ACF, are welcome in [Issues](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/issues).
- The AI-model usage of each update (each state-manager task), and how well complex work is served when the session-start state's allowance of about 25,000 tokens is full and some entries are shown only as one-line summaries.
- Use beyond ACF's own projects: every result above comes from one Windows environment and ACF's agents.

## How SAMS works

```
  Agents in a session                         state-manager agent
  (read: search, fetch, follow links,         (the only writer: checks, writes,
   search files and past conversations)        records ratings, keeps entries current)
            │                                          │
            ▼                                          ▼
 ┌──────────────────────────── SAMS plugin (inside OpenCode) ─────────────────────────┐
 │  session-start composer · change notices · search · write checks and history      │
 │  file and conversation indexers · automatic backups · scheduled maintenance       │
 └─────────┬────────────────────────────┬─────────────────────────────┬──────────────┘
           ▼                            ▼                             ▼
  <project>/.state/sams.db     <workspace>/.sams/federation.db   local embedding service
  entries, history, links,     registry of projects for          (separate process on
  audit log, search indexes    federated search                  this machine only)
```

The federation database (`federation.db`) is optional and holds no entries. The embedding service is a separate program on your machine, which the projects you open can share ([Embedding service and model files](docs/requirements-and-setup.md#embedding-service-and-model-files)). SAMS places the session-start state in the conversation through a feature of ACF's OpenCode build that lets a plugin add a message without starting a response. Another session running at the same time can make part of a session-start state out of date, so in an eligible running session SAMS can use the same feature to notify the agent of tracked changes to entries it received at its start, or to pinned or foundational entries ([Change notices](docs/concepts.md#change-notices)). In the background SAMS embeds new text, keeps the file and conversation indexes current, by default takes rotating backups of each project's database, and periodically runs maintenance that needs no agent ([Backup](docs/operations.md#backup), [Maintenance](docs/operations.md#maintenance)).

## Documentation

- [Core concepts](docs/concepts.md): entries, their types, statuses and history, links, the session-start state, change notices and use ratings
- [Search](docs/search.md): how entries, project files and past conversations are searched and ranked, and searching across projects
- [The agent workflow and tools](docs/tools-and-workflow.md): directors, state-manager, skills and the 20 tools
- [Maintenance, backup and restore](docs/operations.md)
- [Requirements and setup](docs/requirements-and-setup.md): platforms, installing, updating and settings
- [Model setup](docs/model-setup.md): the embedding-model options and their sizes, and installing, updating and removing models
- [How SAMS compares](docs/comparison.md): the survey and its sources
- [Evidence in detail](docs/evidence.md): results that [Evidence so far](#evidence-so-far) summarizes
- [The Stateful System Thesis](docs/stateful-system-thesis.md) and [The Dimensionality of Complex State Systems](docs/dimensionality-of-complex-state-systems.md), in full

## Will SAMS work for me?

| | |
|---|---|
| **What it is** | Versioned records of a project's understanding, written and read by AI agents |
| **Host** | ACF's build of OpenCode v2, [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), v2.2.5-acf.1 at minimum (plugin); stock OpenCode is not supported ([why](docs/requirements-and-setup.md#running-sams-on-opencode-v2)) |
| **Storage** | One SQLite database per project, inside the project folder; an optional federation database lets projects be searched together |
| **Search** | Hybrid search (keyword and semantic) over entries, project files and past conversations, computed on your machine; other projects' conversations by keyword only |
| **Platforms** | Windows x64; Linux x64 experimental, tested only under WSL2 with Ubuntu 24.04; macOS not supported |
| **Licence** | MIT ([LICENSE](LICENSE)); the models and runtimes that model setup downloads keep their own licences ([notices](THIRD-PARTY-NOTICES.md)) |
| **Status** | [Latest release](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/releases/latest); its notes give the acf-opencode release it was tested on |

- **Do I need the rest of ACF?** Only ACF's build of OpenCode. SAMS brings its own state-manager agent and its *skills* (instruction files an agent loads when a task calls for them). You choose the directors with the `state_update_agents` setting in `sams.json` (in OpenCode's configuration folder for the whole home, or in a project's root), for example `"primary"` (agents in top-level sessions, those with no parent session: usually the session you talk to, but also one another session started, for example through ACF's Interlink tool) or a list of agent names. The setting has no default: until it is set, no agent is a director, and SAMS asks your agent to talk the choice through with you. SAMS does not need ACF's other agents or ICM. Its instructions use ACF's terms, and it has not yet been tested without the rest of ACF.
- **Embedding models.** Model files are not bundled. SAMS's model setup reads your computer and SAMS's settings, lists the embedding models it can use with their download and disk sizes, and recommends one; it downloads the one you choose from its publishers and checks every file against a SHA-256 digest pinned in SAMS's code. Your agent runs it with you through the `sams_model_setup` tool, or you run it from a terminal. The largest download, the 8B model for an NVIDIA card on Windows, is 8.91 GB. With usable GPU detection and default settings, SAMS chooses the largest Qwen3-Embedding model (8B, 4B or 0.6B) that fits the card's memory, is admitted for that platform and has not been recorded as too slow, or the smallest fitting admitted model if all are recorded too slow; if none fits, it chooses the smaller nomic model ([how the choice is made](docs/requirements-and-setup.md#requirements-and-platform-status)). To use a newly installed model, restart ACF's OpenCode service once its files are where that service looks for models and any settings change that model setup names is applied ([Model setup](docs/model-setup.md)). Search can use meaning only where it can embed the query and has compatible indexed vectors; otherwise it uses keywords, and new text needing an unavailable model waits to be embedded.
- **Hardware.** Embeddings for semantic search are computed on the GPU when SAMS finds a suitable one. On Windows SAMS prefers a detected NVIDIA card at CUDA device 0, otherwise a non-NVIDIA card (AMD, Intel or other) that is not reported as integrated graphics, through Vulkan (supported but not tuned for speed; its output has been checked against the CUDA path only on one integrated AMD GPU, in testing). On Linux it means NVIDIA cards: the 8B is eligible on cards with about 9.6 GiB of total memory, the 4B from about 6.1 GiB and the 0.6B from about 2.3 GiB. Without a suitable GPU, SAMS normally uses the smaller nomic model on the CPU, which model setup offers to install; a GPU model failure never switches a project to the CPU, and with no embedding model installed SAMS searches by keywords alone ([requirements](docs/requirements-and-setup.md#requirements-and-platform-status)).
- **Cost to run.** *Context:* by design, the session-start state has a default budget of about 33,000 estimated tokens of each session's context window, subagents' sessions included: a firm, configurable 8,000 for the index and for notes on entries named by ID in the first message, and an allowance of about 25,000 for the other sections, which can run over because SAMS does not shorten the project's identity, status and standing limits when it composes the state ([details](docs/concepts.md#session-start-state)). *AI model usage:* each request a director sends to state-manager is one state-manager task, which can take several calls to the AI model it runs on; in one measured week of ACF's daily use, state-manager accounted for about 6% of ACF's GPT usage, by a credit-weighted proxy ([Evidence so far](#evidence-so-far)). *Machine:* the embedding service holds GPU or system memory while a model is loaded, and unloads it when idle: by default after 30 minutes without new embedding work for the Qwen models, and five for nomic ([details](docs/requirements-and-setup.md#embedding-service-and-model-files)).
- **Your data and leaving.** A project's records are an ordinary SQLite file, `<project>/.state/sams.db`, kept out of Git because it changes with every write: if `.state/.gitignore` does not exist, SAMS creates it with the rule `*`, which keeps everything in `.state/` out of Git. If `.state` was already a folder of yours, check it: without a `.gitignore`, SAMS's `*` rule also keeps your own files there out of Git; with one, SAMS leaves it as it is, so make sure it keeps SAMS's database and backups out. In a workspace's `.sams/` folder, which holds the cross-project registry, SAMS tries to create `.sams/.gitignore` with `*` and leaves any existing file untouched. If that folder is inside a Git repository, check that Git ignores the federation database and its backups: an existing file may not, and the new one may not have been written. SAMS never edits your project's own `.gitignore` or untracks files already in Git. By default the database and its automatic backups move with the project folder. If you stop using SAMS, any SQLite tool can read the file; the numbered schema migrations in `src/core/migrations.ts` define its tables. To copy the database safely, follow [Moving or copying a project's database](docs/operations.md#moving-or-copying-a-projects-database); to recover a saved point, [verify and restore a SAMS backup](docs/operations.md#restore).

## Installing

SAMS is added to an acf-opencode installation. Install acf-opencode first through its launcher (its `acf` and `acf-update` commands), as ACF's [installation guide](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/INSTALL.md#2-install-acf-opencode) describes; that guide also covers starting and stopping it, finding its configuration, and the manual route without the launcher. Then, with Bun 1.4.4 or a later Bun 1 release (this release is tested with Bun 1.4.4; a later Bun 1 release is not refused but is untested):

1. Clone SAMS at the tag of its [latest release](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/releases/latest), putting that tag (for example `v3.0.0`) in place of `<tag>`, outside the projects where SAMS will run ([why](docs/requirements-and-setup.md#installing)), and install its dependencies in the clone:

   ```bash
   git clone --branch <tag> https://github.com/DefendTheDisabled/stateful-agentic-modeling-system.git
   cd stateful-agentic-modeling-system
   bun install --frozen-lockfile
   ```

2. Close this home's ACF windows and run `acf-update stop`; keep it stopped while you edit. (A *home* is one acf-opencode installation's configuration and data folders, served by one OpenCode service.) Add SAMS to the `plugins` list in the configuration file that `acf-update status` shows (`opencode.json` or `opencode.jsonc`; if both exist, add SAMS to one of them only; if it shows neither, first save acf-opencode's `acf/config/opencode.example.jsonc` there as `opencode.jsonc`, as ACF's installation guide describes), keeping the entries already there. Name the clone's folder and the folders that hold your projects, as absolute paths:

   ```jsonc
   {
     "package": "/absolute/path/to/stateful-agentic-modeling-system",
     "options": { "projectRoots": ["/absolute/path/to/your/projects"] }
   }
   ```

   SAMS is off until you name at least one project root, and then runs only in a root folder itself or folders inside one. The user-account home folders SAMS recognizes (such as `C:\Users\you` or `/home/you`) and the top of a drive or network share are never projects, even when named as a root; eligible projects inside a home folder can run normally ([exact rules](docs/requirements-and-setup.md#plugin-options)).

   So that OpenCode asks you before an agent starts a model download, also add `{ "action": "sams_model_install", "resource": "*", "effect": "ask" }` to the same file's `permissions` list. Without it, OpenCode's default lets an agent start the download without asking you.

   SAMS recommends OpenAI's GPT-6.2 Sol, at reasoning effort `xhigh`, for its state-manager, the agent that writes its records, and uses it by default. If your OpenCode does not offer GPT-6.2 Sol with `xhigh`, for example because it has no OpenAI provider set up, a new state-manager task that uses the default is refused. Before you adopt a project, set a model you can use with the `stateManager` option in the same `options`, or have your agent choose another built-in profile it can use ([installation details](docs/requirements-and-setup.md#installing)).

3. If other accounts on this computer should not read a project's conversations, [make its `.state` folder private](docs/operations.md#who-can-read-a-projects-records) first: once SAMS runs in a project, it copies eligible conversation text into `.state` in the background, even before adoption. Then start ACF with `acf <project folder>`, naming a project folder under your roots. SAMS treats the folder OpenCode opens (the folder you name to `acf`) as the project folder, not the root of a Git repository that contains it. In a new or adopted project, until directors are configured, SAMS's setup instructions ask your main agent to discuss directors with you, offer a workspace for cross-project search if none is configured, and show the embedding-model options, making each change only with your consent; each change applies from the next restart of ACF's service. Setting up each project to use SAMS (*adoption*) is a separate step: your agent first takes stock with you of any earlier notes on the project, then state-manager adopts it, either starting empty or by writing entries from those notes. Until adoption, agents in that project receive lifecycle guidance rather than normal project state. Indexing does not wait for adoption: once SAMS runs in a project folder, it indexes that project's files (by default `.md` and `.txt` files) and its OpenCode conversations on your machine ([settings](docs/requirements-and-setup.md#the-settings-file-on-opencode-v2)).

[Requirements and setup](docs/requirements-and-setup.md#installing) gives the full steps, including adoption, installing a model from a terminal, updating and removing SAMS, and the setup and file-index settings.

## Privacy and security

**SAMS stores all its data on your machine and sends no telemetry; OpenCode can send SAMS text to your AI model provider, as described below.**

- **Local only.** Records, the federation database and backups are local files. SAMS has no hosted server, account, cloud component, analytics or remote logging. Its only network traffic runs between SAMS and its embedding service, on your machine, plus model setup's downloads when you ask it to install a model: from llama.cpp's GitHub releases and from Hugging Face, each file checked against a pinned SHA-256 digest.
- **OpenCode can send SAMS text to your AI model provider.** SAMS itself makes no calls to an AI model provider: its data stays stored on your machine, where it also computes embeddings. But when the model serving an agent's request is remote, OpenCode sends that model's provider the context the request uses, and that can include the session-start state, SAMS's notices, text returned by SAMS's tools, and a director's task for state-manager with the state, evidence and ratings it proposes. The bundled state-manager defaults to OpenAI's GPT-6.2 Sol, with alternatives from OpenAI and Anthropic that a director's task can select, so its provider can differ from your main agent's. `stateManager.model` in the plugin options replaces the bundled choices, and a state-manager definition of your own sets its own model ([Plugin options](docs/requirements-and-setup.md#plugin-options)).
- **No security boundary beyond your user account.** SAMS copies eligible conversation text from OpenCode's own store (by default in your user profile) into the project's `.state` folder. On a computer shared with other accounts, they may be able to read or change those copies even when OpenCode's original is private: access depends on the operating system's permissions on the files and folders, as for the project's other files, and SAMS adds no access control of its own. On Windows, a project folder outside your user profile, such as `C:\projects`, can be open to other accounts. To keep a project's records to yourself, keep the project in a folder only you can open, or [make its `.state` folder private before you first open the project in ACF](docs/operations.md#who-can-read-a-projects-records). SAMS never changes the permissions of an existing `.state`. It does not protect data from other programs running under your account, and the embedding service is designed not to log or store the text it receives. For logs and for backups kept elsewhere, see [Logs](docs/operations.md#logs) and [Backup](docs/operations.md#backup). Multi-user machines and remote deployment are outside this design.
- **Local logs.** Debug logging is off by default. Even so, SAMS tries to log instrumented SQLite calls that take more than a second, to find slow work. An entry keeps up to the first 200 characters of the whitespace-normalized SQL, which can include stored text or file paths, so treat that log like the database ([details](docs/operations.md#logs)).
- **Keep secrets out.** SAMS keeps replaced versions, history and backups, and has no command to delete content from them, so do not record passwords, keys or other secrets.

## Known limits

- **Benefit not yet quantitatively measured.** Its designer observes in daily use that agents work better with SAMS, but this has not been quantitatively measured, and SAMS has no public benchmark results ([Evidence so far](#evidence-so-far)).
- **Search is not exhaustive.** A search returns a short ranked page, which can miss a relevant entry ([page sizes](docs/search.md)).
- **Ranking is rule-based.** Searches of entries, files and conversations rank results by fixed rules (for entries, tuned on test searches), not by a ranking learned from use; a learned ranking is a goal, not yet built.
- **Linux is experimental.** It has been tested only under WSL2 with Ubuntu 24.04, not on native Linux ([requirements](docs/requirements-and-setup.md#requirements-and-platform-status)).
- **An upgrade backs up first, one project at a time.** After an update that changes the database schema, SAMS backs each project's database up before upgrading it, the first time it opens that project. Upgrades run one at a time within each OpenCode service; meanwhile a waiting project's window may report that its plugins have not finished activating, while projects not waiting for their own upgrade continue ([one measured example](docs/operations.md#backups-before-an-upgrade)).
- **Embeddings are tied to the model that made them.** Entries embedded with a model the current machine cannot run (for example, after moving a project to a machine without a suitable GPU) are found by keywords, except in searches that can use compatible nomic vectors the project still keeps ([Requirements](docs/requirements-and-setup.md#requirements-and-platform-status)).
- **No GPU-to-CPU failover.** If a project's GPU embedding model becomes unavailable, SAMS does not switch the project to the CPU. Some searches can instead use the project's nomic vectors, if it still keeps them and a nomic model is available to embed the query; otherwise they use keywords alone ([Semantic search](docs/search.md#semantic-search)).
- **Indexing takes time.** Embedding a large project for the first time, or after a restore (backups normally leave out the file and conversation indexes and the embeddings), can take hours; keyword search over entries works meanwhile ([Restore](docs/operations.md#restore)).
- **Move `.state` only with OpenCode closed.** SQLite cannot protect a database whose files are moved or replaced while it is open, and SAMS cannot detect every such change ([details](docs/operations.md#backups-before-an-upgrade)).
- **Records are only as good as the agents' judgment.** SAMS records a claim's origin, status and history; it does not make the claim true.
- **Conversation search covers eligible message text only,** not tool calls, tool results or stored notices ([details](docs/search.md#project-files-and-conversation-history)).
- **One user, one machine.** No multi-user access control, team sharing or cross-machine sync.
- **Only OpenCode.** No other AI coding tool is supported today, and there is no MCP server.

## Project status

**SAMS 3.0.0 is the first public release;** earlier versions ran only in ACF's own projects. Some upgrades change the database so that an older release can no longer open it; going back then means installing the older release and, before opening the project with it, restoring the backup SAMS took before the upgrade; changes made since the upgrade are lost ([details](docs/operations.md#going-back-to-an-older-release)).

**Built in this release:** everything this README and the guides under docs/ describe (apart from the historical sections of the developer notes in `docs/embedding-broker.md` and `docs/embedding-incident-containment.md`), within the platform limits under [Requirements](docs/requirements-and-setup.md#requirements-and-platform-status), except what is listed below as off by default or not built.

**Built but off by default:** adding relevant entries to a running session when the conversation turns to their subject. On eligible later requests with enough user text, SAMS can suggest related entries, found by word and subject matches and the entries' declared trigger phrases, and optionally by semantic similarity. It is turned on by setting `activation_mode` in `sams.json` to `trigger`, `semantic` or `hybrid` instead of the default `disabled`, and its thresholds have not been tuned on use ([details](docs/concepts.md#change-notices)).

**Planned:**

- search that follows chains of links (`relies_on` and `conflicts_with`) between entries (today an agent follows them with the `sams_links` tool; search does not use links);
- a session-start state written as a connected narrative of the project rather than a list of entries, reaching related entries through their connections to those already selected, and chosen for the work the session is about to do (its design is not yet settled);
- GPU embedding on Linux for AMD, Intel and other non-NVIDIA cards;
- support for other AI coding tools, including an MCP server;
- export and import of entries between SAMS databases with their history, links and IDs intact; team sharing; and cross-machine sync.

## Contributing

[Issues](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/issues) are welcome: bug reports, questions about the design, errors in the documentation, use cases and platform needs. Contributions follow ACF's shared [contribution policy](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/CONTRIBUTING.md), with what is specific to SAMS in [CONTRIBUTING.md](CONTRIBUTING.md). Start with an issue, unless your change is a documentation fix or a small, tested bug fix of the kind those two files let go straight to a pull request. Report a security problem ([what counts](CONTRIBUTING.md#what-counts-as-a-vulnerability-in-sams)) privately, through GitHub's private vulnerability reporting (this repository's **Security** tab, **Report a vulnerability**) or by email to defendthedisabled@gmail.com, never in a public issue. Help is particularly welcome on support for AMD and other non-NVIDIA GPUs, on native Linux, and on macOS.

## Contact

For anything about the project, use [GitHub Issues](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/issues) on this repository, except security problems: report those privately, as [Contributing](#contributing) describes. For matters that are not about the project, or that need escalation beyond a public issue, email defendthedisabled@gmail.com.

## Licence

SAMS is released under the [MIT License](LICENSE), copyright (c) 2026 Sean P. Smith. Model setup downloads third-party components (the llama.cpp runtime, with NVIDIA's CUDA libraries for the CUDA options, and the Qwen3-Embedding and nomic-embed-text models) under their own licences; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
