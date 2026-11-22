# Requirements and setup

*Part of the documentation for [SAMS, the Stateful Agentic Modeling System](../README.md). The code is not yet public; this page describes SAMS 3.x as it will be published.*

## Requirements and platform status

**SAMS 3.x runs only as a plugin for OpenCode v2.** The supported host builds and installation are in [Running SAMS on OpenCode v2](#running-sams-on-opencode-v2).

| Platform | Status |
|---|---|
| **Windows x64** | Primary platform; SAMS is developed and used on Windows 10. Needs Windows 10 / Server 2016 or newer. |
| **Linux x64 (glibc)** | Tested only under WSL2 so far, not on native Linux hardware. GPU embedding needs an NVIDIA card large enough for the 8B model, an R580 or newer driver (CUDA 13), glibc 2.38+, libstdc++ from GCC 13 or newer, libgomp and OpenSSL 3. That excludes stock Ubuntu 22.04, Debian 12 and RHEL 9 from the GPU path, but not from CPU embedding. Under WSL, SAMS's free-memory check cannot see GPU memory used by Windows programs, so it cannot avoid taking GPU memory that Windows programs are already using. |
| **macOS** | Untested, not blocked. The embedding service has no macOS build, so expect keyword search only; Apple's system SQLite may also need replacing to load the vector extension. |
| **Linux on arm64, Alpine (musl)** | Not supported. |

**Embeddings and GPUs**

| Machine | Semantic-search model |
|---|---|
| NVIDIA GPU, Windows | Qwen3-Embedding 8B, 4B or 0.6B (8-bit, run with llama.cpp): the largest whose need fits the card's total memory — about 11.4 GiB, 7.9 GiB and 4.1 GiB respectively, each including about 1.8 GiB SAMS reserves for the smaller nomic model, which can run beside it while projects still use it — stepping down if a larger one measures too slow on that card. The 4B figure is an estimate not yet measured on NVIDIA. |
| Windows, before SAMS has measured the GPU | nomic-embed-text v1.5 in GPU mode (WebGPU). The model choice is fixed when the OpenCode service starts (OpenCode v2 runs as a background service; see [One service, many projects](#one-service-many-projects)). Once SAMS has a measurement of the card, the next service start uses the tier that the row above selects for that card, and each project moves to that model, re-embedding its text, when it is next opened. |
| NVIDIA GPU, Linux | Qwen3-Embedding 8B only, about 9.6 GiB; its full load onto the GPU has not yet been measured on Linux. Smaller sizes are not enabled on Linux yet: SAMS uses a model on a GPU path only once that model is admitted for the path after its own checks, and on Linux only the 8B has been admitted so far, on partial-load and CPU checks, with its memory need still provisional. On a smaller NVIDIA card SAMS is designed to use the CPU model instead, not yet confirmed on real hardware. |
| AMD, Intel and other GPUs | **Windows: supported but not optimized. Linux: none.** On Windows, when there is no NVIDIA card, SAMS uses the discrete AMD, Intel or other card with the most memory, through Vulkan, choosing among the same Qwen3-Embedding 8B, 4B and 0.6B models by the same memory rule. Its output has been checked against the NVIDIA path only on one integrated AMD GPU, and each start checks a set of reference embeddings; its speed on discrete cards is unmeasured. Integrated graphics use the CPU model. Linux has no path for these GPUs. |
| No suitable GPU, or integrated graphics only | nomic-embed-text v1.5 (8-bit) on the CPU. |
| Any machine without an embedding model | Keyword search only; everything else works. |

**Model weights and the llama.cpp runtime are not bundled, and SAMS does not download them.** Today they are placed by hand in the model folder (see [Embedding service and model files](#embedding-service-and-model-files)). A user-facing setup that downloads and verifies them is planned; an earlier design for it needs revising for the current models and runtimes. Pinned, verified supply of models and runtimes, with licence review (including the CUDA libraries' redistribution terms), is a condition of the code release.

## Running SAMS on OpenCode v2

### Which OpenCode

**SAMS 3.x needs ACF's OpenCode v2 build, [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode). Stock OpenCode v2 is not supported.** SAMS relies on host features that ACF added to OpenCode v2 and that stock OpenCode v2 does not have:

- **Stored notices.** These are messages a plugin can place in a conversation without starting a turn. SAMS's session start and its change notices use them.
- **Conversation history for plugins.** SAMS reads a session's messages, plus a feed of what changed since its last read, so that its conversation index, and its record of what each session received in its session-start state, stay correct as conversations grow, are compacted or are rewound.
- **Compaction instructions.** These let SAMS supply its own summary instruction when OpenCode compacts a conversation, so the summary keeps track of what was recorded in SAMS during the conversation and what was still to be recorded.
- **Fork mapping**, which tells SAMS which messages a forked session (a copy of a conversation, started to try a different direction) copied, so SAMS does not treat the copied messages as new.
- **An instruction-refresh event.** ACF's build lets an agent reload its instructions during a long session; SAMS then gives it a fresh session-start state, so its view of the project is current.
- **Per-agent model profiles**, used for the state-manager agent's model choices.

SAMS has not been run on stock OpenCode v2. Without these features its session start and conversation tools cannot work, so treat that combination as unsupported. Each SAMS release states the minimum ACF OpenCode version it was qualified on.

No other AI coding tool is supported. Each project does have an internal ID, generated and stored by SAMS rather than taken from OpenCode, so that other AI coding tools could later share a project's records; entry IDs show the project's name instead.

### One service, many projects

OpenCode v2 runs one shared service per OpenCode home (one installation's set of configuration and data folders), and every project open in it is served by that same process. SAMS starts once for each project the service opens. All of them use one SAMS installation and the machine's one local embedding service. Three things follow:

- **Work blocks the whole service.** A database statement that runs for a long time on OpenCode's main thread delays every session, not just one window. SAMS keeps its startup work small and logs any statement that takes longer than one second (see [Privacy and security](../README.md#privacy-and-security)).
- **One SAMS version per service.** The service process runs one installed SAMS package, with its native SQLite vector-search extension, so every project in a service uses the same SAMS release. The embedding runtimes, including ONNX Runtime for the CPU model, run only in the separate embedding service, not in OpenCode's process: on OpenCode v2, SAMS refuses to embed inside OpenCode's process.
- **Updating means restarting the service.** Closing and reopening a window is not enough.

### Installing

SAMS is distributed as a self-contained package directory: the source, its dependencies, and a manifest of every file with its SHA-256 hash.

1. Copy the package directory into your OpenCode home's plugins folder, and check each file's SHA-256 hash against the manifest.
2. Name the **directory**, not a file inside it, in OpenCode's `plugins` setting. OpenCode v2 loads a local plugin only from a directory.
3. Restart the OpenCode service.

```jsonc
"plugins": [
  {
    "package": "<OpenCode home>/plugins/sams/<version>",
    "options": {
      "projectRoots": ["/path/to/projects"],
      "projectRootsExclude": ["/path/to/projects/scratch"],
      "federationRoot": "/path/to/projects",
      "stateManager": { "permissions": { /* OpenCode permission rules for the state-manager agent */ } }
    }
  }
]
```

Updates install a new versioned directory next to the old one, and you point the plugin's entry in `plugins` at it. Never edit an installed package in place. Some updates include a step to run while the service is stopped, such as building new database indexes ahead of time; the update's notes say so.

SAMS registers its state-manager agent and its skills with OpenCode directly from the package. It writes no agent, skill or plugin files into your OpenCode configuration.

### Plugin options

| Option | What it does | If you leave it out |
|---|---|---|
| `projectRoots` | Folders where SAMS is on: each folder equal to or inside one of them can be a SAMS project. Everywhere else SAMS stays off and gives the agent no tools: an interactive window shows a one-time notice, and the service log records the folder and the reason. | SAMS is off in every folder |
| `projectRootsExclude` | Folders inside the roots where SAMS stays off. On its own it turns nothing on. | No exclusions |
| `federationRoot` | The workspace folder whose `.sams/federation.db` joins projects for cross-project search, or `false` for none | No workspace, so no cross-project search |
| `stateManager` | OpenCode permission rules for the state-manager agent, and optionally a model (with variant) that replaces its built-in model choices | Built-in permissions and model choices |

SAMS is opt-in: until you name at least one project root it does nothing. A home folder or the top of a drive is never a project, even when it is named as a root or lies inside one; projects inside a home folder work normally. A malformed root setting turns SAMS off, with the same notice. Headless runs (`opencode run`) show no notice in the session, only the service-log line.

### The settings file on OpenCode v2

SAMS's other settings live in `sams.json`: one in the OpenCode configuration directory for the whole home, and optionally one in a project's root. **On OpenCode v2, SAMS reads `sams.json` but never writes it.** Create and edit it yourself; missing keys take their defaults. Because SAMS runs only under named project roots, settings that choose locations (the workspace, the backup folder and the file-index patterns) are taken only from the home's file, and a project's own file cannot override them. `sams_status` (an agent tool) shows which files were read and any setting it ignored.

### Embedding service and model files

The local embedding service (its folders and settings call it the *broker*) is shared by every OpenCode window and service on the machine that use the same embedding folders: one folder for the service's runtime files and one for model files. By default they are `sams/broker` under `XDG_STATE_HOME` and `sams/models` under `XDG_CACHE_HOME` when those are set; otherwise under `%LOCALAPPDATA%` on Windows, or `~/.local/state` and `~/.cache` on Linux. A launch script that gives each OpenCode home its own XDG folders (the environment variables that tell programs where to keep data) therefore also gives each home its own embedding service and model copy. To share one service and one copy of the large model between homes, set `SAMS_BROKER_RUNTIME_DIR` and `SAMS_MODELS_ROOT` to the same folders in each home's service environment. The service shuts itself down when idle and starts again when there is text to embed. By default it unloads a model after a period with no embedding work: thirty minutes for the Qwen models and five for nomic.

Model files and the GPU runtime are not bundled. Install them in the model folder: the nomic model files, which SAMS starts with, and for GPU use the Qwen3-Embedding files and the llama.cpp runtime; then restart the OpenCode service. SAMS checks the Qwen files and the runtime against their pinned sizes and SHA-256 digests, and identifies the nomic files it loads by hashing them. It measures the GPU in the background with a device listing that loads no model, reuses a successful result for the rest of that boot and retries after a failed check; the next start chooses the model as [Requirements and platform status](#requirements-and-platform-status) describes. Until the files are present, semantic search is unavailable, keyword search works, and new entries wait to be embedded.

### Conversations

SAMS indexes conversations from OpenCode v2's own database, read-only, including conversations imported from OpenCode v1. Its session tools read the same data. When OpenCode changes how it stores conversations, SAMS may need a matching update; each SAMS release is qualified against specific ACF OpenCode versions.
