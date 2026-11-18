import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { registerVectorFamily, vectorFamily } from '../../src/embedding/vector-family.js';
import { admittedBindings, bindingDescription, bindingMatchesSpace, canStoreInto, eligibleSpaces, getEligibleVector,
  inputFingerprint, labelFor, legacySpaceForBinding, QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE,
  spaceFromAttribution, storeVector, validNormalizedVector, VECTOR_BINDINGS } from '../../src/embedding/vector-space.js';
import { prepareDocumentForSpace, prepareDocumentInput, prepareQueryForSpace, prepareQueryInput,
  QI1_QUERY_INSTRUCTION } from '../../src/embedding/text-preparation.js';
import { bindingCostFor, calibrationForSpace, QWEN3_8B_CALIBRATION, registerNomicCalibration } from '../../src/embedding/space-calibration.js';
import { EXECUTION_BINDINGS } from '../../src/types.js';

const unit = (dims: number) => { const v = new Float32Array(dims); v[0] = 1; return v; };
const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const familyId = 'cp108_foundation_vectors';
function fixture() {
  const db = new Database(':memory:'); opened.push(db); initializeProjectDatabase(db);
  db.exec(`CREATE TABLE cp108_foundation_sources(id INTEGER PRIMARY KEY,content TEXT,status TEXT);
    CREATE TABLE cp108_foundation_vectors(id INTEGER PRIMARY KEY,embedding BLOB,execution_binding TEXT);`);
  if (!vectorFamily(familyId)) registerVectorFamily({
    id: familyId, allowedBindings: ['llamacpp-cuda/q8_0'],
    storage: { kind: 'blob', table: familyId, rowid: 'id', vector: 'embedding', binding: 'execution_binding' },
    sourceTables: ['cp108_foundation_sources'],
    sourceRowidsSql: 'SELECT id AS rowid,status FROM cp108_foundation_sources',
    currentRowidsSql: "SELECT id AS rowid FROM cp108_foundation_sources WHERE status='complete'",
    readSource(db, id) {
      const row = db.query<{ content: string; status: string }, [number]>('SELECT * FROM cp108_foundation_sources WHERE id=?').get(id);
      return row ? { text: row.content, status: row.status, retired: false } : null;
    },
    markComplete(db, id) { db.query("UPDATE cp108_foundation_sources SET status='complete' WHERE id=?").run(id); },
    markPending(db, id) { db.query("UPDATE cp108_foundation_sources SET status='pending' WHERE id=?").run(id); },
    writeVector(db, id, bytes, binding) { db.query('INSERT OR REPLACE INTO cp108_foundation_vectors VALUES (?,?,?)').run(id, bytes, binding); },
    deleteVector(db, id) { db.query('DELETE FROM cp108_foundation_vectors WHERE id=?').run(id); },
    invalidation: [{ name: 'vp_cp108_foundation_content', sourceTable: 'cp108_foundation_sources',
      sql: `CREATE TRIGGER vp_cp108_foundation_content AFTER UPDATE OF content ON cp108_foundation_sources
        WHEN OLD.content IS NOT NEW.content BEGIN DELETE FROM vector_provenance WHERE vec_table='${familyId}' AND vec_rowid=NEW.id; END` }],
  });
  db.exec(vectorFamily(familyId)!.invalidation[0].sql);
  return db;
}

describe('CP-108 W1 binding identity and preparation', () => {
  test('incumbent metadata stays fixed; new producers resolve pairs, unsupported precision remains refused', () => {
    // CP-121's Linux producing label joins the same 8B space (admitted with its G1 evidence); CP-122 resolves Vulkan outside the incumbent table.
    expect(Object.keys(VECTOR_BINDINGS).sort()).toEqual(['cpu/q8', 'webgpu/fp16', 'llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0'].sort());
    const vocabulary: readonly string[] = EXECUTION_BINDINGS;
    expect([...vocabulary].sort()).toEqual([...Object.keys(VECTOR_BINDINGS), 'llamacpp-vulkan/q8_0'].sort());
    expect(bindingDescription('llamacpp-cuda-linux/q8_0')).toMatchObject({ engine: 'llama.cpp', modelId: 'Qwen/Qwen3-Embedding-8B-GGUF',
      mode: 'gpu', dimensions: 1024, textPreparation: 'tq1' });
    expect(labelFor('llamacpp-cuda-linux/q8_0')).toBe(labelFor('llamacpp-cuda/q8_0'));
    expect(admittedBindings('cpu_only')).toEqual(['cpu/q8']);
    expect(admittedBindings('gpu')).toEqual(['webgpu/fp16', 'llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0', 'llamacpp-vulkan/q8_0']);
    expect(bindingDescription('llamacpp-cuda/q8_0')).toMatchObject({ engine: 'llama.cpp', modelId: 'Qwen/Qwen3-Embedding-8B-GGUF',
      mode: 'gpu', dimensions: 1024, textPreparation: 'tq1' });
    expect(bindingDescription('llamacpp-vulkan/q8_0')).toMatchObject({ engine: 'llama.cpp', modelId: 'Qwen/Qwen3-Embedding-8B-GGUF',
      mode: 'gpu', dimensions: 1024, textPreparation: 'tq1' });
    expect(bindingDescription('llamacpp-cuda/q5_k_m')).toBeNull();
    expect(QWEN3_8B_SPACE.label).toBe('Qwen3-Embedding-8B/q8_0/tq1');
    expect(QWEN3_8B_SPACE.spaceId).toBe(`${QWEN3_8B_SPACE.label}@${createHash('sha256').update(JSON.stringify([
      QWEN3_8B_ATTRIBUTION.modelArtifactManifest, QWEN3_8B_ATTRIBUTION.tokenizerArtifactManifest, 1024, 'tq1',
    ])).digest('hex').slice(0, 16)}`);
    expect(spaceFromAttribution(QWEN3_8B_ATTRIBUTION)).toEqual(QWEN3_8B_SPACE);
    expect(spaceFromAttribution(QWEN3_8B_ATTRIBUTION, 768)).toBeNull();
    expect(spaceFromAttribution(QWEN3_8B_ATTRIBUTION, 1024, 'nomic-ai/nomic-embed-text-v1.5')).toBeNull();
    expect(spaceFromAttribution({ ...QWEN3_8B_ATTRIBUTION, modelArtifactManifest: 'another GGUF' })).toBeNull();
    expect(bindingMatchesSpace('webgpu/fp16', QWEN3_8B_SPACE)).toBe(false);
    expect(bindingMatchesSpace('llamacpp-cuda/q8_0', QWEN3_8B_SPACE)).toBe(true);
    expect(legacySpaceForBinding('llamacpp-cuda/q8_0')).toBeNull();
  });
  test('nomic preparation and fingerprints equal the Build N algorithm byte for byte, including Array.map', () => {
    const clean = (text: string) => text.substring(0, 2048).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
    const texts = ['', ' A\nB\t é e\u0301 😀 ', '\uD800lone\uDC00', 'x'.repeat(2047) + '😀tail', 'x'.repeat(2046) + '😀tail'];
    expect(texts.map(prepareDocumentInput)).toEqual(texts.map(t => 'search_document: ' + clean(t)));
    for (const t of texts) {
      expect(prepareDocumentForSpace(t, 'tp1')).toBe('search_document: ' + clean(t));
      expect(prepareQueryInput(t)).toBe('search_query: ' + clean(t));
      expect(inputFingerprint(t)).toBe(createHash('sha256').update('search_document: ' + clean(t)).digest('hex'));
      expect(prepareDocumentForSpace(t, 'tq1')).toBe(clean(t));
      expect(prepareQueryForSpace(t, 'tq1')).toBe(clean(t));
      expect(inputFingerprint(t, QWEN3_8B_SPACE)).toBe(createHash('sha256').update(clean(t)).digest('hex'));
    }
    const wire = prepareQueryForSpace('q'.repeat(3000), 'tq1');
    expect(wire.length).toBe(2048);
    expect((QI1_QUERY_INSTRUCTION + wire).length).toBe(2048 + QI1_QUERY_INSTRUCTION.length);
    expect(() => prepareDocumentForSpace('text', 'unknown')).toThrow('CP108_UNKNOWN_TEXT_PREPARATION');
  });
  test('nomic produced identities use the exact Build N digest recipe in both modes', () => {
    for (const [binding, precision, weights] of [['webgpu/fp16', 'fp16', 'model_fp16.onnx'], ['cpu/q8', 'q8', 'model_quantized.onnx']]) {
      const attribution = { binding, modelArtifactManifest: 'Build N model', tokenizerArtifactManifest: 'Build N tokenizer' };
      const digest = createHash('sha256').update(JSON.stringify(['Build N model', 'Build N tokenizer', 768, 'tp1'])).digest('hex').slice(0, 16);
      expect(spaceFromAttribution(attribution)).toEqual({ kind: 'produced', spaceId: `nomic-embed-text-v1.5/${precision}/tp1@${digest}`,
        label: `nomic-embed-text-v1.5/${precision}/tp1`, modelId: 'nomic-ai/nomic-embed-text-v1.5', weightsFile: weights,
        modelManifest: 'Build N model', tokenizerManifest: 'Build N tokenizer', dimensions: 768, textPreparation: 'tp1' });
    }
  });
  test('derived widths, store, fingerprint and eligibility work in the new space; wrong-width and CPU controls refuse', () => {
    const db = fixture(), text = 'exact source 😀';
    db.query("INSERT INTO cp108_foundation_sources VALUES (1,?,'pending')").run(text);
    const input = { table: familyId, rowid: 1, sourceText: text, attribution: QWEN3_8B_ATTRIBUTION, path: 'batch' as const };
    expect(storeVector(db, { ...input, vector: unit(768) })).toEqual({ stored: false, reason: 'invalid_vector' });
    expect(storeVector(db, { ...input, vector: unit(1024), mode: 'cpu_only' })).toEqual({ stored: false, reason: 'binding_not_admitted' });
    expect(storeVector(db, { ...input, vector: unit(1024) })).toEqual({ stored: true });
    expect(canStoreInto(db, familyId)).toEqual({ allowed: true });
    expect(canStoreInto(db, familyId, 'cpu_only').allowed).toBe(false);
    expect(db.query<{ input_sha256: string }, []>('SELECT input_sha256 FROM vector_provenance').get()!.input_sha256)
      .toBe(inputFingerprint(text, QWEN3_8B_SPACE));
    expect(getEligibleVector(db, familyId, 1, QWEN3_8B_SPACE)).toEqual(unit(1024));
    expect(eligibleSpaces(db, familyId, QWEN3_8B_SPACE, 'cpu_only')).toEqual([]);
    expect(eligibleSpaces(db, familyId, { ...QWEN3_8B_SPACE, spaceId: QWEN3_8B_SPACE.spaceId.replace(/.$/, '0') + '0' })).toEqual([]);
    db.exec("UPDATE cp108_foundation_sources SET content='changed' WHERE id=1");
    expect(getEligibleVector(db, familyId, 1, QWEN3_8B_SPACE)).toBeNull();
    expect(validNormalizedVector(unit(1024), QWEN3_8B_SPACE.dimensions)).toBe(true);
    expect(validNormalizedVector(unit(768), QWEN3_8B_SPACE.dimensions)).toBe(false);
  });
});

describe('CP-108 W1 space/query calibration and binding costs', () => {
  test('exact pair lookup refuses foreign IDs/instructions; the CP §12.1 constants are not re-derived', () => {
    const c = calibrationForSpace(QWEN3_8B_SPACE.spaceId, 'qi1')!;
    expect(c).toBe(QWEN3_8B_CALIBRATION);
    expect([c.searchAdmissionLowerBound.value, c.startMatch.value, c.duplicate.value, c.mergeCoherence.value])
      .toEqual([0.293, 0.503, 0.591, 0.552]);
    expect([c.b2cAdmission.value, c.b2cMeaningLow.value, c.b2cMeaningHigh.value]).toEqual([0.3824114946927753, 0.192, 0.750]);
    expect([c.mode2.novelty.value, c.mode2.semantic.value, c.mode2.activation.value]).toEqual([0.823, 0.192, 0.246]);
    expect(c.queryInstruction).toBe(QI1_QUERY_INSTRUCTION);
    expect(c.mode2.defaultEnabled).toBe(false); expect(c.mode2.calibrated).toBe(false);
    expect(calibrationForSpace(QWEN3_8B_SPACE.spaceId, 'qi2')).toBeNull();
    expect(calibrationForSpace(QWEN3_8B_SPACE.label, 'qi1')).toBeNull();
    expect(calibrationForSpace(QWEN3_8B_SPACE.spaceId + 'foreign', 'qi1')).toBeNull();
  });
  test('nomic is bound explicitly to its verified full descriptor, preserving thresholds and provenance', () => {
    const space = spaceFromAttribution({ binding: 'webgpu/fp16', modelArtifactManifest: 'W1 verified model', tokenizerArtifactManifest: 'W1 verified tokenizer' })!;
    expect(calibrationForSpace(space.spaceId, 'tp1')).toBeNull();
    const record = registerNomicCalibration(space);
    expect(calibrationForSpace(space.spaceId, 'tp1')).toBe(record);
    expect([record.searchAdmissionLowerBound.value, record.startMatch.value, record.duplicate.value, record.mergeCoherence.value])
      .toEqual([0.57, 0.65, 0.75, 0.70]);
    expect(record.searchAdmissionLowerBound.provenance).toContain('fa720c9f');
    expect(() => registerNomicCalibration({ ...space, dimensions: 1024 })).toThrow();
    expect(() => registerNomicCalibration(QWEN3_8B_SPACE)).toThrow();
  });
  test('costs keep nomic at 32/300 s and mark all unmeasured llama timing/unit choices provisional', () => {
    expect(bindingCostFor('webgpu/fp16')).toMatchObject({ perItemMs: 38, unitItems: 32, establishmentPatienceMs: 3540, idleRetirementMs: 300000, provisional: false });
    expect(bindingCostFor('cpu/q8')).toMatchObject({ perItemMs: 300, unitItems: 32, idleRetirementMs: 300000, provisional: false });
    expect(bindingCostFor('llamacpp-cuda/q8_0')).toMatchObject({ provisional: false, perItemMs: 325, idleRetirementMs: 1800000 });
    // CP-108: the measured fill rate is a separate field (status estimates), never the deadline cost perItemMs.
    expect(bindingCostFor('llamacpp-cuda/q8_0')).toMatchObject({ perItemMs: 325, unitItems: 1, establishmentPatienceMs: 8000,
      fillRate: { msPerText: 149, textsPerSecond: 6.70 } });
    expect(bindingCostFor('llamacpp-cuda/q8_0')!.fillRate!.provenance).toContain('8742e07c');
    expect(bindingCostFor('webgpu/fp16')!.fillRate).toBeNull();
    expect(bindingCostFor('cpu/q8')!.fillRate).toBeNull();
    expect(bindingCostFor('llamacpp-cuda/q5_k_m')).toBeNull();
    expect(labelFor('webgpu/fp16')).toBe('nomic-embed-text-v1.5/fp16/tp1');
  });
});
