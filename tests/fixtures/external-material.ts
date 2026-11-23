/**
 * Material some tests need that does not ship with SAMS.
 *
 * `bun run test` works from a plain clone of this repository with Git and Bun.
 * A few tests also need something outside it: material from the SAMS authors'
 * private workspace (the parent repository with the specification and the
 * staging copy of the shipped prompts and skills), an OpenCode checkout, an
 * earlier SAMS build used as an oracle, or PowerShell 7. Those tests run when
 * it is present; otherwise they skip and print why. They never fail, or pass
 * vacuously, because it is absent.
 *
 * - `SAMS_TEST_PRIVATE_PARENT`: the private parent repository. When it is not
 *   set, the folder that contains this package is used if it is that repository.
 * - `SAMS_TEST_OPENCODE_CORE`: an OpenCode checkout with its dependencies
 *   installed (it contains `packages/core`).
 * - `SAMS_TEST_SAMS_CONTROL`: a clean checkout of an earlier SAMS build, with
 *   its dependencies installed, used as an oracle; each test checks its commit.
 * - PowerShell 7: `pwsh` on PATH.
 * - `SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE` (Linux): a folder holding a CPU-only llama.cpp b11811 Linux build
 *   (`llama-server` and its libraries); some CP-121 tests also use the file-capability fixtures in the
 *   `a2-fixtures` folder beside it.
 * - `SAMS_TEST_COMPILED_OPENCODE` (Linux): a compiled OpenCode host executable.
 *
 * The test supervisor forwards these variables (tests/isolation/harness.ts). A
 * variable that is set but names the wrong folder is an error, not a skip.
 */
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const PRIVATE_PARENT_ENV = 'SAMS_TEST_PRIVATE_PARENT';
export const OPENCODE_CORE_ENV = 'SAMS_TEST_OPENCODE_CORE';
export const SAMS_CONTROL_ENV = 'SAMS_TEST_SAMS_CONTROL';

/** The SAMS package root (the folder holding package.json). */
export const PACKAGE_ROOT = resolve(import.meta.dir, '..', '..');

export interface Material {
  /** Absolute path (a folder, or for a tool its executable) when present, else null. */
  readonly root: string | null;
  /** Why the material is absent; empty when present. */
  readonly reason: string;
}

const isDirectory = (path: string) => existsSync(path) && statSync(path).isDirectory();
const PARENT_MARKERS = [join('Artifacts_Agents', 'SPEC-SAMS.md'), 'sams-opencode-config'];
const looksLikeParent = (root: string) => PARENT_MARKERS.every(marker => existsSync(join(root, marker)));

function supplied(name: string, environment: NodeJS.ProcessEnv): string | null {
  const value = environment[name]?.trim();
  if (!value) return null;
  if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path: ${value}`);
  return resolve(value);
}

export function privateParent(environment: NodeJS.ProcessEnv = process.env): Material {
  const explicit = supplied(PRIVATE_PARENT_ENV, environment);
  if (explicit) {
    if (!looksLikeParent(explicit)) {
      throw new Error(`${PRIVATE_PARENT_ENV} does not name the private SAMS parent repository `
        + `(expected ${PARENT_MARKERS.join(' and ')}): ${explicit}`);
    }
    return { root: explicit, reason: '' };
  }
  const enclosing = resolve(PACKAGE_ROOT, '..');
  if (looksLikeParent(enclosing)) return { root: enclosing, reason: '' };
  return {
    root: null,
    reason: `needs the private SAMS parent repository (set ${PRIVATE_PARENT_ENV}); it does not ship with SAMS`,
  };
}

/**
 * A path inside the private parent repository, for measurement arms and oracles that read or write its evidence only
 * when a marker or reference file exists there. Without the parent it is a path under this package that never
 * exists, so those existence checks stay false without looking outside the package.
 */
export function privateParentPath(...segments: string[]): string {
  return join(privateParent().root ?? join(PACKAGE_ROOT, '.absent-private-parent'), ...segments);
}

export function opencodeCore(environment: NodeJS.ProcessEnv = process.env): Material {
  const explicit = supplied(OPENCODE_CORE_ENV, environment);
  if (!explicit) {
    return { root: null, reason: `needs an OpenCode checkout with installed dependencies (set ${OPENCODE_CORE_ENV})` };
  }
  if (!isDirectory(join(explicit, 'packages', 'core'))) {
    throw new Error(`${OPENCODE_CORE_ENV} does not name an OpenCode checkout (no packages/core): ${explicit}`);
  }
  return { root: explicit, reason: '' };
}

export function samsControl(environment: NodeJS.ProcessEnv = process.env): Material {
  const explicit = supplied(SAMS_CONTROL_ENV, environment);
  if (!explicit) {
    return { root: null, reason: `needs a checkout of the earlier SAMS build used as the oracle (set ${SAMS_CONTROL_ENV})` };
  }
  if (!isDirectory(join(explicit, 'src')) || !existsSync(join(explicit, 'package.json'))) {
    throw new Error(`${SAMS_CONTROL_ENV} does not name a SAMS checkout (no src/ and package.json): ${explicit}`);
  }
  return { root: explicit, reason: '' };
}

export const LINUX_CPU_BUNDLE_ENV = 'SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE';
export const COMPILED_OPENCODE_ENV = 'SAMS_TEST_COMPILED_OPENCODE';

/** A CPU-only llama.cpp b11811 Linux build (the folder holding `llama-server`), for the CP-121 real-bundle tests. */
export function linuxCpuBundle(environment: NodeJS.ProcessEnv = process.env): Material {
  const explicit = supplied(LINUX_CPU_BUNDLE_ENV, environment);
  if (!explicit) return { root: null, reason: `needs a CPU-only llama.cpp b11811 Linux build (set ${LINUX_CPU_BUNDLE_ENV})` };
  if (!existsSync(join(explicit, 'llama-server'))) {
    throw new Error(`${LINUX_CPU_BUNDLE_ENV} does not name a llama.cpp build (no llama-server): ${explicit}`);
  }
  return { root: explicit, reason: '' };
}

/** A compiled OpenCode host executable, for the CP-121 test of the shim under the host's Bun mode. */
export function compiledOpencode(environment: NodeJS.ProcessEnv = process.env): Material {
  const explicit = supplied(COMPILED_OPENCODE_ENV, environment);
  if (!explicit) return { root: null, reason: `needs a compiled OpenCode host executable (set ${COMPILED_OPENCODE_ENV})` };
  if (!existsSync(explicit) || statSync(explicit).isDirectory()) {
    throw new Error(`${COMPILED_OPENCODE_ENV} does not name an executable file: ${explicit}`);
  }
  return { root: explicit, reason: '' };
}

/** PowerShell 7 from PATH (Windows PowerShell 5.1 is not a substitute for these scripts). */
export function powerShell7(): Material {
  const found = Bun.which('pwsh');
  return found ? { root: found, reason: '' } : { root: null, reason: 'needs PowerShell 7 (pwsh) on PATH' };
}

const reported = new Set<string>();

/**
 * True when the tests that need `material` must skip. Prints the reason once
 * per file, so a skip is never silent. Use with `describe.skipIf` / `test.skipIf`.
 */
export function skipWithout(material: Material, testFile: string, what = 'internal-only tests'): boolean {
  if (material.root) return false;
  const file = relative(PACKAGE_ROOT, testFile).replaceAll('\\', '/');
  const key = `${file}\u0000${material.reason}`;
  if (!reported.has(key)) {
    reported.add(key);
    console.warn(`[SAMS internal-only] ${file}: ${what} skipped: ${material.reason}`);
  }
  return true;
}

/** The root of material that a caller has already checked is present. */
export function rootOf(material: Material): string {
  if (!material.root) throw new Error(`internal-only material is absent: ${material.reason}`);
  return material.root;
}
