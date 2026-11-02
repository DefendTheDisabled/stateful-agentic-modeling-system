/** R-02: re-auditor's real default-budget refused-prefix pair, with a service-failure confusable control.
 * Real migrated SQLite, drains and resumer; only inference is fake. No model/native-tokenizer claim. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { createEmbeddingRecoveryRuntime, TARGET_FILL_CALLS_PER_PASS } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { RESUME_NO_PROGRESS_LIMIT } from '../../src/lifecycle/embedding-drains.js';
import { pinSpace, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, fake8b, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

beforeEach(() => {
  resetEmbeddingHealthForTests();
  __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
});
afterEach(() => { resetEmbeddingHealthForTests(); __setEmbeddingOplogSeamsForTests(null); });
const env = (): SpaceSwitchEnvironment => ({ selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] },
  mode: 'gpu', canServe: () => true, vecLoaded: true, backstopFederation: { kind: 'none' } });

for (const badRows of [10_208, 10_240]) test(`R-02: ${badRows} terminal refusals reach the healthy next row at the default budget`, async () => {
  expect(TARGET_FILL_CALLS_PER_PASS).toBe(64); // Do not shrink the production slice to manufacture the boundary.
  const db = migratedDb(), nomic = new WriterProvider(), p = fake8b(), abort = new AbortController();
  try {
    db.transaction(() => { for (let i = 0; i < badRows; i++) addEntry(db, `REFUSEDROW ${i}`); })();
    const good = addEntry(db, 'GOODROW after terminal refusals');
    while (await backfillStateEntryEmbeddings(db, nomic, 128)) { /* remove unrelated nomic progress */ }
    pinSpace(db, Q.spaceId, 'refusal-budget-liveness', env(), ['state']);
    const normal = p.embedDocumentBatchAttributed!.bind(p);
    let calls = 0;
    p.embedDocumentBatchAttributed = async texts => {
      calls++;
      return texts.some(text => text.includes('REFUSEDROW'))
        ? { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'input_too_long' }
        : normal(texts);
    };
    const runtime = createEmbeddingRecoveryRuntime({ db,
      dbPath: join(createIsolatedTestDir('cp108-refusal-progress-'), 'fixture.db'), owner: `refused-prefix-${badRows}`,
      provider: nomic, vecAvailable: true, signal: abort.signal, watcher: () => null,
      sessionRunner: { resumePending: async () => 0 } as never, spaceSwitch: env(), spaceResolver: resolverFor(p) });
    try {
      const result = await runtime.resume('startup');
      const refused = db.query<{ n: number }, []>("SELECT count(*) AS n FROM vector_family_work WHERE state='unembeddable'").get()!.n;
      const goodStored = !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(set8b('state').lead, good);
      console.log(JSON.stringify({ probe: 'R-02-terminal-prefix', badRows, refused, calls, result, goodStored }));
      expect(refused).toBe(badRows);
      expect(goodStored).toBe(true);
      expect(result).toMatchObject({ progress: 1, passes: badRows === 10_208 ? 5 : 6, parked: 0, interrupted: false });
      // Classifying bad inputs is scheduling progress, not successful vectors or permission to bypass coverage.
      expect(readVectorConsumer(db, 'state')!.active_space).not.toBe(Q.spaceId);
    } finally { runtime.dispose(); abort.abort(); }
  } finally { db.close(); }
}, 60_000);

test('R-02: all-service-error slices still hit the five-pass no-progress brake', async () => {
  const db = migratedDb(), nomic = new WriterProvider(), p = fake8b(), abort = new AbortController();
  try {
    db.transaction(() => { for (let i = 0; i < 320; i++) addEntry(db, `SERVICEFAIL ${i}`); })();
    while (await backfillStateEntryEmbeddings(db, nomic, 128)) { /* no unrelated progress */ }
    pinSpace(db, Q.spaceId, 'service-failure-control', env(), ['state']);
    p.failAll = 'service';
    const runtime = createEmbeddingRecoveryRuntime({ db,
      dbPath: join(createIsolatedTestDir('cp108-service-no-progress-'), 'fixture.db'), owner: 'service-failure-control',
      provider: nomic, vecAvailable: true, signal: abort.signal, watcher: () => null,
      sessionRunner: { resumePending: async () => 0 } as never, spaceSwitch: env(), spaceResolver: resolverFor(p) });
    try {
      const result = await runtime.resume('startup');
      expect(result).toMatchObject({ progress: 0, passes: RESUME_NO_PROGRESS_LIMIT, interrupted: false });
      expect(result.parked).toBeGreaterThan(0);
      expect(p.calls).toHaveLength(RESUME_NO_PROGRESS_LIMIT);
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM vector_family_work WHERE state='unembeddable'").get()!.n).toBe(0);
      expect(db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(set8b('state').lead)!.n).toBe(0);
      console.log(JSON.stringify({ probe: 'R-02-service-no-progress', calls: p.calls.length, result }));
    } finally { runtime.dispose(); abort.abort(); }
  } finally { db.close(); }
}, 60_000);
