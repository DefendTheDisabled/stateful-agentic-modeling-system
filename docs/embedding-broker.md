# Embedding broker launch and recovery
Author: Partner-GPT 2026-10-20T19:42-05:00
Edited by: Partner-GPT 2026-10-21T02:15-05:00 — document explicit marked public test inputs; Linux product acceptance remains separate.

This document covers CP-stm-093 Parts A1/A2. It does **not** claim that the Linux broker,
Linux GPU extension or cold-install model supply is implemented. Their acceptance and
delivery are separate. The broker computes embeddings; project database authority stays
with the plugin. Existing queue, protocol, profile, custody and availability contracts
remain in force.

## Truthful repair outcome (A1)

`repaired` means that repair elected a successor. If a tree was terminated or already dead
but the successor was blocked, its records were unusable or its issued spawn failed, the
monitor instead returns `successor_not_started`, with `repair_successor_not_started` in its
trace. This still means that repair was entered. The client does not spend ten seconds
polling for an unstarted supervisor; another call can retry normally.

The classifier is total over election outcomes. Under the existing held repair lease,
`liveness_unanswerable` and `lost_race` cannot occur; `gpu_blocked` is a retired defensive
member. The reachable non-elected cases are `blocked`, `records_unusable` and `spawn_failed`.
Issued-spawn accounting is not rolled back. Elected repair still waits for startup, and
unverified old-tree death still blocks a successor.

The external category remains `broker_unavailable`. In the stuck-draining >75-second path,
a failed election now retains pre-repair `unavailable` instead of the old post-poll
`unreachable` per-call value (Principal ISC 3581). Removing the poll can increase repeated-
failure lease occupancy: crash/cooldown bounds issued generations, not monitor attempts;
the existing per-attempt waits are finite but add no cross-call pacing cap.

## Interpreter selection is not execution proof (A2)

`resolveInterpreter` only selects an existing absolute executable file. The client runs
`qualifyBrokerInterpreter` before `elect` or `monitor` in the two real recovery roots,
after their test/no-platform guards. A shared establishment owns the proof, not each waiter.

The fixed, shipped metadata script must execute with browser conditions and
`BUN_BE_BUN=1`. It returns a protocol tag, fresh challenge echo, Bun version, platform,
architecture, mode and conditions, and exits successfully. File existence or `--version`
alone is insufficient. Metadata is capped; the deadline is 2,000 ms. On timeout/error the
captured child is killed; reaping uses only time left in that deadline. If the OS has not
confirmed exit, the child and private root remain captured by an owned retirement record.
Callers receive a retryable refusal promptly, without piling up another same-key child;
confirmed exit reaps/removes the root and automatically releases that guard. This is live
ownership, not a negative eligibility verdict. No request,
vector, model import or credential enters the probe.
While that child remains unreaped, same-key work stays in generic unavailability/keyword
fallback. A rejected `exited` promise supplies no exit witness and retains the guard until
the owner process ends. Ending the owner before reaping can leave its private root in TEMP;
there is no automatic purge or absolute kernel/host-shutdown cleanup guarantee.

Failure returns internal typed `cause`, `retryable` and `action` fields. Timeouts,
resource failures, empty non-answers and file-identity uncertainty remain retryable.
A completed incompatible response asks for a script-capable Bun interpreter. These are
not new public health reasons, crash generations or a lifetime negative latch. A later
call in the same process can succeed without resetting a failure counter.

A2's detail is **in-memory only** (`lastInterpreterPreflight()`), not a new operator notice.
A2 alone still presents generic unavailability and keyword fallback. Do not infer a visible
actionable interpreter diagnosis from the internal detail or from a missing model.

## Positive cache and the worker exemption

Same-version module copies share a process-local symbol-keyed cache. Its key covers native
executable identity/change metadata, qualifier version, broker build and conditions; the
receipt carries the proved Bun version. Concurrent same-key proofs coalesce. Only a
positive proof is cached; file change invalidates reuse. Signed-negative NTFS file IDs are
valid and preserved. There is no executable hash on the ordinary hot path.
Identity is only as reliable as the filesystem's stat: without stable unique IDs, it
degrades to volume/size/timestamps, and coarse or stale metadata can miss a replacement or
collide across distinct library-override paths. Production selects one interpreter path per
process. This is not content-hash or OS-mapped-image attestation.

The actual supervisor entry captures an executing-script receipt from its current Bun
executable, Bun version, main-script identity, explicit mode and browser conditions.
`runSupervisor` checks and forwards it to `BrokerWorkerHost`. A matching file identity,
mode and conditions need **zero worker-probe processes**, including cold, idle-cold and
replacement startup. Pathname equality or an OpenCode application process alone does not
qualify. Explicit library/test interpreter overrides need a completed matching proof before
counted startup; without an override the target remains `process.execPath`, not the receipt's
path. The supervisor receipt must match that actual running interpreter. Launch builders consume receipts and never perform an asynchronous probe
after election write-ahead.

An executable changed after preflight but before an issued spawn can still fail the launch-
spec identity recheck and count as that issued attempt's failure. The proof is not a filesystem
lock across the repair gap; no new probe is inserted after write-ahead to hide that race.
An eval-mode proof does not alone prove that every Bun build will also mint the script-mode
receipt; a later receipt failure remains a counted, bounded supervisor failure. Both modes
passed for the identified compiled artifact. Replacing an interpreter while a supervisor
is alive can also refuse later workers and spend the existing replacement/failure budgets,
including the configured cooldown. The sub-second exec-to-receipt window is not an atomic
loaded-image attestation. Version-pinned development paths avoid in-place replacement;
other upgrade paths may temporarily fall back to keyword search. Exact cooldown latency
was not remeasured here.

## Probe environment versus target environment

The Windows **probe** has private empty HOME, USERPROFILE, APPDATA, LOCALAPPDATA,
TEMP/TMP/TMPDIR and all four XDG roots, plus a private CWD and empty explicit Bun config.
Only SystemRoot, windir and PATHEXT cross from the system allowlist, with the fixed
`BUN_BE_BUN=1` constant. PATH, HOMEDRIVE/HOMEPATH, NODE_OPTIONS, BUN_OPTIONS and arbitrary
BUN variables do not cross. The probe uses `--no-env-file`. Redirecting ordinary profile
discovery is **not a sandbox against a malicious executable**.
The calibrated mode-ignored control observes parent-environment creation/size/mtime changes, not every
Windows known-folder API access or every descendant of an arbitrary wrong executable. It is
not a whole-OS file-access audit.

The Windows **target** keeps the original six allowlisted keys (when present): SystemRoot,
windir, LOCALAPPDATA, XDG_CACHE_HOME, NUMBER_OF_PROCESSORS and PATHEXT. A2 adds only the
fixed Bun-mode constant. Quoting, the seven supervisor flags, safe working directory,
custody/jobs and cache/provider arguments retain their existing paths. Ambient values
cannot override the fixed mode. Model-root/offline-loader changes belong to CP-stm-097;
model supply does not become a supervisor child task.

## Verification population

WA covers elected and non-elected repair, the no-poll client path and original refusal
and custody boundaries. WB covers both real preflight roots, five uncounted timeouts and
same-process recovery, source and real compiled Windows targets through supervisor and
worker consumers, cold/replacement receipts, metadata refusal controls, cache/module-copy
sharing and probe/profile isolation. Existing static and runtime purity checks retain the
model-free supervisor and client. The interpreter boundary test separately counts concrete
spawn and qualification sites, with a call-versus-mention calibration.

Windows acceptance does not certify Linux custody, compiled-Linux packaging, model supply,
GPU/native-driver support or a field deployment. Reports must name their actual builds,
test inputs, known-red baseline and remaining gates.

## Owned public model inputs for tests

Model tests never discover caches by walking checkout ancestors. Run the supervised
`bun run test -- ...` entry with `SAMS_TEST_PUBLIC_MODELS_ROOT` set explicitly to an
authorized **copied** public model root. Do not point it at a user's live cache.
The root must be absolute and contain `.sams-test-model-input.json`:

```json
{"schema":"sams.test-model-input/1","kind":"owned-public-copy","owner_session":"the-owning-session"}
```

It must contain the CPU/q8 closure; fp16 remains optional for binding-specific tests.
The resolver rejects symlink/junction traversal, linked files and an invalid marker.
A supplied but rejected input fails loudly. An absent input reports model gates
**UNRUN** and their existing skip guards apply; a green run without that input is
not model acceptance. Record which model tests actually ran. In WSL, pass this
variable explicitly into the ordinary user's private environment. This fixture
does not install/download models or change production cache-resolution policy.
