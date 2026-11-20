import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { PACKAGE_ROOT, privateParent, skipWithout } from '../fixtures/external-material.js';

/**
 * CP-068 T-11 — propagation-manifest parity and the three-rule acceptance assertions.
 *
 * Scope note (CP-068 SS11): this file carries the parts of T-11 that are runnable at step 8.
 * The SPEC-version and changelog-row assertions belong to step 9 and stay in
 * `agent-identity-instructions.test.ts`, because they pin work C-21 has not done yet.
 *
 * Rev 12 specified a token blocklist returning zero matches. That cannot express the
 * objective: it misses `Associate-Opus` inside a role-derivation table while flagging
 * `partner-opus` inside a legitimate `e.g.`. The objective is stale MATERIAL, not stale
 * spelling, so acceptance is three precedence-ordered rules (CP-068 SS3).
 */

// Source is this package. Staging is the private parent's mirror (SAMS_TEST_PRIVATE_PARENT):
// without it, staging comparisons are skipped (and reported) and source checks still run.
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path, 'staging-mirror comparisons');
const PARENT_ROOT = PARENT.root ?? resolve(PACKAGE_ROOT, '..');
const STAGING_ROOT = join(PARENT_ROOT, 'sams-opencode-config');

function read(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

/** CP-068 compares managed bodies; its manager description has a separate check below. */
function body(content: string): string {
  const match = /^---\n[\s\S]*?\n---\n/u.exec(content);
  return match ? content.slice(match[0].length) : content;
}

/** The `description:` value from a file's frontmatter. `body()` discards this region, so
 *  nothing else in this file can observe the caller-facing description (CP-stm-074 C5d). */
function frontmatterDescription(path: string): string {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/u.exec(read(path));
  if (!frontmatter) throw new Error(`no frontmatter block in ${path}`);
  const line = frontmatter[1]!.split('\n').find(candidate => candidate.startsWith('description:'));
  if (line === undefined) throw new Error(`no description field in ${path}`);
  return line.slice('description:'.length).trim();
}

const SKILLS = ['sams-state-update', 'sams-schema', 'state-migration', 'sams-calibrated-sqlite-migration'] as const;

interface Asset {
  name: string;
  source?: string;
  staging?: string;
}

/** The source and staging part of the C-18 manifest. The native delivery checks are in P5.
 *  CP-stm-074 appends the working-model curation reference last because the tests below
 *  index `ASSETS[1..5]` by position. It has no frontmatter. */
const ASSETS: Asset[] = [
  {
    name: 'base.md',
    source: join(PACKAGE_ROOT, 'src', 'prompts', 'system-instructions', 'base.md'),
    staging: join(STAGING_ROOT, 'system-instructions', 'base.md'),
  },
  {
    name: 'state-update.md',
    source: join(PACKAGE_ROOT, 'src', 'prompts', 'system-instructions', 'state-update.md'),
    staging: join(STAGING_ROOT, 'system-instructions', 'state-update.md'),
  },
  {
    name: 'state-manager.md',
    source: join(PACKAGE_ROOT, 'src', 'templates', 'agent', 'state-manager.md'),
    // NOTE the plural `agents/`. There is no `sams-opencode-config/agent/` (singular);
    // writing to the singular path silently creates a file nothing loads.
    staging: join(STAGING_ROOT, 'agents', 'state-manager.md'),
  },
  ...SKILLS.map(skill => ({
    name: `/${skill}`,
    source: join(PACKAGE_ROOT, 'src', 'templates', 'skills', skill, 'SKILL.md'),
    staging: join(STAGING_ROOT, 'skills', skill, 'SKILL.md'),
  })),
  {
    name: 'sams-state-update/references/working-model-curation.md',
    source: join(
      PACKAGE_ROOT, 'src', 'templates', 'skills',
      'sams-state-update', 'references', 'working-model-curation.md',
    ),
    staging: join(
      STAGING_ROOT, 'skills',
      'sams-state-update', 'references', 'working-model-curation.md',
    ),
  },
];

const GENERIC_BODIES = ASSETS.map(asset => ({ name: asset.name, content: read(asset.source!) }));

describe('CP-068 T-11 propagation manifest parity', () => {
  test('CP-stm-079 T-B6: both source/staging runtime layers omit the runtime-addressed sentences', () => {
    for (const asset of ASSETS.slice(0, 2)) {
      expect(read(asset.source!)).not.toContain('Emit this normal');
      if (noParent) continue;
      expect(read(asset.staging!)).not.toContain('Emit this normal');
      expect(readFileSync(asset.source!).equals(readFileSync(asset.staging!))).toBe(true);
    }
  });

  test('each C-18 asset exists in source and staging', () => {
    for (const asset of ASSETS) {
      expect(existsSync(asset.source!)).toBe(true);
      if (!noParent) expect(existsSync(asset.staging!)).toBe(true);
    }

    // Harness-owned Partner prompts are not SAMS-managed assets.
    expect(existsSync(join(PACKAGE_ROOT, 'src', 'templates', 'agent', 'partner-opus.md'))).toBe(false);
    if (noParent) return;
    expect(existsSync(join(STAGING_ROOT, 'agents', 'partner-opus.md'))).toBe(false);

    // The singular staging path must not exist -- a file written there loads nowhere.
    expect(existsSync(join(STAGING_ROOT, 'agent'))).toBe(false);
  });

  test.skipIf(noParent)('managed bodies below frontmatter are identical in source and staging', () => {
    for (const asset of ASSETS) {
      const sourceBody = body(read(asset.source!));
      expect({ asset: asset.name, match: body(read(asset.staging!)) === sourceBody }).toEqual({
        asset: asset.name,
        match: true,
      });
    }
  });

  /** CP-stm-074 C5d: the body parity above cannot see the caller-facing description. */
  test('C5d: the manager description carries the approved value at source and staging', () => {
    const manager = ASSETS[2]!;
    expect(manager.name).toBe('state-manager.md');

    const sourceDescription = frontmatterDescription(manager.source!);
    expect(sourceDescription).toBe(
      'SAMS state management agent. Executes governed writes and curates affected state '
      + "within the request's scope unless the caller narrows that work. Reports reasoning, "
      + 'uncertainty, and results.',
    );
    if (noParent) return;
    expect({ path: manager.staging!, description: frontmatterDescription(manager.staging!) }).toEqual({
      path: manager.staging!,
      description: sourceDescription,
    });
  });

  /** The tests below address assets by position (`ASSETS[1..5]`). Pinning the order makes an
   *  accidental insertion fail here, where the cause is named, rather than silently
   *  re-pointing an unrelated assertion at the wrong file. */
  test('the manifest carries eight assets in the order the positional assertions assume', () => {
    expect(ASSETS.map(asset => asset.name)).toEqual([
      'base.md',
      'state-update.md',
      'state-manager.md',
      '/sams-state-update',
      '/sams-schema',
      '/state-migration',
      '/sams-calibrated-sqlite-migration',
      'sams-state-update/references/working-model-curation.md',
    ]);
  });
});

describe('CP-068 T-11 three-rule acceptance', () => {
  test('rule 1: the retired role value is absent from all eight generic bodies, examples included', () => {
    for (const { name, content } of GENERIC_BODIES) {
      expect({ asset: name, occurrences: content.split('principal-partner').length - 1 }).toEqual({
        asset: name,
        occurrences: 0,
      });
    }
  });

  test.skipIf(noParent)('rule 1 extends to every staging copy, not just source', () => {
    for (const asset of ASSETS) {
      const path = asset.staging!;
      expect({ path, occurrences: read(path).split('principal-partner').length - 1 }).toEqual({
        path,
        occurrences: 0,
      });
    }
  });

  test('stale constructs are absent: CP-060 fence blocks, both derivation tables, state-updater, lowercase slug', () => {
    for (const { name, content } of GENERIC_BODIES) {
      for (const stale of [
        'No-Rerun Boundary',
        'CP-060 completed and retired',
        'CP-060 historical runtime fence',
        'Historical CP-060 Evidence',
        'Worked Lesson',
        '**Role derivation**',
        'Historical-only mapping',
        'state-updater',
        'lowercase slug',
        '### Partner-GPT fresh',
      ]) {
        expect({ asset: name, stale, present: content.includes(stale) }).toEqual({
          asset: name,
          stale,
          present: false,
        });
      }
    }
  });

  test('rule 2: marked agent-ID examples are permitted and must survive', () => {
    const samsStateUpdate = read(ASSETS[3]!.source!);
    const samsSchema = read(ASSETS[4]!.source!);

    // These are agent IDENTIFIERS illustrating a field's shape -- not a roster, not a role
    // vocabulary. Rule 1 still binds: none of them carries the retired role value.
    expect(samsStateUpdate).toContain("'associate-opus'");
    expect(samsSchema).toContain("'partner-opus'");
    expect(samsSchema).toContain("'partner-gpt'");
    // CP-stm-075 C03 single-homes the caller request contract, with its attribution
    // example, in the shared skill; the State-update layer now points there.
    expect(samsStateUpdate).toContain('on_behalf_of_actor_id: "Principal-Opus"');
  });

  test('rule 3: situated provenance is permitted -- attribution lines survive and do not fail rule 1', () => {
    // Every generic body carries situated provenance: a creation `Author:` line or its
    // `Edited by:` line, in the current `<agent> <timestamp>` form. CP-stm-075 C14 keeps
    // only the latest edit line in each prompt it edits, so the historical CP-060 lines this
    // rule once counted are gone from those prompts by design. Provenance naming any CP is
    // still permitted, never a rule-1 failure: rule 1 is scoped to the retired ROLE VALUE.
    const ATTRIBUTION_FORM =
      /(?:Edited by|Author): [A-Z][A-Za-z]*-[A-Za-z]+ \d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?[+-]\d{2}:\d{2}/u;
    for (const { name, content } of GENERIC_BODIES) {
      const attributionLines = content.split('\n').filter(line => /Edited by:|^Author:/u.test(line));
      expect(attributionLines.length, `${name} carries situated provenance`).toBeGreaterThan(0);
      for (const line of attributionLines) {
        expect(line, `${name}: ${line}`).toMatch(ATTRIBUTION_FORM);
        expect(line).not.toContain('principal-partner');
      }
    }

  });
});

describe('CP-068 T-11 single-home presence guards', () => {
  test('a deletion has not removed the sole remaining home of a fact another surface needs', () => {
    const stateUpdate = read(ASSETS[1]!.source!);
    const manager = read(ASSETS[2]!.source!);
    const samsStateUpdate = read(ASSETS[3]!.source!);
    const samsSchema = read(ASSETS[4]!.source!);
    const stateMigration = read(ASSETS[5]!.source!);

    // The calibrated skill is named where the skill choice is actually made.
    expect(manager).toContain('/sams-calibrated-sqlite-migration');
    expect(manager).toContain('Use `/state-migration` for initial ingestion, bootstrap, and fallback reconciliation.');

    // All three attribution fields survive in their ONLY generic home. C-19 deleted the
    // Partner-local examples; CP-stm-075 C03 then single-homed the caller request contract
    // in the shared skill, and the State-update layer requires that skill before tasking.
    for (const field of ['on_behalf_of_session_id', 'on_behalf_of_actor_type', 'on_behalf_of_actor_id']) {
      expect(samsStateUpdate).toContain(field);
    }
    expect(stateUpdate).toContain(
      '**Make sure `/sams-state-update` is loaded** before tasking state-manager; it defines the request contract.',
    );
    expect(stateUpdate).toContain('your director attribution (your session ID, framework role, and agent identity)');

    // Single home of the storage-normalisation fact -- what licenses change 23 omitting it
    // from ten parameter schemas.
    expect(manager).toContain('The plugin translates the actor type to storage enum (`agent`) before INSERT.');

    // Sole documented statement of what the bounded CHECK admits, plus its nullability.
    expect(samsSchema).toContain(
      '`principal`, `partner`, `associate`, `assistant`, `state-manager`, `acf-explorer` (nullable)',
    );

    // The approved caller line, verbatim.
    expect(samsStateUpdate).toContain('agent_role: "<role your framework assigns to the assessed agent>"');

    // /state-migration's routing and verification statements, which carry the protection
    // point that change 17's generalization no longer states in full.
    expect(stateMigration).toContain('must load `/sams-calibrated-sqlite-migration` and obtain fresh authority');
    expect(stateMigration).toContain('Inventory every relevant structured row');
    expect(stateMigration).toContain('all-nine-field protected structured preimages');
  });
});

describe('CP-068 SS16 internal exact-text corpus', () => {
  test.skipIf(noParent)('the CP carries its own bytes: 23 changes, 24 operation pairs, 26 CURRENT fences', () => {
    const cp = read(join(
      PARENT_ROOT,
      'Artifacts_Agents',
      'proposal',
      'archived',
      'CP-068-partner-role-normalization.md',
    ));
    const sectionIndex = cp.indexOf('## 16. Exact Prompt/Skill Text — Normative');
    expect(sectionIndex).toBeGreaterThan(-1);
    const section = cp.slice(sectionIndex);

    expect((section.match(/^### \d+ · /gmu) ?? []).length).toBe(23);
    expect((section.match(/^PROPOSED/gmu) ?? []).length).toBe(24);
    expect((section.match(/^CURRENT/gmu) ?? []).length).toBe(26);

    // The approved caller line appears verbatim inside the CP itself, so the document
    // remains executable and auditable with no external file.
    expect(section).toContain('agent_role: "<role your framework assigns to the assessed agent>"');
  });
});
