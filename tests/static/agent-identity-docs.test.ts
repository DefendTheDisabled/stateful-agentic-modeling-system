import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  compileCp060DocumentaryContractManifest,
  verifyCp060DocumentaryContract,
} from '../../src/migration/agent-identity.js';

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const DEPLOYED_CONFIG_ROOT = resolve(
  process.env.XDG_CONFIG_HOME ?? 'C:\\ai-work\\DTD\\test-home\\config',
  'opencode',
);

function verifiedManifest() {
  const manifest = compileCp060DocumentaryContractManifest({
    stateModelRoot: STATE_MODEL_ROOT,
    deployedConfigRoot: DEPLOYED_CONFIG_ROOT,
  });
  return { manifest, observations: verifyCp060DocumentaryContract(manifest.value) };
}

describe('CP-060 documentary and SPEC acceptance', () => {
  test('production manifest verifies docs, installer, SPEC, and changelog without caller labels', () => {
    const { manifest, observations } = verifiedManifest();
    const documentaryRoles = new Set(['installer', 'documentation', 'specification', 'changelog']);
    const expected = manifest.value.files.filter(file => documentaryRoles.has(file.role));
    const observedPaths = new Set(observations.map(observation => observation.path.toLowerCase()));
    expect(expected.every(file => observedPaths.has(file.path.toLowerCase()))).toBe(true);
    expect(manifest.value.installer_mappings.map(mapping => mapping.id)).toEqual([
      'identity-skill',
      'state-migration-skill',
      'schema-skill',
      'state-update-skill',
      'state-manager-prompt',
    ]);
  });

  test('canonical SPEC and changelog are exactly advanced to v0.21.57', () => {
    verifiedManifest();
    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');
    const changelog = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'), 'utf8');
    expect(spec.startsWith('# SPEC-SAMS v0.21.57 — Stateful Agentic Modeling System')).toBe(true);
    expect(spec).toContain('**Version**: 0.21.57');
    expect(spec).toContain('cp060-deterministic-migration-runner');
    expect(spec).toContain('no general direct-write authority');
    expect(changelog).toContain('## v0.21.57');
    expect(changelog).toContain('No schema change');
    expect(changelog).toContain('CP-061 Gate A documentary reconciliation');
    expect(changelog).toContain('no CP-061 implementation dependency');
    expect(changelog).toContain("Corrects migration invariants and adoption verification to COMPLETE transfer, all ten checks, and `migration_status='adopted'`.");
    for (const text of [spec, changelog]) {
      expect(text).toContain('The protected structured baseline includes every pre-existing exact `partner-opus` and exact `partner-gpt` `session_agents` row, each bound by all nine stored fields.');
      expect(text).toContain('Partner-GPT fresh means no inherited Principal-Partner or Partner-Opus profile/history and no CP-060 action; legitimate later Partner-GPT `session_agents` assessments remain protected evidence.');
    }
  });

  test('SPEC and initial-migration guide use the five invariants, ten checks, and direct adopted completion', () => {
    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');
    const guide = readFileSync(join(STATE_MODEL_ROOT, 'sams-opencode-config', 'initial-migration.md'), 'utf8');
    const specMigration = spec.slice(spec.indexOf('### 9.1 Principles and Invariants'), spec.indexOf('### 9.2 Adoption States'));
    const specGate = spec.slice(spec.indexOf('#### 9.4.5 Post-Migration Verification Gate'), spec.indexOf('#### 9.4.6 State-Manager Dual Output Protocol'));
    const specSkill = spec.slice(spec.indexOf('### 9.8 /state-migration Skill Requirements'), spec.indexOf('### 9.9 Database Backup and Recovery'));
    for (const text of [specMigration, guide]) {
      for (const invariant of ['COMPLETE transfer', 'Source preservation', 'Provenance required', 'No silent deletion', 'Idempotency']) {
        expect(text).toContain(invariant);
      }
    }
    const checks = [
      'Source manifest coverage', 'Count sanity', 'Segment continuity', 'Spot checks', 'Temporal check',
      'Embedding status', 'ALWAYS_LOADED audit', 'Section distribution', 'Search check', 'Migration report',
    ];
    for (const text of [specGate, specSkill, guide]) {
      for (const check of checks) expect(text).toContain(check);
      expect(text).toContain("migration_status='adopted'");
      expect(text).not.toContain("advances to `'verified'`");
      expect(text).not.toContain('Six-check procedure');
      expect(text).not.toContain('Six checks');
    }
  });

  test('production documentary verifier rejects stale six-check and verified-completion wording', () => {
    const compiled = verifiedManifest().manifest;
    const cases = [
      {
        surface: 'initial_migration_documentation' as const,
        stale: 'Six checks',
        message: 'stale-six-checks',
      },
      {
        surface: 'canonical_specification' as const,
        stale: "migration status to `'verified'`",
        message: 'stale-verified-status',
      },
    ];
    for (const item of cases) {
      const manifest = structuredClone(compiled.value);
      const file = manifest.files.find(candidate => candidate.surface_key === item.surface)!;
      const root = mkdtempSync(join(tmpdir(), 'cp060-stale-document-'));
      try {
        const path = join(root, basename(file.path));
        writeFileSync(path, `${readFileSync(file.path, 'utf8')}\n${item.stale}\n`);
        file.path = path;
        expect(() => verifyCp060DocumentaryContract(manifest)).toThrow(item.message);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test('CP-060 checkpoint records implementation evidence without claiming production', () => {
    const proposal = readFileSync(
      join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'proposal', 'pending', 'CP-060-agent-identity-migration.md'),
      'utf8',
    );
    expect(proposal).toContain('**Status**: Rev 6');
    expect(proposal).toContain('nested SAMS `ad5ffeb`');
    expect(proposal).toContain('nested SAMS `597c644`');
    expect(proposal).toContain('snapshot-derived all-nine-field protected baselines');
    expect(proposal).toContain('Gate-A CP-061 Rev8 documentary reconciliation committed separately at `ee87ba8`');
    expect(proposal).toContain('no structured/semantic production plans, production rehearsal, production DB access, or production execution performed');
  });
});
