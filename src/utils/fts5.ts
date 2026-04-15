/**
 * FTS5 query utilities for SAMS (§5.2, §6.11.1, HM-04-003).
 * FTS5 query sanitization is MUST, not SHOULD (CP-006.08).
 */

/** Common English stop words to remove from FTS5 queries */
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'is', 'it', 'as', 'be', 'was', 'are',
  'this', 'that', 'not', 'no', 'do', 'if', 'so', 'up', 'out',
  'has', 'had', 'have', 'will', 'can', 'may', 'its', 'we', 'he', 'she',
  'my', 'me', 'i', 'you', 'your',
]);

/** FTS5 reserved operator keywords (case-insensitive, word-boundary) */
const RESERVED_OPERATORS = /\b(AND|OR|NOT|NEAR)\b/gi;

/** FTS5 control characters that crash the parser (HM-04-003)
 * Includes: * " ' ^ ( ) [ ] : / \ - ? ! . , ; + ~ ` { } @ # $ % & = < > |
 * Colon (:) prevents "no such column" from column-prefix syntax (e.g., path:src)
 * Slash/backslash prevent parse errors from file path patterns (e.g., src/app.ts, C:\tmp)
 * Hyphen (-) prevents FTS5 NOT operator interpretation in compound terms
 * Question mark (?) and other punctuation prevent syntax errors in natural language queries
 */
const FTS5_CONTROL_CHARS = /[*"'^()\[\]:\/\\?\-!.,;+~`{}@#$%&=<>|]/g;

/**
 * Sanitize raw user text for safe FTS5 MATCH queries.
 * Removes FTS5 special operators and control characters.
 * Returns sanitized query string safe for MATCH expressions.
 * 
 * Implementation per HM-04-003:
 * 1. Strip FTS5 control characters and punctuation: * " ' ^ ( ) [ ] : / \ - ? ! . , ; etc.
 *    (colon prevents column-prefix syntax, slash/backslash prevent path parse errors,
 *     question mark and other punctuation prevent syntax errors in natural language)
 * 2. Remove standalone operator keywords: AND, OR, NOT, NEAR
 * 3. Split on whitespace, remove stop words, join with OR
 */
export function sanitizeFTS5Query(raw: string): string {
  // Step 1: Strip control characters
  let sanitized = raw.replace(FTS5_CONTROL_CHARS, ' ');

  // Step 2: Remove reserved operators
  sanitized = sanitized.replace(RESERVED_OPERATORS, ' ');

  // Step 3: Split, remove stop words, filter empty
  const terms = sanitized
    .split(/\s+/)
    .filter(term => term.length > 0 && !STOP_WORDS.has(term.toLowerCase()));

  if (terms.length === 0) return '';

  // Join with OR for broad matching
  return terms.join(' OR ');
}

/**
 * Build an FTS5 MATCH expression from an array of terms.
 * Each term is sanitized and joined with OR.
 */
export function buildFTS5MatchExpr(terms: string[]): string {
  const safe = terms
    .map(t => t.replace(FTS5_CONTROL_CHARS, '').trim())
    .flatMap(t => t.split(/\s+/))
    .filter(t => t.length > 0 && !STOP_WORDS.has(t.toLowerCase()));

  if (safe.length === 0) return '';

  return safe.join(' OR ');
}
