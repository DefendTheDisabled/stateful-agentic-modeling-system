/**
 * Tests — CP-063 §9.1 items 7 (supervisor purity) and 21 (client purity).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35/36 dispositions, Stage-A pass 4).
 *
 * §9.1 item 7: *"A static import test **plus** a runtime module census prove the supervisor
 * imports no `write/embedding.ts`, Transformers, ORT, or model code. The worker is exempt by
 * role: it is the model owner, not the supervisor."*
 *
 * §9.1 item 21: *"Assert by static import test plus runtime module census that the client
 * path — `client.ts`, `provider.ts`, `execution-profile.ts`, `availability.ts` and transitive
 * imports — loads no `write/embedding.ts`, Transformers, ORT, or model code and acquires no
 * realm guard. The worker is explicitly outside this population."*
 *
 * ## Both halves are required, and they fail differently
 *
 * The **static** half sees code that is never executed — a branch, a platform-specific
 * adapter, a path this host never takes — and so covers what a runtime census structurally
 * cannot. The **runtime** half sees what actually got loaded, including anything a static
 * pass mis-resolves, and is immune to the resolver being wrong. Neither subsumes the other,
 * which is why the CP names both rather than either.
 *
 * ## Why this property is worth a test at all
 *
 * §4.10 requires a still-healthy supervisor to terminate a wedged worker's whole tree and
 * spawn a replacement. A supervisor that had loaded ORT into its own address space could be
 * wedged by the same native call it must survive. The purity split is what makes the remedy
 * reachable; it is an architectural invariant, not hygiene.
 *
 * ## Every check here carries a confusable negative
 *
 * A green import scan is exactly the shape that says nothing about whether it discriminates
 * (evidence §16.8). Each assertion below is paired with a **seeded** run through the
 * identical code path — the real module graph with one file's bytes altered — that must
 * FAIL. The seed is applied through an injected reader, so no repository file is modified.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/static/embedding-broker-supervisor-purity.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BROKER = join(PACKAGE_ROOT, 'src', 'embedding', 'broker');

/** POSIX-style, package-relative. Evidence discipline: no absolute path is ever asserted. */
function rel(absolute: string): string {
  return relative(PACKAGE_ROOT, absolute).split(sep).join('/');
}

/* ------------------------------------------------------------------------- */
/* The populations the CP names                                               */
/* ------------------------------------------------------------------------- */

/** §9.1 item 7 — the supervisor root. */
const SUPERVISOR_ROOTS = [join(BROKER, 'supervisor.ts')] as const;

/**
 * §9.1 item 7, the pass-8 addition — the production `WorkerHost`.
 *
 * **Named as its own root rather than left to arrive transitively, and the distinction
 * matters.** `worker-host.ts` is the module that spawns and owns the worker process, so it
 * is the one place in the supervisor's population where reaching for model code would look
 * locally reasonable — it already knows the worker's entry path and its READY facts. It is
 * asserted here on its own so the property holds from the moment the file exists, rather
 * than from the moment `supervisor.ts` happens to import it: a root that only mattered once
 * some other file referenced it would be a purity claim with a gap exactly where a refactor
 * puts it.
 *
 * The structural reason it stays pure is that it spawns a **process** rather than importing
 * a provider, and takes its `CustodyBackend` as an interface — so neither the model stack
 * nor the FFI binding is in its closure.
 */
const HOST_ROOTS = [join(BROKER, 'worker-host.ts')] as const;

/**
 * §9.1 item 7, the pass-9 addition — the supervisor **process** entry.
 *
 * **This root exists because the pass-9 module split displaced the coverage of the one
 * above.** Item 7's claim is about the supervisor *process*; until pass 9 that process was
 * `supervisor.ts`, so rooting the walk there measured exactly the claim. The entrypoint now
 * lives in `supervisor-main.ts` — forced there because naming `adapter-win32.js` inside
 * `supervisor.ts` reached the WorkerHost's closure through `worker-host.ts`'s
 * `import type` back-edge and failed the host arm below.
 *
 * Without this root the split would have left a hole precisely where a reader would not look
 * for one: a model import added to the entry module would keep `SUPERVISOR_ROOTS` green
 * while the property item 7 actually asserts became false. The population must follow the
 * process, not the filename it used to have.
 *
 * This closure legitimately contains `adapter-win32.ts` and `ffi-win32.ts` — the composition
 * root is the one place that names a concrete platform — so it is asserted against the
 * model-code predicate only, never against the binding-module exclusions the host arm uses.
 */
const ENTRY_ROOTS = [join(BROKER, 'supervisor-main.ts')] as const;

/** §9.1 item 21 — the client path, exactly as the CP enumerates it. */
const CLIENT_ROOTS = [
  join(BROKER, 'client.ts'),
  join(BROKER, 'provider.ts'),
  join(BROKER, 'execution-profile.ts'),
  join(BROKER, 'availability.ts'),
] as const;

/**
 * Forbidden **package** specifiers. `onnxruntime-*` is matched by prefix so a future
 * `onnxruntime-web` or `onnxruntime-genai` is caught without an edit here, while
 * `onnxruntime-node-shim` — a different package sharing the prefix — is not (the
 * discrimination is calibrated below).
 */
const FORBIDDEN_PACKAGES = ['@huggingface/transformers'] as const;
const FORBIDDEN_PACKAGE_PREFIXES = ['onnxruntime-'] as const;

/**
 * Forbidden **source files**, package-relative.
 *
 * `worker.ts` is here because it statically imports CP-062's `embedding-health.ts` and
 * `embedding-process-guard.ts` and dynamically resolves `write/embedding.ts`; a supervisor
 * or client that imported it would inherit that closure and fail both items. This is why
 * `recoverRequestId` lives in `protocol.ts` rather than in `worker.ts` (evidence §17.5).
 */
const FORBIDDEN_SOURCES = [
  'src/write/embedding.ts',
  'src/embedding/broker/worker.ts',
] as const;

/** §9.1 item 21's *"acquires no realm guard"* clause. */
const GUARD_SOURCE = 'src/write/embedding-process-guard.ts';
const GUARD_FACTORY = 'getEmbeddingRealmGuard';

/** §7.2a / §9.1 item 20's *"imports no CP-062 health singleton"* clause. */
const HEALTH_SOURCE = 'src/core/embedding-health.ts';

function isForbiddenPackage(specifier: string): boolean {
  if ((FORBIDDEN_PACKAGES as readonly string[]).some(
    (p) => specifier === p || specifier.startsWith(`${p}/`))) return true;
  return FORBIDDEN_PACKAGE_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}

/* ------------------------------------------------------------------------- */
/* The static closure walker                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Every module-specifier node this source resolves, via the TypeScript AST.
 *
 * The same construction `tests/static/embedding-module-ownership.test.ts` uses, and for the
 * same reason its AUDIT R-07 note gives: a regex cannot *see* a computed or interpolated
 * specifier, so it fails silently on exactly the construct that could introduce the module
 * this census exists to exclude. An AST cannot resolve those either — nothing static can —
 * but it can detect their presence, which {@link Closure.unresolvable} turns into a hard
 * failure rather than an invisible gap.
 */
function specifierNodes(code: string, followDynamic = true): ts.Node[] {
  const file = ts.createSourceFile('purity.ts', code, ts.ScriptTarget.Latest, true);
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      nodes.push(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const cjsRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (followDynamic && (dynamicImport || cjsRequire) && node.arguments.length > 0) {
        nodes.push(node.arguments[0]!);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return nodes;
}

export interface Closure {
  /** Package-relative `.ts` paths reached, including the roots. */
  readonly files: string[];
  /** Bare package specifiers reached (not traversed further). */
  readonly packages: string[];
  /** Specifier expressions no static pass can resolve. Non-empty is a hard failure. */
  readonly unresolvable: string[];
}

type SourceReader = (absolutePath: string) => string;

const readFromDisk: SourceReader = (p) => readFileSync(p, 'utf8');

/**
 * Transitive static import closure from `roots`.
 *
 * Relative specifiers are resolved with the `.js` → `.ts` mapping the source tree uses;
 * `node:` builtins are ignored; bare specifiers are **recorded and not traversed**, because
 * a package's own internals are outside SAMS's authorship and the property under test is
 * whether SAMS reaches the package at all.
 *
 * `read` is injected solely so a seeded control can alter one file's bytes and take the
 * identical path. Nothing on disk is modified.
 */
export interface ClosureOptions {
  /**
   * Follow `import()` / `require()` edges as well as static ones. **Default `true`** — the
   * behaviour every arm written before pass 10 relied on, preserved so this option cannot
   * silently narrow an existing population.
   *
   * `false` gives the **load-time** closure: what a process pays merely for importing the
   * roots. That distinction is the whole of item 21's client claim after §4.3's auto-start
   * landed — `client.ts` names `./adapter-win32.js`, which `dlopen`s kernel32 at module
   * scope, and the property that keeps an ordinary connect FFI-free is that the specifier is
   * reached only from inside a dynamic import. A single-mode walker cannot express that: it
   * either misses the edge entirely or cannot distinguish it from a static one.
   */
  readonly followDynamic?: boolean;
}

export function computeClosure(
  roots: readonly string[],
  read: SourceReader = readFromDisk,
  options: ClosureOptions = {},
): Closure {
  const followDynamic = options.followDynamic ?? true;
  const files = new Set<string>();
  const packages = new Set<string>();
  const unresolvable: string[] = [];
  const queue = [...roots];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (files.has(current)) continue;
    files.add(current);

    const source = read(current);
    for (const node of specifierNodes(source, followDynamic)) {
      if (!ts.isStringLiteralLike(node)) {
        unresolvable.push(`${rel(current)}: ${node.getText()}`);
        continue;
      }
      const specifier = node.text;
      if (specifier.startsWith('node:') || specifier.startsWith('bun:')) continue;
      if (!specifier.startsWith('.')) { packages.add(specifier); continue; }

      const target = resolve(dirname(current), specifier).replace(/\.js$/u, '.ts');
      // A relative specifier that does not resolve to a real file is itself a gap: it would
      // silently prune a whole subtree from the closure. Recorded rather than skipped —
      // §16.7's rule that a check which never ran is not a negative result.
      if (!existsSync(target)) { unresolvable.push(`${rel(current)}: unresolved ${specifier}`); continue; }
      queue.push(target);
    }
  }

  return { files: [...files].map(rel).sort(), packages: [...packages].sort(), unresolvable };
}

/** Every forbidden thing this closure reaches. Empty means the population is pure. */
function violations(closure: Closure): string[] {
  const found: string[] = [];
  for (const file of closure.files) {
    if ((FORBIDDEN_SOURCES as readonly string[]).includes(file)) found.push(`source:${file}`);
    if (file === GUARD_SOURCE) found.push(`guard:${file}`);
  }
  for (const specifier of closure.packages) {
    if (isForbiddenPackage(specifier)) found.push(`package:${specifier}`);
  }
  return found.sort();
}

/* ------------------------------------------------------------------------- */
/* Static half                                                                */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 items 7/21 — static import closure', () => {
  test('the walker discriminates: depth, mention-versus-use, and prefix over-reach', () => {
    // CALIBRATION, before any result from this instrument is believed. A synthetic graph
    // three modules deep, so a walker that only inspected its roots would report clean.
    const dir = createIsolatedTestDir('purity-calib-');
    writeFileSync(join(dir, 'root.ts'), "import './mid.js';\n");
    writeFileSync(join(dir, 'mid.ts'), "import './leaf.js';\n");
    writeFileSync(join(dir, 'leaf.ts'), "import 'onnxruntime-node';\n");
    const dirty = computeClosure([join(dir, 'root.ts')]);
    expect(dirty.files).toHaveLength(3);
    expect(violations(dirty)).toEqual(['package:onnxruntime-node']);

    // Confusable negative on the same graph: the leaf MENTIONS the package in a comment and
    // in a string that is not a specifier. A text scan would report a violation; this must not.
    writeFileSync(join(dir, 'leaf.ts'),
      "// never import 'onnxruntime-node' here\nexport const note = '@huggingface/transformers';\n");
    const clean = computeClosure([join(dir, 'root.ts')]);
    expect(clean.files).toHaveLength(3);
    expect(violations(clean)).toEqual([]);

    // A computed specifier is unanalyzable and must fail closed rather than vanish.
    writeFileSync(join(dir, 'leaf.ts'), 'const n = "x"; await import(n);\n');
    expect(computeClosure([join(dir, 'root.ts')]).unresolvable.length).toBeGreaterThan(0);

    // Prefix matching must not over-reach onto a different package.
    expect(isForbiddenPackage('onnxruntime-node')).toBe(true);
    expect(isForbiddenPackage('onnxruntime-web')).toBe(true);
    expect(isForbiddenPackage('@huggingface/transformers/src/models.js')).toBe(true);
    expect(isForbiddenPackage('@huggingface/transformers-extra')).toBe(false);
    expect(isForbiddenPackage('./onnxruntime-notes.js')).toBe(false);
  });

  test('every named root exists — the population is not silently narrowed', () => {
    // A missing root would make the closure smaller and the assertions easier, which is the
    // shape of a check that passes for the wrong reason.
    for (const root of [...SUPERVISOR_ROOTS, ...ENTRY_ROOTS, ...HOST_ROOTS, ...CLIENT_ROOTS]) {
      expect({ root: rel(root), exists: existsSync(root) }).toEqual({ root: rel(root), exists: true });
    }
  });

  test('item 7 — the production WorkerHost closure reaches no model code', () => {
    const closure = computeClosure(HOST_ROOTS);
    expect(closure.unresolvable).toEqual([]);
    expect(closure.files.length).toBeGreaterThan(5);
    expect(violations(closure)).toEqual([]);

    // The decisive structural fact, asserted rather than left implicit: the host owns the
    // worker PROCESS and must never reach the worker MODULE. Importing `worker.ts` — even
    // for its `WorkerReadyFrame` type — would pull CP-062's health carrier and the realm
    // guard into the supervisor's population, which is why this file redeclares that frame's
    // shape locally and validates the wire instead.
    expect(closure.files).not.toContain('src/embedding/broker/worker.ts');

    // It must also stay off the binding module, or `supervisor.ts` acquires FFI at import
    // time the moment it imports the host — which would break every non-Windows import and
    // couple every supervisor test to `dlopen`.
    expect(closure.files).not.toContain('src/embedding/broker/ffi-win32.ts');
    expect(closure.files).not.toContain('src/embedding/broker/adapter-win32.ts');
  });

  test('SEEDED CONTROL — a forbidden import in the WorkerHost fails item 7', () => {
    // The confusable negative for the arm above: same walker, same real graph, one file's
    // bytes altered through the injected reader. Without this, a green host closure is
    // indistinguishable from a walker that never looked at the file.
    const seed = (target: string, line: string): SourceReader => (p) =>
      rel(p) === target ? `${line}\n${readFileSync(p, 'utf8')}` : readFileSync(p, 'utf8');

    const seeded = computeClosure(HOST_ROOTS,
      seed('src/embedding/broker/worker-host.ts', "import 'onnxruntime-node';"));
    expect(violations(seeded)).toEqual(['package:onnxruntime-node']);

    // …and the source-file form, which no package check would catch: reaching `worker.ts`
    // drags the realm guard in with it.
    const viaWorker = computeClosure(HOST_ROOTS,
      seed('src/embedding/broker/worker-host.ts', "import './worker.js';"));
    expect(viaWorker.files).toContain('src/embedding/broker/worker.ts');
    expect(violations(viaWorker)).toContain(`guard:${GUARD_SOURCE}`);
  });

  test('item 7 — the supervisor closure reaches no model code', () => {
    const closure = computeClosure(SUPERVISOR_ROOTS);
    expect(closure.unresolvable).toEqual([]);
    // Non-vacuity: the walk must actually traverse, or an empty closure satisfies everything.
    expect(closure.files.length).toBeGreaterThan(5);
    expect(violations(closure)).toEqual([]);

    // The pass-9 split's own invariant, asserted from this side too: `supervisor.ts` must
    // NOT name the binding module. Losing this is what re-breaks the host arm below, and it
    // would break it in a *different file* from the edit that caused it — so it is worth one
    // line here, where the cause is.
    expect(closure.files).not.toContain('src/embedding/broker/adapter-win32.ts');
  });

  test('item 7 — the supervisor PROCESS ENTRY reaches no model code', () => {
    const closure = computeClosure(ENTRY_ROOTS);
    expect(closure.unresolvable).toEqual([]);
    expect(violations(closure)).toEqual([]);

    // **The load-bearing assertion of this arm, and it is a POSITIVE one.**
    //
    // Everything above is an absence, and an absence proves nothing unless the walker
    // demonstrably looked. This entry's only edge to the adapter is a *dynamic*
    // `await import('./adapter-win32.js')` inside `import.meta.main`. If `specifierNodes`
    // ever stopped following `ImportKeyword` call expressions, this closure would collapse
    // to two files, `violations()` would be trivially empty, and the arm would go green
    // while establishing nothing about the file it names — an assertion whose passing is not
    // evidence of the property it asserts.
    //
    // Requiring the adapter to be PRESENT is what makes the absences above mean something.
    expect(closure.files).toContain('src/embedding/broker/adapter-win32.ts');
    expect(closure.files).toContain('src/embedding/broker/ffi-win32.ts');
    // …and the composition it actually roots, so a stubbed-out entry cannot pass either.
    expect(closure.files).toContain('src/embedding/broker/supervisor.ts');
  });

  test('item 21 — the client path closure reaches no model code and no realm guard', () => {
    const closure = computeClosure(CLIENT_ROOTS);
    expect(closure.unresolvable).toEqual([]);
    expect(closure.files.length).toBeGreaterThan(5);
    expect(violations(closure)).toEqual([]);

    // The guard is forbidden by module AND by symbol: a future re-export could reach the
    // factory without naming the guard module in an import this walker resolves.
    const factoryMentions = closure.files.filter(
      (f) => readFileSync(join(PACKAGE_ROOT, f), 'utf8').includes(GUARD_FACTORY));
    expect(factoryMentions).toEqual([]);
  });

  /**
   * CALIBRATION for the static-only mode, before either half of the arm below is believed.
   *
   * `followDynamic: false` must actually change the walk, and the cleanest place to show it
   * is `ENTRY_ROOTS`, whose *only* edge to the binding is a dynamic import. If the flag were
   * ignored, this closure would still contain the adapter and the "absent from the static
   * closure" half of the client arm would be asserting nothing about dynamism at all — it
   * would pass, or fail, for reasons unrelated to the property it names.
   *
   * The second pair is the confusable negative: the same roots under the same walker with the
   * flag on must CONTAIN what the flag off excludes. One assertion without the other is
   * satisfied by a walker that returns an empty closure.
   */
  test('CALIBRATION — followDynamic discriminates static edges from dynamic ones', () => {
    const staticOnly = computeClosure(ENTRY_ROOTS, readFromDisk, { followDynamic: false });
    expect(staticOnly.files).not.toContain('src/embedding/broker/adapter-win32.ts');
    expect(staticOnly.files).not.toContain('src/embedding/broker/ffi-win32.ts');
    // …and it still walks ORDINARY edges, or its silence above would just be a broken walker.
    expect(staticOnly.files).toContain('src/embedding/broker/supervisor.ts');

    const withDynamic = computeClosure(ENTRY_ROOTS);
    expect(withDynamic.files).toContain('src/embedding/broker/adapter-win32.ts');
    expect(withDynamic.files).toContain('src/embedding/broker/ffi-win32.ts');
  });

  /**
   * §9.1 item 21, the half §4.3's auto-start created — **both directions, deliberately.**
   *
   * *"the client path … loads no `write/embedding.ts`, Transformers, ORT, or model code"* is
   * about what a client **loads**. `client.ts` now names `./election.js` and
   * `./adapter-win32.js`, and the latter `dlopen`s kernel32 at module scope, so the claim
   * that an ordinary connect is FFI-free rests entirely on those specifiers being reachable
   * only from inside a dynamic import.
   *
   * - **Absence, in the load-time closure:** neither binding module is reachable statically,
   *   so importing `client.ts` costs no `dlopen` and does not throw off Windows.
   * - **Presence, in the full closure:** the election path really does reach them. This is
   *   the positive assertion, and it is what stops the first half passing vacuously — a
   *   walker that stopped following `ImportKeyword`, or a `runElection` that quietly lost its
   *   import, would leave the absence arm green while the property became meaningless.
   *
   * The model-code predicate is asserted on **both** closures. `violations()` is orthogonal
   * to this split — the binding modules are not forbidden, only statically-unreachable — and
   * a client that reached ORT through its election path would be a real item-21 failure that
   * the static half alone could not see.
   */
  test('item 21 — the custody binding is DYNAMIC-only on the client path', () => {
    const loadTime = computeClosure(CLIENT_ROOTS, readFromDisk, { followDynamic: false });
    expect(loadTime.unresolvable).toEqual([]);
    expect(violations(loadTime)).toEqual([]);
    expect(loadTime.files).not.toContain('src/embedding/broker/adapter-win32.ts');
    expect(loadTime.files).not.toContain('src/embedding/broker/ffi-win32.ts');
    // `election.ts` is excluded too — deliberately, and it is why `AutoStartOutcome` is
    // declared in `client.ts` rather than imported: an `import type` is erased at runtime but
    // is still an edge this walker traverses (evidence §23.4), so a type-only import would
    // pull `election.ts`, `supervisor.ts`, `launch.ts` and `worker-host.ts` in here.
    expect(loadTime.files).not.toContain('src/embedding/broker/election.ts');
    // The walk is not trivially empty: the client's ordinary static graph is present.
    expect(loadTime.files).toContain('src/embedding/broker/discovery.ts');
    expect(loadTime.files).toContain('src/embedding/broker/protocol.ts');

    const full = computeClosure(CLIENT_ROOTS);
    expect(full.unresolvable).toEqual([]);
    expect(violations(full)).toEqual([]);
    expect(full.files).toContain('src/embedding/broker/election.ts');
    expect(full.files).toContain('src/embedding/broker/adapter-win32.ts');
    expect(full.files).toContain('src/embedding/broker/ffi-win32.ts');
  });

  test('SEEDED CONTROL — a STATIC binding import on the client path fails the load-time half', () => {
    // The confusable negative for the arm above: the same walker, the same roots, one file's
    // bytes altered so the specifier that is legitimately dynamic becomes static. If this did
    // not fail, "absent from the load-time closure" would be a property of the walker rather
    // than of `client.ts`.
    const seed = (target: string, line: string): SourceReader => (p) =>
      rel(p) === target ? `${line}\n${readFileSync(p, 'utf8')}` : readFileSync(p, 'utf8');

    const seeded = computeClosure(
      CLIENT_ROOTS,
      seed('src/embedding/broker/client.ts', "import './adapter-win32.js';"),
      { followDynamic: false },
    );
    expect(seeded.files).toContain('src/embedding/broker/adapter-win32.ts');
    expect(seeded.files).toContain('src/embedding/broker/ffi-win32.ts');

    // And the opposite seeding — the election path losing its import — must break the
    // PRESENCE half, or that assertion would be satisfied by any client at all.
    const stripped: SourceReader = (p) => (rel(p) === 'src/embedding/broker/client.ts'
      ? readFileSync(p, 'utf8').replace(/import\('\.\/adapter-win32\.js'\)/gu, 'null')
      : readFileSync(p, 'utf8'));
    const withoutEdge = computeClosure(CLIENT_ROOTS, stripped);
    expect(withoutEdge.files).not.toContain('src/embedding/broker/adapter-win32.ts');
  });

  /**
   * **This assertion is REVERSED at Stage B, deliberately, and that is the finding.**
   *
   * Stage A asserted the opposite — §7.2a / §9.1 item 20: *"It imports no CP-062 health
   * singleton"* — and the enforcement was that `availability.ts` imported nothing but a type.
   * CP-063 Rev 43 §7.2b retires exactly that clause for B3, whose authorized row for this file
   * is *"Bridge the complete broker-private reason vocabulary into B3's one live realm
   * condition."* That condition **is** the health singleton, so reaching it is now the
   * property, and the old assertion is updated rather than deleted so the change is visible.
   *
   * What did NOT change is what item 21 actually protects, and it is asserted here in both
   * directions: the bridge must reach the health module and must still reach no model code,
   * no `worker.ts`, and no realm guard — by module AND by symbol, since a re-export could
   * reach `getEmbeddingRealmGuard` without naming its module in a resolvable specifier.
   */
  test('B3 — availability.ts reaches the health singleton, and still no model code or guard', () => {
    const closure = computeClosure([join(BROKER, 'availability.ts')]);

    // The bridge exists. Without this, every assertion below is satisfied by a file that
    // simply does not bridge — which is precisely the Stage-A state B3 replaced.
    expect(closure.files).toContain(HEALTH_SOURCE);

    // The surviving prohibitions, unchanged.
    expect(closure.unresolvable).toEqual([]);
    expect(violations(closure)).toEqual([]);
    const factoryMentions = closure.files.filter(
      (f) => readFileSync(join(PACKAGE_ROOT, f), 'utf8').includes(GUARD_FACTORY));
    expect(factoryMentions).toEqual([]);
  });

  test('SEEDED CONTROL — the B3 bridge does not license model code into the client path', () => {
    // The confusable negative for the arm above. Reaching `embedding-health.ts` is now
    // permitted, so the risk is that `violations()` has quietly stopped discriminating on this
    // closure — a walker that returned nothing would satisfy both the "no model code" and "no
    // guard" halves while the bridge smuggled in ORT. Seed one forbidden import into the file
    // the bridge legitimately reaches and require it to be caught THERE, not merely at a root.
    const seed = (target: string, line: string): SourceReader => (p) =>
      rel(p) === target ? `${line}\n${readFileSync(p, 'utf8')}` : readFileSync(p, 'utf8');

    const seeded = computeClosure(
      [join(BROKER, 'availability.ts')],
      seed(HEALTH_SOURCE, "import '@huggingface/transformers';"),
    );
    expect(seeded.files).toContain(HEALTH_SOURCE);
    expect(violations(seeded).length).toBeGreaterThan(0);
  });

  test('SEEDED CONTROL — one forbidden import in a real module fails both populations', () => {
    // The confusable negative that matters: the REAL graph, the IDENTICAL walker, one file's
    // bytes altered through the injected reader. Nothing on disk changes.
    const seed = (target: string, line: string): SourceReader => (p) =>
      rel(p) === target ? `${line}\n${readFileSync(p, 'utf8')}` : readFileSync(p, 'utf8');

    // (a) at a ROOT.
    const atRoot = computeClosure(SUPERVISOR_ROOTS,
      seed('src/embedding/broker/supervisor.ts', "import '@huggingface/transformers';"));
    expect(violations(atRoot)).toEqual(['package:@huggingface/transformers']);

    // (b) TRANSITIVELY, three hops from the client roots — this is what proves the walk
    // reaches depth on the real graph rather than only on the synthetic one.
    const atDepth = computeClosure(CLIENT_ROOTS,
      seed('src/embedding/broker/protocol.ts', "import 'onnxruntime-node';"));
    expect(violations(atDepth)).toEqual(['package:onnxruntime-node']);

    // (c) the SOURCE-file form, which no package check would catch.
    const viaWorker = computeClosure(CLIENT_ROOTS,
      seed('src/embedding/broker/client.ts', "import './worker.js';"));
    expect(viaWorker.files).toContain('src/embedding/broker/worker.ts');
    expect(violations(viaWorker)).toContain('source:src/embedding/broker/worker.ts');
    // …and importing the worker drags the realm guard in with it, which is the concrete
    // reason the CP forbids it rather than an abstract layering preference.
    expect(violations(viaWorker)).toContain(`guard:${GUARD_SOURCE}`);
  });
});

/* ------------------------------------------------------------------------- */
/* Runtime half                                                               */
/* ------------------------------------------------------------------------- */

interface CensusResult {
  readonly ok: boolean;
  readonly modules: string[];
  readonly error?: string;
}

/**
 * Load `absolutePaths` in an isolated child and report the resulting module registry.
 *
 * `require.cache` in Bun records **ESM** imports and their transitive closure, not only CJS
 * requires — verified by the calibration arms below, which must find what they are pointed at.
 *
 * **Absolute `file:` URLs, resolved in the parent, and the reason is a measured one.** The
 * first version passed the same specifiers the source uses (`'./src/embedding/broker/…'`,
 * `'onnxruntime-node'`). A child written into the isolated fixture root resolves relative
 * specifiers against **its own directory**, not `cwd`, so every SAMS arm failed
 * `Cannot find module`, and the bare package arm resolved to files the package-relative
 * reporter could not attribute. Resolving in the parent removes the ambiguity: the census
 * measures which module *files* the registry holds, and a file's identity does not depend on
 * the specifier that reached it. The child still runs under
 * `buildCurrentIsolatedChildEnvironment` with `cwd: PACKAGE_ROOT`, per §7.2a.
 */
async function runCensus(absolutePaths: readonly string[]): Promise<CensusResult> {
  const dir = createIsolatedTestDir('purity-census-');
  const script = join(dir, 'census-child.mjs');
  const lines = absolutePaths
    .map((p) => `await import(${JSON.stringify(pathToFileURL(p).href)});`)
    .join('\n');
  writeFileSync(script, [
    'const emit = (o) => process.stdout.write("CENSUS " + JSON.stringify(o) + "\\n");',
    'try {',
    lines,
    '  emit({ ok: true, modules: Object.keys(require.cache) });',
    '} catch (e) {',
    // A child that fails to import must say so. A silent empty census is indistinguishable
    // from a pure one, which is the failure mode §13.5.2 names.
    '  emit({ ok: false, modules: [], error: String(e && e.message ? e.message : e) });',
    '}',
    '',
  ].join('\n'));

  const child = Bun.spawn([process.execPath, script], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  const line = stdout.split('\n').find((l) => l.startsWith('CENSUS '));
  if (line === undefined) {
    return { ok: false, modules: [], error: `no census line (exit ${exitCode}): ${stderr.slice(0, 400)}` };
  }
  const parsed = JSON.parse(line.slice('CENSUS '.length)) as CensusResult;
  // Report package-relative only; an absolute path must never reach an assertion message.
  return { ...parsed, modules: parsed.modules.map((m) => (m.startsWith('node:') ? m : rel(m))) };
}

function runtimeViolations(modules: readonly string[]): string[] {
  const found: string[] = [];
  for (const module of modules) {
    if (module.startsWith('node:')) continue;
    if ((FORBIDDEN_SOURCES as readonly string[]).includes(module)) found.push(`source:${module}`);
    if (module === GUARD_SOURCE) found.push(`guard:${module}`);
    if (/(^|\/)node_modules\/(@huggingface\/transformers|onnxruntime-)/u.test(module)) {
      found.push('package:model-runtime');
    }
  }
  return [...new Set(found)].sort();
}

describe('CP-063 §9.1 items 7/21 — runtime module census', () => {
  test('CALIBRATION — the census finds a real model-runtime load', async () => {
    // Positive case first: the instrument must be shown capable of reporting a violation
    // before its silence on the real modules means anything. `onnxruntime-node` is the
    // heaviest of the forbidden set and the one whose absence matters most.
    //
    // Resolved in the PARENT against the real package root, then imported by absolute path.
    // What the census measures is which module files the registry holds; a file's identity
    // does not depend on which specifier reached it.
    const ort = Bun.resolveSync('onnxruntime-node', PACKAGE_ROOT);
    expect(rel(ort).startsWith('node_modules/onnxruntime-node/')).toBe(true);
    const result = await runCensus([ort]);
    expect({ ok: result.ok, error: result.error }).toEqual({ ok: true, error: undefined });
    expect(runtimeViolations(result.modules)).toEqual(['package:model-runtime']);

    // STATED HONESTLY, because this arm got ~140x faster when it changed shape. Importing
    // the bare specifier took ~10 s and initialized the native binding; importing the
    // resolved entry by path takes ~70 ms and registers ORT's JS modules without it. That is
    // adequate — and it is what this calibration is *for*. The property under test is
    // "a model-runtime module in the registry is reported", not "ORT can start". A large
    // speedup is the cue to check what a green result now rests on (§16.8), so it is checked
    // here rather than left to read as a full load: the registry must genuinely hold an ORT
    // file, and the census must be pointing at that fact.
    expect(result.modules.some((m) => m.startsWith('node_modules/onnxruntime-'))).toBe(true);
  }, 120_000);

  test('CALIBRATION — the census finds the realm guard through a broker module', async () => {
    // The **confusable** negative: a sibling module in the very same directory, reached the
    // same way, whose closure is legitimately impure. If the census could not tell
    // `worker.js` from `supervisor.js`, its verdict on `supervisor.js` would be worthless.
    const result = await runCensus([join(BROKER, 'worker.ts')]);
    expect({ ok: result.ok, error: result.error }).toEqual({ ok: true, error: undefined });

    // `worker.ts` is itself a forbidden source, so importing it deliberately reports TWO
    // violations: the root, and the realm guard it drags in transitively. An earlier version
    // of this arm asserted equality against the guard alone and failed — correctly. The
    // decisive fact is the SECOND entry: the guard is not named by this arm's import at all,
    // so finding it proves the census sees the transitive closure rather than only what it
    // was pointed at.
    expect(runtimeViolations(result.modules)).toEqual([
      `guard:${GUARD_SOURCE}`,
      'source:src/embedding/broker/worker.ts',
    ]);
    expect(result.modules).toContain(HEALTH_SOURCE);
  }, 120_000);

  test('item 7 — the supervisor loads no model code at runtime', async () => {
    const result = await runCensus([...SUPERVISOR_ROOTS]);
    expect({ ok: result.ok, error: result.error }).toEqual({ ok: true, error: undefined });
    expect(result.modules).toContain('src/embedding/broker/supervisor.ts');
    expect(runtimeViolations(result.modules)).toEqual([]);
  }, 120_000);

  test('item 21 — the client path loads no model code and no realm guard at runtime', async () => {
    const result = await runCensus([...CLIENT_ROOTS]);
    expect({ ok: result.ok, error: result.error }).toEqual({ ok: true, error: undefined });
    for (const named of ['client', 'provider', 'execution-profile', 'availability']) {
      expect(result.modules).toContain(`src/embedding/broker/${named}.ts`);
    }
    expect(runtimeViolations(result.modules)).toEqual([]);
  }, 120_000);

  test('the two halves agree on the supervisor closure', async () => {
    // Cross-check, because each half can be wrong in a way the other is not. The runtime
    // registry is a SUPERSET only by builtins; every SAMS `.ts` it loaded must appear in the
    // static closure, or the static resolver missed an edge.
    const staticClosure = computeClosure(SUPERVISOR_ROOTS);
    const runtime = await runCensus([...SUPERVISOR_ROOTS]);
    expect(runtime.ok).toBe(true);
    const loadedSams = runtime.modules.filter((m) => m.startsWith('src/'));
    expect(loadedSams.length).toBeGreaterThan(5);
    expect(loadedSams.filter((m) => !staticClosure.files.includes(m))).toEqual([]);
  }, 120_000);
});
