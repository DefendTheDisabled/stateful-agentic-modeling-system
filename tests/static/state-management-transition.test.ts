import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8').replace(/\r\n/gu, '\n');

const paths = {
  base: 'src/prompts/system-instructions/base.md',
  stateUpdateLayer: 'src/prompts/system-instructions/state-update.md',
  setup: 'src/prompts/system-instructions/setup.md',
  onboarding: 'src/prompts/system-instructions/onboarding.md',
  manager: 'src/templates/agent/state-manager.md',
  stateUpdate: 'src/templates/skills/sams-state-update/SKILL.md',
  fallback: 'src/templates/skills/fallback-state-update/SKILL.md',
  migration: 'src/templates/skills/state-migration/SKILL.md',
  compaction: 'src/templates/plugin/acf-compaction.ts',
} as const;

describe('CP-061 canonical state-management transition contract', () => {
  test('directors decide while state-manager executes and alone writes markdown', () => {
    const manager = read(paths.manager);
    expect(manager).toContain('Directors decide what understanding should be persisted');
    expect(manager).toContain('normal state manager and executor');
    expect(manager).toContain('sole markdown-state writer');
    expect(manager).toContain('not the sole cognitive authority');

    for (const mode of ['sams_only', 'markdown_legacy', 'markdown_emergency', 'explicit_dual_write']) {
      expect(manager).toContain(mode);
    }
    expect(manager).toContain('natural-language task vocabulary');
    expect(manager).toMatch(/never infer an exceptional mode/iu);
    expect(manager).toContain('SAMS first unless explicit recovery authority declares markdown authoritative');
    expect(manager).toContain('Report both results independently');
    expect(manager).toContain('Never destructively roll back a governed semantic write');

    const renderedManagerLayers = `${read(paths.base)}\n${read(paths.stateUpdateLayer)}`;
    expect(renderedManagerLayers).toContain('If you are not state-manager');
    expect(renderedManagerLayers).toContain('State-manager executes governed writes');
    expect(renderedManagerLayers).toContain('If you are state-manager, execute the governed operations directly; never task yourself');
    expect(renderedManagerLayers.match(/Every instruction below to task state-manager applies only to non-state-manager agents/gu)).toHaveLength(2);
    expect(renderedManagerLayers).not.toContain('Do not write state entries directly — task state-manager');
  });

  test('system layers and onboarding state exact lifecycle and fresh-state boundaries truthfully', () => {
    expect(read(paths.base)).toContain("only when runtime has dynamically verified exact `migration_status='adopted'`");
    expect(read(paths.stateUpdateLayer)).toContain("only when runtime has dynamically verified exact `migration_status='adopted'`");

    const setup = read(paths.setup);
    expect(setup).not.toContain('SAMS is installed and active');
    expect(setup).toContain('does not establish project adoption');

    const onboarding = read(paths.onboarding);
    expect(onboarding).toContain('Absence of one markdown file does not prove the project is fresh');
    expect(onboarding).toContain('session history');
    expect(onboarding).toContain('State Transition Hold');
    expect(onboarding).toContain('all ten verification checks');
    expect(onboarding).toContain('restart-verified');
    expect(onboarding).toContain('Do not create markdown state for an explicitly fresh project');
    expect(onboarding).toContain('Federation and opt-out choices');
    expect(onboarding).toContain('Offer opt-out explicitly');

    const migration = read(paths.migration);
    expect(migration).toContain('Do not perform ordinary project task work or ordinary state reads/writes');
    expect(migration).toContain('Only the designated state-manager closeout and designated fresh validation session are authorized');
    expect(migration).toContain('enabled-and-eligible Mode 2');
    expect(migration).toContain('critical notification');
    expect(migration).toContain('no Mode 1/Mode 2/critical payload');
    expect(migration).toContain('tasks parallel');
  });

  test('fallback preserves core mechanics and adds governed sole-writer safety', () => {
    const fallback = read(paths.fallback);
    for (const preserved of [
      'APPEND-ONLY Sections',
      'EVOLVING Sections',
      'PRUNABLE Sections',
      'information-dense, not verbose',
      'What to Preserve vs. Prune',
      'Git Commit Mandate',
      'Timestamps',
      'Archiving Protocol',
      'NEVER use on state files',
    ]) expect(fallback).toContain(preserved);

    for (const added of [
      'Missing SAMS injection alone is not fallback authority',
      'State-manager is the sole markdown-state writer',
      'Narrative Continuity',
      'Archive Integrity',
      'Concurrent Drift and Long Operations',
      'Evidence Freshness and Reconciliation',
      'Exact Result Contract',
    ]) expect(fallback).toContain(added);
    for (const mode of ['`markdown_legacy`', '`markdown_emergency`', '`explicit_dual_write`']) {
      expect(fallback).toContain(mode);
    }
    expect(fallback).toContain('ask rather than guess');
  });

  test('active canonical instructions contain no ambient updater or state_source authority', () => {
    const active = [
      paths.manager,
      paths.stateUpdate,
      paths.fallback,
      paths.migration,
      paths.setup,
      paths.onboarding,
    ].map(read).join('\n');
    expect(active).not.toMatch(/task State-Updater|via state-updater|state-updater\. Commit/iu);
    expect(active).not.toMatch(/state_source\s*=\s*['"]sams['"]/iu);
    expect(active).not.toContain('/sams-agent-identity-migration');
  });

  test('compaction continuations route through state-manager without creating markdown', () => {
    const compaction = read(paths.compaction);
    expect(compaction).toContain('using markdown_legacy. Do not edit markdown state directly');
    expect(compaction).toContain('Preserve work continuity without choosing a state backend here');
    expect(compaction).toContain('otherwise make no persistent state write');
    expect(compaction).toContain('FRESH-PERSPECTIVE agent');
  });
});
