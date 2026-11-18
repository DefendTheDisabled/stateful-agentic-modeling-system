import { Database } from 'bun:sqlite';
import { watchStatements } from '../../core/slow-statement.js';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Context } from '@sams/opencode-v2';
import type { Activation } from './activation.js';
import * as prompts from './compaction-prompts.js';

// R8: copied selection from v1 acf-compaction.ts. The native inputs are the request
// agent, the current checkout root (not canonical), and activation-local readiness.
function hasLegacyStateFiles(root: string): boolean {
  return ['project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md']
    .some(file => existsSync(join(root, file)));
}

function resolveCompactionProjectRoot(directory?: string, worktree?: string): string | undefined {
  const roots = [directory, worktree].filter((root): root is string => typeof root === 'string' && root.length > 0 && root !== '/');
  return roots.find(root => hasLegacyStateFiles(root) || existsSync(join(root, '.state', 'sams.db')) || existsSync(join(root, 'sams.json')));
}

type MigrationStatusProbe = { kind: 'absent-db' } | { kind: 'unreadable' } | { kind: 'status'; value: string | null };

/** v1's read-only, sidecar-free lifecycle probe; never read legacy state contents. */
function readMigrationStatusReadonly(root: string): MigrationStatusProbe {
  const dbPath = join(root, '.state', 'sams.db');
  if (!existsSync(dbPath)) return { kind: 'absent-db' };
  let db: Database | undefined;
  try {
    if (existsSync(`${dbPath}-journal`)) return { kind: 'unreadable' };
    const walExists = existsSync(`${dbPath}-wal`), shmExists = existsSync(`${dbPath}-shm`);
    if (walExists && !shmExists) return { kind: 'unreadable' };
    if (walExists) db = watchStatements(new Database(dbPath, { readonly: true, create: false }), 'opencode-v2-compaction');
    else {
      const image = readFileSync(dbPath);
      if (image.length < 20 || image.toString('utf8', 0, 16) !== 'SQLite format 3\u0000'
        || (image[18] !== 1 && image[18] !== 2) || (image[19] !== 1 && image[19] !== 2)) return { kind: 'unreadable' };
      image[18] = 1; image[19] = 1; // in-memory copy only, as v1
      db = Database.deserialize(image);
    }
    db.exec('PRAGMA query_only = ON');
    const row = db.query<{ value: string }, []>(`SELECT value FROM project_meta WHERE key = 'migration_status'`).get();
    return { kind: 'status', value: row?.value ?? null };
  } catch { return { kind: 'unreadable' }; }
  finally { try { db?.close(); } catch { /* fail closed */ } }
}

export function selectCompactionPrompt(directory: string | undefined, worktree: string | undefined,
  agent: string | undefined, isReady: (root: string) => boolean): string | undefined {
  const root = resolveCompactionProjectRoot(directory, worktree);
  if (!root) return; // v1's broad applicability gate: leave native defaults untouched
  if (agent === 'associate-fresh') return prompts.FRESH_PERSPECTIVE_COMPACTION_PROMPT;
  const legacy = hasLegacyStateFiles(root), probe = readMigrationStatusReadonly(root);
  if (probe.kind === 'absent-db') return legacy ? prompts.STANDARD_ACF_COMPACTION_PROMPT : prompts.NEUTRAL_ACF_COMPACTION_PROMPT;
  if (probe.kind === 'unreadable') return legacy ? prompts.DIAGNOSTIC_ACF_COMPACTION_PROMPT : prompts.NEUTRAL_ACF_COMPACTION_PROMPT;
  if (probe.value === 'adopted') return isReady(root) ? prompts.SAMS_ACF_COMPACTION_PROMPT : prompts.NEUTRAL_ACF_COMPACTION_PROMPT;
  if (probe.value === 'not_started' || probe.value === 'in_progress' || probe.value === 'verified') {
    return legacy ? prompts.STANDARD_ACF_COMPACTION_PROMPT : prompts.NEUTRAL_ACF_COMPACTION_PROMPT;
  }
  return legacy ? prompts.DIAGNOSTIC_ACF_COMPACTION_PROMPT : prompts.NEUTRAL_ACF_COMPACTION_PROMPT;
}

/** K1 owns variant delivery/acceptance. No result override, tail, capture parser or resumption injection. */
export async function registerCompaction(context: Context, activation: Activation): Promise<void> {
  const registration = await context.session.hook('compaction', event => {
    try {
      if (!activation.admitting || !event.summary) return; // provider-native compaction has no summary
      const instruction = selectCompactionPrompt(context.location.directory, context.location.project.directory, event.agent,
        root => resolve(root) === resolve(context.location.directory) && activation.ready);
      if (instruction === undefined) return;
      event.summary = { kind: event.summary.kind, instruction, accept: 'text' }; // commissioned v1 text acceptance; no nudge
    } catch (error) {
      try { activation.record('compaction-selection-failed', { error: String(error) }); } catch { /* diagnostic only */ }
    }
  });
  activation.register(() => { void registration.dispose().catch(error => {
    try { activation.record('compaction-dispose-failed', { owner: activation.owner, error: String(error) }); } catch { /* nonfatal */ }
  }); });
}
