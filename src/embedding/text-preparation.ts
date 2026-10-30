/** CP-stm-106: tp1 is part of vector-space identity. Cut UTF-16 before cleaning. */
export const TEXT_PREPARATION_ID = 'tp1' as const;
export const DOCUMENT_PREFIX = 'search_document: ';
export const QUERY_PREFIX = 'search_query: ';
export const MAX_CHARS_PER_TEXT = 2048;

function prepare(text: string, prefix: string): string {
  // Same cleaning as the broker wire. The incumbent tokenizer discards lone
  // surrogates too; do not normalize whitespace, case or Unicode here.
  const cut = text.substring(0, MAX_CHARS_PER_TEXT);
  return prefix + cut.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

export function prepareDocumentInput(text: string): string { return prepare(text, DOCUMENT_PREFIX); }
export function prepareQueryInput(text: string): string { return prepare(text, QUERY_PREFIX); }
