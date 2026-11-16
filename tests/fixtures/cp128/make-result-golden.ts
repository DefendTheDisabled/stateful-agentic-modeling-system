/**
 * CP-stm-128 A4: writes result-shapes-golden.json from the build it runs on. Run once at the base, before any CP-128
 * change (sams-3.x c4dd84d1): `bun --no-env-file tests/fixtures/cp128/make-result-golden.ts`. Never regenerate it
 * from a CP-128 build: the test exists to compare those builds with the base.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resultShapes } from '../../write/cp128-result-shapes.js';

const root = join(import.meta.dir, '..', '..', '..');
const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', 'src'], { encoding: 'utf8' }).trim();
if (dirty) throw new Error(`src has uncommitted changes; the golden must come from a committed base:\n${dirty}`);
const shapes = await resultShapes();
const out = join(import.meta.dir, 'result-shapes-golden.json');
writeFileSync(out, JSON.stringify({ generated_from: head, bun: Bun.version, shapes }, null, 2) + '\n');
console.log(`wrote ${Object.keys(shapes).length} shapes from ${head} to ${out}`);
