import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { PACKAGE_ROOT, privateParent, skipWithout } from '../fixtures/external-material.js';

/**
 * CP-070 B-11 executable retirement census.
 *
 * This test deliberately reads source text without importing SAMS modules or opening a
 * database. It enumerates declared current/shipping roots with node:fs, rather than Git,
 * so ignored files cannot disappear from the census. Every retained occurrence has an
 * exact file and a stated purpose; every direct or indirect state_entries consumer is
 * checked against a closed map so an unclassified addition fails.
 */

// The census also scans the private parent (SPEC, staging) and the retired deployed tier,
// so it is internal-only (SAMS_TEST_PRIVATE_PARENT); without the parent nothing is scanned.
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path);
const SAMS_ROOT = PACKAGE_ROOT;
const STATE_MODEL_ROOT = PARENT.root ?? resolve(PACKAGE_ROOT, '..');
const STAGING_ROOT = join(STATE_MODEL_ROOT, 'sams-opencode-config');
const DEPLOYED_ROOT = resolve(STATE_MODEL_ROOT, '..', 'test-home', 'config', 'opencode');

type RootId = 'nested' | 'parent' | 'staging' | 'deployed';

interface ScannedFile {
  root: RootId;
  path: string;
  ref: string;
  absolutePath: string;
  text: string;
}

interface Allowance {
  ref: string;
  purpose: string;
  /** Must match the occurrence's bounded line window; file membership alone never classifies. */
  anchor: RegExp;
}

type PatternFamily =
  | 'retired-entry-model'
  | 'dead-api'
  | 'false-marker-contract'
  | 'icm-producer-claim'
  | 'mcp-availability-claim';

interface CensusRule {
  id: string;
  family: PatternFamily;
  pattern: RegExp;
  allowances: readonly Allowance[];
}

interface Occurrence {
  rule: string;
  family: PatternFamily;
  ref: string;
  line: number;
  match: string;
  purpose?: string;
}

const SELF_REF = 'nested:tests/static/cp070-retirement-census.test.ts';
const EXCLUDED_DIRECTORY_NAMES = new Set([
  '.git', 'build', 'coverage', 'dist', 'node_modules', 'vendor',
]);
const DATABASE_SUFFIXES = ['.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3', '-wal', '-shm'];
const KNOWN_BINARY_EXTENSIONS = new Set([
  '.7z', '.bin', '.bmp', '.br', '.dll', '.exe', '.gif', '.gz', '.ico', '.jpeg', '.jpg',
  '.lockb', '.node', '.onnx', '.pdf', '.png', '.so', '.tar', '.wasm', '.webp', '.zip',
]);

function normalizePath(path: string): string {
  return path.replace(/\\/gu, '/');
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/gu, '\n');
}

function readText(path: string): string {
  return normalizeText(readFileSync(path, 'utf8'));
}

function isDatabaseOrBinary(path: string): boolean {
  const lower = path.toLowerCase();
  if (DATABASE_SUFFIXES.some(suffix => lower.endsWith(suffix))) return true;
  if (KNOWN_BINARY_EXTENSIONS.has(extname(lower))) return true;
  // Do not let an unfamiliar text extension become a census escape hatch. Unknown regular files
  // are scanned unless their bytes contain NUL, the conservative binary discriminator here.
  return readFileSync(path).includes(0);
}

function pathIsExplicitlyExcluded(root: RootId, path: string): boolean {
  const normalized = normalizePath(path).replace(/^\.\//u, '').toLowerCase();
  const parts = normalized.split('/');
  return parts.some(part => EXCLUDED_DIRECTORY_NAMES.has(part))
    || (root === 'staging' && parts[0] === 'rejected')
    || (root === 'nested' && /^(?:docs|tests)\/(?:archive|archived)(?:\/|$)/u.test(normalized))
    || (root === 'parent' && (
      parts.includes('artifacts_user')
      || parts.includes('sams-spec-archive')
      || parts.includes('research')
      || parts.includes('relay-files')
      || (parts.includes('proposal') && (parts.includes('pending') || parts.includes('archived')))
    ));
}

function scanExactFile(root: RootId, base: string, path: string): ScannedFile {
  const absolutePath = resolve(base, path);
  return {
    root,
    path: normalizePath(path),
    ref: `${root}:${normalizePath(path)}`,
    absolutePath,
    text: readText(absolutePath),
  };
}

function scanTree(root: RootId, base: string, path: string): ScannedFile[] {
  const start = resolve(base, path);
  const files: ScannedFile[] = [];

  function walk(absolutePath: string): void {
    const rel = normalizePath(relative(base, absolutePath));
    if (pathIsExplicitlyExcluded(root, rel)) return;
    const stat = lstatSync(absolutePath);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absolutePath, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        walk(join(absolutePath, entry.name));
      }
      return;
    }
    if (!stat.isFile() || isDatabaseOrBinary(absolutePath)) return;
    files.push(scanExactFile(root, base, rel));
  }

  walk(start);
  return files;
}

function allowance(purpose: string, anchor: RegExp, ...refs: string[]): Allowance[] {
  if (anchor.global || anchor.sticky) throw new Error(`Census allowance anchor must be stateless: ${purpose}`);
  return refs.map(ref => ({ ref, purpose, anchor }));
}

function uniqueByRef(files: readonly ScannedFile[]): ScannedFile[] {
  const byRef = new Map<string, ScannedFile>();
  for (const file of files) {
    if (byRef.has(file.ref)) throw new Error(`Duplicate census file: ${file.ref}`);
    byRef.set(file.ref, file);
  }
  return [...byRef.values()].sort((a, b) => a.ref.localeCompare(b.ref));
}

const DEPLOYED_CURRENT_FILES = [
  'agent/state-manager.md',
  'skills/sams-schema/SKILL.md',
  'skills/sams-state-update/SKILL.md',
  'skills/state-migration/SKILL.md',
] as const;

const CURRENT_SHIPPING_FILES = noParent ? [] : uniqueByRef([
  ...scanTree('nested', SAMS_ROOT, 'src'),
  ...scanTree('nested', SAMS_ROOT, 'tests'),
  ...scanTree('nested', SAMS_ROOT, 'docs'),
  scanExactFile('nested', SAMS_ROOT, 'package.json'),
  scanExactFile('parent', STATE_MODEL_ROOT, 'Artifacts_Agents/SPEC-SAMS.md'),
  scanExactFile('parent', STATE_MODEL_ROOT, 'Artifacts_Agents/SPEC-SAMS-changelog.md'),
  ...scanTree('staging', STAGING_ROOT, '.'),
  ...DEPLOYED_CURRENT_FILES.map(path => scanExactFile('deployed', DEPLOYED_ROOT, path)),
]);

const CURRENT_REFS = new Set(CURRENT_SHIPPING_FILES.map(file => file.ref));

const TEST_FIXTURE_REFS = [
  'nested:tests/contracts/schema.test.ts',
  'nested:tests/activation/engine.test.ts',
  'nested:tests/activation/scoring.test.ts',
  'nested:tests/activation/stimulus.test.ts',
  'nested:tests/activation/stimulus-turns.test.ts',
  'nested:tests/injection/formatting.test.ts',
  'nested:tests/injection/pipeline.test.ts',
  'nested:tests/injection/cp085-stage1.test.ts', // CP-stm-085: inactive-twin and mixed-inactive-batch negative controls
  'nested:tests/core/cp100-find-replacements.test.ts', // CP-stm-100: an inactive successor is skipped by the walk
  'nested:tests/core/cp100-own-address.test.ts', // CP-stm-100: an inactive canonical row is no entry, not its legacy twin
  'nested:tests/lifecycle/archival.test.ts',
  'nested:tests/lifecycle/coactivation.test.ts',
  'nested:tests/lifecycle/maintenance.test.ts',
  'nested:tests/lifecycle/state-entry-backfill.test.ts',
  'nested:tests/migration/export.test.ts',
  'nested:tests/plugin/config.test.ts',
  'nested:tests/plugin/index.test.ts',
  'nested:tests/plugin/mcp-bridge.test.ts',
  'nested:tests/plugin/system-instructions.test.ts',
  'nested:tests/plugin/tools.test.ts',
  'nested:tests/read/cross-project-read.test.ts',
  'nested:tests/read/feedback.test.ts',
  'nested:tests/read/maintenance.test.ts',
  'nested:tests/read/search.test.ts',
  'nested:tests/read/tools.test.ts',
  'nested:tests/scoring/cte.test.ts',
  'nested:tests/write/audn.test.ts',
  'nested:tests/write/pipeline.test.ts',
  'nested:tests/write/tools.test.ts',
] as const;

const RETIRED_MODEL_ALLOWANCES = [
  ...allowance(
    'exact physical DDL/migration compatibility retained byte-for-byte',
    /physical compatibility|retired[^\n]*compatibility|CHECK[\s\S]{0,500}context_consolidated|icm_transformation\s+TEXT/iu,
    'nested:src/core/schema.ts',
    'nested:src/core/migrations.ts',
  ),
  ...allowance(
    'fail-closed maintenance guard rejects retired physical field semantics',
    /retired physical compatibility column|writtenColumns\.includes\('icm_transformation'\)|supported maintenance INSERT\/UPDATE/iu,
    'nested:src/read/tools.ts',
  ),
  ...allowance(
    'truthful active-versus-physical schema compatibility reference',
    /retired|physical|compatib|unsupported|diagnostic|CHECK|column/iu,
    'nested:src/templates/skills/sams-schema/SKILL.md',
    'staging:skills/sams-schema/SKILL.md',
    'deployed:skills/sams-schema/SKILL.md',
  ),
  ...allowance(
    'canonical regression fixture or exclusion assertion for inactive physical rows',
    /retired|inactive|physical|compatib|refus|reject|exclude|omit|quarant|expect\s*\(|toThrow|seedRetired|negative|fixture|raw/iu,
    ...TEST_FIXTURE_REFS,
  ),
  ...allowance(
    'CP-stm-082 backup copy/status fidelity fixture includes a retired physical type, never active work',
    /CP-stm-082 T5: all copy statuses reset|sourceRows\.map\(row =>/u,
    'nested:tests/lifecycle/backup.test.ts',
  ),
  ...allowance(
    'CP-stm-082 search-filter negative fixture excludes the retired physical type',
    /const decoys: Record|add\(db, 'retired',/u,
    'nested:tests/read/search-filter-consistency.test.ts',
  ),
  ...allowance(
    'CP-stm-082 vector-eligibility negative fixture excludes the retired physical type',
    /seed\(db, 'retired-nearer',/u,
    'nested:tests/read/search-vector-eligibility.test.ts',
  ),
  // CP-stm-084 retired-type negative fixtures, one allowance per purpose: neighbouring test titles share the
  // sixteen-line window, so a per-test split would mislabel purposes. The CP-stm-084 guard pins exact counts.
  ...allowance(
    'CP-stm-084 T-A1 retired-row negative controls: a retired physical row answers not-found without its body and stays inspectable only through governed SQL',
    /retired retrieval returns not-found without exposing the quarantined body|retired rows remain inspectable only through governed SQL diagnostics/u,
    'nested:tests/read/entry-address.test.ts',
  ),
  ...allowance(
    'CP-stm-084 T-A2 replacement-traversal negative controls: a retired physical row is never the replacement or the end of a replacement chain',
    /newest active child is shared by retrieval and both structured refusals|three-step chain, retired end, cycle and absent replacement retain truthful nulls/u,
    'nested:tests/read/entry-address.test.ts',
  ),
  ...allowance(
    'CP-stm-084 T-F4 curation negative controls: retired physical rows are neither counted as awaiting a summary nor grouped into any structural candidate class',
    /full pending counts exceed 50 while status lists ten and the held block lists fifty from one eligibility|structural classes have uncapped counts, five-member previews and current active member quarantine at any age/u,
    'nested:tests/read/cp084-status-sql.test.ts',
  ),
  ...allowance(
    'CP-stm-084 T-B6 duplicate-suggestion negative control: a retired physical candidate, even a near-identical one, is never suggested',
    /below-threshold, wrong type\/section, invalidated and retired candidates cannot suggest/u,
    'nested:tests/write/cp084-contracts.test.ts',
  ),
  ...allowance(
    'CP-stm-084 G5-C7 replacement negative control: a newer retired merge product never masks an active witness or becomes a replacement',
    /a newer retired merge target/u,
    'nested:tests/read/entry-address.test.ts',
  ),
  ...allowance(
    'CP-stm-084 G5-S5 status negative control: a failed retired physical row does not become a current embedding-failure anomaly',
    /invalidated or retired failed states and nonfailed session rows do not invent failure anomalies/u,
    'nested:tests/read/cp084-status-sql.test.ts',
  ),
  ...allowance(
    'CP-stm-084 T-H3 session-clock negative controls: retired physical rows are excluded from the distinct current-entry ahead count',
    /ahead counts each current active entry once across three coordinates and reports future maintenance|zero counter counts one but excludes equal zero and quarantined entries|equal below unknown row coordinates and quarantined residue raise no ahead anomaly/u,
    'nested:tests/read/cp084-status-sql.test.ts',
  ),
  ...allowance(
    'CP-stm-084 T-F4-long length negative control: retired physical rows in designed sections inflate neither ordinary candidates nor the count-only line',
    /exact three long-by-design sections are count-only while ordinary NULL and near names stay oversized/u,
    'nested:tests/read/cp084-status-sql.test.ts',
  ),
  ...allowance(
    'CP-stm-109 C2a citer-lookup negative control: a retired-type row is never returned as a citer',
    /a retired-type citer/u,
    'nested:tests/read/cp109-citers.test.ts',
  ),
  ...allowance(
    'current retirement source probe and synthetic detector control',
    /ALLOWANCES|CENSUS_RULES|positiveByRule|safeLookalikes|pattern:|literalPattern|source probe|synthetic|classification|purpose|anchor|allowance\s*\(|expect\s*\(|not\.toContain/iu,
    SELF_REF,
  ),
  ...allowance(
    'canonical current SPEC/changelog compatibility, negative statement, or provenance',
    /retir|physical|compatib|unsupported|preserv|provenance|negative|do not|does not|removed|B-0|CP-070|CREATE TABLE|CHECK|injection_log/iu,
    'parent:Artifacts_Agents/SPEC-SAMS.md',
    'parent:Artifacts_Agents/SPEC-SAMS-changelog.md',
  ),
] as const;

const MARKER_NEGATIVE_ALLOWANCES = [
  ...allowance(
    'explicit implementation-hazard negative: the retired envelope must not be invented',
    /retir|negative|must not|do not|does not|no |hazard/iu,
    'nested:docs/implementation-hazard-map.md',
  ),
  ...allowance(
    'negative source assertion proving retired marker/protection language is absent',
    /expect\s*\(|not\.toContain|retir|reject|absent|negative|must not/iu,
    'nested:tests/static/state-management-transition.test.ts',
    'nested:tests/plugin/system-instructions.test.ts',
  ),
  ...allowance(
    'current retirement source probe and synthetic detector control',
    /ALLOWANCES|CENSUS_RULES|positiveByRule|safeLookalikes|pattern:|source probe|synthetic|classification|purpose|anchor|allowance\s*\(/iu,
    SELF_REF,
  ),
  ...allowance(
    'canonical current SPEC/changelog negative statement or intentionally preserved provenance',
    /retir|negative|preserv|provenance|must not|does not|removed|CP-070/iu,
    'parent:Artifacts_Agents/SPEC-SAMS.md',
    'parent:Artifacts_Agents/SPEC-SAMS-changelog.md',
  ),
] as const;

const CONSOLIDATION_NEGATIVE_ALLOWANCES = [
  ...allowance(
    'current source documentation explicitly denies or retires an ICM consolidation producer',
    /retir|den(?:y|ies)|does not|no |not |remove|histor|consolidation/iu,
    'nested:docs/implementation-hazard-map.md',
    'nested:docs/formula-concordance.md',
    'nested:src/templates/skills/sams-schema/SKILL.md',
  ),
  ...allowance(
    'current regression assertion rejects a live ICM consolidation claim',
    /expect\s*\(|not\.toContain|reject|retir|absent|negative/iu,
    'nested:tests/static/state-management-transition.test.ts',
    'nested:tests/plugin/system-instructions.test.ts',
  ),
  ...allowance(
    'current retirement source probe and synthetic detector control',
    /ALLOWANCES|CENSUS_RULES|positiveByRule|safeLookalikes|pattern:|source probe|synthetic|classification|purpose|anchor|allowance\s*\(/iu,
    SELF_REF,
  ),
  ...allowance(
    'canonical current SPEC/changelog negative statement or intentionally preserved provenance',
    /retir|negative|preserv|provenance|does not|no |removed|CP-070/iu,
    'parent:Artifacts_Agents/SPEC-SAMS.md',
    'parent:Artifacts_Agents/SPEC-SAMS-changelog.md',
  ),
  ...allowance(
    'truthful deployed/staging schema compatibility note; no producer claim',
    /retir|physical|compatib|does not|no producer|unsupported/iu,
    'staging:skills/sams-schema/SKILL.md',
    'deployed:skills/sams-schema/SKILL.md',
  ),
] as const;

const MCP_NEGATIVE_ALLOWANCES = [
  ...allowance(
    'definition-only scaffold explicitly denies transport/server availability',
    /definition|scaffold|does not|no |not |future|deprecated|absent/iu,
    'nested:src/plugin/mcp-bridge.ts',
    'nested:src/plugin/tools.ts',
    'nested:src/read/tools.ts',
  ),
  ...allowance(
    'negative regression assertion quotes and rejects former transport/server language',
    /expect\s*\(|not\.toContain|reject|negative|no |definition|scaffold/iu,
    'nested:tests/plugin/config.test.ts',
    'nested:tests/plugin/tools.test.ts',
    'nested:tests/plugin/mcp-bridge.test.ts',
  ),
  ...allowance(
    'current retirement source probe and synthetic detector control',
    /ALLOWANCES|CENSUS_RULES|positiveByRule|safeLookalikes|pattern:|source probe|synthetic|classification|purpose|anchor|allowance\s*\(/iu,
    SELF_REF,
  ),
  ...allowance(
    'current scaffold-only documentation or current/historical changelog provenance',
    /definition|scaffold|does not|no |not |future|histor|provenance|deprecat/iu,
    'nested:docs/implementation-hazard-map.md',
    'parent:Artifacts_Agents/SPEC-SAMS.md',
    'parent:Artifacts_Agents/SPEC-SAMS-changelog.md',
    'staging:installation.md',
    'staging:tool-access-matrix.md',
  ),
] as const;

const DEAD_API_ALLOWANCES = [
  ...allowance(
    'current retirement source probe and synthetic detector control',
    /ALLOWANCES|CENSUS_RULES|positiveByRule|safeLookalikes|pattern:|source probe|synthetic|classification|purpose|anchor|allowance\s*\(/iu,
    SELF_REF,
  ),
  ...allowance(
    'canonical current SPEC/changelog retirement provenance only',
    /retir|provenance|removed|delete|former|CP-070/iu,
    'parent:Artifacts_Agents/SPEC-SAMS.md',
    'parent:Artifacts_Agents/SPEC-SAMS-changelog.md',
  ),
] as const;

function literalPattern(value: string): RegExp {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu');
}

const CENSUS_RULES: readonly CensusRule[] = [
  ...['context_consolidated', 'icm_transformation', 'ICMTransformation'].map(id => ({
    id,
    family: 'retired-entry-model' as const,
    pattern: literalPattern(id),
    allowances: RETIRED_MODEL_ALLOWANCES,
  })),
  ...[
    'escapeXmlContent', 'AntiLoopAttrs', 'wrapAntiLoop', 'wrapRetrieved',
    'generateInjectionId', 'detectFeedbackLoop', 'ANTI_FEEDBACK_COSINE_THRESHOLD',
  ].map(id => ({
    id,
    family: 'dead-api' as const,
    pattern: literalPattern(id),
    allowances: DEAD_API_ALLOWANCES,
  })),
  {
    id: 'retrieved-envelope',
    family: 'false-marker-contract',
    pattern: /<sams:retrieved>/giu,
    allowances: MARKER_NEGATIVE_ALLOWANCES,
  },
  {
    id: 'do-not-extract-field',
    family: 'false-marker-contract',
    pattern: /\bdo_not_extract\b/giu,
    allowances: MARKER_NEGATIVE_ALLOWANCES,
  },
  {
    id: 'false-marker-protection',
    family: 'false-marker-contract',
    pattern: /protected from all ICM|do not target with ICM tools|ICM-protected/giu,
    allowances: MARKER_NEGATIVE_ALLOWANCES,
  },
  {
    id: 'icm-consolidation-producer-claim',
    family: 'icm-producer-claim',
    pattern: /\bICM(?:'s)?[- ]consolidat(?:ion|es?|ed|ing)\b/giu,
    allowances: CONSOLIDATION_NEGATIVE_ALLOWANCES,
  },
  {
    id: 'mcp-transport-or-server-availability',
    family: 'mcp-availability-claim',
    pattern: /Transport:\s*stdio|Start the MCP Bridge server|(?:start(?:s|ed|ing)?|run(?:s|ning)?|available|implemented|deployed|exposes?|provides?)\b[^.\n]{0,100}\bMCP (?:server|transport)\b|\bMCP (?:server|transport)\b[^.\n]{0,100}\b(?:available|implemented|deployed|running)\b/giu,
    allowances: MCP_NEGATIVE_ALLOWANCES,
  },
] as const;

function countLine(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

/** A bounded occurrence-local window: sixteen lines on either side of the match. */
function boundedLineWindow(text: string, line: number, radius = 16): string {
  const lines = text.split('\n');
  const index = line - 1;
  return lines.slice(Math.max(0, index - radius), Math.min(lines.length, index + radius + 1)).join('\n');
}

function findOccurrences(file: Pick<ScannedFile, 'ref' | 'text'>, rule: CensusRule): Occurrence[] {
  const pattern = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g')
    ? rule.pattern.flags
    : `${rule.pattern.flags}g`);
  const allowances = rule.allowances.filter(item => item.ref === file.ref);
  const occurrences: Occurrence[] = [];
  for (const match of file.text.matchAll(pattern)) {
    const line = countLine(file.text, match.index ?? 0);
    const window = boundedLineWindow(file.text, line);
    const classified = allowances.find(item => item.anchor.test(window));
    occurrences.push({
      rule: rule.id,
      family: rule.family,
      ref: file.ref,
      line,
      match: match[0],
      purpose: classified?.purpose,
    });
  }
  return occurrences;
}

function allOccurrences(files: readonly Pick<ScannedFile, 'ref' | 'text'>[]): Occurrence[] {
  return CENSUS_RULES.flatMap(rule => files.flatMap(file => findOccurrences(file, rule)));
}

interface DirectClassification {
  classification: 'guarded' | 'split-physical-runtime' | 'exact-physical-exclusion' | 'upstream-guarded';
  purpose: string;
  anchors: readonly string[];
}

const DIRECT_SOURCE_MAP: Readonly<Record<string, DirectClassification>> = {
  'src/types.ts': {
    classification: 'guarded',
    purpose: 'active model source and fail-closed narrowing helpers; table name occurs only in model documentation',
    anchors: ['export const ENTRY_TYPES = [', 'export function isActiveEntryType', 'export function assertActiveEntryType'],
  },
  'src/constants.ts': {
    classification: 'guarded',
    purpose: 'search-only boosts and maintenance support constants consumed by guarded implementations',
    anchors: ['export const TYPE_BOOSTS', 'export const STATE_ENTRIES_MAINTENANCE_SAFE_COLUMNS'],
  },
  'src/activation/engine.ts': {
    classification: 'guarded', purpose: 'defensive activation candidate validation and active SQL predicates',
    anchors: ['isActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/activation/scoring.ts': {
    classification: 'guarded', purpose: 'active novelty candidates and active in-context joins',
    anchors: ['isActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/activation/stimulus.ts': {
    classification: 'guarded', purpose: 'active modern/legacy/subject/critical stimulus candidate sources',
    anchors: ['isActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/core/schema.ts': {
    classification: 'split-physical-runtime', purpose: 'exact physical DDL is preserved while runtime reset is active-only',
    anchors: ['const CORE_DDL', 'ACTIVE_ENTRY_TYPE_SQL_LIST', 'AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})'],
  },
  'src/core/migrations.ts': {
    classification: 'exact-physical-exclusion', purpose: 'exact migration history and v11 physical compatibility body',
    anchors: ['const MIGRATIONS: Migration[]', 'context_consolidated'],
  },
  'src/core/replacement.ts': {
    classification: 'guarded', purpose: 'active-type supersession and witnessed-merge replacement traversal',
    anchors: ['isActiveEntryType', 'merge_sources', 'source_state_entry_id'],
  },
  'src/core/citations.ts': {
    classification: 'guarded',
    purpose: 'CP-stm-100 own-project cited numbers resolved at the canonical address; an inactive-type row is no entry',
    anchors: ['isActiveEntryType', 'WHERE entry_id IN (SELECT value FROM json_each(?))'],
  },
  'src/core/entry-events.ts': {
    classification: 'upstream-guarded',
    purpose: 'CP-stm-085 Stage-1 event-date projection for caller-supplied entry IDs (no production caller at Stage 2)',
    anchors: ['export function projectEntryEventDates'],
  },
  'src/injection/pipeline.ts': {
    // CP-stm-085: start selection moved to snapshot-data/start-index; pipeline keeps the delivery log's preflight.
    classification: 'guarded', purpose: 'whole-batch active preflight before start delivery logging',
    anchors: ['assertActiveEntryType', 'Preflight the complete batch before any log or reinforcement side effect.'],
  },
  'src/injection/snapshot-data.ts': {
    classification: 'guarded', purpose: 'CP-stm-085 session-start rows, history and ratings read for active types only',
    anchors: ['ENTRY_TYPES', 'isActiveEntryType', 'const localAddresses = addresses.filter'],
  },
  'src/injection/start-fit.ts': {
    classification: 'guarded', purpose: 'CP-stm-088 r3 start-fit assessment entries read for current active types only',
    anchors: ['ENTRY_TYPES', 'invalid_at IS NULL', "epistemic_status NOT IN ('eliminated', 'superseded')"],
  },
  'src/injection/start-index.ts': {
    classification: 'upstream-guarded',
    purpose: 'CP-stm-085 index evidence: vectors and cited IDs only for the caller\'s current active index universe',
    anchors: ['const allowed = new Set(universe.map(row => row.entry_id))', "'SELECT content_embedding FROM vec_state_entries WHERE rowid = ?'"],
  },
  'src/lifecycle/archival.ts': {
    classification: 'guarded', purpose: 'direct false-coherence validation and active archival recommendations',
    anchors: ['assertActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/lifecycle/backup.ts': {
    classification: 'exact-physical-exclusion', purpose: 'physical backup copy/reset fidelity intentionally remains unfiltered',
    anchors: ["SELECT COUNT(*) as c FROM state_entries WHERE invalid_at IS NULL", 'DROP TABLE IF EXISTS vec_state_entries'],
  },
  'src/lifecycle/coactivation.ts': {
    classification: 'guarded', purpose: 'direct active input validation and active related-entry output',
    anchors: ['isActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/lifecycle/maintenance.ts': {
    classification: 'guarded', purpose: 'active backlog, spacing, decay, and maintenance recommendations',
    anchors: ['ENTRY_TYPES', 'ACTIVE_ENTRY_TYPE_SQL_LIST', 'PENDING_SUMMARY_WHERE'],
  },
  // CP-stm-119 C1 (audit round 1 S2): a new direct reader. The whole-map equality and its count were already red at the
  // CP-119 base (other members unlisted); this classifies only the module CP-119 adds.
  'src/lifecycle/maintenance-notice.ts': {
    classification: 'guarded',
    purpose: 'CP-stm-119 Maintenance notice: current SEARCH_AVAILABLE to-dos and current standing limits, by exact type, with the session start\'s currentness predicate',
    anchors: ["WHERE type = 'todo' AND injection_priority = 'SEARCH_AVAILABLE' AND invalid_at IS NULL",
      "WHERE type = 'constraint' AND section = 'standing-decisions'", '.filter(isCurrentStartRow)', 'isCurrentStartRow(row) &&'],
  },
  'src/lifecycle/state-entry-backfill.ts': {
    classification: 'guarded', purpose: 'active-only embedding claim, reset, status, and vector writes',
    anchors: ['isActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/migration/agent-identity-semantic-executor.ts': {
    classification: 'exact-physical-exclusion', purpose: 'approved identity-migration evidence and exact physical preservation checks',
    anchors: ['unaffected_state_entries_sha256', 'SELECT * FROM state_entries ORDER BY id'],
  },
  'src/migration/agent-identity.ts': {
    classification: 'exact-physical-exclusion', purpose: 'approved identity migration and physical forensic verification',
    anchors: ['state_entries_max_id', 'state_entries_fts logical rows do not equal state_entries source rows'],
  },
  'src/migration/bootstrap.ts': {
    classification: 'upstream-guarded', purpose: 'actor metadata updates only rows returned by the guarded writeEntry pipeline',
    anchors: ['const result = await writeEntry', "UPDATE state_entries SET actor_type = 'system'"],
  },
  'src/migration/export.ts': {
    classification: 'guarded', purpose: 'active-only export rows, stats, and rendering',
    anchors: ['isActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/migration/migrator.ts': {
    classification: 'exact-physical-exclusion', purpose: 'legacy source migration classification and physical census',
    anchors: ['SELECT COUNT(*) as cnt FROM state_entries WHERE invalid_at IS NULL'],
  },
  'src/plugin/index.ts': {
    classification: 'guarded', purpose: 'active-only startup reset, count, and backfill queue',
    anchors: ['ENTRY_TYPES', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/plugin/system-instructions.ts': {
    classification: 'guarded', purpose: 'active-only State-Manager pending-summary projection',
    anchors: ['ENTRY_TYPES', 'PENDING_SUMMARY_WHERE'],
  },
  'src/plugin/tools.ts': {
    classification: 'guarded', purpose: 'whole-call Mode-3 preflight and active target revalidation',
    anchors: ['isActiveEntryType'], // CP-stm-090 A-W2: recordTransitionsForGetState retired
  },
  'src/read/citers.ts': {
    classification: 'guarded',
    purpose: 'CP-stm-109 citer lookup: only current entries of active types are candidate citers; targets resolve through the CP-stm-100 matcher',
    anchors: ['ENTRY_TYPES', 'WHERE invalid_at IS NULL AND type IN ('],
  },
  'src/read/feedback.ts': {
    classification: 'guarded', purpose: 'local/federated retrieval rating validation before side effects',
    anchors: ['isActiveEntryType', 'requireEntryId'],
  },
  'src/read/search.ts': {
    classification: 'guarded', purpose: 'active local/federated semantic, keyword, metadata, count, and reinforcement paths',
    anchors: ['isActiveEntryType', 'ACTIVE_ENTRY_TYPE_SQL_LIST', 'TYPE_BOOSTS'],
  },
  'src/read/tools.ts': {
    classification: 'guarded', purpose: 'active get-state resolution plus typed ordinary/maintenance write planning',
    anchors: ['isActiveEntryType', 'MAINTENANCE_STATE_REFERENCES', 'resolveActiveStateEndpoint'],
  },
  'src/read/status.ts': {
    classification: 'guarded', purpose: 'read-only current active-type integrity counts and shared structural curation',
    anchors: ['ENTRY_TYPES', 'STATE_ENTRY_MISSING_VECTOR_SQL', 'getMaintenanceCandidates', 'readSessionCounter'],
  },
  'src/scoring/cte.ts': {
    classification: 'guarded', purpose: 'active-set predicates in injection and search candidate CTEs',
    anchors: ['ENTRY_TYPES', 'ACTIVE_ENTRY_TYPE_SQL_LIST'],
  },
  'src/write/audn.ts': {
    classification: 'guarded', purpose: 'exact-match fail-close and active broad similarity candidates',
    anchors: ['assertActiveEntryType', 'isActiveEntryType'],
  },
  'src/write/pipeline.ts': {
    classification: 'guarded', purpose: 'create, lineage, exact-hash, and auto-tag active boundaries',
    anchors: ['assertActiveEntryType', 'requireEntryId'],
  },
  'src/write/tools.ts': {
    classification: 'guarded', purpose: 'update, supersede, merge, and output fail-closed boundaries',
    anchors: ['assertActiveEntryType', 'source_entry_ids'],
  },
} as const;

/** core/schema.ts has two dispositions even though the direct file census has one path. */
const CORE_SCHEMA_SPLIT_MAP = {
  physical_ddl: {
    classification: 'exact-physical-exclusion',
    purpose: 'CORE_DDL retains the inactive type and transformation column as exact physical compatibility',
    anchors: ['const CORE_DDL', 'context_consolidated', 'icm_transformation'],
  },
  runtime_reset: {
    classification: 'guarded',
    purpose: 'resetVec0Tables updates only active state rows outside the physical DDL literal',
    anchors: ['export function resetVec0Tables', 'AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})'],
  },
} as const;

/**
 * CP-stm-084 map members, re-evaluated apart from the whole-map equality so their contract does
 * not depend on an unrelated consumer's classification: replacement.ts and status.ts are new
 * members; maintenance.ts and system-instructions.ts consume the shared pending predicate.
 */
const CP084_MAP_MEMBERS = [
  'src/core/replacement.ts',
  'src/read/status.ts',
  'src/lifecycle/maintenance.ts',
  'src/plugin/system-instructions.ts',
] as const;

interface SourcePredicate {
  name: string;
  /** Names one complete statement, so an identifier that survives elsewhere in the file cannot satisfy it. */
  pattern: RegExp;
}

/** The active-type and current-row predicates CP-stm-084 relies on, pinned where they are applied. */
const CP084_ACTIVE_CURRENT_PREDICATES: Readonly<Record<string, readonly SourcePredicate[]>> = {
  'src/core/replacement.ts': [
    {
      name: 'absent or retired starting row has no replacement',
      // CP-stm-100: findReplacement delegates to the multi-row findReplacements; the predicate is the same statement.
      pattern: /if \(!original \|\| !isActiveEntryType\(original\.type\)\) \{ results\.set\(rowId, \{ immediate: null, current: null \}\); continue; \}/u,
    },
    {
      name: 'supersede child must be an active type',
      // CP-stm-114 I1 reads the children through ReplacementReads (reads.children); the active-type filter is unchanged.
      pattern: /reads\.children\(row\.id\)\.find\(candidate => isActiveEntryType\(candidate\.type\)\)/u,
    },
    {
      name: 'merge edge needs an active-type product that witnesses this row',
      pattern: /for \(const candidate of merges\.all\(row\.id\)\) \{\s*if \(!isActiveEntryType\(candidate\.type\)\) continue;[\s\S]*?\.merge_sources;[\s\S]*?sources\.includes\(row\.entry_id\)/u,
    },
    {
      name: 'chain ends only at a non-invalidated row',
      pattern: /if \(row\.invalid_at === null\) \{ current = row\.entry_id; break; \}/u,
    },
  ],
  'src/read/status.ts': [
    {
      name: 'active set derives from ENTRY_TYPES',
      pattern: /const active = ENTRY_TYPES\.map\(type => `'\$\{type\}'`\)\.join\(', '\);/u,
    },
    {
      name: 'entry counts cover current active-type rows only',
      pattern: /counts\('state_entries', `WHERE invalid_at IS NULL AND type IN \(\$\{active\}\)`\)/u,
    },
    {
      name: 'complete-without-vector uses the shared current/active predicate',
      pattern: /WHERE embedding_status = 'complete' AND \$\{STATE_ENTRY_MISSING_VECTOR_SQL\}/u,
    },
    {
      name: 'curation is the shared helper report',
      // CP-stm-119 C3: the call also passes the resolved maintenance_notice switch.
      pattern: /curation: await getMaintenanceCandidates\(db[,)]/u,
    },
    {
      name: 'session-number count is current active-type and counts rows across all three coordinates',
      pattern: /SELECT COUNT\(\*\) AS count FROM state_entries\s+WHERE invalid_at IS NULL AND type IN \(\$\{active\}\)\s+AND \(created_session_index > \? OR last_useful_accessed_session_index > \? OR last_twu_session_index > \?\)/u,
    },
  ],
  'src/lifecycle/state-entry-backfill.ts': [
    {
      name: 'vector-hole predicate is current, active-type and physical',
      pattern: /export const STATE_ENTRY_MISSING_VECTOR_SQL =\s*`invalid_at IS NULL\s+AND type IN \(\$\{ACTIVE_ENTRY_TYPE_SQL_LIST\}\)\s+AND id NOT IN \(SELECT rowid FROM vec_state_entries\)`;/u,
    },
  ],
  'src/core/summary.ts': [
    {
      name: 'pending predicate is extractive, above passthrough, current and active-type',
      pattern: /export const PENDING_SUMMARY_WHERE = `json_extract\(metadata, '\$\.compact_summary_source'\) = 'extractive'\s+AND estimated_tokens > \$\{COMPACT_SUMMARY_PASSTHROUGH_TOKENS\}\s+AND invalid_at IS NULL\s+AND type IN \(\$\{ENTRY_TYPES\.map\(\(\) => '\?'\)\.join\(', '\)\}\)`;/u,
    },
  ],
  'src/lifecycle/maintenance.ts': [
    {
      name: 'structural-curation base predicate is current and active-type',
      pattern: /const current = `invalid_at IS NULL AND type IN \(\$\{ACTIVE_ENTRY_TYPE_SQL_LIST\}\)`;/u,
    },
    {
      name: 'awaiting_summary uses the shared pending predicate with active-type binds',
      pattern: /awaiting_summary: report\(`SELECT entry_id, title, estimated_tokens FROM state_entries WHERE \$\{PENDING_SUMMARY_WHERE\}`,\s*'estimated_tokens DESC, entry_id ASC', \[\.\.\.ENTRY_TYPES\]\)/u,
    },
    {
      name: 'long-by-design count uses the current active-type structural predicate',
      pattern: /longByDesign = db\.query<\{ count: number \}, \[\]>\(`SELECT COUNT\(\*\) AS count FROM state_entries\s+WHERE \$\{current\} AND estimated_tokens > \$\{OVERSIZED_ENTRY_TOKENS\} AND section IN \(\$\{longByDesignSections\}\)/u,
    },
    {
      name: 'ordinary oversized rows use the current active-type structural predicate including NULL sections',
      pattern: /oversized: report\(`SELECT entry_id, title, estimated_tokens FROM state_entries WHERE \$\{current\} AND estimated_tokens > \$\{OVERSIZED_ENTRY_TOKENS\} AND \(section IS NULL OR section NOT IN \(\$\{longByDesignSections\}\)\)/u,
    },
  ],
  'src/plugin/system-instructions.ts': [
    {
      name: 'pending block uses the shared pending predicate with active-type binds',
      pattern: /WHERE \$\{PENDING_SUMMARY_WHERE\}\s+ORDER BY estimated_tokens DESC\s+LIMIT 50\s+`\)\.all\(\.\.\.ENTRY_TYPES\)/u,
    },
  ],
};

function failedPredicates(path: string, source: string): string[] {
  return CP084_ACTIVE_CURRENT_PREDICATES[path]!
    .filter(item => !item.pattern.test(source))
    .map(item => item.name);
}

interface PredicateMutant {
  path: string;
  /** The one predicate this mutation must fail, and no other. */
  target: string;
  from: string | RegExp;
  to: string;
  /** Appended text that resembles the removed predicate without being it. */
  decoy?: string;
}

/** Each mutation removes one predicate while the identifier it uses survives elsewhere in the file. */
const CP084_PREDICATE_MUTANTS: readonly PredicateMutant[] = [
  {
    path: 'src/core/replacement.ts',
    target: 'absent or retired starting row has no replacement',
    from: ' || !isActiveEntryType(original.type)',
    to: '',
  },
  {
    path: 'src/core/replacement.ts',
    target: 'supersede child must be an active type',
    from: '.find(candidate => isActiveEntryType(candidate.type))',
    to: '.find(candidate => candidate)',
  },
  {
    path: 'src/core/replacement.ts',
    target: 'merge edge needs an active-type product that witnesses this row',
    from: '      if (!isActiveEntryType(candidate.type)) continue;\n',
    to: '',
  },
  {
    path: 'src/core/replacement.ts',
    target: 'merge edge needs an active-type product that witnesses this row',
    from: 'sources.includes(row.entry_id)',
    to: 'sources.length > 0',
  },
  {
    path: 'src/core/replacement.ts',
    target: 'chain ends only at a non-invalidated row',
    from: 'if (row.invalid_at === null) { current',
    to: 'if (true) { current',
  },
  {
    path: 'src/read/status.ts',
    target: 'active set derives from ENTRY_TYPES',
    from: 'ENTRY_TYPES.map(type => `\'${type}\'`)',
    to: '[\'x\'].map(type => `\'${type}\'`)',
  },
  {
    path: 'src/read/status.ts',
    target: 'entry counts cover current active-type rows only',
    from: '`WHERE invalid_at IS NULL AND type IN (${active})`',
    to: '`WHERE type IN (${active})`',
    decoy: '\n// WHERE invalid_at IS NULL AND type IN (${active})\n',
  },
  {
    path: 'src/read/status.ts',
    target: 'complete-without-vector uses the shared current/active predicate',
    from: 'AND ${STATE_ENTRY_MISSING_VECTOR_SQL}',
    to: 'AND id NOT IN (SELECT rowid FROM vec_state_entries)',
  },
  {
    path: 'src/read/status.ts',
    target: 'curation is the shared helper report',
    from: 'curation: await getMaintenanceCandidates(db,',
    to: 'curation: {}',
  },
  {
    path: 'src/read/status.ts',
    target: 'session-number count is current active-type and counts rows across all three coordinates',
    from: 'AND (created_session_index > ? OR last_useful_accessed_session_index > ? OR last_twu_session_index > ?)',
    to: 'AND (created_session_index > ? OR last_useful_accessed_session_index > ?)',
    decoy: '\n// OR last_twu_session_index > ?\n',
  },
  {
    path: 'src/lifecycle/state-entry-backfill.ts',
    target: 'vector-hole predicate is current, active-type and physical',
    from: /`invalid_at IS NULL\s+AND type IN/u,
    to: '`type IN',
  },
  {
    path: 'src/core/summary.ts',
    target: 'pending predicate is extractive, above passthrough, current and active-type',
    from: /\n\s+AND invalid_at IS NULL/u,
    to: '',
  },
  {
    path: 'src/core/summary.ts',
    target: 'pending predicate is extractive, above passthrough, current and active-type',
    from: /\n\s+AND type IN \(\$\{ENTRY_TYPES[^\n]*\)\}\)/u,
    to: '',
  },
  {
    path: 'src/lifecycle/maintenance.ts',
    target: 'structural-curation base predicate is current and active-type',
    from: 'const current = `invalid_at IS NULL AND ',
    to: 'const current = `',
  },
  {
    path: 'src/lifecycle/maintenance.ts',
    target: 'awaiting_summary uses the shared pending predicate with active-type binds',
    from: '\'estimated_tokens DESC, entry_id ASC\', [...ENTRY_TYPES])',
    to: '\'estimated_tokens DESC, entry_id ASC\', [])',
  },
  {
    path: 'src/lifecycle/maintenance.ts',
    target: 'long-by-design count uses the current active-type structural predicate',
    from: 'WHERE ${current} AND estimated_tokens > ${OVERSIZED_ENTRY_TOKENS} AND section IN',
    to: 'WHERE estimated_tokens > ${OVERSIZED_ENTRY_TOKENS} AND section IN',
  },
  {
    path: 'src/lifecycle/maintenance.ts',
    target: 'ordinary oversized rows use the current active-type structural predicate including NULL sections',
    from: 'AND (section IS NULL OR section NOT IN (${longByDesignSections}))',
    to: 'AND section NOT IN (${longByDesignSections})',
  },
  {
    path: 'src/plugin/system-instructions.ts',
    target: 'pending block uses the shared pending predicate with active-type binds',
    from: '`).all(...ENTRY_TYPES)',
    to: '`).all()',
  },
];

function productionTsFiles(): ScannedFile[] {
  return scanTree('nested', SAMS_ROOT, 'src').filter(file => file.path.endsWith('.ts'));
}

function extractAssignmentBlock(source: string, marker: string, nextMarker: string): string {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing source marker: ${marker}`);
  const end = source.indexOf(nextMarker, start + marker.length);
  if (end < 0) throw new Error(`Missing source boundary after ${marker}: ${nextMarker}`);
  return source.slice(start, end);
}

function extractObjectAssignment(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing object-assignment marker: ${marker}`);
  const open = source.indexOf('{', start + marker.length);
  const end = source.indexOf('\n};', open + 1);
  if (open < 0 || end < 0) throw new Error(`Missing object-assignment boundary: ${marker}`);
  return source.slice(start, end + 3);
}

function parseOperationMap(block: string): Record<string, string[]> {
  const parsed: Record<string, string[]> = {};
  const entry = /^\s*(?:'([^']+)'|([a-z_]+)):\s*new Set\(\[([^\]]*)\]\),?\s*$/gmu;
  for (const match of block.matchAll(entry)) {
    parsed[(match[1] ?? match[2])!] = [...match[3]!.matchAll(/'([A-Z]+)'/gu)].map(item => item[1]!);
  }
  const declaredSetCount = [...block.matchAll(/\bnew Set\s*\(\s*\[/gu)].length;
  if (Object.keys(parsed).length !== declaredSetCount) {
    throw new Error(`Unparsed allowlist operation: parsed ${Object.keys(parsed).length}/${declaredSetCount}`);
  }
  return parsed;
}

interface StateReferenceColumn {
  column: string;
  kind: string;
  nullable: boolean;
}

interface StateReferenceSchema {
  columns: StateReferenceColumn[];
  observationTimeOnly?: boolean;
  exclusion?: string;
}

function parseStateReferenceMap(block: string): Record<string, StateReferenceSchema> {
  const keyMatches = [...block.matchAll(/^\s{2}(?:'([^']+)'|([a-z_]+)):\s*\{/gmu)];
  const parsed: Record<string, StateReferenceSchema> = {};
  for (let index = 0; index < keyMatches.length; index += 1) {
    const keyMatch = keyMatches[index]!;
    const key = (keyMatch[1] ?? keyMatch[2])!;
    const segmentEnd = keyMatches[index + 1]?.index ?? block.length;
    const segment = block.slice(keyMatch.index, segmentEnd);
    const columns = [...segment.matchAll(
      /\{\s*column:\s*'([^']+)',\s*kind:\s*'([^']+)',\s*nullable:\s*(true|false)\s*\}/gu,
    )].map(match => ({
      column: match[1]!,
      kind: match[2]!,
      nullable: match[3] === 'true',
    }));
    const exclusion = segment.match(/exclusion:\s*'([^']+)'/u)?.[1];
    parsed[key] = {
      columns,
      ...(segment.includes('observationTimeOnly: true') ? { observationTimeOnly: true } : {}),
      ...(exclusion ? { exclusion } : {}),
    };
  }
  const declaredSchemaCount = [...block.matchAll(/\bcolumns:\s*\[/gu)].length;
  if (Object.keys(parsed).length !== declaredSchemaCount) {
    throw new Error(`Unparsed state-reference schema: parsed ${Object.keys(parsed).length}/${declaredSchemaCount}`);
  }
  return parsed;
}

const EXPECTED_WRITE_ALLOWED: Record<string, string[]> = {
  session_agents: ['INSERT', 'UPDATE', 'DELETE'],
  validation_findings_api: ['INSERT'],
  delegation_events: ['UPDATE'],
  project_meta: ['UPDATE'],
};

const EXPECTED_MAINTENANCE_ALLOWED: Record<string, string[]> = {
  state_entries: ['INSERT', 'UPDATE', 'DELETE'],
  session_agents: ['INSERT', 'UPDATE', 'DELETE'],
  delegation_events: ['INSERT', 'UPDATE', 'DELETE'],
  validation_findings: ['INSERT', 'UPDATE', 'DELETE'],
  retrieval_feedback: ['INSERT', 'UPDATE', 'DELETE'],
  coactivation_pairs: ['INSERT', 'UPDATE', 'DELETE'],
  transition_counts: ['INSERT', 'UPDATE', 'DELETE'],
  sessions: ['INSERT', 'UPDATE', 'DELETE'],
  injection_log: ['INSERT', 'UPDATE', 'DELETE'],
  state_lineage: ['INSERT', 'UPDATE', 'DELETE'],
  project_meta: ['INSERT', 'UPDATE', 'DELETE'],
  state_nodes: ['INSERT', 'UPDATE', 'DELETE'],
  state_edges: ['INSERT', 'UPDATE', 'DELETE'],
};

const EXPECTED_STATE_REFERENCES: Readonly<Record<string, StateReferenceSchema>> = {
  state_entries: {
    columns: [],
    exclusion: 'target row validated by the complete before-row active check (B-04e)',
  },
  injection_log: {
    columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: false }],
  },
  retrieval_feedback: {
    columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: false }],
  },
  coactivation_pairs: {
    columns: [
      { column: 'a_entry_id', kind: 'entry_id', nullable: false },
      { column: 'b_entry_id', kind: 'entry_id', nullable: false },
    ],
  },
  transition_counts: {
    columns: [
      { column: 'from_entry_id', kind: 'federated_entry_id', nullable: false },
      { column: 'to_entry_id', kind: 'federated_entry_id', nullable: false },
    ],
    observationTimeOnly: true,
  },
  state_lineage: {
    columns: [
      { column: 'synthesized_state_entry_id', kind: 'entry_pk', nullable: false },
      { column: 'source_state_entry_id', kind: 'entry_pk', nullable: true },
    ],
  },
  validation_findings: {
    columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: true }],
  },
  state_nodes: {
    columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: true }],
  },
  state_edges: {
    columns: [],
    exclusion: 'graph edges reference state_nodes (FK-governed), never state_entries directly',
  },
  session_agents: { columns: [], exclusion: 'no state_entries reference' },
  delegation_events: { columns: [], exclusion: 'no state_entries reference' },
  sessions: { columns: [], exclusion: 'no state_entries reference' },
  project_meta: { columns: [], exclusion: 'no state_entries reference' },
} as const;

interface TriggerBlock {
  name: string;
  source: string;
  body: string;
}

interface TriggerClassification {
  source: string;
  purpose: string;
  guardFile: string;
  guardAnchors: readonly string[];
}

const STATE_MUTATING_TRIGGER_MAP: Readonly<Record<string, TriggerClassification>> = {
  state_entries_update_modified: {
    source: 'state_entries',
    purpose: 'same-row modified_at side effect is reachable only after an active ordinary or complete-before maintenance target',
    guardFile: 'src/read/tools.ts',
    guardAnchors: ['assertStateEntryTargetsActive', 'before-image is missing the state_entries type column'],
  },
  state_entries_archive_on_supersede: {
    source: 'state_entries',
    purpose: 'archive-priority side effect is upstream of active supersede and complete-before maintenance guards',
    guardFile: 'src/write/tools.ts',
    guardAnchors: ["assertActiveEntryType(oldEntry.type, 'entry_id')", "assertActiveEntryType(newType)"],
  },
  trg_validation_confidence_reduce: {
    source: 'validation_findings',
    purpose: 'confidence/version side effect is reachable from ordinary WRITE only through the typed validation-findings plan',
    guardFile: 'src/read/tools.ts',
    guardAnchors: ['interface ValidationFindingInsertPlan', 'trg_validation_confidence_reduce'],
  },
} as const;

function parseTriggerBlocks(source: string): TriggerBlock[] {
  return [...source.matchAll(
    /CREATE TRIGGER(?: IF NOT EXISTS)?\s+([a-z_]+)([\s\S]*?)\bEND;/giu,
  )].map(match => {
    const body = match[0];
    const sourceTable = body.match(/\bON\s+([a-z_]+)\b/iu)?.[1];
    if (!sourceTable) throw new Error(`Trigger ${match[1]} has no ON source`);
    return { name: match[1]!, source: sourceTable, body };
  });
}

function productionFilesContaining(pattern: RegExp): string[] {
  return productionTsFiles()
    .filter(file => {
      const localPattern = new RegExp(pattern.source, pattern.flags.replace('g', ''));
      return localPattern.test(file.text);
    })
    .map(file => file.path)
    .sort();
}

function exactNames(block: string, pattern: RegExp): string[] {
  return [...block.matchAll(pattern)].map(match => match[1]!).sort();
}

function sourceStringLiterals(source: string): string[] {
  const literals: string[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      index = source.indexOf('\n', index + 2);
      if (index < 0) break;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end < 0) break;
      index = end + 1;
      continue;
    }
    if (char !== "'" && char !== '"' && char !== '`') continue;

    const quote = char;
    let literal = '';
    for (index += 1; index < source.length; index += 1) {
      const current = source[index]!;
      if (current === '\\') {
        literal += current;
        if (index + 1 < source.length) literal += source[++index]!;
        continue;
      }
      if (current === quote) break;
      literal += current;
    }
    literals.push(literal);
  }
  return literals;
}

function stripPhysicalCoreDdl(source: string): string {
  const start = source.indexOf('const CORE_DDL = `');
  const end = source.indexOf('\n`;\n', start);
  if (start < 0 || end < 0) throw new Error('Unable to isolate CORE_DDL');
  return `${source.slice(0, start)}\n/* CORE_DDL physical exclusion */\n${source.slice(end + 4)}`;
}

const RESERVED_UNSCANNED_SURFACES = [
  {
    path: 'Artifacts_Agents/sams-spec-archive/**',
    purpose: 'SPEC archive provenance; not a current/shipping claim surface',
  },
  {
    path: 'Artifacts_Agents/proposal/{pending,archived}/**',
    purpose: 'proposal CURRENT/PROPOSED text and proposal history necessarily quote retired patterns',
  },
  {
    path: 'Artifacts_Agents/{research,relay-files}/**',
    purpose: 'research and relay history preserve investigation provenance',
  },
  {
    path: 'Artifacts_User/**',
    purpose: 'user-authored provenance is outside implementation authority',
  },
  {
    path: 'sams-opencode-config/rejected/**',
    purpose: 'rejected staging material is nonshipping provenance',
  },
  {
    path: 'C:/ai-work/DTD/acf/config/agent/state-manager.md',
    purpose: 'generated ACF mirror is inert and reserved to the owning ACF release workflow',
  },
  {
    path: 'C:/ai-work/DTD/context-management/**',
    purpose: 'ICM source/config is a separately owned project and publication surface',
  },
  {
    path: '**/*.{db,sqlite,sqlite3}{,-wal,-shm}',
    purpose: 'database access/mutation is outside this static census',
  },
] as const;

describe.skipIf(noParent)('CP-070 B-11 executable retirement census', () => {
  test('derives nested, parent/staging, and isolated deployed roots and proves every scan root', () => {
    expect(SAMS_ROOT).toBe(resolve(STATE_MODEL_ROOT, 'sams'));
    expect(STAGING_ROOT).toBe(resolve(STATE_MODEL_ROOT, 'sams-opencode-config'));
    expect(DEPLOYED_ROOT).toBe(resolve(STATE_MODEL_ROOT, '..', 'test-home', 'config', 'opencode'));

    const sentinels = [
      ['nested package', join(SAMS_ROOT, 'package.json'), '"name": "sams"'],
      ['nested source', join(SAMS_ROOT, 'src', 'types.ts'), 'The 8 active SAMS application entry types'],
      ['parent canonical SPEC', join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), '# SPEC-SAMS v0.21.71'],
      ['staging projection', join(STAGING_ROOT, 'tool-access-matrix.md'), 'SAMS Tool Access Matrix'],
      ['isolated deployed agent', join(DEPLOYED_ROOT, 'agent', 'state-manager.md'), 'You are state-manager'],
      ['isolated deployed skill', join(DEPLOYED_ROOT, 'skills', 'sams-schema', 'SKILL.md'), 'SAMS Schema'],
    ] as const;
    for (const [label, path, content] of sentinels) {
      expect(existsSync(path), `${label} sentinel is absent at ${normalizePath(path)}`).toBe(true);
      expect(readText(path), `${label} sentinel has wrong content`).toContain(content);
    }

    for (const root of ['nested', 'parent', 'staging', 'deployed'] as const) {
      expect(
        CURRENT_SHIPPING_FILES.filter(file => file.root === root).length,
        `${root} scan root unexpectedly produced no current text files`,
      ).toBeGreaterThan(0);
    }

    for (const rule of CENSUS_RULES) {
      for (const item of rule.allowances) {
        expect(CURRENT_REFS.has(item.ref), `${rule.id} allowance points outside the declared census: ${item.ref}`).toBe(true);
        expect(item.purpose.trim().length, `${rule.id} allowance lacks a purpose: ${item.ref}`).toBeGreaterThan(0);
        expect(item.anchor.source.length, `${rule.id} allowance lacks an occurrence anchor: ${item.ref}`).toBeGreaterThan(0);
      }
    }
  });

  test('keeps historical, user, ACF-mirror, ICM, database, and reserved publication surfaces excluded', () => {
    expect(RESERVED_UNSCANNED_SURFACES.map(surface => surface.path)).toEqual([
      'Artifacts_Agents/sams-spec-archive/**',
      'Artifacts_Agents/proposal/{pending,archived}/**',
      'Artifacts_Agents/{research,relay-files}/**',
      'Artifacts_User/**',
      'sams-opencode-config/rejected/**',
      'C:/ai-work/DTD/acf/config/agent/state-manager.md',
      'C:/ai-work/DTD/context-management/**',
      '**/*.{db,sqlite,sqlite3}{,-wal,-shm}',
    ]);
    expect(RESERVED_UNSCANNED_SURFACES.every(surface => surface.purpose.length > 20)).toBe(true);
    expect(CURRENT_SHIPPING_FILES.some(file => pathIsExplicitlyExcluded(file.root, file.path))).toBe(false);
    expect(CURRENT_SHIPPING_FILES.some(file => isDatabaseOrBinary(file.absolutePath))).toBe(false);
    expect(CURRENT_SHIPPING_FILES.some(file => file.ref.includes('proposal/'))).toBe(false);
    expect(CURRENT_SHIPPING_FILES.some(file => file.ref.includes('rejected/'))).toBe(false);
    expect(CURRENT_SHIPPING_FILES.some(file => file.ref.includes('sams-spec-archive/'))).toBe(false);
  });

  test('finds every retired token/claim only in an explicit file-and-purpose allowance', () => {
    const occurrences = allOccurrences(CURRENT_SHIPPING_FILES);
    const unclassified = occurrences
      .filter(item => item.purpose === undefined)
      .map(item => ({
        rule: item.rule,
        ref: item.ref,
        line: item.line,
        match: item.match,
      }));
    expect(unclassified).toEqual([]);

    const families = new Set(occurrences.map(item => item.family));
    expect([...families].sort()).toEqual([
      'dead-api',
      'false-marker-contract',
      'icm-producer-claim',
      'mcp-availability-claim',
      'retired-entry-model',
    ]);

    // Root-positive controls are independent of the sentinels: each scanned deployment layer
    // must expose the intentionally retained physical compatibility token to this same matcher.
    const physicalRule = CENSUS_RULES.find(rule => rule.id === 'context_consolidated')!;
    for (const ref of [
      'nested:src/core/schema.ts',
      'parent:Artifacts_Agents/SPEC-SAMS.md',
      'staging:skills/sams-schema/SKILL.md',
      'deployed:skills/sams-schema/SKILL.md',
    ]) {
      const file = CURRENT_SHIPPING_FILES.find(candidate => candidate.ref === ref)!;
      expect(findOccurrences(file, physicalRule).length, `${ref} physical-token control did not fire`).toBeGreaterThan(0);
    }
  });

  test('CP-stm-082 fixture allowances classify only its six occurrence-local negative controls', () => {
    const rule = CENSUS_RULES.find(item => item.id === 'context_consolidated')!;
    for (const ref of [
      'nested:tests/lifecycle/backup.test.ts',
      'nested:tests/read/search-filter-consistency.test.ts',
      'nested:tests/read/search-vector-eligibility.test.ts',
    ]) {
      const file = CURRENT_SHIPPING_FILES.find(item => item.ref === ref)!;
      expect(file).toBeDefined();
      const hits = findOccurrences(file, rule);
      expect(hits).toHaveLength(2);
      expect(hits.every(item => item.purpose?.startsWith('CP-stm-082 '))).toBe(true);
      const activeUse = findOccurrences({ ref, text: "const activeProducerType = 'context_consolidated';" }, rule);
      expect(activeUse).toHaveLength(1);
      expect(activeUse[0]!.purpose).toBeUndefined();
    }
  });

  test('CP-stm-084 fixture allowances classify only its original and increment occurrence-local negative controls', () => {
    const rule = CENSUS_RULES.find(item => item.id === 'context_consolidated')!;
    const own = RETIRED_MODEL_ALLOWANCES.filter(item => item.purpose.startsWith('CP-stm-084 '));
    expect(own).toHaveLength(8);
    // An anchor is evidence of purpose, never the token itself: neither the bare token nor an active
    // producer use may satisfy it.
    for (const item of own) {
      expect(item.anchor.test('context_consolidated'), `${item.ref} anchor matches the bare token`).toBe(false);
      expect(
        item.anchor.test("const activeProducerType = 'context_consolidated';"),
        `${item.ref} anchor matches an active use`,
      ).toBe(false);
    }

    const fixtures = [
      { ref: 'nested:tests/read/entry-address.test.ts', purposes: { 'CP-stm-084 T-A1 ': 3, 'CP-stm-084 T-A2 ': 2, 'CP-stm-084 G5-C7 ': 1 } },
      { ref: 'nested:tests/read/cp084-status-sql.test.ts', purposes: { 'CP-stm-084 T-F4 ': 2, 'CP-stm-084 G5-S5 ': 1, 'CP-stm-084 T-H3 ': 3, 'CP-stm-084 T-F4-long ': 1 } },
      { ref: 'nested:tests/write/cp084-contracts.test.ts', purposes: { 'CP-stm-084 T-B6 ': 1 } },
    ] as const;
    let classified = 0;
    for (const { ref, purposes } of fixtures) {
      const file = CURRENT_SHIPPING_FILES.find(item => item.ref === ref)!;
      expect(file, `${ref} is missing from the declared census`).toBeDefined();
      const hits = findOccurrences(file, rule);
      const tally = Object.fromEntries(Object.keys(purposes).map(prefix => [
        prefix,
        hits.filter(hit => hit.purpose?.startsWith(prefix)).length,
      ]));
      expect(tally, `${ref} occurrences are not classified by their own CP-stm-084 purpose`).toEqual(purposes);
      expect(hits).toHaveLength(Object.values(purposes).reduce((sum, count) => sum + count, 0));
      classified += hits.length;
      // No retired-token rule leaves an occurrence in this file unclassified.
      expect(
        CENSUS_RULES.flatMap(candidate => findOccurrences(file, candidate)).filter(item => item.purpose === undefined),
      ).toEqual([]);

      // Confusable claim: this file's own first fixture statement, byte for byte, placed far outside
      // every anchor window. Locality, not statement shape, must be what separates it.
      const statement = file.text.split('\n')[hits[0]!.line - 1]!;
      const relocated = findOccurrences({ ref, text: `${file.text}${'\n'.repeat(40)}${statement}\n` }, rule);
      expect(relocated).toHaveLength(hits.length + 1);
      expect(relocated.slice(0, -1).map(item => item.purpose)).toEqual(hits.map(item => item.purpose));
      expect(relocated.at(-1)!.purpose).toBeUndefined();

      // Without its anchors the identical file text classifies nothing: file membership never does.
      let unanchored = file.text;
      for (const item of own.filter(candidate => candidate.ref === ref)) {
        unanchored = unanchored.replace(new RegExp(item.anchor.source, `${item.anchor.flags}g`), 'anchor removed');
      }
      const stripped = findOccurrences({ ref, text: unanchored }, rule);
      expect(stripped).toHaveLength(hits.length);
      expect(stripped.every(item => item.purpose === undefined)).toBe(true);
    }
    expect(classified).toBe(14);
  });

  test('synthetic positive and negative controls prove detector and allowlist discrimination', () => {
    const positiveByRule: Record<string, string> = {
      context_consolidated: 'context_consolidated',
      icm_transformation: 'icm_transformation',
      ICMTransformation: 'ICMTransformation',
      escapeXmlContent: 'escapeXmlContent',
      AntiLoopAttrs: 'AntiLoopAttrs',
      wrapAntiLoop: 'wrapAntiLoop',
      wrapRetrieved: 'wrapRetrieved',
      generateInjectionId: 'generateInjectionId',
      detectFeedbackLoop: 'detectFeedbackLoop',
      ANTI_FEEDBACK_COSINE_THRESHOLD: 'ANTI_FEEDBACK_COSINE_THRESHOLD',
      'retrieved-envelope': '<sams:retrieved>',
      'do-not-extract-field': 'do_not_extract',
      'false-marker-protection': 'protected from all ICM',
      'icm-consolidation-producer-claim': 'ICM consolidation output is produced here',
      'mcp-transport-or-server-availability': 'Start the MCP Bridge server',
    };
    expect(Object.keys(positiveByRule).sort()).toEqual(CENSUS_RULES.map(rule => rule.id).sort());
    for (const rule of CENSUS_RULES) {
      const synthetic = { ref: 'synthetic:unclassified-positive', text: positiveByRule[rule.id]! };
      const hits = findOccurrences(synthetic, rule);
      expect(hits, `${rule.id} failed its positive control`).toHaveLength(1);
      expect(hits[0]!.purpose, `${rule.id} incorrectly classified an unknown file`).toBeUndefined();
    }

    // File membership is not enough: this ref is legitimately allowlisted for the retired-column
    // maintenance guard, but an active semantic use without the bounded guard anchor must fail.
    const retiredRule = CENSUS_RULES.find(rule => rule.id === 'context_consolidated')!;
    const badInsideAllowedFile = findOccurrences({
      ref: 'nested:src/read/tools.ts',
      text: `const activeProducerType = 'context_consolidated';`,
    }, retiredRule);
    expect(badInsideAllowedFile).toHaveLength(1);
    expect(badInsideAllowedFile[0]!.purpose).toBeUndefined();

    const expectedGuardInsideAllowedFile = findOccurrences({
      ref: 'nested:src/read/tools.ts',
      text: `throw new Error('retired physical compatibility column context_consolidated is prohibited');`,
    }, retiredRule);
    expect(expectedGuardInsideAllowedFile).toHaveLength(1);
    expect(expectedGuardInsideAllowedFile[0]!.purpose).toContain('fail-closed maintenance guard');

    const safeLookalikes = {
      context_consolidated: 'context consolidated in ordinary prose',
      icm_transformation: 'icm transformation in ordinary prose',
      ICMTransformation: 'ICM Transformation with a separating space',
      escapeXmlContent: 'escapeXml',
      AntiLoopAttrs: 'LoopAttrs',
      wrapAntiLoop: 'wrapLoop',
      wrapRetrieved: 'formatRetrievedValue',
      generateInjectionId: 'readInjectionId',
      detectFeedbackLoop: 'detectCycle',
      ANTI_FEEDBACK_COSINE_THRESHOLD: 'COSINE_THRESHOLD',
      'retrieved-envelope': '<sams:state>',
      'do-not-extract-field': 'do not extract when irrelevant',
      'false-marker-protection': 'managed by value rather than marker origin',
      'icm-consolidation-producer-claim': 'SAMS merges state; it does not name ICM as a producer',
      'mcp-transport-or-server-availability': 'Definitions only; no server or transport exists',
    };
    for (const rule of CENSUS_RULES) {
      expect(
        findOccurrences({ ref: 'synthetic:safe-negative', text: safeLookalikes[rule.id as keyof typeof safeLookalikes] }, rule),
        `${rule.id} confused its negative control with the retired pattern`,
      ).toHaveLength(0);
    }
  });

  test('direct source map classifies every production state_entries consumer and no others', () => {
    const actual = productionTsFiles()
      .filter(file => file.text.includes('state_entries'))
      .map(file => file.path)
      .sort();
    const expected = Object.keys(DIRECT_SOURCE_MAP).sort();
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(32); // CP-stm-085 adds three members (entry-events, snapshot-data, start-index) to 28; CP-stm-088 r3 adds start-fit.

    for (const [path, disposition] of Object.entries(DIRECT_SOURCE_MAP)) {
      expect(disposition.purpose.trim().length, `${path} lacks a classified purpose`).toBeGreaterThan(0);
      const source = readText(join(SAMS_ROOT, path));
      for (const anchor of disposition.anchors) {
        expect(source, `${path} lost ${disposition.classification} anchor ${JSON.stringify(anchor)}`).toContain(anchor);
      }
    }

    expect(DIRECT_SOURCE_MAP['src/core/schema.ts']?.classification).toBe('split-physical-runtime');
    expect(Object.keys(CORE_SCHEMA_SPLIT_MAP)).toEqual(['physical_ddl', 'runtime_reset']);
    const schemaSource = readText(join(SAMS_ROOT, 'src/core/schema.ts'));
    for (const [part, disposition] of Object.entries(CORE_SCHEMA_SPLIT_MAP)) {
      expect(disposition.purpose.length, `core/schema.ts ${part} lacks a split purpose`).toBeGreaterThan(0);
      for (const anchor of disposition.anchors) {
        expect(schemaSource, `core/schema.ts ${part} lost ${JSON.stringify(anchor)}`).toContain(anchor);
      }
    }
    expect(
      Object.entries(DIRECT_SOURCE_MAP)
        .filter(([, value]) => value.classification === 'exact-physical-exclusion')
        .map(([path]) => path)
        .sort(),
    ).toEqual([
      'src/core/migrations.ts',
      'src/lifecycle/backup.ts',
      'src/migration/agent-identity-semantic-executor.ts',
      'src/migration/agent-identity.ts',
      'src/migration/migrator.ts',
    ]);
    expect(
      Object.entries(DIRECT_SOURCE_MAP)
        .filter(([, value]) => value.classification === 'upstream-guarded')
        .map(([path]) => path),
    ).toEqual(['src/core/entry-events.ts', 'src/injection/start-index.ts', 'src/migration/bootstrap.ts']);
  });

  test('CP-stm-084 map members and the shared pending predicate keep their actual active/current predicates', () => {
    // Evaluated apart from the whole-map equality above, which stops at its first mismatch, so these
    // CP-stm-084 map edits are checked against real source even while that equality is red.
    for (const path of CP084_MAP_MEMBERS) {
      const disposition = DIRECT_SOURCE_MAP[path];
      expect(disposition, `${path} is not in the direct source map`).toBeDefined();
      const source = readText(join(SAMS_ROOT, path));
      expect(source, `${path} no longer reads state_entries`).toContain('state_entries');
      for (const anchor of disposition!.anchors) {
        expect(source, `${path} lost ${disposition!.classification} anchor ${JSON.stringify(anchor)}`).toContain(anchor);
      }
    }

    // An anchor proves an identifier is present; these prove the predicate it names is still applied.
    for (const path of Object.keys(CP084_ACTIVE_CURRENT_PREDICATES)) {
      expect(
        failedPredicates(path, readText(join(SAMS_ROOT, path))),
        `${path} lost an active/current predicate`,
      ).toEqual([]);
    }

    // Calibration: every mutation must fail its own predicate and nothing else, so a predicate that
    // an unrelated surviving identifier could satisfy would be caught here.
    for (const mutant of CP084_PREDICATE_MUTANTS) {
      const source = readText(join(SAMS_ROOT, mutant.path));
      const sites = typeof mutant.from === 'string' ? source.split(mutant.from).length - 1 : Number(mutant.from.test(source));
      expect(sites, `${mutant.path}: the mutation site for "${mutant.target}" must occur exactly once`).toBe(1);
      const mutated = source.replace(mutant.from, () => mutant.to) + (mutant.decoy ?? '');
      expect(
        failedPredicates(mutant.path, mutated),
        `${mutant.path}: removing the predicate must fail "${mutant.target}" alone`,
      ).toEqual([mutant.target]);
    }

    // No predicate goes uncalibrated: each one is the named target of at least one mutation above.
    const calibrated = new Set(CP084_PREDICATE_MUTANTS.map(mutant => `${mutant.path}\n${mutant.target}`));
    for (const [path, predicates] of Object.entries(CP084_ACTIVE_CURRENT_PREDICATES)) {
      for (const predicate of predicates) {
        expect(calibrated.has(`${path}\n${predicate.name}`), `${path}: "${predicate.name}" has no calibrating mutation`).toBe(true);
      }
    }

    // One home: the pending predicate is shared, so a consumer that re-inlines its own copy fails here.
    const pendingSql = /json_extract\(\s*metadata\s*,\s*'\$\.compact_summary_source'\s*\)/u;
    expect(pendingSql.test("json_extract(metadata, '$.compact_summary_source') = 'extractive'")).toBe(true);
    expect(pendingSql.test("existingMeta.compact_summary_source = 'extractive';")).toBe(false);
    expect(productionFilesContaining(pendingSql)).toEqual(['src/core/summary.ts']);
  });

  test('pins public write views, trigger edges, ordinary allowlist, and unreachable feedback view', () => {
    const schema = readText(join(SAMS_ROOT, 'src/core/schema.ts'));
    const triggers = parseTriggerBlocks(schema);
    const apiViews = exactNames(schema, /CREATE VIEW(?: IF NOT EXISTS)?\s+([a-z_]+_api)\b/gu);
    const viewTriggers = triggers
      .filter(trigger => trigger.source.endsWith('_api'))
      .map(trigger => ({ trigger: trigger.name, view: trigger.source }))
      .sort((a, b) => a.view.localeCompare(b.view));
    expect(apiViews).toEqual(['retrieval_feedback_api', 'validation_findings_api']);
    expect(viewTriggers).toEqual([
      { trigger: 'trg_retrieval_feedback_api_insert', view: 'retrieval_feedback_api' },
      { trigger: 'trg_validation_findings_api_insert', view: 'validation_findings_api' },
    ]);

    const triggerByName = new Map(triggers.map(trigger => [trigger.name, trigger]));
    expect(triggerByName.get('trg_retrieval_feedback_api_insert')?.body).toContain('INSERT INTO retrieval_feedback');
    expect(triggerByName.get('trg_validation_findings_api_insert')?.body).toContain('INSERT INTO validation_findings');
    expect(Object.fromEntries(
      ['retrieval_feedback', 'validation_findings'].map(table => [
        table,
        triggers.filter(trigger => trigger.source === table).map(trigger => trigger.name).sort(),
      ]),
    )).toEqual({
      retrieval_feedback: [],
      validation_findings: ['trg_validation_confidence_reduce'],
    });

    const stateMutatingTriggers = Object.fromEntries(triggers
      .filter(trigger => /\b(?:UPDATE|INSERT INTO|DELETE FROM)\s+state_entries\b/iu.test(trigger.body))
      .map(trigger => [trigger.name, trigger.source])
      .sort(([a], [b]) => a.localeCompare(b)));
    expect(stateMutatingTriggers).toEqual(Object.fromEntries(
      Object.entries(STATE_MUTATING_TRIGGER_MAP)
        .map(([name, classification]) => [name, classification.source])
        .sort(([a], [b]) => a.localeCompare(b)),
    ));
    for (const [name, classification] of Object.entries(STATE_MUTATING_TRIGGER_MAP)) {
      expect(classification.purpose.length, `${name} lacks an indirect-edge purpose`).toBeGreaterThan(0);
      const guardSource = readText(join(SAMS_ROOT, classification.guardFile));
      for (const anchor of classification.guardAnchors) {
        expect(guardSource, `${name} lost guard anchor ${JSON.stringify(anchor)}`).toContain(anchor);
      }
    }

    for (const anchor of [
      'CREATE TRIGGER IF NOT EXISTS trg_validation_findings_api_insert',
      'INSERT INTO validation_findings',
      'CREATE TRIGGER IF NOT EXISTS trg_validation_confidence_reduce',
      'UPDATE state_entries',
      'CREATE TRIGGER IF NOT EXISTS trg_retrieval_feedback_api_insert',
      'INSERT INTO retrieval_feedback',
    ]) expect(schema).toContain(anchor);

    const tools = readText(join(SAMS_ROOT, 'src/read/tools.ts'));
    const writeBlock = extractAssignmentBlock(
      tools,
      'const WRITE_ALLOWED_TABLES',
      'const FEDERATION_WRITE_ALLOWED_TABLES',
    );
    expect(parseOperationMap(writeBlock)).toEqual(EXPECTED_WRITE_ALLOWED);
    expect(writeBlock).not.toContain('retrieval_feedback_api');
    expect(tools).toContain('interface ValidationFindingInsertPlan');
    expect(tools).toContain('trg_validation_findings_api_insert');
    expect(tools).toContain('trg_validation_confidence_reduce');
  });

  test('pins every maintenance table, operation, state-reference column, and exact exclusion', () => {
    const tools = readText(join(SAMS_ROOT, 'src/read/tools.ts'));
    const maintenanceBlock = extractObjectAssignment(tools, 'const MAINTENANCE_ALLOWED_TABLES');
    const allowed = parseOperationMap(maintenanceBlock);
    expect(allowed).toEqual(EXPECTED_MAINTENANCE_ALLOWED);

    const referenceBlock = extractAssignmentBlock(
      tools,
      'const MAINTENANCE_STATE_REFERENCES',
      'interface PlannedStateRef',
    );
    const references = parseStateReferenceMap(referenceBlock);
    expect(references).toEqual(EXPECTED_STATE_REFERENCES);
    expect(Object.keys(references).sort()).toEqual(Object.keys(allowed).sort());

    for (const anchor of [
      'assertStateReferencesActive',
      'assertStateEntryTargetsActive',
      'resolveActiveStateEndpoint',
      "policy.targetTable !== 'state_entries'",
      'before-image is missing the state_entries type column',
    ]) expect(tools).toContain(anchor);
  });

  test('pins every resolveEntryIds consumer and semantic purpose', () => {
    // CP-stm-085 adds two local-only consumers: limit-entry source checks resolve only addresses whose
    // prefix is this project's (foreign citations are cued, never resolved), and the cited index list
    // matches only `<this project>:<n>` and keeps a resolution only inside the current active universe.
    // CP-stm-100 adds a third local-only consumer, the named-entry task block (start-index.ts selectTaskBlock): it
    // resolves only the opening's `<this project>:<n>` / `<uuid>:<n>` numbers at their canonical address, in this
    // database, and renders only rows the snapshot holds (active types). The cited lane now takes its pattern from the
    // shared ownCitationPattern (case-insensitive name, state-model:1517); its constructed address is unchanged.
    // Build N+1 final composition adds two more local-only start-index consumers of the same kind: CP-stm-118's
    // namedOpeningEntries (the opening's `<this project>:<n>` / `<uuid>:<n>` numbers, to show a scoped limit it names in
    // full) and CP-stm-117's readHopEvidence (own-project citations in a named endpoint's raw content, kept only when the
    // resolved row is a current start row or its current successor is).
    expect(productionFilesContaining(/\bresolveEntryIds\s*\(/u)).toEqual([
      'src/injection/snapshot-data.ts',
      'src/injection/start-index.ts',
      'src/read/tools.ts',
    ]);
    const counts = Object.fromEntries([
      'src/injection/snapshot-data.ts',
      'src/injection/start-index.ts',
      'src/read/tools.ts',
    ].map(path => [
      path,
      [...readText(join(SAMS_ROOT, path)).matchAll(/\bresolveEntryIds\s*\(/gu)].length,
    ]));
    expect(counts).toEqual({
      'src/injection/snapshot-data.ts': 1,
      'src/injection/start-index.ts': 4,
      'src/read/tools.ts': 4,
    });
    expect(readText(join(SAMS_ROOT, 'src/injection/snapshot-data.ts')))
      .toContain('const resolvedAddresses = resolveEntryIds(db, localAddresses);');
    const startIndex = readText(join(SAMS_ROOT, 'src/injection/start-index.ts'));
    expect(startIndex).toContain('const pattern = ownCitationPattern(project);');
    expect(startIndex).toContain('resolved = resolveEntryIds(db, numbers.slice(0, TASK_NAMED_CAP).map(n => uuid ? `${uuid}:${n}` : `${project}:${n}`));');
    // The shared pattern keeps the lane's boundaries and digits; only the name's case is free.
    expect(readText(join(SAMS_ROOT, 'src/core/citations.ts')))
      .toContain("return new RegExp(`(?<![A-Za-z0-9_.-])(?:${forms.join('|')}):([1-9][0-9]*)(?![A-Za-z0-9_])`, 'gi');");
    expect(productionFilesContaining(/\brequireEntryId\s*\(/u)).toEqual([
      'src/read/feedback.ts', 'src/read/tools.ts', 'src/write/pipeline.ts', 'src/write/tools.ts',
    ]);
    expect(readText(join(SAMS_ROOT, 'src/read/tools.ts'))).toContain('export function getState');
    const feedback = readText(join(SAMS_ROOT, 'src/read/feedback.ts'));
    expect(feedback).toContain('export function rateRetrieval');
    expect(feedback).toContain('resolveActiveStateEndpoint(db, input.entry_id, federationDb)');
    expect(readText(join(SAMS_ROOT, 'src/write/pipeline.ts'))).toContain('export async function processWritePipeline');
    // CP-stm-090 A-W2: the automatic transition writer (src/tracking/transitions.ts) was retired.
    expect(existsSync(join(SAMS_ROOT, 'src/tracking/transitions.ts'))).toBe(false);
  });

  test('pins deployed and scaffold getState callers (no transition writer, CP-stm-090 A-W2) and implemented endpoint validation', () => {
    expect(productionFilesContaining(/\brecordTransitions?(?:ForGetState)?\s*\(/u)).toEqual([]);
    expect(productionFilesContaining(/tracking\/transitions/u)).toEqual([]);

    const deployedCaller = readText(join(SAMS_ROOT, 'src/plugin/tools.ts'));
    const scaffoldCaller = readText(join(SAMS_ROOT, 'src/plugin/mcp-bridge.ts'));
    for (const [label, caller] of [['deployed', deployedCaller], ['scaffold', scaffoldCaller]] as const) {
      expect(caller, `${label} caller lost getState`).toContain('getState(');
      expect(caller, `${label} caller no longer threads federation context`).toContain('federationDb');
    }

    const tools = readText(join(SAMS_ROOT, 'src/read/tools.ts'));
    expect(tools).toContain('export function resolveActiveStateEndpoint');
    expect(tools).toContain('observationTimeOnly');
  });

  test('pins root lifecycle exports and TYPE_BOOSTS as search-only with eight active keys', () => {
    const root = readText(join(SAMS_ROOT, 'src/index.ts'));
    const exportedNames = [...root.matchAll(
      /export\s*\{([^}]*)\}\s*from '\.\/lifecycle\/[a-z-]+\.js';/gu,
    )]
      .flatMap(match => match[1]!.split(',').map(name => name.trim()).filter(Boolean));
    expect(exportedNames).toEqual([
      'shouldRunMaintenance', 'runProgrammaticMaintenance', 'getMaintenanceCandidates',
      'updateCoactivation', 'getRelatedEntries',
      'checkFalseCoherence', 'identifyArchivalCandidates',
    ]);
    expect(root).toContain("export { startMCPBridge } from './plugin/mcp-bridge.js';");
    expect(root).not.toMatch(/export\s*\{[^}]*\bcreateMCPTools\b[^}]*\}/u);

    // Build N+1 final composition: CP-stm-114's search-owl.ts names TYPE_BOOSTS in its preference comment (search-only).
    expect(productionFilesContaining(/\bTYPE_BOOSTS\b/u)).toEqual([
      'src/constants.ts',
      'src/read/search-owl.ts',
      'src/read/search.ts',
    ]);
    const constants = readText(join(SAMS_ROOT, 'src/constants.ts'));
    const boostsBlock = extractAssignmentBlock(
      constants,
      'export const TYPE_BOOSTS',
      'export const DEMOTION_TIMEOUT_DAYS',
    );
    const boostKeys = [...boostsBlock.matchAll(/^\s{2}([a-z_]+):\s*[0-9.]+,?\s*$/gmu)]
      .map(match => match[1]!);
    expect(boostKeys).toEqual([
      'working_model', 'decision', 'constraint', 'agent_state',
      'project_state', 'observation', 'guide', 'todo',
    ]);
    expect(boostsBlock).not.toContain('context_consolidated');
    expect(readText(join(SAMS_ROOT, 'src/read/search.ts'))).toContain('TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS]');
  });

  test('pins no live graph-to-state_entries join and the exact graph/reference exclusion', () => {
    const candidates: Array<{ path: string; match: string }> = [];
    for (const file of productionTsFiles()) {
      if (file.path === 'src/core/migrations.ts') continue; // exact physical migration exclusion
      const source = file.path === 'src/core/schema.ts' ? stripPhysicalCoreDdl(file.text) : file.text;
      // Inspect complete source string literals rather than relying on a proximity window that a
      // long SELECT list could evade. The lexical helper skips comments and accepts quote styles.
      for (const literal of sourceStringLiterals(source)) {
        const joinsState = /\b(?:FROM|JOIN)\s+state_entries\b/iu.test(literal);
        const joinsGraph = /\b(?:FROM|JOIN)\s+(?:state_nodes|state_edges)\b/iu.test(literal);
        if (joinsState && joinsGraph) {
          candidates.push({ path: file.path, match: literal.replace(/\s+/gu, ' ').slice(0, 180) });
        }
      }
    }
    expect(candidates).toEqual([]);

    const tools = readText(join(SAMS_ROOT, 'src/read/tools.ts'));
    expect(tools).toContain('graph edges reference state_nodes (FK-governed), never state_entries directly');
    expect(tools).toContain('the graph has no live population/output');
    expect(EXPECTED_STATE_REFERENCES.state_edges).toEqual({
      columns: [],
      exclusion: 'graph edges reference state_nodes (FK-governed), never state_entries directly',
    });
  });

  test('pins MCP scaffold/alias status, no root transport surface, and sole migration_manifest projection', () => {
    const bridge = readText(join(SAMS_ROOT, 'src/plugin/mcp-bridge.ts'));
    expect(bridge).toContain('export function createMCPTools(deps: MCPBridgeDeps): MCPToolDefinition[]');
    expect(bridge).toContain('@deprecated Compatibility alias for the MCP definition scaffold.');
    expect(bridge).toContain('Returns tool definitions only; it does not start a server or create a transport.');
    expect(bridge).toContain('export function startMCPBridge(deps: MCPBridgeDeps): MCPToolDefinition[]');
    expect(bridge).toContain('return createMCPTools(deps);');

    const packageJson = JSON.parse(readText(join(SAMS_ROOT, 'package.json'))) as {
      bin?: unknown;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(packageJson.bin).toBeUndefined();
    const dependencyNames = [
      ...Object.keys(packageJson.dependencies ?? {}),
      ...Object.keys(packageJson.devDependencies ?? {}),
    ];
    expect(dependencyNames.some(name => /modelcontextprotocol|mcp/iu.test(name))).toBe(false);

    const matrix = readText(join(STAGING_ROOT, 'tool-access-matrix.md'));
    expect([...matrix.matchAll(/\bmigration_manifest\b/gu)]).toHaveLength(1);
    expect(matrix).toContain('definition scaffold');
    expect(matrix).toContain('No MCP transport, server process, package entrypoint, or deployment exists');
  });
});
