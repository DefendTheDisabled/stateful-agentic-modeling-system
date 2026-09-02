/**
 * CP-063 Stage A — the fixed synthetic corpus, ported from the committed Stage-0 generator.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 6).
 * Frozen by: CP-063 §7.2a ("ported from the committed Stage-0 `corpus.mjs`").
 *
 * ## This is a PORT, and its fidelity is the point
 *
 * The step-1 reference vectors (`evidence/cp063/stage-a/refs/selfcal-cpu-q8-{A,B}.json`) were
 * produced by driving the in-process provider over the corpus that
 * `evidence/cp063/stage-a/harness/corpus.mjs` generates. A1 compares the worker's output
 * against those vectors **bitwise**, so if this port drifts by a single code unit the
 * comparison is measuring a different input and a parity "failure" would be attributable to
 * the fixture rather than to the worker.
 *
 * The guard against that is the **fingerprint**: `corpusFingerprint()` must return
 * `99e957a73a538a93`, which is the value recorded in both reference artifacts. A1 asserts it
 * before comparing anything, so an input drift is caught as an input drift.
 *
 * ## Why a generator rather than a data file
 *
 * Several cases carry **lone surrogates**, which cannot survive a round trip through a UTF-8
 * file intact. Generating them in-process guarantees every runner sees the identical UTF-16
 * code-unit sequence. Content-free by construction: every string comes from a deterministic
 * word list and fixed literals.
 */

export const MAX_CHARS_PER_TEXT = 2048;
export const DOC_PREFIX = 'search_document: ';
export const QUERY_PREFIX = 'search_query: ';

export type CaseKind = 'document' | 'query';

export interface CorpusCase {
  readonly id: string;
  readonly kind: CaseKind;
  readonly text: string;
  readonly note: string;
}

export interface CorpusBatch {
  readonly id: string;
  readonly note: string;
  readonly kind: 'document';
  readonly caseIds: readonly string[];
}

export interface CorpusFingerprint {
  readonly caseCount: number;
  readonly batchCount: number;
  readonly totalChars: number;
  readonly fingerprint: string;
}

/** The recorded identity of this corpus, asserted by A1 before any vector is compared. */
export const EXPECTED_CORPUS_FINGERPRINT = '99e957a73a538a93';

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india',
  'juliett', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo',
  'sierra', 'tango', 'uniform', 'victor', 'whiskey', 'xray', 'yankee', 'zulu'];

/** Deterministic synthetic filler of an exact character length. */
export function synth(seed: string, chars: number): string {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = ((h << 5) - h + seed.charCodeAt(i)) | 0;
  let out = '';
  while (out.length < chars) {
    h = (h * 1103515245 + 12345) & 0x7fffffff;
    out += `${WORDS[h % WORDS.length]!} `;
  }
  return out.slice(0, chars);
}

/** Production truncation: raw text, UTF-16 code units, BEFORE the prefix. */
export function truncate(text: string): string {
  return text.length > MAX_CHARS_PER_TEXT ? text.substring(0, MAX_CHARS_PER_TEXT) : text;
}

const GRINNING = '\u{1F600}';   // U+1F600, surrogate pair D83D DE00
const HIGH = '\uD83D';          // lone high surrogate
const LOW = '\uDE00';           // lone low surrogate

/**
 * Cases are RAW texts. Runners apply `truncate()` then the prefix, exactly as
 * `sams/src/write/embedding.ts` does — and at Stage A the *provider itself* applies both,
 * because the worker passes raw text through.
 */
export function buildCases(): CorpusCase[] {
  const c: CorpusCase[] = [];
  const add = (id: string, kind: CaseKind, text: string, note: string): void => {
    c.push({ id, kind, text, note });
  };

  // --- length coverage -----------------------------------------------------
  add('doc-tiny', 'document', 'alpha', 'single short token');
  add('doc-short', 'document', synth('short', 64), '64 chars');
  add('doc-medium', 'document', synth('medium', 512), '512 chars');
  add('doc-2047', 'document', synth('b2047', 2047), 'one under the truncation boundary');
  add('doc-2048', 'document', synth('b2048', 2048), 'exactly at the truncation boundary');
  add('doc-2049', 'document', synth('b2049', 2049), 'one over - truncation must drop exactly 1 unit');
  add('doc-4096', 'document', synth('b4096', 4096), 'well over - truncates to 2048');
  add('doc-whitespace', 'document', '   \t  \n   ', 'whitespace only');

  // --- the surrogate cases: the reason this is a generator -----------------
  // 2047 ASCII units then a surrogate PAIR. substring(0,2048) keeps index 2047, which is the
  // HIGH surrogate, and drops its LOW partner => trailing lone high surrogate. This is the
  // exact string production would emit, and it is NOT representable in valid UTF-8.
  add('doc-split-pair', 'document', `${synth('split', 2047).slice(0, 2047)}${GRINNING}${synth('tail', 64)}`,
    'truncation splits a surrogate pair -> trailing LONE HIGH surrogate at index 2047');
  add('doc-lone-high', 'document', `alpha ${HIGH} bravo`, 'embedded lone high surrogate, not at boundary');
  add('doc-lone-low', 'document', `alpha ${LOW} bravo`, 'embedded lone low surrogate, not at boundary');
  add('doc-astral-ok', 'document', `alpha ${GRINNING} bravo`, 'well-formed astral pair, not at boundary');

  // --- unicode form coverage ----------------------------------------------
  add('doc-nfc', 'document', 'caf\u00E9 alpha bravo', 'NFC precomposed e-acute');
  add('doc-nfd', 'document', 'cafe\u0301 alpha bravo', 'NFD decomposed e-acute - must differ from NFC unless normalized');
  add('doc-cjk', 'document', '\u4E2D\u6587\u6E2C\u8A66 alpha', 'CJK');

  // --- query path ----------------------------------------------------------
  add('query-tiny', 'query', 'alpha', 'short query');
  add('query-short', 'query', synth('qshort', 64), '64-char query');
  add('query-medium', 'query', synth('qmed', 512), '512-char query');
  add('query-2049', 'query', synth('q2049', 2049), 'query over the boundary');

  // --- determinism ---------------------------------------------------------
  add('repeat-1', 'document', synth('repeat', 256), 'identical text, call 1');
  add('repeat-2', 'document', synth('repeat', 256), 'identical text, call 2 - must equal repeat-1');
  add('repeat-3', 'document', synth('repeat', 256), 'identical text, call 3 - must equal repeat-1');

  return c;
}

/**
 * Batch groups exercise the batch path and, critically, whether a text embeds identically
 * alone and inside a batch. Production pads each item to the longest in the sub-batch, so
 * this is a real risk surface rather than a formality (§9.1 item 1's scalar-versus-batch
 * self-comparison).
 */
export function buildBatches(): CorpusBatch[] {
  return [
    {
      id: 'batch-prod-8x2048',
      note: "production's dispatch shape for full-length documents",
      kind: 'document',
      caseIds: ['doc-2048', 'doc-2049', 'doc-4096', 'doc-2047', 'doc-2048', 'doc-2049', 'doc-4096', 'doc-2047'],
    },
    {
      id: 'batch-mixed-len',
      note: 'mixed lengths - exposes padding-dependent output',
      kind: 'document',
      caseIds: ['doc-tiny', 'doc-short', 'doc-medium', 'doc-2048'],
    },
    {
      id: 'batch-scalar-parity',
      note: 'same texts also embedded scalar - batch/scalar equivalence',
      kind: 'document',
      caseIds: ['doc-short', 'doc-medium'],
    },
    {
      id: 'batch-surrogate',
      note: 'surrogate cases through the batch path',
      kind: 'document',
      caseIds: ['doc-split-pair', 'doc-lone-high', 'doc-lone-low', 'doc-astral-ok'],
    },
  ];
}

/** Stable identity of the corpus, so evidence can prove both runs used the same one. */
export function corpusFingerprint(): CorpusFingerprint {
  const cases = buildCases();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const c of cases) {
    const s = `${c.id}|${c.kind}|${c.text.length}|${c.text}`;
    for (let i = 0; i < s.length; i += 1) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619) >>> 0;
      h2 = Math.imul(h2 + s.charCodeAt(i), 2246822519) >>> 0;
    }
  }
  return {
    caseCount: cases.length,
    batchCount: buildBatches().length,
    totalChars: cases.reduce((a, c) => a + c.text.length, 0),
    fingerprint: `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`,
  };
}
