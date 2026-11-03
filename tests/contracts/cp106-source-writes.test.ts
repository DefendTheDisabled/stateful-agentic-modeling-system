import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const replacesSource = (text: string) => /\b(?:INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\s+["`\[]?(?:state_entries|project_files|session_message_embeddings)\b/i.test(text);
test('U3 S4 row 3: source-table REPLACE contract has discriminating controls and scans shipped SQL', () => {
  for (const table of ['state_entries', 'project_files', 'session_message_embeddings']) {
    expect(replacesSource(`INSERT OR REPLACE INTO ${table}(id) VALUES (?)`)).toBe(true);
    expect(replacesSource(`REPLACE INTO "${table}"(id) VALUES (?)`)).toBe(true);
    expect(replacesSource(`INSERT INTO ${table}(id) VALUES (?) ON CONFLICT(id) DO UPDATE SET id=excluded.id`)).toBe(false);
  }
  expect(replacesSource('INSERT OR REPLACE INTO vector_attribution VALUES (?)')).toBe(false);
  const violations: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') && replacesSource(readFileSync(path, 'utf8'))) violations.push(path);
    }
  };
  walk(join(import.meta.dir, '../../src'));
  expect(violations).toEqual([]);
});
