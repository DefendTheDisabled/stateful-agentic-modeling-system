/**
 * CP-063 Stage A — the supervisor process entrypoint: the composition root.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 37 composition element (a), Stage-A pass 9).
 * Frozen by: §4.8 (lifecycle), §4.9 (idle shutdown), §4.11.1a (custody topology),
 * §7.2a (the Stage-A source set and its composition disposition).
 *
 * ## Why this is a module of its own — measured, not preferred
 *
 * §7.2a assigns the entrypoint to `supervisor.ts`: *"It gains the supervisor process
 * `import.meta.main` entrypoint."* **That placement was tried and it failed a landed
 * assertion**, so this file exists on the same evidentiary footing §7.2a demanded for the
 * 21st module: *"only if source demonstrates a structural need and the landed revision
 * records the resulting count."* The count is now **22**.
 *
 * The mechanism, because it is not obvious and cost a cycle to find. `worker-host.ts`
 * reaches `supervisor.ts` through `import type { WorkerHost } from './supervisor.js'`. An
 * `import type` is erased at runtime but is **still an edge the purity walker traverses**
 * (evidence §23.4). So naming `./adapter-win32.js` anywhere inside `supervisor.ts` — even
 * inside a deferred `import.meta.main` block that never executes on import — drags
 * `ffi-win32.ts` into the **WorkerHost's** closure by that back-edge and fails
 * `embedding-broker-supervisor-purity.test.ts:288`. The failure is in the *host* arm, for a
 * change made in a *different* file, which is exactly the shape of coupling that assertion
 * exists to catch.
 *
 * The architectural reading is the same one, arrived at from the other side: **a composition
 * root is a different kind of thing from the platform-neutral module it composes.**
 * `runSupervisor` already takes its platform as an interface; every test constructs its own;
 * `supervisor.ts`'s own header promises that everything in it is platform-neutral. The one
 * place that must name a concrete Win32 implementation is the process entry, and that is
 * this file. Splitting it is what the assertion was protecting, not a way around it.
 *
 * ## What this file is allowed to contain
 *
 * Argument parsing, composition, and the process's exit. **No logic.** Everything decidable
 * without a real OS lives in `supervisor.ts` as {@link parseSupervisorArguments} and
 * {@link runSupervisor}, both of which are drivable in-process. If a future change wants to
 * add a branch here, that branch belongs there instead — a composition root that acquires
 * behaviour becomes the one module no test can reach.
 */

import { EXIT_SUPERVISOR_FATAL, fatalClassLine, fatalLine } from './constants.js';
// Platform-neutral: `election.ts` reaches no FFI statically — `adapter-win32.ts` is the only
// module that imports `ffi-win32.ts`. Importing it here therefore adds nothing to this file's
// static closure that would `dlopen` on import; the deferred binding below is unaffected.
import { createCustodyElectionLock } from './election.js';
import { parseSupervisorArguments, runSupervisor } from './supervisor.js';
import { executingInterpreterProof } from './launch.js';

if (import.meta.main) {
  void (async (): Promise<void> => {
    const parsed = parseSupervisorArguments(process.argv.slice(2));
    if (!parsed.ok) {
      // **`parsed.reason` is dropped, and it is not an exception.** `parseSupervisorArguments`
      // composes `unknown argument ${flag}` and `${flag} requires a value` from `process.argv`
      // — so this line echoed the launcher's own argv, which on this process carries `R` and
      // the endpoint name. §13.1a(J) permits a content-free *directory path* in diagnostics;
      // it does not license echoing whatever was passed. `bad_argument` is the whole fact,
      // and the operator who typed the command line already holds the rest.
      //
      // The worker's symmetric site (`worker.ts`, `parseWorkerArguments`) is deliberately NOT
      // changed here: a landed B1 arm asserts its stderr contains `missing required argument`
      // (`embedding-broker-profile-route.test.ts`), so closing it is a test change as well as
      // a source change. Recorded for Rev 44 rather than done silently.
      process.stderr.write(fatalClassLine('supervisor', 'bad_argument'));
      process.exit(EXIT_SUPERVISOR_FATAL);
    }

    try {
      if (process.platform === 'linux') {
        const launch = await import('./ffi-linux-launch.js');
        if (!launch.consumeLinuxSupervisorLaunchInput()) process.exit(EXIT_SUPERVISOR_FATAL);
        const linux = await import('./adapter-linux.js');
        const custody = new linux.LinuxCustody(parsed.value.runtimeDirectory,
          parsed.value.executionProvider === 'llamacpp-cuda' ? 'llama' : 'cpu');
        const code = await runSupervisor(parsed.value, {
          custody, channel: new linux.LinuxChannel(custody, {}, '/tmp', parsed.value.endpoint),
          interpreterProof: executingInterpreterProof(import.meta.path, parsed.value.buildIdentity),
          electionLock: createCustodyElectionLock(custody),
        });
        process.exit(code);
      }
      if (process.platform !== 'win32') process.exit(EXIT_SUPERVISOR_FATAL);
      // **A string-literal DYNAMIC import, and both halves matter.**
      //
      // *Dynamic*: `adapter-win32.js` reaches `ffi-win32.ts`, which `dlopen`s kernel32 at
      // module scope. A static import would load FFI merely by importing this file, and
      // would throw at import time on a non-Windows host. Inside this block it loads only
      // when this file IS the process — the one situation where the binding is wanted.
      // `worker.ts` uses exactly this pattern for its governed resolver.
      //
      // *String literal*: the purity walker resolves specifiers statically and treats a
      // computed one as **unresolvable**, which is a hard failure rather than a silent skip.
      // So this edge stays visible to the closure walk. The point is to defer the `dlopen`,
      // never to escape the audit.
      const win32 = await import('./adapter-win32.js');
      // **One backend instance, named so both consumers get the same one.** The election lease
      // is derived from `R` by the backend (since Stage B, `resolveSingletonNames`: a
      // `Global\<base>-<SID>-election` mutex, or Stage A's `Local\<base>-election` on a
      // diagnosed fallback), so two backends
      // would still name one mutex — but the custody handle set would be split across two
      // objects for no reason, and a future backend holding per-instance state would fork
      // silently. This is composition, not the logic this file forbids.
      const custody = win32.createWindowsCustodyBackend();
      const code = await runSupervisor(parsed.value, {
        custody,
        channel: win32.createWindowsChannelAdapter(),
        interpreterProof: executingInterpreterProof(import.meta.path, parsed.value.buildIdentity),
        // §4.9 / §4.11.5's teardown compare-and-remove runs under this lease.
        electionLock: createCustodyElectionLock(custody),
      });
      process.exit(code);
    } catch (error) {
      // Diagnostics go to stderr. This process's stdout is not a protocol channel — unlike
      // the worker's — and it stays quiet regardless.
      //
      // **It is NOT inherited by whoever spawned it**, which this comment used to claim.
      // §4.11.1a step 8 spawns the supervisor with `bInheritHandles = 0` and a zeroed
      // `STARTUPINFOW`, so a spawned supervisor inherits no stdio at all and this write
      // reaches nothing (evidence §29.9 item 17). Stderr is still the right destination —
      // it is where an in-process or manually launched supervisor is observable — but the
      // production observable surface is the client's availability events, the `R` records,
      // custody membership and the vector, not this line.
      //
      // **A class, never `String(error)` (§13.5.1).** Nothing on this path marks its
      // exceptions today — `runSupervisor`, the `adapter-win32` import and the backend
      // constructor all throw unmarked — so in practice this emits `unknown`. That is
      // deliberate and is stated rather than papered over: the deliverable here is the
      // bounded output, and the diagnosis belongs in `diagnostics.ts`'s file under `R`
      // (§4.8 item 10, §7.2b). **That file now exists** (nested `e88bdbc`) and carries
      // `lastWorkerExitClass`, `lastAvailabilityReason` and a 16-entry event ring, so the
      // diagnosis has a home; what remains is that nothing on *this* path marks its
      // exceptions, which is why `unknown` is still what an operator sees here. Marking
      // sites in `supervisor.ts` would put classification logic in a composition root this
      // file forbids, so the marking belongs at the throw sites. Rev 44.
      process.stderr.write(fatalLine('supervisor', error));
      process.exit(EXIT_SUPERVISOR_FATAL);
    }
  })();
}
