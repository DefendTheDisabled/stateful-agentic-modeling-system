/**
 * CP-stm-109 text candidate, package C11: request-type procedures move behind the skills that already load for
 * them; the triggers and gates stay in state-manager.md. Only the one-time pass leaves standing-limit item 3: every
 * ordinary-upkeep sentence stays (Gate 1 review F8). These pins check the kept sentences, the triggers and that each
 * moved text arrived in its skill.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const manager = readFileSync(resolve(SAMS_ROOT, 'src/templates/agent/state-manager.md'), 'utf8');
const skill = (name: string): string => readFileSync(resolve(SAMS_ROOT, 'src/templates/skills', name, 'SKILL.md'), 'utf8');

describe('CP-stm-109 C11: standing-limit upkeep stays in the prompt; only the one-time pass moves (Gate 1 F8)', () => {
  test('ordinary limit upkeep sentences survive in item 3', () => {
    expect(manager).toContain('Ordinary upkeep updates/supersedes/invalidates the affected entry only; ordinary new-limit `sams_write` starts **without skip_audn** and reads `action`.');
    expect(manager).toContain('**same limit → supersede it; distinct limit → re-write with `skip_audn: true`**');
    expect(manager).toContain('Never reword a limit to pass similarity, merge it away or unpin to make a merge succeed.');
    expect(manager).toContain('Verify publication before dependent source unpins');
    expect(manager).toContain('**decline merge suggestions for limit entries and never unpin a limit to make a merge succeed**');
  });
  test('the one-time pass procedure moved to /state-migration under the handle item 3 calls', () => {
    expect(manager).toContain('load `/state-migration` and follow its One-time convention pass');
    expect(manager).not.toContain('In the one-time pass return drafted entries unwritten');
    expect(skill('state-migration')).toContain('- **One-time convention pass.**');
    expect(skill('state-migration')).toContain('When loaded solely for the One-time convention pass, follow that subsection; the migration transfer and preflight procedures do not apply.');
    expect(skill('state-migration')).toContain('**Write that checked set with `skip_audn: true`**');
    expect(skill('state-migration')).toContain("returns the drafted limit entries unwritten; the requester arranges another agent's source check of each");
  });
});

describe('CP-stm-109 C11: request-type procedures arrive in the skills the prompt still calls', () => {
  test('explicit dual-write: the never-infer guard stays in the prompt; the order rules live in /fallback-state-update', () => {
    expect(manager).toContain('Never infer an exceptional mode from missing injection');
    expect(manager).toContain('you MUST load `/fallback-state-update`');
    expect(skill('fallback-state-update')).toContain('Write SAMS first unless explicit recovery authority declares markdown authoritative.');
    expect(skill('fallback-state-update')).toContain('Never destructively roll back a governed semantic write merely to imitate cross-backend atomicity.');
  });
  test('registry: approval gate in the prompt; lifecycle, IDs and export in /sams-schema', () => {
    expect(manager).toContain("Create an entry only after the user's approval, relayed by the director");
    expect(manager).toContain('Load `/sams-schema` for the registry');
    expect(skill('sams-schema')).toContain('**Status lifecycle:** `open` → `in_progress` → `done` / `deferred` / `transferred`.');
    expect(skill('sams-schema')).toContain('registry-export.sams-export.md');
    // review finding 2: the deleted prompt sentence required allocation within the INSERT (src/core/federation.ts createRegistryEntry)
    expect(skill('sams-schema')).toContain("VALUES ('todo', (SELECT COALESCE(MAX(type_seq), 0) + 1 FROM registry_entries WHERE entry_type = 'todo')");
    expect(skill('sams-schema')).toContain('allocate it inside the INSERT, as above, never from a separate read');
    expect(skill('sams-schema')).not.toContain('**Get next type_seq for a new TODO entry:**');
  });
  test('session extraction and migration keep their skill triggers', () => {
    expect(manager).toContain('When tasked to extract understanding from session history, load `/sams-state-update`');
    expect(manager).toContain('Use `/state-migration` for initial ingestion, bootstrap, and fallback reconciliation.');
    expect(manager).toContain('preflight-manifest');
    expect(manager).toContain('load `/sams-calibrated-sqlite-migration`');
  });
});
