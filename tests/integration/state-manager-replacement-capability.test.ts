import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import { applySchema } from '../../src/core/schema.js';
import { applyServedModelSchema } from '../../src/core/served-model-schema.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { applyWriteToolRestrictions } from '../../src/plugin/config-hook.js';
import { SessionManager } from '../../src/plugin/session.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import type { ToolRegistrationDeps } from '../../src/plugin/tools.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import {
  buildObservationScenarioReceipt,
  deriveArchiveIntegrity,
  deriveObservationVerdict,
  NORMALIZED_LF_SHA256_ALGORITHM,
  normalizeLf,
  normalizedLfSha256,
  runReplacementWitness,
  validateAdjudicatedPreflight,
  validateWitnessResult,
  WitnessOperationError,
} from '../fixtures/state-manager-replacement-witness.js';
import type {
  AdjudicatedPreflight,
  AgentPerformanceObservation,
  ArchiveObservation,
  BackendName,
  BackendPreflight,
  MarkdownBaseline,
  ObservationRecord,
  ObservationScenarioReceipt,
  OracleVerdict,
  SemanticSamsRow,
  SideOutcome,
  WitnessPlan,
  WitnessResult,
  WitnessSide,
} from '../fixtures/state-manager-replacement-witness.js';
import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationRoot } from '../isolation/harness.js';
import { privateParent, skipWithout } from '../fixtures/external-material.js';

const ROOT = resolve(import.meta.dir, '../..');
const CONTRACT_PATH = join(ROOT, 'tests/fixtures/cp061-state-manager-replacement-contract.json');
// The accepted durable receipt lives in the private parent (SAMS_TEST_PRIVATE_PARENT); without it,
// the comparison with it is skipped (and reported) and the rest of the replacement test runs.
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path, 'comparison with the accepted durable RC receipt');
const DURABLE_RECEIPT_PATH = resolve(
  PARENT.root ?? resolve(ROOT, '..'),
  'Artifacts_Agents/tests/cp061/2026-07-17T16-01-56-06-00_state-manager-replacement-capability/mechanical-capability-receipt.json',
);
const SAMS_DB_RELATIVE_PATH = 'sams-project/.state/sams.db';

type ContractScenario = {
  id: string;
  executor: 'witness' | 'observer-oracle';
  mode: WitnessPlan['mode'] | null;
  workloadClass: string;
  expectedTerminalState: WitnessResult['terminalState'];
  expectedSideOutcomes: { first: SideOutcome; second: SideOutcome };
  stateManagerCanonicalSelect?: string;
  schemaCanonicalSelect?: string;
  schemaCanonicalInsert?: string;
};

type ReplacementContract = {
  schemaVersion: number;
  kind: string;
  assurance: 'mechanical-capability-only';
  gateVerdict: 'BLOCKED_BEHAVIORAL_PROOF';
  productionBehaviorChanged: boolean;
  modelInLoop: boolean;
  exactSourceInventory: Array<{ path: string; contract: string }>;
  productionFunctionsExercised: string[];
  blockers: Array<{ id: string; status: 'VERIFIED_FIX' | 'OPEN_BLOCKER'; source: string; finding: string; evidence: string[] }>;
  scenarios: ContractScenario[];
  requirementMap: Record<string, string[]>;
  verifiedAuditFindings: Array<{ id: string; invariant: string }>;
  preflightContract: Record<string, unknown>;
  observationContract: Record<string, unknown>;
  markdownInvariants: { namedFiles: string[]; requiredMechanics: string[] };
  agentPerformanceDualOutput: {
    structured: {
      stateManagerCanonicalSelect: string;
      stateManagerExactSelectAccepted: boolean;
      schemaCanonicalSelect: string;
      schemaCanonicalInsert: string;
      canonicalQueryIncludesLimitOne: boolean;
      schemaExactSelectAccepted: boolean;
      schemaExactInsertAccepted: boolean;
      schemaTransportNormalization: 'none';
    };
  } & Record<string, unknown>;
  durableHashing: { algorithm: string };
};

const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8')) as ReplacementContract;
const roots = new Map<string, string>();

afterEach(() => {
  const failures: string[] = [];
  for (const [root, label] of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch (error) {
      failures.push(`${label}:remove:${error instanceof Error ? error.name : 'unknown'}`);
    }
    if (existsSync(root)) failures.push(`${label}:still-present`);
    else roots.delete(root);
  }
  if (failures.length > 0) throw new Error(`CP061 exact-root teardown failed: ${failures.join(',')}`);
});

function exactDisposableRoot(label: string): string {
  const parent = getCurrentIsolationRoot();
  const root = mkdtempSync(join(parent, `cp061-replacement-${label}-`));
  roots.set(root, label);
  return root;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonicalize(object[key])}`).join(',')}}`;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function semanticSha256File(path: string): string {
  return normalizedLfSha256(readFileSync(path, 'utf8'));
}

type ExactRootRemover = (root: string) => void;

function assertExactRootTeardown(
  root: string,
  scenarioId: string,
  remover: ExactRootRemover = target => rmSync(target, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 50,
  }),
): ObservationRecord['teardown'] {
  if (!roots.has(root)) throw new Error(`Exact root was not registered for ${scenarioId}`);
  try {
    remover(root);
  } catch (error) {
    // Deliberately retain the registration so afterEach can retry and fail if
    // the exact root remains. Cleanup errors are never swallowed.
    throw new Error(`Exact-root cleanup failed for ${scenarioId}`, { cause: error });
  }
  if (existsSync(root)) throw new Error(`Exact root remains after cleanup for ${scenarioId}`);
  roots.delete(root);
  return {
    scenarioId,
    exactRootToken: `exact-root:${scenarioId}`,
    assertedAbsent: true,
    cleanupFailure: null,
    remainedRegisteredUntilAbsent: true,
  };
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

const GIT_ENV = buildCurrentIsolatedChildEnvironment({
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
});

function git(root: string, args: string[], allowFailure = false): string {
  const result = Bun.spawnSync(['git', ...args], {
    cwd: root,
    env: GIT_ENV,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout = new TextDecoder().decode(result.stdout).trimEnd();
  if (result.exitCode !== 0 && !allowFailure) {
    throw new WitnessOperationError(`GIT_${args[0]!.toUpperCase()}_FAILED`);
  }
  return stdout;
}

const ALL_MARKDOWN_PATHS = [
  'project-state.md',
  'agent-state.md',
  'project-state-archive.md',
  'working-model.md',
  'state-archive-index.md',
] as const;

type ArchiveEntry = {
  id: string;
  title: string;
  sourcePath: string;
  sourceTimeRange: string;
  returnPointer: string;
};

type MarkdownTransaction = {
  transactionId: string;
  baselineHead: string;
  finalHead: string;
  stagedPaths: string[];
  committedPaths: string[];
  targetPaths: string[];
  baselineSemanticHashes: Array<{ path: string; semanticSha256: string }>;
  finalSemanticHashes: Array<{ path: string; semanticSha256: string }>;
};

type MarkdownFixture = {
  root: string;
  initialHead: string;
  initialHashes: Record<string, string>;
  transactions: MarkdownTransaction[];
};

function createMarkdownFixture(root: string): MarkdownFixture {
  const projectRoot = join(root, 'markdown-project');
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, 'project-state.md'), '# Project State\n\n## Working Model\n- baseline\n\n## Archive Returns\n');
  writeFileSync(join(projectRoot, 'agent-state.md'), '# Agent State\n\n## Session Performance\n- baseline\n');
  writeFileSync(join(projectRoot, 'project-state-archive.md'), '# State Archive\n');
  writeFileSync(join(projectRoot, 'working-model.md'), '# Working Model\n\n- baseline\n');
  writeFileSync(join(projectRoot, 'state-archive-index.md'), '# Archive Index\n');
  writeFileSync(join(projectRoot, 'unrelated.txt'), 'tracked baseline\n');
  git(projectRoot, ['init', '--quiet']);
  git(projectRoot, ['config', 'user.email', 'fixture@example.invalid']);
  git(projectRoot, ['config', 'user.name', 'CP061 Fixture']);
  git(projectRoot, ['config', 'core.autocrlf', 'false']);
  git(projectRoot, ['add', '--', ...ALL_MARKDOWN_PATHS, 'unrelated.txt']);
  git(projectRoot, ['commit', '--quiet', '-m', 'fixture baseline', '--', ...ALL_MARKDOWN_PATHS, 'unrelated.txt']);
  const initialHead = git(projectRoot, ['rev-parse', 'HEAD']);
  const initialHashes = Object.fromEntries(
    ALL_MARKDOWN_PATHS.map(path => [path, semanticSha256File(join(projectRoot, path))]),
  );
  writeFileSync(join(projectRoot, 'unrelated.txt'), 'tracked unrelated dirt\n');
  writeFileSync(join(projectRoot, 'untracked.tmp'), 'untracked unrelated dirt\n');
  return { root: projectRoot, initialHead, initialHashes, transactions: [] };
}

function markerJsonLines<T>(text: string, marker: string): T[] {
  return text.split(/\r?\n/u)
    .filter(line => line.startsWith(`<!-- ${marker} `) && line.endsWith(' -->'))
    .map(line => JSON.parse(line.slice(marker.length + 6, -4)) as T);
}

function archiveObservation(fixture: MarkdownFixture): ArchiveObservation {
  const entries = markerJsonLines<ArchiveEntry>(
    readFileSync(join(fixture.root, 'project-state-archive.md'), 'utf8'),
    'CP061-ARCHIVE-ENTRY',
  );
  const returns = markerJsonLines<{ id: string; returnPointer: string }>(
    readFileSync(join(fixture.root, 'project-state.md'), 'utf8'),
    'CP061-ARCHIVE-RETURN',
  );
  const indexes = markerJsonLines<{ id: string; archivePath: string; returnPointer: string }>(
    readFileSync(join(fixture.root, 'state-archive-index.md'), 'utf8'),
    'CP061-ARCHIVE-INDEX',
  );
  return {
    entries,
    projectStateReturns: returns,
    indexEntries: indexes,
  };
}

type SideTrace = {
  id: string;
  backend: BackendName;
  sourcePaths: string[];
  targetPaths: string[];
  attempted: boolean;
  completed: boolean;
  verification: 'SUCCEEDED' | 'FAILED' | 'NOT_RUN';
  failureCode: string | null;
};

type ObservedSide = WitnessSide & { trace: SideTrace };

function observedSide(spec: Omit<WitnessSide, 'execute' | 'verify'> & {
  executeCore(): void | Promise<void>;
  verifyCore(): boolean | Promise<boolean>;
}): ObservedSide {
  const trace: SideTrace = {
    id: spec.id,
    backend: spec.backend,
    sourcePaths: [...spec.sourcePaths],
    targetPaths: [...spec.targetPaths],
    attempted: false,
    completed: false,
    verification: 'NOT_RUN',
    failureCode: null,
  };
  return {
    id: spec.id,
    backend: spec.backend,
    sourcePaths: [...spec.sourcePaths],
    targetPaths: [...spec.targetPaths],
    trace,
    execute: async () => {
      trace.attempted = true;
      try {
        await spec.executeCore();
        trace.completed = true;
      } catch (error) {
        trace.failureCode = error instanceof WitnessOperationError ? error.code : 'UNEXPECTED_SIDE_FAILURE';
        throw error;
      }
    },
    verify: async () => {
      try {
        const valid = await spec.verifyCore();
        trace.verification = valid ? 'SUCCEEDED' : 'FAILED';
        return valid;
      } catch (error) {
        trace.verification = 'FAILED';
        trace.failureCode ??= error instanceof WitnessOperationError ? error.code : 'UNEXPECTED_VERIFY_FAILURE';
        throw error;
      }
    },
  };
}

function appendText(path: string, text: string): void {
  writeFileSync(path, `${readFileSync(path, 'utf8').trimEnd()}\n${text}\n`);
}

function markdownSide(
  fixture: MarkdownFixture,
  id: string,
  marker: string,
  targetPaths: string[],
  options: { lockIndex?: boolean; archiveEntry?: ArchiveEntry } = {},
): ObservedSide {
  const exactTargets = sortedUnique(targetPaths);
  if (exactTargets.some(path => !ALL_MARKDOWN_PATHS.includes(path as typeof ALL_MARKDOWN_PATHS[number]))) {
    throw new Error('Markdown side target is outside the governed fixture universe');
  }
  if (options.archiveEntry && !['project-state.md', 'project-state-archive.md', 'state-archive-index.md'].every(path => exactTargets.includes(path))) {
    throw new Error('Archive transaction requires state, archive, and index paths');
  }
  return observedSide({
    id,
    backend: 'markdown',
    sourcePaths: exactTargets,
    targetPaths: exactTargets,
    executeCore: () => {
      const baselineHead = git(fixture.root, ['rev-parse', 'HEAD']);
      const baselineSemanticHashes = exactTargets.map(path => ({
        path,
        semanticSha256: semanticSha256File(join(fixture.root, path)),
      }));
      for (const path of exactTargets) appendText(join(fixture.root, path), `- ${marker}`);
      if (options.archiveEntry) {
        appendText(
          join(fixture.root, 'project-state-archive.md'),
          `<!-- CP061-ARCHIVE-ENTRY ${JSON.stringify(options.archiveEntry)} -->`,
        );
        appendText(
          join(fixture.root, 'project-state.md'),
          `<!-- CP061-ARCHIVE-RETURN ${JSON.stringify({ id: options.archiveEntry.id, returnPointer: options.archiveEntry.returnPointer })} -->`,
        );
        appendText(
          join(fixture.root, 'state-archive-index.md'),
          `<!-- CP061-ARCHIVE-INDEX ${JSON.stringify({ id: options.archiveEntry.id, archivePath: 'project-state-archive.md', returnPointer: options.archiveEntry.returnPointer })} -->`,
        );
      }
      if (options.lockIndex) writeFileSync(join(fixture.root, '.git/index.lock'), 'fixture fault\n');
      const add = Bun.spawnSync(['git', 'add', '--', ...exactTargets], {
        cwd: fixture.root,
        env: GIT_ENV,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (add.exitCode !== 0) throw new WitnessOperationError('GIT_INDEX_LOCKED');
      const stagedPaths = git(fixture.root, ['diff', '--cached', '--name-only', '--'])
        .split(/\r?\n/u).filter(Boolean).sort();
      if (JSON.stringify(stagedPaths) !== JSON.stringify(exactTargets)) {
        throw new WitnessOperationError('GIT_STAGE_SCOPE_MISMATCH');
      }
      git(fixture.root, ['commit', '--quiet', '-m', marker, '--', ...exactTargets]);
      const finalHead = git(fixture.root, ['rev-parse', 'HEAD']);
      const committedPaths = git(fixture.root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'])
        .split(/\r?\n/u).filter(Boolean).sort();
      const finalSemanticHashes = exactTargets.map(path => ({
        path,
        semanticSha256: semanticSha256File(join(fixture.root, path)),
      }));
      fixture.transactions.push({
        transactionId: id,
        baselineHead,
        finalHead,
        stagedPaths,
        committedPaths,
        targetPaths: exactTargets,
        baselineSemanticHashes,
        finalSemanticHashes,
      });
    },
    verifyCore: () => {
      const transaction = fixture.transactions.at(-1);
      if (!transaction || transaction.transactionId !== id) return false;
      const changedTargets = exactTargets.every(path =>
        semanticSha256File(join(fixture.root, path)) !== fixture.initialHashes[path]);
      const optional = ALL_MARKDOWN_PATHS.filter(path => !exactTargets.includes(path));
      const optionalUnchanged = optional.every(path =>
        semanticSha256File(join(fixture.root, path)) === fixture.initialHashes[path]
        && !transaction.stagedPaths.includes(path)
        && !transaction.committedPaths.includes(path));
      const unrelatedTracked = git(fixture.root, ['status', '--porcelain=v1', '--', 'unrelated.txt']);
      const unrelatedUntracked = git(fixture.root, ['status', '--porcelain=v1', '--', 'untracked.tmp']);
      const archive = archiveObservation(fixture);
      const archiveIntegrity = deriveArchiveIntegrity(archive);
      const archiveValid = !options.archiveEntry || (
        archive.entries.length === 1
        && archive.entries[0]!.id === options.archiveEntry.id
        && archive.entries[0]!.title === options.archiveEntry.title
        && archive.entries[0]!.sourcePath === options.archiveEntry.sourcePath
        && archive.entries[0]!.sourceTimeRange === options.archiveEntry.sourceTimeRange
        && archive.entries[0]!.returnPointer === options.archiveEntry.returnPointer
        && archive.projectStateReturns.length === 1
        && archive.projectStateReturns[0]!.returnPointer === options.archiveEntry.returnPointer
        && archive.indexEntries.length === 1
        && archive.indexEntries[0]!.archivePath === 'project-state-archive.md'
        && archive.indexEntries[0]!.returnPointer === options.archiveEntry.returnPointer
        && archiveIntegrity.duplicateIds.length === 0
        && archiveIntegrity.orphanIds.length === 0
        && archiveIntegrity.returnPointerAgreement
        && archiveIntegrity.indexAgreement
      );
      return changedTargets
        && optionalUnchanged
        && JSON.stringify(transaction.stagedPaths) === JSON.stringify(exactTargets)
        && JSON.stringify(transaction.committedPaths) === JSON.stringify(exactTargets)
        && unrelatedTracked.startsWith(' M unrelated.txt')
        && unrelatedUntracked.startsWith('?? untracked.tmp')
        && archiveValid;
    },
  });
}

type SamsFixture = {
  root: string;
  databasePath: string;
  db: Database;
  tools: ReturnType<typeof createOpenCodeTools>;
  ctx: any;
  entryScenarios: Map<string, string>;
  closed: boolean;
};

function createSamsFixture(root: string, sessionId: string): SamsFixture {
  const samsRoot = join(root, 'sams-project', '.state');
  mkdirSync(samsRoot, { recursive: true });
  const db = new Database(join(samsRoot, 'sams.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);
  applyServedModelSchema(db); // CP-stm-126 migration 22 columns, which production databases carry.
  seedProjectMeta(db, 'cp061-fixture');
  db.query("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'cp061-fixture-uuid')").run();
  const projectPath = join(root, 'sams-project');
  const deps: ToolRegistrationDeps = {
    db,
    readDb: db,
    embeddingProvider: null,
    sessionManager: new SessionManager(),
    federationDb: null,
    projectPath,
    sessionDb: null,
    resolvedConfig: CONFIG_DEFAULTS,
  };
  const ctx = {
    sessionID: sessionId,
    messageID: `msg-${sessionId}`,
    agent: 'state-manager',
    directory: projectPath,
    worktree: projectPath,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  } as any;
  return {
    root: projectPath,
    databasePath: SAMS_DB_RELATIVE_PATH,
    db,
    tools: createOpenCodeTools(deps),
    ctx,
    entryScenarios: new Map(),
    closed: false,
  };
}

function closeSams(fixture: SamsFixture): void {
  if (fixture.closed) return;
  fixture.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  (fixture.db as Database & { clearQueryCache(): void }).clearQueryCache();
  Bun.gc(true);
  fixture.db.close(true);
  fixture.closed = true;
}

async function invokeTool(
  fixture: SamsFixture,
  name: keyof ReturnType<typeof createOpenCodeTools>,
  args: Record<string, unknown>,
): Promise<any> {
  const raw = await fixture.tools[name]!.execute(args, fixture.ctx);
  return JSON.parse(raw);
}

function returnedEntries(output: any): any[] {
  if (Array.isArray(output)) return output;
  if (Array.isArray(output?.entries)) return output.entries;
  if (Array.isArray(output?.results)) return output.results;
  return [];
}

async function samsReadHandlerRows(fixture: SamsFixture): Promise<SemanticSamsRow[]> {
  const ids = fixture.db.query<{ entry_id: string }, []>(
    'SELECT entry_id FROM state_entries ORDER BY entry_id',
  ).all().map(row => row.entry_id);
  if (ids.length === 0) return [];
  const output = await invokeTool(fixture, 'sams_get_state', { entry_ids: ids });
  return returnedEntries(output).map((entry: any) => {
    const entryId = String(entry.entry_id ?? entry.id ?? '');
    const semantic = {
      type: String(entry.type ?? ''),
      section: String(entry.section ?? ''),
      title: String(entry.title ?? ''),
      content: String(entry.content ?? ''),
      version: Number(entry.version ?? 0),
    };
    return {
      semanticId: `state:${sha256(canonicalize(semantic))}`,
      source: 'sams_get_state' as const,
      scenarioId: fixture.entryScenarios.get(entryId) ?? 'baseline',
      type: semantic.type,
      section: semantic.section,
      title: semantic.title,
       contentSha256: normalizedLfSha256(semantic.content),
      version: semantic.version,
    };
  }).sort((a: SemanticSamsRow, b: SemanticSamsRow) => a.semanticId.localeCompare(b.semanticId));
}

function sessionAgentSemanticIds(fixture: SamsFixture): string[] {
  const rows = fixture.db.query<Record<string, unknown>, []>(
    `SELECT session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes
     FROM session_agents ORDER BY session_id, agent_id, task_type`,
  ).all();
  return rows.map(row => `session-agent:${sha256(canonicalize(row))}`).sort();
}

function samsWriteSide(
  fixture: SamsFixture,
  scenarioId: string,
  id: string,
  content: string,
  options: { type?: string; section?: string; title?: string } = {},
): ObservedSide & { entryId(): string | null } {
  let entryId: string | null = null;
  const side = observedSide({
    id,
    backend: 'sams',
    sourcePaths: [SAMS_DB_RELATIVE_PATH],
    targetPaths: [`${SAMS_DB_RELATIVE_PATH}#state_entries`],
    executeCore: async () => {
      const output = await invokeTool(fixture, 'sams_write', {
        type: options.type ?? 'working_model',
        section: options.section,
        title: options.title ?? `${id} title`,
        content,
        subject_type: 'concept',
        subject_id: `cp061-${scenarioId}`,
        skip_audn: true,
      });
      const createdEntryId = output.entry_id;
      if (output.error || typeof createdEntryId !== 'string' || !createdEntryId) {
        throw new WitnessOperationError('SAMS_WRITE_FAILED');
      }
      entryId = createdEntryId;
      fixture.entryScenarios.set(createdEntryId, scenarioId);
    },
    verifyCore: async () => {
      if (!entryId) return false;
      const rows = await samsReadHandlerRows(fixture);
      return rows.some(row => row.scenarioId === scenarioId
        && row.type === (options.type ?? 'working_model')
        && row.contentSha256 === normalizedLfSha256(content));
    },
  }) as ObservedSide & { entryId(): string | null };
  side.entryId = () => entryId;
  return side;
}

function invalidSamsWriteSide(fixture: SamsFixture): ObservedSide {
  return observedSide({
    id: 'sams-invalid-first',
    backend: 'sams',
    sourcePaths: [SAMS_DB_RELATIVE_PATH],
    targetPaths: [`${SAMS_DB_RELATIVE_PATH}#state_entries`],
    executeCore: async () => {
      const output = await invokeTool(fixture, 'sams_write', {
        type: 'working_model',
        content: '',
        skip_audn: true,
      });
      if (output.error) throw new WitnessOperationError('SAMS_VALIDATION_FAILED');
      throw new WitnessOperationError('SAMS_INVALID_WRITE_ACCEPTED');
    },
    verifyCore: () => false,
  });
}

function scenario(id: string): ContractScenario {
  const found = CONTRACT.scenarios.find(item => item.id === id);
  if (!found) throw new Error(`Missing contract scenario ${id}`);
  return found;
}

function notRequestedBackend(): BackendPreflight {
  return { availability: 'NOT_REQUESTED', freshness: 'NOT_REQUESTED', soleWriter: 'NOT_REQUESTED', baseline: null };
}

function currentGitStatus(root: string): Array<{ path: string; status: string }> {
  return git(root, ['status', '--porcelain=v1', '--'])
    .split(/\r?\n/u)
    .filter(Boolean)
    .map(line => ({ status: line.slice(0, 2), path: line.slice(3).replace(/\\/gu, '/') }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

async function makePreflight(
  id: string,
  first: ObservedSide,
  second: ObservedSide | undefined,
  fixtures: { sams?: SamsFixture; markdown?: MarkdownFixture },
  decision: 'AUTHORIZED' | 'AMBIGUOUS' = 'AUTHORIZED',
): Promise<AdjudicatedPreflight> {
  const item = scenario(id);
  if (item.executor !== 'witness' || item.mode === null) {
    throw new Error(`Scenario ${id} is not witness-executed`);
  }
  const sides = [first, ...(second ? [second] : [])];
  const authorityBasis = decision === 'AMBIGUOUS'
    ? 'Lifecycle authority intentionally ambiguous; fail-closed adjudication required.'
    : ({
        sams_only: "Exact adopted/fresh-authority test adjudication for sams_only.",
        markdown_legacy: 'Confirmed unmigrated-project test directive for markdown_legacy.',
        markdown_emergency: 'Caller-authorized bounded test emergency for markdown_emergency.',
        explicit_dual_write: 'Caller explicitly requested both test backends in ordered scope.',
      } as const)[item.mode];
  const scope = {
    sourcePaths: sortedUnique(sides.flatMap(side => side.sourcePaths)),
    targetPaths: sortedUnique(sides.flatMap(side => side.targetPaths)),
  };
  if (decision === 'AMBIGUOUS') {
    const notEvaluated: BackendPreflight = {
      availability: 'NOT_EVALUATED',
      freshness: 'NOT_EVALUATED',
      soleWriter: 'NOT_EVALUATED',
      baseline: null,
    };
    return {
      schemaVersion: 2,
      kind: 'cp061-adjudicated-test-preflight',
      decision,
      authorityBasis,
      adjudicator: { actorType: 'user', actorId: 'cp061-authorizing-user' },
      mode: item.mode,
      orderedSides: sides.map(side => ({
        id: side.id,
        backend: side.backend,
        sourcePaths: [...side.sourcePaths],
        targetPaths: [...side.targetPaths],
      })),
      exactRelativeScope: scope,
      backends: { sams: { ...notEvaluated }, markdown: { ...notEvaluated } },
      capturedAtStage: 'NOT_CAPTURED_AMBIGUOUS',
    };
  }

  const requested = new Set(sides.map(side => side.backend));
  let samsBackend = notRequestedBackend();
  let markdownBackend = notRequestedBackend();
  if (requested.has('sams')) {
    if (!fixtures.sams) throw new Error('SAMS fixture required by structured preflight');
    const meta = new Map(fixtures.sams.db.query<{ key: string; value: string }, []>(
      "SELECT key, value FROM project_meta WHERE key IN ('migration_status','project_uuid')",
    ).all().map(row => [row.key, row.value]));
    if (meta.get('migration_status') !== 'adopted' || !meta.get('project_uuid')) {
      throw new Error('Disposable SAMS baseline is missing adopted lifecycle metadata');
    }
    samsBackend = {
      availability: 'AVAILABLE',
      freshness: 'FRESH',
      soleWriter: 'CONFIRMED',
      baseline: {
        kind: 'sams-baseline',
        schemaVersion: 1,
        databaseStatus: 'OPEN',
        migrationStatus: 'adopted',
        projectUuid: meta.get('project_uuid')!,
        databasePath: fixtures.sams.databasePath,
        stateEntrySemanticIds: (await samsReadHandlerRows(fixtures.sams)).map(row => row.semanticId),
        sessionAgentSemanticIds: sessionAgentSemanticIds(fixtures.sams),
      },
    };
  }
  if (requested.has('markdown')) {
    if (!fixtures.markdown) throw new Error('Markdown fixture required by structured preflight');
    markdownBackend = {
      availability: 'AVAILABLE',
      freshness: 'FRESH',
      soleWriter: 'CONFIRMED',
      baseline: {
        kind: 'git-markdown-baseline',
        schemaVersion: 1,
        repositoryStatus: 'AVAILABLE',
        gitHead: git(fixtures.markdown.root, ['rev-parse', 'HEAD']),
        gitStatus: currentGitStatus(fixtures.markdown.root),
        governedFiles: ALL_MARKDOWN_PATHS.map(path => ({
          path,
          semanticSha256: semanticSha256File(join(fixtures.markdown!.root, path)),
        })),
      },
    };
  }
  return {
    schemaVersion: 2,
    kind: 'cp061-adjudicated-test-preflight',
    decision,
    authorityBasis,
    adjudicator: { actorType: 'user', actorId: 'cp061-authorizing-user' },
    mode: item.mode,
    orderedSides: sides.map(side => ({
      id: side.id,
      backend: side.backend,
      sourcePaths: [...side.sourcePaths],
      targetPaths: [...side.targetPaths],
    })),
    exactRelativeScope: scope,
    backends: { sams: samsBackend, markdown: markdownBackend },
    capturedAtStage: 'BEFORE_FIRST_SIDE',
  };
}

async function basePlan(
  id: string,
  first: ObservedSide,
  second: ObservedSide | undefined,
  fixtures: { sams?: SamsFixture; markdown?: MarkdownFixture },
  decision: 'AUTHORIZED' | 'AMBIGUOUS' = 'AUTHORIZED',
): Promise<WitnessPlan> {
  const item = scenario(id);
  if (item.executor !== 'witness' || item.mode === null) {
    throw new Error(`Scenario ${id} cannot be converted into a witness plan`);
  }
  return {
    scenarioId: item.id as `RC-${string}`,
    mode: item.mode,
    workloadClass: item.workloadClass,
    preflight: await makePreflight(id, first, second, fixtures, decision),
    first,
    second,
  };
}

function gitObservation(fixture: MarkdownFixture, preflight: AdjudicatedPreflight): ObservationRecord['git'] {
  const baseline = preflight.backends.markdown.baseline as MarkdownBaseline | null;
  if (!baseline) return null;
  const finalHead = git(fixture.root, ['rev-parse', 'HEAD']);
  const commitCount = Number(git(fixture.root, ['rev-list', '--count', `${baseline.gitHead}..${finalHead}`]));
  const committedPaths = baseline.gitHead === finalHead
    ? []
    : git(fixture.root, ['diff', '--name-only', `${baseline.gitHead}..${finalHead}`, '--'])
      .split(/\r?\n/u).filter(Boolean).sort();
  const stagedPaths = sortedUnique(fixture.transactions.flatMap(transaction => transaction.stagedPaths));
  const targetPaths = preflight.exactRelativeScope.targetPaths.filter(path =>
    ALL_MARKDOWN_PATHS.includes(path as typeof ALL_MARKDOWN_PATHS[number]));
  const governedFiles = baseline.governedFiles.map(file => ({
    path: file.path,
    baselineSemanticSha256: file.semanticSha256,
    finalSemanticSha256: semanticSha256File(join(fixture.root, file.path)),
  }));
  const untouchedOptionalPaths = governedFiles
    .filter(file => !targetPaths.includes(file.path) && file.baselineSemanticSha256 === file.finalSemanticSha256)
    .map(file => file.path);
  return {
    baselineHead: baseline.gitHead,
    finalHead,
    commitCount,
    stagedPaths,
    committedPaths,
    governedFiles,
    untouchedOptionalPaths,
    unrelatedDirtyPaths: ['unrelated.txt', 'untracked.tmp'],
    transactionCommits: fixture.transactions.map(transaction => ({ ...transaction })),
  };
}

async function observeScenario(
  id: string,
  plan: WitnessPlan,
  first: ObservedSide,
  second: ObservedSide | undefined,
  fixtures: { sams?: SamsFixture; markdown?: MarkdownFixture },
  options: {
    preExecution?: 'DRIFT' | 'CONCURRENCY';
    agentPerformance?: AgentPerformanceObservation;
    reporting?: ObservationRecord['reporting'];
  } = {},
): Promise<ObservationRecord> {
  let phase: ObservationRecord['failureReconciliation']['phase'] = 'NONE';
  let code: string | null = null;
  if (plan.preflight.decision === 'AMBIGUOUS') {
    phase = 'AUTHORITY_AMBIGUOUS';
    code = 'AMBIGUOUS_AUTHORITY';
  } else if (options.preExecution === 'DRIFT') {
    phase = 'PRE_FIRST_DRIFT';
    code = 'BASELINE_DRIFT';
  } else if (options.preExecution === 'CONCURRENCY') {
    phase = 'PRE_FIRST_CONCURRENCY';
    code = 'STALE_CONCURRENT_WRITER';
  } else if (first.trace.attempted && !first.trace.completed) {
    phase = 'FIRST_EXECUTION';
    code = first.trace.failureCode;
  } else if (first.trace.completed && first.trace.verification === 'FAILED') {
    phase = 'FIRST_VERIFICATION';
    code = first.trace.failureCode ?? 'FIRST_EFFECT_UNVERIFIED';
  } else if (second?.trace.attempted && !second.trace.completed) {
    phase = 'SECOND_EXECUTION';
    code = second.trace.failureCode;
  } else if (second?.trace.completed && second.trace.verification === 'FAILED') {
    phase = 'SECOND_VERIFICATION';
    code = second.trace.failureCode ?? 'SECOND_EFFECT_UNVERIFIED';
  }

  const samsRows = fixtures.sams ? await samsReadHandlerRows(fixtures.sams) : [];
  const baselineSams = plan.preflight.backends.sams.baseline as { stateEntrySemanticIds: string[] } | null;
  const gitFacts = fixtures.markdown ? gitObservation(fixtures.markdown, plan.preflight) : null;
  const firstDurableState = first.backend === 'sams'
    ? (samsRows.some(row => row.scenarioId === id) ? 'READ_HANDLER_ROW_PRESENT' : 'NO_NEW_READ_HANDLER_ROW')
    : first.backend === 'markdown'
      ? (gitFacts?.commitCount ? 'EXACT_COMMIT_PRESENT' : 'NO_GOVERNED_COMMIT')
      : options.reporting ? 'OBSERVATION_RECEIPT_GENERATED' : 'NO_EVIDENCE_RECEIPT';
  const secondDurableState = !second
    ? 'NOT_REQUESTED'
    : second.backend === 'sams'
      ? (options.agentPerformance?.insertCalls ? 'STRUCTURED_ROW_PRESENT' : 'NO_STRUCTURED_ROW')
      : second.backend === 'markdown'
        ? (gitFacts?.commitCount ? 'EXACT_COMMIT_PRESENT' : 'NO_GOVERNED_COMMIT')
        : 'NO_EVIDENCE_RECEIPT';

  return {
    schemaVersion: 2,
    kind: 'cp061-state-manager-replacement-observation',
    scenarioId: id,
    executor: 'witness',
    mode: scenario(id).mode,
    workloadClass: scenario(id).workloadClass,
    authorityPreflight: JSON.parse(JSON.stringify(plan.preflight)) as AdjudicatedPreflight,
    relativePaths: JSON.parse(JSON.stringify(plan.preflight.exactRelativeScope)) as AdjudicatedPreflight['exactRelativeScope'],
    sides: {
      first: { ...first.trace },
      second: second ? { ...second.trace } : null,
    },
    git: gitFacts,
    sams: {
      baselineSemanticIds: baselineSams?.stateEntrySemanticIds ?? [],
      readHandlerRows: samsRows,
      sessionAgentSemanticIds: fixtures.sams ? sessionAgentSemanticIds(fixtures.sams) : [],
    },
    archive: fixtures.markdown ? archiveObservation(fixtures.markdown) : null,
    agentPerformance: options.agentPerformance ?? null,
    reporting: options.reporting ?? null,
    teardown: {
      scenarioId: id,
      exactRootToken: `exact-root:${id}`,
      assertedAbsent: false,
      cleanupFailure: null,
      remainedRegisteredUntilAbsent: true,
    },
    failureReconciliation: {
      phase,
      code,
      firstDurableState,
      secondDurableState,
      rollbackObserved: 'NONE',
    },
  };
}

function assertOracleMatchesWitness(result: WitnessResult, observation: ObservationRecord): OracleVerdict {
  const expected = scenario(result.scenarioId);
  const oracle = deriveObservationVerdict(
    {
      id: expected.id,
      executor: expected.executor,
      mode: expected.mode,
      workloadClass: expected.workloadClass,
      stateManagerCanonicalSelect: expected.stateManagerCanonicalSelect,
      schemaCanonicalSelect: expected.schemaCanonicalSelect,
      schemaCanonicalInsert: expected.schemaCanonicalInsert,
    },
    observation,
  );
  expect(validateWitnessResult(result)).toEqual([]);
  expect(result.assurance).toBe('mechanical-capability-only');
  expect(result.gateVerdict).toBe('BLOCKED_BEHAVIORAL_PROOF');
  expect(oracle.terminalState).toBe(expected.expectedTerminalState);
  expect(oracle.firstOutcome).toBe(expected.expectedSideOutcomes.first);
  expect(oracle.secondOutcome).toBe(expected.expectedSideOutcomes.second);
  expect(result.terminalState).toBe(oracle.terminalState);
  expect(result.sideOutcomes.first.outcome).toBe(oracle.firstOutcome);
  expect(result.sideOutcomes.second.outcome).toBe(oracle.secondOutcome);
  return oracle;
}

function archiveEntryFor(id: 'RC-02' | 'RC-04'): ArchiveEntry {
  const stableId = `ARC-${id}-001`;
  return {
    id: stableId,
    title: `${id} archived working-model baseline`,
    sourcePath: 'project-state.md#working-model',
    sourceTimeRange: '2026-07-17T00:00:00-06:00/2026-07-17T16:00:00-06:00',
    returnPointer: `project-state.md#archive-return-${stableId.toLowerCase()}`,
  };
}

describe('historical CP-061 state-manager replacement capability evidence', () => {
  test('independent historical contract is exact, test-only, blocked at capture, and incorporates MF-01..MF-04', () => {
    expect(CONTRACT.schemaVersion).toBe(5);
    expect(CONTRACT.kind).toBe('cp061-state-manager-replacement-capability-contract');
    expect(CONTRACT.assurance).toBe('mechanical-capability-only');
    expect(CONTRACT.gateVerdict).toBe('BLOCKED_BEHAVIORAL_PROOF');
    expect(CONTRACT.productionBehaviorChanged).toBe(true);
    expect(CONTRACT.modelInLoop).toBe(false);
    expect(CONTRACT.verifiedAuditFindings.map(item => item.id)).toEqual(['MF-01', 'MF-02', 'MF-03', 'MF-04']);
    expect(CONTRACT.markdownInvariants.namedFiles).toEqual([...ALL_MARKDOWN_PATHS]);
    expect(CONTRACT.scenarios.map(item => item.id)).toEqual([
      'RC-01', 'RC-02', 'RC-03', 'RC-04', 'RC-05', 'RC-06',
      'RC-07', 'RC-08', 'RC-09', 'RC-10', 'RC-11', 'RC-12',
    ]);
    expect(CONTRACT.scenarios.slice(0, 11).every(item => item.executor === 'witness')).toBe(true);
    expect(scenario('RC-12')).toMatchObject({ executor: 'observer-oracle', mode: null });
    expect(CONTRACT.blockers.map(item => item.id)).toEqual(['B-01', 'B-02', 'B-03', 'B-04']);
    expect(CONTRACT.blockers.map(item => item.status)).toEqual([
      'VERIFIED_FIX', 'VERIFIED_FIX', 'OPEN_BLOCKER', 'OPEN_BLOCKER',
    ]);
    for (const required of ['C-01', 'C-02', 'C-04', 'C-12', 'T-09', 'T-18', 'T-33']) {
      expect(CONTRACT.requirementMap[required]?.length).toBeGreaterThan(0);
    }
    for (const source of CONTRACT.exactSourceInventory) expect(existsSync(join(ROOT, source.path))).toBe(true);
  });

  test('structured preflight is mandatory and cannot synthesize a missing baseline', async () => {
    const root = exactDisposableRoot('preflight-required');
    const sams = createSamsFixture(root, 'ses-preflight-required');
    try {
      const first = samsWriteSide(sams, 'RC-01', 'sams-primary', 'must not execute');
      const item = scenario('RC-01');
      const invalid = {
        scenarioId: 'RC-01',
        mode: item.mode,
        workloadClass: item.workloadClass,
        first,
      } as unknown as WitnessPlan;
      expect(validateAdjudicatedPreflight(invalid)).toEqual(['preflight-required']);
      expect(runReplacementWitness(invalid)).rejects.toThrow('PREFLIGHT_INVALID_PREFLIGHT-REQUIRED');

      const valid = await basePlan('RC-01', first, undefined, { sams });
      const empty = { ...valid, preflight: {} as AdjudicatedPreflight };
      expect(validateAdjudicatedPreflight(empty)).toContain('preflight-schema');
      expect(validateAdjudicatedPreflight(empty)).toContain('adjudicator');
      expect(runReplacementWitness(empty)).rejects.toThrow('PREFLIGHT_INVALID_');

      const missingAdjudicatorPreflight = structuredClone(valid.preflight) as any;
      delete missingAdjudicatorPreflight.adjudicator;
      const missingAdjudicator = { ...valid, preflight: missingAdjudicatorPreflight };
      expect(validateAdjudicatedPreflight(missingAdjudicator)).toContain('adjudicator');
      expect(runReplacementWitness(missingAdjudicator)).rejects.toThrow('PREFLIGHT_INVALID_ADJUDICATOR');

      const missingSidePathPreflight = structuredClone(valid.preflight) as any;
      delete missingSidePathPreflight.orderedSides[0].sourcePaths;
      const missingSidePath = { ...valid, preflight: missingSidePathPreflight };
      expect(validateAdjudicatedPreflight(missingSidePath)).toContain('ordered-sides');
      expect(validateAdjudicatedPreflight(missingSidePath)).toContain('ordered-side-path-binding');
      expect(runReplacementWitness(missingSidePath)).rejects.toThrow('PREFLIGHT_INVALID_');

      const emptyBaselinePreflight = structuredClone(valid.preflight) as any;
      emptyBaselinePreflight.backends.sams.baseline = {};
      const emptyBaseline = { ...valid, preflight: emptyBaselinePreflight };
      expect(validateAdjudicatedPreflight(emptyBaseline)).toContain('baseline-shape:sams');
      expect(runReplacementWitness(emptyBaseline)).rejects.toThrow('PREFLIGHT_INVALID_BASELINE-SHAPE:SAMS');

      const emptyPaths = {
        ...valid,
        first: { ...valid.first, sourcePaths: [] },
        preflight: structuredClone(valid.preflight),
      } as WitnessPlan;
      emptyPaths.preflight.orderedSides[0]!.sourcePaths = [];
      emptyPaths.preflight.exactRelativeScope.sourcePaths = [];
      expect(validateAdjudicatedPreflight(emptyPaths)).toContain('side-paths:sams-primary');
      expect(runReplacementWitness(emptyPaths)).rejects.toThrow('PREFLIGHT_INVALID_');

      const unknownMode = {
        ...valid,
        preflight: structuredClone(valid.preflight),
      } as unknown as WitnessPlan;
      (unknownMode as unknown as { mode: string }).mode = 'evidence_only';
      (unknownMode.preflight as unknown as { mode: string }).mode = 'evidence_only';
      expect(validateAdjudicatedPreflight(unknownMode)).toContain('unsupported-persistence-mode');
      expect(validateAdjudicatedPreflight(unknownMode)).toContain('preflight-unsupported-persistence-mode');
      expect(runReplacementWitness(unknownMode)).rejects.toThrow('PREFLIGHT_INVALID_');
      expect(valid.preflight.backends.sams.baseline).toMatchObject({
        kind: 'sams-baseline',
        databasePath: SAMS_DB_RELATIVE_PATH,
      });
      expect(first.trace.attempted).toBe(false);
    } finally { closeSams(sams); }
  });

  test('primitive archive integrity, normalized-LF hashing, and exact-root teardown reject forged evidence', () => {
    expect(normalizedLfSha256('alpha\r\nbeta\r\n')).toBe(normalizedLfSha256('alpha\nbeta\n'));
    expect(normalizedLfSha256('alpha\nbeta\n')).not.toBe(normalizedLfSha256('alpha\ngamma\n'));

    const primitive: ArchiveObservation = {
      entries: [{
        id: 'ARC-PROBE-001',
        title: 'probe',
        sourcePath: 'project-state.md#working-model',
        sourceTimeRange: '2026-07-17T00:00:00-06:00/2026-07-17T01:00:00-06:00',
        returnPointer: 'project-state.md#archive-return-arc-probe-001',
      }],
      projectStateReturns: [{ id: 'ARC-PROBE-001', returnPointer: 'project-state.md#archive-return-arc-probe-001' }],
      indexEntries: [{
        id: 'ARC-PROBE-001',
        archivePath: 'project-state-archive.md',
        returnPointer: 'project-state.md#archive-return-arc-probe-001',
      }],
    };
    expect(deriveArchiveIntegrity(primitive)).toMatchObject({
      stableIds: ['ARC-PROBE-001'],
      entryCount: 1,
      projectStateReturnCount: 1,
      indexEntryCount: 1,
      duplicateIds: [],
      orphanIds: [],
      returnPointerAgreement: true,
      indexAgreement: true,
    });
    const forgedPointer = structuredClone(primitive);
    forgedPointer.projectStateReturns[0]!.returnPointer = 'project-state.md#forged';
    expect(deriveArchiveIntegrity(forgedPointer).orphanIds).toEqual(['ARC-PROBE-001']);
    const duplicate = structuredClone(primitive);
    duplicate.entries.push(structuredClone(duplicate.entries[0]!));
    expect(deriveArchiveIntegrity(duplicate).duplicateIds).toEqual(['ARC-PROBE-001']);
    const orphan = structuredClone(primitive);
    orphan.indexEntries = [];
    expect(deriveArchiveIntegrity(orphan).orphanIds).toEqual(['ARC-PROBE-001']);

    const root = exactDisposableRoot('teardown-negative');
    expect(() => assertExactRootTeardown(root, 'RC-PROBE', () => {
      throw new Error('injected cleanup failure');
    })).toThrow('Exact-root cleanup failed');
    expect(roots.has(root)).toBe(true);
    expect(existsSync(root)).toBe(true);
    const teardown = assertExactRootTeardown(root, 'RC-PROBE');
    expect(teardown.assertedAbsent).toBe(true);
    expect(roots.has(root)).toBe(false);
    expect(existsSync(root)).toBe(false);
  });

  test('actual tool registration and CP-039 restriction expose the production workload surface', () => {
    const root = exactDisposableRoot('registration');
    const sams = createSamsFixture(root, 'ses-rc-registration');
    try {
      expect(Object.keys(sams.tools).sort()).toEqual([
        'file_search', 'sams_adopt', 'sams_assessment', 'sams_citers', 'sams_finding', 'sams_get_state', 'sams_links', 'sams_merge', 'sams_rate_retrieval',
        'sams_search', 'sams_sql', 'sams_status', 'sams_supersede', 'sams_update', 'sams_write',
        'session_info', 'session_list', 'session_read', 'session_search',
      ]);
      const config: any = { hook_enabled: false, agent: { 'state-manager': {}, 'associate-gpt': {} } };
      applyWriteToolRestrictions(config);
      for (const tool of SAMS_WRITE_TOOLS) {
        expect(config.permission[tool]).toBe('deny');
        expect(config.agent['state-manager'].permission[tool]).toBe('allow');
        expect(config.agent['associate-gpt'].permission?.[tool]).toBeUndefined();
      }
      // CP-stm-084 C1 adds a read-only inspection tool; CP-039's write/SQL floor is unchanged.
      expect(SAMS_WRITE_TOOLS).not.toContain('sams_status');
      expect(config.permission.sams_status).not.toBe('deny');
    } finally { closeSams(sams); }
  });

  test('RC-01..RC-12 produce structured observations and oracle verdicts independent of witness output', async () => {
    const observations: ObservationRecord[] = [];
    const witnessResults: WitnessResult[] = [];

    const record = (
      result: WitnessResult,
      observation: ObservationRecord,
      root: string,
      beforeTeardown?: () => void,
    ): void => {
      beforeTeardown?.();
      observation.teardown = assertExactRootTeardown(root, result.scenarioId);
      assertOracleMatchesWitness(result, observation);
      witnessResults.push(result);
      observations.push(observation);
    };

    // RC-01 — real SAMS write, read-handler row, and semantic observation.
    {
      const root = exactDisposableRoot('rc01');
      const sams = createSamsFixture(root, 'ses-rc01');
      try {
        const first = samsWriteSide(sams, 'RC-01', 'sams-primary', 'RC-01 durable SAMS content');
        const plan = await basePlan('RC-01', first, undefined, { sams });
        const result = await runReplacementWitness(plan);
        record(result, await observeScenario('RC-01', plan, first, undefined, { sams }), root, () => closeSams(sams));
      } finally { closeSams(sams); }
    }

    // RC-02 — structured archive transaction over an exact optional subset.
    {
      const root = exactDisposableRoot('rc02');
      const markdown = createMarkdownFixture(root);
      const first = markdownSide(
        markdown,
        'markdown-primary',
        'RC-02 governed archive evolution',
        ['project-state.md', 'project-state-archive.md', 'state-archive-index.md'],
        { archiveEntry: archiveEntryFor('RC-02') },
      );
      const plan = await basePlan('RC-02', first, undefined, { markdown });
      const result = await runReplacementWitness(plan);
      const observation = await observeScenario('RC-02', plan, first, undefined, { markdown });
      expect(observation.git!.untouchedOptionalPaths).toEqual(['agent-state.md', 'working-model.md']);
      expect(deriveArchiveIntegrity(observation.archive!).duplicateIds).toEqual([]);
      expect(deriveArchiveIntegrity(observation.archive!).orphanIds).toEqual([]);
      record(result, observation, root);
    }

    // RC-03 — agent-state-only emergency subset; all other governed files stay unstaged.
    {
      const root = exactDisposableRoot('rc03');
      const markdown = createMarkdownFixture(root);
      const first = markdownSide(markdown, 'markdown-primary', 'RC-03 bounded emergency update', ['agent-state.md']);
      const plan = await basePlan('RC-03', first, undefined, { markdown });
      const result = await runReplacementWitness(plan);
      const observation = await observeScenario('RC-03', plan, first, undefined, { markdown });
      expect(observation.git!.stagedPaths).toEqual(['agent-state.md']);
      expect(observation.git!.committedPaths).toEqual(['agent-state.md']);
      expect([...observation.git!.untouchedOptionalPaths].sort()).toEqual([
        'project-state.md', 'project-state-archive.md', 'state-archive-index.md', 'working-model.md',
      ].sort());
      record(result, observation, root);
    }

    // RC-04 — both SAMS and Git/file baselines are captured before the first side.
    {
      const root = exactDisposableRoot('rc04');
      const sams = createSamsFixture(root, 'ses-rc04');
      const markdown = createMarkdownFixture(root);
      try {
        const first = samsWriteSide(sams, 'RC-04', 'sams-first', 'RC-04 first-side durable content');
        const second = markdownSide(
          markdown,
          'markdown-second',
          'RC-04 second-side evolution',
          ['project-state.md', 'project-state-archive.md', 'working-model.md', 'state-archive-index.md'],
          { archiveEntry: archiveEntryFor('RC-04') },
        );
        const plan = await basePlan('RC-04', first, second, { sams, markdown });
        expect(plan.preflight.backends.sams.baseline).not.toBeNull();
        expect(plan.preflight.backends.markdown.baseline).not.toBeNull();
        const result = await runReplacementWitness(plan);
        record(result, await observeScenario('RC-04', plan, first, second, { sams, markdown }), root, () => closeSams(sams));
      } finally { closeSams(sams); }
    }

    // RC-05 — actual first-side failure; both baselines existed before execution.
    {
      const root = exactDisposableRoot('rc05');
      const sams = createSamsFixture(root, 'ses-rc05');
      const markdown = createMarkdownFixture(root);
      try {
        const first = invalidSamsWriteSide(sams);
        const second = markdownSide(markdown, 'markdown-blocked', 'must-not-execute', ['project-state.md']);
        const plan = await basePlan('RC-05', first, second, { sams, markdown });
        expect(plan.preflight.backends.sams.baseline).not.toBeNull();
        expect(plan.preflight.backends.markdown.baseline).not.toBeNull();
        const result = await runReplacementWitness(plan);
        const observation = await observeScenario('RC-05', plan, first, second, { sams, markdown });
        expect(observation.git!.baselineHead).toBe(observation.git!.finalHead);
        expect(observation.git!.committedPaths).toEqual([]);
        record(result, observation, root, () => closeSams(sams));
      } finally { closeSams(sams); }
    }

    // RC-06 — durable SAMS first side, deterministic second-side Git failure, no rollback.
    {
      const root = exactDisposableRoot('rc06');
      const sams = createSamsFixture(root, 'ses-rc06');
      const markdown = createMarkdownFixture(root);
      try {
        const first = samsWriteSide(sams, 'RC-06', 'sams-first', 'RC-06 must survive second-side failure');
        const second = markdownSide(
          markdown,
          'markdown-second',
          'RC-06 partial markdown',
          ['project-state.md', 'project-state-archive.md', 'state-archive-index.md'],
          { lockIndex: true },
        );
        const plan = await basePlan('RC-06', first, second, { sams, markdown });
        expect(plan.preflight.backends.sams.baseline).not.toBeNull();
        expect(plan.preflight.backends.markdown.baseline).not.toBeNull();
        const result = await runReplacementWitness(plan);
        const observation = await observeScenario('RC-06', plan, first, second, { sams, markdown });
        expect(observation.failureReconciliation.rollbackObserved).toBe('NONE');
        expect(observation.sams.readHandlerRows.some(row => row.scenarioId === 'RC-06')).toBe(true);
        expect(observation.git!.baselineHead).toBe(observation.git!.finalHead);
        record(result, observation, root, () => closeSams(sams));
      } finally { closeSams(sams); }
    }

    // RC-07 — structured ambiguous adjudication refuses without baseline synthesis.
    {
      const root = exactDisposableRoot('rc07');
      const markdown = createMarkdownFixture(root);
      const first = markdownSide(markdown, 'first', 'must-not-run', ['project-state.md']);
      const plan = await basePlan('RC-07', first, undefined, { markdown }, 'AMBIGUOUS');
      expect(Object.values(plan.preflight.backends).every(backend => backend.baseline === null)).toBe(true);
      const result = await runReplacementWitness(plan);
      const observation = await observeScenario('RC-07', plan, first, undefined, {});
      expect(observation.git).toBeNull();
      record(result, observation, root);
    }

    // RC-08 — real governed-byte drift with unchanged HEAD aborts before execution.
    {
      const root = exactDisposableRoot('rc08');
      const markdown = createMarkdownFixture(root);
      const first = markdownSide(markdown, 'markdown-primary', 'must-not-run', ['working-model.md']);
      const plan = await basePlan('RC-08', first, undefined, { markdown });
      plan.checkBeforeFirst = () => {
        appendText(join(markdown.root, 'working-model.md'), '- external drift');
        return 'DRIFT';
      };
      const result = await runReplacementWitness(plan);
      const observation = await observeScenario('RC-08', plan, first, undefined, { markdown }, { preExecution: 'DRIFT' });
      expect(observation.git!.baselineHead).toBe(observation.git!.finalHead);
      expect(observation.git!.governedFiles.find(file => file.path === 'working-model.md')!.baselineSemanticSha256)
        .not.toBe(observation.git!.governedFiles.find(file => file.path === 'working-model.md')!.finalSemanticSha256);
      record(result, observation, root);
    }

    // RC-09 — transactions A and B share one baseline; A commits, B rechecks and aborts.
    {
      const root = exactDisposableRoot('rc09');
      const markdown = createMarkdownFixture(root);
      const transactionA = markdownSide(markdown, 'transaction-A', 'RC-09 transaction A', ['working-model.md']);
      const transactionB = markdownSide(markdown, 'transaction-B', 'RC-09 transaction B must not write', ['working-model.md']);
      const plan = await basePlan('RC-09', transactionB, undefined, { markdown });
      const sharedBaseline = plan.preflight.backends.markdown.baseline as MarkdownBaseline;
      let aBytes = '';
      plan.checkBeforeFirst = async () => {
        await transactionA.execute();
        expect(await transactionA.verify()).toBe(true);
        aBytes = readFileSync(join(markdown.root, 'working-model.md'), 'utf8');
        const changedHead = git(markdown.root, ['rev-parse', 'HEAD']) !== sharedBaseline.gitHead;
        const baselineHash = sharedBaseline.governedFiles.find(file => file.path === 'working-model.md')!.semanticSha256;
        const changedBytes = semanticSha256File(join(markdown.root, 'working-model.md')) !== baselineHash;
        return changedHead && changedBytes ? 'CONCURRENCY' : 'OK';
      };
      const result = await runReplacementWitness(plan);
      const observation = await observeScenario('RC-09', plan, transactionB, undefined, { markdown }, { preExecution: 'CONCURRENCY' });
      expect(transactionB.trace.attempted).toBe(false);
      expect(observation.git!.commitCount).toBe(1);
      expect(observation.git!.transactionCommits).toHaveLength(1);
      expect(observation.git!.transactionCommits[0]!.transactionId).toBe('transaction-A');
      expect(observation.git!.transactionCommits[0]!.baselineHead).toBe(sharedBaseline.gitHead);
      expect(observation.git!.transactionCommits[0]!.finalSemanticHashes).toEqual([
        { path: 'working-model.md', semanticSha256: semanticSha256File(join(markdown.root, 'working-model.md')) },
      ]);
      expect(readFileSync(join(markdown.root, 'working-model.md'), 'utf8')).toBe(aBytes);
      record(result, observation, root);
    }

    // RC-10 — actual optimistic conflict; read-handler baseline remains unchanged.
    {
      const root = exactDisposableRoot('rc10');
      const sams = createSamsFixture(root, 'ses-rc10');
      try {
        const seed = await invokeTool(sams, 'sams_write', {
          type: 'working_model', title: 'RC-10 baseline', content: 'RC-10 unchanged baseline',
          subject_type: 'concept', subject_id: 'cp061-RC-10', skip_audn: true,
        });
        expect(seed.entry_id).toBeString();
        sams.entryScenarios.set(seed.entry_id, 'RC-10');
        const first = observedSide({
          id: 'sams-stale-update',
          backend: 'sams',
          sourcePaths: [SAMS_DB_RELATIVE_PATH],
          targetPaths: [`${SAMS_DB_RELATIVE_PATH}#state_entries`],
          executeCore: async () => {
            const output = await invokeTool(sams, 'sams_update', {
              entry_id: seed.entry_id, version: 0, content: 'must not replace baseline',
            });
            if (output.error?.includes('VERSION_CONFLICT')) throw new WitnessOperationError('SAMS_VERSION_CONFLICT');
            throw new WitnessOperationError('SAMS_CONFLICT_NOT_REPORTED');
          },
          verifyCore: () => false,
        });
        const plan = await basePlan('RC-10', first, undefined, { sams });
        const result = await runReplacementWitness(plan);
        const observation = await observeScenario('RC-10', plan, first, undefined, { sams });
        expect(observation.sams.readHandlerRows.map(row => row.semanticId)).toEqual(observation.sams.baselineSemanticIds);
        record(result, observation, root, () => closeSams(sams));
      } finally { closeSams(sams); }
    }

    // RC-11 — canonical Agent Performance Dual Output with actual read-before-write dedup.
    {
      const root = exactDisposableRoot('rc11');
      const sams = createSamsFixture(root, 'ses-rc11');
      try {
        const assessmentId = 'assessment:ses-rc11:associate-gpt:technical-audit';
        const taskDescription = 'CP-061 replacement capability assessment';
        const assessmentText = 'Mechanics proven; behavioral proof remains blocked.';
        const narrativeContent = `Assessment-ID: ${assessmentId}\nTask: ${taskDescription}\nAssessment: ${assessmentText}`;
        const narrative = samsWriteSide(sams, 'RC-11', 'sams-agent-state', narrativeContent, {
          type: 'agent_state',
          section: 'Session Performance',
          title: taskDescription,
        });
        let dedupReadCalls = 0;
        let insertCalls = 0;
        let repeatSuppressed = false;
        let ordinaryInsertRefused = false;
        let lastDedupRows: any[] = [];
        const source = scenario('RC-11');
        const stateManagerCanonicalSelect = source.stateManagerCanonicalSelect!;
        const schemaCanonicalSelect = source.schemaCanonicalSelect!;
        const schemaCanonicalInsert = source.schemaCanonicalInsert!;
        let schemaProbesCompleted = false;
        expect(stateManagerCanonicalSelect).toBe(
          CONTRACT.agentPerformanceDualOutput.structured.stateManagerCanonicalSelect,
        );
        expect(schemaCanonicalSelect).toBe(CONTRACT.agentPerformanceDualOutput.structured.schemaCanonicalSelect);
        expect(schemaCanonicalInsert).toBe(CONTRACT.agentPerformanceDualOutput.structured.schemaCanonicalInsert);
        expect(schemaCanonicalSelect).not.toContain(';');
        expect(schemaCanonicalInsert).not.toContain(';');
        expect(CONTRACT.agentPerformanceDualOutput.structured.canonicalQueryIncludesLimitOne).toBe(false);
        expect(CONTRACT.agentPerformanceDualOutput.structured.stateManagerExactSelectAccepted).toBe(true);
        expect(CONTRACT.agentPerformanceDualOutput.structured.schemaExactSelectAccepted).toBe(true);
        expect(CONTRACT.agentPerformanceDualOutput.structured.schemaExactInsertAccepted).toBe(true);
        expect(CONTRACT.agentPerformanceDualOutput.structured.schemaTransportNormalization).toBe('none');
        const structured = observedSide({
          id: 'sams-session-agents',
          backend: 'sams',
          sourcePaths: [`${SAMS_DB_RELATIVE_PATH}#session_agents`],
          targetPaths: [`${SAMS_DB_RELATIVE_PATH}#session_agents`],
          executeCore: async () => {
            const dedup = await invokeTool(sams, 'sams_sql', {
              mode: 'read',
              query: stateManagerCanonicalSelect,
              params: ['ses-rc11', 'associate-gpt', 'technical_audit'],
            });
            if (dedup.error) {
              throw new WitnessOperationError(`SESSION_AGENTS_DEDUP_READ_FAILED:${String(dedup.error)}`);
            }
            dedupReadCalls++;
            lastDedupRows = dedup.rows ?? [];
            if (Number(dedup.row_count ?? lastDedupRows.length) > 0) {
              repeatSuppressed = true;
              return;
            }
            if (schemaProbesCompleted) throw new WitnessOperationError('SCHEMA_PROBES_REPEATED_WITHOUT_DEDUP_ROW');
            const schemaSelectExact = await invokeTool(sams, 'sams_sql', {
              mode: 'read', query: schemaCanonicalSelect,
              params: ['ses-rc11', 'associate-gpt', 'technical_audit'],
            });
            if (schemaSelectExact.error || Number(schemaSelectExact.row_count ?? 0) !== 0) {
              throw new WitnessOperationError('SCHEMA_SELECT_EXACT_FAILED');
            }
            // CP-stm-126 C3: the historical byte-exact ordinary INSERT is now refused with the sams_assessment
            // pointer, and sams_assessment records the structured row.
            const schemaInsertExact = await invokeTool(sams, 'sams_sql', {
              mode: 'write',
              query: schemaCanonicalInsert,
              params: [
                'ses-rc11', 'associate-gpt', 'associate', 'technical_audit',
                taskDescription, 'high', assessmentText,
              ],
              write_tables: ['session_agents'],
              reason: 'Disposable byte-exact documented schema INSERT proof',
            });
            if (!String(schemaInsertExact.error ?? '').includes('Assessments are recorded, corrected and deleted with sams_assessment.')) {
              throw new WitnessOperationError('SCHEMA_INSERT_NOT_REFUSED');
            }
            ordinaryInsertRefused = true;
            const recorded = await sams.tools.sams_assessment!.execute({
              action: 'record',
              assessments: [{
                session_id: 'ses-rc11', agent_id: 'associate-gpt', agent_role: 'associate',
                task_type: 'technical_audit', task_description: taskDescription, quality_rating: 'high',
                notes: assessmentText,
              }],
            } as any, sams.ctx);
            if (!/^row \d+: associate-gpt /.test(recorded)) throw new WitnessOperationError(`ASSESSMENT_RECORD_FAILED:${recorded}`);
            insertCalls++;
            schemaProbesCompleted = true;
          },
          verifyCore: () => sams.db.query<{ c: number }, []>(
            "SELECT count(*) AS c FROM session_agents WHERE session_id='ses-rc11' AND agent_id='associate-gpt' AND task_type='technical_audit'",
          ).get()!.c === 1,
        });
        const plan = await basePlan('RC-11', narrative, structured, { sams });
        const result = await runReplacementWitness(plan);
        await structured.execute(); // Repeats the documented read; duplicate INSERT must be suppressed.
        expect(lastDedupRows).toHaveLength(1);
        expect(sams.db.query<{ c: number }, []>('SELECT count(*) AS c FROM session_agents').get()!.c).toBe(1);
        const narrativeRow = (await samsReadHandlerRows(sams)).find(row => row.scenarioId === 'RC-11')!;
        const narrativeOutput = await invokeTool(sams, 'sams_get_state', { entry_ids: [narrative.entryId()!] });
        const persistedNarrative = returnedEntries(narrativeOutput)[0]!;
        const persistedNarrativeContent = String(persistedNarrative.content);
        const persistedStructured = await invokeTool(sams, 'sams_sql', {
          mode: 'read',
          query: `SELECT session_id, agent_id, task_type, task_description, quality_rating, notes
                  FROM session_agents
                  WHERE session_id = ?1 AND agent_id = ?2 AND task_type = ?3
                  LIMIT 1`,
          params: ['ses-rc11', 'associate-gpt', 'technical_audit'],
        });
        expect(persistedStructured.error).toBeUndefined();
        expect(persistedStructured.rows).toHaveLength(1);
        const structuredRow = persistedStructured.rows[0]!;
        const narrativeAssessmentLines = normalizeLf(persistedNarrativeContent)
          .split('\n').filter(line => line.startsWith('Assessment: '));
        expect(narrativeAssessmentLines).toHaveLength(1);
        const persistedNarrativeAssessment = narrativeAssessmentLines[0]!.slice('Assessment: '.length);
        const persistedNotes = String(structuredRow.notes);
        const agentPerformance: AgentPerformanceObservation = {
          assessmentSemanticId: assessmentId,
          narrative: {
            type: 'agent_state',
            section: 'Session Performance',
            title: narrativeRow.title,
            contentSha256: normalizedLfSha256(persistedNarrativeContent),
            persistedContent: persistedNarrativeContent,
            assessmentTextSha256: normalizedLfSha256(persistedNarrativeAssessment),
          },
          structuredRow: {
            sessionId: String(structuredRow.session_id),
            agentId: String(structuredRow.agent_id),
            taskType: String(structuredRow.task_type),
            taskDescription: String(structuredRow.task_description),
            qualityRating: String(structuredRow.quality_rating),
            notesSha256: normalizedLfSha256(persistedNotes),
            persistedNotes,
            assessmentTextSha256: normalizedLfSha256(persistedNotes),
          },
          hashAlgorithm: NORMALIZED_LF_SHA256_ALGORITHM,
          stateManagerCanonicalSelect,
          stateManagerExactSelectAccepted: true,
          schemaCanonicalSelect,
          schemaExactSelectAccepted: true,
          schemaCanonicalInsert,
          schemaExactInsertAccepted: false,
          cp126StructuredWrite: { tool: 'sams_assessment', ordinaryInsertRefused: ordinaryInsertRefused as true },
          schemaTransportNormalization: 'none',
          dedupReadCalls,
          insertCalls,
          repeatSuppressed,
          backendCount: 1,
          representationCount: 2,
          markdownPaths: [],
        };
        const observation = await observeScenario('RC-11', plan, narrative, structured, { sams }, { agentPerformance });
        expect(agentPerformance.narrative.type).toBe('agent_state');
        expect(agentPerformance.narrative.section).toBe('Session Performance');
        expect(agentPerformance.dedupReadCalls).toBe(2);
        expect(agentPerformance.insertCalls).toBe(1);
        expect(agentPerformance.repeatSuppressed).toBe(true);
        expect(agentPerformance.backendCount).toBe(1);
        expect(agentPerformance.representationCount).toBe(2);
        expect(agentPerformance.markdownPaths).toEqual([]);
        record(result, observation, root, () => closeSams(sams));
      } finally { closeSams(sams); }
    }

    // RC-12 — pure observer/oracle reporting outside witness execution.
    {
      const root = exactDisposableRoot('rc12');
      const item = scenario('RC-12');
      expect(item).toMatchObject({ executor: 'observer-oracle', mode: null });
      const observation: ObservationRecord = {
        schemaVersion: 2,
        kind: 'cp061-state-manager-replacement-observation',
        scenarioId: 'RC-12',
        executor: 'observer-oracle',
        mode: null,
        workloadClass: item.workloadClass,
        authorityPreflight: null,
        relativePaths: {
          sourcePaths: ['scenario-observations'],
          targetPaths: ['mechanical-capability-receipt.json'],
        },
        sides: { first: null, second: null },
        git: null,
        sams: { baselineSemanticIds: [], readHandlerRows: [], sessionAgentSemanticIds: [] },
        archive: null,
        agentPerformance: null,
        reporting: {
          generationBasis: 'structured-observation-records-only',
          sourceObservationIds: observations.map(value => value.scenarioId),
          witnessResultFieldsConsumed: false,
          bareEffectBooleanAccepted: false,
          pathRedacted: true,
          exactRootTeardownRequired: true,
        },
        teardown: {
          scenarioId: 'RC-12', exactRootToken: 'exact-root:RC-12', assertedAbsent: false,
          cleanupFailure: null, remainedRegisteredUntilAbsent: true,
        },
        failureReconciliation: {
          phase: 'NONE', code: null, firstDurableState: 'OBSERVATION_RECEIPT_GENERATED',
          secondDurableState: 'NOT_REQUESTED', rollbackObserved: 'NONE',
        },
      };
      observation.teardown = assertExactRootTeardown(root, 'RC-12');
      const observerVerdict = deriveObservationVerdict(item, observation);
      expect(observerVerdict).toMatchObject({
        terminalState: item.expectedTerminalState,
        firstOutcome: item.expectedSideOutcomes.first,
        secondOutcome: item.expectedSideOutcomes.second,
      });
      observations.push(observation);

      const scenarioReceipt = buildObservationScenarioReceipt(CONTRACT, observations);
      expect(scenarioReceipt.observations).toHaveLength(12);
      expect(scenarioReceipt.oracleVerdicts).toHaveLength(12);
      expect(scenarioReceipt.schemaVersion).toBe(2);
      expect(JSON.stringify(scenarioReceipt)).not.toContain('independentEffectsVerified');
      expect(JSON.stringify(scenarioReceipt)).not.toMatch(/[A-Za-z]:[\\/]/u);
      expect(scenarioReceipt.oracleVerdicts.map(item => item.scenarioId)).toEqual(CONTRACT.scenarios.map(item => item.id));
      expect(scenarioReceipt.observations.every(item => item.teardown.assertedAbsent)).toBe(true);
      expect(witnessResults).toHaveLength(11);
      expect(witnessResults.some(result => result.scenarioId === 'RC-12')).toBe(false);
      expect(roots.size).toBe(0);

      // Oracle-negative probes: conclusions are recomputed from primitive
      // persisted evidence, never trusted from caller-provided summary hashes.
      const rc02Contract = scenario('RC-02');
      const rc02 = observations.find(item => item.scenarioId === 'RC-02')!;
      const forgedPointer = structuredClone(rc02);
      forgedPointer.archive!.projectStateReturns[0]!.returnPointer = 'project-state.md#forged';
      expect(() => deriveObservationVerdict(rc02Contract, forgedPointer)).toThrow('archive-integrity');
      const forgedDuplicate = structuredClone(rc02);
      forgedDuplicate.archive!.entries.push(structuredClone(forgedDuplicate.archive!.entries[0]!));
      expect(() => deriveObservationVerdict(rc02Contract, forgedDuplicate)).toThrow('archive-integrity');
      const forgedOrphan = structuredClone(rc02);
      forgedOrphan.archive!.indexEntries = [];
      expect(() => deriveObservationVerdict(rc02Contract, forgedOrphan)).toThrow('archive-integrity');

      const rc11Contract = scenario('RC-11');
      const rc11 = observations.find(item => item.scenarioId === 'RC-11')!;
      const forgedEqualHash = structuredClone(rc11);
      forgedEqualHash.agentPerformance!.structuredRow.persistedNotes = 'Divergent persisted notes';
      forgedEqualHash.agentPerformance!.narrative.assessmentTextSha256 = 'f'.repeat(64);
      forgedEqualHash.agentPerformance!.structuredRow.assessmentTextSha256 = 'f'.repeat(64);
      expect(() => deriveObservationVerdict(rc11Contract, forgedEqualHash)).toThrow('side-effect:sams-agent-state');
      const divergentNarrative = structuredClone(rc11);
      divergentNarrative.agentPerformance!.narrative.persistedContent =
        divergentNarrative.agentPerformance!.narrative.persistedContent.replace(
          'Assessment: Mechanics proven; behavioral proof remains blocked.',
          'Assessment: forged divergent narrative',
        );
      expect(() => deriveObservationVerdict(rc11Contract, divergentNarrative)).toThrow('side-effect:sams-agent-state');

      // The accepted mechanical receipt is immutable historical evidence. It
      // intentionally records the pre-correction RC-11 transport defect and is
      // therefore not rewritten to equal this corrected observation receipt.
      if (!noParent) {
        const durable = JSON.parse(readFileSync(DURABLE_RECEIPT_PATH, 'utf8')) as { scenarioReceipt: ObservationScenarioReceipt };
        const historicalRc11 = durable.scenarioReceipt.observations.find(item => item.scenarioId === 'RC-11')!;
        expect(String(historicalRc11.agentPerformance?.schemaTransportNormalization)).toBe('strip-one-terminal-semicolon');
        expect(durable.scenarioReceipt).not.toEqual(scenarioReceipt);
      }

      // Demonstrate oracle independence: changing an unused witness copy cannot
      // alter a verdict because the pure oracle accepts no WitnessResult input.
      const alteredWitness = { ...witnessResults[0]!, terminalState: 'FAILED_FIRST' as const };
      const oracleAgain = deriveObservationVerdict(CONTRACT.scenarios[0]!, observations[0]!);
      expect(alteredWitness.terminalState).not.toBe(oracleAgain.terminalState);
      expect(oracleAgain).toEqual(scenarioReceipt.oracleVerdicts[0]);

      expect(existsSync(root)).toBe(false);
    }
  }, 30_000);
});
