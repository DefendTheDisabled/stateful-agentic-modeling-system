# Contributing to SAMS

This file adds only what is specific to SAMS. Everything shared is in ACF's [contribution policy](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/CONTRIBUTING.md): when a pull request may come first and when an issue comes first, how to write issues, design write-ups and pull requests, the evidence for model-visible text, and how review works. Read both. If you are an agent, read the `contributing-to-acf` skill from the ACF hub (load it, if your harness loads skills).

**Licence:** MIT ([LICENSE](LICENSE)). The shared policy's §8 covers licensing, provenance and the rights to what you contribute.

**How accepted changes land:** this repository is published from our private source, so we apply accepted changes there (shared policy §5). Some of SAMS's tests and checks need material that does not ship with it (see [Setting up and checking your work](#setting-up-and-checking-your-work)), and every change reaches this repository by that one path. Where your commit is used as it is, you remain its author; otherwise we credit you with `Co-authored-by`. We say so on the pull request, close it, and link the public commit or release once one exists.

## What SAMS protects

SAMS keeps each project's state in a SQLite database inside the project folder. Some of it is **unique**: entries, their versions and history, the audit log, lineage, links, use ratings and agent assessments cannot be rebuilt from anything else. Some of it is **regenerable**: keyword and vector indexes, file and conversation chunks and embeddings can be rebuilt, but only from sources that must still exist (the project's files, OpenCode's conversation history). Treat anything mixed or uncertain as unique until you can show how it is rebuilt.

SAMS also runs in every agent session of every enabled project, inside one OpenCode service shared by all of them. So the questions that decide how much a SAMS change must carry (the shared policy's §3) are:

1. Can it change stored state?
2. Does it cost something in every session or turn?
3. Does it change what agents are told?

We also judge every feature by whether SAMS needs it to do its job well. Supporting machinery is welcome when a needed feature requires it. Machinery that costs every user resources without such a need is a reason to decline, however carefully it is built.

The README sections [State, not memory](README.md#state-not-memory), [How SAMS works](README.md#how-sams-works), [Privacy and security](README.md#privacy-and-security) and [Known limits](README.md#known-limits), and the [core concepts](docs/concepts.md), describe the design you are contributing to.

## What counts as a vulnerability in SAMS

SAMS is designed for one user on one machine. The operating system's file and folder permissions govern access to project records and backups, and SAMS does not protect those files from programs running as that user ([Privacy and security](README.md#privacy-and-security)).

**Report these privately**, through GitHub's private vulnerability reporting (this repository's **Security** tab, **Report a vulnerability**) or by email to defendthedisabled@gmail.com (shared policy §2):
- anything that sends project content or queries off the machine;
- a way for another user or a remote party to read or change a project's state without the operating system's permissions to do so, or to read text sent for embedding;
- files or conversation content crafted by someone else that can corrupt state or run code when SAMS reads or indexes them.

**Report these publicly, without attaching data:**
- data loss or corruption from ordinary use. Other users may need to know before they upgrade.
- An agent other than state-manager reaching the write tools. That restriction separates roles; it is not a security boundary.

## Setting up and checking your work

Supported platforms are listed in [Requirements and platform status](docs/requirements-and-setup.md#requirements-and-platform-status). Use Bun 1.4.4, the version `package.json` declares and this release is tested with. SAMS checks no Bun version, so a later Bun 1 release is not refused, but it is untested. The test suite has also been qualified on Windows with Bun 1.4.2; Bun 1.3.14 is outside this release's support. You need Git and a clone with its full history (not `--depth`), because a few tests read an earlier version of SAMS's source from Git. Some commit IDs in source comments, provenance strings and commit messages refer to SAMS's history from before publication, which was rewritten, and do not resolve in this repository; some commit messages also name acf-opencode commits by IDs from before acf-opencode's history was prepared for publication, and those do not resolve in the public acf-opencode repository.

The whole suite runs from a clone of this repository. Tests that need something that does not ship with it skip and print an `[SAMS internal-only]` line for each missing requirement in that file; a skip is never a pass. A variable that is set but names the wrong kind of folder is an error, not a skip, and tests for another operating system, or that a maintainer must start, skip without such a line. [tests/README.md](tests/README.md) lists what each needs, given as absolute paths in these variables:

- `SAMS_TEST_OPENCODE_CORE`: an acf-opencode checkout with its dependencies installed, for the real-Core tests in `tests/host/v2/` (some name the commit they need and say so when it differs);
- `SAMS_TEST_SAMS_CONTROL`: an earlier SAMS build from this repository's history, used as an oracle in three `tests/host/v2/` files;
- `SAMS_TEST_PRIVATE_PARENT` and `SAMS_TEST_DTD_SERVICE_CONFIG`: the maintainers' private parent repository and service configuration. Only maintainers can run the tests that need them.

GPU tests are opt-in (`CP063_GPU=1`) and are not part of an ordinary run. A focused run of one file, or of matching tests in it:

```
bun run test -- tests/core/federation-registry.test.ts
bun run test -- tests/core/federation-registry.test.ts -t "CHECK constraints"
```

```
bun install --frozen-lockfile
bun run typecheck               # tsc --noEmit, on Bun 1.4.4
bun run test -- tests/<area>    # the areas your change touches
```

- **Run tests only through `bun run test`,** with the Bun you mean to test on your PATH. It runs the isolation supervisor, which gives the test process disposable home, configuration and project folders, passes through only its documented settings, and turns off Bun's `.env` loading. A bare `bun test` refuses to run. Never point a test at a real OpenCode home, a real project or a real `sams.db`.
- **Say what you ran:** which test areas, on which Bun, OS and acf-opencode release or commit, and which platforms or hardware you could not cover.
- **You don't need to run the full suite.** It is heavy work. [tests/KNOWN-FAILURES.md](tests/KNOWN-FAILURES.md) lists the known failures on a clean clone (none in its current Windows record) and the few timing-bound tests that can fail when the machine is heavily loaded, with how to check one alone. Maintainers decide which wider checks a change needs, and each release compares the full suite against a named baseline.
- **SAMS's specification is not published.** If your change alters documented behaviour, describe the behaviour you change, and point to where the README or docs describe it. Maintainers keep their internal specification in step.
- **Some tests pin the exact text of prompts and templates** (`src/prompts/`, `src/templates/`). If you change that text, update those tests and say why. Some of these checks in `tests/static/`, and a few in `tests/integration/`, also compare the text with the maintainers' private staging copy and specification; without `SAMS_TEST_PRIVATE_PARENT` that part skips with its `[SAMS internal-only]` line, and maintainers run it when they apply the change.
- **Commits:** `area: concrete action`, where the area is the source folder or concern, for example `read`, `write`, `embedding`, `host`, `migration`, `templates` or `test`. Don't copy the internal change-proposal numbers some existing subjects carry (shared policy §7).

## Design-first areas in SAMS

In these areas a change starts as an issue whatever its size, and its pull request waits for the `wanted` or `design agreed` label (shared policy §3–§4). **In SAMS, a bug fix that changes search results or what the session start contains always starts as an issue**, even when it makes the code do what its documentation says. Those results are judged against an evaluation that must be agreed first. Other bug fixes follow the shared policy's straight-to-PR rule.

- **Database schema, migrations and stored data.** Irreversible for users once released.
- **Backup and restore,** including the backup taken before an upgrade and the restore script.
- **How entries are written and evolve:** duplicate checks, update, supersede, merge, history, audit, links.
- **Search ranking, the session start and change notices.** We judge quality against evaluation sets we hold privately (see below), so the evaluation has to be agreed before any results exist.
- **Use ratings.**
- **Embeddings:** model selection and model setup, vector spaces, GPU tiers, and the embedding broker (how the local embedding service starts, recovers and manages its processes).
- **Host features:** anything that needs new or changed OpenCode features, and so a matching acf-opencode change.
- **Model-visible text** (shared policy §6): the state-manager agent's instructions, SAMS's skills, its system instructions and tool descriptions (`src/prompts/`, `src/templates/`), the guides SAMS points agents at (such as `docs/gpu-incident-diagnosis.md`), and the text SAMS's code places in agents' context, such as search-result notes, the session start's framing and change notices.
- **New tools or tool parameters.** Agents carry tool descriptions in their context in every session.
- **New dependencies, network access, downloads, or model and runtime supply.**
- **Workspace federation, where files live, and cross-project behaviour.**

**Some positions are settled.** To change one, a proposal needs evidence, not only argument:
- mid-session surfacing of entries by similarity is off by default;
- a GPU outage never makes SAMS switch to the CPU model;
- one designated agent writes state, and every other agent reads it;
- links between entries are written deliberately, never inferred;
- SAMS's schema and language stay general-purpose rather than specialised to one discipline.

## Evidence SAMS needs beyond the shared policy

| Change | Also include |
|---|---|
| Stored data or schema | See [Changes that touch stored data](#changes-that-touch-stored-data) |
| Search, ranking or session start | See [Search-quality claims](#search-quality-claims) |
| Model-visible text | The pinned-text tests you updated, besides the shared policy's §6 evidence |
| Plugin lifecycle or resources shared across projects | A check with two synthetic projects in one service: reloading or closing one leaves the other intact |
| Which agents get which tools or instructions | A control showing an agent that should not get the tool or text still doesn't |
| Host integration | The minimum acf-opencode version it needs, and the matching acf-opencode change if it needs a new host feature |
| Platform-specific code | OS and version, hardware and driver for each platform you ran. Results under WSL are not results on native Linux |
| Anything that runs in every session or turn | What it costs when nothing goes wrong (tokens, latency, memory, disk), measured or estimated, and what you don't know |

### Changes that touch stored data

1. **Say what the change can touch:** which tables and columns hold unique data and which hold regenerable data, and what each regenerable part is rebuilt from.
2. **State the change exactly:** which tables and columns change, from what to what, and what must stay unchanged.
3. **Follow the schema rules:**
   - Schema versions are literal numbers, each bound to a name, and fixed once released. Never edit a recorded version to get past a refusal.
   - A new migration takes the next free number. Say in the issue which number you intend to use, because work in parallel lands in order.
   - When SAMS starts in a project whose database has an older supported schema, it backs the database up and then migrates it before serving the project. A cross-project write never migrates its target.
   - SAMS refuses to open a project whose recorded schema versions it does not recognise by number and name.
   - There are no down-migrations. Once a project is migrated, only releases that know its schema can open it. Going back further means restoring a backup taken before the migration, which loses every change made since.
4. **Test it:**
   - migrate a fresh database and a populated database from the previous version, and show that unique rows and fields are unchanged except where you intended;
   - include a case where the upgrade is refused before migrating, and show that nothing was migrated; if you test a failure during migration, show what was rolled back, what was already committed, and which backup can be restored.

A migration applies a mapping that has already been decided. It must not rewrite what entries say, change their confidence or merge them: those are decisions about meaning, made through SAMS's governed write tools, not by code.

### Search-quality claims

SAMS ranks state entries with fixed rules and measured thresholds; which ranking applies depends on the embedding model a project's state uses. A ranking change must not make exact-term lookups or meaning queries worse, and should make something meaningfully better. Our own evaluation sets come from private project state, so we cannot publish them. For a quality claim, include:

1. **The claim, stated before you measured:** which kind of query improves (exact-term lookup, paraphrase, long entries, cross-project), by which measure (for example hit@k, mean reciprocal rank, top-3 placement), and how much would count.
2. **The corpus and labelled queries** (synthetic or public), with labels fixed before you saw your change's results. They must not be the queries you tuned the change on.
3. **Before and after with the corpus, labels, queries and scope held fixed.** Name what you changed, the embedding model the project uses, and whether semantic search ran. Search results say when they fell back to words alone. Include the control the shared policy's §7 asks for, for example a deliberately degraded ranking that your measure must score lower.
4. **No-regression evidence** for both exact-term lookups and meaning queries. A gain in one does not excuse a loss in the other.
5. **Cost:** query latency, memory, index size, and anything added to the session start.
6. **What got worse**, reported as plainly as what got better.

A refactor that is not meant to change results needs no quality claim: show that the results are unchanged instead.

We then run our private evaluation. If a change fails it, we say which criterion failed and give the aggregate result.

**About the session start:** it is designed to equip agents for complex reasoning, not to use as few tokens as possible. A proposal to shrink it must show that agents keep what they need, and a proposal to grow it must show what the extra room buys. Success on one narrow task shows neither.

**About use ratings:** an entry being shown, appearing in search or being fetched is not evidence that it was useful. Only agents' explicit ratings count, and there is no negative rating.

## Never

A pull request that does any of these will be declined, however good the rest of it is.

1. **Delete or rewrite entries' versions, history, audit records or lineage, or add a path that deletes entries.** SAMS revises understanding rather than erasing it, and that history cannot be recovered.
2. **Change a released migration, renumber or reuse a schema version, edit a recorded version, or write a migration that drops unique data.** Users' databases already carry the version, and the only way back is a backup.
3. **Compare or mix vectors across embedding models or spaces, or add a GPU-to-CPU fallback for a GPU outage.** Vectors from different models cannot be compared, and mixing them breaks semantic search without any error.
4. **Add telemetry, analytics or remote logging, or send project or query content off the machine.** SAMS is local-first. Its only run-time traffic stays on the machine, apart from model setup's downloads, which run only when the user asks and are checked against pinned digests.
5. **Log stored text, query text or text sent for embedding.** A log of text is another copy of it. The existing slow-statement diagnostic is documented, and is not precedent for logging more.
6. **Add an unpinned or unverified download, or a runtime dependency without verified supply.**
7. **Move a project's state out of its project folder, split one folder's state between users, or add an access scheme of SAMS's own.** Backing up, moving or deleting a project must carry its state with it.
8. **Give write tools to agents other than state-manager, or go around the write tools with direct SQL.** The write tools carry the duplicate checks, version checks and provenance that keep state trustworthy.
9. **Count exposure as use, or add a negative rating.**
10. **Generate links or relationship maps automatically from entry text or conversation transcripts.** A link records what an agent deliberately stated.
11. **In plugin code that runs inside the OpenCode service:**
    - run long or data-growing work synchronously on the service's main thread, because one long statement stalls every session in the service;
    - assume one project per process;
    - call `process.exit` or install signal or exit handlers;
    - let a hook throw, or leave a promise rejection unhandled.
12. **Depend on an OpenCode feature newer than the release's stated minimum acf-opencode version, import OpenCode internals, or write OpenCode configuration, plugin, agent, skill or `sams.json` files.** The user owns their configuration; SAMS reads it.
13. **Put real databases, backups, conversation exports, private project content or credentials in tests or fixtures.**
14. **Claim a search gain measured on the queries you tuned the change on, or change the evaluation criteria after seeing results.**

## Reporting a problem

**Keep private content out of the issue first** (shared policy §7):
- Reproduce on a fresh test project wherever you can.
- Never attach a `sams.db`, its backups, conversation exports or entries from a private project.
- Share only the relevant excerpt, counts or error text, with project names, paths, entry content and queries removed or replaced.
- If you cannot show the problem without private material, say what you left out rather than posting it.

**Always include** the SAMS release, the acf-opencode release, and your OS and version. Give the SAMS release tag or, for another checkout, what `git describe --tags --always --dirty` prints; you can also include the `version` in its `package.json`.

SAMS's own logs are in `opencode/logs/sams/` under the configuration folder (`XDG_CONFIG_HOME`, otherwise `~/.config`); under acf-opencode's launcher that is `<launcher home>/config/opencode/logs/sams/`. The embedding service's log is `embedding-operational.log`, and the log of database statements that took longer than a second is `sams-slow-statements.log` (an older one is kept as `.1`). GPU incidents are recorded in `gpu-incidents.jsonl` in the embedding service's runtime folder; the `sams_status` tool shows its path. The slow-statement log records the start of each slow statement, which can include stored text or file paths, so share only the relevant lines, with those removed.

**Include when they bear on the problem:**
- **Search, embedding or performance:** your GPU and driver; the embedding models the `sams_status` tool shows; whether workspace federation is on.
- **A problem that might be the host's:** whether it still happens with SAMS turned off, if you can test that.
- **Search results:** the query, or a stand-in for it; the entry you expected, described; what came back and at what ranks; whether the result said semantic search was unavailable.
- **Session start:** which section was wrong or missing, and the footer's token figures.
- **State-manager behaviour:** the model and variant it ran on, and a sanitised account of the request and its write report. We need these to tell an instruction problem from a model error.
- **Database errors:** the error as it appeared, and which SAMS releases have opened the project. Don't attempt a repair first. If you can, run `PRAGMA quick_check` on a copy and give the result.

For anything that is not about the project, or that needs escalation beyond a public issue, see [Contact](README.md#contact).
