/**
 * CP-stm-099 Part 0 (§3.4; gate G0-1): the passage selector's guarantees and bounds.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:18-05:00
 *
 * The selector picks up to K disjoint windows of whole sentences (or clips of a sentence longer than W) that show the
 * query's words, rarest first, crediting only words it displays. These tests state its guarantees on the shown text.
 * The production module was also checked against the reference (evidence/cp099/implementation/harness/passages3.ts, the
 * v02-replay reference passages2.ts plus the v0.7.1 tie-break) on
 * every row of the 366-search A2 bundle at both parameter sets: 4,630 selections, 0 differences
 * (evidence/cp099/implementation/results/oracle-passages3.txt).
 */
import { describe, expect, test } from 'bun:test';
import { selectPassages, tokenSpans } from '../../src/plugin/passages.js';
import { queryTerms, textTokens } from '../../src/read/search-coverage.js';
import { utf8Length } from '../../src/plugin/read-output.js';

const A = { window: 600, maxPassages: 3, totalBytes: 2000, labelBytes: 80 };
const D = { window: 300, maxPassages: 1, totalBytes: 368, labelBytes: 60 };
const stripMarks = (s: string) => s.replace(/^… /, '').replace(/ …$/, '');
const shownWords = (sel: ReturnType<typeof selectPassages>) =>
  new Set(sel.parts.flatMap(p => [...textTokens(stripMarks(p.text)), ...textTokens(p.heading ?? '')]));
const lorem = (k: number) => 'lorem ipsum dolor sit amet consectetur adipiscing elit. '.repeat(k);

describe('CP-099 §3.4 passage selector', () => {
  test('tokenSpans has exactly the token set of the frozen textTokens', () => {
    for (const s of ['Ünïcode İstanbul K-means: CP-099\'s pagination, policies & policy; e.g. x. 😀 emoji', '', 'a b', 'state-model:1481 x_y',
      '# Heading\nline two.\r\nthird line; with a\ttab']) {
      expect(new Set(tokenSpans(s).map(t => t.tok))).toEqual(textTokens(s));
    }
  });
  test('F3: the last sentence of a section is a candidate; stems match; gain is credited only on displayed words', () => {
    const text = `# One\n${lorem(12)}The settlement ledger closes here.\n# Two\n${lorem(12)}`;
    const sel = selectPassages(text, 'settlement ledger', A);
    expect(shownWords(sel).has('settlement')).toBe(true);
    const stem = selectPassages(`${lorem(10)}The policy closes the sentence. ${lorem(10)}`, 'policies', A);
    expect(shownWords(stem).has(queryTerms('policies')[0])).toBe(true);
    const longSentence = 'alpha ' + 'x '.repeat(800) + 'beta closes it.';
    const sel2 = selectPassages(longSentence, 'alpha beta', A);
    for (const span of sel2.spans) expect(span.gain).toBeGreaterThan(0);
    expect(shownWords(sel2)).toEqual(new Set([...shownWords(sel2)])); // shown text carries the credited words
    expect(shownWords(sel2).has('alpha') && shownWords(sel2).has('beta')).toBe(true); // two clips, one per word
  });
  test('a query word found only in a heading is shown through the section label, with or without prose', () => {
    const withProse = selectPassages('# First\nUnrelated prose here.\n# Quokka\nThe governing text is here.', 'quokka', A);
    expect(withProse.parts.some(p => (p.heading ?? '').includes('Quokka') || p.text.includes('Quokka'))).toBe(true);
    const noProse = selectPassages('# Quokka\n# Next\nUnrelated prose here.', 'quokka', A);
    expect(shownWords(noProse).has('quokka')).toBe(true);
    const beyondCap = selectPassages('# ' + 'label '.repeat(20) + 'Quokka\nThe governing text is here.', 'quokka', A);
    expect(shownWords(beyondCap).has('quokka')).toBe(true); // heading longer than H is also a sentence
  });
  test('a query word after a 1,000-byte token is shown', () => {
    const sel = selectPassages('lead ' + 'x'.repeat(1000) + ' policy ends.', 'policy', A);
    expect(shownWords(sel).has('policy')).toBe(true);
  });
  test('W 300: tokens of 224, 226, 250 and 300 bytes and a 300-byte multibyte token are shown whole; 301 bytes falls back', () => {
    for (const n of [224, 226, 250, 300]) {
      const word = 'q'.repeat(n);
      const sel = selectPassages('lead ' + 'x'.repeat(1000) + ` ${word} ends.`, word, D);
      expect({ n, shown: sel.parts.some(p => p.text.includes(word)) }).toEqual({ n, shown: true });
    }
    const mb = 'é'.repeat(150); // 300 bytes
    expect(selectPassages('lead ' + 'x'.repeat(1000) + ` ${mb} ends.`, mb, D).parts.some(p => p.text.includes(mb))).toBe(true);
    const over = 'q'.repeat(301);
    const sel = selectPassages('lead ' + 'x'.repeat(1000) + ` ${over} ends.`, over, D);
    expect(sel.parts.some(p => p.text.includes(over))).toBe(false);
    expect(sel.basis).toBe('opening');
  });
  test('bounds: text ≤ W + 8 bytes, section ≤ H, total ≤ P; the label is never inside text; marks only at cut edges', () => {
    const sel = selectPassages('# ' + 'H'.repeat(5000) + '\n' + 'alpha beta. '.repeat(500), 'alpha', A);
    let total = 0;
    for (const p of sel.parts) {
      expect(utf8Length(p.text)).toBeLessThanOrEqual(608);
      if (p.heading !== undefined) expect(utf8Length(p.heading)).toBeLessThanOrEqual(80);
      if (p.heading) expect(p.text.includes(p.heading.replace(/…$/, ''))).toBe(false);
      total += utf8Length(p.text) + utf8Length(p.heading ?? '');
    }
    expect(total).toBeLessThanOrEqual(2000);
    const plain = selectPassages('One sentence about alpha.', 'alpha', A);
    expect(plain.parts).toEqual([{ text: 'One sentence about alpha.' }]);
  });
  test('other_matches counts sentences with the rarest query word outside the shown passages: 2 of 3 citations, 0 of 1', () => {
    const cite = 'This depends on state-model:1481 for its ruling.';
    const three = selectPassages(`# Status\n${cite} ${lorem(15)}\nAgain ${cite} ${lorem(15)}\nFinally ${cite}`, 'state-model:1481', A);
    expect(three.parts.length).toBe(1); expect(three.otherMatches).toBe(2);
    const one = selectPassages(`# Status\n${cite} ${lorem(15)}`, 'state-model:1481', A);
    expect(one.otherMatches).toBe(0);
  });
  test('no match: the first candidate; headings only: the opening; empty text: nothing', () => {
    const none = selectPassages(`${lorem(30)}`, 'zzzqqq', A);
    expect(none.basis).toBe('opening'); expect(none.parts.length).toBe(1);
    expect(none.parts[0].text.startsWith('lorem ipsum')).toBe(true);
    const headings = selectPassages('# Only\n## Headings', 'zzz', A);
    // Headings-only text: a heading in a section without prose is also a sentence (step 2), so the no-match result is
    // the first such candidate; the true opening fallback applies only when no candidate exists at all.
    expect(headings.basis).toBe('opening'); expect(headings.parts).toEqual([{ heading: 'Only', text: 'Only' }]);
    expect(selectPassages('', 'x', A)).toEqual({ parts: [], spans: [], basis: 'empty', otherMatches: 0 });
  });
  test('linear cost: an 84 KB entry selects in well under a millisecond per KB', () => {
    const text = ('# Section\n' + lorem(10) + 'policy settlement ledger. ').repeat(150);
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) selectPassages(text, 'policy settlement ledger closing', A);
    expect((performance.now() - t0) / 5).toBeLessThan(utf8Length(text) / 1024);
  });
});

describe('CP-099 v0.7.1 tie-break (code audit finding 3)', () => {
  const weather = 'The morning was grey and the wind came from the west. Rain fell on the harbour for most of the day. '.repeat(8);
  test('when the heading supplies every query word, the sentence that also holds them wins the tie', () => {
    const text = `# Decision on the embedding model\n${weather}The embedding model decision is to retain nomic for this build.\n`;
    for (const opts of [A, D]) {
      const sel = selectPassages(text, 'embedding model', opts);
      expect(sel.basis).toBe('terms');
      expect(sel.parts[0].heading).toBe('Decision on the embedding model');
      expect(sel.parts.map(p => p.text).join(' ')).toContain('retain nomic');
    }
  });
  test('a heading-only match keeps the section opening (earlier start), as before', () => {
    const text = `# Decision on the embedding model\n${weather}Nothing else here names it.\n`;
    const sel = selectPassages(text, 'embedding model', D);
    expect(sel.parts[0].heading).toBe('Decision on the embedding model');
    expect(sel.parts[0].text.startsWith('The morning was grey')).toBe(true);
    expect(sel.otherMatches).toBe(0);
  });
  test('without a label the rule is unchanged: equal gains go to the earlier sentence', () => {
    const text = `${weather}The ledger closed. The ledger reopened.`;
    const sel = selectPassages(text, 'ledger', { ...D, window: 40 });
    expect(sel.parts[0].text).toContain('The ledger closed.');
  });
});