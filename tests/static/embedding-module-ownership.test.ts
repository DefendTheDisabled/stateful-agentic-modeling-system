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
import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, 'src');
const NODE_MODULES = join(PACKAGE_ROOT, 'node_modules');

/** The exact module specifiers whose ownership CP-062's privacy contract rests on. */
const GOVERNED_SPECIFIERS = ['@huggingface/transformers', 'onnxruntime-node', 'onnxruntime-common'] as const;

/**
 * The ONLY SAMS source file permitted to resolve a governed specifier. Any other
 * importer creates a second resolution path and invalidates the exclusivity
 * proof, so it fails closed here rather than at runtime.
 */
const ALLOWED_IMPORTER = join('src', 'write', 'embedding.ts');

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

/** Extract every module specifier actually resolved by this code. */
function importedSpecifiers(source: string): string[] {
  const code = codeOnly(source);
  const found: string[] = [];
  const patterns = [
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) found.push(match[1]!);
  }
  return found;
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
      if (specifiers.some(specifier => (GOVERNED_SPECIFIERS as readonly string[]).includes(specifier))) {
        importers.push(relative(PACKAGE_ROOT, file));
      }
    }
    // An unknown owner blocks current-realm release (§12.5 item 1).
    expect(importers).toEqual([ALLOWED_IMPORTER]);
  });

  test('the census discriminates a real import from a prose mention', () => {
    // Calibrate the instrument: a positive and a confusable negative must
    // produce opposite results. `embedding.ts` genuinely contains both.
    expect(importedSpecifiers("const m = await import('onnxruntime-node');"))
      .toContain('onnxruntime-node');
    expect(importedSpecifiers('// onnxruntime-node 1.24+ EP availability by platform'))
      .not.toContain('onnxruntime-node');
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
