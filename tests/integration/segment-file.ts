/**
 * Segmentation Script — splits a markdown file into heading-based segments
 * and outputs a JSON file for batch migration.
 *
 * Usage:
 *   bun run tests/integration/segment-file.ts <source-file> [output-json]
 *
 * Output: JSON array of segments with content, heading hierarchy, line ranges.
 * Default output: <source-file>.segments.json
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, basename, dirname, join } from 'node:path';
import { segmentMarkdown } from '../../src/migration/migrator.js';

const sourceFile = process.argv[2];
if (!sourceFile) {
  console.error('Usage: bun run tests/integration/segment-file.ts <source-file> [output-json]');
  process.exit(1);
}

const resolvedSource = resolve(sourceFile);
const content = readFileSync(resolvedSource, 'utf-8');
const segments = segmentMarkdown(content, resolvedSource);

// Filter out tiny segments (< 30 chars)
const meaningful = segments.filter(s => s.content.trim().length >= 30);

// Build output with batch-friendly structure
const output = meaningful.map((seg, i) => ({
  index: i,
  heading: seg.headingHierarchy[seg.headingHierarchy.length - 1] || '(preamble)',
  hierarchy: seg.headingHierarchy,
  level: seg.level,
  lineRange: seg.lineRange,
  estimatedTokens: seg.estimatedTokens,
  segmentType: seg.segmentType,
  content: seg.content,
}));

// Write JSON
const outputPath = process.argv[3] || join(dirname(resolvedSource), `${basename(resolvedSource, '.md')}.segments.json`);
writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf-8');

// Summary
console.log(`Segmented: ${resolvedSource}`);
console.log(`Total segments: ${segments.length} (${meaningful.length} meaningful, ${segments.length - meaningful.length} too small)`);
console.log(`Output: ${outputPath}`);
console.log('');
console.log('By heading level:');
const byLevel: Record<number, number> = {};
meaningful.forEach(s => { byLevel[s.level] = (byLevel[s.level] || 0) + 1; });
Object.entries(byLevel).sort().forEach(([l, c]) => console.log(`  H${l}: ${c}`));
console.log('');
console.log(`Total estimated tokens: ${meaningful.reduce((sum, s) => sum + s.estimatedTokens, 0)}`);

// Print batch plan (20 segments per batch)
const BATCH_SIZE = 20;
const batches = Math.ceil(meaningful.length / BATCH_SIZE);
console.log(`\nBatch plan: ${batches} batches of ~${BATCH_SIZE} segments each`);
for (let b = 0; b < batches; b++) {
  const start = b * BATCH_SIZE;
  const end = Math.min(start + BATCH_SIZE, meaningful.length);
  const batchSegs = meaningful.slice(start, end);
  const tokens = batchSegs.reduce((sum, s) => sum + s.estimatedTokens, 0);
  console.log(`  Batch ${b + 1}: segments ${start}-${end - 1} (${end - start} segs, ~${tokens} tokens)`);
}
