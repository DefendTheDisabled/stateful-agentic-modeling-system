/**
 * File Chunkers (§3.22)
 *
 * Four parser implementations selected by parser_type:
 * - MarkdownChunker: H1-H4 heading-aware
 * - TypeScriptChunker: Regex-based top-level declaration detection
 * - PythonChunker: Same regex approach — def, class, async def
 * - PlaintextChunker: Paragraph-based splitting
 *
 * ⚠ section_key must be STABLE across edits (heading text, not line numbers)
 * ⚠ Duplicate headings disambiguated with ordinal suffix (__2, __3, etc.)
 * ⚠ Code chunkers use regex heuristics, not AST — covers 95%+ of standard code
 * ⚠ FILE_CHUNK_TARGET_TOKENS (512) is the oversized-section split target
 */

import type { FileSection, FileChunker, ParserType } from '../types.js';
import { FILE_CHUNK_TARGET_TOKENS } from '../constants.js';

// ─── Token estimation (same as session-embeddings.ts) ─────────

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ─── Section Key Deduplication ────────────────────────────────

/** Disambiguate duplicate section keys with ordinal suffix */
function deduplicateKeys(sections: FileSection[]): FileSection[] {
  const counts = new Map<string, number>();
  return sections.map(s => {
    const count = (counts.get(s.sectionKey) ?? 0) + 1;
    counts.set(s.sectionKey, count);
    if (count > 1) {
      return { ...s, sectionKey: `${s.sectionKey}__${count}` };
    }
    return s;
  });
}

// ─── Chunk Splitting Utility ──────────────────────────────────

interface ChunkResult {
  chunkContent: string;
  lineStart: number;
  lineEnd: number;
  chunkIndex: number;
}

/**
 * Split a section's content into target-sized chunks at paragraph boundaries.
 * Used when a section exceeds FILE_CHUNK_TARGET_TOKENS.
 */
function splitAtParagraphs(
  content: string,
  baseLineStart: number,
  targetTokens: number,
): ChunkResult[] {
  const totalTokens = estimateTokens(content);
  if (totalTokens <= targetTokens) {
    const lineCount = content.split('\n').length;
    return [{
      chunkContent: content,
      lineStart: baseLineStart,
      lineEnd: baseLineStart + lineCount - 1,
      chunkIndex: 0,
    }];
  }

  const paragraphs = content.split(/\n\n+/);
  const chunks: ChunkResult[] = [];
  let currentContent: string[] = [];
  let currentTokens = 0;
  let currentLineStart = baseLineStart;
  let lineOffset = 0;

  for (const para of paragraphs) {
    const paraTokens = estimateTokens(para);
    const paraLines = para.split('\n').length;

    if (currentTokens + paraTokens > targetTokens && currentContent.length > 0) {
      // Flush current chunk
      const text = currentContent.join('\n\n');
      chunks.push({
        chunkContent: text,
        lineStart: currentLineStart,
        lineEnd: currentLineStart + text.split('\n').length - 1,
        chunkIndex: chunks.length,
      });
      currentLineStart = baseLineStart + lineOffset;
      currentContent = [];
      currentTokens = 0;
    }

    currentContent.push(para);
    currentTokens += paraTokens;
    lineOffset += paraLines + 1; // +1 for blank line separator
  }

  if (currentContent.length > 0) {
    const text = currentContent.join('\n\n');
    chunks.push({
      chunkContent: text,
      lineStart: currentLineStart,
      lineEnd: currentLineStart + text.split('\n').length - 1,
      chunkIndex: chunks.length,
    });
  }

  return chunks;
}

// ─── MarkdownChunker ──────────────────────────────────────────

/**
 * MarkdownChunker (§3.22): Heading-aware (H1-H4).
 * Section key = heading text (normalized).
 */
export class MarkdownChunker implements FileChunker {
  readonly parserType: ParserType = 'markdown';

  parseSections(content: string): FileSection[] {
    const lines = content.split('\n');
    const sections: FileSection[] = [];
    let currentSection: FileSection | null = null;
    let preambleContent: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);

      if (headingMatch) {
        // Flush preamble if this is the first heading
        if (!currentSection && preambleContent.length > 0) {
          const trimmed = preambleContent.join('\n').trim();
          if (trimmed.length > 0) {
            sections.push({
              sectionKey: '__preamble__',
              sectionHeading: '(preamble)',
              content: trimmed,
              lineStart: 1,
              lineEnd: i,
            });
          }
        }

        // Flush previous section
        if (currentSection) {
          currentSection.lineEnd = i;
          sections.push(currentSection);
        }

        const headingText = headingMatch[2].trim();
        currentSection = {
          sectionKey: headingText,
          sectionHeading: line.trim(),
          content: '',
          lineStart: i + 1,
          lineEnd: i + 1,
        };
      } else if (currentSection) {
        currentSection.content += (currentSection.content ? '\n' : '') + line;
      } else {
        preambleContent.push(line);
      }
    }

    // Flush final section
    if (currentSection) {
      currentSection.lineEnd = lines.length;
      sections.push(currentSection);
    } else if (preambleContent.length > 0) {
      // File has no headings — entire file is one section
      const trimmed = preambleContent.join('\n').trim();
      if (trimmed.length > 0) {
        sections.push({
          sectionKey: '__file__',
          sectionHeading: '(file)',
          content: trimmed,
          lineStart: 1,
          lineEnd: lines.length,
        });
      }
    }

    return deduplicateKeys(sections);
  }

  chunkSection(section: FileSection, targetTokens: number = FILE_CHUNK_TARGET_TOKENS): ChunkResult[] {
    return splitAtParagraphs(section.content, section.lineStart, targetTokens);
  }
}

// ─── TypeScriptChunker ────────────────────────────────────────

/**
 * TypeScriptChunker (§3.22): Regex-based top-level declaration detection.
 * Matches: export function, async function, class, interface, type, enum, const/let/var
 * section_key = declaration name. Pre-declaration code → __preamble__.
 *
 * ⚠ Regex covers 95%+ of real TypeScript files
 * ⚠ JS/TS/TSX/JSX all use this chunker (§3.22 extension→parser table)
 */
export class TypeScriptChunker implements FileChunker {
  readonly parserType: ParserType = 'typescript';

  private static readonly DECLARATION_RE =
    /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+(\w+)|class\s+(\w+)|interface\s+(\w+)|type\s+(\w+)\s*[=<]|enum\s+(\w+)|(?:const|let|var)\s+(\w+))/;

  parseSections(content: string): FileSection[] {
    const lines = content.split('\n');
    const sections: FileSection[] = [];
    let currentName: string | null = null;
    let currentStart = 0;
    let currentContent: string[] = [];
    let preambleContent: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(TypeScriptChunker.DECLARATION_RE);

      if (match) {
        const name = match[1] || match[2] || match[3] || match[4] || match[5] || match[6];

        // Flush preamble or previous section
        if (currentName === null && preambleContent.length > 0) {
          const trimmed = preambleContent.join('\n').trim();
          if (trimmed.length > 0) {
            sections.push({
              sectionKey: '__preamble__',
              sectionHeading: '(imports & module-level)',
              content: trimmed,
              lineStart: 1,
              lineEnd: i,
            });
          }
        } else if (currentName !== null) {
          sections.push({
            sectionKey: currentName,
            sectionHeading: currentName,
            content: currentContent.join('\n'),
            lineStart: currentStart + 1,
            lineEnd: i,
          });
        }

        currentName = name;
        currentStart = i;
        currentContent = [line];
      } else if (currentName !== null) {
        currentContent.push(line);
      } else {
        preambleContent.push(line);
      }
    }

    // Flush final
    if (currentName !== null) {
      sections.push({
        sectionKey: currentName,
        sectionHeading: currentName,
        content: currentContent.join('\n'),
        lineStart: currentStart + 1,
        lineEnd: lines.length,
      });
    } else if (preambleContent.length > 0) {
      const trimmed = preambleContent.join('\n').trim();
      if (trimmed.length > 0) {
        sections.push({
          sectionKey: '__file__',
          sectionHeading: '(file)',
          content: trimmed,
          lineStart: 1,
          lineEnd: lines.length,
        });
      }
    }

    return deduplicateKeys(sections);
  }

  chunkSection(section: FileSection, targetTokens: number = FILE_CHUNK_TARGET_TOKENS): ChunkResult[] {
    return splitAtParagraphs(section.content, section.lineStart, targetTokens);
  }
}

// ─── PythonChunker ────────────────────────────────────────────

/**
 * PythonChunker (§3.22): Same regex approach as TypeScript.
 * Top-level def, class, async def at zero indentation.
 * section_key = declaration name. Pre-declaration code → __preamble__.
 */
export class PythonChunker implements FileChunker {
  readonly parserType: ParserType = 'python';

  private static readonly DECLARATION_RE =
    /^(?:async\s+)?(?:def\s+(\w+)|class\s+(\w+))/;

  parseSections(content: string): FileSection[] {
    const lines = content.split('\n');
    const sections: FileSection[] = [];
    let currentName: string | null = null;
    let currentStart = 0;
    let currentContent: string[] = [];
    let preambleContent: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Only match at zero indentation (top-level)
      if (line.length > 0 && line[0] !== ' ' && line[0] !== '\t') {
        const match = line.match(PythonChunker.DECLARATION_RE);
        if (match) {
          const name = match[1] || match[2];

          if (currentName === null && preambleContent.length > 0) {
            const trimmed = preambleContent.join('\n').trim();
            if (trimmed.length > 0) {
              sections.push({
                sectionKey: '__preamble__',
                sectionHeading: '(module-level)',
                content: trimmed,
                lineStart: 1,
                lineEnd: i,
              });
            }
          } else if (currentName !== null) {
            sections.push({
              sectionKey: currentName,
              sectionHeading: currentName,
              content: currentContent.join('\n'),
              lineStart: currentStart + 1,
              lineEnd: i,
            });
          }

          currentName = name;
          currentStart = i;
          currentContent = [line];
          continue;
        }
      }

      if (currentName !== null) {
        currentContent.push(line);
      } else {
        preambleContent.push(line);
      }
    }

    // Flush final
    if (currentName !== null) {
      sections.push({
        sectionKey: currentName,
        sectionHeading: currentName,
        content: currentContent.join('\n'),
        lineStart: currentStart + 1,
        lineEnd: lines.length,
      });
    } else if (preambleContent.length > 0) {
      const trimmed = preambleContent.join('\n').trim();
      if (trimmed.length > 0) {
        sections.push({
          sectionKey: '__file__',
          sectionHeading: '(file)',
          content: trimmed,
          lineStart: 1,
          lineEnd: lines.length,
        });
      }
    }

    return deduplicateKeys(sections);
  }

  chunkSection(section: FileSection, targetTokens: number = FILE_CHUNK_TARGET_TOKENS): ChunkResult[] {
    return splitAtParagraphs(section.content, section.lineStart, targetTokens);
  }
}

// ─── PlaintextChunker ─────────────────────────────────────────

/**
 * PlaintextChunker (§3.22): Paragraph-based splitting.
 * section_key = __paragraph_N. FILE_CHUNK_TARGET_TOKENS target chunks.
 */
export class PlaintextChunker implements FileChunker {
  readonly parserType: ParserType = 'plaintext';

  parseSections(content: string): FileSection[] {
    const paragraphs = content.split(/\n\n+/);
    const sections: FileSection[] = [];
    let lineOffset = 1;

    for (let i = 0; i < paragraphs.length; i++) {
      const para = paragraphs[i].trim();
      if (para.length === 0) {
        lineOffset += 1;
        continue;
      }
      const paraLines = para.split('\n').length;
      sections.push({
        sectionKey: `__paragraph_${i}`,
        sectionHeading: para.substring(0, 80),
        content: para,
        lineStart: lineOffset,
        lineEnd: lineOffset + paraLines - 1,
      });
      lineOffset += paraLines + 1; // +1 for blank line separator
    }

    return sections; // No dedup needed — keys are positional by design
  }

  chunkSection(section: FileSection, targetTokens: number = FILE_CHUNK_TARGET_TOKENS): ChunkResult[] {
    return splitAtParagraphs(section.content, section.lineStart, targetTokens);
  }
}

// ─── Chunker Factory ──────────────────────────────────────────

const CHUNKER_MAP: Record<ParserType, FileChunker> = {
  markdown: new MarkdownChunker(),
  typescript: new TypeScriptChunker(),
  python: new PythonChunker(),
  plaintext: new PlaintextChunker(),
};

export function getChunker(parserType: ParserType): FileChunker {
  return CHUNKER_MAP[parserType] ?? CHUNKER_MAP.plaintext;
}
