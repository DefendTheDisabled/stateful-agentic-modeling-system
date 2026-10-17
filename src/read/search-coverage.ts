/** CP-stm-087 pure coverage definition, extracted helper SHA256
 * b6c4c310c02bad3614b21e4d76cc4240770eb3a97cbf0022d19ac5ec75d1043c.
 * No loader, mixed-grade library, corpus access or ranking-policy import. */
export const STOP = new Set(['a','an','the','and','or','but','in','on','at','to','for','of','with','by','from','is','it','as','be','was','are',
  'this','that','not','no','do','if','so','up','out','has','had','have','will','can','may','its','we','he','she','my','me','i','you','your']);
const CTRL = /[*"'^()\[\]:\/\\?\-!.,;+~`{}@#$%&=<>|]/g;
export function stem(t: string): string {
  if (t.length > 5 && t.endsWith('ing')) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  if (t.length > 4 && t.endsWith('es')) return t.slice(0, -2);
  if (t.length > 4 && t.endsWith('ed')) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}
export function queryTerms(q: string): string[] {
  const s = q.replace(CTRL, ' ').replace(/\b(AND|OR|NOT|NEAR)\b/gi, ' ');
  const out = new Set<string>();
  for (const w of s.split(/\s+/)) {
    if (!w || STOP.has(w.toLowerCase())) continue;
    for (const t of w.toLowerCase().split(/[^a-z0-9\u0080-\uffff]+/)) if (t.length >= 2 && !STOP.has(t)) out.add(stem(t));
  }
  return [...out];
}
export function textTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const t of (s ?? '').toLowerCase().split(/[^a-z0-9\u0080-\uffff]+/)) if (t.length >= 2) out.add(stem(t));
  return out;
}
export type Idf = { n: number; df: Map<string, number> };
export function idfOf(I: Idf, t: string): number {
  const df = I.df.get(t) ?? 0;
  return Math.log(1 + (I.n - df + 0.5) / (df + 0.5));
}
export function coverage(terms: string[], toks: Set<string>, I: Idf): number {
  let num = 0, den = 0;
  for (const t of terms) {
    const w = idfOf(I, t);
    den += w;
    if (toks.has(t)) num += w;
  }
  return den > 0 ? num / den : 0;
}
