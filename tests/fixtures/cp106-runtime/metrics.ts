/** CP106 admission arithmetic. Shared by native vector scans and frozen-record replay.
 * No model imports; no reference vectors or input text are logged here. */
export interface ShapeFacts {
  count: number;
  missing: number;
  wrongDimensions: number;
  nonfiniteComponents: number;
  nonunitVectors: number;
  cosines: Array<number | null>;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || !a.length) return NaN;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return NaN;
    dot += x * y; aa += x * x; bb += y * y;
  }
  return aa > 0 && bb > 0 ? dot / Math.sqrt(aa * bb) : NaN;
}

export function scanShape(vectors: readonly (Float32Array | null)[],
  scalars: readonly Float32Array[], dimensions: number): ShapeFacts {
  const out: ShapeFacts = { count: vectors.length, missing: Math.max(0, scalars.length - vectors.length),
    wrongDimensions: 0, nonfiniteComponents: 0, nonunitVectors: 0, cosines: [] };
  for (let i = 0; i < vectors.length; i++) {
    const v = vectors[i];
    if (!v) { out.missing++; out.cosines.push(null); continue; }
    if (v.length !== dimensions) out.wrongDimensions++;
    let norm2 = 0, finite = true;
    for (const x of v) {
      if (!Number.isFinite(x)) { out.nonfiniteComponents++; finite = false; }
      norm2 += x * x;
    }
    if (finite && Math.abs(Math.sqrt(norm2) - 1) > 1e-3) out.nonunitVectors++;
    const c = scalars[i] ? cosine(v, scalars[i]!) : NaN;
    out.cosines.push(Number.isFinite(c) ? c : null);
  }
  return out;
}

/** This exact finite/association predicate also consumes the original Gate0b facts.
 * Replay does NOT assert norms absent from that historical record. */
export function finiteConsistency(facts: Pick<ShapeFacts, 'count' | 'nonfiniteComponents' | 'cosines'>,
  minimum = 0.9999): { pass: boolean; reason: string; minimum: number | null } {
  if (!facts.count || facts.cosines.length !== facts.count) return { pass: false, reason: 'count', minimum: null };
  if (facts.nonfiniteComponents !== 0 || facts.cosines.some(c => c === null || !Number.isFinite(c))) {
    return { pass: false, reason: 'nonfinite', minimum: null };
  }
  const min = Math.min(...facts.cosines as number[]);
  return { pass: min >= minimum, reason: min >= minimum ? 'pass' : 'association_or_parity', minimum: min };
}

export function shapeAdmission(facts: ShapeFacts) {
  const consistency = finiteConsistency(facts);
  return { ...consistency, pass: consistency.pass && facts.missing === 0
    && facts.wrongDimensions === 0 && facts.nonunitVectors === 0 };
}

export function scalarParity(cosines: readonly number[]) {
  const finite = cosines.length > 0 && cosines.every(Number.isFinite);
  const mean = finite ? cosines.reduce((a, b) => a + b, 0) / cosines.length : null;
  const min = finite ? Math.min(...cosines) : null;
  return { count: cosines.length, mean, min, pass: finite && mean! >= 0.9999 && min! >= 0.999 };
}

export function distribution(values: readonly number[]) {
  if (!values.length || values.some(v => !Number.isFinite(v) || v < 0)) throw new Error('finite nonnegative samples required');
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
  return { n: sorted.length, min: sorted[0]!, p50: quantile(0.5), p95: quantile(0.95), max: sorted.at(-1)! };
}

/** A fresh election's persisted issuance, not earlier interpreter qualification. */
export function coldElectionTiming(callStartedAtMs: number, firstVectorAtMs: number,
  record: { supervisorGeneration: number; issuedAtMs: number }) {
  if (record.supervisorGeneration !== 1 || ![callStartedAtMs, firstVectorAtMs, record.issuedAtMs].every(Number.isSafeInteger)
    || record.issuedAtMs < callStartedAtMs || firstVectorAtMs < record.issuedAtMs) {
    throw new Error('cold sample requires a fresh generation issued during this call');
  }
  return { callStartedAtMs, electionIssuedAtMs: record.issuedAtMs, firstVectorAtMs,
    elapsedMs: firstVectorAtMs - record.issuedAtMs, timingOrigin: 'real generation issuedAtMs' };
}

/** gate0b-batch-console.txt ends in a truncated CPU object. Extract ONLY the
 * balanced, complete named object, never invent the missing tail. */
export function completeObjectField(text: string, field: string): any {
  const key = text.indexOf(JSON.stringify(field));
  if (key < 0) throw new Error('frozen record field missing');
  const start = text.indexOf('{', key + field.length + 2);
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i >= 0 && i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error('frozen record object incomplete');
}

export function replayGate0b(text: string) {
  const gpu = completeObjectField(text, 'webgpu_fp16');
  const replay = (shape: any) => finiteConsistency({ count: shape.dims[0],
    nonfiniteComponents: shape.nonfinite_pooled,
    cosines: shape.cos_batch_vs_scalar.map((c: unknown) => typeof c === 'number' && Number.isFinite(c) ? c : null) });
  return { scope: 'original frozen Qwen3 record; finite/association predicate only; NOT a fresh model run or norm proof',
    mixed: replay(gpu.mixed_lengths), equal: replay(gpu.equal_lengths) };
}
