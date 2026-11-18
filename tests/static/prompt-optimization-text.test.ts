/**
 * CP-stm-075 T2 — current prompt contracts, discovery, provenance form and propagation.
 *
 * Durable coverage for what CP-stm-075 changed and what its trims now rely on:
 *   - the six skill descriptions, parsed through the OpenCode discovery mirror;
 *   - the three shared-skill completions (C03a), with the metadata vocabulary checked
 *     against the enum constants the write tools are built from;
 *   - the calls and homes the trimmed layers point to;
 *   - the latest-line-only header form (C14);
 *   - full-file parity, frontmatter included: eight source/staging assets and the six
 *     installer-derived deployed skills.
 * Whole skill bodies are deliberately not frozen here; the exact scoped edits were
 * verified once, at implementation, by a separate acceptance record.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import matter from 'gray-matter';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';
import { EPISTEMIC_STATUSES, SUBJECT_TYPES } from '../../src/types.js';

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const SAMS_ROOT = join(STATE_MODEL_ROOT, 'sams');
const STAGING_ROOT = join(STATE_MODEL_ROOT, 'sams-opencode-config');
// Path-derived like the other deployed-tier tests: from the canonical checkout this is the
// live deployed tier; from a linked worktree it is that worktree's own isolated tier.
const DEPLOYED_ROOT = resolve(STATE_MODEL_ROOT, '..', 'test-home', 'config', 'opencode');

const text = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');

/** Approved current descriptions (CP-stm-075 C07.1–C07.5 and C08), as decoded values. */
const SKILL_DESCRIPTIONS = {
  'sams-state-update':
    // CP-stm-131 via session 5's overlay (K05) adds "derivations"; the v2 line's source description.
    'Recognize and synthesize state-worthy understanding for persistence. Load before tasking state-manager. State-manager loads it only where its instructions name it: extracting from session history, upkeep items, derivations, working_model or guide writes.',
  'sams-schema':
    'SAMS DDL and SQL patterns. State-manager: load for `sams_sql` investigation, analysis, audit, or registry management.',
  'state-migration':
    'Ingest existing state files, bootstrap from session history, or reconcile after fallback. Load for those operations.',
  'sams-calibrated-sqlite-migration':
    'MUST load before designing, implementing, reviewing, rehearsing, or executing SAMS/SQLite data migrations, rekeys, backfills, identity corrections, repairs, or coordinated multi-database changes. Minimizes the data objective; distinguishes unique from regenerable state; calibrates backup, verification, and evidence-bound resumable execution.',
  'sams-backup-restore':
    'SAMS backup status, recovery procedures, and restores. Load when asked about these; covers metadata queries, filenames, restore prerequisites, and recovery scenarios.',
  'fallback-state-update':
    'State-manager: markdown-state protocols for confirmed `markdown_legacy`, `markdown_emergency`, or caller-explicit `explicit_dual_write`. Load after that authority is established, before markdown-state work.',
} as const;
type SkillName = keyof typeof SKILL_DESCRIPTIONS;
const SKILLS = Object.keys(SKILL_DESCRIPTIONS) as SkillName[];
const SYSTEM_LAYERS = ['base.md', 'state-update.md'] as const;

function skillPath(tier: 'source' | 'staging' | 'deployed', skill: SkillName): string {
  if (tier === 'source') return join(SAMS_ROOT, 'src', 'templates', 'skills', skill, 'SKILL.md');
  if (tier === 'staging') return join(STAGING_ROOT, 'skills', skill, 'SKILL.md');
  return join(DEPLOYED_ROOT, 'skills', skill, 'SKILL.md');
}

function layerPath(tier: 'source' | 'staging', layer: (typeof SYSTEM_LAYERS)[number]): string {
  return tier === 'source'
    ? join(SAMS_ROOT, 'src', 'prompts', 'system-instructions', layer)
    : join(STAGING_ROOT, 'system-instructions', layer);
}

describe('CP-stm-075 skill descriptions', () => {
  test('six descriptions parse to their approved values through the OpenCode discovery mirror', () => {
    for (const skill of SKILLS) {
      for (const tier of ['source', 'staging'] as const) {
        const path = skillPath(tier, skill);
        const content = readFileSync(path, 'utf8');
        // The first YAML pass must succeed on its own; the discovery path's sanitize retry
        // must not be what makes a description parse. An options object bypasses
        // gray-matter's content-keyed cache, which otherwise returns an earlier failed
        // parse of the same content without throwing.
        expect(() => matter(content, {}), path).not.toThrow();
        const discovered = parseCp060SkillForOpenCodeDiscovery(content, path);
        expect(discovered.name, path).toBe(skill);
        expect(discovered.description, path).toBe(SKILL_DESCRIPTIONS[skill]);
      }
    }
  });
});

describe('CP-stm-075 C03a shared-skill completions', () => {
  const lines = text(skillPath('source', 'sams-state-update')).split('\n');
  /** The nearest Markdown heading (levels 1–3) above line `index`. */
  const headingAbove = (index: number): string | undefined =>
    lines.slice(0, index).reverse().find(line => /^#{1,3} /u.test(line));

  test('C03a.1: the per-rating line states the useful_score domain', () => {
    const perRating = lines.filter(line => line.startsWith('Per rating: '));
    expect(perRating).toHaveLength(1);
    expect(perRating[0]).toContain('`useful_score` (0.0–1.0)');
  });

  test('C03a.2: the activation-notice rule sits with the other rated events, before the score table', () => {
    // CP-stm-078 renamed the item from "Critical" to "State-change" notices, matching Base.
    const item = lines.findIndex(line => line.startsWith('3. **State-change `<sams:activation>` notices**'));
    const modeOne = lines.findIndex(line => line.startsWith('2. **Mode 1 injected entries**'));
    const scoreTable = lines.findIndex(line => line.startsWith('| Score | When to use |'));
    expect(item).toBeGreaterThan(-1);
    expect(headingAbove(item)).toBe('## Retrieval Ratings');
    expect(lines.slice(item, item + 3).join('\n')).toBe(
      '3. **State-change `<sams:activation>` notices** — rate an entry the notice led you to\n' +
        '   retrieve or materially use, by its actual contribution; a notice you only\n' +
        '   observed, or a retrieval that did not help, receives no rating.',
    );
    expect(modeOne).toBeGreaterThan(-1);
    expect(item).toBeGreaterThan(modeOne);
    expect(scoreTable).toBeGreaterThan(item);
    expect(lines[item - 1]).toBe('');
    expect(lines[item + 3]).toBe('');
  });

  test('C03a.3: the metadata vocabulary names exactly the write-tool enum members, after the entry-type table', () => {
    const vocabulary = lines.filter(line => line.startsWith('Metadata vocabulary:'));
    expect(vocabulary).toHaveLength(1);
    const line = vocabulary[0]!;
    const at = lines.indexOf(line);
    expect(headingAbove(at)).toBe('## Stage 3: Entry-Type Reasoning');
    expect(lines[at - 2]).toMatch(/^\| `todo` \|/u);
    expect(lines[at - 1]).toBe('');
    expect(lines[at + 1]).toBe('');
    expect(lines[at + 2]).toBe('### Session-start Model and Project Status');

    const [epistemicPart, subjectPart] = line.split('`subject_type`');
    expect(epistemicPart).toContain('`epistemic_status`');
    expect(subjectPart).toBeDefined();
    const tokens = (part: string): string[] => [...part.matchAll(/`([a-z_]+)`/gu)].map(match => match[1]!);
    const epistemic = tokens(epistemicPart!).filter(token => token !== 'epistemic_status');
    const subject = tokens(subjectPart!);
    expect(new Set(epistemic).size).toBe(epistemic.length);
    expect(new Set(subject).size).toBe(subject.length);
    expect([...epistemic].sort()).toEqual([...EPISTEMIC_STATUSES].sort());
    expect([...subject].sort()).toEqual([...SUBJECT_TYPES].sort());

    // The value the line marks as default is the schema's column default.
    const ddl = readFileSync(join(SAMS_ROOT, 'src', 'core', 'schema.ts'), 'utf8');
    const schemaDefault = /epistemic_status\s+TEXT\s+NOT NULL DEFAULT '([a-z_]+)'/u.exec(ddl)?.[1];
    expect(schemaDefault).toBeDefined();
    expect(epistemicPart).toContain(`\`${schemaDefault}\` (default)`);
  });
});

describe('CP-stm-075 retained calls and homes', () => {
  test('trimmed layers keep the calls, and the homes their removed text now relies on still carry it', () => {
    const stateUpdate = text(layerPath('source', 'state-update.md'));
    const skill = text(skillPath('source', 'sams-state-update'));
    const fallback = text(skillPath('source', 'fallback-state-update'));
    const manager = text(join(SAMS_ROOT, 'src', 'templates', 'agent', 'state-manager.md'));

    // C03: the caller layer requires the contract's single home before tasking.
    expect(stateUpdate).toContain(
      '**Make sure `/sams-state-update` is loaded** before tasking state-manager; it defines the request contract.',
    );
    // CP-stm-115 U2: one tasking section states the request and the correction route.
    expect(stateUpdate).toContain('Task state-manager via the Task tool with one complete structured request');
    expect(stateUpdate).toContain('When you find a state error, ask state-manager to correct it, with your evidence.');
    // C04 as revised by CP-stm-115 S1: the caller skill keeps the correction route; the maintenance
    // boundary itself is state-manager's.
    expect(skill).toContain('### Corrections');
    expect(skill).not.toContain('### Maintenance Mode Is Not State Evolution');
    expect(manager).toContain('### Tool Selection: State Edits vs Maintenance');
    // C03: the relocated contract keeps its attribution keys, director rule and assessments.
    for (const field of ['on_behalf_of_session_id', 'on_behalf_of_actor_type', 'on_behalf_of_actor_id']) {
      expect(skill).toContain(field);
    }
    expect(skill).toContain('is the **director** id');
    expect(skill).toContain('**never** a shell variable');
    expect(skill).toContain('agent_assessments:');
    // C08/C09: the description and Purpose defer to authority the body still defines;
    // recovery still routes through /state-migration; the manager still loads fallback first.
    expect(fallback).toContain('## Assessing Your Situation');
    expect(fallback).toContain('Follow `/state-migration`');
    expect(manager).toContain('you MUST load `/fallback-state-update`');
    // C10, as revised by CP-stm-098: the maintenance rule keeps its manager home, now stating that no
    // per-operation approval prompt applies by default.
    expect(manager).toContain('runs without a per-operation approval prompt');
    expect(manager).not.toContain('human-approved per session');
  });
});

describe('CP-stm-075 C14 provenance form', () => {
  const EDIT_LINE =
    /^Edited by: [A-Z][A-Za-z]*-[A-Za-z]+ \d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?[+-]\d{2}:\d{2} — \S.*$/u;
  const CREATION_LINES: Partial<Record<SkillName, string>> = {
    'sams-calibrated-sqlite-migration': 'Author: Partner-GPT 2026-07-14T21:21:20-06:00',
  };

  test('each edited prompt keeps one latest edit line in the current form, with no placeholder', () => {
    const prompts = [
      ...SYSTEM_LAYERS.map(layer => ({ path: layerPath('source', layer), skill: undefined })),
      ...SKILLS.map(skill => ({ path: skillPath('source', skill), skill })),
    ];
    expect(prompts).toHaveLength(8);

    for (const { path, skill } of prompts) {
      const lines = text(path).split('\n');
      expect(lines.join('\n'), path).not.toMatch(/\{(?:IMPLEMENTER|IMPLEMENTED_AT|CP_ID)\}/u);
      expect(lines.filter(line => line.includes('Edited by:')), path).toHaveLength(1);

      if (skill === undefined) {
        // System layers: one HTML comment on the first line.
        expect(/^<!-- (Edited by: .+) -->$/u.exec(lines[0]!)?.[1], path).toMatch(EDIT_LINE);
        continue;
      }
      // Skills: beneath the title, after any preserved creation line, outside YAML.
      let next = lines.findIndex(line => line.startsWith('# ')) + 1;
      expect(next, path).toBeGreaterThan(0);
      const creation = CREATION_LINES[skill];
      if (creation !== undefined) {
        expect(lines[next], path).toBe(creation);
        next += 1;
      }
      expect(lines[next], path).toMatch(EDIT_LINE);
      expect(lines[next + 1], path).toBe('');
    }
  });
});

describe('CP-stm-075 propagation parity (real bytes, frontmatter included)', () => {
  test('eight edited assets are byte-identical between source and staging', () => {
    const pairs = [
      ...SYSTEM_LAYERS.map(layer => [layerPath('source', layer), layerPath('staging', layer)] as const),
      ...SKILLS.map(skill => [skillPath('source', skill), skillPath('staging', skill)] as const),
    ];
    expect(pairs).toHaveLength(8);
    for (const [source, staging] of pairs) {
      expect(readFileSync(staging).equals(readFileSync(source)), staging).toBe(true);
    }
  });

  test('six installer-derived skills are byte-identical between source and the deployed tier', () => {
    for (const skill of SKILLS) {
      const deployed = skillPath('deployed', skill);
      expect(existsSync(deployed), deployed).toBe(true);
      expect(readFileSync(deployed).equals(readFileSync(skillPath('source', skill))), deployed).toBe(true);
    }
  });
});

describe('CP-stm-085 Stage 2: one session-start model curation method, called by its handle', () => {
  const HANDLE = 'Session-start model curation';
  const METHOD_HEADING = '### Session-start model curation';
  const RETIREMENT_SENTENCE =
    "To retire a surviving entry from current automatic state-entry candidates, set both `injection_priority: 'ARCHIVE'` and `foundational: false`. Archiving alone can leave a foundational entry eligible for critical notices; retain a true pin when continued critical attention is intended. This selection fact applies beyond reminders.";
  const sourceText = (...parts: string[]): string => text(join(SAMS_ROOT, 'src', ...parts));
  const manager = sourceText('templates', 'agent', 'state-manager.md');
  const skill = sourceText('templates', 'skills', 'sams-state-update', 'SKILL.md');
  const curation = sourceText('templates', 'skills', 'sams-state-update', 'references', 'working-model-curation.md');
  const schema = sourceText('templates', 'skills', 'sams-schema', 'SKILL.md');
  const migration = sourceText('templates', 'skills', 'state-migration', 'SKILL.md');
  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

  test('the manager homes the method once, after the retirement section and before Entry Types', () => {
    const retirement = manager.indexOf('### Reminder resolution and retirement');
    const method = manager.indexOf(METHOD_HEADING);
    const entryTypes = manager.indexOf('### Entry Types');
    expect(retirement).toBeGreaterThan(-1);
    expect(count(manager, METHOD_HEADING)).toBe(1);
    expect(method).toBeGreaterThan(retirement);
    expect(entryTypes).toBeGreaterThan(method);
    // CP-stm-084's one-call retirement statement is retained, byte for byte, ahead of the method.
    expect(count(manager, RETIREMENT_SENTENCE)).toBe(1);
    expect(manager.indexOf(RETIREMENT_SENTENCE)).toBeLessThan(method);
  });

  test('callers and cues call the method by its handle instead of restating it', () => {
    for (const [name, body] of [
      ['sams-state-update skill', skill],
      ['working-model-curation reference', curation],
      ['state-migration skill', migration],
    ] as const) {
      expect(body, name).toContain(HANDLE);
    }
    expect(manager).toContain('**Session-start model upkeep**: Apply Session-start model curation');
    expect(manager).toContain('- **Model compilation**: Fragment counts are review cues, not merge commands.');
    expect(skill).toContain('### Session-start Model and Project Status');
    expect(skill).not.toContain('### Continuity Layer — Project Status Entries');
    expect(manager).not.toContain('Continuity layer refresh');
    expect(manager).not.toContain('Tier promotion/demotion');
  });

  test('retired tier-budget and content-gate descriptions are gone from the changed surfaces', () => {
    expect(skill).not.toContain('**Tier split**');
    expect(skill).not.toContain('budgeted Tier-1 priority');
    expect(manager).not.toContain('content_gate floor');
    expect(schema).not.toContain('Content gate floor 0.40 vs 0.10');
    expect(schema).not.toContain('Pre-computed short summary for Tier 1 fallback');
    expect(schema).toContain(
      'These content-gate and phase constants remain for public/legacy scoring helpers; session-start selection does not call them.',
    );
    expect(curation).not.toContain('Tier assignments reflect actual need');
    // CP-stm-084's summary writing standard stays; only the index-line field it wrongly listed is dropped.
    expect(manager).toContain('Leave out what the index line already shows (title, type, ID, age)');
    expect(manager).not.toContain('(title, type, section, ID, age)');
  });

  test('shipping prose names mechanisms, not the labels of the change that introduced it', () => {
    // Durable-text cleanup: the reading agent holds neither B7/B16, Stage 1/2 nor CP-084. Provenance lines keep their labels.
    const prose = (body: string): string => body.split('\n').filter((line) => !line.includes('Edited by:')).join('\n');
    expect(prose(manager)).not.toMatch(/\bB(?:7|16)\b|Stage[- ]?[12]\b|stage boundary|CP-084/u);
    expect(prose(skill)).not.toMatch(/\bB(?:7|16)\b/u);
    expect(prose(schema)).not.toMatch(/Stage[- ]?[12]\b|CP-084/u);
    expect(prose(text(join(STAGING_ROOT, 'installation.md')))).not.toMatch(/Stage[- ]?[12]\b/u);
    // CP-stm-109 C1: convention selection ships in every build carrying this text, so item 5 states the deployed case only.
    expect(manager).toContain('Session-start selection finds profiles by convention, so a profile needs no pin.');
    expect(manager).toContain('Unpin obsolete profiles or apply warranted ordinary retirement;');
    expect(manager).not.toContain('Leave existing profile pins until the session-start selection');
    expect(manager).toContain(
      'entry age, recent-change events and the meaningful-change test for critical notices on an entry a session was never told about do not treat it as change.',
    );
    expect(skill).toContain('do not infer a recent-change event from that.');
    expect(schema).toContain("write it as State-Manager's Summaries guidance describes");
    expect(sourceText('prompts', 'system-instructions', 'base.md')).toContain(
      'wrapped in `<sams:state>` markers \u2014 its opening line says what it holds.',
    );
  });

  test('migration check 7 is renamed and all ten checks keep their numbers', () => {
    expect(migration).not.toContain('ALWAYS_LOADED audit');
    for (const row of [
      '| 1 | **Source manifest coverage**',
      '| 2 | **Count sanity',
      '| 3 | **Segment continuity**',
      '| 4 | **Spot checks**',
      '| 5 | **Temporal check**',
      '| 6 | **Embedding status**',
      '| 7 | **Model conventions and pin audit**',
      '| 8 | **Section distribution**',
      '| 9 | **Search check**',
      '| 10 | **Migration report**',
    ]) {
      expect(migration, row).toContain(row);
    }
  });

  test('staging operator documents and unmirrored-elsewhere assets carry the same changes', () => {
    const installation = text(join(STAGING_ROOT, 'installation.md'));
    expect(installation).toContain(
      '| `injection_max_tokens` | number | `25000` | Advisory held-model/recent-changes allotment; overage disclosed |',
    );
    expect(installation).toContain(
      '| `index_token_budget` | number | `8000` | Separate firm allotment for the session-start task block and the ranked index; 0 turns both off; existing explicit values retained |',
    );
    expect(installation).not.toContain('Available-state index size limit');
    expect(text(join(STAGING_ROOT, 'initial-migration.md'))).toContain(
      'Embedding status, Model conventions and pin audit, Section distribution',
    );
    expect(sourceText('prompts', 'system-instructions', 'setup.md')).toContain(
      '| `index_token_budget` | `8000` | Separate firm rendered-token allotment for the session-start task block and the ranked index; 0 turns both off |',
    );

    const pairs = [
      [
        join(SAMS_ROOT, 'src', 'prompts', 'system-instructions', 'setup.md'),
        join(STAGING_ROOT, 'system-instructions', 'setup.md'),
      ],
      [
        join(SAMS_ROOT, 'src', 'templates', 'agent', 'state-manager.md'),
        join(STAGING_ROOT, 'agents', 'state-manager.md'),
      ],
      [
        join(SAMS_ROOT, 'src', 'templates', 'skills', 'sams-state-update', 'references', 'working-model-curation.md'),
        join(STAGING_ROOT, 'skills', 'sams-state-update', 'references', 'working-model-curation.md'),
      ],
      // CP-stm-119: the directors' skill (T3) and the new maintenance reference (T2) are mirrored byte for byte.
      [
        join(SAMS_ROOT, 'src', 'templates', 'skills', 'sams-state-update', 'SKILL.md'),
        join(STAGING_ROOT, 'skills', 'sams-state-update', 'SKILL.md'),
      ],
      [
        join(SAMS_ROOT, 'src', 'templates', 'skills', 'sams-state-update', 'references', 'maintenance.md'),
        join(STAGING_ROOT, 'skills', 'sams-state-update', 'references', 'maintenance.md'),
      ],
    ] as const;
    for (const [source, staging] of pairs) {
      expect(readFileSync(staging).equals(readFileSync(source)), staging).toBe(true);
    }
  });
});
