# Search

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md).*

**SAMS searches three kinds of material, each with its own tool:** curated state entries (`sams_search`), project files (`file_search`) and OpenCode conversation history (`session_search`). Each combines words with embeddings computed on your machine, where both are available: files and conversations use SQLite keyword (FTS5) and vector (sqlite-vec) indexes, and state search also has a passage-aware ranking for Qwen3-Embedding models. Search of another project's conversations uses keywords only.

**A ranked page is not exhaustive recall.** Each search returns a short ranked page (by default 10 results for entries, 8 for files and 20 for conversations, set in `sams.json` with `sams_search_max_results`, `file_search_max_results` and `session_search_max_results`, each up to 100); an entry missing from it may still exist. Searches across projects report which projects were searched and which could not be. SAMS's instructions tell agents to read an entry's current version, and follow it to its successor, before relying on it.

## Ranking state entries

Which ranking applies depends on the embeddings usable for the whole search. Where the projects searched share an active Qwen3-Embedding vector space and the query can be embedded in it, SAMS ranks each entry by two measures:

- **Words:** how much of the query's distinctive vocabulary (weighted by rarity) appears together in one passage of the entry, including its title, summary, subject, section and tags.
- **Semantic:** the embedding similarity between the query and the entry's opening passage, measured against how similar the query typically is to the entries being searched.

An entry is admitted when its semantic similarity passes a threshold set from measurements, it matches the query's keywords, one of its declared trigger phrases matches, or a query word appears in its summary or subject. A long entry whose best match lies further into its text can appear after the ranked rows as a separate, unranked row. Entry type, confidence and status are shown on each result but do not affect this ranking. Otherwise (nomic embeddings, or keywords alone) an earlier ranking applies that also weighs entry type, confidence and status.

With the Qwen3 ranking, a query that is exactly one double-quoted phrase, or one change-proposal ID such as `CP-stm-097`, returns only the entries containing it (or an ordinary ranked page if none does). With either ranking, a query that is exactly an entry ID returns that entry alone when the ID resolves to one entry in the projects searched and it matches the filters; otherwise it is an ordinary search. Results can be filtered by type, section, tags, epistemic status, confidence, date and archived status. When semantic search is unavailable, search continues on words alone and says so in the result.

## Semantic search

Embeddings are made on your machine by a separate local embedding service shared by your OpenCode windows. SAMS chooses the model from the machine's GPU: a Qwen3-Embedding model on a suitable GPU, its size chosen by the card's memory and measured speed, or nomic-embed-text v1.5 on the CPU; see [Requirements and platform status](requirements-and-setup.md#requirements-and-platform-status).

Embeddings from different models cannot be compared, so SAMS never changes a project's embedding model on its own when something fails, and never moves GPU work to the CPU. Search can use meaning only where it can embed the query and has compatible indexed vectors. Some searches can use a compatible retained nomic family (vectors from a nomic model the project still keeps; a conversation search does not always say that it did); otherwise those searches use keywords, where their index is ready. New text needing an unavailable model stays pending. New text is embedded when the service returns.

## Project files and conversation history

- **Files.** SAMS indexes files in the project folder that match configured patterns — Markdown and plain text by default; code files only if configured — in chunks that follow the document's sections. Files larger than 4 MiB are not read (the limit is configurable), and an empty include list turns file indexing off ([settings](requirements-and-setup.md#the-settings-file-on-opencode-v2)). A file watcher and a check at startup keep the index current. Results give the path, section heading and line range. Files matching patterns you configure as user-authored are labelled, so agents route changes to them through you.
- **Conversations.** SAMS indexes eligible message text of OpenCode conversations for the `session_search` tool: user and assistant text, some text that OpenCode or plugins add, and compaction summaries. It does not index tool calls or their results, SAMS's stored notices, or copied and other non-public messages. Semantic search covers the current project's conversations; other projects' conversations are searched by words only. The `session_read` and `session_info` tools use OpenCode's own session history, and `session_list` reads session details from OpenCode's database.

## Across projects: federation

Projects in one workspace can register in a shared index, `.sams/federation.db` at the workspace root. It is for coordination only: it holds the project registry and cross-project notifications, never a project's state entries, and its registry can be rebuilt from the project databases. A cross-project search opens each selected project's own database read-only, runs that project's own search and merges the pages by score; naming projects or a group searches exactly those. The cost grows with the number of projects searched; there is no combined cross-project index.

This keeps each project's state specialized — written by agents who work on it — while any agent can draw on a related project's knowledge when the work calls for it. State-manager can also write an entry into another project, with its origin recorded, if that project's database exists on the current schema (the write never creates or upgrades it; see [Backups before an upgrade](operations.md#backups-before-an-upgrade)). SAMS then tries to queue a notification for the receiving project's next session start; the entry stands even if the notification cannot be queued.

You choose whether projects join a workspace (on OpenCode v2, with the plugin's `federationRoot` option); a project can also stay isolated.
