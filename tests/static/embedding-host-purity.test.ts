/**
 * Tests — CP-063 Phase D: the SAMS plugin host does not carry the model.
 *
 * ## The property, stated so it can be wrong
 *
 * Loading the SAMS plugin must not put the ORT-resident provider in the process's module
 * graph. Concretely: the LOAD-TIME import closure of `src/plugin-entry.ts` — everything a
 * process pays for merely by importing the plugin — contains no governed model package and
 * does not contain `src/write/embedding-core.ts`.
 *
 * Before Phase D this was false by construction. `write/embedding.ts` held
 * `NomicEmbeddingProvider`, and five host modules imported that file statically:
 * `plugin/index.ts`, `files/indexer.ts`, `lifecycle/state-entry-backfill.ts`,
 * `session/session-embeddings.ts`, and the `src/index.ts` barrel (§7.3, §12.2). Three of them
 * only ever wanted the provider-agnostic `embedDocumentBatch` helper. Extracting the class
 * into `write/embedding-core.ts` is what makes the assertion below capable of passing.
 *
 * ## What this file establishes, and what it does not
 *
 * It establishes a STATIC property: no static import edge reaches the model owner. It does
 * **not** establish that a running host never loads ONNX Runtime — a process can always reach
 * the core deliberately through `createEmbeddingProvider`'s dynamic import, which is exactly
 * what §14.2's in-process rollback mode is for. Runtime residency is a different claim needing
 * a different instrument (a loaded-module census in a child process), and conflating the two
 * would be the composite-from-parts overclaim the CP records earlier revisions making.
 *
 * It is also NOT the module-ownership census. That one
 * (`tests/static/embedding-module-ownership.test.ts`) proves exactly one SAMS file resolves a
 * governed specifier; a module can be the sole owner and still be imported by everything. Two
 * properties, two instruments.
 *
 * ## Why the absences here are not vacuous
 *
 * Every assertion below is an absence, and an absence is worthless unless the instrument is
 * shown to be capable of producing the presence. Three arms do that work:
 *
 *   - the load-time closure is asserted to CONTAIN `src/write/embedding.ts`, so a broken or
 *     empty walk fails loudly instead of satisfying the exclusion trivially;
 *   - the FULL closure (dynamic edges followed) is asserted to contain the core, proving the
 *     walker can see it and that the load-time exclusion is a fact about HOW it is reached;
 *   - seeded controls put a static edge and a governed package into the graph through the
 *     injected reader and require the assertions to fail.
 *
 * Run:
 *   bun run test -- tests/static/embedding-host-purity.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  computeClosure,
  isGovernedPackage,
  readFromDisk,
  sourcePath,
  type Closure,
  type SourceReader,
} from '../fixtures/import-closure.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

/** The plugin OpenCode actually loads. `plugin-entry.ts` exports only the plugin function. */
const PLUGIN_ROOTS = [sourcePath('src', 'plugin-entry.ts')] as const;

/** The package barrel — §7.3's `src/index.ts` row: the other host-facing public path. */
const BARREL_ROOTS = [sourcePath('src', 'index.ts')] as const;

/** The model owner after the Phase-D extraction. */
const CORE = 'src/write/embedding-core.ts';
/** The host-facing module that remains, and that the host legitimately imports. */
const HOST_MODULE = 'src/write/embedding.ts';

/** Load-time closure: static edges only — what importing the roots costs. */
function loadTime(roots: readonly string[], read: SourceReader = readFromDisk): Closure {
  return computeClosure(roots, read, { followDynamic: false });
}

/** Every governed package this closure reaches. Empty means the population is clean. */
function governedPackages(closure: Closure): string[] {
  return closure.packages.filter(isGovernedPackage).sort();
}

/**
 * Replace one file's bytes on the way past, leaving disk untouched.
 *
 * The seeded controls need the walk to take the identical path over a graph that differs in
 * exactly one line; injecting through the reader is what makes the control confusable with
 * the real case rather than a different experiment.
 */
function seed(targetSuffix: string, injected: string): SourceReader {
  return (p) => {
    const source = readFromDisk(p);
    return p.replace(/\\/gu, '/').endsWith(targetSuffix) ? `${injected}\n${source}` : source;
  };
}

describe('CP-063 Phase D — the plugin host carries no model', () => {
  test('the walk is real: the host load-time closure is substantial and reaches the host module', () => {
    // NON-VACUITY, first, because every other assertion in this file is an absence. If the
    // walker returned nothing — a bad root, a resolution change, an import-shape it stopped
    // recognising — the exclusions below would all pass while establishing nothing.
    const closure = loadTime(PLUGIN_ROOTS);

    expect(closure.unresolvable).toEqual([]);
    expect(closure.files.length).toBeGreaterThan(20);

    // The positive that makes the negative meaningful: the host DOES statically reach the
    // host-facing embedding module. So "the core is absent" is a real discrimination between
    // two sibling files, not a walker that reached neither.
    expect(closure.files).toContain(HOST_MODULE);
  });

  test('§7.3 — the host load-time closure reaches no governed package and not the core', () => {
    const closure = loadTime(PLUGIN_ROOTS);

    expect(governedPackages(closure)).toEqual([]);
    expect(closure.files).not.toContain(CORE);
  });

  test('the exclusion is about HOW the core is reached — the dynamic edge exists', () => {
    // The discriminating arm. Following dynamic edges, the core IS in the closure, reached
    // through `write/embedding.ts`'s `import('./embedding-core.js')`. That proves two things
    // at once: the walker can see this module (so its absence above is a property of the
    // graph, not a blind spot), and the extraction did not merely delete the capability —
    // §14.2's in-process rollback provider is still reachable.
    const full = computeClosure(PLUGIN_ROOTS);

    expect(full.unresolvable).toEqual([]);
    expect(full.files).toContain(CORE);

    // And with the model owner in the closure, the governed packages come with it — which is
    // precisely the cost the load-time exclusion avoids.
    expect(governedPackages(full).length).toBeGreaterThan(0);
  });

  test('seeded control — a STATIC import of the core fails the host assertion', () => {
    // The confusable negative for the arm above: same walker, same real graph, one file's
    // bytes altered. Without this, a green exclusion is indistinguishable from a walker that
    // never looked.
    //
    // Asserted as a PAIR, clean and seeded, so the discrimination is visible rather than
    // inferred: one injected line moves the core from absent to present.
    const clean = loadTime(PLUGIN_ROOTS);
    const seeded = loadTime(PLUGIN_ROOTS, seed('src/write/embedding.ts', "import './embedding-core.js';"));

    expect(clean.files).not.toContain(CORE);
    expect(seeded.files).toContain(CORE);

    // WHAT THIS CONTROL DELIBERATELY DOES NOT ASSERT, because an earlier draft did and was
    // wrong in a way worth recording. Pulling the core in statically does NOT make the
    // governed packages appear in the LOAD-TIME closure, because the core reaches
    // Transformers/ORT through `await import(...)` — dynamic edges, which this mode does not
    // follow. So the two checks catch different faults and neither subsumes the other:
    //
    //   - the CORE-MODULE exclusion is the load-bearing host-purity assertion, because a
    //     static edge to the model owner is how the host would regain model residency;
    //   - the governed-PACKAGE check in load-time mode catches only a *static* governed
    //     import written directly in a host module — a real and different regression, and the
    //     next control proves that arm discriminates rather than sitting vacuous.
    expect(governedPackages(seeded)).toEqual([]);
  });

  test('seeded control — a governed package imported by any host module fails the assertion', () => {
    // A second door: not through the core, but directly. `plugin/index.ts` is a host module
    // that no amount of extraction would make model-free if it resolved ORT itself.
    const seeded = loadTime(PLUGIN_ROOTS, seed('src/plugin/index.ts', "import 'onnxruntime-node';"));

    expect(governedPackages(seeded)).toContain('onnxruntime-node');
  });

  test('the governed-package predicate does not over-reach on a shared prefix', () => {
    // Calibrating the predicate itself, in both directions, since a prefix match is what
    // catches a future `onnxruntime-web` and could also catch an unrelated package.
    expect(isGovernedPackage('onnxruntime-node')).toBe(true);
    expect(isGovernedPackage('onnxruntime-web')).toBe(true);
    expect(isGovernedPackage('@huggingface/transformers')).toBe(true);
    expect(isGovernedPackage('@huggingface/transformers/src/models.js')).toBe(true);
    expect(isGovernedPackage('@huggingface/jinja')).toBe(false);
    expect(isGovernedPackage('typescript')).toBe(false);
  });

  test('§7.3 — the package barrel is host-facing too, and also excludes the core', () => {
    const closure = loadTime(BARREL_ROOTS);

    expect(closure.unresolvable).toEqual([]);
    expect(closure.files.length).toBeGreaterThan(20);
    // Same non-vacuity shape: the barrel genuinely re-exports from the host module.
    expect(closure.files).toContain(HOST_MODULE);
    expect(closure.files).not.toContain(CORE);
    expect(governedPackages(closure)).toEqual([]);
  });
});

describe('CP-063 Phase D — the host answers modelId without loading the model', () => {
  test('EMBEDDING_MODEL_ID equals the literal the core class reports', () => {
    // `InProcessEmbeddingProvider.modelId` answers synchronously from this constant, because
    // reading the class field would require importing the model owner and defeat the whole
    // extraction. That makes the two values a drift hazard with no compiler relationship, so
    // it is pinned here: the host must not advertise a model identity different from the one
    // it would actually load.
    const core = readFileSync(sourcePath(CORE), 'utf8');
    const declared = /readonly modelId = '([^']+)'/u.exec(core);

    // Non-vacuity: a regex that matched nothing would make the comparison below trivially
    // skippable, so the extraction itself is asserted first.
    expect(declared).not.toBeNull();
    expect(declared![1]).toBe(EMBEDDING_MODEL_ID);
  });

  test('the host reaches the core by exactly one string-literal dynamic import', () => {
    // The ownership census fails closed on a computed or interpolated specifier because no
    // static pass can resolve one. The host's single edge to the model must therefore stay a
    // literal — and there must be exactly one of it, so the rollback path has one door.
    const host = readFileSync(sourcePath(HOST_MODULE), 'utf8');
    const literals = [...host.matchAll(/import\('\.\/embedding-core\.js'\)/gu)];

    expect(literals).toHaveLength(1);
    // And no static import of the core, checked on the bytes as well as through the walker
    // above — two independent readings of the same property.
    expect(/^\s*import[^(]*from\s*'\.\/embedding-core\.js'/mu.test(host)).toBe(false);
  });
});
