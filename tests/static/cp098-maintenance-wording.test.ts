/**
 * CP-stm-098 — maintenance mode by default runs without a per-operation approval prompt.
 *
 * Sean retired the prompt on 2026-10-21 (state-model:1447). SAMS now sets no permission rule for
 * `sams_sql:maintenance`; OpenCode v1's default allows it, and a user's own `ask` or `deny` rule
 * still prompts or refuses. The pre-CP-098 surfaces told agents otherwise: that a human approves
 * each maintenance edit, that the user must be present, and that headless runs reject maintenance.
 *
 * This is a bounded regression guard for those KNOWN retired assertions, as they stood at base
 * d75a812 (16 occurrences across the state-manager template, three skills/system instructions and
 * both tools files), so that a composition merge or a branch still carrying the old text cannot
 * silently reintroduce them. Each pattern is scoped to its retired assertion's wording; it does
 * not judge conditionality in general, and a paraphrase (for example the claim split across two
 * sentences) can escape it. New maintenance wording is checked by reading and review, not by this
 * guard. The calibration cases pin the retired forms and confusable accurate or unrelated wording.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');

const RETIRED_MAINTENANCE_ASSERTIONS: readonly RegExp[] = [
  // "human-approved recovery/correction path", "human-approved per session via `ctx.ask`", "Human-attended recovery/correction".
  /human-(?:approved|attended)\b[^.]{0,40}(?:recovery|correction|maintenance|per[- ](?:session|op)|via `?ctx\.ask)/giu,
  // "(request via state-manager, user present)", "maintenance mode is for genuine recovery/correction only, with the user present".
  /(?:maintenance|recovery|correction|state-manager)[^.]{0,80}\buser present\b/giu,
  // Headless rejection given as the reason maintenance cannot run unattended ("auto-reject the prompt, so it cannot fire unattended").
  /auto-reject\w*[^.]{0,20}\bso\b[^.]{0,40}(?:unattended|autonomous)/giu,
  // Unconditional "auto-rejected in unattended/headless runs".
  /auto-rejected in (?:unattended|headless)/giu,
  // Legacy-counter notes: "older running builds or approved maintenance may still change them".
  /approved maintenance may/giu,
];

/** Every retired assertion found in `text`, all occurrences, in pattern order. */
function retiredMaintenanceAssertions(text: string): string[] {
  return RETIRED_MAINTENANCE_ASSERTIONS.flatMap(pattern => [...text.matchAll(pattern)].map(match => match[0]));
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
  test('calibration: the retired assertions are flagged', () => {
    // Passages as they stood at d75a812 (state-manager.md, sams-schema, sams-state-update, state-update.md, tools.ts).
    expect(retiredMaintenanceAssertions('maintenance mode is a privileged, human-approved recovery/correction path')).toEqual(['human-approved recovery/correction']);
    expect(retiredMaintenanceAssertions('the state-manager-only privileged path for human-attended recovery/correction')).toEqual(['human-attended recovery/correction']);
    expect(retiredMaintenanceAssertions('requires `reason` + `write_tables`, human-approved per session via `ctx.ask`')).toEqual(['human-approved per session via `ctx.ask']);
    expect(retiredMaintenanceAssertions('(request via state-manager, user present)')).toEqual(['state-manager, user present']);
    expect(retiredMaintenanceAssertions("state-manager's `sams_sql` maintenance mode is for genuine recovery/correction only, with the user present.")).toEqual(['maintenance mode is for genuine recovery/correction only, with the user present']);
    expect(retiredMaintenanceAssertions('Headless permission prompts are auto-rejected, so this is not an autonomous repair path.')).toEqual(['auto-rejected, so this is not an autonomous']);
    expect(retiredMaintenanceAssertions('headless runs auto-reject the prompt, so it cannot fire unattended')).toEqual(['auto-reject the prompt, so it cannot fire unattended']);
    expect(retiredMaintenanceAssertions('per-op human-approved via `ctx.ask` (requires a `reason`; auto-rejected in unattended/headless runs)')).toEqual(['human-approved via `ctx.ask', 'auto-rejected in unattended']);
    expect(retiredMaintenanceAssertions('older running builds or approved maintenance may still change them')).toEqual(['approved maintenance may']);
  });

  test('calibration: confusable accurate or unrelated wording is not flagged', () => {
    // The migration skill's fallback and unrelated approval wording.
    expect(retiredMaintenanceAssertions('an existing backup/restore path, or human-supervised maintenance.')).toEqual([]);
    expect(retiredMaintenanceAssertions('Use a human-approved source inventory for migration.')).toEqual([]);
    // The new wording.
    expect(retiredMaintenanceAssertions('by default runs without a per-operation approval prompt, including in unattended runs')).toEqual([]);
    expect(retiredMaintenanceAssertions('older running builds or sams_sql maintenance edits may still change them')).toEqual([]);
    // Accurate conditional documentation of opt-in prompting.
    expect(retiredMaintenanceAssertions('A user `ask` restores per-operation approval; under it a headless root-session prompt is auto-rejected.')).toEqual([]);
    expect(retiredMaintenanceAssertions('Under an ask rule, headless runs auto-reject unattended root-session prompts.')).toEqual([]);
  });

  test('the surface list covers the template, skills, system instructions and tool definitions', () => {
    const names = SURFACES.map(path => relative(SAMS_ROOT, path).replace(/\\/gu, '/'));
    expect(names).toContain('src/templates/agent/state-manager.md');
    expect(names).toContain('src/templates/skills/sams-state-update/SKILL.md');
    expect(names).toContain('src/templates/skills/sams-schema/SKILL.md');
    expect(names).toContain('src/prompts/system-instructions/state-update.md');
    expect(names).toContain('src/plugin/tools.ts');
    expect(names).toContain('src/read/tools.ts');
  });

  test('no agent-facing surface reintroduces a retired maintenance assertion', () => {
    const findings = SURFACES.flatMap(path => {
      const found = retiredMaintenanceAssertions(readFileSync(path, 'utf8'));
      return found.length > 0 ? [`${relative(SAMS_ROOT, path)}: ${found.join(', ')}`] : [];
    });
    expect(findings).toEqual([]);
  });
});
