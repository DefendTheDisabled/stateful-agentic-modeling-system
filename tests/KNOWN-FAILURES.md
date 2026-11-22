# Known test failures
Author: Partner-Opus 2026-11-20T19:40-06:00
Edited by: Partner-GPT 2026-11-21T16:05-06:00 - retain remaining known failures after moving private packet checks and retiring the prebuild CLI.
Edited by: Partner-Opus 2026-11-22T02:54-06:00 - release item A's two setup-test findings fixed (proxy refusal on Bun 1.4.4; isolated T-BOOT child); entries and the before-publication bullet removed.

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

## Tests that can fail when the machine is heavily loaded

Each of these has a time limit or a timing bound that heavy load (several test suites, installs or model runs at once) can exceed, and each failed that way in a full run and passed when run alone. If one fails in a full run, first check that the error is the one listed; then run the test alone (`bun run test -- <file> -t "<test name>"`). A pass there means the failure did not reproduce in isolation. Load is the likely cause, but state left behind by an earlier file also disappears when a file runs alone, so report a failure whose error differs from the one listed, or one that also fails alone.

| File and test | Error under load | Alone |
|---|---|---|
| `tests/integration/embedding-broker-lifecycle-process.test.ts`, "served frames are COUNTED" | test timeout | Pass (40 of 40), about 105 seconds |
| `tests/integration/embedding-broker-lifecycle-process.test.ts`, "CENSUS: a live supervisor at its cap survives 20 repair-capable clients > DECISIVE" | ENOENT reading a client's result file: after all 20 client processes had exited, one had written no result | Pass, about 10 seconds |
| `tests/session/cp086-busy-writes.test.ts`, "Opus recheck M1: a give-up at the default pass size releases its claims in one statement" | the measured event-loop gap exceeds its 300 ms bound (483 ms seen; the defect it guards took about 7,300 ms) | Pass |

## Before publication

Maintainers: this section must be empty when the code is published.
