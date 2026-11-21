import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { PACKAGE_ROOT, privateParent, skipWithout } from '../fixtures/external-material.js';

// CP-060 acceptance reads the private parent (SPEC, staging, evidence): internal-only.
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path);
const STATE_MODEL_ROOT = PARENT.root ?? resolve(PACKAGE_ROOT, '..');
const PLAN_SHA = '358bfe53ab77c58a9cf057fe351f91947893f54441346919ccafa6b793b80a29';
const REPORT_SHA = '4ac21ee05bd08c46e01813a20ed7fe5056d15b2f967e94510f36b4b3df81737d';
const EVIDENCE_DIR = 'cp060-rev12-20260714-215646-8fb42390';

function readParent(...parts: string[]): string {
  return readFileSync(join(STATE_MODEL_ROOT, ...parts), 'utf8');
}

// Accept the canonical form and only the director-approved paired provisional
// annotation; an arbitrary suffix must not bypass version/cleanup acceptance.
const SPEC_TITLE_VERSION = /^# SPEC-SAMS v(\d+\.\d+\.\d+) — Stateful Agentic Modeling System( \(provisional: number assigned at canonical merge\))?\r?$/m;
const SPEC_FIELD_VERSION = /^\*\*Version\*\*: (\d+\.\d+\.\d+)( — provisional; number assigned at canonical merge)?\r?$/m;
function consistentSpecVersion(text: string): string | undefined {
  const title = text.match(SPEC_TITLE_VERSION), field = text.match(SPEC_FIELD_VERSION);
  if (!title || !field || title[1] !== field[1] || Boolean(title[2]) !== Boolean(field[2])) return undefined;
  return title[1];
}

describe.skipIf(noParent)('CP-060 post-success documentary and SPEC acceptance', () => {
  test('current SPEC preserves exact structured success and records active-skill cleanup', () => {
    const spec = readParent('Artifacts_Agents', 'SPEC-SAMS.md');
    const changelog = readParent('Artifacts_Agents', 'SPEC-SAMS-changelog.md');

    const titleVersion = spec.match(SPEC_TITLE_VERSION)?.[1];
    const fieldVersion = spec.match(SPEC_FIELD_VERSION)?.[1];
    expect(titleVersion).toBeTruthy();
    expect(fieldVersion).toBe(titleVersion);
    expect(consistentSpecVersion(spec)).toBe(titleVersion);

    const canonicalHeader = '# SPEC-SAMS v0.21.83 — Stateful Agentic Modeling System\n**Version**: 0.21.83\n';
    const provisionalHeader = '# SPEC-SAMS v0.21.83 — Stateful Agentic Modeling System (provisional: number assigned at canonical merge)\n**Version**: 0.21.83 — provisional; number assigned at canonical merge\n';
    expect(consistentSpecVersion(canonicalHeader)).toBe('0.21.83');
    expect(consistentSpecVersion(provisionalHeader)).toBe('0.21.83');
    expect(consistentSpecVersion(provisionalHeader.replace('number assigned at canonical merge', 'unassigned'))).toBeUndefined();
    expect(consistentSpecVersion(provisionalHeader.replace('**Version**: 0.21.83', '**Version**: 0.21.82'))).toBeUndefined();
    expect(consistentSpecVersion(provisionalHeader.replace(' — provisional; number assigned at canonical merge', ''))).toBeUndefined();

    const [major, minor, patch] = titleVersion!.split('.').map(Number);
    const atLeastCleanupThreshold = major > 0
      || (major === 0 && (minor > 21 || (minor === 21 && patch >= 64)));
    expect(atLeastCleanupThreshold).toBe(true);
    expect(changelog).toContain(`## v${titleVersion}`);
    expect(changelog).toContain('## v0.21.64');
    expect(changelog).toContain('| 0.21.64 | 2026-07-15 |');
    expect(changelog).toContain('## v0.21.63');
    expect(changelog).toContain('| 0.21.63 | 2026-07-14 |');
    expect(changelog).toContain('## v0.21.62');

    for (const text of [spec, changelog]) {
      for (const clause of [
        'production PASS',
        '138',
        '22/3/78/35',
        'PENDING',
        'APPLIED',
        PLAN_SHA,
        REPORT_SHA,
        EVIDENCE_DIR,
        'ordinary state-manager',
        'DO NOT rerun',
        'MUST NOT be rerun or rolled back',
        'hard-retired',
      ]) expect(text).toContain(clause);
      expect(text.toLowerCase()).toContain('no semantic, narrative, or profile migration');
    }
  });

  test('proposal preserves Rev1-12 history while closing the structured objective', () => {
    const proposal = readParent(
      'Artifacts_Agents',
      'proposal',
      'archived',
      'CP-060-agent-identity-migration.md',
    );
    expect(proposal).toContain('**Status**: Rev 12 — production PASS');
    expect(proposal).toContain('structured objective is complete');
    expect(proposal).toContain('post-success ordinary state evolution remains pending');
    expect(proposal).toContain('Applied to canonical SPEC v0.21.63 and archived');
    expect(proposal).toContain("outside CP-060's completed structured scope");
    expect(proposal).toContain('evidence commit `1389457`');
    expect(proposal).toContain(PLAN_SHA);
    expect(proposal).toContain(REPORT_SHA);
    expect(proposal).toContain(EVIDENCE_DIR);
    expect(proposal).toContain('Rev11 and Rev12 execution authorities are consumed');
    expect(proposal).toContain('Both CLI entrypoints and all three launchers are hard-retired');
    expect(proposal).toContain('MUST NOT be rerun or rolled back');
    expect(proposal).toContain('No semantic, narrative, or profile migration occurred');
    for (let revision = 1; revision <= 12; revision++) {
      expect(proposal).toContain(`| Rev ${revision} |`);
    }
  });

  test('current installation guidance removes one-time skill and preserves calibrated migration guidance', () => {
    const installation = readParent('sams-opencode-config', 'installation.md');
    expect(installation).toContain('skills/sams-calibrated-sqlite-migration/SKILL.md');
    expect(installation).toContain('CP-060 Rev12 completed');
    expect(installation).toContain('DO NOT rerun or roll back CP-060');
    expect(installation).toContain(PLAN_SHA);
    expect(installation).toContain(REPORT_SHA);
    expect(installation).toContain('/sams-calibrated-sqlite-migration');
    expect(installation).toContain('Mandatory restart acceptance');
    expect(installation).toContain('restart OpenCode and begin a fresh session');

    for (const path of [
      join(PACKAGE_ROOT, 'src', 'templates', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
      join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
    ]) expect(existsSync(path)).toBe(false);

    const current = installation.slice(
      installation.indexOf('## 8. CP-060'),
      installation.indexOf('## 9. Historical CP-060'),
    );
    expect(current).not.toContain('apply --stage production --live');
    expect(current).not.toContain('continuous manual sole-writer freeze');
    expect(current).not.toContain('source-integrated Full');
    expect(current).not.toContain('/sams-agent-identity-migration');
    expect(current).toContain('absent from the active registry');
    expect(current).toContain('Both CLI entrypoints');
    expect(current).toContain('reject before database or result-artifact access');
  });

  test('SPEC keeps initial state-migration invariants while separating calibrated data migration', () => {
    const spec = readParent('Artifacts_Agents', 'SPEC-SAMS.md');
    const guide = readParent('sams-opencode-config', 'initial-migration.md');
    const specMigration = spec.slice(spec.indexOf('### 9.1 Principles and Invariants'), spec.indexOf('### 9.2 Adoption States'));
    const specGate = spec.slice(spec.indexOf('#### 9.4.5 Post-Migration Verification Gate'), spec.indexOf('#### 9.4.6 State-Manager Dual Output Protocol'));
    for (const text of [specMigration, guide]) {
      for (const invariant of ['COMPLETE transfer', 'Source preservation', 'Provenance required', 'No silent deletion', 'Idempotency']) {
        expect(text).toContain(invariant);
      }
    }
    for (const check of [
      'Source manifest coverage', 'Count sanity', 'Segment continuity', 'Spot checks', 'Temporal check',
      'Embedding status', 'Model conventions and pin audit', 'Section distribution', 'Search check', 'Migration report',
    ]) expect(specGate).toContain(check);
    expect(spec).toContain('/sams-calibrated-sqlite-migration');
    expect(spec).toContain('unique or irreplaceable');
    expect(spec).toContain('regenerable');
    expect(spec).toContain('Transaction rollback protects only pre-commit failure');
    expect(spec).toContain('separately authorized, independently tested exact compensating inverse');
    expect(spec).toContain('project UUIDs where applicable');
    expect(spec).toContain('full disposable-copy rehearsal and the complete evidence checklist are the baseline');
    expect(spec).toContain('OpenCode restart and fresh session are mandatory');
  });

  test('historical read-only census artifacts remain byte-identical', () => {
    for (const [name, expectedBytes, expectedHash] of [
      ['semantic-census-failure.md', 5_764, '4892ae72e4cee14f27a75dbe9676cc546460dfed39f579fd96bd383dd81ffa9d'],
      ['semantic-census-failure-rev7.md', 10_769, '8813856c28a40faa5f3299271ae4c136fb3aee6e0732b8614ab4cb09141cec4d'],
      ['semantic-hash-census.md', 15_546, 'cda4655a930e77c6f0ac15ea56cb3c2d79b7007ab1d7cddef59bae694453b9c3'],
    ] as const) {
      const bytes = readFileSync(join(
        STATE_MODEL_ROOT,
        'Artifacts_Agents',
        'migration',
        'cp-060',
        'semantic-plan-proposed',
        name,
      ));
      expect(bytes.byteLength).toBe(expectedBytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(expectedHash);
    }
  });
});
