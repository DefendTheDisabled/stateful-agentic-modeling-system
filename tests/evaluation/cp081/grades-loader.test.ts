// CP-stm-081 Phase 3 — sealed loader tests on an in-memory file system with a read counter (synthetic data only).
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1) — F2: canonical binding (misroute refused before IO; a correct hash does not
//   authorize a held final); F4: global two-pass amendment decisions (readable→mixed/reserve/unknown → zero reads).
// Edited by: Associate-Fable 2026-10-12 (fix 2) — per-source roots: two sources with different pool roots in one batch; cross-source misroute refused.
// Edited by: Associate-Fable 2026-10-12T13:53-05:00 — status-coverage disposition (CP v0.3.18): explicit-null roles under
//   status_matters load as UNKNOWN; absent property / null grade / null flag / invalid role refused; amendment policy retained.
import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { LoaderError, assertInventoryBound, canonicalResources, loadCalls, parseAmendmentsJson, sha256Hex, type LoaderConfig } from './grades-loader.js';
import { SealError, createSeal } from './seal.js';
import { MemFs, VROOT, bytesOf, eid, finalOf, manifestOf, paths, purposeOf, putCall, sources, tokensOf, type SynthCall } from './fixtures.js';
import type { AmendmentSource } from './types.js';

const CS01: SynthCall = { key: 'CS01', split: 'calibration', N: 3, entries: [{ seq: 1, grade: 2 }, { seq: 2, grade: 1, expected: true }, { seq: 3, grade: 0 }], orders: { R0: [3, 1, 2], I: [1, 2, 3] } };
const CM02: SynthCall = { key: 'CM02', split: 'calibration', project: 'context-management', N: 2, caller: 'principal-opus', caller_class: 'other', entries: [{ seq: 5, grade: 0, token_source: 'estimated' }, { seq: 6, grade: 2 }], orders: { R0: [5, 6], I: [6, 5] } };
const HS03: SynthCall = { key: 'HS03', split: 'held-out', N: 2, status_matters: true, entries: [{ seq: 7, grade: 0, status_role: 'historical record' }, { seq: 8, grade: 2, status_role: 'current guidance' }], orders: { R0: [7, 8], I: [8, 7] } };
const CALLS = [CS01, CM02, HS03];
const INC = { calibration: ['CS01', 'CM02'], heldOut: ['HS03'], reserves: ['CS90'] };

function setup(mode: 'calibration' | 'acceptance', amendmentSources: AmendmentSource[] = [], mutate?: (fs: MemFs) => void) {
  const fs = new MemFs();
  for (const c of CALLS) putCall(fs, c);
  mutate?.(fs);
  const cfg: LoaderConfig = {
    seal: createSeal(mode === 'calibration' ? { kind: 'calibration' } : { kind: 'acceptance', selected: { kind: 'stage1', ranker: 'I' } }, INC),
    manifest: Object.fromEntries(CALLS.map((c) => [c.key, manifestOf(c)])),
    purposes: Object.fromEntries(CALLS.map((c) => [c.key, purposeOf(c)])),
    sources, readFile: fs.read,
    tokens: (key) => tokensOf(CALLS.find((c) => c.key === key)!),
    amendmentSources, parseAmendments: parseAmendmentsJson,
  };
  return { fs, cfg };
}
const amendDoc = (amendments: unknown[]) => ({ format: 'cp081-grade-amendments/1', amendments });
const HS03_AMEND = amendDoc([{ seq: 1, call_key: 'HS03', handle: 'E01', field: 'grade', old: 0, new: 1, by: 'joint', reason: 'both graders agree' }]);
const src = (file: string, keys: string[]): AmendmentSource => ({ file, call_keys: keys });

describe('positive path: calibration keys load with validation, provenance and token counts', () => {
  test('loads two calibration calls; three reads per call at canonical paths; SHA-256 per file; grades keyed by stored id', () => {
    const { fs, cfg } = setup('calibration');
    const r = loadCalls(cfg, ['CS01', 'CM02']);
    expect(r.reads).toEqual([paths.pool('CS01'), paths.keys('CS01'), paths.final('CS01'), paths.pool('CM02'), paths.keys('CM02'), paths.final('CM02')]);
    expect(r.inventory.map((x) => `${x.key}/${x.role}`)).toEqual(['CS01/pool', 'CS01/keys', 'CS01/final', 'CM02/pool', 'CM02/keys', 'CM02/final']);
    expect(r.provenance.map((p) => p.role)).toEqual(['pool', 'keys', 'final', 'pool', 'keys', 'final']);
    expect(r.provenance[0].sha256).toBe(sha256Hex(fs.files.get(paths.pool('CS01'))!));
    const c = r.calls.get('CS01')!;
    expect([...c.grades.values()].map((g) => [g.handle, g.grade])).toEqual([['E01', 2], ['E02', 1], ['E03', 0]]);
    expect(c.tokens.get(eid(2))).toBe(100);
    expect(c.tokens_estimated).toBe(0);
    expect(r.calls.get('CM02')!.tokens_estimated).toBe(1);
    expect(c.limited).toBe(false);
    expect(c.unknown_eligibility.size).toBe(0);
    expect(r.amendmentLog).toEqual([]);
  });
});

describe('seal before IO: denied keys cause zero reads; the confusable positive reads', () => {
  test('held-out, reserve and unknown keys in calibration mode — in ANY position of the batch: SealError, reads.length === 0', () => {
    for (const key of ['HS03', 'CS90', 'ZZ01']) for (const batch of [['CS01', key], [key, 'CS01'], ['CS01', 'CM02', key]]) {
      const { fs, cfg } = setup('calibration');
      expect(() => loadCalls(cfg, batch)).toThrow(SealError);
      expect(fs.reads.length).toBe(0);   // the whole batch is sealed before any IO
    }
    const { fs, cfg } = setup('calibration');
    loadCalls(cfg, ['CS01']);
    expect(fs.reads.length).toBe(3);
  });
  test('acceptance mode reads the held-out call; reserve still refused with zero reads', () => {
    const { fs, cfg } = setup('acceptance');
    const r = loadCalls(cfg, ['HS03']);
    expect(r.calls.get('HS03')!.status_matters).toBe(true);
    expect(fs.reads.length).toBe(3);
    const d = setup('acceptance');
    expect(() => loadCalls(d.cfg, ['CS90'])).toThrow('ungraded reserve');
    expect(d.fs.reads.length).toBe(0);
  });
});

describe('F2 — resources are bound to canonical paths from fixed PER-SOURCE roots; a correct hash never authorizes a misroute', () => {
  test('canonicalResources builds <source.pools>/<KEY>.json, <source.run>/keys|final/<KEY>.json from sourceOf(key); bad key shapes / unassigned keys / missing roots refused', () => {
    expect(canonicalResources(sources, 'CS01', 'calibration').map((r) => [r.source, r.path])).toEqual([['base', paths.pool('CS01')], ['base', paths.keys('CS01')], ['base', paths.final('CS01')]]);
    expect(canonicalResources(sources, 'CM02', 'calibration').map((r) => [r.source, r.path])).toEqual([['ext', paths.pool('CM02')], ['ext', paths.keys('CM02')], ['ext', paths.final('CM02')]]);
    expect(paths.pool('CM02').startsWith(sources.sources.ext.poolsRoot)).toBe(true);
    expect(sources.sources.ext.poolsRoot).not.toBe(sources.sources.base.poolsRoot);   // two protected pool directories
    expect(() => canonicalResources(sources, '../HS03', 'calibration')).toThrow('call key must match');
    expect(() => canonicalResources({ ...sources, sourceOf: () => null }, 'CS01', 'calibration')).toThrow('no grade source assigned');
    expect(() => canonicalResources({ sources: { base: sources.sources.base }, sourceOf: () => 'ext' }, 'CS01', 'calibration')).toThrow("source 'ext' has no { poolsRoot, runRoot }");
  });
  test('an inventory whose path names another key, lies outside the roots, sits in the wrong directory, or belongs to the other source, is refused before IO', () => {
    const inv = canonicalResources(sources, 'CS01', 'calibration');
    const misrouted = inv.map((r) => (r.role === 'final' ? { ...r, path: paths.final('HS03') } : r));
    expect(() => assertInventoryBound(sources, misrouted)).toThrow('does not name the key — refused before IO');
    const outside = inv.map((r) => (r.role === 'final' ? { ...r, path: resolve(VROOT, 'elsewhere', 'CS01.json') } : r));
    expect(() => assertInventoryBound(sources, outside)).toThrow('outside the fixed source roots');
    const wrongDir = inv.map((r) => (r.role === 'final' ? { ...r, path: resolve(sources.sources.base.runRoot, 'keys', 'CS01.json') } : r));
    expect(() => assertInventoryBound(sources, wrongDir)).toThrow('not under its canonical directory');
    // cross-source: CS01's pool under the EXT pools root (same basename, inside the declared roots) — refused by the re-derived canonical directory
    const crossPools = inv.map((r) => (r.role === 'pool' ? { ...r, path: resolve(sources.sources.ext.poolsRoot, 'CS01.json') } : r));
    expect(() => assertInventoryBound(sources, crossPools)).toThrow('not under its canonical directory');
    const crossRun = inv.map((r) => (r.role === 'final' ? { ...r, path: resolve(sources.sources.ext.runRoot, 'final', 'CS01.json') } : r));
    expect(() => assertInventoryBound(sources, crossRun)).toThrow('not under its canonical directory');
    const claimsExt = inv.map((r) => ({ ...r, source: 'ext' }));
    expect(() => assertInventoryBound(sources, claimsExt)).toThrow("claims source 'ext' but the inclusion assigns 'base'");
    expect(() => assertInventoryBound(sources, inv)).not.toThrow();
    // prefix trap (real layout: 'round-1' is a string prefix of 'round-1-ext1'): a sibling directory that merely extends the
    // root's name is outside the roots, not inside them
    const prefixTrap = { sources: { base: sources.sources.base }, sourceOf: () => 'base' };
    const sibling = inv.map((r) => (r.role === 'pool' ? { ...r, path: resolve(sources.sources.base.poolsRoot + '-ext1', 'CS01.json') } : r));
    expect(() => assertInventoryBound(prefixTrap, sibling)).toThrow('outside the fixed source roots');
  });
  test('two sources with DIFFERENT pool roots in ONE batch: positive loads each key from its own roots; a late held key or a misroute → zero IO', () => {
    const { fs, cfg } = setup('calibration');
    const r = loadCalls(cfg, ['CS01', 'CM02']);                                    // base + ext in one batch
    expect(r.inventory.map((x) => `${x.source}/${x.key}/${x.role}`)).toEqual(['base/CS01/pool', 'base/CS01/keys', 'base/CS01/final', 'ext/CM02/pool', 'ext/CM02/keys', 'ext/CM02/final']);
    expect(r.reads).toEqual([paths.pool('CS01'), paths.keys('CS01'), paths.final('CS01'), paths.pool('CM02'), paths.keys('CM02'), paths.final('CM02')]);
    expect(r.reads[0].startsWith(sources.sources.base.poolsRoot)).toBe(true);
    expect(r.reads[3].startsWith(sources.sources.ext.poolsRoot)).toBe(true);
    expect(r.calls.get('CM02')!.grades.size).toBe(2);
    // late held key in the same two-source batch (HS03 is a base key; HM-prefixed would be ext — both sealed): zero reads
    for (const late of ['HS03', 'HM04']) {
      const d = setup('calibration');
      expect(() => loadCalls(d.cfg, ['CS01', 'CM02', late])).toThrow(SealError);
      expect(d.fs.reads.length).toBe(0);
    }
    // misroute across sources is refused before IO even with correct hashes for every real file
    const m = setup('calibration');
    m.cfg.expectedSha256 = (p) => (m.fs.files.has(p) ? sha256Hex(m.fs.files.get(p)!) : null);
    const bad = [...canonicalResources(sources, 'CS01', 'calibration'), ...canonicalResources(sources, 'CM02', 'calibration')].map((x) => (x.key === 'CM02' && x.role === 'final' ? { ...x, path: resolve(sources.sources.base.runRoot, 'final', 'CM02.json') } : x));
    expect(() => assertInventoryBound(sources, bad)).toThrow(LoaderError);
    expect(m.fs.reads.length).toBe(0);
  });
  test('a source map that routes CS01 to the held run cannot open HS03\'s final: the held final is never handed to the reader', () => {
    // The old defect: a path callback returned run/final/HS03.json for key CS01 and the held bytes were read before the
    // call_key mismatch was noticed. Now there is no path callback: the only way to "misroute" is through the source roots,
    // and the inventory check refuses a path that does not name the requested key under its canonical directory.
    const { fs, cfg } = setup('calibration');
    cfg.expectedSha256 = (p) => sha256Hex(fs.files.get(p)!);              // every declared hash is correct for the file at that path
    const r = loadCalls(cfg, ['CS01']);                                    // positive: CS01 reads its own three files only
    expect(fs.reads).toEqual([paths.pool('CS01'), paths.keys('CS01'), paths.final('CS01')]);
    expect(r.calls.get('CS01')!.grades.size).toBe(3);
    // Confusable: the batch asks for CS01 while a (wrongly built) inventory would point CS01's final at HS03's file.
    const bad = canonicalResources(sources, 'CS01', 'calibration').map((x) => (x.role === 'final' ? { ...x, path: paths.final('HS03') } : x));
    const before = fs.reads.length;
    expect(() => assertInventoryBound(sources, bad)).toThrow(LoaderError);
    expect(fs.reads.length).toBe(before);                                  // zero additional reads: refused before IO
    expect(fs.reads).not.toContain(paths.final('HS03'));
  });
});

describe('amendments: overlay with old-value verification, provenance and a change log; sealed on declared keys', () => {
  test('held-only source in calibration mode is deferred: not opened, not hashed (IO 0 for it)', () => {
    const { fs, cfg } = setup('calibration', [src(paths.amend('HS03'), ['HS03'])], (f) => f.put(paths.amend('HS03'), HS03_AMEND));
    const r = loadCalls(cfg, ['CS01']);
    expect(r.deferredAmendmentSources).toEqual([{ file: paths.amend('HS03'), call_keys: ['HS03'] }]);
    expect(fs.reads).not.toContain(paths.amend('HS03'));
    expect(r.provenance.some((p) => p.role === 'amendments')).toBe(false);
  });
  test('in acceptance mode the same source is read once, verified against the base value, applied and logged with its SHA-256; base bytes untouched', () => {
    const { fs, cfg } = setup('acceptance', [src(paths.amend('HS03'), ['HS03'])], (f) => f.put(paths.amend('HS03'), HS03_AMEND));
    const r = loadCalls(cfg, ['HS03']);
    expect(fs.reads.filter((p) => p === paths.amend('HS03')).length).toBe(1);
    expect(r.calls.get('HS03')!.grades.get(eid(7))!.grade).toBe(1);
    expect(r.amendmentLog).toEqual([{ seq: 1, call_key: 'HS03', handle: 'E01', entry_id: eid(7), field: 'grade', old: 0, new: 1, by: 'joint', reason: 'both graders agree', source: { file: paths.amend('HS03'), sha256: sha256Hex(bytesOf(HS03_AMEND)) } }]);
    expect(fs.files.get(paths.final('HS03'))).toEqual(bytesOf(finalOf(HS03)));
  });
  test('F4 — a readable source followed by a mixed, reserve or unknown source: denial with ZERO reads (global pass first)', () => {
    const second: Array<[AmendmentSource, string]> = [
      [src(paths.amend('mixed'), ['CS01', 'HS03']), 'partition it per call'],
      [src(paths.amend('res'), ['CS90']), 'ungraded reserve'],
      [src(paths.amend('unk'), ['ZZ01']), 'unknown key'],
    ];
    for (const [bad, msg] of second) {
      const { fs, cfg } = setup('calibration', [src(paths.amend('ok'), ['CS01']), bad], (f) => { f.put(paths.amend('ok'), amendDoc([])); f.put(bad.file, amendDoc([])); });
      expect(() => loadCalls(cfg, ['CS01'])).toThrow(msg);
      expect(fs.reads.length).toBe(0);
    }
    // the same two sources with the readable one alone load fine, and a held-only one after it is deferred unopened
    const { fs, cfg } = setup('calibration', [src(paths.amend('ok'), ['CS01']), src(paths.amend('HS03'), ['HS03'])], (f) => { f.put(paths.amend('ok'), amendDoc([])); f.put(paths.amend('HS03'), HS03_AMEND); });
    const r = loadCalls(cfg, ['CS01']);
    expect(fs.reads).toContain(paths.amend('ok'));
    expect(fs.reads).not.toContain(paths.amend('HS03'));
    expect(r.deferredAmendmentSources.length).toBe(1);
  });
  test('mismatched old value, double amendment, unknown handle, undeclared key, status_role vs status_matters: each refused', () => {
    const cases: Array<[unknown[], string[], string]> = [
      [[{ seq: 1, call_key: 'CS01', handle: 'E03', field: 'grade', old: 1, new: 2, by: 'x', reason: 'r' }], ['CS01'], 'expects old value 1 but the base holds 0 — mismatched amendment refused'],
      [[{ seq: 1, call_key: 'CS01', handle: 'E03', field: 'grade', old: 0, new: 1, by: 'x', reason: 'r' }, { seq: 2, call_key: 'CS01', handle: 'E03', field: 'grade', old: 1, new: 2, by: 'x', reason: 'r' }], ['CS01'], 'amended twice (seq 2) — double amendment refused'],
      [[{ seq: 1, call_key: 'CS01', handle: 'E09', field: 'grade', old: 0, new: 1, by: 'x', reason: 'r' }], ['CS01'], 'names handle E09, which is not in keys/CS01.json'],
      [[{ seq: 1, call_key: 'CM02', handle: 'E01', field: 'grade', old: 0, new: 1, by: 'x', reason: 'r' }], ['CS01'], 'targets CM02, which the source did not declare'],
      [[{ seq: 1, call_key: 'CS01', handle: 'E01', field: 'status_role', old: null, new: 'historical record', by: 'x', reason: 'r' }], ['CS01'], 'sets a status_role although status_matters is false'],
    ];
    for (const [amendments, keys, msg] of cases) {
      const { cfg } = setup('calibration', [src(paths.amend('a'), keys)], (f) => f.put(paths.amend('a'), amendDoc(amendments)));
      expect(() => loadCalls(cfg, ['CS01', 'CM02'])).toThrow(msg);
    }
  });
  test('parseAmendmentsJson rejects a wrong format, a non-change and a bad value', () => {
    expect(() => parseAmendmentsJson('f', bytesOf({ format: 'x', amendments: [] }))).toThrow('format must be cp081-grade-amendments/1');
    expect(() => parseAmendmentsJson('f', bytesOf(amendDoc([{ seq: 1, call_key: 'A', handle: 'E01', field: 'grade', old: 1, new: 1, by: 'x', reason: 'r' }])))).toThrow('changes nothing');
    expect(() => parseAmendmentsJson('f', bytesOf(amendDoc([{ seq: 1, call_key: 'A', handle: 'E01', field: 'grade', old: 1, new: 3, by: 'x', reason: 'r' }])))).toThrow('not a valid grade value');
  });
});

describe('validation is loud: malformed files are errors, not zeros', () => {
  const broken = (mutate: (fs: MemFs) => void, msg: string) => {
    const { cfg } = setup('calibration', [], mutate);
    expect(() => loadCalls(cfg, ['CS01'])).toThrow(LoaderError);
    expect(() => loadCalls(cfg, ['CS01'])).toThrow(msg);
  };
  const edit = (fs: MemFs, path: string, f: (doc: any) => void) => { const doc = JSON.parse(new TextDecoder().decode(fs.files.get(path)!)); f(doc); fs.put(path, doc); };
  test('missing grade, duplicate handle, out-of-range grade', () => {
    broken((fs) => edit(fs, paths.final('CS01'), (d) => d.entries.pop()), 'has no grade');
    broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.entries[1].handle = 'E01'; d.entries[1].entry_id = d.entries[0].entry_id; }), 'graded twice');
    broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.entries[0].grade = 3; }), 'is not 0, 1 or 2');
  });
  describe('CP v0.3.18 status disposition: explicit null under status_matters loads as UNKNOWN; absence, null grades, null flags and invalid roles are refused', () => {
    const load = (mutate: (fs: MemFs) => void) => { const { cfg, fs } = setup('calibration', [], mutate); return { r: loadCalls(cfg, ['CS01']), fs }; };
    test('status_matters true with every role an explicit JSON null → loads; each status_role is null (unknown), never imputed', () => {
      const { r, fs } = load((fs) => edit(fs, paths.final('CS01'), (d) => { d.status_matters = true; }));
      const raw = JSON.parse(new TextDecoder().decode(fs.files.get(paths.final('CS01'))!));
      expect(raw.entries.every((e: any) => Object.hasOwn(e, 'status_role') && e.status_role === null)).toBe(true);   // real JSON null reached the loader
      const c = r.calls.get('CS01')!;
      expect(c.status_matters).toBe(true);
      expect([...c.grades.values()].map((g) => g.status_role)).toEqual([null, null, null]);
    });
    test('status_matters true, one labelled and one null: the null stays null beside the labels (mixed file, as CM32-shaped files are)', () => {
      const { r } = load((fs) => edit(fs, paths.final('CS01'), (d) => { d.status_matters = true; d.entries[0].status_role = 'current guidance'; d.entries[2].status_role = 'historical record'; }));
      expect([...r.calls.get('CS01')!.grades.values()].map((g) => [g.handle, g.status_role])).toEqual([['E01', 'current guidance'], ['E02', null], ['E03', 'historical record']]);
    });
    test('status_matters false with null roles is N/A and still loads as null (the conventional representation is unchanged)', () => {
      const { r } = load(() => {});
      expect(r.calls.get('CS01')!.status_matters).toBe(false);
      expect([...r.calls.get('CS01')!.grades.values()].map((g) => g.status_role)).toEqual([null, null, null]);
    });
    test('ABSENT status_role property is refused under both flags — the null allowance is not an absence allowance', () => {
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { delete d.entries[1].status_role; }), 'status_role is missing (absent property');
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.status_matters = true; delete d.entries[1].status_role; }), 'status_role is missing (absent property');
    });
    test('grade null or absent → refused (never zero); status_matters null → refused; non-null invalid role → refused under both flags', () => {
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.entries[0].grade = null; }), 'grade null is not 0, 1 or 2');
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { delete d.entries[0].grade; }), 'grade is missing (not a zero)');
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.status_matters = null; }), 'status_matters must be boolean');
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { delete d.status_matters; }), 'status_matters must be boolean');
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.status_matters = true; d.entries[0].status_role = 'stale'; }), "status_role stale is not 'current guidance' | 'historical record' or null");
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.entries[0].status_role = 'stale'; }), "status_role stale is not 'current guidance' | 'historical record' or null");
      broken((fs) => edit(fs, paths.final('CS01'), (d) => { d.entries[0].status_role = 'current guidance'; }), 'status_role set although status_matters is false');
    });
    test('amendments under the null representation: annotating an UNKNOWN cell (old null → role) applies; erasing a role into null is still refused', () => {
      const annotate = setup('calibration', [src(paths.amend('a'), ['CS01'])], (fs) => { edit(fs, paths.final('CS01'), (d) => { d.status_matters = true; d.entries[0].status_role = 'current guidance'; }); fs.put(paths.amend('a'), amendDoc([{ seq: 1, call_key: 'CS01', handle: 'E02', field: 'status_role', old: null, new: 'historical record', by: 'joint', reason: 'late annotation' }])); });
      const r = loadCalls(annotate.cfg, ['CS01']);
      expect(r.calls.get('CS01')!.grades.get(eid(2))!.status_role).toBe('historical record');
      expect(r.amendmentLog.map((a) => [a.handle, a.old, a.new])).toEqual([['E02', null, 'historical record']]);
      const erase = setup('calibration', [src(paths.amend('a'), ['CS01'])], (fs) => { edit(fs, paths.final('CS01'), (d) => { d.status_matters = true; d.entries[0].status_role = 'current guidance'; }); fs.put(paths.amend('a'), amendDoc([{ seq: 1, call_key: 'CS01', handle: 'E01', field: 'status_role', old: 'current guidance', new: null, by: 'joint', reason: 'erase' }])); });
      expect(() => loadCalls(erase.cfg, ['CS01'])).toThrow('removes a status_role although status_matters is true');
    });
  });
  test('pool: rank gap, expected entry missing, keys ↔ pool mismatch, split spelling normalized', () => {
    broken((fs) => edit(fs, paths.pool('CS01'), (d) => { d.entries[0].sources[0].rank = 3; }), 'ranks are not contiguous');
    broken((fs) => edit(fs, paths.pool('CS01'), (d) => { for (const e of d.entries) e.sources = e.sources.filter((s: any) => s.list !== 'expected'); }), "lacks an 'expected' source");
    broken((fs) => edit(fs, paths.keys('CS01'), (d) => { d.entries[0].entry_id = 'nope:1'; }), 'which is not in the pool');
    const { cfg } = setup('calibration', [], (fs) => edit(fs, paths.final('CS01'), (d) => { d.split = 'heldout'; }));
    expect(() => loadCalls(cfg, ['CS01'])).toThrow('split heldout ≠ manifest calibration');
  });
  test('missing token count, declared-hash mismatch and a non-boolean post_write_readback are errors', () => {
    const { cfg } = setup('calibration');
    cfg.tokens = () => ({ tokens: {} });
    expect(() => loadCalls(cfg, ['CS01'])).toThrow('missing or non-finite — error, not zero');
    const h = setup('calibration');
    h.cfg.expectedSha256 = (p) => (p === paths.final('CS01') ? 'AB'.repeat(32) : null);
    expect(() => loadCalls(h.cfg, ['CS01'])).toThrow('≠ declared');
    const p = setup('calibration');
    (p.cfg.purposes.CS01.final as Record<string, unknown>).post_write_readback = 'yes';
    expect(() => loadCalls(p.cfg, ['CS01'])).toThrow('post_write_readback must be boolean');
    expect(p.fs.reads.length).toBe(0);   // purpose validation precedes IO
  });
});
