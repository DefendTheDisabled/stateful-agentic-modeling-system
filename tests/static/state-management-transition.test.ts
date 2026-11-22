import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { privateParent, privateParentPath, skipWithout } from '../fixtures/external-material.js';

const ROOT = resolve(import.meta.dir, '../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8').replace(/\r\n/gu, '\n');
// The CP-061 traceability record lists the SAMS authors' own projects, so it lives in the private parent.
const noTraceability = skipWithout(privateParent(), import.meta.path, 'CP-061 traceability-record checks');

const paths = {
  base: 'src/prompts/system-instructions/base.md',
  stateUpdateLayer: 'src/prompts/system-instructions/state-update.md',
  setup: 'src/prompts/system-instructions/setup.md',
  onboarding: 'src/prompts/system-instructions/onboarding.md',
  manager: 'src/templates/agent/state-manager.md',
  stateUpdate: 'src/templates/skills/sams-state-update/SKILL.md',
  fallback: 'src/templates/skills/fallback-state-update/SKILL.md',
  schema: 'src/templates/skills/sams-schema/SKILL.md',
  migration: 'src/templates/skills/state-migration/SKILL.md',
  compaction: 'src/host/v2/compaction-prompts.ts',
  pluginSystemInstructions: 'src/plugin/system-instructions.ts',
  replacementContract: 'tests/fixtures/cp061-state-manager-replacement-contract.json',
  replacementWitness: 'tests/fixtures/state-manager-replacement-witness.ts',
} as const;

describe('CP-061 canonical state-management transition contract', () => {
  test('shipped source does not reintroduce retired SAMS/ICM boundaries', () => {
    const retired = /<sams:retrieved>|\bdo_not_extract\b|protected from all ICM|do not target with ICM tools|ICM-protected|\bICM(?:'s)?[- ]consolidat(?:ion|es?|ed|ing)\b/i;
    expect(retired.test('ICM-protected <sams:retrieved>')).toBe(true);
    expect(retired.test('SAMS sends state as message text.')).toBe(false);
    // This is a shipped-source tripwire, not a scan of archived or deployed DTD tiers.
    expect(readdirSync(resolve(ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter(path => /\.(?:md|ts)$/.test(path)
      && retired.test(read(`src/${path}`)))).toEqual([]);
  });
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
    // CP-stm-109 C11: the explicit_dual_write order contract lives in /fallback-state-update, which the mandate below loads first.
    expect(read(paths.fallback)).toContain('SAMS first unless explicit recovery authority declares markdown authoritative');
    expect(read(paths.fallback)).toContain('Report both results independently');
    expect(read(paths.fallback)).toContain('Never destructively roll back a governed semantic write');
    const fallbackMandate = 'After authority establishes `markdown_legacy`, `markdown_emergency`, or `explicit_dual_write`, and before any markdown preflight, access, or persistence, you MUST load `/fallback-state-update`.';
    expect(manager).toContain(fallbackMandate);
    expect(manager.indexOf(fallbackMandate)).toBeGreaterThan(manager.indexOf('Use exactly this natural-language task vocabulary'));
    expect(manager).not.toContain('For `explicit_dual_write`, preflight SAMS health');
    expect(read(paths.fallback)).toContain('For `explicit_dual_write`, preflight SAMS health');

    // CP-stm-115 C12: state-manager now receives Base only; the callers receive Base + State-update.
    // The role guard opens Base and covers every caller instruction after it; the layer says the
    // caller does not write directly, and the guard says state-manager executes and never self-tasks.
    const renderedCallerLayers = `${read(paths.base)}\n${read(paths.stateUpdateLayer)}`;
    expect(read(paths.base)).toContain('state-manager executes the corresponding operations directly and never self-tasks.');
    expect(read(paths.stateUpdateLayer)).toContain('they do not write to SAMS directly. State-manager is the normal manager/executor and executes governed writes itself.');
    expect(renderedCallerLayers).not.toContain('If you are state-manager, execute the governed operations directly');
    // CP-stm-075 C02: the role guard is single-homed in Base, which the composer places
    // before the State-update layer, so every State-update instruction still follows it.
    // CP-stm-115 review R1: the guard also states the writer rule, so Base-only agents keep it.
    expect(renderedCallerLayers.match(/Only state-manager writes SAMS state\. Instructions below to task it apply to other agents/gu)).toHaveLength(1);
    expect(read(paths.base)).toContain('Only state-manager writes SAMS state. Instructions below to task it apply to other agents');
    expect(renderedCallerLayers).not.toContain('Do not write state entries directly — task state-manager');
  });

  test('system layers do not address the runtime; onboarding keeps lifecycle and fresh-state boundaries', () => {
    expect(read(paths.base)).not.toContain('Emit this normal');
    expect(read(paths.stateUpdateLayer)).not.toContain('Emit this normal');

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
    expect(fallback).toContain('Apply changes through the available, authorized file-editing capability; never use Git checkout or restore as the writer.');
    expect(fallback).not.toContain('mcp_edit');
  });

  test('historical replacement-capability gate remains exact without governing user-accepted retirement', () => {
    const manager = read(paths.manager);
    const fallback = read(paths.fallback);
    const stateUpdate = read(paths.stateUpdate);
    const schema = read(paths.schema);
    const witness = read(paths.replacementWitness);
    const contract = JSON.parse(read(paths.replacementContract)) as {
      schemaVersion: number;
      assurance: string;
      gateVerdict: string;
      productionBehaviorChanged: boolean;
      modelInLoop: boolean;
      testOnly: boolean;
      blockers: Array<{ id: string; status: 'VERIFIED_FIX' | 'OPEN_BLOCKER'; source: string; finding: string; evidence: string[] }>;
      scenarios: Array<{ id: string; executor: string; mode: string | null }>;
      authority: {
        stateUpdaterMustRemainDiscoverableUntilBehavioralProof: boolean;
        runtimeAllowedModes: string[];
        unknownModeRejectedBeforeBaselines: boolean;
      };
      contractIndependence: {
        oracleForbiddenInputs: string[];
        durableScenarioReceiptSource: string;
      };
      preflightContract: {
        requiredBeforeState: string;
        noSyntheticStateIfMissing: boolean;
        orderedSideBinding: string;
        typedBaselines: Record<string, string[]>;
        negativeProbeRule: string;
      };
      observationContract: {
        capturedAfterEveryScenario: boolean;
        oracle: { pure: boolean; consumesWitnessResult: boolean; witnessComparisonRequired: boolean };
      };
      markdownInvariants: { namedFiles: string[]; optionalExactSubsetsExercised: boolean };
      agentPerformanceDualOutput: {
        backendCount: number;
        representationCount: number;
        narrative: { type: string; section: string };
        structured: {
          stateManagerCanonicalSelect: string;
          stateManagerExactSelectAccepted: boolean;
          schemaCanonicalSelect: string;
          schemaCanonicalInsert: string;
          schemaExactSelectAccepted: boolean;
          schemaExactInsertAccepted: boolean;
          schemaTransportNormalization: 'none';
          sourceControls: boolean;
          canonicalQueryIncludesLimitOne: boolean;
        };
        markdownPaths: string[];
      };
      durableHashing: { algorithm: string; parentAuditRecomputes: boolean };
      verifiedAuditFindings: Array<{ id: string }>;
    };

    // Source defects are corrected without changing the model-in-loop behavioral gate.
    expect(manager).toContain('before any markdown preflight, access, or persistence, you MUST load `/fallback-state-update`');
    expect(fallback).toContain('available, authorized file-editing capability');
    expect(fallback).not.toContain('mcp_edit');
    expect(manager).toMatch(/permission:\n\s+edit: allow\n\s+bash: allow/iu);

    expect(stateUpdate).toContain('Agent Performance Dual Output');
    expect(stateUpdate).toContain('not backend dual-write');
    // CP-stm-126 C9 replaced pattern 9's ordinary INSERT with sams_assessment, which skips repeats itself.
    expect(schema).toContain('### 9. Record an assessment (Dual Output Protocol)');
    expect(schema).toContain('Record with `sams_assessment` action `record`');
    expect(schema).toContain('The tool skips a repeat of an existing row and says so.');
    expect(schema).not.toContain("write_tables: ['session_agents']");

    expect(witness).toContain('TEST ONLY');
    expect(witness).toContain('There is intentionally no mode-to-side routing here');
    expect(witness).toContain('validateAdjudicatedPreflight');
    expect(witness).toContain('deriveObservationVerdict');
    expect(witness).toContain('buildObservationScenarioReceipt');
    expect(witness).not.toMatch(/from ['"]\.\.\/\.\.\/src\//u);
    expect(contract.schemaVersion).toBe(5);
    expect(contract.assurance).toBe('mechanical-capability-only');
    expect(contract.gateVerdict).toBe('BLOCKED_BEHAVIORAL_PROOF');
    expect(contract.productionBehaviorChanged).toBe(true);
    expect(contract.modelInLoop).toBe(false);
    expect(contract.testOnly).toBe(true);
    expect(contract.blockers.map(blocker => blocker.id)).toEqual(['B-01', 'B-02', 'B-03', 'B-04']);
    expect(contract.blockers.map(blocker => blocker.status)).toEqual([
      'VERIFIED_FIX', 'VERIFIED_FIX', 'OPEN_BLOCKER', 'OPEN_BLOCKER',
    ]);
    expect(contract.scenarios.map(item => item.id)).toEqual([
      'RC-01', 'RC-02', 'RC-03', 'RC-04', 'RC-05', 'RC-06',
      'RC-07', 'RC-08', 'RC-09', 'RC-10', 'RC-11', 'RC-12',
    ]);
    expect(contract.authority.stateUpdaterMustRemainDiscoverableUntilBehavioralProof).toBe(true);
    expect(contract.authority.runtimeAllowedModes).toEqual([
      'sams_only', 'markdown_legacy', 'markdown_emergency', 'explicit_dual_write',
    ]);
    expect(contract.authority.unknownModeRejectedBeforeBaselines).toBe(true);
    expect(contract.scenarios.slice(0, 11).every(item => item.executor === 'witness')).toBe(true);
    expect(contract.scenarios[11]).toMatchObject({ id: 'RC-12', executor: 'observer-oracle', mode: null });
    expect(contract.contractIndependence.durableScenarioReceiptSource).toBe('structured-observation-records-only');
    expect(contract.contractIndependence.oracleForbiddenInputs).toContain('WitnessResult');
    expect(contract.contractIndependence.oracleForbiddenInputs).toContain('independentEffectsVerified');
    expect(contract.preflightContract).toMatchObject({
      requiredBeforeState: 'BASELINES_CAPTURED',
      noSyntheticStateIfMissing: true,
    });
    expect(contract.preflightContract.orderedSideBinding).toContain('backend, exact relative source paths');
    expect(contract.preflightContract.typedBaselines.sams).toContain('projectUuid');
    expect(contract.preflightContract.typedBaselines.sams).toContain('databasePath');
    expect(contract.preflightContract.typedBaselines.markdown).toEqual([
      'kind', 'schemaVersion', 'repositoryStatus', 'gitHead', 'gitStatus', 'governedFiles',
    ]);
    expect(contract.preflightContract.negativeProbeRule).toContain('Empty objects');
    expect(contract.preflightContract.negativeProbeRule).toContain('unknown modes');
    expect(contract.preflightContract.negativeProbeRule).toContain('empty side paths');
    expect(contract.observationContract).toMatchObject({
      capturedAfterEveryScenario: true,
      oracle: { pure: true, consumesWitnessResult: false, witnessComparisonRequired: true },
    });
    expect(contract.markdownInvariants.namedFiles).toEqual([
      'project-state.md',
      'agent-state.md',
      'project-state-archive.md',
      'working-model.md',
      'state-archive-index.md',
    ]);
    expect(contract.markdownInvariants.optionalExactSubsetsExercised).toBe(true);
    expect(contract.agentPerformanceDualOutput).toMatchObject({
      backendCount: 1,
      representationCount: 2,
      narrative: { type: 'agent_state', section: 'Session Performance' },
      markdownPaths: [],
    });
    const stateManagerSelect = 'SELECT 1 FROM session_agents WHERE session_id = ?1 AND agent_id = ?2 '
      + 'AND (task_type = ?3 OR (task_type IS NULL AND ?3 IS NULL))';
    const schemaSelect = 'SELECT 1 FROM session_agents\n'
      + 'WHERE session_id = ?1 AND agent_id = ?2\n'
      + '  AND (task_type = ?3 OR (task_type IS NULL AND ?3 IS NULL))';
    const schemaInsert = 'INSERT INTO session_agents (session_id, agent_id, agent_role, task_type, '
      + 'task_description, quality_rating, notes)\nVALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)';
    expect(contract.agentPerformanceDualOutput.structured).toMatchObject({
      stateManagerCanonicalSelect: stateManagerSelect,
      stateManagerExactSelectAccepted: true,
      schemaCanonicalSelect: schemaSelect,
      schemaCanonicalInsert: schemaInsert,
      schemaExactSelectAccepted: true,
      schemaExactInsertAccepted: true,
      sourceControls: true,
      canonicalQueryIncludesLimitOne: false,
      schemaTransportNormalization: 'none',
    });
    // The frozen CP-061 contract keeps its historical queries; CP-stm-126 retired them from the live templates.
    expect(manager).not.toContain(stateManagerSelect);
    expect(schema).not.toContain(schemaSelect);
    expect(schema).not.toContain(schemaInsert);
    expect(manager).toContain('first record each assessed agent with `sams_assessment`');
    expect(contract.durableHashing).toEqual(expect.objectContaining({
      algorithm: 'sha256-normalized-lf-v1',
      parentAuditRecomputes: true,
    }));
    expect(contract.verifiedAuditFindings.map(finding => finding.id)).toEqual([
      'MF-01', 'MF-02', 'MF-03', 'MF-04',
    ]);
  });

  test.skipIf(noTraceability)('the CP-061 traceability record keeps C-12 and T-18 implemented', () => {
    const traceability = JSON.parse(readFileSync(privateParentPath('Artifacts_Agents', 'tooling', 'sams-tests', 'fixtures', 'cp061-traceability.json'), 'utf8')) as {
      currentExpectedPreSyncGapIds: string[];
      rows: Array<{ id: string; status: string }>;
    };
    const currentRows = new Map(traceability.rows.map(row => [row.id, row]));
    expect(currentRows.get('C-12')?.status).toBe('implemented');
    expect(currentRows.get('T-18')?.status).toBe('implemented');
    expect(traceability.currentExpectedPreSyncGapIds).not.toContain('C-12');
    expect(traceability.currentExpectedPreSyncGapIds).not.toContain('T-18');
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

describe('CP-070 marker/ICM boundary instruction contract', () => {
  // BASE_INSTRUCTIONS is a module-private outer `let` assigned inside the top-level
  // load-failure catch. Asserting it through source text avoids adding an export or a
  // brittle import-time loader mock purely for testing, and preserves the load-failure
  // boundary exactly as production has it.
  // CP-stm-075 C06: the ICM list clause is gone (the ICM handle it named is stale), and the
  // value clause now carries the same origin and re-fetch licensing facts as canonical Base.
  // CP-stm-078 §5.2 C: the replay clause is replaced by the compression/no-re-send sentence.
  const FALLBACK_ASSIGNMENT = `  BASE_INSTRUCTIONS = "[SAMS] Session-start state (<sams:state>) and activation notices (<sams:activation>) are message text, not tool outputs. Compressing a stored <sams:state> block or notice does not cause SAMS to send it again; current state remains available through sams_search and sams_get_state. Results from sams_search and sams_get_state are ordinary tool outputs; manage each by its value to the work ahead, not by its SAMS origin; identified state can be retrieved again when needed.";`;

  test('the independent fallback carries the exact corrected boundary assignment', () => {
    const source = read(paths.pluginSystemInstructions);

    // Exact C06 assignment bytes, in the existing double-quoted form.
    expect(source).toContain(FALLBACK_ASSIGNMENT);

    // The fallback still names both read tools in its result/value clause.
    expect(source).toContain('Results from sams_search and sams_get_state are ordinary tool outputs');

    // Same behavioural distinction as canonical Base, in compact form.
    expect(source).toContain('are message text, not tool outputs.');
    expect(source).toContain('Compressing a stored <sams:state> block or notice does not cause SAMS to send it again');
    expect(source).not.toContain('SAMS replays or recomputes session-start state');
    expect(source).toContain('manage each by its value to the work ahead, not by its SAMS origin');
    expect(source).toContain('identified state can be retrieved again when needed');
    expect(source).not.toContain('manageable-outputs');

    // The fallback must not resurrect the false claims it previously carried.
    expect(source).not.toContain('do not target with ICM tools');
    expect(source).not.toContain('protected from all ICM');
    expect(source).not.toContain('<sams:retrieved>');
    expect(source).not.toContain('do_not_extract');
  });

  test('canonical Base carries the corrected boundary', () => {
    const base = read(paths.base);

    expect(base).toContain('ICM');
    expect(base).toContain('sams_search');
    expect(base).toContain('sams_get_state');
    // CP-stm-075 C05: origin, delivery and licensing distinctions survive; the stale ICM
    // list clause does not.
    expect(base).toContain('SAMS supplies `<sams:state>` and `<sams:activation>` as message text, not tool outputs.');
    // CP-stm-078 §5.2 C replaces the replay/no-management clause.
    expect(base).toContain('Compressing a stored `<sams:state>` block or notice does not cause SAMS to send it again');
    expect(base).not.toContain('neither needs management or preservation from you');
    expect(base).not.toContain('SAMS replays or recomputes session-start state');
    expect(base).toContain('are ordinary tool outputs');
    expect(base).toContain('manage each by its value to the work ahead, not by its SAMS origin');
    expect(base).toContain('identified state can be retrieved again when needed');
    expect(base).not.toContain('manageable-outputs');
    // CP-stm-115 B2: the restated write rule left Base; the role guard and the callers' layer carry it.
    expect(base).not.toContain('If you are not state-manager, do not write state entries directly');

    expect(base).not.toContain('<sams:retrieved>');
    expect(base).not.toContain('do_not_extract');
    expect(base).not.toContain('protected from all ICM');
    expect(base).not.toContain('do not target with ICM tools');
  });
});
