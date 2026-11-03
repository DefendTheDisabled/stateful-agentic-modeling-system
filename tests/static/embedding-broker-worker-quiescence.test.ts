/**
 * Tests — CP-063 §4.11.1a, the gated start: the worker creates no process, ever.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 36 + the Principal's gated-start decision,
 * Stage-A pass 7).
 *
 * ## What this file is standing in for, and why a static test carries that load
 *
 * §4.11.1a step 8 spawns the worker **suspended**, *"so no descendant can be created before
 * the nesting exists."* Stage-A pass 6 measured that requirement to be jointly unrealizable
 * with §4.8a's inherited-stdio transport: the only custody-compatible spawn path passes a
 * zeroed `STARTUPINFOW` (`dwFlags = 0`, no `STARTF_USESTDHANDLES`) with `bInheritHandles = 0`,
 * so a custody-spawned worker inherits no stdio and can neither be heard nor addressed
 * (evidence §21.2).
 *
 * The Principal's resolution substitutes **quiescence for suspension**: `Bun.spawn` with
 * piped stdio, then assign to the inner job, then read the assignment back with
 * `IsProcessInJob`, and only then release the worker with a `go` frame. The window that
 * `CREATE_SUSPENDED` existed to close is instead closed by the worker doing nothing — so the
 * invariant that *every worker descendant is inside the inner job from creation* still holds,
 * and inner-job death verification (`readJobProcessIds` → zero) remains a sound proof of
 * descendant death rather than a proof about the direct child alone.
 *
 * **That substitution is only as good as the worker's quiescence, and quiescence asserted in
 * prose is worth nothing.** A future import — a diagnostic helper that shells out, a
 * dependency that forks — would silently reopen the descendant window, and no runtime test
 * would notice, because the window is microseconds wide and only matters under a race. This
 * file is the half of the mechanism that survives that change: the worker's whole static
 * import closure is proven to reach no process-creation API at all.
 *
 * ## Why the AST, and not a text scan — measured, not preferred
 *
 * A line-oriented scan of this exact closure reports **three** violations today, and all
 * three are prose: `worker.ts`'s own header and `protocol.ts`'s release-frame docstring
 * describe the mechanism using the words `Bun.spawn` and `child_process`. Pass 4 recorded
 * this failure class after `availability.ts` quoted its own requirements — *"a
 * mention-versus-use scan is wrong, not merely weak, when the file QUOTES its own
 * requirements."*
 *
 * Detecting **call expressions and import specifiers** through the TypeScript AST makes
 * comments and string literals structurally invisible rather than stripped, so there is no
 * stripper to calibrate and no polarity in which the instrument can quietly pass. The
 * confusable negative below proves exactly that: prose naming the forbidden APIs must NOT be
 * flagged, while one real call MUST be.
 *
 * ## Deliberately NOT importing the purity suite's walker
 *
 * `embedding-broker-supervisor-purity.test.ts` exports an equivalent `computeClosure`, and
 * importing it would be the obvious reuse. It is wrong here: importing a `.test.ts` module
 * executes it, so that file's eleven arms would re-register and run inside this file too,
 * inflating the suite count and running the purity population twice. The duplication is
 * deliberate and bounded; extracting a shared `tests/static/import-closure.ts` is queued for
 * Rev 38 rather than done mid-pass.
 *
 * ## Scope — what this does and does not establish
 *
 * It establishes that **no code the worker can reach creates a process**. It does not
 * establish that the gate is *honoured* at runtime — that the worker actually waits for `go`
 * before importing the provider. That is a real-process claim, and it belongs to the
 * lifecycle arm that observes a grandchild appear inside the inner job only after release.
 * Neither subsumes the other, and this file claims only its half.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/static/embedding-broker-worker-quiescence.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { GATED_WORKER_SOURCE, UNGATED_WORKER_SOURCE } from '../fixtures/broker-gate-fixtures.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BROKER = join(PACKAGE_ROOT, 'src', 'embedding', 'broker');
const WORKER = join(BROKER, 'worker.ts');
const LLAMA_WORKER = join(BROKER, 'worker-llama.ts');
const LLAMA_NATIVE = join(BROKER, 'llama-native.ts');
const LINUX_BOOTSTRAP = join(BROKER, 'linux-bootstrap.ts');
const LINUX_NATIVE_ASSET = join(BROKER, 'linux-native.c');
const LINUX_BINDING = join(BROKER, 'ffi-linux.ts');

/** CP108's deliberately narrow call-graph contract. The native closure has one private launch
 * function; all its callers are inside startLlamaNative, whose sole worker call is dominated
 * by the awaited release/refusal branch. This checks our ordinary authored call forms, not
 * arbitrary reflective/obfuscated JavaScript. The seeded early-call control uses the SAME path.
 */
function llamaLaunchAfterRelease(workerCode: string, nativeCode: string): boolean {
  const worker = ts.createSourceFile('worker-llama.ts', workerCode, ts.ScriptTarget.Latest, true);
  const native = ts.createSourceFile('llama-native.ts', nativeCode, ts.ScriptTarget.Latest, true);
  const collect = <T extends ts.Node>(root: ts.Node, predicate: (node: ts.Node) => node is T): T[] => {
    const out: T[] = []; const visit = (n: ts.Node) => { if (predicate(n)) out.push(n); ts.forEachChild(n, visit); }; visit(root); return out;
  };
  const functionsAbove = (node: ts.Node): ts.Node[] => {
    const out: ts.Node[] = []; for (let p: ts.Node | undefined = node.parent; p; p = p.parent) if (ts.isFunctionLike(p)) out.push(p); return out;
  };
  const namedFunction = (node: ts.Node | undefined, name: string) => node !== undefined && ts.isFunctionDeclaration(node) && node.name?.text === name;
  const launches = collect(native, ts.isCallExpression).filter(call => ts.isPropertyAccessExpression(call.expression)
    && call.expression.expression.getText(native) === 'Bun' && ['spawn', 'spawnSync'].includes(call.expression.name.text));
  if (launches.length !== 1 || !namedFunction(functionsAbove(launches[0]!)[0]!, 'launchLlamaProcess')) return false;
  const nativeUses = collect(native, ts.isIdentifier).filter(id => ['launchLlamaProcess', 'probeLlamaProcess'].includes(id.text));
  for (const use of nativeUses) {
    const p = use.parent;
    if (ts.isFunctionDeclaration(p) && p.name === use) {
      if (p.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
      continue;
    }
    if (ts.isTypeQueryNode(p)) continue;
    if (!ts.isCallExpression(p) || p.expression !== use) return false;
    const callers = functionsAbove(p);
    if (!callers.some(fn => namedFunction(fn, 'startLlamaNative'))
      && !(use.text === 'launchLlamaProcess' && namedFunction(callers[0], 'probeLlamaProcess'))) return false;
  }
  const calls = collect(worker, ts.isCallExpression).filter(call => ts.isIdentifier(call.expression) && call.expression.text === 'startLlamaNative');
  if (calls.length !== 1 || !namedFunction(functionsAbove(calls[0]!)[0]!, 'runLlamaWorker')) return false;
  for (const use of collect(worker, ts.isIdentifier).filter(id => id.text === 'startLlamaNative')) {
    if (ts.isImportSpecifier(use.parent)) continue;
    if (!ts.isCallExpression(use.parent) || use.parent.expression !== use) return false;
  }
  let statement: ts.Node = calls[0]!;
  while (statement.parent && !ts.isBlock(statement.parent)) statement = statement.parent;
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent) || !ts.isTryStatement(statement.parent.parent)) return false;
  const statements = statement.parent.statements, index = statements.indexOf(statement);
  // CP121 adds a Linux identity/guard recheck between release and native start.
  // The same returning release gate must still dominate in this linear block.
  const gate = statements.slice(0, index).find(s => ts.isIfStatement(s) && s.expression.getText(worker) === '!await releaseFrame || closed');
  if (!gate || !ts.isIfStatement(gate) || !ts.isBlock(gate.thenStatement)
    || !ts.isReturnStatement(gate.thenStatement.statements.at(-1)!)) return false;
  const c = gate.expression;
  return ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.BarBarToken
    && ts.isPrefixUnaryExpression(c.left) && c.left.operator === ts.SyntaxKind.ExclamationToken
    && ts.isAwaitExpression(c.left.operand) && ts.isIdentifier(c.left.operand.expression) && c.left.operand.expression.text === 'releaseFrame'
    && ts.isIdentifier(c.right) && c.right.text === 'closed';
}

/** CP-stm-093: the only worker-callable native wrappers. A kernel syscall helper
 * exists privately inside C, never as a JS-callable dispatch function. */
const LINUX_NATIVE_SYMBOLS = [
  'sams_fd_cloexec', 'sams_fd_flags', 'sams_fd_close', 'sams_lock_try', 'sams_lock_release',
  'sams_filesystem_type', 'sams_pidfd_open', 'sams_pidfd_exited', 'sams_pidfd_kill',
  'sams_parent_pid', 'sams_parent_death_signal', 'sams_arm_parent_death',
  'sams_core_hard_available', 'sams_core_is_one', 'sams_establish_core_one',
  'sams_no_new_privileges', 'sams_set_no_new_privileges', 'sams_seccomp_capability', 'sams_install_worker_filter',
  'sams_install_worker_freeze_filter',
].sort();

/** POSIX-style, package-relative. No absolute path ever reaches an assertion message. */
function rel(absolute: string): string {
  return relative(PACKAGE_ROOT, absolute).split(sep).join('/');
}

/* ------------------------------------------------------------------------- */
/* The forbidden surface                                                      */
/* ------------------------------------------------------------------------- */

/**
 * The module that owns process creation in Node/Bun, in both spellings.
 *
 * **This is the load-bearing check, and the reason the others can afford to be narrow.** You
 * cannot reach `spawn`, `exec`, `execFile` or `fork` without importing this module — by
 * static import, by `require`, or by dynamic `import()`. Flagging the import therefore
 * catches the entire family unconditionally, before any call-site analysis.
 */
const PROCESS_MODULES = new Set(['child_process', 'node:child_process']);

/**
 * Globals that create a process without any import at all. `Bun.spawn` is the one the gated
 * start actually uses on the supervisor side, so it is precisely what must never appear here.
 */
const BUN_PROCESS_MEMBERS = new Set(['spawn', 'spawnSync']);

/**
 * ## Why matching on the method NAME alone was wrong, measured rather than reasoned
 *
 * The first version of this instrument flagged any property access whose method name was in
 * `{spawn, spawnSync, exec, execSync, execFile, execFileSync, fork}`. Run against the real
 * closure it reported a violation at `protocol.ts:920` —
 * `/"requestId"\s*:\s*"([\x20-\x7e]{1,64})"/.exec(text)`. That is
 * **`RegExp.prototype.exec`**, and it has nothing to do with processes.
 *
 * The expedient repair — deleting `exec` from the set — would have been the wrong direction
 * entirely: it removes a false positive by creating a false *negative*, so a genuine
 * `childProcess.exec("cmd")` would pass forever. A check that cannot fail is the failure mode
 * this codebase keeps finding, and silently narrowing the forbidden set is how you build one.
 *
 * So the discrimination moved from the method name to **the identity of the object it is
 * called on**: a call is process creation when its callee is a binding this file imported
 * from `child_process`, or a member of `Bun`. `regex.exec` is neither. `childProcess.exec`
 * is — and its import is already flagged independently, which is what keeps the check sound
 * while making it precise.
 *
 * **Residual, stated rather than hidden:** an exotic route that neither imports
 * `child_process` nor touches `Bun` — a native addon, `process.binding`, a re-export laundered
 * through an intermediate module — is not detected. Nothing static covers that surface, and
 * claiming otherwise would be the overclaim. The realistic authorship risk this test defends
 * against is an ordinary helper that shells out, and that always imports.
 */
function isBunProcessCall(callee: ts.PropertyAccessExpression, file: ts.SourceFile): boolean {
  return callee.expression.getText(file) === 'Bun' && BUN_PROCESS_MEMBERS.has(callee.name.text);
}

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly kind: 'import' | 'call';
  readonly detail: string;
}

/* ------------------------------------------------------------------------- */
/* The instrument                                                             */
/* ------------------------------------------------------------------------- */

type SourceReader = (absolutePath: string) => string;
const readFromDisk: SourceReader = (p) => readFileSync(p, 'utf8');

interface Parsed {
  readonly file: ts.SourceFile;
  readonly specifiers: ts.Node[];
  readonly findings: Finding[];
}

/**
 * Parse one source and report both its module specifiers and any process-creation reference.
 *
 * Comments and string literals are invisible to this by construction: a `CallExpression`
 * node only exists where code calls something, and a docstring naming `Bun.spawn` produces
 * no node at all. That is the whole reason this is an AST pass.
 */
function parseSource(absolutePath: string, code: string): Parsed {
  const file = ts.createSourceFile(rel(absolutePath), code, ts.ScriptTarget.Latest, true);
  const specifiers: ts.Node[] = [];
  const findings: Finding[] = [];

  const lineOf = (node: ts.Node): number =>
    file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  const record = (node: ts.Node, kind: Finding['kind'], detail: string): void => {
    findings.push({ file: rel(absolutePath), line: lineOf(node), kind, detail });
  };

  // One literal cc source/table, not an exception for arbitrary FFI in a file.
  const nativeSpecifier = (node: ts.Node, specifier: string): void => {
    if (specifier !== 'bun:ffi') return;
    if (absolutePath !== LINUX_BINDING || !ts.isImportDeclaration(node)
      || !node.importClause?.namedBindings || !ts.isNamedImports(node.importClause.namedBindings)
      || node.importClause.name || node.importClause.namedBindings.elements.length !== 1
      || node.importClause.namedBindings.elements[0].getText(file) !== 'cc') {
      record(node, 'import', 'unqualified worker native import');
    }
  };
  if (absolutePath === LINUX_BINDING) {
    const calls: ts.CallExpression[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'cc') calls.push(node);
      ts.forEachChild(node, collect);
    };
    collect(file);
    const call = calls[0], options = call?.arguments[0];
    const bindingUses = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'cc') {
        const parent = node.parent;
        const importBinding = ts.isImportSpecifier(parent) && parent.name === node;
        const soleDirectCall = parent === call && ts.isCallExpression(parent) && parent.expression === node;
        const propertyName = (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
        if (!importBinding && !soleDirectCall && !propertyName) record(node, 'import', 'Linux compiler binding escapes its sole direct call');
      }
      ts.forEachChild(node, bindingUses);
    };
    bindingUses(file);
    const property = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
      const found = o.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText(file) === name);
      return found && ts.isPropertyAssignment(found) ? found.initializer : undefined;
    };
    const symbols = options && ts.isObjectLiteralExpression(options) ? property(options, 'symbols') : undefined;
    const names = symbols && ts.isObjectLiteralExpression(symbols)
      ? symbols.properties.map(p => p.name?.getText(file) ?? '<computed>').sort() : [];
    const sourceImport = file.statements.find(statement => ts.isImportDeclaration(statement)
      && ts.isStringLiteralLike(statement.moduleSpecifier) && statement.moduleSpecifier.text === './linux-native.c');
    if (calls.length !== 1 || !options || !ts.isObjectLiteralExpression(options)
      || options.properties.length !== 3 || !options.properties.some(p => ts.isShorthandPropertyAssignment(p) && p.name.text === 'source')
      || property(options, 'flags')?.getText(file) !== "['-nostdlib']"
      || JSON.stringify(names) !== JSON.stringify(LINUX_NATIVE_SYMBOLS)
      || !sourceImport || !ts.isImportDeclaration(sourceImport) || sourceImport.importClause?.name?.text !== 'source') {
      record(file, 'import', 'Linux worker native boundary is not the closed fixed source/symbol table');
    }
  }

  /**
   * Local names this file binds from `child_process`, in every binding form:
   * `import cp from`, `import * as cp from`, `import { spawn } from`,
   * `const cp = require(...)`, `const cp = await import(...)`.
   *
   * Collected in a **separate pre-pass** because a call may appear textually before the
   * import that binds it — a function declaration hoisted above its imports is ordinary
   * TypeScript. A single walk that populated and consulted this set at once would miss
   * exactly those, and would do so silently.
   */
  const processBindings = new Set<string>();

  const collectBindings = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)
      && ts.isStringLiteralLike(node.moduleSpecifier)
      && PROCESS_MODULES.has(node.moduleSpecifier.text)
      && node.importClause !== undefined) {
      const clause = node.importClause;
      if (clause.name !== undefined) processBindings.add(clause.name.text);
      const named = clause.namedBindings;
      if (named !== undefined) {
        if (ts.isNamespaceImport(named)) processBindings.add(named.name.text);
        else for (const element of named.elements) processBindings.add(element.name.text);
      }
    }

    if (ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer !== undefined) {
      const init = ts.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isCallExpression(init) && init.arguments.length > 0) {
        const callee = init.expression;
        const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
        const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
        const arg = init.arguments[0]!;
        if ((isRequire || isDynamicImport)
          && ts.isStringLiteralLike(arg)
          && PROCESS_MODULES.has(arg.text)) {
          processBindings.add(node.name.text);
        }
      }
    }

    ts.forEachChild(node, collectBindings);
  };
  collectBindings(file);

  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      specifiers.push(node.moduleSpecifier);
      if (ts.isStringLiteralLike(node.moduleSpecifier)) nativeSpecifier(node, node.moduleSpecifier.text);
      if (ts.isStringLiteralLike(node.moduleSpecifier)
        && PROCESS_MODULES.has(node.moduleSpecifier.text)) {
        record(node, 'import', node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';

      if ((isDynamicImport || isRequire) && node.arguments.length > 0) {
        const arg = node.arguments[0]!;
        specifiers.push(arg);
        if (ts.isStringLiteralLike(arg)) nativeSpecifier(node, arg.text);
        if (ts.isStringLiteralLike(arg) && PROCESS_MODULES.has(arg.text)) {
          record(node, 'import', arg.text);
        }
      } else if (ts.isIdentifier(callee) && processBindings.has(callee.text)) {
        // A bare call of something imported FROM `child_process` — `spawn(...)`.
        record(node, 'call', `${callee.text}()`);
      } else if (ts.isPropertyAccessExpression(callee)) {
        // Namespaced: `cp.execFile(...)` where `cp` came from `child_process`, or `Bun.spawn`.
        // `regex.exec(...)` reaches neither branch, which is the whole point.
        const object = callee.expression;
        const viaBinding = ts.isIdentifier(object) && processBindings.has(object.text);
        if (viaBinding || isBunProcessCall(callee, file)) {
          record(node, 'call', `${object.getText(file)}.${callee.name.text}()`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  return { file, specifiers, findings };
}

export interface QuiescenceScan {
  /** Package-relative `.ts` paths reached, including the root. */
  readonly files: string[];
  /** Bare package specifiers reached (recorded, not traversed). */
  readonly packages: string[];
  /** Specifier expressions no static pass can resolve. Non-empty is a hard failure. */
  readonly unresolvable: string[];
  readonly findings: Finding[];
}

/**
 * Walk the transitive static closure from `roots` and report every process-creation
 * reference in it.
 *
 * A **dynamic** `import()` with a string-literal argument is traversed, not merely recorded.
 * That is deliberate and conservative: `worker.ts` reaches `write/embedding.ts` only through
 * the literal `'../../write/embedding-core.js'`, and that module loads strictly *after* the gate
 * opens — so it is outside the window this test defends. Including it anyway means the claim
 * proven here is stronger than the gate requires: the worker creates no process at any point
 * in its life, not merely before `go`.
 *
 * `read` is injected solely so a seeded control can alter one file's bytes and take the
 * identical path. Nothing on disk is modified.
 */
export function scanClosure(roots: readonly string[], read: SourceReader = readFromDisk): QuiescenceScan {
  const files = new Set<string>();
  const packages = new Set<string>();
  const unresolvable: string[] = [];
  const findings: Finding[] = [];
  const queue = [...roots];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (files.has(current)) continue;
    files.add(current);

    // The sole native asset is not TypeScript and must not get a meaningless TS
    // parser pass. Its closed binding is checked above; C ABI/filter correctness
    // has actual Linux controls plus source audit, not a pretend JS AST proof.
    if (current === LINUX_NATIVE_ASSET) continue;

    const parsed = parseSource(current, read(current));
    findings.push(...parsed.findings);

    for (const node of parsed.specifiers) {
      if (!ts.isStringLiteralLike(node)) {
        // A computed specifier is unanalyzable, and silence about it would be a hole exactly
        // where the module this test excludes could enter. Fail closed and say so.
        unresolvable.push(`${rel(current)}: ${node.getText(parsed.file)}`);
        continue;
      }
      const specifier = node.text;
      if (specifier.startsWith('node:') || specifier.startsWith('bun:')) { packages.add(specifier); continue; }
      if (!specifier.startsWith('.')) { packages.add(specifier); continue; }

      const target = resolve(dirname(current), specifier).replace(/\.js$/u, '.ts');
      if (target.endsWith('.c') && target !== LINUX_NATIVE_ASSET) {
        unresolvable.push(`${rel(current)}: unqualified native asset ${specifier}`); continue;
      }
      if (!existsSync(target)) { unresolvable.push(`${rel(current)}: unresolved ${specifier}`); continue; }
      queue.push(target);
    }
  }

  return {
    files: [...files].map(rel).sort(),
    packages: [...packages].sort(),
    unresolvable,
    findings: findings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file))),
  };
}

export interface GateOrdering {
  /** 1-based line of the first `const <name> = await …` gate, or `-1`. */
  readonly gateLine: number;
  /** 1-based line of the first process-creation reference, or `-1`. */
  readonly firstProcessCreationLine: number;
  readonly findings: Finding[];
}

/**
 * Locate the gate and the earliest process creation **within one source**, for §23.6.
 *
 * ## Why this exists at all
 *
 * §23.6 records that the custody composite's containment holds *by timing, not by the gate*:
 * its dummy worker spawns its grandchild immediately, and adoption merely happens to win the
 * race against Bun's ~50 ms child startup. So a runtime arm cannot discriminate a gated
 * worker from an ungated one — **both pass**. The discriminating instrument has to be static,
 * and this is it.
 *
 * ## It reuses the landed detector rather than adding a second one
 *
 * Process creation is found by {@link parseSource}, the same AST pass the closure scan uses,
 * with the same `PROCESS_MODULES` / `BUN_PROCESS_MEMBERS` surface and the same calibration
 * behind it — including the lesson that prose naming `Bun.spawn` must NOT match and that
 * narrowing the forbidden set is the wrong repair for a false positive. Writing a private
 * regex here would create two authorities for one property, which is precisely the defect
 * pass 9 found in the election-lock seam, where a carried name and a derived name were
 * different strings and the real path never travelled the seam.
 *
 * The gate predicate likewise mirrors the landed one: a variable declaration named `release`
 * whose initializer is an `await`, **first occurrence**. First rather than last for the reason
 * recorded at `worker.ts`'s ordering arm — recording the last would let an early violation
 * hide behind a later, well-placed one.
 *
 * ## Scope, stated so it is not over-read
 *
 * This is an **intra-file** ordering claim: source order is execution order only because both
 * statements are top-level statements of the same linear module body, with no branch or
 * callback between them. That condition holds for these fixtures by construction and is
 * asserted where it is used. It is deliberately NOT a closure walk — the fixtures reach
 * `protocol.ts` through a *computed* specifier (`await import(protocolUrl)`), which
 * {@link scanClosure} would correctly refuse as unresolvable. The property here is about where
 * a statement sits, not about what the file transitively reaches.
 */
export function gateOrdering(code: string, label = 'gate-fixture.mjs'): GateOrdering {
  const parsed = parseSource(join(BROKER, label), code);

  let gateLine = -1;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'release'
      && node.initializer !== undefined
      && ts.isAwaitExpression(node.initializer)) {
      const line = parsed.file.getLineAndCharacterOfPosition(node.getStart(parsed.file)).line + 1;
      if (gateLine < 0 || line < gateLine) gateLine = line;
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed.file);

  // Min over ALL findings, not just calls: an `import 'child_process'` above the gate is a
  // pre-`go` process-creation capability even before anything calls it, and the conservative
  // direction is the one that cannot be argued into a false pass.
  const firstProcessCreationLine = parsed.findings.length === 0
    ? -1
    : Math.min(...parsed.findings.map((f) => f.line));

  return { gateLine, firstProcessCreationLine, findings: parsed.findings };
}

/* ------------------------------------------------------------------------- */
/* Calibration — before any verdict from this instrument is believed          */
/* ------------------------------------------------------------------------- */

describe('CP108 llama release gate — one launch function, reached only after go', () => {
  test('whole closure has exactly the one native launch site and the real gate dominates it', () => {
    const scan = scanClosure([LLAMA_WORKER]);
    expect(scan.unresolvable).toEqual([]);
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0]!.file).toBe(rel(LLAMA_NATIVE));
    expect(llamaLaunchAfterRelease(readFromDisk(LLAMA_WORKER), readFromDisk(LLAMA_NATIVE))).toBe(true);
  });
  test('confusable control moves the SAME native start before go and fails the SAME check', () => {
    const worker = readFromDisk(LLAMA_WORKER), native = readFromDisk(LLAMA_NATIVE);
    const begin = worker.indexOf('    native = await startLlamaNative(');
    const launch = worker.slice(begin, worker.indexOf('\n    if (closed) return;', begin) + 1);
    const gate = '    if (!await releaseFrame || closed) { if (failure) throw failure; return; }\n';
    expect(worker.includes(launch)).toBe(true); expect(worker.includes(gate)).toBe(true);
    const early = worker.replace(launch, '').replace(gate, launch + gate);
    expect(llamaLaunchAfterRelease(worker, native)).toBe(true);
    expect(llamaLaunchAfterRelease(early, native)).toBe(false);
  });
  test('a second creation site or an escaped launch function also fails', () => {
    const worker = readFromDisk(LLAMA_WORKER), native = readFromDisk(LLAMA_NATIVE);
    const added = native + '\nBun.spawn(["early-process"]);\n';
    const scan = scanClosure([LLAMA_WORKER], path => path === LLAMA_NATIVE ? added : readFromDisk(path));
    expect(scan.findings).toHaveLength(2);
    expect(llamaLaunchAfterRelease(worker, added)).toBe(false);
    expect(llamaLaunchAfterRelease(worker, native.replace('async function launchLlamaProcess(', 'export async function launchLlamaProcess('))).toBe(false);
    expect(llamaLaunchAfterRelease(worker, native.replace('async function probeLlamaProcess(', 'export async function probeLlamaProcess('))).toBe(false);
  });
});

describe('CP-063 §4.11.1a — the quiescence instrument discriminates', () => {
  test('a real call is found; prose naming the same API is NOT', () => {
    // The positive case. Without this, silence on the real closure means nothing.
    const positive = parseSource(join(BROKER, 'synthetic-positive.ts'), [
      'export function go() {',
      '  const child = Bun.spawn(["cmd"]);',
      '  return child;',
      '}',
    ].join('\n'));
    expect(positive.findings.map((f) => f.detail)).toEqual(['Bun.spawn()']);

    // The CONFUSABLE negative, and it is confusable for a measured reason: a line scan of the
    // real closure reports three violations today, every one of them a docstring describing
    // this very mechanism. An instrument that cannot tell prose from code would fail the
    // clean tree — and, in the opposite polarity, would pass a dirty one forever.
    const prose = parseSource(join(BROKER, 'synthetic-prose.ts'), [
      '/**',
      ' * The supervisor spawns with `Bun.spawn` and piped stdio, never child_process.',
      ' * A future edit must not reach for spawnSync( or execFile( here.',
      ' */',
      "export const NOTE = 'Bun.spawn(...) and node:child_process are forbidden';",
      "export const ALSO = { text: 'spawnSync(' };",
    ].join('\n'));
    expect(prose.findings).toEqual([]);

    // Import forms, both static and dynamic, in both spellings.
    for (const line of [
      "import { spawn } from 'node:child_process';",
      "import cp from 'child_process';",
      "const cp2 = require('node:child_process');",
      "await import('child_process');",
    ]) {
      const found = parseSource(join(BROKER, 'synthetic-import.ts'), line);
      expect({ line, kinds: found.findings.map((f) => f.kind) }).toEqual({ line, kinds: ['import'] });
    }

    // Namespaced and bare call forms — each REACHED THROUGH A BINDING, which is what makes
    // them process creation rather than a coincidence of method name. Both the import and
    // the call are reported, and that redundancy is the point: the import alone is already
    // disqualifying, so the call check is defence in depth rather than the load-bearing test.
    expect(parseSource(join(BROKER, 's.ts'), [
      "import * as childProcess from 'node:child_process';",
      'childProcess.execFile("x");',
    ].join('\n')).findings.map((f) => f.detail))
      .toEqual(['node:child_process', 'childProcess.execFile()']);

    expect(parseSource(join(BROKER, 's.ts'), [
      "import { spawnSync } from 'child_process';",
      'spawnSync("x");',
    ].join('\n')).findings.map((f) => f.detail))
      .toEqual(['child_process', 'spawnSync()']);

    // A call textually ABOVE the import that binds it. This is why bindings are collected in
    // a separate pre-pass; a single walk would consult an empty set here and report nothing.
    expect(parseSource(join(BROKER, 's.ts'), [
      'export function boot() { return spawn("x"); }',
      "import { spawn } from 'node:child_process';",
    ].join('\n')).findings.map((f) => f.detail))
      .toEqual(['spawn()', 'node:child_process']);

    // ---- THE FALSE POSITIVE THIS INSTRUMENT WAS BUILT WRONG FOR, KEPT AS A CONTROL -------
    //
    // The first version keyed on method NAME alone and reported a violation at
    // `protocol.ts:920` — `/"requestId"…/.exec(text)`. That is `RegExp.prototype.exec`.
    // Deleting `exec` from the forbidden set would have removed the false positive by
    // creating a false NEGATIVE for `childProcess.exec("cmd")`, which is the polarity that
    // never announces itself. Keying on the object's binding fixes both at once, and these
    // two lines are what keep it fixed.
    expect(parseSource(join(BROKER, 's.ts'),
      'const m = /"requestId"\\s*:\\s*"([\\x20-\\x7e]{1,64})"/.exec(text);').findings).toEqual([]);
    expect(parseSource(join(BROKER, 's.ts'),
      'const parts = pattern.exec(s); const forked = tree.fork(); items.spawn();').findings).toEqual([]);

    // An ordinary unrelated call is not reported either.
    expect(parseSource(join(BROKER, 's.ts'), 'queue.push("x"); reader.drain();').findings).toEqual([]);
  });

  test('the walk reaches depth, and a computed specifier fails closed', () => {
    // Depth, on a synthetic graph, so a walker that only inspected its root cannot pass.
    const seeded: SourceReader = (p) => {
      const name = rel(p);
      if (name.endsWith('synthetic-root.ts')) return "import './synthetic-mid.js';\n";
      if (name.endsWith('synthetic-mid.ts')) return "import './synthetic-leaf.js';\n";
      return 'Bun.spawnSync(["x"]);\n';
    };
    // Only the root needs to exist on disk for the queue to start; the mid/leaf resolve
    // against real sibling paths, so point them at files that do exist and override bytes.
    const scan = scanClosure([WORKER], (p) => (rel(p) === 'src/embedding/broker/worker.ts'
      ? "import './constants.js';\n"
      : seeded(p)));
    expect(scan.findings.length).toBeGreaterThan(0);

    // A computed specifier is unanalyzable and must be recorded rather than vanish.
    const computed = scanClosure([WORKER],
      (p) => (rel(p) === 'src/embedding/broker/worker.ts' ? 'const n = "x"; await import(n);\n' : ''));
    expect(computed.unresolvable.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------------- */
/* The claim                                                                  */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.11.1a — the worker creates no process', () => {
  test('the root exists — the population is not silently narrowed', () => {
    expect({ root: rel(WORKER), exists: existsSync(WORKER) })
      .toEqual({ root: rel(WORKER), exists: true });
  });

  test('worker.ts closure reaches no process-creation API', () => {
    const scan = scanClosure([WORKER]);

    // Non-vacuity first: an empty or shallow closure satisfies every assertion below.
    expect(scan.unresolvable).toEqual([]);
    expect(scan.files.length).toBeGreaterThan(5);
    expect(scan.files).toContain('src/embedding/broker/worker.ts');

    // The walk must have followed the governed dynamic import, or the conservative scope
    // claimed in this file's header is not the scope actually measured.
    //
    // CP-063 Phase D moved the target: the worker's single governed literal is now
    // `../../write/embedding-core.js`, because the ORT-resident class was extracted out of
    // `write/embedding.ts` so the plugin host would stop carrying it (§7.3, §12.2). This
    // anchor moved with it. Leaving it on the old path would have been the worse outcome of
    // the two available: the assertion would fail for a reason that has nothing to do with
    // process creation, and "fix" it by pointing at a module the worker no longer reaches.
    expect(scan.files).toContain('src/write/embedding-core.ts');

    // THE CLAIM.
    expect(scan.findings).toEqual([]);
  });

  test('SEEDED CONTROL — one real spawn anywhere in the closure fails it', () => {
    const seed = (target: string, line: string): SourceReader => (p) =>
      (rel(p) === target ? `${line}\n${readFileSync(p, 'utf8')}` : readFileSync(p, 'utf8'));

    // (a) at the ROOT.
    const atRoot = scanClosure([WORKER],
      seed('src/embedding/broker/worker.ts', 'const __seed = Bun.spawn(["cmd"]);'));
    expect(atRoot.findings.map((f) => f.detail)).toContain('Bun.spawn()');

    // (b) TRANSITIVELY, in a module the worker only reaches through another import. This is
    // what proves the walk reaches depth on the REAL graph rather than only the synthetic one.
    const atDepth = scanClosure([WORKER],
      seed('src/embedding/broker/protocol.ts', "import { execFile } from 'node:child_process';"));
    expect(atDepth.findings.map((f) => f.kind)).toContain('import');
    expect(atDepth.findings.some((f) => f.file === 'src/embedding/broker/protocol.ts')).toBe(true);

    // (c) the form the gated start actually risks: a helper that shells out, added to a
    // module that loads BEFORE the gate opens. Written with its import, because that is what
    // such a helper really looks like — and because a bare `spawnSync(` with no binding is
    // now correctly *not* a finding, so a control written that way would silently stop
    // discriminating while still reading like a control.
    const preGate = scanClosure([WORKER], seed(
      'src/embedding/broker/worker-transport.ts',
      "import { spawnSync } from 'node:child_process';\nexport const probe = () => spawnSync('x');",
    ));
    expect(preGate.findings.map((f) => f.detail)).toContain('spawnSync()');
    expect(preGate.findings.some((f) => f.file === 'src/embedding/broker/worker-transport.ts')).toBe(true);
  });
});

describe('CP-stm-093 B — the Linux worker prelude has a closed native capability', () => {
  test('actual bootstrap closure is process-free, reaches exactly the fixed native source and binding', () => {
    const scan = scanClosure([LINUX_BOOTSTRAP]);
    expect(scan.unresolvable).toEqual([]);
    expect(scan.findings).toEqual([]);
    expect(scan.files).toContain('src/embedding/broker/ffi-linux.ts');
    expect(scan.files).toContain('src/embedding/broker/linux-native.c');
    expect(scan.files).not.toContain('src/embedding/broker/adapter-linux.ts');
  });
  test('native fork declaration, Bun spawn, process import and hidden Linux import each fail the same closure walk', () => {
    const seed = (target: string, source: (old: string) => string): SourceReader => path =>
      path === join(BROKER, target) ? source(readFromDisk(path)) : readFromDisk(path);
    const fork = scanClosure([LINUX_BOOTSTRAP], seed('ffi-linux.ts', text => text.replace('symbols: {',
      "symbols: { fork: { args: [], returns: 'int' },")));
    expect(fork.findings.some(f => f.detail.includes('closed fixed'))).toBe(true);
    const generic = scanClosure([LINUX_BOOTSTRAP], seed('ffi-linux.ts', text =>
      "import { dlopen } from 'bun:ffi';\n" + text));
    expect(generic.findings.some(f => f.detail === 'unqualified worker native import')).toBe(true);
    for (const extra of ['const compileNative = cc; compileNative(otherOptions);',
      'cc.call(null, otherOptions);', 'cc.apply(null, [otherOptions]);', 'export { cc };']) {
      const alias = scanClosure([LINUX_BOOTSTRAP], seed('ffi-linux.ts', text => `${text}\n${extra}\n`));
      expect(alias.findings.some(f => f.detail === 'Linux compiler binding escapes its sole direct call'), extra).toBe(true);
    }
    const spawn = scanClosure([LINUX_BOOTSTRAP], seed('linux-ownership.ts', text => 'Bun.spawn(["x"]);\n' + text));
    expect(spawn.findings.some(f => f.detail === 'Bun.spawn()')).toBe(true);
    const process = scanClosure([LINUX_BOOTSTRAP], seed('linux-bootstrap.ts', text => "import 'node:child_process';\n" + text));
    expect(process.findings.some(f => f.detail === 'node:child_process')).toBe(true);
    const hidden = scanClosure([LINUX_BOOTSTRAP], seed('linux-bootstrap.ts', text => "await import('./adapter-linux.js');\n" + text));
    expect(hidden.findings.some(f => f.file === 'src/embedding/broker/adapter-linux.ts' && f.detail === 'Bun.spawn()')).toBe(true);
  });
});

/* ------------------------------------------------------------------------- */
/* The ordering property the gate depends on                                  */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.11.1a — the governed import sits after the gate', () => {
  /**
   * Locate two positions inside `worker.ts` and require one to precede the other.
   *
   * Source order is execution order here, because both statements are top-level statements
   * of the same linear `async` function body — there is no branch or callback between them.
   * That is the condition under which this structural check means what it says, and it is
   * asserted below rather than assumed.
   */
  function positions(code: string): { gate: number; governedImport: number } {
    const file = ts.createSourceFile('worker.ts', code, ts.ScriptTarget.Latest, true);
    let gate = -1;
    let governedImport = -1;

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)
        && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length > 0) {
        const arg = node.arguments[0]!;
        if (ts.isStringLiteralLike(arg) && arg.text === '../../write/embedding-core.js') {
          // **FIRST occurrence, not last.** Recording the last was a real defect in this
          // instrument: adding a second, EARLY governed import above the gate would leave the
          // later one still trailing it, and the comparison would pass while the property it
          // names had been broken. The earliest governed load is the one the gate must precede.
          const start = node.getStart(file);
          if (governedImport < 0 || start < governedImport) governedImport = start;
        }
      }
      // `const release = await released;` — the gate. First occurrence, same reasoning.
      if (ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === 'release'
        && node.initializer !== undefined
        && ts.isAwaitExpression(node.initializer)) {
        const start = node.getStart(file);
        if (gate < 0 || start < gate) gate = start;
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return { gate, governedImport };
  }

  test('the governed dynamic import appears AFTER the release gate', () => {
    const code = readFileSync(WORKER, 'utf8');
    const { gate, governedImport } = positions(code);

    // Both must be found, or the comparison is between two sentinels and passes vacuously.
    expect({ gateFound: gate >= 0, importFound: governedImport >= 0 })
      .toEqual({ gateFound: true, importFound: true });
    expect(gate).toBeLessThan(governedImport);

    // CONFUSABLE NEGATIVE: the identical predicate on a source whose two statements are
    // swapped must FAIL. Without this the comparison could be satisfied by any two positions.
    const swapped = [
      "const embeddingModule = await import('../../write/embedding-core.js');",
      'const release = await released;',
    ].join('\n');
    const bad = positions(swapped);
    expect({ gateFound: bad.gate >= 0, importFound: bad.governedImport >= 0 })
      .toEqual({ gateFound: true, importFound: true });
    expect(bad.gate).toBeGreaterThan(bad.governedImport);

    // THE DEFECT THIS INSTRUMENT ACTUALLY HAD: an EARLY governed import, with the ordinary
    // one still trailing the gate. Recording the last occurrence made this pass; recording
    // the first makes it fail, which is what the property requires.
    const earlyLeak = [
      "const warm = await import('../../write/embedding-core.js');",
      'const release = await released;',
      "const embeddingModule = await import('../../write/embedding-core.js');",
    ].join('\n');
    const leaked = positions(earlyLeak);
    expect({ gateFound: leaked.gate >= 0, importFound: leaked.governedImport >= 0 })
      .toEqual({ gateFound: true, importFound: true });
    expect(leaked.gate).toBeGreaterThan(leaked.governedImport);

    // And a second gate later in the file must not rescue an early import either.
    const twoGates = [
      "const warm = await import('../../write/embedding-core.js');",
      'const release = await released;',
    ].join('\n');
    expect(positions(twoGates).gate).toBeGreaterThan(positions(twoGates).governedImport);
  });
});

/* ------------------------------------------------------------------------- */
/* §23.6 — the gate itself, which the runtime cannot prove                    */
/* ------------------------------------------------------------------------- */

/**
 * The half §23.6 records as still owed.
 *
 * `embedding-broker-custody.test.ts`'s composite drives a real two-level tree and shows a
 * grandchild contained and killed — but its dummy worker is **ungated**, so that containment
 * holds because adoption completes within Bun's ~50 ms child startup: **by timing, not by the
 * gate.** Reading it as proof of the gate would be the composite-from-parts overclaim §4.2a
 * records Revs 26/27 making.
 *
 * The discrimination therefore cannot live at runtime, because **both fixtures pass at
 * runtime** under ordinary timing. It lives here, in source order. The custody test carries
 * the complementary runtime arms — including one that delays adoption deliberately, turning
 * the ordinary race into a determined outcome and exhibiting the descendant escape the gate
 * exists to prevent. Neither file's arm subsumes the other's, and each claims only its half.
 */
describe('CP-063 §23.6 — the gated start, statically', () => {
  const gatedOf = (): GateOrdering => gateOrdering(GATED_WORKER_SOURCE, 'worker-gated.mjs');
  const ungatedOf = (): GateOrdering => gateOrdering(UNGATED_WORKER_SOURCE, 'worker-ungated.mjs');

  /**
   * Calibrate before either verdict is believed.
   *
   * Two ways the ordering arms below could pass while establishing nothing: a sentinel could
   * make the comparison `-1 < n` trivially true, and the "negative" could differ from the arm
   * in some *other* respect, so its failure would be attributable to that instead of to
   * ordering. Both are closed here.
   */
  test('CALIBRATION — both positions found in both fixtures, which differ ONLY in order', () => {
    const gated = gatedOf();
    const ungated = ungatedOf();

    expect({
      gatedGate: gated.gateLine >= 0,
      gatedSpawn: gated.firstProcessCreationLine >= 0,
      ungatedGate: ungated.gateLine >= 0,
      ungatedSpawn: ungated.firstProcessCreationLine >= 0,
    }).toEqual({ gatedGate: true, gatedSpawn: true, ungatedGate: true, ungatedSpawn: true });

    // Exactly ONE process-creation reference in each, so "the first" is not standing in front
    // of a second one that sits on the wrong side of the gate.
    expect(gated.findings.length).toBe(1);
    expect(ungated.findings.length).toBe(1);

    // The pair is confusable BY CONSTRUCTION: identical statements, different order. The
    // marker string `'grandchild_spawned'` appears in both and is matched by neither — the
    // instrument's own prose-is-not-a-call calibration, exercised incidentally here.
    const statements = (source: string): string[] =>
      source.split('\n').map((line) => line.trim()).filter(Boolean).sort();
    expect(statements(UNGATED_WORKER_SOURCE)).toEqual(statements(GATED_WORKER_SOURCE));

    // …and they really are different texts, or both arms below describe one string.
    expect(UNGATED_WORKER_SOURCE).not.toBe(GATED_WORKER_SOURCE);
  });

  test('ARM — the gated worker creates no process before the gate', () => {
    const { gateLine, firstProcessCreationLine } = gatedOf();
    expect(gateLine).toBeLessThan(firstProcessCreationLine);
  });

  test('CONFUSABLE NEGATIVE — the ungated worker is caught HERE, not by the runtime', () => {
    const { gateLine, firstProcessCreationLine } = ungatedOf();
    expect(gateLine).toBeGreaterThan(firstProcessCreationLine);
  });

  /**
   * The production worker held to the same predicate the fixtures are.
   *
   * `worker.ts`'s closure is already proven to reach **no** process-creation API at all, which
   * is strictly stronger than ordering — so this arm cannot fail while that one passes. It is
   * here because the two make different claims: that one says the capability is absent, this
   * one says the *instrument* agrees when pointed at the real module, so a future `worker.ts`
   * that legitimately gained a post-gate spawn would still be checked for position rather
   * than silently exempted.
   */
  test('the production worker has no process creation to order (stronger than the arm)', () => {
    const { gateLine, firstProcessCreationLine } = gateOrdering(readFileSync(WORKER, 'utf8'), 'worker.ts');
    expect(gateLine).toBeGreaterThan(0);          // the gate is found in the real module
    expect(firstProcessCreationLine).toBe(-1);    // and there is nothing to order against it
  });
});
