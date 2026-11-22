# Requirements and setup

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md).*

## Requirements and platform status

**SAMS runs only as a plugin for acf-opencode, ACF's build of OpenCode v2, v2.2.5-acf.1 at minimum.** The notes of each [SAMS release](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/releases) give the acf-opencode release it was tested on. Install SAMS's dependencies with Bun 1.4.4, the version SAMS's `package.json` declares. The host and how to install SAMS on it are in [Running SAMS on OpenCode v2](#running-sams-on-opencode-v2).

| Platform | Status |
|---|---|
| **Windows x64** | Supported; SAMS is developed and used on Windows 10. Needs Windows 10 / Server 2016 or newer. |
| **Linux x64 (glibc)** | Experimental. Tested only under WSL2 with Ubuntu 24.04, not on native Linux hardware; reports are welcome. GPU embedding needs an NVIDIA card (see the next table), an NVIDIA driver R580 or newer (CUDA 13; under WSL this is the Windows driver, and no NVIDIA driver is installed inside Linux), glibc 2.38 or newer, the C++ runtime of GCC 13 or newer (`GLIBCXX_3.4.32`), the OpenMP runtime `libgomp.so.1` and OpenSSL 3. The stock WSL Ubuntu 24.04 image tested lacked `libgomp.so.1`; install it with `sudo apt install libgomp1`. Ubuntu 22.04, Debian 12 and RHEL 9 ship libraries older than the GPU path needs; CPU embedding on them has not been qualified. If `/etc/llama.cpp/config.ini` exists, or SAMS cannot establish that it does not, SAMS refuses the GPU model, because llama.cpp would read that file. |
| **macOS** | Not supported in this release. The acf-opencode launcher does not run on macOS, and SAMS has no macOS embedding service or model-setup option. |
| **Linux on arm64, Alpine (musl)** | Not supported. |

**Embeddings and GPUs**

| Machine | Semantic-search model |
|---|---|
| NVIDIA GPU, Windows | Qwen3-Embedding 8B, 4B or 0.6B (8-bit, run with llama.cpp): the largest whose need fits the card's total memory — about 11.4 GiB, 7.9 GiB and 4.1 GiB respectively, each including about 1.8 GiB SAMS reserves for the smaller nomic model, which can run beside it while projects still use it — stepping down if a larger one measures too slow on that card. The 4B figure is an estimate not yet measured on NVIDIA. |
| Windows, before SAMS has measured the GPU | nomic-embed-text v1.5 in GPU mode (WebGPU). SAMS resolves the model when it starts for a project, and a running project keeps its choice until the service restarts (OpenCode v2 runs as a background service; see [One service, many projects](#one-service-many-projects)). Once SAMS has a measurement of the card, the tier that the row above selects for that card applies from the next restart, and each project that follows the computer's choice moves to that model, re-embedding its text in the background, when it is next opened; a project pinned to a model does not follow. |
| NVIDIA GPU, Linux | Qwen3-Embedding 8B or 0.6B (8-bit, run with llama.cpp): the 8B when the card has about 9.6 GiB (9,836 MiB) in total, otherwise the 0.6B from about 2.3 GiB (2,330 MiB). Nothing is reserved for nomic, which has no Linux GPU build. The 4B is not yet enabled on Linux. The 8B's full load onto the GPU has not been measured on Linux; the 0.6B was checked on one WSL machine. Under WSL the GPU is shared with Windows: before each model load SAMS reads the whole GPU's free memory with the Windows driver's `nvidia-smi` and starts the model only when its full requirement is free; otherwise it retries later rather than crowd Windows programs, and keyword search continues meanwhile. If the reading cannot be made, the GPU is refused. That read is a point-in-time check, not a reservation. Driver details for older GPUs are in [Model setup](model-setup.md#options-and-sizes). |
| AMD, Intel and other GPUs | **Windows: supported but not optimized. Linux: none.** On Windows, when there is no NVIDIA card, SAMS uses the discrete AMD, Intel or other card with the most memory, through Vulkan, choosing among the same Qwen3-Embedding 8B, 4B and 0.6B models by the same memory rule. Its output has been checked against the NVIDIA path only on one integrated AMD GPU, and each start checks a set of reference embeddings; its speed on discrete cards is unmeasured. Integrated graphics use the CPU model. Linux has no path for these GPUs. |
| No suitable GPU, or integrated graphics only | nomic-embed-text v1.5 (8-bit) on the CPU. On Linux this includes an NVIDIA card with less than about 2.3 GiB. |
| Any machine without a usable embedding model | Keyword search; new text waits to be embedded, and semantic search is unavailable. |

**Model files are not bundled.** SAMS's model setup downloads the model you choose, and the llama.cpp runtime it needs, from their publishers (llama.cpp's GitHub release and Hugging Face), and checks every file against a SHA-256 digest pinned in SAMS's code; it can also install from files you obtained elsewhere. Its options, download sizes and procedures are in [Model setup](model-setup.md), and the licences of the components it downloads in [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).

## Running SAMS on OpenCode v2

### Which OpenCode

**SAMS needs ACF's OpenCode v2 build, [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), v2.2.5-acf.1 at minimum. Stock OpenCode v2 is not supported.** SAMS relies on host features that ACF added to OpenCode v2 and that stock OpenCode v2 does not have:

- **Stored notices.** These are messages a plugin can place in a conversation without starting a turn. SAMS's session start and its change notices use them.
- **Conversation history for plugins.** SAMS reads a session's messages, plus a feed of what changed since its last read, so that its conversation index, and its record of what each session received in its session-start state, stay correct as conversations grow, are compacted or are rewound.
- **Compaction instructions.** These let SAMS supply its own summary instruction when OpenCode compacts a conversation, so the summary keeps track of what was recorded in SAMS during the conversation and what was still to be recorded.
- **Fork mapping**, which tells SAMS which messages a forked session (a copy of a conversation, started to try a different direction) copied, so SAMS does not treat the copied messages as new.
- **An instruction-refresh event.** ACF's build lets an agent reload its instructions during a long session; SAMS can then give it a fresh session-start state, so its view of the project is current. This is best effort; the fresh state supersedes the earlier one, which stays in the conversation.
- **Per-agent model profiles**, used for the state-manager agent's model choices.

SAMS has not been run on stock OpenCode v2. Without these features its session start and conversation tools cannot work, so treat that combination as unsupported. Each SAMS release's notes give the acf-opencode release it was tested on, the one to install with it.

No other AI coding tool is supported. Each project does have an internal ID, generated and stored by SAMS rather than taken from OpenCode, so that other AI coding tools could later share a project's records; entry IDs show the project's name instead.

### One service, many projects

OpenCode v2 runs one shared service per OpenCode home (one installation's set of configuration and data folders), and every project open in it is served by that same process. SAMS starts once for each project the service opens. All of them use one SAMS installation. Projects with compatible embedding settings can share a local embedding service; separate runtime folders and some models have their own. Three things follow:

- **Work blocks the whole service.** A database statement that runs for a long time on OpenCode's main thread delays every session, not just one window. SAMS keeps its startup work small and can log database calls on its instrumented connections that take longer than one second (see [Logs](operations.md#logs)).
- **One SAMS version per service.** The service process runs one SAMS installation, with its native SQLite vector-search extension, so every project in a service uses the same SAMS release. The embedding runtimes, including ONNX Runtime for the CPU model, run only in the separate embedding service, not in OpenCode's process: on OpenCode v2, SAMS refuses to embed inside OpenCode's process.
- **Updating means restarting the service.** Closing and reopening a window is not enough.

### Installing

These steps add SAMS to an acf-opencode installation that runs through acf-opencode's launcher. ACF's [installation guide](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/INSTALL.md#2-install-acf-opencode) covers the steps SAMS shares with the rest of ACF: installing acf-opencode, finding its configuration folder, and starting and stopping it. In short:

- the launcher keeps everything in its *launcher home*, `~/acf-oc-home` unless you chose another folder;
- `acf-update status` prints the home's configuration folder (`config/opencode` in the launcher home, called `<config directory>` below) and the configuration files already there, `opencode.json`, `opencode.jsonc` or both (add SAMS's entry once; if neither exists, create `opencode.jsonc` as the guide describes);
- change files there while ACF is stopped: close this home's ACF windows and run `acf-update stop`, since an open window can start the service again; start ACF with `acf <project folder>`.

SAMS adds what the guide does not describe: naming the folders where SAMS runs (`projectRoots`), and choosing an embedding model with SAMS's model setup.

1. **Get SAMS.** Clone SAMS at the tag of its [latest release](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system/releases/latest), putting that tag (for example `v3.0.0`) in place of `<tag>`, outside any project you will use it in, and install its dependencies with Bun 1.4.4, the version SAMS's `package.json` declares:

   ```bash
   git clone --branch <tag> https://github.com/DefendTheDisabled/stateful-agentic-modeling-system.git
   cd stateful-agentic-modeling-system
   bun install --frozen-lockfile
   ```

   Run `bun install` before OpenCode first loads SAMS. Keep the clone where it is: the plugin entry in step 2 names it, and OpenCode loads SAMS from it.

2. **Turn SAMS on.** With ACF stopped, add SAMS's entry to the `plugins` list in the configuration file that `acf-update status` shows, keeping the entries already there. Name the clone's folder, not a file inside it, and replace the example folders with the folders that hold your projects, as absolute paths:

   ```jsonc
   "plugins": [
     // ...the entries already there, such as "./acf-plugin"...
     {
       "package": "C:/Users/you/stateful-agentic-modeling-system",
       "options": {
         "projectRoots": ["C:/Users/you/projects"],
         "projectRootsExclude": ["C:/Users/you/projects/scratch"]
       }
     }
   ]
   ```

   SAMS runs only in folders inside `projectRoots`; `projectRootsExclude` is optional. Add no `skills` entry for SAMS: it registers its state-manager agent and its skills with OpenCode directly from the clone, and writes no agent, skill or plugin files into your configuration. The other options are under [Plugin options](#plugin-options).

3. **Start ACF** with `acf <project folder>`, in a folder under your roots. This start applies the entry and the roots.

4. **First session.** In the first session, SAMS's setup instructions have your main agent help you settle the choices not yet made: which agents are directors (the `state_update_agents` setting in `sams.json`), whether your projects share a workspace for cross-project search (`federationRoot`), and an embedding model. The agent shows each change and the file it goes in, and makes it only with your consent. Changes take effect at the next service restart.

   For the embedding model, the agent uses the `sams_model_setup` tool, which runs inside ACF's service. Its check reads the computer, lists the options it can use with their download and disk sizes, and recommends one; the choice and the download are yours. An option that needs a configuration change says so, and the agent makes that change only with your consent. The largest is the 8B model on an NVIDIA card under Windows: an 8.91 GB download. The install runs in the background and puts the files where the service looks for them; when it finishes, and after any configuration change it named, restart ACF once more to start using the model. Until then, and on any machine without a model, keyword search works. [Model setup](model-setup.md) describes the options, proxies, installing from files obtained elsewhere, and failures.

5. **Adopt each project.** Adoption, setting a project up to use SAMS, is separate from the setup above. In a project SAMS has not seen, your agent first takes stock with you of any earlier state: notes files such as `project-state.md`, other frameworks' state files, and relevant conversation history. If you choose to start empty, state-manager adopts the project with the `sams_adopt` tool, which refuses if the project's lifecycle, its database or known state files show earlier state; it does not search every source, which is why the agent takes stock first. To bring earlier state in, state-manager writes entries from it (the `state-migration` skill) and completes adoption there. Until a project is adopted, SAMS gives agents setup guidance instead of project state.

**Installing the model from a terminal instead.** Installing through the agent is the simpler route for a first installation: the tool runs in the service, so it uses the service's own folders and settings and needs no paths typed. It costs a second restart. To install the model before step 3 instead, run model setup from the clone, naming the folders the service uses for models and for the embedding service's records (including its GPU measurement). With the launcher's default layout these are in the launcher home; replace `<launcher home>` with its full path:

```bash
bun src/cli/model-setup.ts check --models-root "<launcher home>/cache/sams/models" --runtime-root "<launcher home>/state/sams/broker"
bun src/cli/model-setup.ts install <option> --models-root "<launcher home>/cache/sams/models" --runtime-root "<launcher home>/state/sams/broker"
```

`check` also prints the plugin entry for step 2. The options are there to match the service's folders: the launcher points OpenCode's cache and state folders into the launcher home, so ACF's service looks for models in `<launcher home>/cache/sams/models`, while a terminal outside ACF resolves other folders (on Windows `%LOCALAPPDATA%\sams\models`, on Linux `~/.cache/sams/models`). Pass whichever of `--models-root` and `--runtime-root` your terminal resolves differently; if the service's environment sets `SAMS_MODELS_ROOT` or `SAMS_BROKER_RUNTIME_DIR`, use those folders. The first start can use the installed model when its files, and any GPU measurement needed to choose a GPU model, are where the service looks and the service's settings select it: apply any configuration change `check` names before that start. The terminal's check also reads SAMS's settings as that terminal finds them, so its recommendation can differ from the service's; inside ACF, the check of the `sams_model_setup` tool is authoritative. Interrupted downloads resume when you run the same install again.

**Without the launcher.** On acf-opencode's manual first-run route, `<config directory>` is the configuration folder `acf debug paths` shows. That route sets OpenCode's folders in the shell you start ACF from; run model setup from a terminal in that same shell and its default folders match the service's, so the two options are not needed. Stop and start the service as that route's guide describes.

### Updating and removing SAMS

**Updating.** Close this home's ACF windows and run `acf-update stop`. In the clone, fetch the new release's tag and check it out (`git fetch --tags`, then `git checkout <tag>`), run `bun install --frozen-lockfile`, and start ACF again. Stop ACF first: the service loads some of SAMS's modules only when they are first used, so changing the clone while it runs can mix two versions. An update that changes the database schema backs each project's database up before upgrading it, the first time SAMS opens that project ([Backups before an upgrade](operations.md#backups-before-an-upgrade)); going back to the older release afterwards means restoring that backup ([Going back to an older release](operations.md#going-back-to-an-older-release)).

**Removing.** With ACF stopped, remove SAMS's entry from `plugins`, then start ACF again. Each project's records stay in its `.state/` folder, readable with any SQLite tool, and the model files stay in the model folder; [Model setup](model-setup.md#removing-models-a-manual-procedure) describes removing models safely.

### Plugin options

| Option | What it does | If you leave it out |
|---|---|---|
| `projectRoots` | Folders where SAMS is on: each folder equal to or inside one of them can be a SAMS project. Everywhere else SAMS stays off and gives the agent no tools: an interactive window shows a one-time notice, and the service log records the folder and the reason. | SAMS is off in every folder |
| `projectRootsExclude` | Folders inside the roots where SAMS stays off. On its own it turns nothing on. | No exclusions |
| `federationRoot` | The workspace folder whose `.sams/federation.db` joins projects for cross-project search, or `false` for none | No workspace, so no cross-project search |
| `stateManager` | OpenCode permission rules for the state-manager agent, and optionally a model (with variant) that replaces its built-in model choices | Built-in permissions and model choices |

SAMS is opt-in: until you name at least one project root it does nothing. Roots, exclusions and `federationRoot` are absolute paths; `federationRoot` names a workspace for coordination and search, and does not admit its projects. A home folder or the top of a drive is never a project, even when it is named as a root or lies inside one; projects inside a home folder work normally. Project storage and backup folders must also lie inside the roots and outside the exclusions, and not in a home folder or at the top of a drive; the workspace database that `federationRoot` names is checked separately. If a project's own `.state` folder fails that check, or the folder an upgrade backup would go to, SAMS stays off in that project; a refused periodic-backup folder skips that backup; and another project's database that fails it is refused when a cross-project call would use it, without turning off the project making the call. A malformed value in one of the options below turns SAMS off in every folder of that OpenCode home, with a notice naming the option.

Headless runs (OpenCode's `run` command) show no notice in the session, only the service-log line. The service log is OpenCode's own, in the `opencode/log` folder under OpenCode's data folder (`<launcher home>/data/opencode/log` under the launcher); nothing about the folder reaches the agent's context.

### The settings file on OpenCode v2

SAMS's other settings live in `sams.json`: one in the OpenCode configuration directory for the whole home (`<config directory>/sams.json`), and optionally one in a project's root. **On OpenCode v2, SAMS reads `sams.json` but never writes it.** Create and edit it yourself, or let your agent edit it with your consent; missing keys take their defaults. Because SAMS runs only under named project roots, settings that choose locations or bound the file index (`backup_path`, `file_include_patterns`, `file_exclude_patterns`, `file_authority_patterns`, `file_index_max_bytes` and `dev_registry`) are taken only from the home's file, and a project's own file cannot override them. The workspace is chosen with the plugin's `federationRoot` option; a `federation_root` value in `sams.json` does not choose it on OpenCode v2. `sams_status` (an agent tool) shows which files were read and reports home-only settings it ignored elsewhere.

**Indexing project files.** SAMS indexes files in each project for the `file_search` tool:

| Setting | Default | What it does |
|---|---|---|
| `file_include_patterns` | `["**/*.md", "**/*.txt"]` | The files to index. `[]` turns file indexing off in every project of the home. |
| `file_index_code_extensions` | none | Code file extensions to index as well. |
| `file_exclude_patterns` | `.git`, `node_modules`, `.state`, `.env` and `*.sams-export.md` files | Further files never to index; your list adds to the built-in one. |
| `file_scope_exclude_patterns` | folders such as `logs`, `tmp`, `build` and `dist`, and run-output text files | Further files left out of search scope; your list adds to the built-in one. |
| `file_index_max_bytes` | 4 MiB (`4194304`), between 64 KiB and 512 MiB | A larger file is not read; the `file_search` tool reports how many files were skipped as oversize. |
| `dev_registry` | `false` | Registers a workspace's `_dev-registry` folder as a shared registry project, a convention of ACF's own development; leave it off otherwise. |

### Embedding service and model files

The local embedding service (its folders and settings call it the *broker*) is shared by every OpenCode window and service on the machine that use the same embedding folders: one folder for the service's runtime files and one for model files. By default they are `sams/broker` under `XDG_STATE_HOME` and `sams/models` under `XDG_CACHE_HOME` when those are set; otherwise under `%LOCALAPPDATA%` on Windows, or `~/.local/state` and `~/.cache` on Linux. acf-opencode's launcher sets those variables to folders in its launcher home, and any launch script that gives each OpenCode home its own XDG folders (the environment variables that tell programs where to keep data) therefore also gives each home its own embedding service and model copy. To share one service and one copy of the large model between homes, set `SAMS_BROKER_RUNTIME_DIR` and `SAMS_MODELS_ROOT` to the same folders in each home's service environment. The service shuts itself down when idle and starts again when there is text to embed. By default it unloads a model after a period with no embedding work: thirty minutes for the Qwen models and five for nomic.

Model files and the GPU runtime are installed by model setup (see [Installing](#installing), step 4 or the terminal route, and [Model setup](model-setup.md)); a new model takes effect at the next service restart once its files are in the service's model folder and any required setting is applied. SAMS checks the Qwen files and the runtime against their pinned sizes and SHA-256 digests, and identifies the nomic files it loads by hashing them. It measures the GPU in the background with a device listing that loads no model, reuses a successful result for the rest of that boot and retries after a failed check; the next start chooses the model as [Requirements and platform status](#requirements-and-platform-status) describes. Until the files are present, semantic search is unavailable, keyword search works, and new entries wait to be embedded.

### Conversations

SAMS indexes conversations from OpenCode v2's own database, read-only, including conversations imported from OpenCode v1. Its session tools read the same data. When OpenCode changes how it stores conversations, SAMS may need a matching update; each SAMS release is tested against specific acf-opencode releases.
