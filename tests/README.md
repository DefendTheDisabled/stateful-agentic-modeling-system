# Running the SAMS tests

You need Git, Bun and a clone with its full history (not `--depth`): a few tests read an earlier version of SAMS's own source from Git. The suite is qualified on Windows with Bun 1.4.4 and 1.4.2.

```
bun install --frozen-lockfile
bun run test
```

`bun run test` runs every test file through the isolation supervisor (`tests/isolation/supervisor.ts`). The supervisor gives the run its own temporary folder for HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP and the XDG folders, and removes it afterwards, so no test reads or writes your real OpenCode configuration, data or SAMS state. A plain `bun test` is refused for that reason.

## One file, or one test

Pass test files after `--`, and optionally a test-name pattern:

```
bun run test -- tests/core/federation-registry.test.ts
bun run test -- tests/core/federation-registry.test.ts -t "CHECK constraints"
```

The first runs one file (45 tests, about five seconds); the second runs only the 10 of them whose full name (`describe` and `test` names joined) matches the pattern, and reports the other 35 as filtered out.

Selectors must be paths inside this repository. The supervisor accepts only test-selection options (`-t`, `--test-name-pattern`, `--timeout`, `--bail`, `--rerun-each` and a few others); anything that would change the isolation is refused. Each test has a 30-second limit unless the test sets its own.

## Tests that skip, and why

Some tests need something that does not come with this repository. Without it they skip and print one line per file saying what is missing, for example:

```
[SAMS internal-only] tests/static/cp068-propagation-parity.test.ts: staging-mirror comparisons skipped: needs the private SAMS parent repository (set SAMS_TEST_PRIVATE_PARENT); it does not ship with SAMS
```

Two other kinds of skip print no line of their own. Tests written for another operating system are counted as skipped on yours (about 150 tests are specific to Windows or to Linux). A few measurement and one-time capture tests run only when a maintainer starts them; the measurements print why they did not run, and the capture test's name says it is a maintainer's entry.

A skip is never a pass. The variables below are passed through the supervisor; each names an absolute path. A variable that is set but names the wrong kind of folder is an error, not a skip.

| Variable or tool | What it is | Used by |
|---|---|---|
| `SAMS_TEST_PRIVATE_PARENT` | The SAMS authors' private parent repository (the specification, the staging copy of the shipped prompts and skills, and a few private test records). Not public. When unset, the folder containing this repository is used if it is that repository. | Parity and documentation checks in `tests/static/`, the CP-061 traceability-record checks, and a few in `tests/integration/` |
| `SAMS_TEST_OPENCODE_CORE` | An OpenCode checkout with its dependencies installed (it contains `packages/core`). Some tests also require a particular commit and say so when it differs. | Real-Core tests in `tests/host/v2/` |
| `SAMS_TEST_SAMS_CONTROL` | A clean checkout of an earlier SAMS build (commit `5e4f4629`, from this repository's history) with its dependencies installed, used as an oracle. | Comparisons in three `tests/host/v2/` files; the rest of those tests run without it |
| `SAMS_TEST_DTD_SERVICE_CONFIG` | The SAMS authors' own OpenCode service configuration file (`service.jsonc`), read only. Not public. Set to a missing file, the checks fail. | Two daily-configuration checks in `tests/host/v2/release-m.test.ts` |
| `pwsh` (PowerShell 7) on PATH | Windows PowerShell 5.1 is not a substitute. | Windows-specific process or filesystem tests that call `pwsh` |
| `SAMS_TEST_PUBLIC_MODELS_ROOT` | A marked copy of the public embedding model. Without it model tests are reported as not run. | Embedding model tests |
| `SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE` | Linux only: a folder holding a CPU-only llama.cpp b11811 Linux build (`llama-server` and its libraries). Some tests also use file-capability fixtures in an `a2-fixtures` folder beside it. | Real-bundle cases in four `cp121-*` test files |
| `SAMS_TEST_COMPILED_OPENCODE` | Linux only: a compiled OpenCode host executable. | Compiled-host cases in `tests/integration/cp121-shim.linux.ts` and the Linux broker race tests |

GPU tests are opt-in (`CP063_GPU=1`) and are not part of an ordinary run.

## Known failures

Tests that fail for a known reason not yet fixed are listed, with the cause, in [KNOWN-FAILURES.md](KNOWN-FAILURES.md). Any other failure is new: please report it with the test's file and name and the full output of that file.
