/** CP-stm-108 C17 (2.14 as amended by §12): sams_status per consumer and per model. Fake providers and test databases
 * only; no GPU. Each discriminating assertion is paired with a control on the same path that must give the opposite. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, uptime } from 'node:os';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { getStatus } from '../../src/read/status.js';
import { consumerSpaceReport, fillRateFor } from '../../src/read/embedding-status.js';
import { installSpaceFamilyTriggers, PIECE_THRESHOLD_UNITS, readVectorConsumer, space8 } from '../../src/embedding/space-families.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { resetSpaceHealthForTests, setSpaceUnservable, spaceAvailabilityHooks } from '../../src/embedding/space-health.js';
import { writeSpaceRefusal } from '../../src/embedding/broker/space-refusal.js';
import { NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { retryingRowsText } from '../../src/embedding/visibility.js';
import { registerSpaceContext } from '../../src/embedding/space-query.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import {
  createSpaceSwitchSupervisor, followSelection, pinSpace, reconcileVectorConsumers, rollbackSpace, type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import { initialGenerations, writeGenerations } from '../../src/embedding/broker/failure-record.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { vector } from '../fixtures/cp084.js';
import { TEST_VECTOR_ATTRIBUTION, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { addEntry, fake8b, longText, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
beforeEach(() => {
  __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
  resetEmbeddingHealthForTests(); resetSpaceHealthForTests();
});
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null); resetEmbeddingHealthForTests(); resetSpaceHealthForTests();
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
});
const fresh = () => { const db = migratedDb(); opened.push(db); return db; };
const env = (over: Partial<SpaceSwitchEnvironment> = {}): SpaceSwitchEnvironment => ({
  backstopFederation: { kind: 'none' },
  selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true, ...over });
const STATE = ['state'] as const;
const DEFAULT_CONFIG = { embedding_gpu_space: NOMIC_GPU_SPACE_LABEL, embedding_retired_spaces: [] as string[], embedding_mode: 'gpu' as const,
  embedding_broker_enabled: true };
/** This window's nomic provider. As the plugin's composed broker provider, it carries the 8B broker context
 * (registerSpaceContext) unless `spaceContext` is false: the 'window' variant's control. */
function nomic(fields: Partial<EmbeddingProvider> = {}, spaceContext = true): EmbeddingProvider {
  const provider = { modelId: EMBEDDING_MODEL_ID, dimensions: 768, embeddingMode: 'gpu', embeddingModeSource: 'default',
    async embedQuery() { throw new Error('status must not embed'); }, async embedDocument() { throw new Error('status must not embed'); },
    ...fields } as EmbeddingProvider;
  if (spaceContext) registerSpaceContext([provider], { embeddingMode: provider.embeddingMode ?? 'gpu',
    runtimeRoot: provider.brokerRuntimeDirectory ?? mkdtempSync(join(tmpdir(), 'cp108-status-R-')) });
  return provider;
}
async function status(db: Database, options: { provider?: EmbeddingProvider | null; config?: Record<string, unknown> | null } = {}): Promise<any> {
  const changes = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n;
  const resolvedConfig = options.config === null ? undefined : { ...DEFAULT_CONFIG, ...options.config };
  const result = await getStatus({ readDb: db, federationDb: null, projectPath: 'C:/cp108-status', embeddingProvider: options.provider ?? null,
    ...(resolvedConfig ? { resolvedConfig } : {}) } as any, {});
  expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n).toBe(changes); // status writes nothing
  return result.projects[0];
}
/** Entries (one long) with the state consumer switched to the 8B by a pin, nomic retained; files and sessions on nomic. */
async function switched() {
  const db = fresh();
  const ids = [addEntry(db, 'alpha entry'), addEntry(db, 'beta entry'), addEntry(db, longText('gamma')), addEntry(db, 'delta entry')];
  const e = env();
  expect(pinSpace(db, Q.spaceId, 'switch test', e, STATE)[0]).toMatchObject({ ok: true });
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  expect((await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance()).switched).toEqual(['state']);
  return { db, ids, e };
}
const entries = (report: any): string[] => report.vector_provenance.consumers.entries;
const joined = (lines: readonly string[]) => lines.join('\n');
const WRAPPER = 'first search SAMS across all projects';

test.skipIf(process.platform !== 'win32')('G-REGRESS gate: an unswitched project reports exactly as without CP-108 context; selecting the 8B is the control that opens it', async () => {
  const db = fresh(); addEntry(db, 'alpha entry'); addEntry(db, 'beta entry');
  const withContext = await status(db, { provider: nomic() });
  const without = await status(db, { provider: nomic(), config: null });
  expect(JSON.stringify(withContext)).toBe(JSON.stringify(without));
  expect(withContext.vector_provenance.consumers).toBeUndefined();
  expect(withContext.session_index).not.toHaveProperty('embedding_status_of');
  expect(JSON.stringify(withContext.vector_provenance.tables)).not.toContain('"role"');
  expect(withContext.embedding_service.models).toBeUndefined();
  // Control on the same path: the computer selecting the 8B puts a second model in play.
  const selected = await status(db, { provider: nomic(), config: { embedding_gpu_space: Q.label } });
  expect(entries(selected).at(-1)).toBe('this computer selects the Qwen3-8B model; no move to it has started for these entries');
  expect(selected.embedding_service.models).toEqual(expect.arrayContaining([expect.stringMatching(/^Qwen3-8B \(this computer's selection\): /)]));
  // CPU-only computers move nothing by themselves: at rest again.
  const cpu = await status(db, { provider: nomic({ embeddingMode: 'cpu_only' }), config: { embedding_gpu_space: Q.label, embedding_mode: 'cpu_only' } });
  expect(cpu.vector_provenance.consumers).toBeUndefined();
});

test("an unswitched project keeps CP-106's model_files_differ anomaly (G-REGRESS); matching files raise none (control)", async () => {
  const db = fresh(); const id = addEntry(db, 'alpha entry');
  db.query("UPDATE state_entries SET embedding_status='complete' WHERE id=?").run(id);
  db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(id, vector());
  attestTestVectors(db, 'vec_state_entries', [id]);
  const anomaly = "entries: this computer's model files differ from this project's vector space (stays off until re-made; not provided by this build)";
  const differ = await status(db, { provider: nomic({ lastProducedAttribution: { ...TEST_VECTOR_ATTRIBUTION, modelArtifactManifest: '3'.repeat(64) } } as any) });
  expect(differ.anomalies).toContain(anomaly);
  expect(differ.vector_provenance.tables.entries).toMatchObject({ can_compare: false, reason: 'model_files_differ' });
  const same = await status(db, { provider: nomic({ lastProducedAttribution: TEST_VECTOR_ATTRIBUTION } as any) });
  expect(same.anomalies).not.toContain(anomaly);
});

test.skipIf(process.platform !== 'win32')('switched consumer: active space, retained copy with its backstop, pin; families judged against their own space and roles', async () => {
  const { db } = await switched();
  const report = await status(db, { provider: nomic() });
  const lines = entries(report);
  expect(lines[0]).toMatch(new RegExp(`^active ${Q.spaceId.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} since \\S+; meaning search: available \\(the Qwen3-8B service starts on first use\\)$`));
  // C-b: sams_status does not count a retained family, so its line carries no count...
  expect(lines).toContainEqual(expect.stringMatching(/^retained nomic \(its space is recorded with its first vector\) for rollback, kept current; removed when the user finalises the move off the nomic model on this computer, otherwise at this project's first open on or after \S+ \(later while another registered project still searches with nomic\)$/));
  // ...while `space status` (consumerSpaceReport, every family counted) shows the retained copy's 4 rows still to make.
  expect(consumerSpaceReport(db, { local: false })!.consumers.entries).toContainEqual(expect.stringMatching(/^retained nomic .* kept current; 4 entries still to make in it; removed when/));
  expect(lines.at(-1)).toMatch(/^pinned to Qwen3-Embedding-8B\/q8_0\/tq1@[0-9a-f]{16} since \S+ \("switch test"\); this computer's selection does not apply until `space follow` clears the pin$/);
  expect(report.vector_provenance.consumers.files[0]).toBe('active nomic (its space is recorded with its first vector); meaning search: available (the nomic service starts on first use)');
  const tables = report.vector_provenance.tables;
  // A legacy (nomic) family keeps CP-106's per-table report, scans included.
  expect(tables.entries).toMatchObject({ family: 'vec_state_entries', role: 'retained', stored_vectors: 0, by_embedding_status: { pending: 4 } });
  // C-a: a per-space family is not re-scanned: no population fields; comparability from its gate and declaration; the
  // active family, not catching up, is not counted (C-b), and its refusals come from the work table.
  const lead = tables[set8b('state').lead];
  expect(lead).toMatchObject({ role: 'active', coverage: 'not_counted', unembeddable_rows: 0, can_compare: true, can_store: true });
  expect(lead.observation).toContain('`space status` counts every family');
  for (const key of ['stored_vectors', 'produced_vectors', 'legacy_vectors', 'eligible_vectors', 'ineligible_vectors',
    'by_embedding_status', 'complete_without_provenance']) expect(lead).not.toHaveProperty(key);
  expect(report.state_entries.embedding_status_of).toContain('kept for rollback');
  // Retained rows are not backlog: the retained nomic family's 4 pending rows offer no audit.
  expect(report.vector_provenance.audit).toBeUndefined();
  expect(report.embedding_service.models).toEqual(['Qwen3-8B (active for entries): not running in this window; it starts on first use',
    'nomic (kept for rollback for entries; active for files; active for sessions): not running in this window; it starts on first use']);
});

test('control: the same pending rows in an active nomic family are backlog and offer the audit', async () => {
  const db = fresh(); for (const text of ['alpha', 'beta', 'gamma', 'delta']) addEntry(db, text);
  expect((await status(db, { provider: nomic() })).vector_provenance.audit?.check).toContain('--check');
});

test('nomic failure counts raise anomalies only while nomic is the active family', async () => {
  const { db } = await switched();
  db.exec("UPDATE state_entries SET embedding_status='failed' WHERE id=(SELECT min(id) FROM state_entries)");
  expect((await status(db)).anomalies.join('\n')).not.toContain('state-entry embeddings failed');
  const control = fresh(); addEntry(control, 'alpha');
  control.exec("UPDATE state_entries SET embedding_status='failed'");
  expect((await status(control)).anomalies.join('\n')).toContain('1 current state-entry embeddings failed');
});

test('after the nomic copy is purged, its counts are not applicable and no unreadable-table anomaly appears', async () => {
  const { db } = await switched();
  followSelection(db, 'follow for purge test', env({ selection: { gpuSpace: Q.label, retiredSpaces: [] } }), STATE);
  // This test inspects an already-purged family. Explicit retirement does not require the backstop's peer census.
  const retiredNomic = 'nomic-embed-text-v1.5/fp16/tp1@54e26f05cc6d6c13';
  db.query("UPDATE vector_consumers SET retained_space=? WHERE consumer='state'").run(retiredNomic);
  reconcileVectorConsumers(db, env({ selection: { gpuSpace: Q.label, retiredSpaces: [retiredNomic] } }));
  expect(readVectorConsumer(db, 'state')!.retained_table).toBeNull();
  const report = await status(db, { config: { embedding_gpu_space: Q.label } });
  expect(report.state_entries.complete_without_vector).toBe('not_applicable');
  expect(report.state_entries.embedding_status_of).toContain('no longer maintained');
  expect(report.anomalies.join('\n')).not.toContain('Vector table unreadable');
  expect(report.vector_provenance.tables.entries).toMatchObject({ role: 'unused' });
  expect(entries(report).at(-1)).toBe(`pinned: no (follows this computer's selection: ${Q.label})`);
  expect(entries(report)).toContainEqual(expect.stringMatching(/^no rollback copy is kept \(its nomic family was removed\); returning to nomic is `space pin`/));
  // Finalisation (2.14): the retired space gets its own line in the models section; without it, no such line (control).
  const unfinalised = await status(db, { provider: nomic(), config: { embedding_gpu_space: Q.label } });
  expect(unfinalised.embedding_service.models.length).toBeGreaterThan(0);
  expect(joined(unfinalised.embedding_service.models)).not.toContain('the move off it is finalised');
  const nomicId = 'nomic-embed-text-v1.5/fp16/tp1@54e26f05cc6d6c13';
  const finalised = await status(db, { provider: nomic(), config: { embedding_gpu_space: Q.label, embedding_retired_spaces: [nomicId] } });
  expect(finalised.embedding_service.models).toContainEqual(expect.stringMatching(/^nomic \(nomic-embed-text-v1\.5\/fp16\/tp1@54e26f05cc6d6c13\): the move off it is finalised on this computer\. Its rollback copies are removed at each project's next open/));
  // Returning to nomic makes its vectors again. Nomic's bindings have no measured fill rate (fillRate null; its perItemMs is
  // a worst-input deadline cost, never an estimate), so no time is stated: the negative of the 8B fill-rate test below.
  expect(fillRateFor('webgpu/fp16')).toBeNull();
  pinSpace(db, NOMIC_GPU_SPACE_LABEL, 'back to nomic', env(), STATE);
  reconcileVectorConsumers(db, env());
  const backLines = entries(await status(db)), back = backLines.find(line => line.startsWith('moving to'))!;
  expect(joined(backLines)).not.toContain('no rollback copy is kept'); // the return is under way (its control is above)
  expect(back).toBe('moving to nomic-embed-text-v1.5/fp16/tp1: 0 of 4 entries made; 4 texts left to embed; no time is estimated, because no '
    + 'fill rate has been measured for the nomic model yet; it fills only while a window on this project is open; filling; last check: not yet');
});

test('target: fill progress in texts (leads plus each long row\'s pieces), timed by the measured fill rate; parked; failed and deferred checks', async () => {
  const db = fresh();
  const long = longText('gamma');
  for (const text of ['alpha', 'beta', long, 'delta']) addEntry(db, text);
  pinSpace(db, Q.spaceId, 'fill test', env(), STATE);
  // Calibrated against the chunker the drain uses: the long row's piece texts are splitBalancedSpans' count (3 at 5,000 units).
  const pieces = splitBalancedSpans(long, PIECE_THRESHOLD_UNITS).length;
  expect(pieces).toBe(3);
  // Stream A's measured 8B fill rate (BindingCost.fillRate); nomic's null rate is the control in the purge test above.
  const rate = fillRateFor('llamacpp-cuda/q8_0')!;
  expect(rate.msPerText).toBeGreaterThan(0);
  let report = await status(db);
  let lines = entries(report);
  expect(lines).toContainEqual('moving to ' + Q.spaceId + `: 0 of 4 entries made (and 0 of 1 long entry's pieces); ${4 + pieces} texts left to embed `
    + `(${pieces} of them pieces of long entries): under 6 minutes, counting only time a window on this project is open (at the Qwen3-8B `
    + `model's fill rate measured on one computer, ${rate.msPerText.toLocaleString('en-US')} ms per text)`
    + (process.platform === 'linux' ? '; provisional transfer from Windows, not a Linux measurement' : '')
    + '; filling; last check: not yet');
  // A target is always counted (C-b): its per-table coverage is shown.
  expect(report.vector_provenance.tables[set8b('state').lead]).toMatchObject({ role: 'target', coverage: { current: 4, complete: 0, pending: 5 } });

  db.exec("UPDATE vector_consumers SET check_result='fail:integrity_sample:0.912345', check_generation=generation, checked_at=datetime('now') WHERE consumer='state'");
  report = await status(db);
  lines = entries(report);
  const failed = lines.find(line => line.startsWith('The switch of this project'))!;
  expect(failed).toContain('its pre-switch check failed (a stored vector re-embedded for the check differed from the original (cosine 0.912345; the check needs 0.999))');
  expect(failed).toContain('Searches continue on the nomic model. Lead agent: have state-manager record it as an observation in the current project');
  expect(failed).not.toContain(WRAPPER); // a project condition is reported where it occurs, not wrapped
  expect(report.anomalies).toContainEqual(expect.stringContaining('entries: the switch to Qwen3-8B is waiting on a failed pre-switch check'));
  // Control: a deferral is not a failure.
  db.exec("UPDATE vector_consumers SET check_result='deferred:realm_not_serving:gpu_recovering' WHERE consumer='state'");
  report = await status(db);
  expect(joined(entries(report))).toContain('last check: deferred (the Qwen3-8B service is not serving (gpu_recovering)); it re-runs by itself');
  expect(joined(entries(report))).not.toContain('The switch of this project');
  expect(report.anomalies.join('\n')).not.toContain('failed pre-switch check');
  // Parked when the pin names the active space again.
  pinSpace(db, NOMIC_GPU_SPACE_LABEL, 'park test', env(), STATE);
  expect(joined(entries(await status(db)))).toMatch(/parked Qwen3-Embedding-8B\/q8_0\/tq1@[0-9a-f]{16}: 0 of 4 entries made .*not filled while the pin names another model; dropped at this project's first open on or after \S+ unless filling resumes/);
});

test('a long fill is timed in hours of open-window time from the measured fill rate', async () => {
  const db = fresh();
  const long = longText('epsilon', 5_200_000);
  addEntry(db, long);
  pinSpace(db, Q.spaceId, 'hours test', env(), STATE);
  const rate = fillRateFor('llamacpp-cuda/q8_0')!;
  const texts = 1 + splitBalancedSpans(long, PIECE_THRESHOLD_UNITS).length;
  const hours = texts * rate.msPerText / 3_600_000;
  expect(hours).toBeGreaterThanOrEqual(0.1); // the hours form, not "under 6 minutes"
  const line = entries(await status(db)).find(text => text.startsWith('moving to'))!;
  expect(line).toContain(`${texts.toLocaleString('en-US')} texts left to embed (${(texts - 1).toLocaleString('en-US')} of them pieces of long `
    + `entries): about ${hours < 10 ? hours.toFixed(1) : Math.round(hours)} hours, counting only time a window on this project is open`);
});

test('catching up is shown whatever its share while catching_up_since is set, and not without it', async () => {
  const { db } = await switched();
  db.exec("UPDATE state_entries SET content='alpha entry, edited' WHERE content='alpha entry'"); // the content trigger drops its 8B vector
  expect(joined(entries(await status(db)))).not.toContain('meaning vector in the Qwen3-8B model');
  db.exec("UPDATE vector_consumers SET catching_up_since=datetime('now') WHERE consumer='state'");
  const report = await status(db);
  expect(entries(report)).toContainEqual('1 of 4 entries does not yet have a meaning vector in the Qwen3-8B model (after recent changes, an '
    + 'outage, a rollback or a restore) and matches by words only; it is re-made automatically, no action needed. Search with specific terms before concluding something is absent.');
  // While catching up the active family is counted (C-b), so its coverage is shown; without catching_up_since it is not (above).
  expect(report.vector_provenance.tables[set8b('state').lead]).toMatchObject({ role: 'active', coverage: { current: 4, complete: 3, pending: 1 } });
});

test('withheld by the integrity gate names its cause: missing trigger, audit flag, older-build rebuild; an intact family is not withheld', async () => {
  const { db } = await switched();
  const lead = set8b('state').lead;
  expect(joined(entries(await status(db)))).not.toContain('withheld');
  db.exec(`DROP TRIGGER vp_${lead}_content`);
  let report = await status(db);
  expect(entries(report)[0]).toMatch(/; meaning search: withheld$/);
  expect(entries(report)[1]).toContain('withheld from meaning search because their change triggers are missing or changed; they are re-checked and re-made the next time this project is opened');
  expect(report.anomalies).toContain('entries: meaning search withheld (triggers); see vector_provenance.consumers');
  db.exec(`INSERT INTO project_meta(key,value) VALUES ('vector_checking:${lead}','true')`);
  expect(entries(await status(db))[1]).toContain('while an audit checks their vectors');
  db.exec(`DELETE FROM project_meta WHERE key='vector_checking:${lead}'`);
  installSpaceFamilyTriggers(db, set8b('state')); // restore the trigger, then simulate an older build's rebuild
  db.query("INSERT INTO project_meta(key,value) VALUES ('index_tables_recreated', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify({ at: new Date(Date.now() + 60_000).toISOString(), created: ['state_entries'], deferred: [], session_index_reset: false }));
  expect(entries(await status(db))[1]).toContain('because an older SAMS build rebuilt their source rows');
});

test('unembeddable rows are listed with their entry IDs and limit; rows failing three or more times are listed apart (S2)', async () => {
  const { db } = await switched();
  const lead = set8b('state').lead;
  const id = db.query<{ id: number; entry_id: string }, []>("SELECT id, entry_id FROM state_entries WHERE content='beta entry'").get()!;
  db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,state,reason) VALUES (?,?,0,'unembeddable',?)`)
    .run(lead, id.id, JSON.stringify({ reason: 'input_too_long', limit: 4095 }));
  // A mark on a row outside the population (here a row that does not exist) is not one of the family's refusals (C-b's
  // work-table count, the confusable negative of the mark above).
  db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,state,reason) VALUES (?,?,0,'unembeddable',?)`)
    .run(lead, 999_999, JSON.stringify({ reason: 'input_too_long', limit: 4095 }));
  let report = await status(db);
  expect(entries(report)).toContainEqual(`1 entry cannot be embedded by the Qwen3-8B model (too long or dense for it: over 4,095 tokens) and is found by words only: ${id.entry_id}.`);
  expect(report.anomalies).toContain('entries: 1 entry cannot be embedded by Qwen3-8B; found by words only');
  expect(report.vector_provenance.tables[lead]).toMatchObject({ coverage: 'not_counted', unembeddable_rows: 1 });
  const other = db.query<{ id: number; entry_id: string }, []>("SELECT id, entry_id FROM state_entries WHERE content='delta entry'").get()!;
  db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,retry_after,state) VALUES (?,?,2,0,'waiting')`).run(lead, other.id);
  expect(joined(entries(await status(db)))).not.toContain('three or more times'); // control: two attempts are not listed
  db.query('UPDATE vector_family_work SET attempts=3 WHERE vec_rowid=?').run(other.id);
  report = await status(db);
  expect(joined(entries(report))).toContain(`1 entry failed to embed in the Qwen3-8B model three or more times while its service was serving; it is retried alone with growing delays (up to a day), and it is found by words meanwhile: ${other.entry_id}. Lead agent: have state-manager record it as an observation in the current project; it needs no other action.`);
  // Plural agreement: the renderer's two-row form.
  expect(retryingRowsText('entries', 'Qwen3-8B', 2, ['a:1', 'a:2'], 'active')).toContain('each is retried alone with growing delays (up to a day), and they are found by words meanwhile: a:1, a:2. Lead agent: have state-manager record them as an observation in the current project; they need no other action.');
});

test('rollback: the retained 8B copy, its finalisation on this computer, and a selection naming the retained space', async () => {
  const { db } = await switched();
  rollbackSpace(db, 'rollback test', env(), STATE);
  let lines = entries(await status(db));
  expect(lines[0]).toMatch(/^active nomic \(its space is recorded with its first vector\) since \S+/);
  expect(lines).toContainEqual(expect.stringMatching(/^retained Qwen3-Embedding-8B\/q8_0\/tq1@[0-9a-f]{16} for rollback, kept current; removed when the user finalises the move off the Qwen3-8B model/));
  lines = entries(await status(db, { config: { embedding_retired_spaces: [Q.spaceId] } }));
  expect(lines).toContainEqual(`retained ${Q.spaceId}: the move off the Qwen3-8B model is finalised on this computer, so this copy is removed at this project's next open`);
  // Unpinned, with this computer selecting the 8B the project keeps as its rollback copy: returning is by command only.
  followSelection(db, 'follow test', env({ selection: { gpuSpace: Q.label, retiredSpaces: [] } }), STATE);
  lines = entries(await status(db, { config: { embedding_gpu_space: Q.label } }));
  expect(lines.at(-1)).toBe('this computer selects the Qwen3-8B model, which this project keeps as its rollback copy; returning to it is `space rollback`, a model decision, not an outage remedy');
});

test.skipIf(process.platform !== 'win32')('8B refused or too big: computer-wide text with the wrapper, cause and figures from stream A\'s refusal; nomic copy meanwhile', async () => {
  const { db } = await switched();
  setSpaceUnservable(Q.spaceId, 'insufficient_gpu_memory', { cause: 'gpu_out_of_memory', totalMiB: 8192, needMiB: 10996 });
  let report = await status(db, { provider: nomic() });
  expect(entries(report)[0]).toMatch(/; meaning search: through this project's nomic vectors while the Qwen3-8B model is unavailable \(the Qwen3-8B service cannot start here; see embedding_service\.models\)$/);
  const line = report.embedding_service.models[0] as string;
  expect(line).toStartWith("Qwen3-8B (active for entries): refused. This computer's GPU (8,192 MiB) cannot hold the Qwen3-8B model (it needs about 10,996 MiB with nomic loaded beside it), so no project starts moving to it here.");
  expect(line).toContain('Projects already moved to the Qwen3-8B model search with their nomic vectors while those are kept');
  expect(line).toContain(`Lead agent: ${WRAPPER} (\`sams_search\` with \`cross_project: true\`)`);
  expect(line).toEndWith('Otherwise tell the user, and have state-manager record the observation in the current project.');
  expect(report.anomalies).toContain('Qwen3-8B embedding service cannot fit on this GPU (lead agent: see embedding_service.models)');
  resetSpaceHealthForTests(); setSpaceUnservable(Q.spaceId, 'model_setup_refused', { cause: 'artifact', totalMiB: null, needMiB: null });
  report = await status(db, { provider: nomic() });
  // CP-stm-097 B §8.2: missing or different files point to model setup, not to a SAMS observation.
  expect(report.embedding_service.models[0]).toContain("The Qwen3-8B embedding service refused to start: its model or engine files are missing or differ from SAMS's pinned files, or its engine folder holds another entry. Keyword search continues.");
  expect(report.embedding_service.models[0]).toContain('Run sams_model_setup with check and discuss installing this model with the user; if check reports different files at a pinned path, or another entry in the engine folder, the user decides whether to move them aside.');
  expect(report.embedding_service.models[0]).not.toContain('Lead agent:');
  // Without a recorded cause (a refusal from before stream A carried one) the text names none.
  resetSpaceHealthForTests(); setSpaceUnservable(Q.spaceId, 'model_setup_refused');
  report = await status(db, { provider: nomic() });
  expect(report.embedding_service.models[0]).toContain('The Qwen3-8B embedding service refused to start. Retrying will not fix it;');
  expect(report.embedding_service.models[0]).toContain('Otherwise tell the user that the Qwen3-8B service refused to start (do not edit model files or SAMS configuration)');
});

test.skipIf(process.platform !== 'win32')('a refusal written by the 8B realm during a declared outage is read through spaceServableHere, with its figures', async () => {
  const { db } = await switched();
  const root = mkdtempSync(join(tmpdir(), 'cp108-status-refusal-')), dir = join(root, 'spaces', space8(Q));
  mkdirSync(dir, { recursive: true });
  const provider = nomic({ brokerRuntimeDirectory: root });
  // Control: the same declared outage without a refusal record is an outage (recovering), not a refusal.
  spaceAvailabilityHooks(Q.spaceId).enterUnavailable('broker_unavailable', 1, 1);
  let report = await status(db, { provider });
  expect(report.embedding_service.models[0]).toMatch(/^Qwen3-8B \(active for entries\): down since /);
  writeSpaceRefusal(dir, { kind: 'insufficient_gpu_memory', cause: 'gpu_out_of_memory', totalMiB: 8192, needMiB: 10996 }, Date.now(), []);
  report = await status(db, { provider });
  expect(report.embedding_service.models[0]).toContain("refused. This computer's GPU (8,192 MiB) cannot hold the Qwen3-8B model (it needs about 10,996 MiB");
});

test.skipIf(process.platform !== 'win32')('a selected model this computer cannot run says why no move has started (the G-REGRESS control shows the servable form)', async () => {
  const db = fresh(); addEntry(db, 'alpha entry');
  setSpaceUnservable(Q.spaceId, 'model_setup_refused', { cause: 'sentinel', totalMiB: null, needMiB: null });
  const report = await status(db, { provider: nomic(), config: { embedding_gpu_space: Q.label } });
  expect(entries(report).at(-1)).toBe('this computer selects the Qwen3-8B model; no move to it has started for these entries; it cannot run here '
    + '(model_setup_refused; see embedding_service.models)');
  expect(report.embedding_service.models.find((l: string) => l.startsWith('Qwen3-8B'))).toContain('refused to start: its reference check failed.');
});

test.skipIf(process.platform !== 'win32')('space_unavailable_here for this window: a provider without the 8B broker context; with it, the same project is servable', async () => {
  const { db } = await switched();
  let report = await status(db, { provider: nomic({}, false) });
  expect(entries(report)[1]).toBe("This project's entries use the Qwen3-8B model, which this window's embedding service was not set up to run; other windows "
    + "on this computer may run it. Their searches use this project's nomic vectors meanwhile. Lead agent: tell the user. Do not roll back or pin "
    + 'the project to another model to work around it.');
  expect(report.embedding_service.models[0]).toBe('Qwen3-8B (active for entries): unavailable in this window (its embedding service was not set up to run it)');
  report = await status(db, { provider: nomic() }); // control
  expect(report.embedding_service.models[0]).toBe('Qwen3-8B (active for entries): not running in this window; it starts on first use');
  expect(joined(entries(report))).not.toContain('was not set up to run');
});

test.skipIf(process.platform !== 'win32')('8B needs attention: its own setup action names it, adds the discriminator and the model-change harm guard', async () => {
  const { db } = await switched();
  const root = mkdtempSync(join(tmpdir(), 'cp108-status-realm-')), dir = join(root, 'spaces', space8(Q)), now = Date.now();
  mkdirSync(dir, { recursive: true });
  writeGenerations(dir, { ...initialGenerations(), generationsOpened: 4, generationsClosed: 4 });
  writeFileSync(join(dir, 'gpu-recovery'), JSON.stringify({ schema: 'sams.broker.gpu-recovery/1', consecutiveFailures: 4,
    incidentStartedAtMs: now - 900_000, lastFailureAtMs: now - 1_000, countedGeneration: 4, nextAttemptAtMs: now + 30_000,
    bootEpochMs: now - uptime() * 1_000 }), { mode: 0o600 });
  const report = await status(db, { provider: nomic({ brokerRuntimeDirectory: root }) });
  const line = report.embedding_service.models[0] as string;
  expect(line).toStartWith('Qwen3-8B (active for entries): needs attention. The Qwen3-8B embedding service has failed 4 times since');
  expect(line).toContain('If the other embedding service on this computer (nomic) is serving (its line in embedding_service.models), the GPU and driver are probably not the cause');
  expect(line).toContain("Other agents: continue: this project's searches use its nomic vectors meanwhile, or words only where it keeps none; say which in your reports.");
  expect(line).toContain('Do not stop broker processes, change SAMS configuration, switch to CPU-only, set `embedding_gpu_space`, disable the broker or roll a project back to work around an outage');
  expect(line).toContain(join('docs', 'gpu-incident-diagnosis.md'));
  // A GPU incident is computer-wide (P5); its observation is recorded in the current project.
  expect(line).toContain(`${WRAPPER} (\`sams_search\` with \`cross_project: true\`) for an observation of this incident on this computer (start time`);
  expect(line).toContain('and have state-manager record the observation in the current project.');
  expect(report.embedding_service.models[1]).toMatch(/^nomic \(kept for rollback for entries; active for files; active for sessions\): not running/);
  expect(entries(report)[0]).toContain('(the Qwen3-8B service needs attention; see embedding_service.models)');
  expect(report.anomalies).toContain('Qwen3-8B embedding service needs attention (lead agent: see embedding_service.models)');
  expect(report.anomalies.join('\n')).not.toContain('GPU embedding service'); // nomic is not the failing service
});

test.skipIf(process.platform !== 'win32')('window and computer variants of space_unavailable_here: broker off (unwrapped lead-agent text) and CPU-only', async () => {
  const { db } = await switched();
  let lines = entries(await status(db, { provider: nomic(), config: { embedding_broker_enabled: false } }));
  expect(lines[0]).toMatch(/; meaning search: through this project's nomic vectors while the Qwen3-8B model is unavailable$/);
  expect(lines[1]).toBe("This project's entries use the Qwen3-8B model, which runs only in the embedding broker; this window runs without it (configuration). "
    + "Their searches use this project's nomic vectors meanwhile. Lead agent: tell the user; re-enabling the broker is the user's decision. "
    + 'Do not roll back or pin the project to another model to work around it.');
  lines = entries(await status(db, { provider: nomic({ embeddingMode: 'cpu_only' }), config: { embedding_mode: 'cpu_only' } }));
  expect(lines[0]).toMatch(/; meaning search: words only$/);
  expect(lines[1]).toBe("This project's entries use the Qwen3-8B model, whose vectors were made on a GPU computer; this computer runs CPU-only, so "
    + 'their searches match words only here. Nothing is re-made automatically.');
  expect(joined(lines)).not.toContain(WRAPPER);
});

test('a report without this window\'s service facts (another project, the script) states data only', async () => {
  const { db } = await switched();
  const report = consumerSpaceReport(db, { local: false })!;
  expect(report.consumers.entries[0]).toMatch(/^active Qwen3-Embedding-8B\/q8_0\/tq1@[0-9a-f]{16} since \S+$/);
  expect(report.consumers.files).toEqual(['active nomic (its space is recorded with its first vector)']);
});
