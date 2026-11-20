/**
 * Tests — CP-062 §12.5 item 1: durable static import/resolution census.
 *
 * This is the RE-RUNNABLE half of the exclusivity evidence. The one-time
 * cross-build census (OpenCode executable/build, built-ins, enabled external
 * plugin origins and loaders) is documentary and lives in the census record
 * relay; it cannot be re-derived from inside this package. What this file does
 * is fail closed the moment the part that CAN be checked mechanically changes:
 * a new importer, a second physical copy, or a shifted lock pin.
 *
 * It supplements but does NOT replace runtime module-object identity proof
 * (§10.3). The runtime half lives in tests/write/embedding-process-guard.test.ts.
 *
 * Evidence discipline (§7.3): this file asserts on package names, versions,
 * package-relative paths, counts, and pass/fail facts only. It never emits an
 * absolute path, an absolute-path hash, an environment value, or user content.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/static/embedding-module-ownership.test.ts
 */

import { describe, test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUARD_CONTRACT_METHODS } from '../../src/write/embedding-process-guard.js';
import { SESSION_INDEX_DIRECTORIES_DDL } from '../../src/session/session-directory.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, 'src');
const NODE_MODULES = join(PACKAGE_ROOT, 'node_modules');

/** The exact module specifiers whose ownership CP-062's privacy contract rests on. */
const GOVERNED_SPECIFIERS = ['@huggingface/transformers', 'onnxruntime-node', 'onnxruntime-common'] as const;

/**
 * The ONLY SAMS source file permitted to resolve a governed specifier. Any other
 * importer creates a second resolution path and invalidates the exclusivity
 * proof, so it fails closed here rather than at runtime.
 *
 * CP-063 PHASE D MOVED THIS, and the CP owed the move explicitly (§7.3, §12.2: *"changes
 * `ALLOWED_IMPORTER` or the meaning of its census and requires the owed CP-062/SPEC
 * amendment"*). Through Stage B the value was `src/write/embedding.ts`, because the
 * ORT-resident `NomicEmbeddingProvider` lived there. Phase D extracted that class into
 * `src/write/embedding-core.ts` so the plugin host would stop carrying the model owner in its
 * static graph; the census's SUBJECT moved with the class, and its CLAIM is unchanged —
 * exactly one SAMS source file resolves a governed specifier.
 *
 * Note what this census does and does not establish, because the extraction makes the
 * distinction load-bearing rather than academic. It proves single OWNERSHIP: no second
 * resolution path exists anywhere in `src`. It does NOT prove that any particular process
 * avoids loading the model — a module can be the sole owner and still be imported by
 * everything. That second property is host purity, and it is asserted separately in
 * `tests/static/embedding-host-purity.test.ts` against the plugin entrypoint's load-time
 * closure. Reading a green census here as evidence of host purity would be the
 * composite-from-parts overclaim; they are two properties and they need two instruments.
 */
const ALLOWED_IMPORTER = join('src', 'write', 'embedding-core.ts');

/**
 * Strip comments so the census measures USE, not MENTION. `embedding.ts` names
 * both packages repeatedly in prose — device-chain documentation, the CUDA
 * notice — and a raw text scan would report importers that do not exist.
 */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

import ts from 'typescript';

/**
 * Every module-specifier NODE this source resolves, via the TypeScript AST.
 *
 * AUDIT R-07 CLOSURE. The previous five regex patterns could not SEE a computed
 * or interpolated specifier, so they failed silently on precisely the
 * constructs that could introduce the alternate module owner this census exists
 * to exclude. An AST cannot resolve those either - nothing static can - but it
 * can detect their presence, which is what `unresolvableSpecifiers` turns into
 * a hard failure rather than an invisible gap.
 *
 * REGENERATION - this enumeration is derived mechanically rather than by
 * inspection, so it stays re-runnable:
 *   bun run test -- tests/static/embedding-module-ownership.test.ts
 */
function specifierNodes(code: string): ts.Node[] {
  const file = ts.createSourceFile('census.ts', code, ts.ScriptTarget.Latest, true);
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      nodes.push(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const cjsRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if ((dynamicImport || cjsRequire) && node.arguments.length > 0) {
        nodes.push(node.arguments[0]!);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return nodes;
}

/** Specifier nodes no static analysis can resolve - computed or interpolated. */
function unresolvableSpecifiers(source: string): string[] {
  // Raw source, NOT `codeOnly(source)`. The regex comment-stripper can erase
  // valid code when comment delimiters appear inside a string literal, and the
  // TypeScript AST already excludes comments from import nodes, so stripping
  // first adds a blind spot for nothing. No such literal exists in `src` today;
  // removing the step retires the hazard rather than the symptom.
  return specifierNodes(source)
    .filter(node => !ts.isStringLiteralLike(node))
    .map(node => node.getText());
}

/** Extract every module specifier actually resolved by this code. */
function importedSpecifiers(source: string): string[] {
  // Raw source for the same reason as `unresolvableSpecifiers`: the AST omits
  // comments from import nodes natively, so pre-stripping only risks erasing
  // real code that contains comment delimiters inside a string.
  const code = source;
  const found: string[] = [];
  // AUDIT FINDING R-07. Three forms were recognized, so a SIDE-EFFECT import
  // (`import 'x';`) or a TEMPLATE import (import(`x`)) could introduce the
  // alternate module owner this census exists to exclude, without the census
  // seeing it. REGENERATE this list by grepping the tree for import syntax
  // rather than by inspection:
  //
  //   rg -n "import\s*\(|^\s*import\s|require\s*\(" src | rg -v "from '" 
  //
  for (const node of specifierNodes(code)) {
    if (ts.isStringLiteralLike(node)) found.push(node.text);
  }
  return found;
}

/**
 * R-07 — governed-specifier match, SUBPATH AWARE.
 *
 * The census previously compared by exact equality, so
 * `@huggingface/transformers/src/...` — the very path §11.3 item 25 makes a
 * hard failure — extracted correctly and then matched nothing. A governed
 * package owns its subpaths for this purpose.
 */
function isGovernedSpecifier(specifier: string): boolean {
  return (GOVERNED_SPECIFIERS as readonly string[]).some(
    governed => specifier === governed || specifier.startsWith(`${governed}/`),
  );
}

function walkTypeScript(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkTypeScript(full));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

function packageVersion(packageDirectory: string): string | null {
  const manifest = join(packageDirectory, 'package.json');
  if (!existsSync(manifest)) return null;
  return JSON.parse(readFileSync(manifest, 'utf8')).version ?? null;
}

/** Locate every physical copy, reported by PACKAGE-RELATIVE path only. */
function findCopies(packageName: string): Array<{ relativePath: string; version: string | null }> {
  const leaf = packageName.split('/').pop()!;
  const copies: Array<{ relativePath: string; version: string | null }> = [];
  const walk = (directory: string): void => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(directory, entry.name);
      if (entry.name === leaf && existsSync(join(full, 'package.json'))) {
        copies.push({
          relativePath: relative(PACKAGE_ROOT, full).split(sep).join('/'),
          version: packageVersion(full),
        });
      }
      walk(full);
    }
  };
  walk(NODE_MODULES);
  return copies;
}

describe('CP-062 §12.5 — durable static import/resolution census', () => {
  test('exactly one SAMS source file resolves a governed specifier', () => {
    const importers: string[] = [];
    for (const file of walkTypeScript(SRC_ROOT)) {
      const specifiers = importedSpecifiers(readFileSync(file, 'utf8'));
      if (specifiers.some(isGovernedSpecifier)) {
        importers.push(relative(PACKAGE_ROOT, file));
      }
    }
    // An unknown owner blocks current-realm release (§12.5 item 1).
    expect(importers).toEqual([ALLOWED_IMPORTER]);

    // AUDIT R-07 ENFORCEMENT. The census can only certify what it can resolve.
    // A computed or interpolated specifier is unanalyzable by ANY static pass,
    // so its presence is made a hard failure rather than an invisible gap -
    // which is what the regex scanner produced, since it could not see one at
    // all. If this ever fires, the correct response is to resolve the construct
    // by hand and record it, not to widen the scanner.
    const unresolvable: string[] = [];
    for (const file of walkTypeScript(SRC_ROOT)) {
      for (const text of unresolvableSpecifiers(readFileSync(file, 'utf8'))) {
        unresolvable.push(`${relative(PACKAGE_ROOT, file)}: ${text}`);
      }
    }
    expect(unresolvable).toEqual([]);
  });

  /**
   * AUDIT FINDING R-01, completeness half — the same enumeration-closure class
   * as R-07, and a gap I flagged in my own round-8 work: the contract list was
   * derived once by matching two call forms, so its closure was never
   * established. Re-deriving it here makes a NEW call site fail this test
   * rather than silently widening what an incompatible guard may omit.
   *
   * SCOPE OF THIS ORACLE, narrowed to what it actually establishes (AUDIT R15).
   *
   * It RECOGNIZES: direct `getEmbeddingRealmGuard().m()`, variables initialized
   * from that factory, simple identifier aliases found by two name-set passes,
   * and parameters annotated `EmbeddingRealmGuard`. A computed access on a base
   * it already recognizes (`g[name]()`) is reported unanalyzable.
   *
   * It does NOT recognize a guard arriving through an untyped parameter, a
   * helper return, an object property, destructuring, or a longer alias chain.
   * Those are INVISIBLE, not flagged: they yield both `invoked: []` and
   * `unanalyzable: []`, which is indistinguishable from absence. So this is
   * corroboration of the CURRENT tree, paired with source enumeration showing
   * `EmbeddingRealmGuard` is used only in `write/embedding.ts` and the guard
   * module — NOT a durable fail-closed gate for future call shapes.
   *
   * Closing that properly needs a TypeScript `Program`/`TypeChecker` following
   * real symbol identity, which is a larger change than this round carries.
   */
  test('R-01 the guard contract list covers every method production invokes', () => {
    const analyze = (source: string): { invoked: string[]; unanalyzable: string[] } => {
      const file = ts.createSourceFile('guard.ts', source, ts.ScriptTarget.Latest, true);
      const aliases = new Set<string>();
      const invoked: string[] = [];
      const unanalyzable: string[] = [];

      const isGuardType = (node: ts.Node | undefined): boolean =>
        node !== undefined && node.getText().includes('EmbeddingRealmGuard');

      const bind = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
          const init = node.initializer;
          const fromFactory = init !== undefined && ts.isCallExpression(init)
            && ts.isIdentifier(init.expression)
            && init.expression.text === 'getEmbeddingRealmGuard';
          const fromAlias = init !== undefined && ts.isIdentifier(init) && aliases.has(init.text);
          if (isGuardType(node.type) || fromFactory || fromAlias) aliases.add(node.name.text);
        }
        if (ts.isParameter(node) && ts.isIdentifier(node.name) && isGuardType(node.type)) {
          aliases.add(node.name.text);
        }
        ts.forEachChild(node, bind);
      };
      // Twice, so a transitive alias declared before its source still binds.
      bind(file); bind(file);

      const collect = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
            && aliases.has(callee.expression.text)) {
            invoked.push(callee.name.text);
          } else if (ts.isElementAccessExpression(callee) && ts.isIdentifier(callee.expression)
            && aliases.has(callee.expression.text)) {
            // Computed access on a guard alias cannot be attributed statically.
            unanalyzable.push(callee.getText());
          }
        }
        ts.forEachChild(node, collect);
      };
      collect(file);
      return { invoked, unanalyzable };
    };

    // Calibrate: direct, factory-chained and ALIASED calls all register, and a
    // prose mention does not. The alias case is precisely what the two regex
    // call forms could not see, and a computed access fails closed.
    expect(analyze('const guard: EmbeddingRealmGuard = x; guard.configure();').invoked)
      .toContain('configure');
    expect(analyze('const g = getEmbeddingRealmGuard(); g.configure();').invoked)
      .toContain('configure');
    expect(analyze('const guard = getEmbeddingRealmGuard(); const g = guard; g.configure();').invoked)
      .toContain('configure');
    expect(analyze('// the caller must guard.configure() before use').invoked)
      .not.toContain('configure');
    expect(analyze('const g = getEmbeddingRealmGuard(); g[name]();').unanalyzable.length)
      .toBeGreaterThan(0);

    const invoked = new Set<string>();
    const unanalyzable: string[] = [];
    for (const file of walkTypeScript(SRC_ROOT)) {
      const result = analyze(readFileSync(file, 'utf8'));
      for (const name of result.invoked) invoked.add(name);
      unanalyzable.push(...result.unanalyzable);
    }
    // Non-vacuity: the scan must actually find methods, or an empty set would
    // satisfy the subset assertion below trivially.
    expect(invoked.size).toBeGreaterThan(5);
    // Fail closed on any guard access this pass cannot attribute.
    expect(unanalyzable).toEqual([]);

    const covered = new Set<string>(GUARD_CONTRACT_METHODS as readonly string[]);
    const missing = [...invoked].filter(name => !covered.has(name)).sort();
    expect(missing).toEqual([]);
  });

  test('the census discriminates a real import from a prose mention', () => {
    // Calibrate the instrument: a positive and a confusable negative must
    // produce opposite results. `embedding.ts` genuinely contains both.
    expect(importedSpecifiers("const m = await import('onnxruntime-node');"))
      .toContain('onnxruntime-node');
    expect(importedSpecifiers('// onnxruntime-node 1.24+ EP availability by platform'))
      .not.toContain('onnxruntime-node');

    // R-07 — the three forms the census could not see. Each is a real import
    // that would create an alternate module owner, paired with a prose mention
    // that must NOT register.
    expect(importedSpecifiers("import '@huggingface/transformers';"))
      .toContain('@huggingface/transformers');
    expect(importedSpecifiers('// we deliberately never import \'@huggingface/transformers\' here'))
      .not.toContain('@huggingface/transformers');

    expect(importedSpecifiers('const m = await import(`onnxruntime-node`);'))
      .toContain('onnxruntime-node');

    // And the governed-subpath match. `@huggingface/transformers/src/...` is
    // the path §11.3 item 25 makes a hard failure; exact equality never saw it.
    expect(isGovernedSpecifier('@huggingface/transformers')).toBe(true);
    expect(isGovernedSpecifier('@huggingface/transformers/src/models/session.js')).toBe(true);
    // Confusable negative: a DIFFERENT package sharing the governed name as a
    // prefix must not match, or the subpath rule would over-reach.
    expect(isGovernedSpecifier('@huggingface/transformers-extra')).toBe(false);
    expect(isGovernedSpecifier('onnxruntime-node-shim')).toBe(false);
    expect(importedSpecifiers('/* via @huggingface/transformers v3+ */'))
      .not.toContain('@huggingface/transformers');
  });

  test('the realm guard resolves neither package — module objects are injected', () => {
    // Architectural, not incidental: if the guard imported them itself it would
    // create a second resolution path, and the identity check would be
    // comparing a module against a copy it fetched by the same means.
    const guard = readFileSync(join(SRC_ROOT, 'write', 'embedding-process-guard.ts'), 'utf8');
    const specifiers = importedSpecifiers(guard);
    for (const governed of GOVERNED_SPECIFIERS) {
      expect(specifiers).not.toContain(governed);
    }
  });

  test('exactly one physical copy of the two bound packages exists', () => {
    for (const packageName of ['@huggingface/transformers', 'onnxruntime-node'] as const) {
      const copies = findCopies(packageName);
      expect(copies).toHaveLength(1);
      expect(copies[0]!.version).toBeTruthy();
    }
  });

  test('the onnxruntime-common topology is exactly the recorded one', () => {
    // ORT Common is deliberately NOT asserted to be single-copy. Two distinct
    // versions are installed, and the divergence is benign only because of where
    // each sits:
    //
    //   node_modules/onnxruntime-common                      1.24.3   ← onnxruntime-node
    //   node_modules/onnxruntime-web/node_modules/…           1.24.0-dev ← onnxruntime-web
    //
    // SAMS binds `onnxruntime-node`'s own `env` object directly, so the nested
    // copy is unreachable from the guarded path. This is a SEPARATE fact from
    // the ESM/CJS instance duality the runtime census found: one physical copy
    // can still expose two live module objects.
    //
    // Fail closed on any change, because a shift here can silently move which
    // `env` object the log-level contract actually writes to.
    const copies = findCopies('onnxruntime-common')
      .map(copy => copy.relativePath)
      .sort();
    expect(copies).toEqual([
      'node_modules/onnxruntime-common',
      'node_modules/onnxruntime-web/node_modules/onnxruntime-common',
    ]);

    const topLevel = packageVersion(join(NODE_MODULES, 'onnxruntime-common'));
    const nested = packageVersion(
      join(NODE_MODULES, 'onnxruntime-web', 'node_modules', 'onnxruntime-common'),
    );
    expect(topLevel).toBe('1.24.3');
    expect(nested).not.toBe(topLevel);

    // The copy SAMS actually binds is the one ORT Node pins.
    const ortNodeManifest = JSON.parse(
      readFileSync(join(NODE_MODULES, 'onnxruntime-node', 'package.json'), 'utf8'),
    );
    expect(ortNodeManifest.dependencies['onnxruntime-common']).toBe(topLevel);
  });

  test('the dependency lock pins the exact installed versions', () => {
    const lock = readFileSync(join(PACKAGE_ROOT, 'bun.lock'), 'utf8');
    const installed = {
      '@huggingface/transformers': packageVersion(join(NODE_MODULES, '@huggingface', 'transformers')),
      'onnxruntime-node': packageVersion(join(NODE_MODULES, 'onnxruntime-node')),
    };
    expect(installed['@huggingface/transformers']).toBe('4.0.1');
    expect(installed['onnxruntime-node']).toBe('1.24.3');
    for (const [name, version] of Object.entries(installed)) {
      // A lock/runtime-bundle change invalidates the frozen evidence (§12.5 item 8).
      expect(lock).toContain(`"${name}@${version}"`);
    }
  });

  test('census evidence carries no absolute path, and no environment value', () => {
    // §7.3: documentary evidence may contain allowlisted package/version and
    // pass/fail facts only.
    const evidence = JSON.stringify({
      transformers: findCopies('@huggingface/transformers'),
      ortNode: findCopies('onnxruntime-node'),
      ortCommon: findCopies('onnxruntime-common'),
    });
    expect(evidence).not.toContain(PACKAGE_ROOT);
    expect(evidence.includes('C:\\')).toBe(false);
    expect(evidence.includes(':/')).toBe(false);
    for (const value of [process.env.HOME, process.env.USERPROFILE, process.env.XDG_CONFIG_HOME]) {
      if (value) expect(evidence).not.toContain(value);
    }
  });
});

// ─── V-21 — no Group-B-shaped mechanism (§12.10, §11.3 item 38) ─────────────

/**
 * The three source files CP-062 CREATED. Whole-file scanning is sound only
 * here: for the eight pre-existing files CP-062 modified, a whole-file scan
 * tests their entire history rather than what this CP added.
 */
const CP062_CREATED_SOURCES = [
  join('src', 'core', 'embedding-health.ts'),
  join('src', 'core', 'embedding-operational-log.ts'),
  join('src', 'write', 'embedding-process-guard.ts'),
] as const;

/** Every agent-reachable tool at baseline 0728e601. CP-062 adds none (§10.8).
 * CP-stm-084 C1 deliberately adds only the read-only sams_status inspection tool.
 * The CP-062 module-scoped no-Group-B assertions below remain unchanged.
 */
const FROZEN_TOOL_NAMES = [
  'sams_write', 'sams_update', 'sams_supersede', 'sams_merge', 'sams_sql',
  'sams_rate_retrieval', 'sams_search', 'sams_get_state', 'sams_status', 'file_search',
  'session_list', 'session_read', 'session_search', 'session_info',
  // CP-stm-104 adds the state-manager-only Search Console record tool, under its own authority.
  'sams_finding',
  // CP-stm-109 C2 adds the state-manager-only read-only citer lookup, under its own authority.
  'sams_citers',
  // CP-stm-126 C3 adds the state-manager-only assessment record tool (session_agents writes), under its own authority.
  'sams_assessment',
  // CP-stm-128 C9 adds the read-only tool that follows recorded links, for every agent, under its own authority.
  'sams_links',
  // CP-stm-097 B adds explicit embedding-model setup (registered only with the v2 setup host), under its own authority.
  'sams_model_setup',
  // SAMS release item M (K-11) adds the state-manager-only fresh-adoption tool, under the release plan's authority.
  'sams_adopt',
] as const;

/**
 * Every registered hook. CP-062 registers none (§10.8).
 *
 * CP-stm-078 (§6 Hooks) adds `chat.message` (the start block at admission, H10) and
 * `experimental.session.forked` (copying delivery records to a fork), under its own authority.
 * It also widened the extractor below from `'experimental.*'` to any quoted dotted key: the old
 * pattern could not see `'tool.execute.after'`, registered since before baseline 0728e601, and
 * would not have seen `'chat.message'` either.
 */
const FROZEN_HOOK_KEYS = [
  'tool', 'config', 'event',
  'experimental.chat.system.transform',
  'experimental.chat.messages.transform',
  'chat.message',
  'experimental.session.forked',
  'experimental.session.compacting',
  'tool.execute.after',
] as const;

describe('CP-062 V-21 - no Group-B-shaped mechanism', () => {
  test('MIGRATIONS is byte-identical and still exactly ten versions', () => {
    const source = readFileSync(join(SRC_ROOT, 'core', 'migrations.ts'), 'utf8');
    // Pinned digest. CP-062 made core/migrations.ts a hard non-edit (§10.2, §10.8); the pin
    // exists so a later change is DELIBERATE rather than silent, which is exactly what is
    // happening here.
    //
    // Re-pinned by CP-063 Phase D pass 3 (§7.2c), which added migration 12
    // `cp063_vector_attribution` — a CREATE-only migration for the per-vector attribution
    // sidecar. Previous pin c90ce2fd… (baseline 0728e601, pre-CP-068). CP-062 itself still
    // introduces no migration; that claim is carried by the CP-062 module arms below, not by
    // this digest.
    //
    // Re-pinned by CP-stm-078 (§4.3), which added migration 13 `cp078_injection_log_carriers` —
    // four nullable injection_log columns and two partial indexes, additive only, declared by
    // named constant like 11 and 12. Previous pin e4fe0f6c….
    //
    // Re-pinned by CP-stm-087 (production build), which added migration 14 `cp087_search_observations`
    // (always) and 15 `cp087_search_coverage` (only when the compiled ranking family is b2c): CREATE-only,
    // declared by named constants like 11-13. Previous pin 4b144d3d.
    //
    // Re-pinned by CP-stm-094 E (SAMS agent/cp-stm-094), which adds migration 16
    // `cp094_session_index_directories`: CREATE-only (the per-session ownership/source catalog,
    // declared by named constant like 11-15) plus the one cursor/run-health reset for the changed
    // indexing domain. Previous pin 0bd05536….
    // The 2026-10-21 implementation audit (S-E1) then adds one refusal inside migration 16: an
    // existing catalog with another definition aborts it before the reset (import of the
    // table-definition comparison). No version, table, index or trigger added. Previous pin 697087f7….
    // After the CP-093 C1 slot-16 collision (ISC 4431), runMigrations binds slot 16 to its name
    // even when the max version is already past it (a foreign stamp refuses the run). No version,
    // table, index or trigger added. Previous pin f80e1ae4….
    // That refusal then uses schema.ts's shared slot reader and recovery message (audit M-E5/S-E3).
    // Previous pin 3ef8a1b8….
    // Re-pinned by CP-stm-104 v0.9, which adds migration 17 `cp104_history_write_id` (Principal's registry ruling, ISC
    // 6169): one nullable state_history column, additive only, declared by named constant like 11-16, and slot 17 bound
    // to its name like slot 16 (shared slot reader and message). No table, index or trigger. Previous pin de291d39..
    // Then (Confirmation 6 I1) migration 17's number and name move to schema.ts and are re-exported here; no version,
    // table, index or trigger added. Previous pin 4f1e5811..
    // Re-pinned by CP-stm-106 G1 (U7 Full, sub-class static): migration 18 `cp106_vector_provenance` (CP-106 §2.4.2),
    // declared by named constant from schema.ts like 16-17, and runMigrations' slot/predecessor guard
    // (vectorProvenanceSlotConflict) before any pending migration. Previous pin 0a2c29ed..
    // Re-pinned by CP-stm-111 (branch Full, 2026-10-28): migration 19 `cp111_file_layout_scope` (ISC 12723 registry),
    // declared by named constant from file-layout-schema.ts, its apply re-checking predecessor 18; runMigrations'
    // slot/predecessor guard (fileLayoutSlotConflict) before any pending migration; migration 2's copy names its
    // historical columns so a restored current table with 19's additive columns still copies. Previous pin 9cf8f1a0..
    // Re-pinned by CP-stm-113: migration 20 cp113_file_search_observations (ISC 12818), CREATE-only
    // via file-search-observation-schema.ts after genuine 19, with the pre-lock/under-lock slot/name
    // guard. CP-062's own no-DDL claim below is unchanged. Previous pin 9ad3b33b..
    // Re-pinned by CP-stm-108 stream B: migration 21 cp108_vector_space_switch (ISC 12818 registry), schema and seed
    // only via vector-switch-schema.ts after genuine 20, with the pre-lock/under-lock slot/name guard
    // (vectorSwitchSlotConflict). CP-062's own no-DDL claim below is unchanged. Previous pin 8c689386..
    // Re-pinned by CP-stm-126 C1 (v2 line): migration 22 cp126_served_model_attribution (ISC 16470 provisional registry),
    // four nullable session_agents columns and one partial index via served-model-schema.ts after genuine 21, with the
    // pre-lock/under-lock slot/name guard (servedModelSlotConflict). CP-062's own no-DDL claim below is unchanged.
    // Previous pin c1b53053..
    // Re-pinned by CP-stm-128 C1 (sams-3.x line): migration 23 cp128_state_entry_links (slot confirmed by the porter, ISC
    // 18352/19309), one nullable state_entries column and one partial index via entry-links-schema.ts after genuine 22, with
    // the pre-lock/under-lock slot/name guard (entryLinksSlotConflict); its apply also forgets the per-connection journal
    // image form (forgetJournalImageForm). CP-062's own no-DDL claim below is unchanged. Previous pin 9432102e..
    // CP-stm-107 M1: only the import of SESSION_INDEX_DIRECTORIES_DDL changes. Migration code
    // and SQL are unchanged; the schema arm below pins the relocated literal to its original bytes.
    // Previous pin 28e4697e..
    expect(createHash('sha256').update(source, 'utf8').digest('hex'))
      .toBe('38eccab33cbccee10200ccc98a82709e8454442846485ac06a4d882fe606be73');
    // NOTE ON WHAT THIS REGEX CAN AND CANNOT SEE — recorded because the arm's title is now
    // narrower than it sounds. `/version:\s*(\d+)/` matches NUMERIC LITERALS only. Both
    // CP-068 and CP-063 declare their slots as named constants (`version:
    // CP068_MIGRATION_VERSION`, `version: CP063_MIGRATION_VERSION`), so neither appears here:
    // the manifest actually holds TWELVE migrations while this list sees ten. The assertion
    // therefore guards against a new *literal* version being appended, not against manifest
    // growth. Authoritative slot coverage lives in tests/migration/cp063-vector-attribution.ts
    // ("slot 12 is genuinely the next free slot") and CP-068 T-10, both of which read
    // getMigrationManifest() rather than the source text. Reported for CP Rev 49.
    const versions = [...source.matchAll(/version:\s*(\d+)/gu)].map(m => Number(m[1]));
    expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(versions).not.toContain(11);
  });

  test('schema.ts is byte-identical - no new table, index, or trigger', () => {
    const source = readFileSync(join(SRC_ROOT, 'core', 'schema.ts'), 'utf8');
    // Re-pinned by CP-063 Phase D pass 3 (§7.2c), which DID add a table: `vector_attribution`,
    // the per-vector execution-attribution sidecar, plus its shared DDL constant, its entry in
    // EXPECTED_TABLES, the reset-path clear, and the two row helpers. Previous pin
    // 24d14b55… . The arm's title describes CP-062's claim, which is unchanged — CP-062 added
    // no table; CP-063 did, under its own authority. The "CP-062 added nothing" claim is
    // carried by the module-scoped arms below, which read only the files CP-062 created.
    //
    // Re-pinned by CP-stm-078 (§4.3): `applyInjectionLogCarrierSchema` and its two constants add
    // four injection_log columns and two indexes, called by applySchema and by migration 13 so
    // fresh and migrated DDL match. No table or trigger. Previous pin 862b49a4….
    //
    // Re-pinned by CP-stm-086 B1: the session- and file-index DDL moved out of CORE_DDL into named
    // constants interpolated back at the same places, and applyVecSchema's two index vector tables
    // likewise (fresh sqlite_master verified identical, implementation log), plus
    // `ensureIndexTables`, which re-creates those EXISTING tables on a restored database. No new
    // table, index or trigger. Previous pin e00cbebe…. B3 adds the full-run summary key
    // (`session_index_last_full_run`) to SESSION_INDEX_PROGRESS_KEYS; B1 pin 7ca5315f….
    //
    // Re-pinned by CP-stm-094 E (SAMS agent/cp-stm-094), which DOES add a table under its own
    // authority: `session_index_directories` (session_id, directory_key, source_key; STRICT), its
    // DDL constant and migration-16 identity, its EXPECTED_TABLES entry and B1's re-creation of an
    // absent catalog. No index or trigger. Previous pin cad8a465….
    // Then `sessionScopeMigrationStamp` (read-only): B1 re-creates the catalog only for E's own
    // stamp (version 16 AND its name), never for slot 16 stamped by another migration. No table,
    // index or trigger. Previous pin 6a7fae96….
    // Then (audit M-E5/S-E3) B1 refuses a foreign slot-16 stamp before any drop, delete or reset,
    // rechecking under its lock (`refused` outcome), with the shared read-only slot reader and
    // recovery message. No table, index or trigger. Previous pin 4e58d18a….
    // Re-pinned by CP-stm-104 v0.9: `applyHistoryWriteIdSchema` adds the nullable state_history.write_id column, called
    // by applySchema and by migration 17 so fresh and migrated DDL match; the slot-16 reader and message generalized to
    // any slot (version 16's output unchanged). No table, index or trigger. Previous pin 03c3cf4a..
    // Then (Confirmation 6 I1) migration 17's number and name live here, and B1 refuses a foreign slot-17 stamp before
    // any drop, delete or reset, as it does slot 16 (read-only). No table, index or trigger. Previous pin 2a5ba551..
    // Re-pinned by CP-stm-106 G1 (U7 Full, sub-class static), which DOES add tables and triggers under its own
    // authority (§2.4.2): five provenance tables (vector_spaces, vector_table_spaces, vector_legacy_provisional,
    // vector_legacy_verdicts, vector_provenance) plus one index, the nine vp_* source triggers with
    // installProvenanceTriggers/assertProvenanceTriggers (reinstalled after every rebuild), migration 18's number,
    // name, predecessors and slot guard. Previous pin 41bfbe0a..
    // Re-pinned at the CP-stm-106 final merge (G1 + G-PERF + idle): G-PERF adds the vector_coverage_log table to
    // migration 18's DDL (COVERAGE_LOG_DDL, interpolated from vector-coverage.ts) and installProvenanceTriggers also
    // installs its 21 vcl_* triggers. Their definitions live in vector-coverage.ts, outside this pin; the stored table
    // and triggers are pinned at run time by tests/read/cp106-coverage-memo.test.ts 'V-21 companion'. Previous pin d64df8a6..
    // Re-pinned by CP-stm-111 (branch Full, 2026-10-28): CORE_DDL's project_files takes the AUTOINCREMENT key itself;
    // applySchema applies migration 19's additive file-layout columns and guards (applyFileLayoutSchema, defined in
    // file-layout-schema.ts) and installFileKeywordTriggers; B1 refuses a foreign slot-19 stamp like 16-18, and
    // re-applies the layout and withholds file-source readiness when it re-creates or finds a stripped file layout.
    // schema.ts declares no new table; 19's additive columns, two indexes and four cp111_* guard triggers are
    // declared in file-layout-schema.ts under CP-111's authority. Previous pin 52dc052b..
    // Re-pinned by CP-stm-113: applySchema consumes the shared file-observation DDL (three STRICT
    // tables and two indexes declared in file-search-observation-schema.ts), and ensureIndexTables
    // refuses a foreign/skipped slot 20 or its missing predecessor before reconstruction and under
    // its existing lock. No CP-062 mechanism changed. Previous pin 15280910..
    // Re-pinned by CP-stm-108 stream B: applySchema consumes migration 21's shared DDL (vector_consumers and
    // vector_family_work, declared in vector-switch-schema.ts, in EXPECTED_TABLES); ensureIndexTables refuses a
    // foreign/skipped slot 21 or its missing predecessor; applyVecSchema and verifySchema become consumer-aware (a
    // purged legacy table is not re-created; named per-space families, declared in space-families.ts, are). No
    // CP-062 mechanism changed. Previous pin aaf38204..
    // Re-pinned by CP-stm-108 stream B checkpoint 2: createLegacyVecTable (nomic's legacy table re-made as a target
    // after its purge) and applyVecSchema marking a re-created active per-space family catching up (a restore). No
    // CP-062 mechanism changed. Previous pin d53f06f1..
    // Re-pinned to the whole schema.ts at CP-stm-108 b8b5955c after reviewing 663a7c02..b8b5955c:
    // 6cffced5 removes obsolete 8B state/file pending-status triggers at provenance install and vec startup
    // (the session trigger stays); c85ad25e merges an unseen rebuild record across a layout-only repair in
    // ensureIndexTables. No other schema-file or literal DDL change. Previous pin 60a865b4..
    // Re-pinned at the CP-stm-108/111 N+2 member after reviewing 444b4a8b..1299fd74 (only 9b9de022): ensureIndexTables'
    // startup probe also reads the three existing project_files query indexes (PROJECT_FILES_INDEX_NAMES) and re-creates
    // any missing one with the unchanged PROJECT_FILES_INDEX_DDL under its existing lock. No new table, index, trigger or
    // DDL text. Previous pin dd31e4c3..
    // Re-pinned by CP-stm-126 C1 (v2 line): ensureIndexTables also refuses a foreign or skipped slot 22, or its missing
    // predecessor 21, before reconstruction and under its existing lock (servedModelSlotConflict, read-only, declared in
    // served-model-schema.ts; state-model:1460). Migration 22's columns and index are not in schema.ts (state-model:2143).
    // No new table, index, trigger or DDL text. Previous pin 45fc803e..
    // Re-pinned by CP-stm-128 C1 (sams-3.x line): ensureIndexTables also refuses a foreign or skipped slot 23 before
    // reconstruction and under its existing lock (entryLinksSlotConflict, read-only, declared in entry-links-schema.ts).
    // Migration 23's column and index are not in schema.ts. No new table, index, trigger or DDL text. Previous pin 9600ed7c..
    // CP-stm-107 M1 moves one existing catalog DDL literal to session-directory.ts, so the reader
    // need not load the schema initializer. Compare the moved literal to the original runtime
    // bytes at 6ca903df as well as pinning the new schema.ts. Previous schema pin 722603f0..
    expect(createHash('sha256').update(source, 'utf8').digest('hex'))
      .toBe('a9713ace86ca1e97547fb1dce9dec78d64d53af1de937ad1716d6c7f43d610a9');
    expect(createHash('sha256').update(SESSION_INDEX_DIRECTORIES_DDL, 'utf8').digest('hex'))
      .toBe('5836a0e8eadc79847dfafabbbb828913202d19f201fda14aa38d7da2c75cc4e9');
  });

  test('files CP-062 CREATED carry no DDL, host-DB access, or Group-B shape', () => {
    // SCOPING, stated because an earlier version of this test got it wrong:
    // V-21's claim is that CP-062 INTRODUCED no such mechanism. That is a claim
    // about what this CP ADDED, not about the entire contents of every file it
    // touched. Scanning all eleven active sources flagged `config.ts` (its own
    // pre-existing DDL), `index.ts` (its legitimate OPENCODE_DB *read* for
    // session indexing) and `tools.ts` (SAMS's own INSERTs) — none of which
    // CP-062 wrote. Whole-file scanning is valid only for files CP-062 created.
    for (const file of CP062_CREATED_SOURCES) {
      const code = codeOnly(readFileSync(join(PACKAGE_ROOT, file), 'utf8'));
      expect({ file, ddl: /CREATE\s+(TABLE|INDEX|TRIGGER|VIEW)/iu.test(code) })
        .toEqual({ file, ddl: false });
      expect({ file, hostDb: /opencode\.db|OPENCODE_DB/u.test(code) })
        .toEqual({ file, hostDb: false });
    }
  });

  test('the message surface is untouched - no part appended to any message', () => {
    // plugin/message.ts is a §10.2 non-edit and the only surface that could
    // append a part to a host message.
    //
    // Re-pinned by CP-stm-076 (collision-proof injection message IDs), CP-stm-077
    // (compaction and undo from host events) and CP-stm-078 (stored start state and
    // notices), which edit message.ts under their own authority. None appends a part to
    // a host message: CP-stm-078 hands notices to OpenCode's writer (H2/H10) or, under
    // "allow", adds a whole SAMS message to the request, as before. Previous pins ef740d72…
    // (SAMS cbf3b6a), 97741aae… (CP-stm-077, SAMS 8e56e32), 23234750… (CP-stm-078
    // readers, SAMS 3f7883a), ef1358d5… (CP-stm-078 notice host, SAMS 99fe621), ffc60c86…
    // (CP-stm-078 DeepSeek review fixes, SAMS fe33ca4), b3f57c64… (GPT-6.1 review fixes, SAMS
    // e5277c6) and d440ced8… (GPT-6.1 closure fixes, SAMS be72482: a removal or completed compaction
    // recorded while SAMS awaits a selection or a store makes that result obsolete — not delivered,
    // confirmed or acknowledged), b907289f… (comment-only correction from the CP-stm-077 audit,
    // SAMS 2dfc99e: a tombstone no longer names the removed count heuristic), 6ea572de… (GPT-6.1
    // closure finding R4, SAMS b0aeafb: while a requested start write is in flight it is the
    // session's only start; an admission supplies its key again; no second write is requested).
    // Re-pinned for the R4 residual: that write is released only by its own answer, not by seeing
    // its key in stored history (an admission saves the same key). CP-062's claim is unchanged:
    // CP-062 itself did not edit this file.
    // Re-pinned by Principal-authorized CP-stm-082 A7: excluded ordinary/adopted sessions
    // share the existing maintenance promise, while normal selection/backup completion stays
    // separate. No hook, message part or cognitive payload is added; T12 exercises that
    // boundary. Previous pin 8839fc4a…; the full-suite guard correctly required this deliberate
    // companion update rather than treating the authorized housekeeping edit as silent.
    // CP-stm-082 audit C1/C2 restores the file's baseline CRLF bytes and skips repeated
    // authority reads after that promise exists. The message-part boundary is unchanged.
    // Previous pin 48557760…; the new raw-byte pin includes both authorized corrections.
    // Re-pinned by CP-stm-085 (B5 roster bridge, B1 shared block wrapper): an optional
    // acquireConfiguredRoster dependency is read inside an already-due selection and passed to
    // getContext; formatStartBlock/formatInjectionPayload call the shared formatStateBlock. No hook,
    // message part or push is added (the diff adds no parts/unshift/push). The file stays uniformly
    // CRLF like its baseline. Previous pin f4e52693…
    // Re-pinned by CP-stm-086 stage A (SAMS 90b429d, a018678): maintenance receives a
    // session-index run starter instead of a provider (D7), and `runStartupBackup` launches a
    // backup Worker it does not await (D8). No hook, message part or payload is added; the
    // first-reply tests in tests/lifecycle/cp086-backup-worker.test.ts exercise that path.
    // Integration-3 composes these two parallel re-pins of f4e52693… (CP-stm-085 13afa3aa…,
    // CP-stm-086 stage A d60ac760…): message.ts is CP-085's file plus exactly CP-086's hunks and
    // CP-086's file plus exactly CP-085's hunks (zero-context hunk bodies compared both ways),
    // so no hook, message part, push or payload is added beyond the two reviewed changes. The
    // file stays uniformly CRLF.
    // CP-stm-107 P1: reviewed diff only forwards optional backupLifetime, preserving CRLF;
    // no message part or Group-B mechanism added. Re-pinned on the final CRLF bytes (F3).
    // CP-stm-107 P3a: optional synchronous stored-snapshot readers, per-view presence token,
    // membership-qualified reconciliation and start-facts decoration. Absent deps retain v1;
    // no hook or message part is appended. Intent checked against the diff and Fable review;
    // message.ts remains uniform CRLF. Previous pin ca9c392f… .
    // CP-stm-107 P3b: forHistory binds an immutable entry/callback; pending receipts
    // cannot confirm rows, and an injected whole-store reader retains a late-event
    // pending key. Without those deps, v1 still clears on removal and uses its exact
    // stored/existing answers. No hook, message part or Group-B mechanism is added
    // here. Intent checked against the diff and the targeted Opus source audit.
    // Re-pinned by CP-stm-094 (SAMS agent/cp-stm-094). Unlike the earlier re-pins, Part A8 DOES add
    // one CP-authorized message part: the federation fault event, at most once per initialized
    // instance, adopted ordinary-primary sessions only (subagents skipped) - `host.store` kind
    // 'event' on a notice host (a refused store stays pending), one pushed injection message on
    // an older host (deliverFederationFault). It is not a Group-B embedding mechanism: no hook,
    // provider, model or embedding payload is involved. Part C replaces the private federation
    // root walk with the posted endpoint (federationEndpoint dep). tests/plugin/notice-host.test.ts
    // 'CP-stm-094 A8' exercises the boundary. The file stays uniformly CRLF. Previous pin 8ab7d301…
    // CP-stm-094 E then replaces the repository-ID readiness dependency (`opencodeProjectId`) with
    // `sessionScopeReady` passed to maintenance; no part, hook or payload. Previous pin 515d3392….
    // CP-stm-107 BN: reviewed final3 + optional P1/P3 seams and the instance-shared F2 holder.
    // Only history-bound clones coordinate in-flight delivery and keep inbox-pending fault text
    // unacknowledged. v1's CP-094 fault part and all default paths stay as at 2e87a36.
    // Targeted Opus audit, raw CRLF check and BN hook controls cover the composed intent;
    // no new Group-B hook, provider or payload. Previous final3 pin 085a4dcf… .
    // CP-stm-107 N2: reviewed 181cf3d3 adds keyed pending revisions only on history-bound native clones;
    // default v1 acknowledgement values stay unchanged. Pin the immutable reviewed Git blob (also at 4ce3f0d0),
    // not a hash derived from the working candidate. These bytes include seven LF-only added lines amid CRLF;
    // no newline normalisation is performed. N2 C1 positive/negative tests cover pending vs delivered rows.
    // Re-pinned by SAMS release item M (K-10): deliverChangeNotice builds the semantic stimulus only when
    // Mode 2 is on, and getRecentTurns scans from the end for its last turns. Both remove work; no hook,
    // message part, push or payload is added. Added lines are CRLF; the seven LF-only lines are unchanged.
    // tests/host/v2/release-m.test.ts K-10 covers both. Previous pin f34a30f8.
    const source = readFileSync(join(SRC_ROOT, 'plugin', 'message.ts'), 'utf8');
    expect(createHash('sha256').update(source, 'utf8').digest('hex'))
      .toBe('a535d9c0b92c6c5dab10bf33307ba7dd958be2dbd52eeebebb89dfa0b0a971c3');
  });

  test('the registered hook set is frozen - none added', () => {
    const code = codeOnly(readFileSync(join(SRC_ROOT, 'plugin', 'index.ts'), 'utf8'));
    const keys = [...code.matchAll(/^\s{4}('[\w.]+'|tool|config|event|auth)\s*:/gmu)]
      .map(m => m[1].replace(/'/gu, '')).sort();
    // Equality against a non-empty frozen set is self-calibrating: a broken
    // extractor yields [] and fails rather than passing vacuously.
    expect(keys).toEqual([...FROZEN_HOOK_KEYS].sort());
  });

  test('the new CP-062 modules register no hook and append no message part', () => {
    const newModules = [
      join('src', 'core', 'embedding-health.ts'),
      join('src', 'core', 'embedding-operational-log.ts'),
      join('src', 'write', 'embedding-process-guard.ts'),
    ];
    for (const file of newModules) {
      const code = codeOnly(readFileSync(join(PACKAGE_ROOT, file), 'utf8'));
      expect({ file, hook: /experimental\.chat|\.transform\s*[:=]|registerHook/u.test(code) })
        .toEqual({ file, hook: false });
      expect({ file, part: /parts\.push|message\.parts|appendPart/u.test(code) })
        .toEqual({ file, part: false });
    }
  });

  test('the agent-reachable tool set is frozen - none added', () => {
    const code = codeOnly(readFileSync(join(SRC_ROOT, 'plugin', 'tools.ts'), 'utf8'));
    const names = [...code.matchAll(/^\s*tools\.(\w+)\s*=/gmu)].map(m => m[1]).sort();
    expect(names).toEqual([...FROZEN_TOOL_NAMES].sort());
  });

  test('no new config key was introduced', () => {
    const code = codeOnly(readFileSync(join(SRC_ROOT, 'plugin', 'config.ts'), 'utf8'));
    // CP-062 adds no config key of any kind (§10.8). Its vocabulary must not
    // appear as a configuration surface.
    for (const forbidden of ['embedding_unavailable', 'oplog', 'toast', 'availability', 'watchdog']) {
      expect({ forbidden, present: code.includes(forbidden) }).toEqual({ forbidden, present: false });
    }
  });

  test('CP-062 persists no incident record, ledger, or quarantine state', () => {
    // Same scoping rule as above: only files CP-062 created. The visibility
    // path writes exactly one thing anywhere — the content-free operational
    // log — and it is a FILE, not a database row.
    for (const file of CP062_CREATED_SOURCES) {
      const code = codeOnly(readFileSync(join(PACKAGE_ROOT, file), 'utf8'));
      const groupB = /INSERT\s+INTO|incident_record|attempt_ledger|quarantine|reconcile[A-Z]/u.test(code);
      expect({ file, groupB }).toEqual({ file, groupB: false });
    }
    // And the one persisted artefact is a bounded file under the SAMS log root.
    const oplog = codeOnly(readFileSync(
      join(SRC_ROOT, 'core', 'embedding-operational-log.ts'), 'utf8'));
    expect(oplog.includes('samsLogRoot()')).toBe(true);
    expect(/Database|db\.(prepare|run|exec)/u.test(oplog)).toBe(false);
  });
});
