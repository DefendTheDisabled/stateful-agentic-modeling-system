/** CP-stm-106: tp1 is part of vector-space identity. Cut UTF-16 before cleaning. */
export const TEXT_PREPARATION_ID = 'tp1' as const;
export const QWEN_TEXT_PREPARATION_ID = 'tq1' as const;
export type TextPreparationId = typeof TEXT_PREPARATION_ID | typeof QWEN_TEXT_PREPARATION_ID;
export type QueryPreparationId = 'tp1' | 'qi1';
/** Applied once by the llama worker, AFTER the host's cut and cleaning. Not part of space identity. */
export const QI1_QUERY_INSTRUCTION = 'Instruct: Given a question about a software project, retrieve the project note that answers it\nQuery:';
export const DOCUMENT_PREFIX = 'search_document: ';
export const QUERY_PREFIX = 'search_query: ';
export const MAX_CHARS_PER_TEXT = 2048;

function prepare(text: string, prefix: string): string {
  // Same cleaning as the broker wire. The incumbent tokenizer discards lone
  // surrogates too; do not normalize whitespace, case or Unicode here.
  const cut = text.substring(0, MAX_CHARS_PER_TEXT);
  return prefix + cut.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

function prefixFor(preparation: string, nomicPrefix: string): string {
  if (preparation === TEXT_PREPARATION_ID) return nomicPrefix;
  if (preparation === QWEN_TEXT_PREPARATION_ID) return '';
  throw new Error('CP108_UNKNOWN_TEXT_PREPARATION');
}

// Keep the incumbent functions unary: the ONNX batch path passes prepareDocumentInput to Array.map.
export function prepareDocumentInput(text: string): string { return prepare(text, DOCUMENT_PREFIX); }
export function prepareQueryInput(text: string): string { return prepare(text, QUERY_PREFIX); }
export function prepareDocumentForSpace(text: string, preparation: string): string {
  return prepare(text, prefixFor(preparation, DOCUMENT_PREFIX));
}
/** tq1's query wire text has no instruction: the worker adds qi1 outside this cut. */
export function prepareQueryForSpace(text: string, preparation: string): string {
  return prepare(text, prefixFor(preparation, QUERY_PREFIX));
}
