/**
 * CP-stm-096 §8 T1–T9, T26: the content-edit splice (C1), unit level, plus T9's malformed inputs through the
 * native tool's execute with raw arguments (what the inspected host passes, §2.2).
 * Each positive case has a confusable negative. Every test here is new behaviour: on d75a812 there is no
 * src/write/content-edits.ts, so the file fails at import there.
 * Author: Partner-Opus (ses_ea4f2702bffeA9mLKPz6r5Gh3r) 2026-10-20T16:05-05:00
 */
import { describe, expect, test } from 'bun:test';
import { applyContentEdits } from '../../src/write/content-edits.js';
import { ContentEditError } from '../../src/errors.js';
import { fixture, seed, body, snapshot, tools, ctx } from '../fixtures/cp084.js';

const at = { entryId: 'proj-uuid:7', version: 3 };
const apply = (base: string, edits: unknown) => applyContentEdits(base, edits, at);
function refuse(base: string, edits: unknown): ContentEditError {
  try { apply(base, edits); } catch (e) { expect(e).toBeInstanceOf(ContentEditError); return e as ContentEditError; }
  throw new Error('expected a CONTENT_EDIT refusal');
}
/** Every order of a list (the result must not depend on list order). */
function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(rest => [x, ...rest]));
}
const collapse = (s: string) => s.replace(/\s+/g, ' ');

describe('CP-stm-096 T1 replace / ambiguous', () => {
  test('[T1] replace of a unique sentence', () => {
    const r = apply('Alpha one. Beta two. Gamma three.', [{ op: 'replace', old_text: 'Beta two.', new_text: 'Beta 2.' }]);
    expect(r.text).toBe('Alpha one. Beta 2. Gamma three.');
    expect(r.receipt).toEqual({ applied: 1, chars_before: 33, chars_after: 31 });
  });
  test('[T1 negative] the same sentence twice is ambiguous, with stored text around each occurrence', () => {
    const e = refuse('Start. Beta two. Mid. Beta two. End.', [{ op: 'replace', old_text: 'Beta two.', new_text: 'X.' }]);
    expect(e.problem).toBe('ambiguous');
    expect(e.edit).toBe(1);
    expect(e.matches).toBe(2);
    expect(e.occurrences).toEqual([
      { before: 'Start. ', after: ' Mid. Beta two. End.' },
      { before: 'Start. Beta two. Mid. ', after: ' End.' },
    ]);
    expect(e.failed_edits).toEqual([1]);
    expect(e.message).toBe('CONTENT_EDIT: edit 1 (replace): its old_text occurs 2 times in proj-uuid:7 version 3. Add neighbouring text until it occurs once; occurrences shows the text around the first 2.');
  });
  test('[T1 negative] overlapping occurrences are counted: "aa" occurs twice in "aaa"', () => {
    const e = refuse('aaa', [{ op: 'replace', old_text: 'aa', new_text: 'b' }]);
    expect(e.matches).toBe(2);
    expect(e.occurrences).toEqual([{ before: '', after: 'a' }, { before: 'a', after: '' }]);
  });
  test('[T1 boundary] at most three occurrences shown, each with at most 40 units either side', () => {
    const pad = 'p'.repeat(50);
    const e = refuse(`${pad}Q${pad}Q${pad}Q${pad}Q${pad}`, [{ op: 'insert_after', anchor: 'Q', text: '!' }]);
    expect(e.matches).toBe(4);
    expect(e.occurrences).toHaveLength(3);
    for (const o of e.occurrences!) { expect(o.before).toBe('p'.repeat(40)); expect(o.after).toBe('p'.repeat(40)); }
    expect(e.message).toContain('occurs 4 times');
    expect(e.message).toContain('around the first 3.');
    expect(e.message).toContain('its anchor occurs');
  });
});

describe('CP-stm-096 T2 insert_after / near_match', () => {
  test('[T2] insert_after a unique heading; the anchor stays byte-identical', () => {
    const base = '# Title\n\n## Section A\nBody A.\n\n## Section B\nBody B.\n';
    const r = apply(base, [{ op: 'insert_after', anchor: '## Section A\n', text: 'Inserted line.\n' }]);
    expect(r.text).toBe('# Title\n\n## Section A\nInserted line.\nBody A.\n\n## Section B\nBody B.\n');
    expect(r.text.startsWith('# Title\n\n## Section A\n')).toBe(true);
  });
  test('[T2 negative] an anchor present only with different whitespace is not_found, with the exact stored span', () => {
    const base = 'Intro.\nalpha  \nbeta gamma.\n';
    const e = refuse(base, [{ op: 'insert_after', anchor: 'alpha\tbeta', text: 'X' }]);
    expect(e.problem).toBe('not_found');
    expect(e.near_match).toBe('alpha  \nbeta');
    expect(base).toContain(e.near_match!);
    expect(collapse(e.near_match!)).toBe(collapse('alpha\tbeta'));
    expect(e.failed_edits).toEqual([1]);
    expect(e.message).toBe("CONTENT_EDIT: edit 1 (insert_after): its anchor was not found in proj-uuid:7 version 3. Quote the entry's text exactly, including whitespace and punctuation. The entry has text that differs from it only in whitespace; near_match gives it exactly.");
  });
  test('[T2 boundary] a quote ending in whitespace takes the whole run, newline included', () => {
    const e = refuse('alpha  \nbeta', [{ op: 'replace', old_text: 'alpha\t', new_text: 'a' }]);
    expect(e.near_match).toBe('alpha  \n');
  });
  test('[T2 boundary] whitespace leading and trailing the quote', () => {
    const base = 'alpha  \nbeta  gamma';
    const e = refuse(base, [{ op: 'replace', old_text: ' beta\t', new_text: 'b' }]);
    expect(e.near_match).toBe('  \nbeta  ');
    expect(collapse(e.near_match!)).toBe(' beta ');
  });
  test('[T2 boundary] a match at the end of the text', () => {
    const e = refuse('one two  three', [{ op: 'replace', old_text: 'two three', new_text: 'x' }]);
    expect(e.near_match).toBe('two  three');
  });
  test('[T2 boundary] a non-BMP character before the match keeps UTF-16 offsets right', () => {
    const base = '\u{1F600} start alpha  beta end';
    const e = refuse(base, [{ op: 'replace', old_text: 'alpha beta', new_text: 'x' }]);
    expect(e.near_match).toBe('alpha  beta');
    const ok = apply(base, [{ op: 'replace', old_text: 'alpha  beta', new_text: 'x' }]);
    expect(ok.text).toBe('\u{1F600} start x end');
  });
  test('[T2 boundary] a span over 500 units gets no near_match (and no near-match sentence)', () => {
    const base = `${'x'.repeat(300)}  ${'y'.repeat(300)}`;
    const e = refuse(base, [{ op: 'replace', old_text: `${'x'.repeat(300)} ${'y'.repeat(300)}`, new_text: 'z' }]);
    expect(e.problem).toBe('not_found');
    expect(e.near_match).toBeUndefined();
    expect(e.message).not.toContain('near_match');
  });
  test('[T2 boundary] a collapsed quote occurring twice gets no near_match', () => {
    const e = refuse('a  b. a\tb.', [{ op: 'replace', old_text: 'a b', new_text: 'z' }]);
    expect(e.problem).toBe('not_found');
    expect(e.near_match).toBeUndefined();
  });
});

describe('CP-stm-096 T3 insert_before', () => {
  test('[T3] insert_before the first heading (prepend)', () => {
    expect(apply('# Title\nBody\n', [{ op: 'insert_before', anchor: '# Title', text: 'Preface.\n\n' }]).text)
      .toBe('Preface.\n\n# Title\nBody\n');
  });
  test('[T3 negative] insert_before with an empty anchor is invalid', () => {
    const e = refuse('# Title\nBody\n', [{ op: 'insert_before', anchor: '', text: 'Preface.' }]);
    expect(e.problem).toBe('invalid');
    expect(e.edit).toBe(1);
    expect(e.message).toBe('CONTENT_EDIT: edit 1: anchor must not be empty.');
  });
});

describe('CP-stm-096 T4 append boundary', () => {
  test('[T4] base ending in 0/1/2 newlines x text beginning with 0/1/2/3 newlines -> max(2, t + l) between', () => {
    for (const t of [0, 1, 2]) {
      for (const l of [0, 1, 2, 3]) {
        const r = apply(`A${'\n'.repeat(t)}`, [{ op: 'append', text: `${'\n'.repeat(l)}B` }]);
        expect(r.text).toBe(`A${'\n'.repeat(Math.max(2, t + l))}B`);
      }
    }
  });
  test('[T4] the separator counts the tail after the other edits, in both list orders', () => {
    const edits = [{ op: 'replace', old_text: 'A\n', new_text: 'AX' }, { op: 'append', text: 'B' }];
    for (const order of permutations(edits)) expect(apply('A\n\n', order).text).toBe('AX\n\nB');
  });
  test('[T4 negative] no newline is removed: a base ending in three newlines keeps three; an identity tail keeps two', () => {
    expect(apply('A\n\n\n', [{ op: 'append', text: 'B' }]).text).toBe('A\n\n\nB');
    const same = [{ op: 'replace', old_text: 'A\n', new_text: 'A\n' }, { op: 'append', text: 'B' }];
    for (const order of permutations(same)) expect(apply('A\n\n', order).text).toBe('A\n\nB');
  });
  test('[T4 boundary] an empty intermediate result takes the text with no separator', () => {
    expect(apply('', [{ op: 'append', text: 'B' }]).text).toBe('B');
  });
});

describe('CP-stm-096 T5 original-base semantics', () => {
  const base = 'Head.\n\nFirst fact is 12.\n\nSecond paragraph.\n\nTail note.';
  const edits = [
    { op: 'replace', old_text: 'is 12.', new_text: 'is 13.' },
    { op: 'insert_after', anchor: 'Second paragraph.', text: ' Added sentence.' },
    { op: 'insert_before', anchor: 'Head.', text: 'Pre. ' },
  ];
  const manual = 'Pre. Head.\n\nFirst fact is 13.\n\nSecond paragraph. Added sentence.\n\nTail note.';
  test('[T5] three non-colliding edits equal manual application, in every list order', () => {
    for (const order of permutations(edits)) {
      const r = apply(base, order);
      expect(r.text).toBe(manual);
      expect(r.receipt.applied).toBe(3);
    }
  });
  test('[T5 negative] an anchor that exists only in another edit\'s inserted text is not_found', () => {
    const e = refuse(base, [
      { op: 'insert_after', anchor: 'Head.', text: ' Marker only here.' },
      { op: 'insert_after', anchor: 'Marker only here.', text: ' More.' },
    ]);
    expect(e.problem).toBe('not_found');
    expect(e.edit).toBe(2);
    expect(e.failed_edits).toEqual([2]);
  });
});

describe('CP-stm-096 T6 interval rule', () => {
  test('[T6] adjacent non-empty replacements [0,2) and [2,4) apply, in either list order', () => {
    const edits = [{ op: 'replace', old_text: 'ab', new_text: 'X' }, { op: 'replace', old_text: 'cd', new_text: 'Y' }];
    for (const order of permutations(edits)) expect(apply('abcd', order).text).toBe('XY');
  });
  test('[T6 negative] overlaps, an insertion at a span\'s start or end, and two insertions at one point are refused', () => {
    const cases: Array<[string, unknown[]]> = [
      ['abcd', [{ op: 'replace', old_text: 'abc', new_text: 'X' }, { op: 'replace', old_text: 'cd', new_text: 'Y' }]],
      ['abcdef', [{ op: 'replace', old_text: 'cd', new_text: 'X' }, { op: 'insert_after', anchor: 'ab', text: '!' }]],
      ['abcdef', [{ op: 'replace', old_text: 'cd', new_text: 'X' }, { op: 'insert_before', anchor: 'ef', text: '!' }]],
      ['abcdef', [{ op: 'insert_after', anchor: 'ab', text: '!' }, { op: 'insert_before', anchor: 'cd', text: '?' }]],
      ['abcdef', [{ op: 'insert_after', anchor: 'ef', text: '!' }, { op: 'append', text: 'tail' }]],
    ];
    for (const [base, edits] of cases) {
      const e = refuse(base, edits);
      expect(e.problem).toBe('overlap');
      expect([e.edit, e.other_edit]).toEqual([1, 2]);
      expect(e.message).toBe('CONTENT_EDIT: edits 1 and 2 overlap or meet at the same point. Combine them into one edit.');
    }
  });
  test('[T6] the lowest-numbered colliding pair is reported', () => {
    const e = refuse('abcdefgh', [
      { op: 'replace', old_text: 'ab', new_text: '1' },
      { op: 'replace', old_text: 'fg', new_text: '2' },
      { op: 'replace', old_text: 'gh', new_text: '3' },
      { op: 'replace', old_text: 'bc', new_text: '4' },
    ]);
    expect([e.edit, e.other_edit]).toEqual([1, 4]);
  });
});

describe('CP-stm-096 T7 line ends (unit)', () => {
  test('[T7] CRLF base, LF quotes: matched; result LF throughout; flagged', () => {
    const base = 'a\r\nb\r\nc\r\nd';
    const r = apply(base, [{ op: 'replace', old_text: 'b\nc', new_text: 'B\nC' }]);
    expect(r.text).toBe('a\nB\nC\nd');
    expect(r.text).not.toContain('\r');
    expect(r.receipt).toEqual({ applied: 1, chars_before: 10, chars_after: 7, line_endings_normalized: true });
    // A CRLF quote or inserted text reads as LF too.
    expect(apply('a\nb', [{ op: 'insert_after', anchor: 'a\r\n', text: 'x\r\n' }]).text).toBe('a\nx\nb');
  });
  test('[T7 negative] an LF base carries no flag; an identity edit returns the stored text unchanged', () => {
    const r = apply('a\nb\nc', [{ op: 'replace', old_text: 'b', new_text: 'b' }]);
    expect(r.text).toBe('a\nb\nc');
    expect('line_endings_normalized' in r.receipt).toBe(false);
    // On a CRLF base the same identity edit changes the text (to LF): a content change, not unchanged text.
    const crlf = apply('a\r\nb\r\nc', [{ op: 'replace', old_text: 'b', new_text: 'b' }]);
    expect(crlf.text).toBe('a\nb\nc');
    expect(crlf.receipt.line_endings_normalized).toBe(true);
  });
  test('[T7 boundary] a lone CR is not a line end and is matched exactly', () => {
    expect(apply('a\rb', [{ op: 'replace', old_text: 'a\rb', new_text: 'ok' }]).text).toBe('ok');
    expect(refuse('a\rb', [{ op: 'replace', old_text: 'a\nb', new_text: 'ok' }]).problem).toBe('not_found');
  });
});

describe('CP-stm-096 T8 deletion and empty result', () => {
  test('[T8] replace with empty new_text deletes', () => {
    expect(apply('Keep this. Drop this. Keep that.', [{ op: 'replace', old_text: ' Drop this.', new_text: '' }]).text)
      .toBe('Keep this. Keep that.');
  });
  test('[T8 negative] deleting all text, or leaving only whitespace, is empty_result', () => {
    for (const [base, edits] of [
      ['abc', [{ op: 'replace', old_text: 'abc', new_text: '' }]],
      ['abc \n', [{ op: 'replace', old_text: 'abc', new_text: '' }]],
      ['abc def', [{ op: 'replace', old_text: 'abc', new_text: '' }, { op: 'replace', old_text: 'def', new_text: '\n\t' }]],
    ] as Array<[string, unknown[]]>) {
      const e = refuse(base, edits);
      expect(e.problem).toBe('empty_result');
      expect(e.edit).toBeNull();
      expect(e.message).toBe('CONTENT_EDIT: the edits would leave proj-uuid:7 with no content.');
    }
  });
});

/** T9: each malformed input and its exact message. */
const MALFORMED: Array<[string, unknown, string, number | null]> = [
  ['non-array', 'replace everything', 'CONTENT_EDIT: content_edits must be a non-empty list of edits.', null],
  ['object instead of list', { op: 'append', text: 'x' }, 'CONTENT_EDIT: content_edits must be a non-empty list of edits.', null],
  ['empty list', [], 'CONTENT_EDIT: content_edits must be a non-empty list of edits.', null],
  ['null item', [null], 'CONTENT_EDIT: edit 1: must be an object.', 1],
  ['string item', ['append x'], 'CONTENT_EDIT: edit 1: must be an object.', 1],
  ['array item', [{ op: 'append', text: 'ok' }, ['append', 'x']], 'CONTENT_EDIT: edit 2: must be an object.', 2],
  ['unknown op', [{ op: 'bogus', text: 'x' }], "CONTENT_EDIT: edit 1: unknown op 'bogus'.", 1],
  ['missing op', [{ text: 'x' }], 'CONTENT_EDIT: edit 1: op is missing.', 1],
  ['missing field', [{ op: 'insert_after', anchor: 'Alpha' }], 'CONTENT_EDIT: edit 1: insert_after needs text.', 1],
  ['non-string field', [{ op: 'append', text: 5 }], 'CONTENT_EDIT: edit 1: text must be a string.', 1],
  ['replace without new_text', [{ op: 'replace', old_text: 'Alpha' }], 'CONTENT_EDIT: edit 1: replace needs new_text.', 1],
  ['unused field with hint', [{ op: 'replace', old_str: 'Alpha', new_text: 'B' }], 'CONTENT_EDIT: edit 1: old_str is not used by replace; did you mean old_text?', 1],
  ['unused field of another op', [{ op: 'append', text: 'x', anchor: 'Alpha' }], 'CONTENT_EDIT: edit 1: anchor is not used by append.', 1],
  ['empty old_text', [{ op: 'replace', old_text: '', new_text: 'x' }], 'CONTENT_EDIT: edit 1: old_text must not be empty.', 1],
  ['empty anchor', [{ op: 'insert_after', anchor: '', text: 'x' }], 'CONTENT_EDIT: edit 1: anchor must not be empty.', 1],
  ['empty text', [{ op: 'append', text: '' }], 'CONTENT_EDIT: edit 1: text must not be empty.', 1],
];

describe('CP-stm-096 T9 malformed input', () => {
  test('[T9] each malformed input is refused through core with its invalid message', () => {
    for (const [label, edits, message, edit] of MALFORMED) {
      const e = refuse('Alpha beta.', edits);
      expect({ label, problem: e.problem, edit: e.edit, message: e.message }).toEqual({ label, problem: 'invalid', edit, message });
    }
  });
  test('[T9] the first invalid item in list order is the one refused', () => {
    const e = refuse('Alpha beta.', [{ op: 'replace', old_text: 'nope', new_text: 'x' }, { op: 'append' }, { op: 'bogus' }]);
    expect(e.message).toBe('CONTENT_EDIT: edit 2: append needs text.');
  });
  test('[T9] a hint is given only for a field the op uses', () => {
    expect(refuse('Alpha', [{ op: 'append', text: 'x', new_str: 'y' }]).message).toBe('CONTENT_EDIT: edit 1: new_str is not used by append.');
    expect(refuse('Alpha', [{ op: 'append', content: 'x' }]).message).toBe('CONTENT_EDIT: edit 1: content is not used by append; did you mean text?');
    expect(refuse('Alpha', [{ op: 'replace', find: 'Alpha', new_text: 'x' }]).message).toBe('CONTENT_EDIT: edit 1: find is not used by replace; did you mean old_text?');
  });
  test('[T9 negative] the valid key set of every op passes, and a key whose value is undefined is not given', () => {
    const base = 'Alpha beta gamma.';
    expect(apply(base, [{ op: 'replace', old_text: 'beta', new_text: 'B' }]).text).toBe('Alpha B gamma.');
    expect(apply(base, [{ op: 'insert_after', anchor: 'Alpha', text: '!' }]).text).toBe('Alpha! beta gamma.');
    expect(apply(base, [{ op: 'insert_before', anchor: 'gamma', text: '~' }]).text).toBe('Alpha beta ~gamma.');
    expect(apply(base, [{ op: 'append', text: 'Z' }]).text).toBe('Alpha beta gamma.\n\nZ');
    expect(apply(base, [{ op: 'append', text: 'Z', anchor: undefined }]).text).toBe('Alpha beta gamma.\n\nZ');
  });
  test('[T9] the same malformed inputs through native execute: CONTENT_EDIT JSON, nothing written', async () => {
    const { db } = fixture();
    try {
      const id = seed(db, 1, { content: 'Alpha beta.' });
      const before = snapshot(db);
      const t = tools(db);
      for (const [label, edits, message, edit] of MALFORMED) {
        const out = JSON.parse(await t.sams_update.execute({ entry_id: id, version: 1, content_edits: edits }, ctx));
        expect({ label, out }).toEqual({ label, out: { error: message, code: 'CONTENT_EDIT', problem: 'invalid', edit } });
        const sup = JSON.parse(await t.sams_supersede.execute({ entry_id: id, version: 1, content_edits: edits, reason: 'r' }, ctx));
        expect({ label, sup }).toEqual({ label, sup: { error: message, code: 'CONTENT_EDIT', problem: 'invalid', edit } });
      }
      expect(snapshot(db)).toBe(before);
      expect(body(db, id).version).toBe(1);
    } finally { db.close(); }
  });
});

describe('CP-stm-096 T26 every failing quote in one refusal', () => {
  test('[T26] two failing quotes (edits 2 and 4): one refusal, top-level fields for edit 2, failed_edits [2, 4]', () => {
    const e = refuse('One. Two. Three. Two.', [
      { op: 'replace', old_text: 'One.', new_text: '1.' },
      { op: 'replace', old_text: 'Missing.', new_text: 'x' },
      { op: 'insert_after', anchor: 'Three.', text: '!' },
      { op: 'insert_after', anchor: 'Two.', text: '?' },
    ]);
    expect(e.problem).toBe('not_found');
    expect(e.edit).toBe(2);
    expect(e.failed_edits).toEqual([2, 4]);
    expect(e.matches).toBeUndefined();
    expect(e.message).toBe("CONTENT_EDIT: edit 2 (replace): its old_text was not found in proj-uuid:7 version 3. Quote the entry's text exactly, including whitespace and punctuation. Edits 4 also failed to locate.");
  });
  test('[T26] the lowest-numbered failure leads even when it is the ambiguous one', () => {
    const e = refuse('One. Two. Three. Two.', [
      { op: 'insert_after', anchor: 'Two.', text: '?' },
      { op: 'replace', old_text: 'Missing.', new_text: 'x' },
      { op: 'replace', old_text: 'Gone.', new_text: 'y' },
    ]);
    expect(e.problem).toBe('ambiguous');
    expect(e.edit).toBe(1);
    expect(e.failed_edits).toEqual([1, 2, 3]);
    expect(e.message.endsWith(' Edits 2, 3 also failed to locate.')).toBe(true);
  });
  test('[T26 negative] one failing quote gives failed_edits [n] and no also-failed sentence', () => {
    const e = refuse('One. Two.', [{ op: 'replace', old_text: 'One.', new_text: '1.' }, { op: 'replace', old_text: 'Six.', new_text: '6.' }]);
    expect(e.failed_edits).toEqual([2]);
    expect(e.message).not.toContain('also failed');
  });
});
