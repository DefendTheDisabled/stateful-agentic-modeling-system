# Known test failures

This lists every test that fails, or may fail, on a clean clone of this repository for a reason we know, with the cause. Compare a run's failures with it: a failure listed here, on a Bun it names, is expected; any other failure is new, so please report it (tests/README.md, *Known failures*).

The list was made from a clone with its full history, outside any other checkout, under a fresh Windows profile (own HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP and XDG folders, an empty OpenCode configuration, and a PATH of Windows, Git and the Bun under test only), running `bun install --frozen-lockfile` and then `bun run test`. It was not made under a second Windows account, so it says nothing about other accounts' permissions or registry state.

| Bun | Commit | Tests | Pass | Fail | Skip |
|---|---|---|---|---|---|
| 1.4.4 | 78ad4dec | 9,193 | 8,915 | 8 | 270 |
| 1.4.2 | 78ad4dec | 9,193 | 8,912 | 11 | 270 |
| 1.4.4 | 5f9017b8 | 9,197 | 8,917 | 10 | 270 |

These runs predate the root-entry move. They included the private packet checks since moved out of the product suite; their counts are historical. Release item A's two setup-test failures counted in them (the proxy refusal on Bun 1.4.4 and the T-30 child-environment guard) have since been fixed.

## Failures on a clean clone

None known.

## Linux (WSL2 Ubuntu 24.04, Bun 1.4.4)

SAMS on Linux is experimental, and its test suite is not green there. The failures below are tests written with Windows assumptions that also run on Linux; each passes on Windows. They say nothing about SAMS on Linux in either direction: where a test's own setup fails, the behaviour it checks is untested on Linux, not shown wrong.

The list was made from a clone with its full history in a newly imported WSL2 Ubuntu 24.04 (the stock image plus `sudo apt install libgomp1`), as the image's own user, with a fresh HOME and XDG folders, no OpenCode configuration, a PATH of `/usr/bin`, `/bin` and the Bun under test, `bun install --frozen-lockfile` and then `bun run test`. Bun 1.4.4, commit 000d7c4a, 2026-11-23; the CP-121 tests that need a maintainer's Linux build now skip without it, and the connect and stale-text failures that run found have since been fixed.

| File | Failing tests | Why |
|---|---|---|
| `tests/host/v2/p7-index.test.ts` | 47 | Fixture paths written as Windows paths (`C:/…`), which are not absolute on Linux, so the fixture's sessions are never certified |
| `tests/session/cp086-background-run.test.ts` | 5 | The same, including a Windows path folded to upper case as a registry key |
| `tests/host/v2/p4-session-tools.test.ts` | 4 | Windows fixture paths |
| `tests/plugin/cp106-g1-startup-session-run.test.ts` | 3 | Windows fixture paths |
| `tests/host/v2/bn-merge.test.ts` | 1 | Windows fixture paths |
| `tests/session/cp086-busy-writes.test.ts` | 1 | Windows fixture paths ("the actual v2 indexer takes the write lock without blocking the thread") |
| `tests/isolation/supervisor.test.ts` | 1 | AT-06a: `C:\outside.test.ts` is not a path outside the package on Linux |
| `tests/upgrade/round4-regressions.test.ts` | 29 | Fixtures remove a directory link with `rmdir`, which works on a Windows junction and fails (ENOTDIR) on a Linux symbolic link |
| `tests/host/v2/s04-roots.test.ts` | 3 | Fixtures use Windows's default model (nomic on WebGPU); Linux refuses it as an unsupported platform before the check the test makes |
| `tests/integration/embedding-root-overrides.test.ts` | 2 | The same |
| `tests/host/v2/packet-b.test.ts` | 2 | The same, in the test's premise about which model files are missing |
| `tests/host/v2/n2-resources.test.ts` | 1 | The same |
| `tests/integration/embedding-broker-realm-slot.test.ts` | 1 | The same |
| `tests/integration/cp108-reply-before-timeout.test.ts` | 2 | Its peer serves a Windows WebGPU profile |
| `tests/embedding/cp108-diagnostics-binding.test.ts` | 2 | The test makes its folders with the default mode; on Linux the diagnostics record is written only into a folder only its owner can use (mode 700), so the write is refused (shown: the same record is written in a 700 folder and refused in a 775 one) |
| `tests/integration/embedding-broker-election.test.ts` | 1 | "BOTH records are written before the increment": the test makes a write fail by renaming over a read-only file, which fails on Windows and succeeds on Linux, so the test stops as designed rather than pass without proving anything |
| `tests/integration/embedding-broker-linux-custody.test.ts` | 1 (Bun 1.4.4 only) | "strict detector … terminates by SIGSYS": Bun 1.4.4 starts a process through `clone3`, which the worker filter answers with ENOSYS (by design, so that libc falls back to `clone`), and does not fall back, so the spawn fails with ENOSYS before the trapped call is reached and no SIGSYS comes. The process is refused either way; on Bun 1.4.2 the trap fires and the test passes |
| `tests/integration/embedding-broker-profile-route.test.ts` | 1, sometimes | The launch-environment test fails when any folder in the run's paths has "profile" in its name |

## Tests that can fail when the machine is heavily loaded

Each of these has a time limit or a timing bound that heavy load (several test suites, installs or model runs at once) can exceed, and each failed that way in a full run and passed when run alone. If one fails in a full run, first check that the error is the one listed; then run the test alone (`bun run test -- <file> -t "<test name>"`). A pass there means the failure did not reproduce in isolation. Load is the likely cause, but state left behind by an earlier file also disappears when a file runs alone, so report a failure whose error differs from the one listed, or one that also fails alone.

| File and test | Error under load | Alone |
|---|---|---|
| `tests/integration/embedding-broker-lifecycle-process.test.ts`, "served frames are COUNTED" | test timeout | Pass (40 of 40), about 105 seconds |
| `tests/integration/embedding-broker-lifecycle-process.test.ts`, "CENSUS: a live supervisor at its cap survives 20 repair-capable clients > DECISIVE" | ENOENT reading a client's result file: after all 20 client processes had exited, one had written no result | Pass, about 10 seconds |
| `tests/session/cp086-busy-writes.test.ts`, "Opus recheck M1: a give-up at the default pass size releases its claims in one statement" | the measured event-loop gap exceeds its 300 ms bound (483 ms seen; the defect it guards took about 7,300 ms) | Pass |
| `tests/integration/embedding-broker-availability.test.ts`, "foreground abandons while background completes the one shared delayed handshake" | the measured wait falls below its lower bound (2,857 ms seen, at least 3,440 expected), in a 43-file run on Linux with Bun 1.4.2 | Pass (3 of 3 on Bun 1.4.2; also on 1.4.4) |

## Before publication

Maintainers: this section must be empty when the code is published.
