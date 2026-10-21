/**
 * CP-stm-098 — maintenance mode runs without a per-operation approval prompt.
 *
 * Sean retired the prompt on 2026-10-21 (state-model:1447). The config hook now allows the
 * `sams_sql:maintenance` key by default, so no model-visible surface may still tell an agent
 * that a human approves each maintenance edit, that the user must be present, or that headless
 * runs reject maintenance. This guard scans every canonical surface an agent reads: the
 * state-manager template, every bundled skill, every system instruction, and the plugin tool
 * definitions. Its own calibration cases prove it flags the retired wording and passes the
 * migration skill's unrelated "human-supervised maintenance".
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');

const STALE_MAINTENANCE_WORDING: readonly RegExp[] = [
  /human-approved/iu,
  /human-attended/iu,
  /user present/iu,
  // Headless rejection stated as what keeps maintenance from running unattended (not a conditional note).
  /auto-reject\w*[^.]{0,40}(?:unattended|autonomous)/iu,
  /approved maintenance/iu,
];

/** Every retired phrase found in `text`, in pattern order. */
function staleMaintenanceWording(text: string): string[] {
  return STALE_MAINTENANCE_WORDING.flatMap(pattern => {
    const match = pattern.exec(text);
    return match ? [match[0]] : [];
  });
}

function markdownFilesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFilesUnder(path);
    return name.endsWith('.md') ? [path] : [];
  });
}

const SURFACES: string[] = [
  join(SAMS_ROOT, 'src', 'templates', 'agent', 'state-manager.md'),
  ...markdownFilesUnder(join(SAMS_ROOT, 'src', 'templates', 'skills')),
  ...markdownFilesUnder(join(SAMS_ROOT, 'src', 'prompts', 'system-instructions')),
  join(SAMS_ROOT, 'src', 'plugin', 'tools.ts'),
  // read/tools.ts carries agent-facing result notes (e.g. LEGACY_COUNTERS_NOTE in sams_get_state).
  join(SAMS_ROOT, 'src', 'read', 'tools.ts'),
];

describe('CP-stm-098 maintenance wording guard', () => {
  test('calibration: the retired wording is flagged; unrelated maintenance wording is not', () => {
    // Positive cases: passages as they stood before CP-stm-098 (state-manager.md, sams-schema, state-update.md).
    expect(staleMaintenanceWording('maintenance mode is a privileged, human-approved recovery/correction path')).toEqual(['human-approved']);
    expect(staleMaintenanceWording('the state-manager-only privileged path for human-attended recovery/correction')).toEqual(['human-attended']);
    expect(staleMaintenanceWording('(request via state-manager, user present)')).toEqual(['user present']);
    expect(staleMaintenanceWording('Headless permission prompts are auto-rejected, so this is not an autonomous repair path.')).toEqual(['auto-rejected, so this is not an autonomous']);
    expect(staleMaintenanceWording('headless runs auto-reject the prompt, so it cannot fire unattended')).toEqual(['auto-reject the prompt, so it cannot fire unattended']);
    expect(staleMaintenanceWording('older running builds or approved maintenance may still change them')).toEqual(['approved maintenance']);
    // Negative cases that resemble them: the migration skill's fallback and the new wording.
    expect(staleMaintenanceWording('an existing backup/restore path, or human-supervised maintenance.')).toEqual([]);
    expect(staleMaintenanceWording('runs without a per-operation approval prompt, including in unattended runs')).toEqual([]);
    expect(staleMaintenanceWording('older running builds or sams_sql maintenance edits may still change them')).toEqual([]);
    // Accurate documentation of opt-in prompting is not stale wording.
    expect(staleMaintenanceWording('A user `ask` restores per-operation approval; under it a headless root-session prompt is auto-rejected.')).toEqual([]);
  });

  test('the surface list covers the template, skills, system instructions and tool definitions', () => {
    const names = SURFACES.map(path => relative(SAMS_ROOT, path).replace(/\\/gu, '/'));
    expect(names).toContain('src/templates/agent/state-manager.md');
    expect(names).toContain('src/templates/skills/sams-state-update/SKILL.md');
    expect(names).toContain('src/templates/skills/sams-schema/SKILL.md');
    expect(names).toContain('src/prompts/system-instructions/state-update.md');
    expect(names).toContain('src/plugin/tools.ts');
  });

  test('no agent-facing surface describes maintenance as human-approved, user-attended or headless-rejected', () => {
    const findings = SURFACES.flatMap(path => {
      const found = staleMaintenanceWording(readFileSync(path, 'utf8'));
      return found.length > 0 ? [`${relative(SAMS_ROOT, path)}: ${found.join(', ')}`] : [];
    });
    expect(findings).toEqual([]);
  });
});
