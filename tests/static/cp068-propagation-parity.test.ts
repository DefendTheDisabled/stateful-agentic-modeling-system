import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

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

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const DEPLOYED_ROOT = resolve(STATE_MODEL_ROOT, '..', 'test-home', 'config', 'opencode');

function read(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

/** Parity compares bodies BELOW the frontmatter block (CP-068 C-18): `installTemplates`
 *  preserves agent frontmatter, so the deployed `state-manager.md` `model:` line MAY differ
 *  by design, and whole-file equality would report that intentional difference as drift. */
function body(content: string): string {
  const match = /^---\n[\s\S]*?\n---\n/u.exec(content);
  return match ? content.slice(match[0].length) : content;
}

const SKILLS = ['sams-state-update', 'sams-schema', 'state-migration', 'sams-calibrated-sqlite-migration'] as const;

interface Asset {
  name: string;
  source?: string;
  staging?: string;
  deployed?: string;
}

/** The C-18 manifest is PER-ASSET, not uniform. `base.md` and `state-update.md` have no
 *  deployed and no ACF copy; the four skills have no ACF mirror; the Partner prompts are
 *  deployed-only and are not installer-managed. ACF mirrors are inert and regenerate after
 *  release (SS12.1 step 7), so they are deliberately not asserted here. */
const ASSETS: Asset[] = [
  {
    name: 'base.md',
    source: join(STATE_MODEL_ROOT, 'sams', 'src', 'prompts', 'system-instructions', 'base.md'),
    staging: join(STATE_MODEL_ROOT, 'sams-opencode-config', 'system-instructions', 'base.md'),
  },
  {
    name: 'state-update.md',
    source: join(STATE_MODEL_ROOT, 'sams', 'src', 'prompts', 'system-instructions', 'state-update.md'),
    staging: join(STATE_MODEL_ROOT, 'sams-opencode-config', 'system-instructions', 'state-update.md'),
  },
  {
    name: 'state-manager.md',
    source: join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'agent', 'state-manager.md'),
    // NOTE the plural `agents/`. There is no `sams-opencode-config/agent/` (singular);
    // writing to the singular path silently creates a file nothing loads.
    staging: join(STATE_MODEL_ROOT, 'sams-opencode-config', 'agents', 'state-manager.md'),
    deployed: join(DEPLOYED_ROOT, 'agent', 'state-manager.md'),
  },
  ...SKILLS.map(skill => ({
    name: `/${skill}`,
    source: join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', skill, 'SKILL.md'),
    staging: join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', skill, 'SKILL.md'),
    deployed: join(DEPLOYED_ROOT, 'skills', skill, 'SKILL.md'),
  })),
];

const PARTNER_PROMPTS = [
  join(DEPLOYED_ROOT, 'agent', 'partner-opus.md'),
  join(DEPLOYED_ROOT, 'agent', 'partner-gpt.md'),
];

const GENERIC_BODIES = ASSETS.map(asset => ({ name: asset.name, content: read(asset.source!) }));

describe('CP-068 T-11 propagation manifest parity', () => {
  test('each asset exists at exactly the locations its C-18 row lists, and nowhere else', () => {
    for (const asset of ASSETS) {
      expect(existsSync(asset.source!)).toBe(true);
      expect(existsSync(asset.staging!)).toBe(true);
      expect(existsSync(asset.deployed ?? '')).toBe(asset.deployed !== undefined);
    }

    // base.md and state-update.md have NO deployed copy -- the runtime loads source directly.
    expect(existsSync(join(DEPLOYED_ROOT, 'system-instructions', 'base.md'))).toBe(false);
    expect(existsSync(join(DEPLOYED_ROOT, 'system-instructions', 'state-update.md'))).toBe(false);

    // Partner prompts are deployed-only: no source and no staging copy exists.
    for (const path of PARTNER_PROMPTS) expect(existsSync(path)).toBe(true);
    expect(existsSync(join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'agent', 'partner-opus.md'))).toBe(false);
    expect(existsSync(join(STATE_MODEL_ROOT, 'sams-opencode-config', 'agents', 'partner-opus.md'))).toBe(false);

    // The singular staging path must not exist -- a file written there loads nowhere.
    expect(existsSync(join(STATE_MODEL_ROOT, 'sams-opencode-config', 'agent'))).toBe(false);
  });

  test('bodies below frontmatter are identical across every location the manifest lists', () => {
    for (const asset of ASSETS) {
      const sourceBody = body(read(asset.source!));
      expect({ asset: asset.name, match: body(read(asset.staging!)) === sourceBody }).toEqual({
        asset: asset.name,
        match: true,
      });
      if (asset.deployed) {
        expect({ asset: asset.name, match: body(read(asset.deployed)) === sourceBody }).toEqual({
          asset: asset.name,
          match: true,
        });
      }
    }

    // The frontmatter field installTemplates preserves rather than flattens. Source and deployed
    // agree here -- the shipped recommended default is what is currently deployed -- but they MAY
    // diverge whenever a user sets a local model, which is the point of preserving it. The
    // preservation mechanism is covered in tests/plugin/installer.test.ts against a synthetic
    // value, so it does not depend on these two staying equal or staying different.
    expect(read(ASSETS[2]!.source!)).toContain('model: openai/gpt-5.6-terra');
    expect(read(ASSETS[2]!.deployed!)).toContain('model: openai/gpt-5.6-terra');
  });
});

describe('CP-068 T-11 three-rule acceptance', () => {
  test('rule 1: the retired role value is absent from all seven generic bodies, examples included', () => {
    for (const { name, content } of GENERIC_BODIES) {
      expect({ asset: name, occurrences: content.split('principal-partner').length - 1 }).toEqual({
        asset: name,
        occurrences: 0,
      });
    }
  });

  test('rule 1 extends to every propagated copy, not just source', () => {
    for (const asset of ASSETS) {
      for (const path of [asset.staging!, asset.deployed].filter(Boolean) as string[]) {
        expect({ path, occurrences: read(path).split('principal-partner').length - 1 }).toEqual({
          path,
          occurrences: 0,
        });
      }
    }
    for (const path of PARTNER_PROMPTS) {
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
    const stateUpdate = read(ASSETS[1]!.source!);
    const samsStateUpdate = read(ASSETS[3]!.source!);
    const samsSchema = read(ASSETS[4]!.source!);

    // These are agent IDENTIFIERS illustrating a field's shape -- not a roster, not a role
    // vocabulary. Rule 1 still binds: none of them carries the retired role value.
    expect(samsStateUpdate).toContain("'associate-opus'");
    expect(samsSchema).toContain("'partner-opus'");
    expect(samsSchema).toContain("'partner-gpt'");
    expect(stateUpdate).toContain('Principal-Opus');
  });

  test('rule 3: situated provenance is permitted -- attribution lines survive and do not fail rule 1', () => {
    // Every generic body still carries `Edited by:` provenance naming CP-060. That is
    // permitted situated provenance, and CP-068 SS5 requires it be preserved. A naive
    // `CP-060` blocklist would fail here, which is precisely why rule 1 is scoped to the
    // retired ROLE VALUE and the stale assertions target fence headings and paragraphs.
    let attributionCarryingCp060 = 0;
    for (const { content } of GENERIC_BODIES) {
      const attributionLines = content
        .split('\n')
        .filter(line => /Edited by:|^Author:/u.test(line) && line.includes('CP-060'));
      attributionCarryingCp060 += attributionLines.length;
    }
    expect(attributionCarryingCp060).toBeGreaterThan(0);

    // Partner prompts name their own agent in prose by design (rule 3), and after C-19
    // carry no `on_behalf_of_actor_type` line at all.
    for (const path of PARTNER_PROMPTS) {
      const content = read(path);
      expect(content).not.toContain('on_behalf_of_actor_type');
      expect(content).toContain('attribution in the state-manager payload.');
      expect(content).toMatch(/Partner-(?:Opus|GPT)/u);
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

    // All three attribution fields survive in the ONLY generic home, now that C-19 has
    // deleted the Partner-local examples.
    for (const field of ['on_behalf_of_session_id', 'on_behalf_of_actor_type', 'on_behalf_of_actor_id']) {
      expect(stateUpdate).toContain(field);
    }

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
  test('the CP carries its own bytes: 23 changes, 24 operation pairs, 26 CURRENT fences', () => {
    const cp = read(join(
      STATE_MODEL_ROOT,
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
