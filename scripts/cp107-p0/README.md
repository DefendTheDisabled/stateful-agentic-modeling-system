# CP-107 P0 native/runtime and packet spike
Author: Partner-GPT 2026-10-25T04:25-05:00

This is an isolated feasibility instrument, **not the SAMS v2 port**. It imports
the real baseline SAMS graph but never calls its v1 initializer, installer or
shutdown function. Its sole tool echoes synthetic markers. No live home,
credentials, production database, model weights or `.env` file are inputs.

## Inputs and execution

- SAMS base: `a9867a62e4fa8f630eb769c26ff8e37be7eead18`.
- Own v2 runner: `f4570e46c9ea5344c3cfab5b2e9df99a6180afd6`.
- Bun: `C:\ai-work\testing\runtime\bun-1.4.2\bun.exe`, version 1.4.2,
  SHA-256 `15277C59CCD6C6C20F8DC9716C2B59C1776320D606B6A8658F70BE8799519CA4`.
- Work in the explicitly named `cp107-p0-spike` linked checkouts, never in a
  canonical, field, integration, run or other actor's checkout.
- Acquire and actually assess the ISC `host-heavy-work` board before an install
  or walk. An asynchronous ready-only claim is not an active process, but a lower
  unresolved claim still requires its release or explicit compatibility.

From this SAMS checkout, after admission, run the PowerShell installer with a
fresh label and a durable receipt directory:

```powershell
& .\scripts\cp107-p0\Install-Owned.ps1 -Label install2 -OutDir <receipts>\install2
```

The environment is rebuilt from empty; HOME/XDG/TEMP are private. Only the
package-manager-owned development cache is shared. Installs use the frozen
lockfile and copyfile backend; standalone SAMS explicitly uses the hoisted
layout, and the v2 workspace skips its project lifecycle scripts. Keep `install`
before `--cwd=<path>`: a first attempt with global `--cwd` before the verb was
interpreted as a script invocation, not an install. That failure establishes
nothing about native runtime compatibility.

For an independently admitted walk, use the pinned Bun with `--no-env-file
--no-install`, passing these four positional arguments to `walk.ts`:

1. own SAMS checkout;
2. own v2 checkout;
3. a **new** `C:\ai-work\testing\_test-runs\cp107p0-<label>` root;
4. durable receipt directory.

The walk reserves loopback ports 47764/47765 by a bind preflight, refuses an
existing root, creates an ownership marker, and runs one `serve --service` plus
the supplied fake provider. It constructs minimal config rather than copying a
live config. The native built-in OpenAI-compatible provider avoids a dynamic npm
installation. The loopback service password is generated, never put in receipts,
and remains only in the disposable scratch service config.

## What it tests

- `packet/src/cp107-spike/native.ts`: real `openInternal`/`loadExtensions`, FTS5 exact
  token plus confusable distractor, vec0 insert/KNN, and a separate connection
  whose extension filename is deliberately invalid. It imports transformers and
  runs a generated ONNX Identity graph (`7 → 7`) on CPU without downloading or
  loading a trained model. It does **not** test embeddings, GPU inference,
  tokenizer/pipeline behavior or the broker's executable launch/teardown.
- These three probe modules are templates under this script directory, copied
  into the generated packet's `src/cp107-spike`. Baseline `src/` remains byte-for-
  byte untouched, and the standalone SAMS typecheck is not made to resolve a v2
  host-only module. Runtime execution of the materialized probe is its check;
  the unchanged baseline source has a separate ordinary typecheck.
- `materialize.ts`: ordinary copied `src` + installed `node_modules` + root
  `server.ts`, **no root package.json or tsconfig**. No links are constructed;
  source links are refused, and `.env*` names are skipped and recorded without
  reading them. The walk independently inspects Windows reparse attributes.
- Two packet copies live beneath separate project directories. The source module
  increments one process-wide `Symbol.for` registry and logs module evaluation,
  setup and awaited cleanup. Touching only A's shim must produce a **new module
  evaluation**, not just a fallback reactivation, and leave B intact.
- One direct Zod tool with `options.codemode:false` is called via `ACF-CALL`.
  Its text `content` must reach the next captured model request. Removing the
  option must remove that direct definition and expose the `execute` catalog.
- Strict and passthrough calls carry a misspelled `markre` root key. The expected
  strict result is a **silent drop by Core repair before Zod validation**, not a
  Zod refusal. Compare the raw receipt `args` with actual `execute.input`;
  passthrough should preserve it for the probe's `UNKNOWN_PARAMETER` refusal.
- `track.ts` invokes the host's own `prepareSource` without evaluating SAMS and
  records its tracked closure. `bundle.ts` builds the actual v1 graph and a
  resource-observation wrapper with sqlite-vec/transformers/ONNX external; it
  calls the unchanged prompt/template resolvers, without fixing product paths.

## Reading evidence and cleanup

`completed:true` says only that execution reached the end. Assess native receipts,
all Q3 booleans, tool positive/control evidence and helper exits separately. A
module evaluation can precede old-activation cleanup; setup must follow cleanup.
The setup timer excludes import/source-preparation time, while location time
includes them. Packet copy timers also include an inventory pass. These are
approximate ordinary-use costs, **not quiet timing acceptance tests**.

SQLite unloads its extension after connection close, so a missing `vec0.dll` in
the final module census does not undo successful vec0 queries. Windows can load
two ONNX binding modules while reusing the first runtime DLL; report the paths
rather than infer per-copy DLL isolation.

The walk saves small extracted request fields, their raw-body hashes, trace
events and logs, then stops only its recorded child PIDs after command/start
identity checks. It never stops an incumbent or kills by process name. Hard
process shutdown is not plugin-cleanup evidence. Retain scratch roots until the
receipts and survivor checks are verified, then remove only the exact roots
whose markers name this task. Both source checkouts/branch remain review assets
unless separately dispositioned. Never commit a generated scratch home or its
service password. The final relay report is the decision product; this README
does not assert that any runtime check has passed.
