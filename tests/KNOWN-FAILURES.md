# Known test failures
Author: Partner-Opus 2026-11-20T19:40-06:00
Edited by: Partner-Opus 2026-11-20T23:04-06:00 — public-clone results on Bun 1.4.4 and 1.4.2; order-dependent setup failures fixed

This lists every test that fails, or may fail, on a clean clone of this repository for a reason we know, with the cause. Compare a run's failures with it: a failure listed here, on a Bun it names, is expected; any other failure is new, so please report it (tests/README.md, *Known failures*).

The list was made from a clone with its full history, outside any other checkout, under a fresh Windows profile (own HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP and XDG folders, an empty OpenCode configuration, and a PATH of Windows, Git and the Bun under test only), running `bun install --frozen-lockfile` and then `bun run test`. It was not made under a second Windows account, so it says nothing about other accounts' permissions or registry state.

| Bun | Commit | Tests | Pass | Fail | Skip |
|---|---|---|---|---|---|
RESULTS-TABLE

## Failures on a clean clone

### PowerShell 7 is not on PATH

`tests/host/v2/packet-delivery.test.ts`, the tests whose names begin "D12" and that run the packet materializer or verifier in `scripts/v2/`:

- D12 materializer copies declared file ancestors without shipping unused empty directories
- D12 no-reparse path rejects an actual owned junction/symlink instead of following its target
- D12 verifier accepts a plain relocated copy, complete dependency closure and raw Git blobs
- D12 verifier rejects incorrect owned Git provenance even when file SHA/size match
- D12 verifier rejects missing, extra and equal-count wrong-name closures
- D12 verifier rejects root package/tsconfig even when a manifest declares their bytes
- D12 verifier rejects same-size content drift rather than trusting size or name
- D12 verifier rejects unexpected empty directories, including nested ones
- On Bun 1.4.2 only: D12 standalone CLI reads an external envelope, uses no build-tree imports and enforces pinned Bun. (On other Buns the verifier refuses to run before it needs PowerShell, which is what that test expects there.) This test also needs the exact Bun 1.4.2 executable the packet tools pin (SHA-256 `15277C59CCD6C6C20F8DC9716C2B59C1776320D606B6A8658F70BE8799519CA4`); the verifier refuses any other build of 1.4.2, while the test expects success from any 1.4.2.

Cause: the verifier starts PowerShell 7 (`pwsh`) to inspect the copied files. Windows includes only Windows PowerShell 5.1; PowerShell 7 is a separate install, and without it on PATH the start fails (ENOENT). These are the authors' own packet tools; they leave the repository before publication (*Before publication*, below).

## Tests that can fail when the machine is heavily loaded

Each of these has a time limit or a timing bound that heavy load (several test suites, installs or model runs at once) can exceed, and each failed that way in a full run and passed when run alone. If one fails in a full run, first check that the error is the one listed; then run the test alone (`bun run test -- <file> -t "<test name>"`). A pass there means the failure did not reproduce in isolation. Load is the likely cause, but state left behind by an earlier file also disappears when a file runs alone, so report a failure whose error differs from the one listed, or one that also fails alone.

| File and test | Error under load | Alone |
|---|---|---|
| `tests/integration/agent-identity-cli.test.ts` (several tests) | test timeout | Pass; the file takes about 7 minutes |
| `tests/integration/embedding-broker-lifecycle-process.test.ts`, "served frames are COUNTED" | test timeout | Pass (40 of 40), about 105 seconds |
| `tests/integration/embedding-broker-lifecycle-process.test.ts`, "CENSUS: a live supervisor at its cap survives 20 repair-capable clients > DECISIVE" | ENOENT reading a client's result file: after all 20 client processes had exited, one had written no result | Pass, about 10 seconds |
| `tests/session/cp086-busy-writes.test.ts`, "Opus recheck M1: a give-up at the default pass size releases its claims in one statement" | the measured event-loop gap exceeds its 300 ms bound (483 ms seen; the defect it guards took about 7,300 ms) | Pass |
| `tests/migration/cp107-boot-indexes-cli.test.ts`, "real readonly CIM inspection returns structured evidence, never command line fields" | `inspectBootServices` not ok: its Windows process query has 15 seconds | Pass, about 1.4 seconds |

## Internal-only tests that fail when their private material is supplied

On a clean clone these skip (they print why). They fail only for maintainers who supply the private parent repository (`SAMS_TEST_PRIVATE_PARENT`):

| File | Cause |
|---|---|
| `tests/static/cp070-retirement-census.test.ts` | The census still reads a retired deployed configuration tier that no longer exists, so the file fails to load; and it requires this checkout to sit at `<parent>/sams`, which a separate worktree cannot. The census is being reworked. |

## Before publication

Maintainers: this section must be empty when the code is published.

- **PowerShell-based packet checks.** The packet-delivery tests listed above, and the `scripts/v2` packet tools they exercise, are the authors' own deployment tooling. They leave the repository before publication.
- **Loading a clone as a plugin directory.** The checks that the repository root's `server.ts`, `rpc.ts` and `tui.ts` hand OpenCode the plugin's parts arrive with the change that moves those files to the root. Until then a clone's root resolves to no plugin parts.
- **Tests retired with the v1 tooling.** `tests/migration/cp107-boot-indexes-cli.test.ts`, `tests/integration/agent-identity-cli.test.ts` and the other tests of the retired v1 agent-identity migration go with that tooling; until then they run, and both named files are also load-sensitive (above).
