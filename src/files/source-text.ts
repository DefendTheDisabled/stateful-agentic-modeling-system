/**
 * Decoding of file bytes into the text the file index represents (CP-stm-111 3.1).
 * Author: Assistant-Sonnet 2026-10-28T01:29-05:00
 *
 * Pure: bytes in, decoded text out. No filesystem, no database, no configuration, no content in any error.
 * Source spans, hashes of decoded text and line/offset locators all refer to the string returned here; the
 * manifest hash still covers the original bytes.
 *
 * The rule is deterministic and never guesses a legacy code page:
 *   1. A leading BOM selects the encoding and is removed exactly once (EF BB BF = UTF-8, FF FE = UTF-16LE,
 *      FE FF = UTF-16BE). A second U+FEFF after it is ordinary content and stays.
 *   2. UTF-16 is decoded strictly: an odd byte count or an unpaired surrogate is a source exception.
 *   3. A NUL byte in input without a BOM is a source exception, so UTF-16 without a BOM and binary files are
 *      refused instead of being indexed as NUL-interleaved UTF-8. A decoded U+0000 after a BOM is one too
 *      (this also refuses a UTF-32LE BOM, whose first two bytes read as UTF-16LE).
 *   4. Everything else is UTF-8. Invalid sequences become U+FFFD and `decodeLossy` says so; a valid literal
 *      U+FFFD in the input is not an error and does not set the flag.
 */

/** Why a file cannot be indexed as text. The detail of the failure is the code alone; no byte or text is kept. */
export const FILE_SOURCE_DECODE_CODES = ['nul_byte', 'nul_char', 'invalid_utf16'] as const;
export type FileSourceDecodeCode = (typeof FILE_SOURCE_DECODE_CODES)[number];

/** Encoding that produced the text. The three BOM encodings had their marker removed. */
export type FileSourceEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be';

export interface DecodedFileSource {
  text: string;
  /** True when invalid UTF-8 was replaced by U+FFFD, so the text is not a lossless image of the bytes. */
  decodeLossy: boolean;
  encoding: FileSourceEncoding;
}

/** A source exception. Its message carries only the code, never file content. */
export class FileSourceDecodeError extends Error {
  readonly code: FileSourceDecodeCode;

  constructor(code: FileSourceDecodeCode) {
    super(`file source cannot be indexed as text: ${code}`);
    this.name = 'FileSourceDecodeError';
    this.code = code;
  }
}

// ignoreBOM keeps the decoder from consuming a marker itself: this module removes the marker once, explicitly.
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UTF8_REPLACING = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const UTF16LE_STRICT = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true });
const UTF16BE_STRICT = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true });

function decodeUtf8(body: Uint8Array, encoding: FileSourceEncoding, refuseNulChar: boolean): DecodedFileSource {
  let text: string;
  let decodeLossy = false;
  try {
    text = UTF8_STRICT.decode(body);
  } catch {
    // Only invalid UTF-8 reaches here (a valid U+FFFD decodes strictly). Decode again, replacing.
    text = UTF8_REPLACING.decode(body);
    decodeLossy = true;
  }
  if (refuseNulChar && text.includes('\u0000')) throw new FileSourceDecodeError('nul_char');
  return { text, decodeLossy, encoding };
}

function decodeUtf16(body: Uint8Array, decoder: TextDecoder, encoding: FileSourceEncoding): DecodedFileSource {
  let text: string;
  try {
    text = decoder.decode(body);
  } catch {
    throw new FileSourceDecodeError('invalid_utf16');
  }
  if (text.includes('\u0000')) throw new FileSourceDecodeError('nul_char');
  return { text, decodeLossy: false, encoding };
}

/**
 * Decode `bytes` per the rule above. Throws FileSourceDecodeError for a source exception; returns the
 * decoded text, the lossy flag and the encoding otherwise. Does not modify `bytes`.
 */
export function decodeFileSource(bytes: Uint8Array): DecodedFileSource {
  const length = bytes.length;
  if (length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return decodeUtf8(bytes.subarray(3), 'utf-8-bom', true);
  }
  if (length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeUtf16(bytes.subarray(2), UTF16LE_STRICT, 'utf-16le');
  }
  if (length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16(bytes.subarray(2), UTF16BE_STRICT, 'utf-16be');
  }
  if (bytes.indexOf(0) !== -1) throw new FileSourceDecodeError('nul_byte');
  return decodeUtf8(bytes, 'utf-8', false);
}
