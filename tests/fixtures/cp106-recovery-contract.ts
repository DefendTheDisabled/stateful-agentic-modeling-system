/** Literal pre-CP base runs reject missing capability explicitly, never by import failure. */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
export function recoveryContract(): boolean {
  const missing = ['lifecycle/embedding-recovery-runtime.ts', 'lifecycle/embedding-recovery.ts',
    'lifecycle/embedding-drains.ts', 'lifecycle/vector-currency.ts', 'embedding/vector-space.ts']
    .filter(path => !existsSync(resolve(import.meta.dir, '../../src', path)));
  test('CP106 recovery module feature contract (not an import-error control)', () => { expect(missing).toEqual([]); });
  return missing.length === 0;
}
