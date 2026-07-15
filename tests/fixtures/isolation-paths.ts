import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { assertPathInsideIsolationRoot, getCurrentIsolationRoot } from '../isolation/harness.js';

export function getTestIsolationRoot(): string {
  return getCurrentIsolationRoot();
}

export function getIsolatedFixturePath(name: string): string {
  const fixtures = assertPathInsideIsolationRoot(join(getTestIsolationRoot(), 'fixtures'));
  mkdirSync(fixtures, { recursive: true });
  return assertPathInsideIsolationRoot(join(fixtures, name));
}

export function createIsolatedTestDir(prefix: string): string {
  const fixtures = getIsolatedFixturePath('.');
  return assertPathInsideIsolationRoot(mkdtempSync(join(fixtures, prefix)));
}
