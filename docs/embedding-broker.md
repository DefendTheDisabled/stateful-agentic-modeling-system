# Embedding broker launch and recovery

*Developer notes on how SAMS launches, recovers and isolates its local embedding service (the broker). Identifiers such as CP-stm-093 or CP-stm-107 name SAMS's internal design records, which are not published. To install and run SAMS, see [Requirements and setup](requirements-and-setup.md) and [Model setup](model-setup.md); to diagnose a GPU embedding incident, see [GPU embedding incident diagnosis](gpu-incident-diagnosis.md).*

**Historical development record.** Sections describing earlier builds, such as the Linux CPU stage and in-process rollback, record those builds' mechanisms and evidence; they are not setup or recovery instructions for any public release of SAMS. On OpenCode v2, embeddings run only in the separate broker, and turning it off leaves keyword search. SAMS can be set up to use the CPU model on supported machines, but never switches a failing GPU model to the CPU.

These notes began with CP-stm-093 Parts A1/A2 and the Linux CPU broker (Part B). The broker computes
embeddings; project database authority stays with the plugin. Existing queue, public
protocol, profile and availability contracts remain in force.

## Common-line broker safety (CP-stm-107 M2/M3)

Windows supervisor creation uses `STARTUPINFOEXW` / `PROC_THREAD_ATTRIBUTE_JOB_LIST`
to enter the armed outer job atomically, still suspended. Membership is read back
on the returned process handle. The client resumes the child **before** duplicating
the job handle into it, then closes its own job handle last. A client death before
transfer closes the last job handle and kills the child; a surviving post-transfer
child is running and can execute its ordinary idle retirement. There is no new sweeper,
breakaway flag, first-connection timer or change to the worker's inner-job topology.
This launch path requires Windows 10 / Server 2016 or later and fails closed below it.
The development FFI backend's separate publication qualification remains unchanged.

A peer whose server possession proof verified but whose health envelope names another
protocol is `protocol_incompatible`, not `proof_failed`. Discovery refuses it without a
reconnect; monitor triage and either under-lock re-probe forbid termination and successor
election. Election treats that authenticated response as life without consulting a possibly
contradictory tree reading. No request text or vector is admitted. The public per-call
availability reason remains `refused_profile`; the internal outcome distinguishes protocol
incompatibility. An unauthenticated version claim or bad proof remains suspicious and
repair-eligible. Current-version health stays strictly parsed; a foreign-version body is
not interpreted as this build's schema. This corrects classification without a wire-version bump.

Both serving lines must carry the protection for health-envelope protocol skew: a patched
client cannot stop an older unpatched client from repairing a newer daemon. This assumes
compatible framing, possession-proof flights and pre-handshake busy frames. Post-proof
framing faults, version-skewed busy frames, and missing/non-string health version fields
retain the existing suspicious/repairable classification. A future framing or protocol
change needs its own compatibility policy for those cases before mixed-generation sharing.
These are component changes, not a shared-live-realm qualification or deployment receipt.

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
`unreachable` per-call value. Removing the poll can increase repeated-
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

## Linux CPU operation (candidate Part B)

An absent `embedding_broker_execution_provider` resolves to **CPU on Linux, WebGPU on
Windows**. Generated configuration deliberately omits this key instead of pinning a shared
file to one platform. Existing explicit keys and global → custom-config → project precedence
remain in effect. For an explicit CPU choice the key is:

```json
{"embedding_broker_execution_provider":"cpu"}
```

An old explicit Linux `webgpu` value is a provider-local, known-but-unqualified refusal in
this CPU-stage build. Remove it from the applicable overriding layers and reopen to use the
platform default. An explicit CPU value in a shared file also selects CPU on Windows.
No configuration is silently rewritten into a different request. Part C changes this policy
only after its own GPU qualification.

The first client elects under a native `flock` lease and directly starts one detached
supervisor. It durably records that actual child's identity before writing its one-byte
launch permission. EOF before permission is model-free; founder exit after permission does
not stop the supervisor. Other clients in the same qualified realm share that broker.
No systemd user service, user bus, linger, delegated cgroup or per-project broker is needed.

The worker installs/read-backs its parent-death guard, core limit, no-new-privileges and
all-thread process-creation filter before the sole model import. The supervisor independently
checks the actual child, publishes the admitted identity, and only then sends identity-bound
model permission. A copied permission cannot authorize a helper with a different kernel
identity. The CPU/q8 model, prefixes, pooling, normalization, dimensions and runtime-default
thread/session choices are unchanged; batch composition is not assumed scalar-equivalent.

### Where operational records live

The base runtime directory is `SAMS_BROKER_RUNTIME_DIR` when it is set, otherwise
`acf/sams/broker` under `XDG_STATE_HOME`, or under `~/.local/state` without it. nomic's broker
qualifies that base itself; each Qwen model's broker qualifies its own `spaces/<key>` folder
inside it. Linux adds `linux/<boot-uuid>/<pid-namespace-device>-<pid-namespace-inode>` to the
qualified folder. This **effective runtime directory** is separate from project-local `sams.db`
and the model cache. Aliases through a symlinked ancestor canonicalize to the same realm; a
symlink at the qualified folder itself refuses. A new boot or PID namespace gets a
new realm without opening/signalling old PID coordinates; prior small directories remain.

Operational directories are owned by the current UID and private `0700`; files are `0600`.
The qualified local filesystem classes are ext4, tmpfs, xfs and btrfs. xfs and btrfs, the
defaults on RHEL-family servers and Fedora/openSUSE desktops, were added by the CP-stm-093 B
publication follow-up after the Linux broker suites passed on each. NFS/SMB, drvfs/9p, FUSE,
overlay and unknown backing refuse rather than pretending flock proves locality. A socket uses a
qualified private runtime directory, an eligible local fallback, or a short private temporary
directory when pathname length requires it. Durable ownership/counters stay in the state
directory even if the socket directory is logout-cleared. SAMS does not chmod or claim
another owner's paths. When the default is on refused storage, set `SAMS_BROKER_RUNTIME_DIR`
in the service's environment, before launching, to a private (`0700`, your own) folder on a
qualified local filesystem; it moves only the broker's operational records, not where project
state lives. Changing `XDG_STATE_HOME` instead also relocates the OpenCode host's own state.
A user whose runtime directory is on refused storage has word search only until such a
location is chosen; that limit is disclosed, not hidden.

The lease inode, accounting and epoch records are retained across ordinary idle/restarts.
No automatic epoch purge or operator-safe "clear the counters and retry" command is provided.
Development `bun:ffi` also creates small TinyCC headers under the private run tree. Publication
still needs the separately qualified native artifact; source-development success is not that
packaging result.

### Recovery and refusal

| Observation | Behavior / operator action |
|---|---|
| Slow live startup | Foreground patience (3 s) and starting poll (10 s) do not kill the owner or charge a failure. A later call can use the same completed establishment. Worker READY/custody bounds still apply; the guard-ACK wait can consume a separate READY-sized bound before model READY |
| Crashed/hung admitted worker | The common supervisor settles that exact pidfd before inner replacement. Existing pre-READY/replacement bounds remain |
| Eligible dead/hung supervisor | Existing client M-3 authorization and lease apply; a full accept queue is **not** eligible evidence. Repair kills/verifies the supervisor first, rereads its now-stable last admitted identity, and affirmatively proves that worker dead or kills/verifies it before any successor |
| Linux connection backlog / translated connect error | Bun 1.3.14 reports both a full Unix backlog and a dead listener as `ENOENT`. Before treating that alias as unreachable, a host-only nonblocking kernel witness checks the current endpoint. Only actual kernel absence/refusal stays eligible; backlog, a successful witness connection and other unknown results remain non-observations, never repair triggers. A wedged supervisor with a full queue may need operator stop/restart |
| Native connect witness cannot load/compile | Existing current-provider `linux_kernel_capability_unavailable` detail, no repair from an unverified alias. A failed native compile can retry in this process; an incomplete source installation needs repair/reopen. No raw compiler error or new health category is exposed |
| Native custody or launch compile temporarily fails | Both bindings compile at first operation and cache only success, like the connect witness; a later operation in the same process can retry. The worker's fixed source/symbol table and filter policy are unchanged |
| Runtime-directory qualification fails | Positive unsupported filesystem identity, unsafe directory or permission refusal is non-retryable metadata requiring operator action. Interrupted/resource/unclassified observations remain retryable; an unknown filesystem observation is not misreported as a definitive filesystem type. This creates no negative cache or new realm episode |
| Clean idle | Under the lease: stop admission/worker, verify model death, publish irreversible `retired`/null, flush/fence diagnostics, then idle marker and pair removal. The model-free old supervisor need not exit before the next election |
| Missing idle marker, or a valid torn pair after an elector crash | Linux routes exactly one valid token/endpoint plus absent other through the existing leased owner re-probe. A safe retired/dead owner permits recovery; missing marker remains conservatively unclean and is reconciled once. Windows policy is unchanged |
| Live/unknown old owner | No rotation or successor while model ownership is unresolved. Pair absence is not death evidence |
| Malformed token/endpoint content, counters or ownership | Retain/refuse; do not erase records or invent a fresh accounting history. Diagnose under explicit recovery authority |
| Known missing kernel/filter/pidfd capability | Current-provider setup detail and keyword fallback. Use a capable kernel/confinement policy; no numeric-PID or in-process automatic fallback |
| Launcher hard core limit below 1, unreadable core policy, or Linux socket core-dump sink | Worker-guard setup refusal. Use hard limit ≥1 and a qualified file/pipe core policy; SAMS changes no host sysctl. Restart after an administrator changes that global setup under a live broker |
| Worker-only guard refusal after issuance | The framed refusal can refine current-provider detail; the issued failure remains counted. No permanent negative latch prevents a later establishment from rechecking |
| Missing model artifacts | This build has no supported model installer; reopening alone will not install them. Explicit-root offline loading is distinct from CP-stm-097's pending automatic supply |

The missing-model advice above is **documentary interim guidance**, not a newly shipped
provider/status/search `setup_action`. The existing typed missing-model refusal stays;
CP-stm-097 owns the supported supply remedy. This bounded native/worker/qualification
follow-up adds no Windows-visible shared-provider output.

On the shared worker-start path, Windows adoption is recorded immediately after successful
adoption, before membership verification (including a later verification failure). Two
existing hardenings are intentional on Windows too: release-send failure enters the normal
kill/dispose/clear unwind, and `awaitReady` immediately handles an already-ready/dead worker.
Windows wire bytes, job predicates, profile selection and connection classification stay.

Missing, stale or unusable diagnostic detail degrades to generic unavailability; it never
authorizes admission. Causes are finite provider-local metadata, not raw exception logs or
additional realm warning categories. A success clears obsolete detail through the ordinary
availability lifecycle. A post-write-ahead ownership recheck can conservatively count a
transient refusal as an issued failure; it cannot create a second owner. Repeated durable
torn-pair failures can now pay one lease/preflight attempt per establishment without issuing
a generation. There is no added cross-call pacing cap.

For a corrupt operational directory: first stop its known clients/brokers, establish absence
of lease/model holders, and retain/move only that owned directory under explicit operator
recovery authority. Reboot selects a new epoch; it does not validate a corrupt record. Do not
delete unrelated runtime directories, caches or project databases. Diagnostics' Linux
runtime-derivation label can still say `supplied` for a derived path; inspect the actual path
rather than treating that known label limitation as a different storage location.

### Support boundary and costs

The recorded CPU surface is **x64/glibc, WSL2 kernel `6.18.33.2-microsoft-standard-WSL2`,
Bun 1.3.14 and the named upstream compiled OpenCode 1.19.3 input**. Each evidence receipt
still owns the exact source/gate it tested; this is not a final composed-tree declaration.
This does not qualify arm64, musl/Alpine, macOS, arbitrary container/LSM defaults or native GPU
drivers. Linux process custody is weaker than Windows's outer Job Object: it proves exact
admitted model-owner death, not termination of every possible model-free helper. An
administrator's global core-policy change during a live broker is outside the qualification.
The immutable core limit suppresses ordinary file/pipe cores, deliberately preventing native
worker core-dump debugging; socket core sinks are refused.

Normal costs are one shared CPU model with runtime-selected threads, cold reload after idle,
bounded record/native checks at establishment and retained per-epoch metadata. Private-source
launch sets fixed `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`, so it re-transpiles rather than writing
a transpiler cache into the selected model root; cold-start cost includes that work. No background
descendant census, service-manager maintenance or epoch-cleanup worker is added. Measurements
in CP-stm-093's evidence are warm/development samples, not cold-cache bounds, publication
Node-API sizes or universal latency/RSS guarantees.

On each failed Linux connect reported as `ENOENT`, the host pays one additional nonblocking
socket/connect/close. The first such observation lazily compiles a small host-native module;
there is no measured cold-compile bound. If the queue drained meanwhile, the witness may make
and immediately close a zero-byte connection. Other aliased kernel errors (for example
permission/resource failure) withhold repair instead of being mistaken for listener death.
The publication native-addon/asset qualification must include this host-only witness too.

The explicit existing `embedding_broker_enabled: false` opt-out uses per-window inference,
with its own model memory and without broker sharing/native-isolation/idle/repair guarantees.
It is not the Linux default and cannot repair missing runtime/model files or qualify an
untested platform. Windows jobs, argv/framing and provider policy remain on their Windows
paths; the send-failure unwind and already-READY/dead fast paths are intentional common
worker-host correctness fixes, not new Linux frames on Windows.
