/**
 * Markdown migration segmenter and CP-066 aggregate manifest preflight.
 *
 * New manifest-backed workflow:
 *   bun run tests/integration/segment-file.ts preflight-manifest \
 *     --root <project-root> --run-id <uuid> --started-at <rfc3339> \
 *     --file <project-relative-id> [--file <project-relative-id> ...]
 *   bun run tests/integration/segment-file.ts materialize-manifest \
 *     --root <project-root> --manifest-json <canonical-json|-> \
 *     --file <project-relative-id>
 *
 * Legacy/compatibility materialization remains:
 *   bun run tests/integration/segment-file.ts <source-file>
 *
 * Materialization output: JSON arrays with content, heading hierarchy, line
 * ranges, and hashes. Default outputs are
 * .migration-batches/<source-basename>/all-segments.json plus
 * .migration-batches/<source-basename>/batch-NN.json beside the source.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path';
import { segmentMarkdown, type MarkdownSegment } from '../../src/migration/migrator.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import {
  STATE_MIGRATION_SEGMENTATION_CONTRACT,
  canonicalizeMigrationManifestV1,
  parseCanonicalMigrationManifestV1Json,
} from '../../src/write/migration-source.js';
import type { MigrationManifestSourceFileV1 } from '../../src/types.js';

interface SourceInspection {
  identity: string;
  ioPath: string;
  realPath: string;
  sha256: string;
  segments: MarkdownSegment[];
}

interface CliOptions {
  root?: string;
  runId?: string;
  startedAt?: string;
  files: string[];
  manifestJson?: string;
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function usage(): never {
  console.error(
    'Usage:\n'
      + '  segment-file.ts preflight-manifest --root <root> --run-id <uuid> --started-at <rfc3339> --file <id> [--file <id> ...]\n'
      + '  segment-file.ts materialize-manifest --root <root> --manifest-json <canonical-json|-> --file <id>\n'
      + '  segment-file.ts <source-file>  # legacy/compatibility',
  );
  process.exit(1);
}

function parseOptions(args: string[]): CliOptions {
  const options: CliOptions = { files: [] };
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag?.startsWith('--') || value === undefined) usage();
    switch (flag) {
      case '--root':
        if (options.root !== undefined) throw new Error('--root may be supplied only once');
        options.root = value;
        break;
      case '--run-id':
        if (options.runId !== undefined) throw new Error('--run-id may be supplied only once');
        options.runId = value;
        break;
      case '--started-at':
        if (options.startedAt !== undefined) throw new Error('--started-at may be supplied only once');
        options.startedAt = value;
        break;
      case '--file':
        options.files.push(value);
        break;
      case '--manifest-json':
        if (options.manifestJson !== undefined) throw new Error('--manifest-json may be supplied only once');
        options.manifestJson = value;
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return options;
}

function assertProjectRelativeIdentity(identity: string): void {
  if (identity.length === 0 || identity.trim() !== identity) {
    throw new Error(`Source identity must be non-empty and trim-stable: ${JSON.stringify(identity)}`);
  }
  if (posix.isAbsolute(identity) || win32.isAbsolute(identity)) {
    throw new Error(`Source identity must be project-relative: ${JSON.stringify(identity)}`);
  }
}

function isContained(rootRealPath: string, sourceRealPath: string): boolean {
  const delta = relative(rootRealPath, sourceRealPath);
  return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith(`..${sep}`));
}

function resolvedIdentityKey(realPath: string): string {
  return process.platform === 'win32' ? realPath.toLowerCase() : realPath;
}

function inspectSource(rootRealPath: string, projectRoot: string, identity: string): SourceInspection {
  assertProjectRelativeIdentity(identity);
  const ioPath = resolve(projectRoot, identity);
  const realPath = realpathSync(ioPath);
  if (!isContained(rootRealPath, realPath)) {
    throw new Error(`Source resolves outside project root: ${JSON.stringify(identity)}`);
  }

  // CP-066 ordering is intentional: exact bytes -> SHA-256 -> fatal UTF-8
  // decode -> segmentation. The digest includes BOM and original line endings.
  const bytes = readFileSync(ioPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let content: string;
  try {
    content = UTF8_FATAL.decode(bytes);
  } catch {
    throw new Error(`Source is not valid UTF-8: ${JSON.stringify(identity)}`);
  }
  const segments = segmentMarkdown(content, identity);
  if (!Number.isSafeInteger(segments.length)) {
    throw new Error(`Segment count is not a safe integer: ${JSON.stringify(identity)}`);
  }
  return { identity, ioPath, realPath, sha256, segments };
}

function inspectInventory(projectRootInput: string, identities: string[]): SourceInspection[] {
  if (identities.length === 0) throw new Error('At least one approved source identity is required');
  const projectRoot = resolve(projectRootInput);
  const rootRealPath = realpathSync(projectRoot);
  const exactIdentities = new Set<string>();
  const resolvedPaths = new Map<string, string>();
  const inspections: SourceInspection[] = [];
  let aggregateSegments = 0;

  for (const identity of identities) {
    if (exactIdentities.has(identity)) {
      throw new Error(`Duplicate exact source identity: ${JSON.stringify(identity)}`);
    }
    exactIdentities.add(identity);
    const inspection = inspectSource(rootRealPath, projectRoot, identity);
    const realKey = resolvedIdentityKey(inspection.realPath);
    const prior = resolvedPaths.get(realKey);
    if (prior !== undefined) {
      throw new Error(
        `Source identities resolve to the same file: ${JSON.stringify(prior)} and ${JSON.stringify(identity)}`,
      );
    }
    resolvedPaths.set(realKey, identity);
    if (aggregateSegments > Number.MAX_SAFE_INTEGER - inspection.segments.length) {
      throw new Error('Aggregate segment count would exceed Number.MAX_SAFE_INTEGER');
    }
    aggregateSegments += inspection.segments.length;
    inspections.push(inspection);
  }
  if (aggregateSegments <= 0) throw new Error('Aggregate expected_segments must be greater than zero');
  return inspections;
}

function emitManifest(options: CliOptions): void {
  if (!options.root || !options.runId || !options.startedAt || options.files.length === 0) usage();
  if (options.manifestJson !== undefined) throw new Error('--manifest-json is not valid in preflight mode');
  const inspections = inspectInventory(options.root, options.files);
  const sourceFiles: MigrationManifestSourceFileV1[] = inspections.map(source => ({
    file_path: source.identity,
    sha256: source.sha256,
    expected_segments: source.segments.length,
  }));
  const canonical = canonicalizeMigrationManifestV1({
    version: 1,
    migration_run_id: options.runId,
    started_at: options.startedAt,
    source_kind: 'markdown_state_files',
    segmentation_contract: STATE_MIGRATION_SEGMENTATION_CONTRACT,
    source_files: sourceFiles,
  });
  process.stderr.write(`Preflight verified ${inspections.length} source file(s).\n`);
  process.stdout.write(canonical.canonical_json);
}

function buildBatchOutput(segments: MarkdownSegment[]) {
  return segments.map((segment, index) => ({
    index,
    filePath: segment.filePath,
    heading: segment.headingHierarchy.at(-1) ?? '(preamble)',
    hierarchy: segment.headingHierarchy,
    level: segment.level,
    lineRange: segment.lineRange,
    estimatedTokens: segment.estimatedTokens,
    segmentType: segment.segmentType,
    expectedContentHash: computeContentHash(segment.content),
    content: segment.content,
  }));
}

function writeBatches(inspection: SourceInspection): void {
  const output = buildBatchOutput(inspection.segments);
  const batchSize = 20;
  const numBatches = Math.ceil(output.length / batchSize);
  const sourceBasename = basename(inspection.ioPath, '.md');
  const outputDir = join(dirname(inspection.ioPath), '.migration-batches', sourceBasename);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  writeFileSync(join(outputDir, 'all-segments.json'), JSON.stringify(output, null, 2), 'utf-8');
  for (let batch = 0; batch < numBatches; batch++) {
    const start = batch * batchSize;
    const end = Math.min(start + batchSize, output.length);
    writeFileSync(
      join(outputDir, `batch-${String(batch + 1).padStart(2, '0')}.json`),
      JSON.stringify(output.slice(start, end), null, 2),
      'utf-8',
    );
  }

  console.log(`Segmented: ${inspection.ioPath}`);
  console.log(`Total non-empty segments retained: ${inspection.segments.length}`);
  console.log(`Output directory: ${outputDir}`);
  console.log('');
  console.log('By heading level:');
  const byLevel: Record<number, number> = {};
  inspection.segments.forEach(segment => {
    byLevel[segment.level] = (byLevel[segment.level] ?? 0) + 1;
  });
  Object.entries(byLevel).sort().forEach(([level, count]) => console.log(`  H${level}: ${count}`));
  console.log('');
  console.log(`Total estimated tokens: ${inspection.segments.reduce((sum, segment) => sum + segment.estimatedTokens, 0)}`);
  console.log(`\nBatch files written to: ${outputDir}`);
  console.log(`${numBatches} batch files (batch-01.json through batch-${String(numBatches).padStart(2, '0')}.json)`);
  for (let batch = 0; batch < numBatches; batch++) {
    const start = batch * batchSize;
    const end = Math.min(start + batchSize, output.length);
    const batchSegments = output.slice(start, end);
    const tokens = batchSegments.reduce((sum, segment) => sum + segment.estimatedTokens, 0);
    console.log(`  batch-${String(batch + 1).padStart(2, '0')}.json: ${end - start} segments, ~${tokens} tokens`);
  }
  console.log('\nTo migrate: task state-manager with each batch file path. State-manager reads the file and processes each segment.');
}

function materializeManifest(options: CliOptions): void {
  if (!options.root || options.files.length !== 1 || options.manifestJson === undefined) usage();
  if (options.runId !== undefined || options.startedAt !== undefined) {
    throw new Error('--run-id and --started-at are not valid in materialization mode');
  }
  let manifestJson = options.manifestJson;
  if (manifestJson === '-') {
    const bytes = readFileSync(0);
    try {
      manifestJson = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('Manifest stdin is not valid UTF-8');
    }
  }
  const canonical = parseCanonicalMigrationManifestV1Json(manifestJson);
  const targetIdentity = options.files[0];
  const declared = canonical.manifest.source_files.find(source => source.file_path === targetIdentity);
  if (!declared) {
    throw new Error(`Materialization identity is not declared by the manifest: ${JSON.stringify(targetIdentity)}`);
  }

  // Reinspect the complete approved inventory immediately before creating any
  // batch artifact. This catches source mutation, count drift, escape, or alias
  // drift anywhere in the accepted universe—not just in the selected file.
  const inspections = inspectInventory(
    options.root,
    canonical.manifest.source_files.map(source => source.file_path),
  );
  for (const inspection of inspections) {
    const expected = canonical.manifest.source_files.find(source => source.file_path === inspection.identity)!;
    if (inspection.sha256 !== expected.sha256 || inspection.segments.length !== expected.expected_segments) {
      throw new Error(`Source hash/count differs from accepted manifest: ${JSON.stringify(inspection.identity)}`);
    }
  }
  writeBatches(inspections.find(source => source.identity === targetIdentity)!);
}

function materializeLegacy(sourceIdentity: string): void {
  const ioPath = resolve(sourceIdentity);
  const bytes = readFileSync(ioPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let content: string;
  try {
    content = UTF8_FATAL.decode(bytes);
  } catch {
    throw new Error(`Source is not valid UTF-8: ${JSON.stringify(sourceIdentity)}`);
  }
  writeBatches({
    identity: sourceIdentity,
    ioPath,
    realPath: realpathSync(ioPath),
    sha256,
    segments: segmentMarkdown(content, sourceIdentity),
  });
}

const command = process.argv[2];
if (!command) usage();
if (command === 'preflight-manifest') {
  emitManifest(parseOptions(process.argv.slice(3)));
} else if (command === 'materialize-manifest') {
  materializeManifest(parseOptions(process.argv.slice(3)));
} else if (command.startsWith('--')) {
  usage();
} else {
  if (process.argv.length !== 3) usage();
  materializeLegacy(command);
}
