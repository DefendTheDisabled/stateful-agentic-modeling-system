// CP-stm-081 Phase 3 — sealed per-call grade loader: manifest + pool + keys + final grades, validated against each other,
// with ordered amendments applied as an overlay (base bytes never edited) and SHA-256 provenance for every file read.
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1, machine clock in raw/fix1/receipt.json) — F2: resources are bound to canonical
//   per-key paths built from fixed source roots inside the loader (no path callbacks), and every key's resources and every
//   amendment source are resolved and sealed as one batch BEFORE the first read, so a correct hash never authorizes a misrouted
//   held-out file; F4: amendment sources are classified in one global pass and read in a second; tokens are documented as the
//   LATEST stored estimated_tokens with the writer-estimator fallback for NULL (counted), never call-time or wire tokens;
//   purpose flag `final.post_write_readback` (one-entry rule) is validated when present and reported undeclared when absent.
// Edited by: Associate-Fable 2026-10-12T13:53-05:00 — status-coverage disposition (CP v0.3.18, Principal msg0358): `status_role`
//   must be an own property on every final entry; an explicit JSON null under `status_matters: true` loads as UNKNOWN (null,
//   never imputed), under false it stays N/A; an absent property, a non-null invalid role, a null/absent grade or a non-boolean
//   `status_matters` are refused as before (no generic loosening). The loaded `status_role` is the file's value.
// Edited by: Associate-Fable 2026-10-12 (fix 2, machine clock in raw/fix2/receipt.json) — SourceRoots is PER SOURCE
//   ({ poolsRoot, runRoot } per source id): the real layout keeps round-1 and round-1-ext1 pools in two protected directories,
//   which a single poolsRoot could not represent. canonicalResources/assertInventoryBound re-derive every key's roots from the
//   director's sourceOf; a resource claiming another source, or sitting under another source's pools/run root, is refused before IO.
//
// Trust boundary (explicit, not infallible): the injected `readFile` is trusted to return the bytes of the path it is given,
// and the source roots are trusted to be the frozen grading runs the director named. The loader guarantees that no path
// outside the canonical inventory for the sealed keys is ever handed to the reader; it does not defend against a reader that
// lies about which file it opened, nor against replacing this module. That is the whole claim.
import { createHash } from 'node:crypto';
import { basename, dirname, resolve, sep } from 'node:path';
import {
  PURPOSE_KINDS, STATUS_ROLES,
  type AmendmentLogEntry, type AmendmentSource, type FileProvenance, type FinalGradesFile, type Grade, type GradeAmendment,
  type KeysFile, type LoadedCall, type LoadedGrade, type ManifestCall, type PoolFile, type PurposeMeta, type Split, type StatusRole,
} from './types.js';
import type { Seal } from './seal.js';

export class LoaderError extends Error {
  constructor(message: string) { super(message); this.name = 'LoaderError'; }
}

export type ReadFile = (path: string) => Uint8Array;

/**
 * Fixed source roots, PER SOURCE: each grade source (e.g. base = round-1, ext = round-1-ext1) has its own pools directory and
 * its own grading-run root (the real layout: queries/pools/round-1/ + grading-runs/round-1/, queries/pools/round-1-ext1/ +
 * grading-runs/round-1-ext1/). Paths are built from these only; the source of a key comes from the settled inclusion
 * (`sourceOf`), never from file content.
 */
export interface SourceRoots {
  sources: Record<string, { poolsRoot: string; runRoot: string }>;
  sourceOf: (key: string) => string | null;
}

/** A canonical resource: one role of one call, at the only path the loader will ever open for it. */
export interface Resource { key: string; split: Split; source: string; role: 'pool' | 'keys' | 'final'; path: string }

export interface LoaderConfig {
  seal: Seal;
  manifest: Record<string, ManifestCall>;
  purposes: Record<string, PurposeMeta>;
  sources: SourceRoots;
  readFile: ReadFile;
  /** Declared SHA-256 (hex, any case) for a path — e.g. from the run's HASHES.txt — or null when none is declared. A mismatch is an error. */
  expectedSha256?: (path: string) => string | null;
  /**
   * Token count per pooled entry: the LATEST stored `estimated_tokens` of the entry, with the writer estimator substituted
   * where the stored value is NULL (the provider reports which, via `token_sources`). These are storage estimates, not
   * call-time packet text and not provider wire tokenization. Every requested id must be present and finite.
   */
  tokens: (key: string, entryIds: string[]) => { tokens: Record<string, number>; token_sources?: Record<string, 'stored' | 'estimated'> };
  amendmentSources: AmendmentSource[];
  /** Parses one amendment file into records (the file contract is the adapter's; see evidence report). */
  parseAmendments: (file: string, bytes: Uint8Array) => GradeAmendment[];
}

export interface LoadResult {
  calls: Map<string, LoadedCall>;
  /** Amendment sources the seal deferred (held-only in calibration mode): not opened, not hashed. */
  deferredAmendmentSources: AmendmentSource[];
  amendmentLog: AmendmentLogEntry[];
  provenance: FileProvenance[];
  /** Every path handed to readFile, in order. */
  reads: string[];
  /** The canonical resources this batch was bound to, in read order. */
  inventory: Resource[];
}

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex').toUpperCase();
export const normalizeSplit = (s: unknown): Split | null => (s === 'calibration' ? 'calibration' : s === 'held-out' || s === 'heldout' ? 'held-out' : null);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isGrade = (v: unknown): v is Grade => v === 0 || v === 1 || v === 2;
const isRole = (v: unknown): v is StatusRole => STATUS_ROLES.includes(v as StatusRole);
function fail(msg: string): never { throw new LoaderError(msg); }

const KEY_RE = /^[A-Z]{2}\d{1,4}$/;
const assertKeyShape = (key: string): void => { if (!KEY_RE.test(key)) fail(`${key}: call key must match ${KEY_RE} (it is used as a file name)`); };

function rootsOf(sources: SourceRoots, key: string): { source: string; poolsRoot: string; runRoot: string } {
  const src = sources.sourceOf(key);
  if (src === null) fail(`${key}: no grade source assigned (not an included call)`);
  const roots = sources.sources?.[src as string];
  if (!roots || typeof roots.poolsRoot !== 'string' || !roots.poolsRoot || typeof roots.runRoot !== 'string' || !roots.runRoot) fail(`${key}: source '${src}' has no { poolsRoot, runRoot }`);
  return { source: src as string, poolsRoot: resolve(roots.poolsRoot), runRoot: resolve(roots.runRoot) };
}

/** The only paths the loader ever opens for a key: <source.poolsRoot>/<KEY>.json, <source.runRoot>/keys/<KEY>.json, <source.runRoot>/final/<KEY>.json. */
export function canonicalResources(sources: SourceRoots, key: string, split: Split): Resource[] {
  assertKeyShape(key);
  const { source, poolsRoot, runRoot } = rootsOf(sources, key);
  return [
    { key, split, source, role: 'pool', path: resolve(poolsRoot, `${key}.json`) },
    { key, split, source, role: 'keys', path: resolve(runRoot, 'keys', `${key}.json`) },
    { key, split, source, role: 'final', path: resolve(runRoot, 'final', `${key}.json`) },
  ];
}

/**
 * Re-derives each resource's canonical directory from the director's `sourceOf(key)` and checks that every path names its
 * own key, lies inside the declared roots, and sits exactly in that canonical directory (the misroute check). A pool file
 * under another source's pools root, or a final under another source's run, is refused before IO.
 */
export function assertInventoryBound(sources: SourceRoots, inventory: Resource[]): void {
  const roots = Object.values(sources.sources ?? {}).flatMap((s) => [resolve(s.poolsRoot), resolve(s.runRoot)]);
  const under = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
  for (const r of inventory) {
    if (basename(r.path) !== `${r.key}.json`) fail(`${r.key}/${r.role}: path ${r.path} does not name the key — refused before IO`);
    if (!roots.some((root) => under(r.path, root))) fail(`${r.key}/${r.role}: path ${r.path} lies outside the fixed source roots — refused before IO`);
    const own = rootsOf(sources, r.key);
    if (r.source !== own.source) fail(`${r.key}/${r.role}: resource claims source '${r.source}' but the inclusion assigns '${own.source}' — refused before IO`);
    const expectedDir = r.role === 'pool' ? own.poolsRoot : resolve(own.runRoot, r.role);
    if (resolve(dirname(r.path)) !== expectedDir) fail(`${r.key}/${r.role}: path ${r.path} is not under its canonical directory ${expectedDir} — refused before IO`);
  }
}

/** Proposed amendment file contract `cp081-grade-amendments/1` (see evidence report; to be confirmed against the real file). */
export function parseAmendmentsJson(file: string, bytes: Uint8Array): GradeAmendment[] {
  let doc: unknown;
  try { doc = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { return fail(`${file}: not valid JSON (${(e as Error).message})`); }
  if (!isObj(doc) || doc.format !== 'cp081-grade-amendments/1') fail(`${file}: format must be cp081-grade-amendments/1`);
  const arr = (doc as Record<string, unknown>).amendments;
  if (!Array.isArray(arr)) return fail(`${file}: amendments must be an array`);
  return arr.map((a, i) => {
    if (!isObj(a)) return fail(`${file}: amendments[${i}] must be an object`);
    if (!isPosInt(a.seq)) fail(`${file}: amendments[${i}].seq must be a positive integer`);
    if (typeof a.call_key !== 'string' || !a.call_key) fail(`${file}: amendments[${i}].call_key missing`);
    if (typeof a.handle !== 'string' || !a.handle) fail(`${file}: amendments[${i}].handle missing`);
    if (a.field !== 'grade' && a.field !== 'status_role') fail(`${file}: amendments[${i}].field must be 'grade' or 'status_role'`);
    const check = (v: unknown, what: string) => {
      if (a.field === 'grade' ? !isGrade(v) : !(v === null || isRole(v))) fail(`${file}: amendments[${i}].${what} is not a valid ${a.field} value (${String(v)})`);
    };
    check(a.old, 'old'); check(a.new, 'new');
    if (a.old === a.new) fail(`${file}: amendments[${i}] changes nothing (old = new = ${String(a.old)})`);
    if (typeof a.by !== 'string' || !a.by.trim()) fail(`${file}: amendments[${i}].by missing`);
    if (typeof a.reason !== 'string' || !a.reason.trim()) fail(`${file}: amendments[${i}].reason missing`);
    return { seq: a.seq as number, call_key: a.call_key as string, handle: a.handle as string, field: a.field as 'grade' | 'status_role', old: a.old as Grade | StatusRole | null, new: a.new as Grade | StatusRole | null, by: a.by as string, reason: a.reason as string, source: { file, sha256: null } };
  });
}

function parseJson(bytes: Uint8Array, path: string): unknown {
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { return fail(`${path}: not valid JSON (${(e as Error).message})`); }
}

function validatePool(v: unknown, key: string, m: ManifestCall, path: string): PoolFile {
  if (!isObj(v)) return fail(`${path}: pool must be an object`);
  if (v.format !== 'cp081-pool/1') fail(`${path}: format must be cp081-pool/1 (got ${String(v.format)})`);
  if (v.call_key !== key) fail(`${path}: call_key ${String(v.call_key)} ≠ ${key}`);
  if (normalizeSplit(v.split) !== m.split) fail(`${path}: split ${String(v.split)} ≠ manifest ${m.split}`);
  if (v.project !== m.project) fail(`${path}: project ${String(v.project)} ≠ manifest ${m.project}`);
  if (v.N !== m.N || v.D !== m.D) fail(`${path}: N/D ${String(v.N)}/${String(v.D)} ≠ manifest ${m.N}/${m.D}`);
  if (typeof v.reconstruction_limited !== 'boolean') fail(`${path}: reconstruction_limited must be boolean`);
  if (!Array.isArray(v.entries)) return fail(`${path}: entries must be an array`);
  const ids = new Set<string>();
  const ranksByList = new Map<string, number[]>();
  const expectedMarked = new Set<string>();
  v.entries.forEach((e, i) => {
    if (!isObj(e) || typeof e.entry_id !== 'string' || !e.entry_id) fail(`${path}: entries[${i}] needs entry_id`);
    const id = (e as { entry_id: string }).entry_id;
    if (ids.has(id)) fail(`${path}: entry ${id} listed twice`);
    ids.add(id);
    const sources = (e as Record<string, unknown>).sources;
    if (!Array.isArray(sources) || sources.length === 0) fail(`${path}: entry ${id} has no sources`);
    for (const s of sources as unknown[]) {
      if (!isObj(s) || typeof s.list !== 'string') fail(`${path}: entry ${id} has a source without a list name`);
      const list = (s as { list: string }).list;
      if (list === 'expected') { if ((s as Record<string, unknown>).rank !== undefined) fail(`${path}: entry ${id} expected source carries a rank`); expectedMarked.add(id); continue; }
      const rank = (s as Record<string, unknown>).rank;
      if (!isPosInt(rank) || rank > m.D) fail(`${path}: entry ${id} list ${list} rank ${String(rank)} is not an integer in 1..D=${m.D}`);
      (ranksByList.get(list) ?? ranksByList.set(list, []).get(list)!).push(rank);
    }
  });
  for (const [list, ranks] of ranksByList) {
    const sorted = [...ranks].sort((a, b) => a - b);
    sorted.forEach((r, i) => { if (r !== i + 1) fail(`${path}: list ${list} ranks are not contiguous 1..k (saw ${sorted.join(',')})`); });
  }
  for (const id of m.expected_entry_ids) {
    if (!ids.has(id)) fail(`${path}: manifest expected entry ${id} is not in the pool`);
    if (!expectedMarked.has(id)) fail(`${path}: manifest expected entry ${id} lacks an 'expected' source`);
  }
  for (const id of expectedMarked) if (!m.expected_entry_ids.includes(id)) fail(`${path}: entry ${id} carries an 'expected' source but the manifest does not list it`);
  for (const id of m.unknown_eligibility_ids) if (!ids.has(id)) fail(`${path}: manifest unknown-eligibility entry ${id} is not in the pool`);
  return v as unknown as PoolFile;
}

function validateKeys(v: unknown, key: string, poolIds: Set<string>, path: string): KeysFile {
  if (!isObj(v)) return fail(`${path}: keys must be an object`);
  if (v.call_key !== key) fail(`${path}: call_key ${String(v.call_key)} ≠ ${key}`);
  if (!Array.isArray(v.entries)) return fail(`${path}: entries must be an array`);
  const handles = new Set<string>(), ids = new Set<string>();
  v.entries.forEach((e, i) => {
    if (!isObj(e) || typeof e.handle !== 'string' || typeof e.entry_id !== 'string' || typeof e.display_id !== 'string') fail(`${path}: entries[${i}] needs handle, entry_id, display_id`);
    const h = (e as { handle: string }).handle, id = (e as { entry_id: string }).entry_id;
    if (handles.has(h)) fail(`${path}: handle ${h} appears twice`);
    if (ids.has(id)) fail(`${path}: entry ${id} appears twice`);
    handles.add(h); ids.add(id);
    if (!poolIds.has(id)) fail(`${path}: handle ${h} maps to ${id}, which is not in the pool`);
  });
  for (const id of poolIds) if (!ids.has(id)) fail(`${path}: pool entry ${id} has no handle`);
  return v as unknown as KeysFile;
}

function validateFinal(v: unknown, key: string, m: ManifestCall, pool: PoolFile, keys: KeysFile, path: string): FinalGradesFile {
  if (!isObj(v)) return fail(`${path}: final grades must be an object`);
  if (v.format !== 'cp081-final-grades/1') fail(`${path}: format must be cp081-final-grades/1 (got ${String(v.format)})`);
  if (v.call_key !== key) fail(`${path}: call_key ${String(v.call_key)} ≠ ${key}`);
  if (normalizeSplit(v.split) !== m.split) fail(`${path}: split ${String(v.split)} ≠ manifest ${m.split}`);
  if (v.project !== m.project) fail(`${path}: project ${String(v.project)} ≠ manifest ${m.project}`);
  if (typeof v.status_matters !== 'boolean') fail(`${path}: status_matters must be boolean`);
  if (v.reconstruction_limited !== null && v.reconstruction_limited !== pool.reconstruction_limited) fail(`${path}: reconstruction_limited ${String(v.reconstruction_limited)} ≠ pool ${pool.reconstruction_limited}`);
  if (!Array.isArray(v.entries)) return fail(`${path}: entries must be an array`);
  const byHandle = new Map(keys.entries.map((e) => [e.handle, e] as const));
  const graded = new Set<string>();
  v.entries.forEach((g, i) => {
    if (!isObj(g)) return fail(`${path}: entries[${i}] must be an object`);
    const k = byHandle.get(g.handle as string);
    if (!k) fail(`${path}: entries[${i}] handle ${String(g.handle)} is not in keys/${key}.json`);
    if (g.entry_id !== k!.entry_id) fail(`${path}: handle ${k!.handle} maps to ${String(g.entry_id)} but keys say ${k!.entry_id}`);
    if (graded.has(k!.entry_id)) fail(`${path}: entry ${k!.entry_id} graded twice`);
    graded.add(k!.entry_id);
    if (!Object.hasOwn(g, 'grade')) fail(`${path}: handle ${k!.handle}: grade is missing (not a zero)`);
    if (!isGrade(g.grade)) fail(`${path}: handle ${k!.handle} grade ${String(g.grade)} is not 0, 1 or 2`);
    // CP v0.3.18 disposition: `status_role` must be PRESENT (own property) on every entry. Under status_matters true a JSON
    // null is UNKNOWN (kept as null, never imputed); under false null is N/A. Any non-null value must be a known role; under
    // false no role may be set. An absent property is refused in both cases — the new null allowance is not an absence allowance.
    if (!Object.hasOwn(g, 'status_role')) fail(`${path}: handle ${k!.handle}: status_role is missing (absent property; an explicit null is required even when status does not matter)`);
    if (g.status_role !== null && !isRole(g.status_role)) fail(`${path}: handle ${k!.handle}: status_role ${String(g.status_role)} is not ${STATUS_ROLES.map((r) => `'${r}'`).join(' | ')} or null`);
    if (!v.status_matters && g.status_role !== null) fail(`${path}: handle ${k!.handle}: status_role set although status_matters is false`);
  });
  for (const e of pool.entries) if (!graded.has(e.entry_id)) fail(`${path}: pool entry ${e.entry_id} has no grade`);
  return v as unknown as FinalGradesFile;
}

function validatePurpose(p: unknown, key: string, m: ManifestCall): PurposeMeta {
  if (!isObj(p)) return fail(`${key}: purpose metadata missing`);
  if (p.call_key !== key) fail(`${key}: purpose record call_key ${String(p.call_key)}`);
  if (normalizeSplit(p.split) !== m.split) fail(`${key}: purpose split ${String(p.split)} ≠ manifest ${m.split}`);
  if (p.project !== m.project) fail(`${key}: purpose project ${String(p.project)} ≠ manifest ${m.project}`);
  if (p.caller_class !== 'state-manager' && p.caller_class !== 'other') fail(`${key}: caller_class must be 'state-manager' or 'other' (got ${String(p.caller_class)})`);
  if (typeof p.caller !== 'string' || !p.caller) fail(`${key}: caller missing`);
  if (typeof p.family !== 'string' || !p.family) fail(`${key}: family missing`);
  const f = p.final;
  if (!isObj(f)) return fail(`${key}: purpose.final missing`);
  if (!PURPOSE_KINDS.includes(f.kind as never)) fail(`${key}: purpose kind ${String(f.kind)} is not one of ${PURPOSE_KINDS.join(' | ')}`);
  if (f.secondary_kind !== null && f.secondary_kind !== undefined && !PURPOSE_KINDS.includes(f.secondary_kind as never)) fail(`${key}: secondary_kind ${String(f.secondary_kind)} invalid`);
  if (typeof f.purpose_basis !== 'string') fail(`${key}: purpose_basis missing`);
  if (typeof f.absence_check !== 'boolean') fail(`${key}: absence_check must be boolean`);
  if (f.post_write_readback !== undefined && typeof f.post_write_readback !== 'boolean') fail(`${key}: final.post_write_readback must be boolean when declared`);
  return p as unknown as PurposeMeta;
}

/**
 * Load the named calls through the seal. Order of operations (the seal contract):
 *   1. every requested key is sealed and its canonical resources are built and bound (no IO);
 *   2. every amendment source is decided on its declared keys (no IO) — all of them, before any is opened;
 *   3. the approved amendment sources are read; 4. each call's pool → keys → final → tokens → amendments.
 * A denial anywhere in 1–2 therefore happens with zero reads.
 */
export function loadCalls(cfg: LoaderConfig, keys: string[]): LoadResult {
  const reads: string[] = [];
  const provenance: FileProvenance[] = [];
  const read = (role: FileProvenance['role'], path: string): Uint8Array => {
    reads.push(path);
    const bytes = cfg.readFile(path);
    if (!(bytes instanceof Uint8Array)) fail(`${path}: reader must return bytes`);
    const sha = sha256Hex(bytes);
    const expected = cfg.expectedSha256?.(path) ?? null;
    if (expected !== null && expected.toUpperCase() !== sha) fail(`${path}: SHA-256 ${sha} ≠ declared ${expected.toUpperCase()}`);
    provenance.push({ role, path, sha256: sha, bytes: bytes.byteLength });
    return bytes;
  };

  // 1. Seal every requested key and bind its canonical resources BEFORE any IO.
  const splits = new Map<string, Split>();
  const inventory: Resource[] = [];
  for (const key of keys) {
    if (typeof key !== 'string') fail('call key must be a string');
    if (splits.has(key)) fail(`${key}: requested twice`);
    const split = cfg.seal.assertReadable(key);
    const m = cfg.manifest[key];
    if (!m) fail(`${key}: not in the manifest`);
    if (m.split !== split) fail(`${key}: manifest split ${m.split} ≠ inclusion split ${split}`);
    splits.set(key, split);
    inventory.push(...canonicalResources(cfg.sources, key, split));
  }
  assertInventoryBound(cfg.sources, inventory);
  for (const key of keys) validatePurpose(cfg.purposes[key], key, cfg.manifest[key]);

  // 2. Decide EVERY amendment source on its declared keys BEFORE any IO (global pass); open none yet.
  const deferred: AmendmentSource[] = [];
  const approved: AmendmentSource[] = [];
  for (const src of cfg.amendmentSources) {
    if (cfg.seal.amendmentSourceDecision(src) === 'deferred-by-seal') deferred.push(src); else approved.push(src);
  }

  // 3. Read the approved amendment sources (second pass).
  const amendments: GradeAmendment[] = [];
  const seqs = new Set<number>();
  for (const src of approved) {
    const bytes = read('amendments', src.file);
    const sha = provenance[provenance.length - 1].sha256;
    for (const a of cfg.parseAmendments(src.file, bytes)) {
      if (!src.call_keys.includes(a.call_key)) fail(`${src.file}: amendment seq ${a.seq} targets ${a.call_key}, which the source did not declare (declared: ${src.call_keys.join(', ')})`);
      if (!(a.call_key in cfg.manifest)) fail(`${src.file}: amendment seq ${a.seq} targets ${a.call_key}, not an included call`);
      if (seqs.has(a.seq)) fail(`${src.file}: amendment seq ${a.seq} is not unique across sources`);
      seqs.add(a.seq);
      amendments.push({ ...a, source: { file: src.file, sha256: sha } });
    }
  }
  amendments.sort((a, b) => a.seq - b.seq);
  const touched = new Set<string>();
  for (const a of amendments) {
    const t = `${a.call_key}|${a.handle}|${a.field}`;
    if (touched.has(t)) fail(`amendments: ${a.call_key} ${a.handle} ${a.field} is amended twice (seq ${a.seq}) — double amendment refused`);
    touched.add(t);
  }

  // 4. Per call: pool → keys → final → tokens → amendments, at the bound canonical paths only.
  const calls = new Map<string, LoadedCall>();
  const amendmentLog: AmendmentLogEntry[] = [];
  for (const key of keys) {
    const m = cfg.manifest[key];
    const purpose = cfg.purposes[key];
    const res = Object.fromEntries(inventory.filter((r) => r.key === key).map((r) => [r.role, r.path])) as Record<'pool' | 'keys' | 'final', string>;
    const pool = validatePool(parseJson(read('pool', res.pool), res.pool), key, m, res.pool);
    const poolIds = new Set(pool.entries.map((e) => e.entry_id));
    const keysFile = validateKeys(parseJson(read('keys', res.keys), res.keys), key, poolIds, res.keys);
    const final = validateFinal(parseJson(read('final', res.final), res.final), key, m, pool, keysFile, res.final);
    const grades = new Map<string, LoadedGrade>();
    // The file's own value (validated above): a role, or null = UNKNOWN under status_matters / N/A otherwise. Never imputed.
    for (const g of final.entries) grades.set(g.entry_id, { entry_id: g.entry_id, handle: g.handle, display_id: g.display_id, grade: g.grade, status_role: g.status_role });
    const tokRes = cfg.tokens(key, [...poolIds]);
    const tokens = new Map<string, number>();
    let estimated = 0;
    for (const id of poolIds) {
      const t = tokRes?.tokens?.[id];
      if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) fail(`${key}: token count for ${id} is ${String(t)} (missing or non-finite — error, not zero)`);
      tokens.set(id, t);
      if (tokRes.token_sources?.[id] === 'estimated') estimated++;
    }
    const byHandle = new Map(keysFile.entries.map((e) => [e.handle, e.entry_id] as const));
    const applied: AmendmentLogEntry[] = [];
    for (const a of amendments.filter((x) => x.call_key === key)) {
      const id = byHandle.get(a.handle);
      if (!id) fail(`${key}: amendment seq ${a.seq} names handle ${a.handle}, which is not in keys/${key}.json`);
      const g = grades.get(id)!;
      const current = a.field === 'grade' ? g.grade : g.status_role;
      if (current !== a.old) fail(`${key}: amendment seq ${a.seq} (${a.handle} ${a.field}) expects old value ${String(a.old)} but the base holds ${String(current)} — mismatched amendment refused`);
      if (a.field === 'status_role' && !final.status_matters && a.new !== null) fail(`${key}: amendment seq ${a.seq} sets a status_role although status_matters is false`);
      // Policy retained under CP v0.3.18: an amendment may annotate an UNKNOWN cell (old null → role) but never erase an
      // annotation into UNKNOWN (role → null) — unknown is a source condition of the frozen file, not an amendment target.
      if (a.field === 'status_role' && final.status_matters && a.new === null) fail(`${key}: amendment seq ${a.seq} removes a status_role although status_matters is true`);
      if (a.field === 'grade') g.grade = a.new as Grade; else g.status_role = a.new as StatusRole | null;
      const entry: AmendmentLogEntry = { seq: a.seq, call_key: key, handle: a.handle, entry_id: id, field: a.field, old: a.old, new: a.new, by: a.by, reason: a.reason, source: a.source };
      applied.push(entry); amendmentLog.push(entry);
    }
    calls.set(key, {
      key, split: m.split, project: m.project, N: m.N, D: m.D, query: m.query, manifest: m, purpose, pool, grades,
      status_matters: final.status_matters, limited: pool.reconstruction_limited,
      unknown_eligibility: new Set(m.unknown_eligibility_ids), tokens, tokens_estimated: estimated,
      provenance: provenance.filter((p) => p.path === res.pool || p.path === res.keys || p.path === res.final), amendments_applied: applied,
    });
  }
  amendmentLog.sort((a, b) => a.seq - b.seq);
  return { calls, deferredAmendmentSources: deferred, amendmentLog, provenance, reads, inventory };
}
