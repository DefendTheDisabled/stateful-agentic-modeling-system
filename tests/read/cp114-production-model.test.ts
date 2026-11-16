import { describe, expect, test } from 'bun:test';
import { compactOwlModel, OwlTermPool } from '../../src/read/search-owl-model.js';
import { owlEntryModel, owlIdf, owlOccurrence, owlQueryTerms, owlScoreCall, type OwlEntryText } from '../../src/read/search-owl.js';
import { classifyStateSearch, OWL_PRODUCTION_8B, owlUnitQuery, type StateSearchHomeStatus } from '../../src/read/search-owl-production.js';
import type { StateSpaceStatus } from '../../src/embedding/state-vectors.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { evidenceTie } from '../../src/read/search-experiment.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { splitBalancedSpans as frozenSpans } from '../../src/read/search-owl-spans.js';

describe('CP114 production compact models', () => {
  const texts: OwlEntryText[] = [
    { entry_id: 'unit:1', title: 'CP-stm-114 v0.4.8', summary: 'quillon gantry', subject: 'content_filter', section: 'design', tags: '["calibration"]', triggers: '["win"]', content: 'A short quillon note.' },
    { entry_id: 'unit:2', title: 'Late passage', summary: null, subject: null, section: null, tags: null, triggers: null,
      content: `${'ordinary prose. '.repeat(600)}\n\nquillon gantry CP-stm-114\n\n${'other text. '.repeat(300)}` },
    { entry_id: 'unit:3', title: 'Many pieces', summary: 'harbour', subject: ':44', section: 'state', tags: null, triggers: null,
      content: Array.from({ length: 3400 }, (_, i) => `Paragraph ${i} calibration_${i % 5} harbour and ledger.\n\n`).join('') },
  ];
  // Memory F2a: iteration yields the same members in ascending term-ID order, not insertion order; no consumer depends on
  // set order (tests/read/cp114-owl-memory.test.ts, 'memory F2a'). Membership, size and the stored occurrence masks are exact.
  test('membership, size and occurrence are the same, with one integer array per retained row', () => {
    const pool = new OwlTermPool();
    for (const text of texts) {
      const plain = owlEntryModel(text, 'unit'), compact = compactOwlModel(plain, pool);
      const a = [plain.header, plain.summarySubject, plain.head, ...plain.pieces, plain.whole];
      const b = [compact.header, compact.summarySubject, compact.head, ...compact.pieces, compact.whole];
      expect(compact.spans).toEqual(plain.spans);
      expect(compact.width).toBe(plain.whole.size);
      for (let k = 0; k < a.length; k++) {
        expect(b[k]).not.toBeInstanceOf(Set);
        expect(b[k]!.size).toBe(a[k]!.size);
        const members = [...b[k]!];
        expect(new Set(members)).toEqual(new Set(a[k]!));
        expect(members.map(t => pool.id(t)!)).toEqual(members.map(t => pool.id(t)!).sort((x, y) => x - y));
        for (const term of [...plain.whole, 'absent_confusable']) expect(b[k]!.has(term)).toBe(a[k]!.has(term));
      }
      for (const term of plain.whole) {
        const at = compact.find(pool.id(term)!);
        expect(at).toBeGreaterThanOrEqual(0);
        expect(compact.data[compact.width + at]).toBe(owlOccurrence(plain, term));
        expect(owlOccurrence(compact, term)).toBe(owlOccurrence(plain, term));
      }
    }
    expect(texts.map(t => owlEntryModel(t, 'unit').pieces.length).some(n => n > 28)).toBe(true); // explicit piece ranges exercised
    expect(pool.size).toBeGreaterThan(0);
  });
  test('the typed term pool interns by exact UTF-16 code units: lone surrogates, long terms, growth and confusable neighbours', () => {
    const pool = new OwlTermPool(), seen = new Map<string, number>();
    const terms = [`${'x'.repeat(20000)}`, 'long_identifier_with_many_parts_\ud800', '\udc00\ud800', 'ab', 'ba', 'a\u0000b', 'é', 'e\u0301', '😀', '\ud83d',
      ...Array.from({ length: 30000 }, (_, i) => `t${i.toString(36)}`)];
    for (const t of terms) { const id = pool.intern(t); if (seen.has(t)) expect(id).toBe(seen.get(t)!); else seen.set(t, id); }
    for (const t of terms) { expect(pool.id(t)).toBe(seen.get(t)!); expect(pool.term(seen.get(t)!)).toBe(t); expect(pool.intern(t)).toBe(seen.get(t)!); }
    for (const absent of ['', 'a', 'abc', '\ud800', 'x'.repeat(19999), 'tzzzzz', 'E\u0301']) expect(pool.id(absent)).toBeUndefined();
    expect(pool.size).toBe(seen.size);
    expect(pool.chars).toBe([...seen.keys()].reduce((n, t) => n + t.length, 0));
    expect(pool.bytes).toBeGreaterThan(2 * pool.chars);
  });
  test('a full-hash collision of equal length is told apart by its code units', () => {
    // Same-length pairs with equal 32-bit FNV-1a hashes (the pool's hash), found offline. A pool that trusted hash + length
    // without comparing units would give the second term the first one's ID.
    const fnv = (s: string) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return h | 0; };
    const pairs = [['kvsdatov', 'arohqhqj'], ['kdaxopsn', 'kfgjstox'], ['czitcren', 'ibyhklct']] as const;
    const pool = new OwlTermPool();
    for (const [a, b] of pairs) {
      expect(fnv(a)).toBe(fnv(b)); expect(a.length).toBe(b.length); expect(a).not.toBe(b);
      const ia = pool.intern(a);
      expect(pool.id(b)).toBeUndefined();
      const ib = pool.intern(b);
      expect(ib).not.toBe(ia);
      expect([pool.id(a), pool.id(b), pool.term(ia), pool.term(ib)]).toEqual([ia, ib, a, b]);
    }
    const plain = owlEntryModel({ entry_id: 'unit:9', title: 'kvsdatov', summary: null, subject: null, section: null, tags: null, triggers: null,
      content: 'czitcren and other words' }, 'unit');
    const compact = compactOwlModel(plain, pool);
    for (const [a, b] of pairs) for (const t of [a, b]) {
      expect(compact.whole.has(t)).toBe(plain.whole.has(t));
      expect(compact.header.has(t)).toBe(plain.header.has(t));
    }
  });
  test('a set that is not a subset of whole is kept as an explicit range, not read through the masks', () => {
    // owlEntryModel never builds one; compactOwlModel must still represent it exactly (the explicit-range branch).
    const plain = owlEntryModel(texts[0]!, 'unit'), pool = new OwlTermPool();
    const extra = new Set([...plain.header, 'outside_whole_term']), piece = new Set([...plain.whole].slice(0, 2).concat('another_outsider'));
    expect(plain.whole.has('outside_whole_term')).toBe(false);
    const odd = { ...plain, header: extra, pieces: [piece, ...plain.pieces.slice(1)] };
    const compact = compactOwlModel(odd, pool);
    for (const [mine, theirs] of [[compact.header, extra], [compact.pieces[0]!, piece], [compact.whole, plain.whole], [compact.head, plain.head]] as const) {
      expect(mine.size).toBe(theirs.size);
      expect(new Set(mine)).toEqual(new Set(theirs));
      for (const t of [...extra, ...piece, ...plain.whole, 'absent_confusable']) expect(mine.has(t)).toBe(theirs.has(t));
    }
    expect(compact.whole.has('outside_whole_term')).toBe(false);
    for (const t of plain.whole) expect(owlOccurrence(compact, t)).toBe(owlOccurrence(odd, t));
  });
  test('frozen scores, ties, exact route and holder selections are bit-identical', () => {
    const pool = new OwlTermPool(), plain = texts.map(t => owlEntryModel(t, 'unit'));
    const compact = plain.map(m => compactOwlModel(m, pool));
    for (const query of ['quillon gantry', 'CP-stm-114', '"quillon gantry"', 'calibration_2 harbour ledger', 'unrelated term']) {
      const terms = owlQueryTerms(query, true);
      const run = (models: typeof plain) => owlScoreCall({ params: OWL_PRODUCTION_8B, query, meaning: true, idf: owlIdf(terms, models),
        rows: models.map((model, i) => ({ text: texts[i]!, model, modifiedAt: '2026-10-31 12:00:00', lead: 0.4 + i * 0.01,
          pieces: model.spans.length ? Float64Array.from(model.spans, (_, k) => 0.42 + (k % 7) * 0.01) : null,
          product: 0.8, keyword: true, trigger: false })), pageEnd: 1, laneSize: 2, tie: evidenceTie });
      expect(run(compact)).toEqual(run(plain));
    }
  });
  test('the shared chunker keeps the frozen boundaries on corresponding inputs', () => {
    for (const content of texts.map(t => t.content).concat(['x'.repeat(2048), 'x'.repeat(2049), `${'😀 prose '.repeat(700)}\n\nlast`])) {
      expect(splitBalancedSpans(content, 2048).map(s => ({ start: s.start, end: s.end })))
        .toEqual(frozenSpans(content).map(s => ({ start: s.start, end: s.end })));
    }
  });
  test('query normalization keeps Float64 components (no Float32 round trip)', () => {
    const input = Float32Array.from([0.123456789, 0.987654321, 0.333333333]);
    let square = 0; for (const x of input) square += x * x;
    const expected = Array.from(input, x => x / Math.sqrt(square));
    const actual = owlUnitQuery(input);
    expect(Array.from(actual)).toEqual(expected);
    expect(Array.from(new Float32Array(actual))).not.toEqual(expected);
    expect(() => owlUnitQuery(new Float32Array(3))).toThrow('CP114_QUERY_VECTOR_INVALID');
  });
  test('owl-words uses W only, deterministic evidence ties, and no holder lane', () => {
    const entries = [
      { entry_id: 'unit:1', modifiedAt: '2026-10-30 12:00:00' },
      { entry_id: 'unit:2', modifiedAt: '2026-10-31 12:00:00' },
      { entry_id: 'unit:10', modifiedAt: '2026-10-31 12:00:00' },
    ];
    const query = 'quillon gantry';
    const rows = entries.map((entry, i) => {
      const text = { ...texts[0]!, entry_id: entry.entry_id, content: query };
      return { text, model: owlEntryModel(text, 'unit'), modifiedAt: entry.modifiedAt,
        lead: null, pieces: null, product: 10 ** (-i * 3), keyword: true, trigger: false };
    });
    const result = owlScoreCall({ params: OWL_PRODUCTION_8B, query, meaning: false,
      idf: owlIdf(owlQueryTerms(query, true), rows.map(row => row.model)), rows, pageEnd: 3, laneSize: 1, tie: evidenceTie });
    expect(result.scores.map(score => score.S)).toEqual([1, 1, 1]);
    expect(result.order.map(i => rows[i]!.text.entry_id)).toEqual(['unit:10', 'unit:2', 'unit:1']);
    expect(result.lane).toEqual([]);
  });
});

describe('CP114 request regime: metadata and availability are independent', () => {
  // CP-stm-122 selects OWL constants by the exact space ID (owlParamsForSpace), not the label: the fixture uses the real 8B space
  // (N+2 composer repin of the earlier placeholder 'eight@qualified').
  const eight: StateSpaceStatus = { spaceId: QWEN3_8B_SPACE.spaceId, label: 'Qwen3-Embedding-8B/q8_0/tq1', dims: 1024,
    role: 'active', qualified: true, hasPieces: true, leadPending: 0, longWithoutPieces: 0 };
  const nomic: StateSpaceStatus = { spaceId: 'nomic@retained', label: 'nomic-embed-text-v1.5/fp16/tp1', dims: 768,
    role: 'retained', qualified: true, hasPieces: false, leadPending: 0, longWithoutPieces: 0 };
  const home = (id = 'one', spaces: readonly StateSpaceStatus[] = [eight, nomic], available = true): StateSearchHomeStatus => ({
    projectId: id, metadata: { ok: true, spaces }, availability: available ? { available: true } : { available: false, reason: 'checking' },
  });
  test('branch 1: qualified same-space 8B, stored availability and successful query', () => {
    expect(classifyStateSearch([home(), home('two')], { owl: true, nomic: false })).toEqual({ regime: 'owl', owlSpaceId: eight.spaceId });
    // Catching-up individual rows do not change family qualification or suppress the whole call.
    expect(classifyStateSearch([home('one', [{ ...eight, leadPending: 15, longWithoutPieces: 8 }, nomic])],
      { owl: true, nomic: false }).regime).toBe('owl');
  });
  test('branch 2: an 8B integrity refusal or failed worker/query keeps scope but reroutes to maintained nomic', () => {
    expect(classifyStateSearch([home(), home('two', undefined, false)], { owl: true, nomic: true }))
      .toEqual({ regime: 'b2c-nomic', owlSpaceId: eight.spaceId });
    expect(classifyStateSearch([home()], { owl: false, nomic: true }).regime).toBe('b2c-nomic');
  });
  test('branch 3: qualified 8B scope without any usable nomic route runs frozen words-only OWL', () => {
    expect(classifyStateSearch([home()], { owl: false, nomic: false })).toEqual({ regime: 'owl-words', owlSpaceId: eight.spaceId });
    // A global nomic query cannot restore a purged family in a participating home.
    expect(classifyStateSearch([home(), home('two', [eight], false)], { owl: false, nomic: true }).regime).toBe('owl-words');
  });
  test('branch 4: mixed, unqualified or retained-8B homes use production nomic', () => {
    for (const spaces of [[{ ...nomic, role: 'active' as const }], [{ ...eight, qualified: false }, nomic],
      [{ ...eight, role: 'retained' as const }, nomic], [{ ...eight, spaceId: 'different@qualified' }, nomic]]) {
      // CP-stm-132: the decision also reports the mixed scope beside the unchanged regime; 'two' is the off-space home.
      const { scopeSpace, ...decision } = classifyStateSearch([home(), home('two', spaces)], { owl: true, nomic: true });
      expect(decision).toEqual({ regime: 'b2c-nomic' });
      expect(scopeSpace?.off_space.map(h => h.project_id)).toEqual(['two']); expect(scopeSpace?.unreadable).toEqual([]);
    }
  });
  test('branch 5: non-8B scope without nomic query uses production words-only', () => {
    expect(classifyStateSearch([home('one', [nomic])], { owl: false, nomic: false })).toEqual({ regime: 'b2c-words' });
  });
  test('unreadable role metadata is non-8B and its reason survives both production branches', () => {
    const unreadable: StateSearchHomeStatus = { projectId: 'broken', metadata: { ok: false, reason: 'not_migrated' },
      availability: { available: true } };
    for (const available of [false, true]) {
      // CP-stm-132: the unreadable home is also listed in the scope record, beside the unchanged decision.
      const { scopeSpace, ...decision } = classifyStateSearch([home(), unreadable], { owl: true, nomic: available });
      expect(decision).toEqual({ regime: available ? 'b2c-nomic' : 'b2c-words', metadataUnavailable: [{ project_id: 'broken', reason: 'not_migrated' }] });
      expect(scopeSpace?.unreadable).toEqual([{ project_id: 'broken', reason: 'not_migrated' }]);
    }
  });
});
