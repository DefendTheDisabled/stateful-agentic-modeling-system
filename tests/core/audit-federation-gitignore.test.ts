/**
 * Design audit SAMS-08 (federation half): the workspace's `.sams/` folder holds project names, paths and notices, so
 * SAMS puts a `*` rule file in it, as it does in `.state/`. It never overwrites one that is there, and a rule file it
 * cannot write does not stop the federation opening.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openFederation } from '../../src/core/federation.js';
import * as constants from '../../src/constants.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const RULE = '# Created by SAMS. This folder holds SAMS\'s cross-project registry and its backups; keep all of it out of Git.\n*\n';

test('SAMS-08: a new workspace .sams folder gets a * .gitignore; an existing one without it gets one when opened', () => {
  const root = createIsolatedTestDir('audit-sams08-new');
  openFederation(root).close();
  expect(readFileSync(join(root, '.sams', '.gitignore'), 'utf8')).toBe(RULE);
  expect((constants as Record<string, unknown>).FEDERATION_DIR_GITIGNORE).toBe(RULE);

  const older = createIsolatedTestDir('audit-sams08-older');
  mkdirSync(join(older, '.sams'));
  openFederation(older).close();
  expect(readFileSync(join(older, '.sams', '.gitignore'), 'utf8')).toBe(RULE);
});

test('SAMS-08: an existing .sams/.gitignore is never overwritten, and one SAMS cannot write does not stop the open', () => {
  const root = createIsolatedTestDir('audit-sams08-own');
  mkdirSync(join(root, '.sams'));
  writeFileSync(join(root, '.sams', '.gitignore'), 'my own rule\n');
  openFederation(root).close();
  expect(readFileSync(join(root, '.sams', '.gitignore'), 'utf8')).toBe('my own rule\n');

  const blocked = createIsolatedTestDir('audit-sams08-blocked');
  mkdirSync(join(blocked, '.sams', '.gitignore'), { recursive: true });
  const db = openFederation(blocked);
  try { expect(db.query('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 0 }); } finally { db.close(); }
  expect(statSync(join(blocked, '.sams', '.gitignore')).isDirectory()).toBe(true);
  expect(existsSync(join(blocked, '.sams', 'federation.db'))).toBe(true);
});
