# SAMS model setup

SAMS's semantic search needs an embedding model on the computer; keyword search works without one. Model setup reads
the computer, lists the options it can use, and installs the one the user chooses. It never runs by itself: an agent
runs it with the user, or an operator runs the command line.

- **Tool (OpenCode v2):** `sams_model_setup` with `action: "check"`, `"install"` (with `option`, optionally `from`) or
  `"cancel"` (with `job`). An install runs in the background and returns at once. An install first passes OpenCode's
  permission check for `sams_model_install`, whose resource is the model option's ID. OpenCode's default allows it, so
  an agent can start a download without asking you; SAMS does not set a default for this action. To be asked first, add
  this rule to the `permissions` list of your OpenCode configuration:

  ```jsonc
  { "action": "sams_model_install", "resource": "*", "effect": "ask" }
  ```

  OpenCode applies the last rule that matches, so put it after any broader rule. Then OpenCode asks you before an
  install starts, unless an approval you gave earlier still applies or the window is set to accept requests
  automatically; the terminal interface shows the install plan, though not every client does. A `deny` rule blocks installs through the tool,
  including installs from a folder (`from`); the command line below is not affected.
- **Command line, without the service:** `bun <SAMS package>/src/cli/model-setup.ts check [<option>] | install <option> [--from <folder>] | status`.
  It prints the model folder and broker runtime folder it resolved from its own environment; pass `--models-root` and
  `--runtime-root` to match the service's (`sams_status` reports them under `embedding_service.model_setup`). It uses
  the same claims and job records as the tool. Its outcomes and recommendation use the SAMS settings its own shell
  resolves (the home `sams.json`, read without creating or changing it); a service started with a different
  environment reads its own, so inside OpenCode the tool's `check` is authoritative. Set `XDG_CONFIG_HOME` to the
  service's configuration folder for the command line to read the service's settings.

**First run.** With no SAMS entry in the OpenCode config, or no `projectRoots`, SAMS is off and the tool does not
exist. Follow [Installing](requirements-and-setup.md#installing) to add the entry and name the project roots; the command
line's `check`, run from the clone after `bun install --frozen-lockfile`, prints that entry and writes no OpenCode
configuration. Once SAMS is running in an admitted project (inside the roots, set up without a refusal), `sams_model_setup` can install a model there;
apply any configuration change it names, and restart the service after the install finishes. To install before the
first start instead, use the command line in a terminal whose `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and `XDG_STATE_HOME`
name the service's folders (under the acf-opencode launcher's default layout, the launcher home's `config`, `cache` and
`state` folders), so that it uses the service's model and broker folders and reads, and names in any change it asks for,
the service's `sams.json`; `--models-root` and `--runtime-root` select the two folders only. The first start can use that install when the model files and any GPU measurement needed to choose a GPU model
are where the service looks and the service's settings select that option. Later changes go through the tool, whose `check` also shows the service's roots.

Files go to the shared model folder **M**: `SAMS_MODELS_ROOT` when it is set, used as given; otherwise
`ACF\sams\models` under `XDG_CACHE_HOME`, or under `%LOCALAPPDATA%` without it, on Windows, and `acf/sams/models` under
`XDG_CACHE_HOME`, or under `~/.cache` without it, on Linux. To move model files into M from another folder, first stop
any setup, the OpenCode services and every embedding process that uses either folder, as step 2 of
[Removing models](#removing-models-a-manual-procedure) describes.
Several OpenCode homes can share one M. Setup stages and verifies files under `M/.sams-setup/`, then places each at its
pinned path without replacing anything; on Linux it also creates the engine's pinned relative library links. GPU
detection records go in the broker runtime folder.

## Options and sizes

`check` lists the options, with the reason for any this computer cannot use, and for each one it can, its remaining download, the disk it adds, what SAMS
would run after it, any configuration change it needs, and a recommendation. Cold-install sizes (GB = 10⁹ bytes):

| Option | Contents | Download | Disk |
|---|---|---:|---:|
| `qwen3-8b-cuda` (Windows) | Qwen3-Embedding-8B Q8_0 + llama.cpp b11811 CUDA 13.4 engine + nomic GPU set | 8.91 GB | 9.08 GB |
| `qwen3-4b-cuda` (Windows) | 4B GGUF + CUDA engine + nomic GPU set | 5.14 GB | 5.31 GB |
| `qwen3-0.6b-cuda` (Windows) | 0.6B GGUF + CUDA engine + nomic GPU set | 1.50 GB | 1.67 GB |
| `qwen3-8b-cuda` (Linux x86-64) | 8B GGUF + Linux CUDA engine (36 names) | 8.65 GB | 8.86 GB |
| `qwen3-0.6b-cuda` (Linux x86-64) | 0.6B GGUF + Linux CUDA engine | 1.24 GB | 1.45 GB |
| `qwen3-4b-cuda` (Linux x86-64) | 4B GGUF + Linux CUDA engine | 4.88 GB | 5.09 GB |
| `qwen3-8b-vulkan`, `-4b-`, `-0.6b-` (Windows) | GGUF + Vulkan engine + nomic GPU set | 8.36 / 4.59 / 0.95 GB | 8.43 / 4.66 / 1.02 GB |
| `vulkan-measure` (Windows) | Vulkan engine only, then Vulkan detection | 0.04 GB | 0.10 GB |
| `nomic-gpu` (Windows) | nomic-embed-text-v1.5 fp16 ONNX set | 0.27 GB | 0.27 GB |
| `nomic-cpu` (Windows, Linux x86-64) | nomic-embed-text-v1.5 quantized ONNX set (processor mode) | 0.14 GB | 0.14 GB |

Every Windows Qwen option includes the nomic GPU set: a Windows service in GPU mode runs no embedding work without it
(`vulkan-measure` installs only the Vulkan engine, to measure; the processor option, `nomic-cpu`, uses its own files). On Linux,
`check` offers the CUDA tiers this SAMS version admits there (the 8B, 4B and 0.6B) and has no
nomic GPU path; a card below every admitted tier's need defaults to processor mode, which is a separate vector space
and the user's choice, never a remedy for a failing GPU. macOS and Linux arm64 have no
options. Shared files reduce later installs: the tiers of one engine share it, the CUDA and Vulkan options of one tier
share the GGUF, and the nomic sets share their three small files.

CUDA options need an NVIDIA card of compute capability 7.5 or later and driver 580 or later. Cards that run the engine's
PTX code (capability 7.5, 8.0, 9.0 and architectures without compiled code) should update to driver R615 or later
first. On Linux the CUDA option also needs glibc 2.38 or later and no `/etc/llama.cpp/config.ini`; only the engine's own
start can confirm GLIBCXX_3.4.32, `libgomp1`, OpenSSL 3 and the NVIDIA driver library. Under WSL each start also
needs the model's whole memory requirement free on the GPU, Windows-side use included, which it reads with the
Windows driver's `/usr/lib/wsl/lib/nvidia-smi`.

## What happens during an install

1. The plan (option, folders, source, sizes) passes OpenCode's permission check for `sams_model_install`. Under the
   default allow policy it proceeds at once; an `ask` or `deny` rule for `sams_model_install` lets a user or
   administrator require approval or forbid installs.
2. The job claims M (`M/.sams-setup/claim-<n>.json`) and records progress in `M/.sams-setup/job-<id>.json`.
3. For GPU options it downloads the engine archives, checks their SHA-256, extracts only the pinned members, verifies
   them, places them, deletes the archives, and runs device detection. If the measured computer will not run the
   chosen option, the job stops in `needs_decision` before the model download. On Linux each archive is extracted by
   a short-lived child process, which holds the archive in memory (about 0.9 GB for the larger one) so the OpenCode
   service is not slowed.
4. It downloads the model files, verifies them, and places each regular file by hard link, which never replaces an existing file.
5. For Qwen options it writes the receipt the service reads, so a later start need not hash unchanged files again.
6. A coordinated OpenCode service restart applies the new files. A non-default option also needs the configuration
   change `check` names, written only with the user's consent.

Each phase needs the bytes still to be written plus 1 GiB free on M's disk. Under WSL, M's disk is WSL's virtual disk: `check` reports its free space, which can be more than the Windows drive that holds it has, so make sure that drive has room too. Interrupted or cancelled downloads are
kept under `M/.sams-setup/staging/` and resume when the same install runs again; a restart never resumes a job by
itself.

## Network use and proxies

Setup makes network requests only during `install`, to llama.cpp's GitHub release
(`https://github.com/ggml-org/llama.cpp/releases/download/b11811/…`) and to Hugging Face
(`https://huggingface.co/<repository>/resolve/<revision>/…`), following redirects to their content hosts. The pinned
SHA-256, not the host, authenticates each file. Proxies follow the service's environment as Bun's `fetch` reads it:
`HTTPS_PROXY` (all sources are https; Bun does not apply `HTTP_PROXY` to https requests) and `NO_PROXY`, as set when the
service started. Basic credentials may appear only in the proxy URL and are sent only to the proxy, through HTTP
CONNECT. NTLM, Negotiate, SOCKS and PAC proxies are not supported: install from files obtained elsewhere instead.

## Installing from files obtained elsewhere

`check <option>` lists each file's published name, URL, size and SHA-256. Put the files, under those names, in one
folder on the computer running OpenCode (another computer's download, a company mirror, removable media, or retained
copies), then run `install <option>` with `from` (tool) or `--from` (command line). Setup copies them into staging on
M's disk, verifies the copies and installs exactly as the online path does, with no network request; the folder is not
changed.

## When a setup is stuck: claims

Only one setup writes a model folder at a time. A new setup takes over only when the previous one has finished, or when
its process is known to be gone on the same computer (and, on Linux, the same boot and PID namespace). Anything SAMS
cannot check — another computer, Windows versus WSL, another namespace, an unreadable claim — counts as busy, and
`install` reports `claimed_elsewhere` with the owner and start time. If you have confirmed that no setup is running for
that model folder anywhere, create an empty file `claim-<n>.released` beside the newest `claim-<n>.json` in
`M/.sams-setup/`; the next install then proceeds. Claims are never deleted.

## When the disk cannot make hard links (`no_safe_placement`)

Setup places regular files only by hard link, so it never replaces a file. On file systems without hard links (FAT, exFAT) it
stops with `no_safe_placement` and installs nothing in M (its staging folder under `M/.sams-setup/` can remain). Either point M (`SAMS_MODELS_ROOT`) at an NTFS, ext4 or similar
volume, or place the files by hand: obtain them (`check <option>` lists them), check each SHA-256, stop the OpenCode
services and any model service using M, copy each file to its pinned path under M (the same listing gives each model
file's path and the engine directory for the archives' members; on Linux that directory must hold exactly the 36 pinned
names, flattened, because ggml loads every `libggml-*.so` it finds there), and start the service; its first start hashes
the files once.

## Removing models (a manual procedure)

SAMS has no record of every home, federation, backend and project that uses a shared model folder, so removal is not a
tool action. `check` reports which options are installed.

1. While the services run, list the homes and projects known to use M, with their pins and selected models
   (`sams_status` shows one home's view, not a census).
2. Stop setups, the OpenCode services and any model service still running from M. Confirm that each embedding service using
   M has stopped; do not infer it from a restart or an idle period, because a service another home uses can keep running.
3. Move only the identified unused files into a dated quarantine folder. Never move unknown or shared files or another
   option's receipt. Receipts sit beside each GGUF: `M/Qwen/Qwen3-Embedding-<size>-GGUF/sams-artifact-receipt.json`
   (CUDA) and `sams-artifact-receipt-vulkan.json` (Vulkan); move a tier's receipt with its GGUF only when no option of
   that tier remains. `check <option>` lists each option's exact files. Shared members: the engine directory
   (`llama.cpp/b11811-…`) among the tiers of one backend, a GGUF between the CUDA and Vulkan options of its tier,
   `config.json` / `tokenizer.json` / `tokenizer_config.json` between the nomic sets, and the nomic GPU set
   (`onnx/model_fp16.onnx` and those three) for every Windows Qwen option.
4. Keep a verified copy for recovery: the upstream file may no longer be available.
5. Delete the quarantine only after the remaining models have been confirmed working.

## Updates and drift

A new llama.cpp build installs to its own pinned directory beside the old one; remove the old directory by the procedure
above once no service uses it. A new revision of the same model would change its vector space and occupy the same path,
so setup refuses it (`existing_differs`); such a change needs its own SAMS update. A changed or removed upstream file is
detected at download (`source_mismatch`, `integrity_mismatch`, `source_unavailable`); install from retained files or
update SAMS.

## Failure causes

| Cause | Meaning and next step |
|---|---|
| `insufficient_space` | Not enough free space; the partial is kept. Free space and run install again. |
| `join_only` / `root_invalid` | This home joins another's embedding service, or a root setting is invalid. Install from the owning home, or correct the setting. |
| `claimed_elsewhere` / `busy` | Another setup holds M. See "claims" above. |
| `network` / `detection_retry` | Retries exhausted, or detection did not run. Run install again to resume. |
| `source_mismatch` / `integrity_mismatch` / `source_unavailable` / `archive_layout` | The source no longer matches SAMS's pins or is gone. Install from retained files or update SAMS. |
| `proxy_refused` | The proxy answered 407: check the user and password in `HTTPS_PROXY`. NTLM, Negotiate, SOCKS and PAC proxies are not supported; install from files obtained elsewhere. |
| `existing_differs` | A different file, directory or dangling link is at a pinned path. The user decides whether to move it aside. |
| `no_safe_placement` | M's file system cannot make hard links. See above. |
| `detection_failed:<cause>` | Device detection failed after the engine install; the engine is kept. |
| `needs_decision` | The measured computer will not run the choice. Run check and install the option chosen; partial downloads stay for the same install. |
| `interrupted` / `cancelled` | A restart or `cancel` stopped the job. Run install again to resume. A cancel during placement stops before the next file; files already placed are verified and stay. Once every file is placed and the job has moved on to its receipt and cleanup, a cancel is too late: the job finishes its receipt and cleanup and reports its result (normally installed). |
| `receipt_unwritten` | Files are placed but the receipt was not written; the first start hashes once. |
| `record_unwritten` | The job's final record could not be written, after retries. The CLI exits non-zero; this service reports the result, while other processes see the model folder as busy until this one exits. Run check afterwards. |

Licences and notices for the downloaded components: `THIRD-PARTY-NOTICES.md`.
