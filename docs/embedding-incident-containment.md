# SAMS - Embedding Incident Containment (Developer Contract)

---

## Purpose

Developer-facing contract for the WebGPU embedding containment and visibility path (CP-062). This is a **research/design source for developers working on SAMS**, not a runtime template and not an installed prompt or skill asset. Identifiers such as CP-062, CP-stm-106, DD-22 or Rev 33 name SAMS's internal design records and revisions, which are not published. Parts of this contract describe the in-process WebGPU path of earlier builds; they are a historical record, not setup or recovery instructions for any public release of SAMS; in SAMS 3.0.0, embeddings run only in the separate broker on OpenCode v2. For current setup see [Requirements and setup](requirements-and-setup.md) and [Model setup](model-setup.md). For operator procedures, see [GPU embedding incident diagnosis](gpu-incident-diagnosis.md).

Read this before changing anything under `src/write/embedding*.ts`, `src/core/embedding-health.ts`, or `src/core/embedding-operational-log.ts`.

---

## 1. The problem this contains

On 2026-07-13 Windows reset the NVIDIA graphics stack and the embedding runtime rejected the next operation with `[Device] is lost`. Three separate things went wrong:

1. **The failure was unsafe to continue from.** The installed ONNX Runtime has a confirmed defect in which releasing a broken session can deadlock the process, so calling in again - or merely tidying up - risks a hang rather than an error.
2. **The failure leaked private data.** The model library printed the full contents of what was being embedded into the terminal.
3. **The failure was silent.** Every search quietly fell back to keyword matching for the remaining life of that process, and nothing said so.

The third is the one most easily underrated. A crash announces itself; this does not.

### The leak mechanism, established from source

The dump is emitted by the bundled model session's error path in `dist/transformers.node.mjs`:

```js
logger.error("Inputs given to model:", formatted);
```

`logger.error` is gated by `if (env.logLevel <= LogLevel.ERROR)`, and the library's own comment reads *"Only suppressed when logLevel is NONE."* `LogLevel.ERROR` is `40`; `LogLevel.NONE` is `50`.

**Pre-CP SAMS set `hfEnv.logLevel = 40`** - exactly the level at which the dump fires. That is the mechanism, not an inference. The payload contains tokenized `input_ids` as a `BigInt64Array`, which is recoverable to the original plaintext through the tokenizer, so it is genuine user-content exposure.

---

## 2. Architecture

### 2.0 The boundary that governs both realm singletons (Rev 33 / DD-22)

Read this before §2.1 and §2.6. It applies to both of them, and it is stated once here rather than repeated at each.

The realm guard (§2.1) and the availability condition (§2.6) each live at a well-known `Symbol.for()` key. Both are **correctness mechanisms for accidental duplicate module resolution. Neither is a security boundary inside the realm.**

Their guarantee is a **mechanism precondition, not an intent test**: it holds while the carrier at the symbol is *behaviourally faithful to its inspected shape* - own descriptors describe the properties actually read, reads return represented values, writes produce represented effects. An ordinary value that diverges faithfully in descriptor, version, or contract shape **fails closed** before provider construction. That is the case these checks exist for, and they retire real defects in it.

A **behaviour-substituting carrier violates the precondition regardless of intent**, and is out of scope. Two reasons, and the second is the load-bearing one:

- It cannot be excluded by inspection. A Proxy around a target with genuine own writable data descriptors reports those descriptors through `getOwnPropertyDescriptor` while `[[Set]]` runs a separate trap, so no same-carrier write/read-back can bound behaviour when one handler controls both sides of it. Three successive shape checks were written and all three failed to.
- There is no capability gradient to defend. Code able to install such a carrier can already obtain the well-known guard object and drive its terminal transition, or replace realm state outright.

**So do not write a check, a test, or a sentence that claims resistance to one.** The guarded writes, retained second inspection, and observed postconditions in these modules are exact defences against *accidental divergence and ordinary mutation failure* - defence in depth - not an adversarial guarantee. Widening this needs a separately reviewed trusted-carrier/isolation design, not another read-back.

### 2.1 The realm guard (`write/embedding-process-guard.ts`)

One in-memory object owned by the JavaScript realm that loads the model, stored at `Symbol.for('dtd.sams.embedding-realm-guard.v1')` so **accidental** duplicate module resolution inside one realm cannot split it - under §2.0's carrier precondition. Its descriptor/version is deliberately distinct from CP-061's `dtd.sams.runtime-readiness.v1`; an ordinary incompatible existing value is a fail-closed generic-null condition, never replaced or merged.

State machine:

```
unconfigured -> idle -> owned(operationToken) -> idle | terminal(reason)
```

`terminal(reason)` is absorbing.

**The guard is realm-local, not process-global.** It does not coordinate another Worker, another OS process, or another realm. Do not describe it as process-global.

### 2.2 One owner at a time

Exactly one admitted factory/inference operation owns the realm. Every concurrent non-owner returns existing null/all-null **immediately** rather than queueing or joining - including a foreground query arriving behind slow background work. This is a deliberate safety-over-availability change; CP-062 adds no queue, scheduler, or priority repair.

**Admission precedes every mutating breaker query, `getPipeline()`, initialization-promise join, payload-bearing wait, factory, and `pipe(...)` call.** A busy or terminal caller must not touch `consecutiveFailures` or `disabledUntil`.

One public batch call holds **one** token across planning, every recursive max-buffer split, every sequential sub-batch promise, and final assembly. Never release and re-acquire between sub-batches; never dispatch sub-batches concurrently.

### 2.3 The classifier

WebGPU-only, finite, bounded, and safe-access. The gate is true only for a construction/warmup attempt whose `attemptedDevice === 'webgpu'`, or inference on a pipeline whose bound active device is `webgpu`. CPU/DML/CUDA/unknown context is generic **even if the text contains a signal**.

Eight literal signals in fixed order: `[Device] is lost`, `WebGPU device lost`, `DXGI_ERROR_DEVICE_HUNG`, `DXGI_ERROR_DEVICE_REMOVED`, `DXGI_ERROR_DEVICE_RESET`, `0x887A0005`, `0x887A0006`, `0x887A0007`.

Traversal is bounded: depth 0-4, 2,048 UTF-16 units per field, 8,192 aggregate, identity-tracked cycle detection, and exactly three guarded reads per node (`name`, `message`, `cause`). Never enumerate, spread, serialize, coerce, or call `String(error)`. A throwing or revoked getter makes only that field absent.

**Widening by case-folding, normalization, trimming, tokenization, or cross-field concatenation is prohibited.** Adding a signal requires evidence, a reviewed in-place CP revision, and fixtures - see the classifier-evolution procedure in CP-062 §6.8.

### 2.4 Terminal response - zero release

On the first classified WebGPU rejection: transition to `terminal(webgpu_device_lost)`, prune dead weak entries, promote every still-live concrete pipeline **plus the current operation's direct strong reference** into permanent retention, fence all metadata, reject late publication, absorb the rejection, and return null/all-null.

**SAMS calls zero `dispose()`, zero `release()`, and uses no `FinalizationRegistry`.** This is the whole point: the installed runtime can deadlock on release of a broken session. Recovery is process replacement, which an operator can actually do.

Healthy operation carries **no** guard-owned strong pipeline lifetime - `liveGenerations` holds `WeakRef`s plus allowlisted metadata only. Strong retention begins only at terminal transition.

### 2.5 The ownership watchdog

Realm ownership can become permanently unresolved in three phases, and only one had any observation point:

| Phase | Existing deadline |
|---|---|
| `factory` | none |
| `warmup` | none |
| `inference` | the existing public timeout |

Because construction is where model download and first session creation happen, the uncovered phases are not the rare ones.

There is exactly **one** guard-owned, `unref()`-ed watchdog **slot** holding at most one live handle. It is armed at token acquisition at `EMBEDDING_INIT_UNAVAILABLE_MS`, and its only reschedule is a **shortening**:

```
candidate_due = (inference timeout instant) + EMBEDDING_STALL_UNAVAILABLE_MS
effective_due = min(current_due, candidate_due)
```

Replacement happens **if and only if** `candidate_due < current_due`, and always **clear-before-set**. The slot persists; the handle object does not - `clearTimeout` then `setTimeout` necessarily yields a different handle, so **never assert `oldHandle === newHandle`**, in implementation or test. The invariant that holds is *at most one live handle at any instant*.

The callback captures exactly one value at arming: an immutable `epoch`. Every operational fact is read live. Epoch equality is checked **first**, because once a superseded callback is queued, live state is identical for the stale and current callbacks and nothing readable at call time can distinguish them.

**This is a notification deadline, not an operation deadline.** The watchdog cancels nothing, releases nothing, counts no breaker failure, and never changes what the caller receives. A factory operation still has no initialization *timeout*.

### 2.6 The availability condition (`core/embedding-health.ts`)

Realm-singleton at `Symbol.for('dtd.sams.embedding-health.v1')`. It lives in `core/` so search-result reporting can read it without importing from `write/`; the guard writes to it and there is no import cycle. **§2.0's boundary governs this singleton exactly as it governs the guard.** Availability no longer changes system-prompt text (CP-stm-079). Agents see live degradation metadata on `sams_search`, `file_search` and `session_search`; the user keeps the toast. A directory-local broker composition conflict supplies metadata without a realm mirror, health transition or toast.

The transition API owns claim atomicity:

```
enterUnavailable(reason, token?, generation?, detail?)
  -> { transition: 'entered' | 'escalated' | 'unchanged', episodeEpoch, toastClaimed }
```

State update **and** toast-claim decision happen in one synchronous operation, so two racing producers - terminal containment and a watchdog callback - cannot both claim a dispatch **while the carrier remains behaviourally faithful to its inspected shape** (§2.0). The health module invokes the registered adapter itself; **producers never dispatch and never select a payload**.

That atomicity, and the totality of both transition entry points, hold **within §2.0's carrier precondition**. What holds unconditionally is narrower and belongs to the *caller*: the guard wraps its forward into this module in its own `try/catch`, so nothing here throws into guard or containment code whatever the carrier does. Keep those two apart when you edit either side.

Closed reason set: `terminal_device_loss` (absorbing) and `ownership_stall` (clears on settlement). **No realm-lifetime latch exists** - unavailability is keyed to the current operation token and generation, so a later stall in the same process opens a new episode.

An incompatible singleton **fails plugin initialization loudly**, before provider construction. That is a broken deployment, not a degradation to report gracefully, and no toast or operational record is promised in that state. **"Incompatible" here means a *faithful* value** whose own-data-descriptor shape, version, or contract diverges from what this module requires - **not** a carrier that merely presents the right shape while behaving otherwise, which §2.0 excludes by precondition instead. That faithful-versus-behaviour-substituting contrast is the whole of the definition, and **the cause of the divergence is no part of it.** Two module copies at incompatible versions are the *usual* cause; a foreign, frozen, malformed, accessor-backed or primitive occupant is rejected identically with no duplicate resolution anywhere in the process. That is what the operator message says, and `isCompatible()` has 18 rejection sites of which only two are the descriptor and version mismatches.

**Carrier disclosure is advisory, and it is not a gate.** Validation also returns a closed observation, `'ordinary' | 'proxy_detected'`, taken with `util.types.isProxy` from the reference rather than through any trap. It rides the **existing** debug-gated `Init complete` diagnostic as `healthCarrier`: no new call site, no operational event, no always-on write, and **no rejection** - a faithful instrumentation, hot-reload, or mocking wrapper satisfies the precondition and must be allowed to start. Read the observation for exactly what it is: `proxy_detected` does not prove misbehaviour, `ordinary` does not prove future faithfulness, **diagnostics-off silence proves nothing at all**, and in-realm code able to substitute behaviour can suppress the disclosure too. It is not the scope classifier.

### 2.7 Frozen initialization order

```
(1) construct + register the toast adapter
(2) validate the health singleton
(3) construct the embedding provider
```

Any other order permits a health failure or a first transition before the adapter exists.

**Implementation note that no component can infer:** the adapter takes its client from `input.client` in `samsPlugin`, **not** from `SAMSPluginState`. That field is `null` until after `initializePlugin` returns, so sourcing it there makes the frozen order unsatisfiable.

---

## 3. Privacy contract

Embedding diagnostics may contain only closed enumerations, opaque realm-local IDs, finite model/device facts, counts, and bounded duration buckets. **Forbidden:** raw message/name/stack/cause, raw error objects or `Record<string, unknown>` spreads, input/token/tensor/vector data, filesystem paths, environment or config contents, and message fingerprints or hashes - deterministic or otherwise.

**CP-stm-106 amendment.** `R/gpu-incidents.jsonl` alone may carry absolute `at` and `bootEpochMs` for read-only OS event-log matching. It carries closed cause/phase/exit classes, bucketed durations/request counts/free memory and the in-flight request's kind, bounded item count and length class; never stderr payload. The classifier drains continuously, retains at most 256 transient carry bytes, and persists only its classes. The log rotates at 256 KiB to one `.1` file (512 KiB total). `sams_status` and the stored session-start line may carry absolute incident/retry times with the machine's UTC offset; search payloads still contain **no time value of any kind**. A vector-provenance input fingerprint is project data, not a diagnostic: it is never logged, emitted or reported (status exposes counts only).

*(Historical: this described the build before release 3.0.0. In 3.0.0, Linux defaults to the CPU model when it has no qualifying GPU record.)* GPU mode is the default on every platform; CPU-only requires an explicit computer-layer CPU setting. A GPU failure never changes mode. The broker keeps one immediate GPU replacement episode (up to three fully unwound attempts); service failure exits with `gpu_context_lost`. The election-lock holder counts that generation once and enforces 30-second, 2-minute, then repeating 10-minute waits. Reboot retries immediately. The in-process rollback provider has no CPU tail and retains its restart-required terminal state. See [GPU incident diagnosis](gpu-incident-diagnosis.md) for operator roles and evidence limits.

Two layers, deliberately separate. Conflating them is what produced a check that could not fail.

**External release evidence.** Configured-build, plugin-set/loader, dependency-lock and runtime-bundle digests are *release* evidence. Any change to them invalidates the exclusivity census and requires a new census **before the changed build is released**. None of it is bound into the runtime guard, and there is **no per-invocation integrity comparison** - Rev 25 deleted that, because no independent expected operand ever reached a running process, so both sides derived from the same live module and the check could never fail. Do not reintroduce it; §12.5 item 10 forbids the field, the setter and the reason code by name.

**Per-invocation runtime checks.** Before every factory and every warmup/scalar/batch/sub-batch `pipe(...)`:

1. verify the exact bound Transformers and directly imported `onnxruntime-node` module objects;
2. set `hf.env.logLevel = LogLevel.NONE` from that exact module instance;
3. read back `hf.env.logLevel === LogLevel.NONE`;
4. independently read back `boundOrtModule.env.logLevel === 'fatal'`;
5. on any failure, invoke no factory or pipe and account exactly one failure for the already-admitted operation.

This is module-instance-global mutation, not per-invocation isolation. The immediate checks detect pre-call drift but cannot observe a mid-operation mutator, so the guarantee rests on the full-operation exclusivity census rather than on repeated reads.

A running process also **cannot self-detect** that its resident closure has diverged from the audited census. That provenance property is owned by release discipline and re-census, not by runtime code, and is distinct from the suppression property these checks do prove.

### A runtime hazard worth knowing

`onnxruntime-common` is resident **twice** in one realm - an ESM instance and a CJS instance, with separate `env` objects and separate `Tensor` classes. `ortNode.env` is the CJS one; the ESM instance is inert for logging. Two consequences:

- do not write identity checks that assume a single ORT Common;
- any `instanceof Tensor` check crossing the ESM/CJS boundary will fail. Nothing exercises that path today, but it is a real hazard in the graph.

---

## 4. Testing this subsystem

All tests run through CP-064's supervised entrypoint: `bun run test -- <selectors>` or `bun run test`. **Raw `bun test` fails closed.** Never patch the harness under CP-062 authority.

### Broker repair outcome (CP-stm-093 A1)

The broker monitor reports `repaired` and `repair_successor_elected` only when election
actually hands off an elected successor. If the old tree was terminated (or already dead)
but election refuses or the issued spawn fails, it reports `successor_not_started` and
`repair_successor_not_started`. This still counts as entering repair, not as starting a
supervisor. The client returns `not_repaired` without polling ten seconds for an unstarted
successor; its availability reason remains the original discovery-derived reason. A later
call may use a successor another client subsequently starts. Actual issued-spawn failure
accounting, elected repair, and death-before-successor requirements are unchanged.

### Interpreter preflight (CP-stm-093 A2)

Both real client recovery roots qualify the Bun script interpreter before entering election
or repair. A proof timeout is retryable and uncounted: no generation/pair/exit-marker edit,
old-owner termination, or issued-spawn failure. The running supervisor passes its matching
executing-script receipt to the worker host, so cold and replacement workers need no
metadata-probe child. Source and real compiled Windows OpenCode are separate acceptance
arms. See [the broker launch contract](embedding-broker.md) for proof, cache and environment
boundaries. This does not supply a missing model or change device policy.

### The paired privacy oracle

Absence of a leak proves nothing unless the leak path executed. The proof is therefore **paired**:

- a **positive control** imports only the public package export, sets `ERROR`, forces the bundled catch through a narrow session-run seam, and proves the harness *sees* the dump;
- a **guarded child** drives the same seam through the SAMS provider, mutates the bound module to `ERROR` immediately beforehand, and proves the guard re-asserts `NONE` and ORT `'fatal'` and that nothing is emitted.

Measured: positive control 815 bytes carrying `Inputs given to model` plus `BigInt64Array` token IDs; guarded child **0 bytes** with the seam proven to have run.

### Capture must not be in-process

**The child never inspects its own output.** Three in-process capture instruments were built and all three returned false negatives on a live leak:

- a `console.error` hook that serialized its arguments **threw** on the BigInt tensor payload - it died on the exact object it existed to detect;
- a `process.stderr.write` hook captured **zero bytes**, because Bun's console writes to fd 2 natively and bypasses the JS property.

Capture the child's raw stdout/stderr from the parent, and have the seam report on a **different channel** (stdout) from the leak (stderr) so a clean result cannot be vacuous.

### A recurring test-instrument failure worth internalizing

Seven instrument defects arose while building this subsystem and every one was the same shape: **a text-proximity heuristic standing in for a structural claim.** Examples that actually occurred - a source scan matching a term inside the doc comment that disclaims it; a fixed-width window after `constructor(` that overshot its closing brace; a whole-file scan asserting a property that is really a claim about the diff; an assertion on a field the type does not have, which compared `undefined` and could never fail.

The durable fix is to **calibrate the instrument before trusting its result**: pass a positive case and a confusable negative through the same path and require opposite results. `tsc --noEmit` is part of that gate - Bun's runner does not typecheck, so an assertion on a non-existent field passes silently.

---

## 5. Residual limits - stated, not hidden

- **A blocked event loop defeats everything.** If native code blocks the loop, neither the watchdog, nor the transform, nor the toast can run. This is a coverage boundary, not a covered case, and no test asserts otherwise.
- **Construction rejection before a pipeline is returned** leaves SAMS with no object to register, retain, or control.
- **A weak target already collected** at terminal transition can only be recorded as no longer controllable.
- **Another Worker/process/realm bypasses terminal state**, because the guard does not coordinate them. Operator recovery must ensure the poisoned OS process is gone before replacement.
- **A behaviour-substituting carrier *inside* the realm defeats both singletons.** It is excluded by the §2.0 precondition rather than defended against, and it can falsify guard state, health state, both visibility surfaces, the claim decision, and the carrier disclosure itself. No test and no statement in this document claims otherwise; the accompanying Proxy fixtures characterize the boundary, they do not defend it.
- **`hook_enabled: false`** does not disable search metadata, toast or operational logging. Availability is not a system-instruction contribution under any hook setting.
- **`EMBEDDING_INIT_UNAVAILABLE_MS` is provisional** pending a cold-start measurement, and is labelled so wherever it appears.

## 6. Explicit broker model root (CP-stm-097 Part A)

The supervisor's existing `cacheRoot` is the actual model root **M**, containing `<model-id>/...`, not an XDG base. The worker receives required private `--models-root <absolute-path>` alongside `--profile`; it uses M for both its actual closure digests and its absolute SDK load. Broker mode is local-files-only, with remote access and SDK model-cache substitution disabled and read back before construction. Child `XDG_CACHE_HOME` is retained for compatibility, not used to reconstruct the model root. Public model ID, profile fields, prefixes, pooling, normalization, attribution, native lifecycle and failure accounting remain unchanged. The explicitly selected in-process rollback retains its existing default cache/download behavior.

*(Historical: SAMS 3.0.0 has model setup, which downloads and verifies models; see [Model setup](model-setup.md).)* This part supplies no downloader, cache migration or cleanup. Missing canonical files fail rather than falling back to a nested cache or mutable remote `main`. A WebGPU-only canonical cache remains usable on WebGPU, but a later CPU replacement needs its CPU file; without it ordinary counted start failures remain possible. Part A adds no supervisor pre-start hash and does not remove the existing synchronous host expected-profile hash.

### Canonical merge and code rollback precondition (§4.2.1)

Field this code from an unmerged named worktree. **Before changing canonical source in either direction, establish freshly that no loaded or deferred-spawn supervisor can target that checkout with old/new incompatible worker argv.** Moving the selector, Git equality, a new window, or a census of model PIDs alone does not establish this. An older healthy supervisor may be reused by new clients and later spawn the now-changed worker file.

The selector/field owner must bind actual supervisor identity/start and loaded-build evidence to its spawn-time worker-entry path, resolve canonical aliases, release older consumers, and protect the check-to-mutation interval against new canonical launches. Unknown holders/admission scope block the merge or rollback. No restart/kill authority follows from this document.

### Nested-copy reclaim is separate (§4.2.2)

Keep the nested copy untouched through implementation, tests and initial fielding. After actual A supervisor/worker/root and CPU/WebGPU/output acceptance, release old loaded **and deferred-spawn** consumers and explicitly retire/release **every designated runnable pre-A rollback/recovery build** that needs the nested layout. If one remains required, keep the duplicate. Field acceptance or closed windows alone do not release future recovery consumers; retained Git history alone does not invent one.

Check other copy/evaluation/retention/supply holds, then compare current **full SHA-256 strings and exact sizes of all five files** immediately before separately authorized disposition. Earlier equality is not a currency check. Remove only the attested duplicate model subtree and separately proved empty owned parents; stop for extra files, links, unknown ownership/readers or holds. No broad `M/sams`, `M/bun`, another model or staging cleanup. Report logical bytes separately from measured free-space change. Do not delete the live duplicate to manufacture a nondependence test: use an isolated nested-absent, network-denied fixture instead.
