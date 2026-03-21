/**
 * Porter Stemmer — Classic Porter 1980 algorithm.
 *
 * Aligns term vocabulary with FTS5's `tokenize='porter ascii'` stemmer so that
 * fts5vocab lookups in generateAutoTags use stemmed forms that actually exist
 * in the index vocabulary table.
 *
 * Reference: M.F. Porter, "An algorithm for suffix stripping", Program 14(3) 1980.
 */

/** True if character at position i is a consonant (y is context-dependent). */
function isCons(word: string, i: number): boolean {
  const c = word[i];
  if (c === 'a' || c === 'e' || c === 'i' || c === 'o' || c === 'u') return false;
  if (c === 'y') {
    // y at start = consonant; y after consonant = consonant; y after vowel = vowel
    return i === 0 || isCons(word, i - 1);
  }
  return true;
}

/** Count VC sequences — the "measure" m from the original paper. */
function m(word: string): number {
  let n = 0, i = 0;
  const len = word.length;
  while (i < len && isCons(word, i)) i++;         // skip initial C*
  while (i < len) {
    while (i < len && !isCons(word, i)) i++;       // skip V+
    while (i < len && isCons(word, i)) i++;        // skip C+
    n++;
  }
  return n;
}

/** True if word contains at least one vowel. */
function hasVowel(word: string): boolean {
  for (let i = 0; i < word.length; i++) if (!isCons(word, i)) return true;
  return false;
}

/** True if word ends with a double consonant. */
function endsDoubleC(word: string): boolean {
  const n = word.length;
  return n >= 2 && word[n - 1] === word[n - 2] && isCons(word, n - 1);
}

/** True if word ends CVC where the final consonant is not w, x, or y. */
function endsCVC(word: string): boolean {
  const n = word.length;
  if (n < 3) return false;
  const last = word[n - 1];
  if (last === 'w' || last === 'x' || last === 'y') return false;
  return isCons(word, n - 1) && !isCons(word, n - 2) && isCons(word, n - 3);
}

function step1a(w: string): string {
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ies'))  return w.slice(0, -2);
  if (!w.endsWith('ss') && w.endsWith('s')) return w.slice(0, -1);
  return w;
}

function step1b(w: string): string {
  if (w.endsWith('eed')) {
    const s = w.slice(0, -3);
    return m(s) > 0 ? s + 'ee' : w;
  }
  let stem = ''; let changed = false;
  if      (w.endsWith('ed'))  { stem = w.slice(0, -2); changed = hasVowel(stem); }
  else if (w.endsWith('ing')) { stem = w.slice(0, -3); changed = hasVowel(stem); }
  if (!changed) return w;
  if (stem.endsWith('at') || stem.endsWith('bl') || stem.endsWith('iz')) return stem + 'e';
  if (endsDoubleC(stem) && !/[lsz]$/.test(stem)) return stem.slice(0, -1);
  if (m(stem) === 1 && endsCVC(stem)) return stem + 'e';
  return stem;
}

function step1c(w: string): string {
  return w.endsWith('y') && hasVowel(w.slice(0, -1)) ? w.slice(0, -1) + 'i' : w;
}

/** Apply ordered suffix rules; return first match (m > minM) or original. */
function applyRules(w: string, rules: [string, string][], minM: number): string {
  for (const [suf, rep] of rules) {
    if (w.endsWith(suf)) {
      const s = w.slice(0, -suf.length);
      return m(s) > minM ? s + rep : w;
    }
  }
  return w;
}

function step2(w: string): string {
  return applyRules(w, [
    ['ational', 'ate'], ['tional', 'tion'], ['enci', 'ence'], ['anci', 'ance'],
    ['izer',    'ize'], ['abli',   'able'], ['alli', 'al'],   ['entli', 'ent'],
    ['eli',     'e'],   ['ousli',  'ous'],  ['ization', 'ize'], ['ation', 'ate'],
    ['ator',    'ate'], ['alism',  'al'],   ['iveness', 'ive'], ['fulness', 'ful'],
    ['ousness', 'ous'], ['aliti',  'al'],   ['iviti', 'ive'],   ['biliti', 'ble'],
  ], 0);
}

function step3(w: string): string {
  return applyRules(w, [
    ['icate', 'ic'], ['ative', ''], ['alize', 'al'],
    ['iciti', 'ic'], ['ical',  'ic'], ['ful', ''], ['ness', ''],
  ], 0);
}

function step4(w: string): string {
  const result = applyRules(w, [
    ['al', ''], ['ance', ''], ['ence', ''], ['er', ''], ['ic', ''],
    ['able', ''], ['ible', ''], ['ant', ''], ['ement', ''], ['ment', ''],
    ['ent', ''], ['ou', ''], ['ism', ''], ['ate', ''], ['iti', ''],
    ['ous', ''], ['ive', ''], ['ize', ''],
  ], 1);
  if (result !== w) return result;
  // Special case: -ion with preceding s or t
  if (w.endsWith('ion')) {
    const s = w.slice(0, -3);
    if (m(s) > 1 && /[st]$/.test(s)) return s;
  }
  return w;
}

function step5a(w: string): string {
  if (w.endsWith('e')) {
    const s = w.slice(0, -1), mv = m(s);
    if (mv > 1 || (mv === 1 && !endsCVC(s))) return s;
  }
  return w;
}

function step5b(w: string): string {
  return m(w) > 1 && endsDoubleC(w) && w.endsWith('l') ? w.slice(0, -1) : w;
}

/**
 * Apply Porter 1980 stemming to a single lowercased ASCII word.
 * Words of length ≤ 2 are returned unchanged.
 *
 * @example
 *   porterStem('running')   // 'run'
 *   porterStem('decisions') // 'decis'
 *   porterStem('caresses')  // 'caress'
 */
export function porterStem(word: string): string {
  if (word.length <= 2) return word;
  let w = word;
  w = step1a(w); w = step1b(w); w = step1c(w);
  w = step2(w);  w = step3(w);  w = step4(w);
  w = step5a(w); w = step5b(w);
  return w;
}
