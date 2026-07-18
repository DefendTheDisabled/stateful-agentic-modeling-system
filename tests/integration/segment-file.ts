/**
 * Segmentation Script — splits a markdown file into heading-based segments
 * and outputs a JSON file for batch migration.
 *
 * Usage:
 *   bun run tests/integration/segment-file.ts <source-file>
 *
 * Output: JSON arrays with content, heading hierarchy, line ranges, and hashes.
 * Default outputs: .migration-batches/<source-basename>/all-segments.json
 * plus .migration-batches/<source-basename>/batch-NN.json files beside the source.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, basename, dirname, join } from 'node:path';
import { segmentMarkdown } from '../../src/migration/migrator.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';

const sourceFile = process.argv[2];
if (!sourceFile) {
  console.error('Usage: bun run tests/integration/segment-file.ts <source-file>');
  process.exit(1);
}

const resolvedSource = resolve(sourceFile);
const content = readFileSync(resolvedSource, 'utf-8');
const segments = segmentMarkdown(content, sourceFile);

// Build output with batch-friendly structure
const output = segments.map((seg, i) => ({
  index: i,
  filePath: seg.filePath,
  heading: seg.headingHierarchy[seg.headingHierarchy.length - 1] || '(preamble)',
  hierarchy: seg.headingHierarchy,
  level: seg.level,
  lineRange: seg.lineRange,
  estimatedTokens: seg.estimatedTokens,
  segmentType: seg.segmentType,
  expectedContentHash: computeContentHash(seg.content),
  content: seg.content,
}));

// Write individual batch files to per-file subdirectory
// Fix: uses source filename as subdirectory to prevent overwrite when
// segmenting multiple files from the same project directory.
const BATCH_SIZE = 20;
const numBatches = Math.ceil(output.length / BATCH_SIZE);
const sourceBasename = basename(resolvedSource, '.md');
const outputDir = join(dirname(resolvedSource), '.migration-batches', sourceBasename);
if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

// Also write the full segments file for reference
const fullOutputPath = join(outputDir, 'all-segments.json');
writeFileSync(fullOutputPath, JSON.stringify(output, null, 2), 'utf-8');

// Write each batch as its own file
for (let b = 0; b < numBatches; b++) {
  const start = b * BATCH_SIZE;
  const end = Math.min(start + BATCH_SIZE, output.length);
  const batchSegs = output.slice(start, end);
  const batchPath = join(outputDir, `batch-${String(b + 1).padStart(2, '0')}.json`);
  writeFileSync(batchPath, JSON.stringify(batchSegs, null, 2), 'utf-8');
}

// Summary
console.log(`Segmented: ${resolvedSource}`);
console.log(`Total non-empty segments retained: ${segments.length}`);
console.log(`Output directory: ${outputDir}`);
console.log('');
console.log('By heading level:');
const byLevel: Record<number, number> = {};
segments.forEach(s => { byLevel[s.level] = (byLevel[s.level] || 0) + 1; });
Object.entries(byLevel).sort().forEach(([l, c]) => console.log(`  H${l}: ${c}`));
console.log('');
console.log(`Total estimated tokens: ${segments.reduce((sum, s) => sum + s.estimatedTokens, 0)}`);

console.log(`\nBatch files written to: ${outputDir}`);
console.log(`${numBatches} batch files (batch-01.json through batch-${String(numBatches).padStart(2, '0')}.json)`);
for (let b = 0; b < numBatches; b++) {
  const start = b * BATCH_SIZE;
  const end = Math.min(start + BATCH_SIZE, output.length);
  const batchSegs = output.slice(start, end);
  const tokens = batchSegs.reduce((sum, s) => sum + s.estimatedTokens, 0);
  console.log(`  batch-${String(b + 1).padStart(2, '0')}.json: ${end - start} segments, ~${tokens} tokens`);
}
console.log(`\nTo migrate: task state-manager with each batch file path. State-manager reads the file and processes each segment.`);
