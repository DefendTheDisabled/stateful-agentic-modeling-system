/**
 * CP-stm-111 3.1 / G-SOURCE: decodeFileSource. One test per rule of the deterministic decoding contract, each with
 * a confusable negative (the nearest input that must be handled differently). Synthetic bytes only.
 * Author: Assistant-Sonnet 2026-10-28T01:32-05:00
 */
import { describe, expect, test } from 'bun:test';
import {
  decodeFileSource,
  FILE_SOURCE_DECODE_CODES,
  FileSourceDecodeError,
  type FileSourceDecodeCode,
} from '../../src/files/source-text.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};

/** UTF-16 bytes of `text` (one unit per char code, so lone surrogates can be built), with or without a BOM. */
function utf16(text: string, endian: 'le' | 'be', bom = true): Uint8Array {
  const out = new Uint8Array((text.length + (bom ? 1 : 0)) * 2);
  const view = new DataView(out.buffer);
  let at = 0;
  const put = (unit: number) => { view.setUint16(at, unit, endian === 'le'); at += 2; };
  if (bom) put(0xfeff);
  for (let i = 0; i < text.length; i++) put(text.charCodeAt(i));
  return out;
}

function failure(input: Uint8Array): FileSourceDecodeError {
  try {
    decodeFileSource(input);
  } catch (error) {
    expect(error).toBeInstanceOf(FileSourceDecodeError);
    return error as FileSourceDecodeError;
  }
  throw new Error('expected decodeFileSource to throw');
}

describe('decodeFileSource: UTF-8', () => {
  test('plain UTF-8 round-trips, including astral text; empty input is an empty UTF-8 text', () => {
    const text = 'ASCII, caf\u00e9, \u65e5\u672c\u8a9e, \u{1F600}\n';
    expect(decodeFileSource(utf8(text))).toEqual({ text, decodeLossy: false, encoding: 'utf-8' });
    expect(decodeFileSource(new Uint8Array(0))).toEqual({ text: '', decodeLossy: false, encoding: 'utf-8' });
  });

  test('a UTF-8 BOM is removed exactly once; a second U+FEFF is content', () => {
    const bom = bytes(0xef, 0xbb, 0xbf);
    expect(decodeFileSource(concat(bom, utf8('abc')))).toEqual({ text: 'abc', decodeLossy: false, encoding: 'utf-8-bom' });
    expect(decodeFileSource(bom)).toEqual({ text: '', decodeLossy: false, encoding: 'utf-8-bom' });
    expect(decodeFileSource(concat(bom, bom, utf8('abc'))).text).toBe('\ufeffabc');
    // Confusable negative: U+FEFF that is not at the very start is never touched.
    expect(decodeFileSource(utf8('a\ufeffb')).text).toBe('a\ufeffb');
  });

  test('invalid UTF-8 is replaced, flagged lossy, and the valid text around it is kept', () => {
    const lone = decodeFileSource(concat(utf8('a'), bytes(0xff), utf8('b')));
    expect(lone).toEqual({ text: 'a\ufffdb', decodeLossy: true, encoding: 'utf-8' });
    const truncated = decodeFileSource(concat(utf8('caf'), bytes(0xc3))); // a lead byte with no continuation
    expect(truncated.text).toBe('caf\ufffd');
    expect(truncated.decodeLossy).toBe(true);
    // A UTF-8 encoded surrogate (CESU-8) and an overlong NUL are invalid UTF-8, not a NUL exception.
    expect(decodeFileSource(bytes(0xed, 0xa0, 0x80)).decodeLossy).toBe(true);
    expect([...decodeFileSource(bytes(0xc0, 0x80)).text].every(unit => unit === '\ufffd')).toBe(true);
  });

  test('a valid literal U+FFFD is not lossy; mixed with an invalid byte, both survive and the flag is set', () => {
    const literal = decodeFileSource(utf8('x\ufffdy'));
    expect(literal).toEqual({ text: 'x\ufffdy', decodeLossy: false, encoding: 'utf-8' });
    const mixed = decodeFileSource(concat(utf8('x\ufffd'), bytes(0xff), utf8('y')));
    expect(mixed.text).toBe('x\ufffd\ufffdy');
    expect(mixed.decodeLossy).toBe(true);
  });
});

describe('decodeFileSource: UTF-16 by BOM', () => {
  const text = 'hello \u00e9 \u{1F600}\n# heading';

  test('LE and BE with a BOM decode strictly, remove the marker once and report no loss', () => {
    expect(decodeFileSource(utf16(text, 'le'))).toEqual({ text, decodeLossy: false, encoding: 'utf-16le' });
    expect(decodeFileSource(utf16(text, 'be'))).toEqual({ text, decodeLossy: false, encoding: 'utf-16be' });
    expect(decodeFileSource(utf16('', 'le')).text).toBe('');
    expect(decodeFileSource(utf16('\ufeffx', 'be')).text).toBe('\ufeffx'); // the second marker is content
  });

  test('strict UTF-16: an unpaired surrogate or an odd byte count is a source exception, never a lossy decode', () => {
    expect(failure(utf16('a\ud800b', 'le')).code).toBe('invalid_utf16'); // lone high surrogate
    expect(failure(utf16('a\udc00b', 'be')).code).toBe('invalid_utf16'); // lone low surrogate
    expect(failure(concat(utf16('ab', 'le'), bytes(0x63))).code).toBe('invalid_utf16'); // odd length
    expect(failure(bytes(0xfe, 0xff, 0x00)).code).toBe('invalid_utf16');
    // Confusable negative: a correctly paired surrogate is fine.
    expect(decodeFileSource(utf16('a\u{1F600}b', 'le')).text).toBe('a\u{1F600}b');
  });
});

describe('decodeFileSource: NUL and unsupported encodings', () => {
  test('a NUL byte without a BOM is refused, so UTF-16 without a BOM is never read as NUL-interleaved UTF-8', () => {
    expect(failure(bytes(0x61, 0x00, 0x62, 0x00)).code).toBe('nul_byte'); // "ab" as UTF-16LE, no BOM
    expect(failure(utf16('ab', 'be', false)).code).toBe('nul_byte');
    expect(failure(concat(utf8('text'), bytes(0), utf8('more'))).code).toBe('nul_byte');
    expect(failure(bytes(0)).code).toBe('nul_byte');
    // Confusable negative: the same characters in UTF-8 are fine.
    expect(decodeFileSource(utf8('ab')).text).toBe('ab');
  });

  test('a decoded U+0000 after a BOM is refused, which also refuses UTF-32', () => {
    expect(failure(concat(bytes(0xef, 0xbb, 0xbf), utf8('a'), bytes(0), utf8('b'))).code).toBe('nul_char');
    expect(failure(utf16('a\u0000b', 'le')).code).toBe('nul_char');
    // UTF-32LE with BOM (FF FE 00 00 'a' 00 00 00) reads as UTF-16LE up to a U+0000.
    expect(failure(bytes(0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00)).code).toBe('nul_char');
    // UTF-32BE with BOM starts with a NUL byte and has no recognised BOM.
    expect(failure(bytes(0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61)).code).toBe('nul_byte');
  });

  test('exceptions are typed and carry no file content', () => {
    const secret = 'SECRET-TOKEN-12345';
    for (const input of [
      concat(utf8(secret), bytes(0), utf8(secret)),
      concat(bytes(0xef, 0xbb, 0xbf), utf8(secret), bytes(0)),
      utf16(`${secret}\ud800`, 'le'),
    ]) {
      const error = failure(input);
      expect(FILE_SOURCE_DECODE_CODES).toContain(error.code as FileSourceDecodeCode);
      expect(error.name).toBe('FileSourceDecodeError');
      expect(error.message).toBe(`file source cannot be indexed as text: ${error.code}`);
      expect(error.message).not.toContain('SECRET');
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('SECRET');
    }
  });
});

describe('decodeFileSource: purity', () => {
  test('does not modify its input and accepts a Buffer view', () => {
    const input = concat(bytes(0xef, 0xbb, 0xbf), utf8('keep'), bytes(0xff));
    const copy = Uint8Array.from(input);
    decodeFileSource(input);
    expect(input).toEqual(copy);
    expect(decodeFileSource(Buffer.from('buffer \u{1F600}')).text).toBe('buffer \u{1F600}');
  });

  test('a multi-megabyte input decodes exactly, lossless and lossy', () => {
    const body = 'abcdefghij'.repeat(400_000); // 4 MB
    expect(decodeFileSource(utf8(body)).text.length).toBe(body.length);
    const lossy = decodeFileSource(concat(utf8(body), bytes(0xff)));
    expect(lossy.decodeLossy).toBe(true);
    expect(lossy.text).toBe(`${body}\ufffd`);
  });
});
