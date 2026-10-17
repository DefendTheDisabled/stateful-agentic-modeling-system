// CP-stm-081 Phase 3 — SYNTHETIC in-memory fixtures for the evaluation-pipeline tests (no real grade, pool or purpose data).
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1) — fixed virtual source roots for the canonical-path loader; `post_write_readback`
//   and `as_of_ms` knobs; token provider shape { tokens, token_sources }; `tokens_estimated` on loaded calls.
// Edited by: Associate-Fable 2026-10-12 (fix 2) — two sources with different pools roots and run roots (per-source SourceRoots).
// Edited by: Associate-Fable 2026-10-12T13:53-05:00 — status-coverage disposition (CP v0.3.18): `finalOf` writes the DECLARED
//   status_role by existence test (an explicit null stays null = UNKNOWN under status_matters; undeclared → 'current guidance').
import { resolve } from 'node:path';
import type { FinalGradesFile, Grade, KeysFile, LoadedCall, ManifestCall, PoolFile, PurposeMeta, StatusRole, Split } from './types.js';
import type { SourceRoots } from './grades-loader.js';

export const PROJECT_UUID = '00000000-0000-4000-8000-00000000000a';
export const eid = (seq: number): string => `${PROJECT_UUID}:${seq}`;

export interface SynthEntry { seq: number; grade: Grade; status_role?: StatusRole | null; tokens?: number; token_source?: 'stored' | 'estimated'; expected?: boolean; unknown?: boolean }
export interface SynthCall {
  key: string;
  split: Split;
  project?: string;
  N: number;
  query?: string;
  as_of_ms?: number;
  caller?: string;
  caller_class?: 'state-manager' | 'other';
  kind?: PurposeMeta['final']['kind'];
  absence_check?: boolean;
  family?: string;
  /** Explicitly reviewed post-write readback (second one-entry disjunct); omit to leave it undeclared. */
  post_write_readback?: boolean;
  purpose_basis?: string;
  limited?: boolean;
  status_matters?: boolean;
  entries: SynthEntry[];
  /** Delivered order per list (entry seqs, ranks 1..k). */
  orders: Record<string, number[]>;
}

export const D_of = (N: number): number => Math.min(N, 20);
export const AS_OF_MS = 1756728000000;   // 2026-09-01T12:00:00.000Z
export const asOfIso = (ms: number): string => new Date(ms).toISOString();

/** An entry is a manifest expected entry if flagged, or if no list delivers it (that is how such entries enter a real pool). */
export const isExpected = (c: SynthCall, e: SynthEntry): boolean => e.expected === true || !Object.values(c.orders).some((seqs) => seqs.includes(e.seq));

export function manifestOf(c: SynthCall): ManifestCall {
  const asOf = c.as_of_ms ?? AS_OF_MS;
  return {
    call_key: c.key, split: c.split, project: c.project ?? 'state-model', project_uuid: PROJECT_UUID, as_of: asOfIso(asOf), as_of_ms: asOf,
    query: c.query ?? `query ${c.key}`, N: c.N, D: D_of(c.N), filters: {}, include_archived: false,
    expected_entry_ids: c.entries.filter((e) => isExpected(c, e)).map((e) => eid(e.seq)),
    unknown_eligibility_ids: c.entries.filter((e) => e.unknown).map((e) => eid(e.seq)),
  };
}

export function poolOf(c: SynthCall): PoolFile {
  const sources: Record<number, Array<{ list: string; rank?: number }>> = {};
  for (const e of c.entries) sources[e.seq] = [];
  for (const [list, seqs] of Object.entries(c.orders)) seqs.forEach((seq, i) => { (sources[seq] ??= []).push({ list, rank: i + 1 }); });
  for (const e of c.entries) if (isExpected(c, e)) sources[e.seq].push({ list: 'expected' });
  return {
    format: 'cp081-pool/1', call_key: c.key, split: c.split, project: c.project ?? 'state-model', N: c.N, D: D_of(c.N), as_of: asOfIso(c.as_of_ms ?? AS_OF_MS), round: 1,
    reconstruction_limited: c.limited ?? false, content_changed_after_call: 0, uncertain: [],
    entries: c.entries.map((e) => ({ entry_id: eid(e.seq), sources: sources[e.seq] })),
  };
}

export const handleOf = (i: number): string => `E${String(i + 1).padStart(2, '0')}`;

export function keysOf(c: SynthCall): KeysFile {
  const sorted = [...c.entries].sort((a, b) => a.seq - b.seq);
  return { call_key: c.key, seed: 7, round: 1, entries: sorted.map((e, i) => ({ handle: handleOf(i), entry_id: eid(e.seq), display_id: `${c.project ?? 'state-model'}:${e.seq}` })) };
}

/**
 * Status role written to the synthetic final: under status_matters the entry's DECLARED value — an explicit `status_role: null`
 * stays null (UNKNOWN, as the real frozen files carry it) — and only an undeclared property defaults to 'current guidance';
 * under status_matters false always null (N/A). Existence test, not `??`, so a declared null reaches the loader as JSON null.
 */
export const synthRole = (sm: boolean, e: SynthEntry): StatusRole | null => (sm ? (Object.hasOwn(e, 'status_role') ? (e.status_role as StatusRole | null) : 'current guidance') : null);

export function finalOf(c: SynthCall): FinalGradesFile {
  const sm = c.status_matters ?? false;
  const k = keysOf(c);
  return {
    format: 'cp081-final-grades/1', call_key: c.key, split: c.split, project: c.project ?? 'state-model', status_matters: sm,
    reconstruction_limited: c.limited ?? false, content_changed_after_call: 0,
    entries: k.entries.map((ke) => {
      const e = c.entries.find((x) => eid(x.seq) === ke.entry_id)!;
      return { handle: ke.handle, entry_id: ke.entry_id, display_id: ke.display_id, grade: e.grade, status_role: synthRole(sm, e), reason: e.grade ? 'synthetic' : '', resolution: 'unsampled', sampled: false };
    }),
  };
}

export function purposeOf(c: SynthCall): PurposeMeta {
  return {
    call_key: c.key, split: c.split === 'held-out' ? 'heldout' : c.split, project: c.project ?? 'state-model', caller: c.caller ?? 'state-manager', caller_class: c.caller_class ?? 'state-manager', family: c.family ?? 'F001',
    final: { kind: c.kind ?? 'known entry', secondary_kind: null, purpose_basis: c.purpose_basis ?? 'stated', absence_check: c.absence_check ?? false, ...(c.post_write_readback !== undefined ? { post_write_readback: c.post_write_readback } : {}) },
  };
}

/** Token provider result: latest stored estimated_tokens (synthetic), with the writer-estimator marker where declared. */
export function tokensOf(c: SynthCall): { tokens: Record<string, number>; token_sources: Record<string, 'stored' | 'estimated'> } {
  return {
    tokens: Object.fromEntries(c.entries.map((e) => [eid(e.seq), e.tokens ?? 100])),
    token_sources: Object.fromEntries(c.entries.map((e) => [eid(e.seq), e.token_source ?? 'stored'])),
  };
}

/** A LoadedCall built directly (bypassing the loader) for metric tests. */
export function loadedOf(c: SynthCall): LoadedCall {
  const m = manifestOf(c), pool = poolOf(c), fin = finalOf(c);
  const grades = new Map(fin.entries.map((g) => [g.entry_id, { entry_id: g.entry_id, handle: g.handle, display_id: g.display_id, grade: g.grade, status_role: g.status_role }]));
  const t = tokensOf(c);
  return { key: c.key, split: c.split, project: m.project, N: c.N, D: m.D, query: m.query, manifest: m, purpose: purposeOf(c), pool, grades, status_matters: fin.status_matters, limited: pool.reconstruction_limited, unknown_eligibility: new Set(m.unknown_eligibility_ids), tokens: new Map(Object.entries(t.tokens)), tokens_estimated: Object.values(t.token_sources).filter((s) => s === 'estimated').length, provenance: [], amendments_applied: [] };
}

export const bytesOf = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v, null, 1) + '\n');

/** An in-memory file system with a read counter: the spy the seal tests rely on. */
export class MemFs {
  files = new Map<string, Uint8Array>();
  reads: string[] = [];
  put(path: string, v: unknown | Uint8Array): void { this.files.set(path, v instanceof Uint8Array ? v : bytesOf(v)); }
  read = (path: string): Uint8Array => {
    this.reads.push(path);
    const b = this.files.get(path);
    if (!b) throw new Error(`ENOENT ${path}`);
    return b;
  };
}

/**
 * Fixed virtual source roots for the in-memory tests (resolved, so they match what the loader builds): two sources with
 * DIFFERENT pools roots and run roots, mirroring the real round-1 / round-1-ext1 layout. Keys starting 'CM0'/'HM0' belong to
 * the ext source in these tests; everything else to base.
 */
export const VROOT = resolve('/cp081-virtual');
export const EXT_KEYS = /^(CM0|HM0)/;
export const sources: SourceRoots = {
  sources: {
    base: { poolsRoot: resolve(VROOT, 'pools', 'round-1'), runRoot: resolve(VROOT, 'runs', 'round-1') },
    ext: { poolsRoot: resolve(VROOT, 'pools', 'round-1-ext1'), runRoot: resolve(VROOT, 'runs', 'round-1-ext1') },
  },
  sourceOf: (key) => (EXT_KEYS.test(key) ? 'ext' : 'base'),
};
const rootsOf = (key: string) => sources.sources[sources.sourceOf(key) as string];
export const paths = {
  pool: (key: string) => resolve(rootsOf(key).poolsRoot, `${key}.json`),
  keys: (key: string) => resolve(rootsOf(key).runRoot, 'keys', `${key}.json`),
  final: (key: string) => resolve(rootsOf(key).runRoot, 'final', `${key}.json`),
  amend: (name: string) => resolve(VROOT, 'amend', `${name}.json`),
};

/** Write a synthetic call's three files into the memory fs at their canonical paths. */
export function putCall(fs: MemFs, c: SynthCall): void {
  fs.put(paths.pool(c.key), poolOf(c));
  fs.put(paths.keys(c.key), keysOf(c));
  fs.put(paths.final(c.key), finalOf(c));
}
