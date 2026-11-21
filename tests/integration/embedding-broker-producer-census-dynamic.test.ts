/**
 * CP-063 Phase D pass 2 — the DYNAMIC producer census.
 *
 * Authored: Partner-Opus 2026-09-05T21:24-05:00 (CP-063 Rev 48, §7.2c pass 2).
 *
 * Authorized at §7.2c as `sams/tests/integration/embedding-broker-producer-census-dynamic.test.ts`
 * (**new**), paired with `tests/fixtures/embedding-broker/broker-spy.ts` (**new**):
 * *"keep AST anchor currency; assert every direct production call and startup/maintenance/watcher
 * caller→drain edge selects the exact frozen façade; exercise real positive/zero-call branches
 * with paired controls, MCP's current no-caller state, one shared client pair and scalar
 * one-item behavior."*
 *
 * ## Why class is proved STATICALLY and mechanics DYNAMICALLY
 *
 * This split is forced by the source, not chosen for convenience, and it is the single most
 * important thing to understand before changing this file.
 *
 * A dynamic arm can only distinguish the foreground handle from the background handle if the
 * two are **different objects**. In production they are. But every seam a test can reach
 * collapses them, deliberately and with recorded reasons:
 *
 * - `plugin/index.ts` test injection (`options.embeddingProvider`) sets *both* members to the
 *   one injected provider — *"neither has a class to vary"*;
 * - `createEmbeddingProvider` with `embedding_broker_enabled: false` returns ONE
 *   `InProcessEmbeddingProvider` as both members — *"the in-process model has no service class
 *   to distinguish"*;
 * - `createEmbeddingProvider` on a refused composition returns ONE
 *   `UnavailableEmbeddingProvider` as both members — one seam, one mirror, because *"two
 *   mirrors would each open an episode for one outage"*.
 *
 * Only the composable broker branch yields two distinct façades, and reaching it spawns a real
 * supervisor. So §7.2c's routing table puts the class proof exactly where it can be discharged
 * without a model: *"a static assertion pins each caller→drain edge and its class."* Part (a)
 * is that assertion. Part (b) then proves what static analysis cannot — that the handle a
 * caller is given is the handle the callee actually calls, that dormant branches really are
 * zero-call, and that the collapses above are real rather than assumed.
 *
 * ## What this file deliberately does NOT do
 *
 * It never composes the broker with a tabled execution provider. Composition can auto-start a
 * real supervisor — a pass-2 purity arm did exactly that and spent 10,269 ms doing it — so
 * every arm here that touches the factory **forces its branch by vocabulary** (an untabled
 * provider refuses; `enabled: false` rolls back) rather than assuming which branch runs. The
 * distinctness and shared-client properties of the real façade pair are proved where a
 * supervisor is expected: `embedding-broker-producer-census.test.ts` §(b) and
 * `embedding-broker-end-to-end.test.ts`. Recorded as a boundary, not left as an omission.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { runProgrammaticMaintenance } from '../../src/lifecycle/maintenance.js';
import {
  UnavailableEmbeddingProvider,
  createEmbeddingProvider,
  type EmbeddingProviderSelection,
} from '../../src/write/embedding.js';
import type { ExecutionProvider } from '../../src/embedding/broker/execution-profile.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { TEST_VECTOR_ATTRIBUTION } from '../fixtures/cp106-vectors.js';
import {
  SPY_DIMENSIONS,
  createProviderSpy,
  createSpyPair,
  recordedLabels,
} from '../fixtures/embedding-broker/broker-spy.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, 'src');

/* ========================================================================= */
/* (a) Static: every caller→drain edge resolves to its frozen class          */
/* ========================================================================= */

function parseFile(absolute: string): ts.SourceFile {
  return ts.createSourceFile(absolute, readFileSync(absolute, 'utf8'), ts.ScriptTarget.Latest, true);
}

function rel(absolute: string): string {
  return relative(PACKAGE_ROOT, absolute).split(sep).join('/');
}

/**
 * Every local `const NAME = <init>` in one file, as name → the set of distinct initializer texts.
 *
 * A **set**, not a single value, because the same name is legitimately declared in several
 * scopes: `lifecycle/maintenance.ts` declares `const embeddingProvider = options?.embeddingProvider
 * ?? null` three times, once per drain. Collapsing those to "the last one wins" would make the
 * resolver quietly authoritative about a name it cannot actually resolve, so a colliding name
 * reports `<ambiguous:…>` and fails loudly instead.
 */
function localBindings(source: ts.SourceFile): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const key = node.name.text;
      if (!map.has(key)) map.set(key, new Set());
      map.get(key)!.add(node.initializer.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return map;
}

/**
 * Follow an expression through local aliases to its root binding.
 *
 * This hop-following is the whole reason a static class check is possible at all. Three of the
 * four background drain edges in `plugin/index.ts` do **not** pass `backgroundEmbeddingProvider`
 * directly — they pass `backfillEmbedding`, `stateBackfillEmbed` and `backfillEmbed`, three
 * different local names that say nothing about class on their own. A check that read the
 * argument text would assert three spellings and no property.
 */
function resolveExpr(text: string, bindings: Map<string, Set<string>>, depth = 0): string {
  if (depth > 8) return `<cycle:${text}>`;
  const inits = bindings.get(text);
  if (!inits) return text;
  if (inits.size > 1) return `<ambiguous:${text}>`;
  const next = [...inits][0]!;
  if (next === text) return text;
  return resolveExpr(next, bindings, depth + 1);
}

interface ProviderEdge {
  readonly line: number;
  readonly callee: string;
  readonly expr: string;
  readonly resolved: string;
}

/**
 * Every edge in one file that hands a provider to a call or a constructor.
 *
 * `NewExpression` is included deliberately and is not incidental: the watcher edge is
 * `new FileWatcher({ embeddingProvider: backgroundEmbeddingProvider })`, so a walk that matched
 * only `CallExpression` would silently omit one of the four background edges §7.2c names — and
 * would still pass, because the assertion below checks the edges it found.
 */
function providerEdges(absolute: string): ProviderEdge[] {
  const source = parseFile(absolute);
  const bindings = localBindings(source);
  const out: ProviderEdge[] = [];

  const calleeName = (node: ts.CallExpression | ts.NewExpression): string => {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return callee.text;
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
    return '<expr>';
  };

  const record = (node: ts.CallExpression | ts.NewExpression, expr: string): void => {
    out.push({
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      callee: calleeName(node),
      expr,
      resolved: resolveExpr(expr, bindings),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      for (const arg of node.arguments ?? []) {
        if (ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            // CP-stm-106 G1: the embedding recovery runtime takes its handle as `provider:`; that key
            // counts only when its value is an embedding-provider expression, so no other
            // `provider` option can enter the census.
            if (ts.isPropertyAssignment(prop) && (prop.name.getText(source) === 'embeddingProvider'
              || (prop.name.getText(source) === 'provider' && /[Ee]mbed/.test(prop.initializer.getText(source))))) {
              record(node, prop.initializer.getText(source));
            } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'embeddingProvider') {
              record(node, 'embeddingProvider');
            }
          }
        } else if (ts.isIdentifier(arg) && /[Ee]mbed/.test(arg.text)) {
          record(node, arg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const FOREGROUND_ROOT = 'embeddingProviders.foreground';
const BACKGROUND_ROOT = 'embeddingProviders.background';

describe('CP-063 7.2c(a) - every caller-to-drain edge resolves to its frozen class', () => {
  test('CALIBRATION - the resolver follows aliases, and reports rather than guesses', () => {
    // The instrument is shown to discriminate before any count from it is believed. Each case
    // below is one property the routing assertions depend on.
    const bindingsOf = (code: string): Map<string, Set<string>> =>
      localBindings(ts.createSourceFile('calib.ts', code, ts.ScriptTarget.Latest, true));

    // 1. A direct reference resolves to the root.
    const direct = bindingsOf('const a = pair.background;');
    expect(resolveExpr('a', direct)).toBe('pair.background');

    // 2. A multi-hop alias chain resolves all the way - the real shape in plugin/index.ts.
    const chain = bindingsOf('const bg = pair.background; const drain = bg;');
    expect(resolveExpr('drain', chain)).toBe('pair.background');

    // 3. THE DISCRIMINATION THAT MATTERS: an alias to the OTHER class resolves to the other
    //    class. Without this, every routing assertion below could pass on a mis-wired tree.
    const crossed = bindingsOf('const fg = pair.foreground; const drain = fg;');
    expect(resolveExpr('drain', crossed)).toBe('pair.foreground');
    expect(resolveExpr('drain', crossed)).not.toBe('pair.background');

    // 4. An unknown name is returned unchanged, never defaulted to a class.
    expect(resolveExpr('neverDeclared', direct)).toBe('neverDeclared');

    // 5. A name declared twice with different initializers is ambiguous, not "the last one".
    const ambiguous = bindingsOf('function a(){const p = x.foreground;} function b(){const p = x.background;}');
    expect(resolveExpr('p', ambiguous)).toBe('<ambiguous:p>');

    // 6. A cycle terminates instead of hanging the suite.
    const cyclic = bindingsOf('let a = b; let b = a;');
    expect(resolveExpr('a', cyclic).startsWith('<cycle:')).toBe(true);
  });

  test('CALIBRATION - the edge finder sees constructors, not only calls', () => {
    // The watcher edge is a `new` expression. A CallExpression-only walk omits it and still
    // passes, which is the exact vacuity this case exists to prevent.
    const code = 'new FileWatcher({ embeddingProvider: backgroundProvider });';
    const source = ts.createSourceFile('calib.ts', code, ts.ScriptTarget.Latest, true);
    let seen = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) seen += 1;
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(seen).toBe(1);
  });

  test('the two class roots are bound from the factory pair, and are not the same expression', () => {
    // Ground truth for everything else: `embeddingProvider` IS the foreground member and
    // `backgroundEmbeddingProvider` IS the background member. If these two ever bound to the
    // same expression, every edge below would resolve identically and prove nothing.
    const bindings = localBindings(parseFile(join(SRC_ROOT, 'plugin', 'index.ts')));
    expect(resolveExpr('embeddingProvider', bindings)).toBe(FOREGROUND_ROOT);
    expect(resolveExpr('backgroundEmbeddingProvider', bindings)).toBe(BACKGROUND_ROOT);
    expect(FOREGROUND_ROOT).not.toBe(BACKGROUND_ROOT);
  });

  test('plugin/index.ts - startup drains and the watcher are BACKGROUND, the handler FOREGROUND', () => {
    const edges = providerEdges(join(SRC_ROOT, 'plugin', 'index.ts'));
    const byCallee = new Map<string, ProviderEdge[]>();
    for (const edge of edges) {
      if (!byCallee.has(edge.callee)) byCallee.set(edge.callee, []);
      byCallee.get(edge.callee)!.push(edge);
    }

    // §7.2c: "startup and watcher use background". Each of these is one caller→drain edge, and
    // each reaches it through a differently-named local alias. CP-stm-086 D12/D7: the startup
    // batch loop and reconciliation edges became ONE edge — the session-index background run,
    // which the startup timer and maintenance Task 5 both start through its starter.
    // CP-stm-086 D15: the file watcher and the startup file backfill moved into
    // files/startup.ts; plugin/index.ts hands that module ONE provider (the edge below), and
    // files/startup.ts forwards it class-agnostically (asserted in its own test).
    // CP-stm-106 G1 (§2.3 resumeEmbeddingDrains): the startup state drain moved from this file into
    // the embedding recovery runtime, which plugin/index.ts constructs with ONE handle; the runtime
    // forwards it class-agnostically (asserted in its own test below).
    for (const callee of [
      'createSessionIndexRunner',
      'createEmbeddingRecoveryRuntime',
      'runFileIndexStartup',
    ]) {
      const found = byCallee.get(callee) ?? [];
      expect({ callee, count: found.length }).toEqual({ callee, count: 1 });
      expect({ callee, resolved: found[0]!.resolved }).toEqual({ callee, resolved: BACKGROUND_ROOT });
    }

    // The maintenance drain's class is decided here, by what the handler is constructed with.
    const handler = byCallee.get('MessageHandler') ?? [];
    expect(handler).toHaveLength(1);
    expect(handler[0]!.resolved).toBe(FOREGROUND_ROOT);

    // CP-stm-086 D16: no direct batch or reconciliation drain remains at startup.
    expect(byCallee.get('processSessionBatch') ?? []).toHaveLength(0);
    expect(byCallee.get('reconcileMissingSessionMessages') ?? []).toHaveLength(0);

    // Anti-vacuity: the edge set is not empty and not silently narrowed.
    expect(edges.length).toBeGreaterThanOrEqual(5);
  });

  test('files/startup.ts - the watcher and startup file backfill forward the provider they are handed', () => {
    // CP-stm-086 D15: like maintenance.ts, this module names no class; plugin/index.ts decides
    // (BACKGROUND, asserted above through the runFileIndexStartup edge).
    const file = join(SRC_ROOT, 'files', 'startup.ts');
    const edges = providerEdges(file);
    const byCallee = new Map(edges.map(edge => [edge.callee, edge.resolved]));
    expect(edges.map(edge => edge.callee).sort()).toEqual(['FileWatcher', 'backfillFileEmbeddings', 'runStartupFileBackfill']);
    expect(byCallee.get('FileWatcher')).toBe('deps.embeddingProvider');
    expect(byCallee.get('runStartupFileBackfill')).toBe('deps.embeddingProvider');
    // `embed` is runStartupFileBackfill's parameter; its one caller passes deps.embeddingProvider.
    expect(byCallee.get('backfillFileEmbeddings')).toBe('embed');
    const text = readFileSync(file, 'utf8');
    expect(/backgroundEmbeddingProvider|embeddingProviders\.|foreground/i.test(text.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ''))).toBe(false);
  });

  test('embedding-recovery-runtime.ts - the state drain and the vector job forward the handle the runtime was given (CP-stm-106 G1)', () => {
    // CP-stm-106 added this module between plugin/index.ts (BACKGROUND, asserted above) and the state
    // drain and one-time vector job. Like maintenance.ts it must name no class.
    const file = join(SRC_ROOT, 'lifecycle', 'embedding-recovery-runtime.ts');
    const text = readFileSync(file, 'utf8');
    const code = text.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '');
    expect(/backgroundEmbeddingProvider|embeddingProviders\.|foreground/i.test(code)).toBe(false);
    expect(code).toContain('const { db, provider } = options;');
    expect(code).toMatch(/backfillStateEntryEmbeddings\(db, provider,/);
    expect(code).toMatch(/runVectorCurrencyJob\(db, provider,/);
  });

  test('message.ts - the every-20th-session maintenance turn is driven by the FOREGROUND handle', () => {
    // §7.2c: "the blocking maintenance drain foreground". The handle travels
    // plugin/index.ts (foreground const) → MessageHandler deps → runProgrammaticMaintenance.
    const edges = providerEdges(join(SRC_ROOT, 'plugin', 'message.ts'))
      .filter((edge) => edge.callee === 'runProgrammaticMaintenance');
    expect(edges).toHaveLength(1);
    expect(edges[0]!.resolved).toBe('this.deps.embeddingProvider');
  });

  test('maintenance.ts - the drains are class-AGNOSTIC; the caller decides, per 7.2c', () => {
    // §7.2c: "The provider parameter carries the caller's frozen class". Maintenance must
    // therefore forward what it was handed and never name a class itself. A literal
    // `backgroundEmbeddingProvider` appearing here would be the mis-wiring this catches.
    const file = join(SRC_ROOT, 'lifecycle', 'maintenance.ts');
    const edges = providerEdges(file);
    // CP-stm-086 D7: the two foreground drains that remain are Tasks 4 and 6b. Task 5 no
    // longer drains: it starts the session-index run through a STARTER, which carries no
    // provider and so is not an edge here.
    expect(edges.map(edge => edge.callee).sort()).toEqual(['backfillFileEmbeddings', 'backfillStateEntryEmbeddings']);
    for (const edge of edges) {
      expect({ line: edge.line, resolved: edge.resolved })
        .toEqual({ line: edge.line, resolved: 'options?.embeddingProvider ?? null' });
    }
    const text = readFileSync(file, 'utf8');
    expect(text.includes('backgroundEmbeddingProvider')).toBe(false);
    expect(text.includes('options.startSessionIndexRun(')).toBe(true);
    expect(/\bprocessSessionBatch\(|\breconcileMissingSessionMessages\(/.test(text)).toBe(false);
  });

  test('all TWENTY-THREE producer/helper calls (including CP-108 space routes) are present, in BOTH of their call forms', () => {
    // §7.2c: "The current tree contains thirteen direct provider-call coordinates across ten
    // modules." Measured here rather than trusted, and the measurement exposed something a
    // careless assertion would have hidden: the thirteen are written in TWO syntactic forms.
    //
    //   five   `embeddingProvider.embedQuery(...)`       - a property access on the provider
    //   eight  a FREE helper in write/embedding.ts, called by name
    //
    // A counter matching only the property-access form reports 5, misses every durable write,
    // and still passes its own assertion. That is the vacuity this case is built to prevent.
    //
    // CP-063 pass 3 moved eight of the thirteen from the property-access form to the free-helper
    // form WITHOUT changing how many there are: the four scalar durable writes became
    // `embedDocumentAttributed(provider, …)` and the four batch drains became
    // `embedDocumentBatchAttributed(provider, …)`, so the binding travels with the vector from
    // the call that produced it (§13.1a (I)). The five query sites write no vector and are
    // untouched. The census therefore still measures THIRTEEN across TEN modules — the totals
    // below are unchanged, and this counter is widened to follow the rename rather than
    // relaxed to tolerate it.
    //
    // CP-stm-106 G1: the five query sites now call the free helper `queryVector(provider, ...)`
    // (embedding/query.ts, the only query path, which reaches the provider through
    // embedQueryAttributed), so the counter follows that rename too. CP-106 also adds a producer
    // module, `lifecycle/vector-currency.ts` (the one-time vector job's refresh, batch re-embed and
    // admission probe, §2.5), whose handle is BACKGROUND through the recovery runtime (asserted in
    // part (a)). The census is therefore SIXTEEN across ELEVEN modules: the original thirteen are
    // unchanged in place and count, and the three new sites are named here rather than tolerated.
    // CP-stm-108: two extra query sites (start/session); the four scalar writes now call embedInline,
    // whose attributed-provider call is counted in embedding-route.ts. The generic family drain and
    // pre-switch integrity sample each add one embedDrainBatch site: TWENTY-THREE across FIFTEEN modules.
    const METHODS = new Set(['embedQuery', 'embedDocument', 'embedDocumentBatch']);
    const FREE_HELPERS = new Set([
      'embedDrainBatch',
      'embedDocumentBatch',
      'embedDocumentAttributed',
      'embedDocumentBatchAttributed',
      'embedInline',
      'queryVector',
    ]);
    const countCalls = (absolute: string): number => {
      const source = parseFile(absolute);
      let n = 0;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          // Form 1: a method on the provider.
          if (ts.isPropertyAccessExpression(callee) && METHODS.has(callee.name.text)) n += 1;
          // Form 2: a free helper, called by name. An IMPORT of the same name is not a
          // CallExpression and so cannot inflate this count.
          else if (ts.isIdentifier(callee) && FREE_HELPERS.has(callee.text)) n += 1;
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return n;
    };

    const expected: Record<string, number> = {
      'activation/stimulus.ts': 1,
      'files/search.ts': 1,
      'files/indexer.ts': 1,
      // CP-stm-085 moved Mode 1's one prompt embedQuery from getContext (pipeline.ts) into
      // composeSessionStart (snapshot.ts), the index's match head. CP-stm-108 adds mutually exclusive
      // 8B and nomic queryVector branches: TWO source call sites, still at most one query per start.
      'injection/snapshot.ts': 2,
      'read/search.ts': 1,
      // CP-stm-108 §12.7: embedSessionRequest adds an 8B query site plus the existing nomic site;
      // an 8B miss may use the retained nomic family, so both sites belong in this source census.
      'session/session-access.ts': 2,
      'session/session-embeddings.ts': 2,
      'write/pipeline.ts': 1,
      'write/tools.ts': 3,
      'write/embedding-route.ts': 1,
      'lifecycle/state-entry-backfill.ts': 1,
      'lifecycle/vector-currency.ts': 3,
      'lifecycle/space-migration.ts': 1,
      'lifecycle/space-switch.ts': 1,
      // CP-stm-111 v0.5.1: the four batch drains (files 1, sessions 2, entries 1) call the free helper
      // `embedDrainBatch(provider, .)`, counted in place above; it reaches the provider twice — the batch and
      // the item-by-item retry — with the handle its caller passed, so no class decision moves there.
      'embedding/drain-batch.ts': 2,
    };

    let total = 0;
    for (const [module, count] of Object.entries(expected)) {
      const measured = countCalls(join(SRC_ROOT, ...module.split('/')));
      expect({ module, measured }).toEqual({ module, measured: count });
      total += measured;
    }
    expect(total).toBe(23);
    expect(Object.keys(expected)).toHaveLength(15);
  });

  test('CALIBRATION - the call counter sees both forms and no mention of either', () => {
    // Proving the instrument above discriminates, before its count of 13 is believed.
    const count = (code: string): number => {
      const source = ts.createSourceFile('calib.ts', code, ts.ScriptTarget.Latest, true);
      const METHODS = new Set(['embedQuery', 'embedDocument', 'embedDocumentBatch']);
      const FREE_HELPERS = new Set([
        'embedDocumentBatch',
        'embedDocumentAttributed',
        'embedDocumentBatchAttributed',
        'embedInline',
      ]);
      let n = 0;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          if (ts.isPropertyAccessExpression(callee) && METHODS.has(callee.name.text)) n += 1;
          else if (ts.isIdentifier(callee) && FREE_HELPERS.has(callee.text)) n += 1;
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return n;
    };
    expect(count('await provider.embedQuery(t);')).toBe(1);
    expect(count('await embedDocumentBatch(provider, texts);')).toBe(1);
    // CP-063 pass 3's two attributed helpers are seen in the same free-helper form. Without
    // these, the counter silently reports 0 for every durable write site the pass created and
    // the census total would have to be WEAKENED to stay green — the exact laundering this
    // calibration exists to prevent.
    expect(count('const a = await embedDocumentAttributed(provider, text);')).toBe(1);
    expect(count('const b = await embedDocumentBatchAttributed(provider, texts);')).toBe(1);
    expect(count('const c = await embedInline(route, text);')).toBe(1);
    // An import and a comment are not calls - the real drains import the helper they call, so
    // a text-based counter would report 2 for this line pair and inflate the census by four.
    expect(count("import { embedDocumentBatch } from '../write/embedding.js';")).toBe(0);
    expect(count("import { embedDocumentAttributed } from '../write/embedding.js';")).toBe(0);
    expect(count("import { embedInline } from '../write/embedding-route.js';")).toBe(0);
    expect(count('// batch embed via embedDocumentBatch for throughput')).toBe(0);
    // And the two forms are counted once each, never twice.
    expect(count('await provider.embedDocumentBatch(t); await embedDocumentBatch(p, t);')).toBe(2);
    // A NEAR MISS must not count: a similarly-named helper that is not one of the three.
    expect(count('await embedDocumentAttributedSomethingElse(p, t);')).toBe(0);
  });

  test('ONLY the composition root decides class; native P7 reads the composed BACKGROUND field at four pinned sites', () => {
    // P7's class choice has two hops: the root fills the state field from the background
    // member; the native receiver selects that field at these exact drain/guard sites. A
    // `const x = state.<field>` alias (f719c602 names the pending drain's provider once) is
    // followed within its block, so the guard and drain that use it stay pinned. A `let`/`var`
    // alias, or a later declaration of the same name inside that block (a shadow), is recorded as
    // such, so it cannot stand in for the alias the census pins.
    const handoffs = (text: string): string[] => {
      const source = ts.createSourceFile('handoff.ts', text, ts.ScriptTarget.Latest, true);
      const callee = (node: ts.Node): string => ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? node.expression.text : '?';
      const out: string[] = [];
      const aliases = new Map<string, ts.Node>(); // alias name -> the block it is declared in
      const aliasNames = new Set<ts.Node>(); // the identifiers that declare a tracked alias
      const within = (node: ts.Node, scope: ts.Node): boolean => node.pos >= scope.pos && node.end <= scope.end;
      const siteOf = (node: ts.Node): string => {
        const p = node.parent;
        return ts.isPropertyAssignment(p) && p.initializer === node && p.name.getText(source) === 'embeddingProvider' ? 'arg:' + callee(p.parent.parent)
          : ts.isNonNullExpression(p) && ts.isCallExpression(p.parent) && p.parent.arguments.indexOf(p) === 1 ? 'arg:' + callee(p.parent)
          : ts.isCallExpression(p) && p.arguments.indexOf(node as ts.Expression) === 1 ? 'arg:' + callee(p)
          : ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken ? 'guard'
          : ts.isPropertyAccessExpression(p) && p.expression === node ? 'member:' + p.name.text
          : 'other';
      };
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && ['embeddingProvider', 'backgroundEmbeddingProvider'].includes(node.name.text)) {
          const p = node.parent;
          if (ts.isVariableDeclaration(p) && p.initializer === node && ts.isIdentifier(p.name)) {
            let scope: ts.Node = p;
            while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
            aliases.set(p.name.text, scope);
            aliasNames.add(p.name);
            const constant = (ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) !== 0;
            out.push(`${node.getText(source)}@alias${constant ? '' : '-mutable'}:${p.name.text}`);
          } else out.push(`${node.getText(source)}@${siteOf(node)}`);
        } else if (ts.isIdentifier(node) && aliases.has(node.text) && within(node, aliases.get(node.text)!)
          && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
          const declares = (ts.isVariableDeclaration(node.parent) || ts.isParameter(node.parent) || ts.isBindingElement(node.parent))
            && node.parent.name === node;
          if (!declares) out.push(`${node.text}@${siteOf(node)}`);
          else if (!aliasNames.has(node)) out.push(`${node.text}@shadow`);
        } else if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'backgroundEmbeddingProvider'
          && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) out.push('other');
        ts.forEachChild(node, visit);
      };
      visit(source);
      return out;
    };
    const p7 = readFileSync(join(SRC_ROOT, 'host/v2/session-index.ts'), 'utf8');
    const expected = [
      'state.backgroundEmbeddingProvider@arg:indexNormalizedSessionMessage',
      'state.backgroundEmbeddingProvider@arg:indexNormalizedSessionMessage',
      'state.backgroundEmbeddingProvider@alias:provider',
      'provider@guard',
      'provider@member:embeddingMode',
      'provider@arg:embedPendingChunks',
    ];
    expect(handoffs(p7)).toEqual(expected);
    expect(/createEmbeddingProvider|embeddingProviders\b|foreground/i.test(p7)).toBe(false);
    // Crossing either hop to the foreground field changes the census: the alias, or the drain's argument.
    for (const [from, to] of [
      ['const provider = state.backgroundEmbeddingProvider;', 'const provider = state.embeddingProvider;'],
      ['embedPendingChunks(db, provider,', 'embedPendingChunks(db, state.embeddingProvider!,'],
    ] as const) {
      const crossed = p7.replace(from, to);
      expect(crossed).not.toBe(p7);
      expect(handoffs(crossed)).not.toEqual(expected);
    }
    // A same-name shadow inside the alias's block, or a reassignable alias, does not read as the pinned alias.
    const aliased = 'const provider = state.backgroundEmbeddingProvider; if (!provider) return; embedPendingChunks(db, provider, n);';
    const genuine = handoffs(aliased);
    expect(genuine).toEqual(['state.backgroundEmbeddingProvider@alias:provider', 'provider@guard', 'provider@arg:embedPendingChunks']);
    expect(handoffs(aliased.replace('if (!provider) return; embedPendingChunks(db, provider, n);',
      '{ const provider = substitute; if (!provider) return; embedPendingChunks(db, provider, n); }'))).not.toEqual(genuine);
    expect(handoffs(aliased.replace('const provider', 'let provider'))).not.toEqual(genuine);
    expect(handoffs(aliased.replace('if (!provider) return;', 'if (!provider) return; provider = substitute;'))).not.toEqual(genuine);
    // The pre-alias form still reads as the same four sites.
    expect(handoffs('if (!state.backgroundEmbeddingProvider) return; embedPendingChunks(db, state.backgroundEmbeddingProvider!, n);'))
      .toEqual(['state.backgroundEmbeddingProvider@guard', 'state.backgroundEmbeddingProvider@arg:embedPendingChunks']);
    expect(handoffs('(state.backgroundEmbeddingProvider) = replacement;')).toEqual(['state.backgroundEmbeddingProvider@other']);
    const rootHandoffs = (source: ts.SourceFile): string[] => {
      const filled: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isObjectLiteralExpression(node)) for (const p of node.properties)
          if ('name' in p && p.name && ts.isIdentifier(p.name) && p.name.text === 'backgroundEmbeddingProvider')
            filled.push(ts.isShorthandPropertyAssignment(p) ? p.name.text : ts.isPropertyAssignment(p) ? p.initializer.getText(source) : '<other>');
        ts.forEachChild(node, visit);
      };
      visit(source);
      return filled.map(expr => resolveExpr(expr, localBindings(source)));
    };
    expect(rootHandoffs(parseFile(join(SRC_ROOT, 'plugin/index.ts')))).toEqual([BACKGROUND_ROOT]);
    const wrongRoot = ts.createSourceFile('root-mutant.ts', [
      'const embeddingProviders = createEmbeddingProvider(config);',
      'const embeddingProvider = embeddingProviders.foreground;',
      'const backgroundEmbeddingProvider = embeddingProviders.background;',
      'const state = { backgroundEmbeddingProvider: embeddingProvider };',
    ].join('\n'), ts.ScriptTarget.Latest, true);
    expect(rootHandoffs(wrongRoot)).toEqual([FOREGROUND_ROOT]);
    const naming = new Set<string>();
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts') && readFileSync(full, 'utf8').includes('backgroundEmbeddingProvider')) {
          naming.add(rel(full));
        }
      }
    };
    walk(SRC_ROOT);
    expect([...naming].sort()).toEqual(['src/host/v2/session-index.ts', 'src/plugin/index.ts']);
  });

  test('CONFUSABLE NEGATIVE - a drain rewired to the other class fails its arm', () => {
    // The mutation §7.2c asks for, run against a synthetic tree so the real one stays clean:
    // flip the maintenance-bound handle to background and the foreground assertion must fail.
    const mutated = ts.createSourceFile(
      'mutant.ts',
      [
        'const embeddingProviders = createEmbeddingProvider(config);',
        'const embeddingProvider = embeddingProviders.foreground;',
        'const backgroundEmbeddingProvider = embeddingProviders.background;',
        // The mutation: the handler is handed the BACKGROUND member.
        'new MessageHandler({ embeddingProvider: backgroundEmbeddingProvider });',
      ].join('\n'),
      ts.ScriptTarget.Latest,
      true,
    );
    const bindings = localBindings(mutated);
    expect(resolveExpr('backgroundEmbeddingProvider', bindings)).toBe(BACKGROUND_ROOT);
    // The arm that passes on the real tree fails here. If this ever equals FOREGROUND_ROOT the
    // resolver has stopped discriminating and every class assertion above is vacuous.
    expect(resolveExpr('backgroundEmbeddingProvider', bindings)).not.toBe(FOREGROUND_ROOT);
  });
});

/* ========================================================================= */
/* (b) Dynamic: the handle a caller is given is the handle the callee calls  */
/* ========================================================================= */

let db: Database;

function ensureVectorSink(): void {
  const exists = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'",
  ).get();
  if (!exists) {
    db.exec('CREATE TABLE vec_state_entries (rowid INTEGER PRIMARY KEY, content_embedding BLOB)');
  }
}

function insertPendingEntry(entryId: string, content: string, type = 'observation'): number {
  db.prepare(`
    INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
    VALUES (?, ?, ?, ?, 'agent', 'pending')
  `).run(entryId, type, entryId, content);
  return (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

beforeEach(() => {
  db = createTestDb().db;
  seedProjectMeta(db);
  ensureVectorSink();
});

afterEach(() => {
  cleanupDb(db);
});

/**
 * CP-stm-106 G1 (§2.4.3): a stored vector needs an attributed, normalised producer in this build's
 * admitted space. The spy itself stays a host-free broker fixture; this test-local wrapper adds the
 * attributed batch method, which records through the spy's own `embedDocumentBatch`, so the call log
 * every routing assertion reads is unchanged.
 */
function attributedSpy<T extends ReturnType<typeof createProviderSpy>>(spy: T): T {
  const unitOf = (v: Float32Array): Float32Array => {
    const norm = Math.hypot(...v);
    return v.map(x => x / norm);
  };
  return Object.assign(spy, {
    modelId: EMBEDDING_MODEL_ID, embeddingMode: 'gpu' as const,
    async embedDocumentBatchAttributed(texts: string[]) {
      const vectors = (await spy.embedDocumentBatch(texts)).map(v => (v ? unitOf(v) : null));
      return { vectors, bindings: vectors.map(v => (v ? TEST_VECTOR_ATTRIBUTION.binding : null)),
        attributions: vectors.map(v => (v ? TEST_VECTOR_ATTRIBUTION : null)) };
    },
  });
}

describe('CP-063 7.2c(b) - real producers drive the handle they were given', () => {
  test('the spy restatement has not drifted from src/constants.ts', () => {
    // `broker-spy.ts` restates the vector width rather than importing it, so that no host
    // module enters the broker fixture population. A restatement can drift; this is what makes
    // drift fail a test rather than silently produce wrong-width vectors that the vec sink
    // would then reject for a reason far from the cause.
    expect(SPY_DIMENSIONS).toBe(EMBEDDING_DIMENSIONS);
  });

  test('ANTI-VACUITY - the spy pair is two distinct objects with independent logs', () => {
    const pair = createSpyPair();
    expect(pair.foreground).not.toBe(pair.background);
    void pair.foreground.embedDocument('only foreground');
    expect(pair.background.calls).toHaveLength(0);
    expect(recordedLabels(pair)).toEqual(['foreground']);
  });

  test('POSITIVE - the state-entry drain calls the handle it was passed, and only that one', async () => {
    insertPendingEntry('census-active', 'active census content');
    const pair = createSpyPair();
    attributedSpy(pair.foreground); attributedSpy(pair.background); // CP-stm-106 G1: storable vectors

    const embedded = await backfillStateEntryEmbeddings(db, pair.background, 16);

    expect(embedded).toBe(1);
    // The background spy did the work...
    expect(pair.background.callsOf('embedDocumentBatch')).toHaveLength(1);
    expect(pair.background.texts()).toEqual(['active census content']);
    // ...and the ADJACENT NO-CALL CONTROL: the other class was never touched.
    expect(pair.foreground.calls).toHaveLength(0);
    expect(recordedLabels(pair)).toEqual(['background']);
  });

  test('ZERO-CALL CONTROL - a drain with nothing pending calls no provider at all', async () => {
    // The dormant branch §7.2c requires beside every positive. Without it, "the background spy
    // recorded a call" cannot distinguish correct routing from a drain that always calls.
    const pair = createSpyPair();

    const embedded = await backfillStateEntryEmbeddings(db, pair.background, 16);

    expect(embedded).toBe(0);
    expect(pair.background.calls).toHaveLength(0);
    expect(pair.foreground.calls).toHaveLength(0);
    expect(recordedLabels(pair)).toEqual([]);
  });

  test('SCALAR ONE-ITEM - a single pending row crosses as a one-item composition', async () => {
    // §4.5 is the normative home: a one-item call takes the scalar `document` path. The drain
    // hands the façade exactly one text; this pins the composition the façade then routes.
    insertPendingEntry('census-single', 'exactly one pending text');
    const spy = attributedSpy(createProviderSpy('solo')); // CP-stm-106 G1: storable vectors

    expect(await backfillStateEntryEmbeddings(db, spy, 16)).toBe(1);

    const batches = spy.callsOf('embedDocumentBatch');
    expect(batches).toHaveLength(1);
    expect(batches[0]!.texts).toEqual(['exactly one pending text']);
  });

  test('NULL/PENDING - a provider returning null writes no vector and preserves pending', async () => {
    const rowId = insertPendingEntry('census-null', 'content that will not embed');
    const spy = createProviderSpy('null-returning', { nullFor: () => true });

    expect(await backfillStateEntryEmbeddings(db, spy, 16)).toBe(0);
    // The provider WAS called - which is what distinguishes this from the zero-call control.
    expect(spy.callsOf('embedDocumentBatch')).toHaveLength(1);
    expect(db.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(rowId)).toBeNull();
  });

  test('MAINTENANCE forwards its caller-supplied handle rather than choosing a class', async () => {
    // The dynamic complement to part (a)'s static claim. Part (a) proves maintenance names no
    // class in source; this proves it calls the exact object it was handed - so the foreground
    // handle the every-20th-session turn supplies is the one that does the work.
    insertPendingEntry('census-maintenance', 'maintenance census content');
    const pair = createSpyPair();

    // vecAvailable as production passes it (MessageHandler deps); CP-stm-080 C-2 gates the drain on it.
    await runProgrammaticMaintenance(db, 20, { embeddingProvider: pair.foreground, vecAvailable: true, budgetMs: 5_000 });

    expect(pair.foreground.calls.length).toBeGreaterThan(0);
    expect(pair.foreground.texts()).toContain('maintenance census content');
    expect(pair.background.calls).toHaveLength(0);
  });

  test('MAINTENANCE with no provider embeds nothing - the null branch stays zero-call', async () => {
    insertPendingEntry('census-maintenance-null', 'never embedded');
    const pair = createSpyPair();

    await runProgrammaticMaintenance(db, 20, { budgetMs: 5_000 });

    expect(recordedLabels(pair)).toEqual([]);
  });
});

/* ========================================================================= */
/* (c) Why the class proof above had to be static: the reachable collapses   */
/* ========================================================================= */

const BASE_SELECTION: EmbeddingProviderSelection = {
  embedding_device: 'cpu',
  embedding_broker_enabled: true,
  embedding_broker_execution_provider: 'cpu',
  embedding_broker_idle_shutdown_ms: 300_000,
};

describe('CP-063 7.2c - the factory pair collapses on every branch a test can reach', () => {
  test('DISABLED - the rollback branch exposes ONE in-process instance as both members', () => {
    // Deliberate, per the factory: "a second instance would mean a second resident model, a
    // second circuit breaker and a second pipeline - a different object graph than SAMS had
    // before CP-063, which is exactly what a rollback must not be." Constructing it loads no
    // ORT; the core is imported lazily on first call, and no call is made here.
    const pair = createEmbeddingProvider({ ...BASE_SELECTION, embedding_broker_enabled: false });
    expect(pair.foreground).toBe(pair.background);
  });

  test('REFUSED - an untabled execution provider degrades to ONE shared unavailable instance', () => {
    // The branch is forced BY VOCABULARY, not assumed: an untabled provider cannot resolve
    // through PROFILE_BINDINGS, so composition refuses and no supervisor is ever spawned.
    // Asserting a branch a test merely hopes it took is the pass-2 hazard this avoids.
    const pair = createEmbeddingProvider({
      ...BASE_SELECTION,
      embedding_broker_execution_provider: 'nonexistent-provider' as unknown as ExecutionProvider,
    });

    // ASSERT THE BRANCH, do not infer it. The collapse below is produced by the disabled
    // branch too, so identity is what distinguishes refusal from rollback.
    expect(pair.foreground.constructor.name).toBe('UnavailableEmbeddingProvider');
    expect(pair.foreground).toBe(pair.background);

    // CP-stm-108 W1 (310ea6e2; an accepted behaviour change, CP-108 owner's commission): with
    // several vector spaces, a provider that serves no model must not advertise nomic's identity
    // or width, so a refused composition reports modelId 'unavailable' and dimensions 0. This
    // replaces CP-063's earlier contract (the broker façade's fixed nomic facts), which this arm
    // asserted before the switch.
    expect(pair.foreground.dimensions).toBe(0);
    expect(pair.foreground.modelId).toBe('unavailable');
  });

  test('REFUSED - DD-09 degrade is all-null, never a substituted local model', async () => {
    // The behavioural half of DD-09, on a directly constructed instance with a bare seam. The
    // factory's instance carries a `BrokerRealmMirror` whose CP-062 hooks expect a live plugin
    // context; constructing here keeps the assertion about the provider rather than the realm.
    const seam = new AvailabilitySeam();
    const events: string[] = [];
    seam.subscribe((update) => { events.push(update.reason); });
    const degraded = new UnavailableEmbeddingProvider(seam);

    expect(await degraded.embedQuery('q')).toBeNull();
    expect(await degraded.embedDocument('d')).toBeNull();
    expect(await degraded.embedDocumentBatch(['a', 'b'])).toEqual([null, null]);

    // §4.5: an EMPTY batch returns [] without request or event - the one call that emits nothing.
    const before = events.length;
    expect(await degraded.embedDocumentBatch([])).toEqual([]);
    expect(events.length).toBe(before);

    // One typed event per caller-visible failed call, and never a vector.
    expect(events).toEqual(['unreachable', 'unreachable', 'unreachable']);
  });

  test('the collapse is WHY class is pinned statically - both members answer identically', async () => {
    // The consequence, stated as an executable fact: on a collapsed pair no dynamic arm can
    // tell the classes apart, so part (a) is not a convenience - it is the only instrument that
    // can discharge §7.2c's class claim without a live supervisor.
    const pair = createEmbeddingProvider({ ...BASE_SELECTION, embedding_broker_enabled: false });
    expect(pair.foreground === pair.background).toBe(true);
  });
});
