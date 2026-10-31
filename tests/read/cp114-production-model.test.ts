import { describe, expect, test } from 'bun:test';
import { compactOwlModel, OwlTermPool } from '../../src/read/search-owl-model.js';
import { owlEntryModel, owlIdf, owlQueryTerms, owlScoreCall, type OwlEntryText } from '../../src/read/search-owl.js';
import { OWL_PRODUCTION_8B, owlUnitQuery } from '../../src/read/search-owl-production.js';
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
  test('membership and iteration are the same, with integer-backed retained sets', () => {
    const pool = new OwlTermPool();
    for (const text of texts) {
      const plain = owlEntryModel(text, 'unit'), compact = compactOwlModel(plain, pool);
      const a = [plain.header, plain.summarySubject, plain.head, ...plain.pieces, plain.whole];
      const b = [compact.model.header, compact.model.summarySubject, compact.model.head, ...compact.model.pieces, compact.model.whole];
      expect(compact.model.spans).toEqual(plain.spans);
      for (let k = 0; k < a.length; k++) {
        expect(b[k]).not.toBeInstanceOf(Set);
        expect([...b[k]!]).toEqual([...a[k]!]);
        for (const term of [...plain.whole, 'absent_confusable']) expect(b[k]!.has(term)).toBe(a[k]!.has(term));
      }
    }
    expect(pool.bytes).toBeGreaterThan(0);
  });
  test('frozen scores, ties, exact route and holder selections are bit-identical', () => {
    const pool = new OwlTermPool(), plain = texts.map(t => owlEntryModel(t, 'unit'));
    const compact = plain.map(m => compactOwlModel(m, pool).model);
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
});
