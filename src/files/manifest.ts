/**
 * File Manifest Manager (§3.22)
 *
 * Responsibilities:
 * - Startup filesystem scan against project_file_manifest
 * - Hash-based change detection (mtime+size fast-path → SHA-256 confirm)
 * - Category assignment via suffix convention (file_category_suffixes)
 * - Authority assignment via pattern matching (file_authority_patterns)
 * - Deleted file detection (manifest entries with no filesystem match)
 *
 * ⚠ file_category values are fixed by DDL CHECK constraint — 5 values only (Decision 70)
 * ⚠ file_category_suffixes maps suffixes to predefined categories, does NOT create new ones
 * ⚠ write_authority patterns: first match wins; unmatched → 'project'
 * ⚠ Exclude *.sams-export.* files from ingestion entirely (§9.6)
 */

import { Database } from 'bun:sqlite';
import { readdirSync, statSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import type {
  FileCategory, WriteAuthority, ParserType,
} from '../types.js';
import {
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
  EXTENSION_PARSER_MAP,
} from '../constants.js';
import { FileScope } from './scope.js';

// ─── Hashing ──────────────────────────────────────────────────

/** Compute SHA-256 hash of file content */
export function computeFileHash(content: string | Buffer): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(content);
  return hasher.digest('hex');
}

// ─── Glob Matching ────────────────────────────────────────────

/**
 * Simple glob matcher for include/exclude patterns.
 * Uses Bun.Glob for robust matching.
 */
export function matchesGlob(filePath: string, pattern: string): boolean {
  const glob = new Bun.Glob(pattern);
  return glob.match(filePath);
}

/** Check if path matches any of the patterns */
export function matchesAny(filePath: string, patterns: string[]): boolean {
  return patterns.some(p => matchesGlob(filePath, p));
}

// ─── Live Database Exclusion (CP-stm-092 P2) ──────────────────

const SQLITE_DATABASE_NAME = /\.(?:db|sqlite|sqlite3|db3)$|-(?:wal|shm|journal)$/i;

/**
 * True when the basename of `path` names a SQLite database (`.db`, `.sqlite`, `.sqlite3`, `.db3`)
 * or one of its sidecars (`-wal`, `-shm`, `-journal`). Path only; no I/O.
 *
 * The file indexer never opens such a file. On POSIX, opening and closing a live database by
 * ordinary file I/O releases the SQLite locks every connection in this process holds on it, and
 * saved state can then be lost (CP-stm-092 A-02). This sits in code, so no include pattern can
 * override it. It covers a database-shaped requested name or symlink-resolved name, not a
 * hardlink, a bind-mount alias or a live database under another name (CP-stm-092 6.2 D3).
 */
export function isSqliteDatabaseName(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? path;
  return SQLITE_DATABASE_NAME.test(name);
}

/**
 * True when the indexer must not read `absPath`: its requested path, or its resolved real path
 * (a symlink to a database), is database-named. Uses the path and realpath only, never opening it.
 */
export function isDatabaseNamedTarget(absPath: string): boolean {
  return isSqliteDatabaseName(absPath) || isSqliteDatabaseName(realpathSync.native(absPath));
}

// ─── Category Assignment (§3.22) ──────────────────────────────

/**
 * Assign file_category based on suffix convention.
 * The suffix is matched anywhere in the filename (e.g., 'DTD-TODO_IDEAS.sams-registry.md'
 * matches '.sams-registry'). Authoritative — no false positives.
 *
 * ⚠ The 5 category values are fixed by DDL CHECK constraint (Decision 70).
 * ⚠ file_category_suffixes maps to predefined categories only.
 */
export function assignFileCategory(
  filePath: string,
  categorySuffixes: Record<string, string>,
): FileCategory {
  const fileName = filePath.split('/').pop() || filePath;
  for (const [category, suffix] of Object.entries(categorySuffixes)) {
    if (fileName.includes(suffix)) {
      return category as FileCategory;
    }
  }
  return 'project_file';
}

// ─── Authority Assignment (§3.22) ─────────────────────────────

/**
 * Assign write_authority based on path patterns. First match wins.
 * Suffix-based patterns (*.sams-registry.*) ensure authority assignment
 * regardless of file location.
 */
export function assignWriteAuthority(
  filePath: string,
  authorityPatterns: Record<string, string[]>,
): WriteAuthority {
  for (const [authority, patterns] of Object.entries(authorityPatterns)) {
    if (matchesAny(filePath, patterns)) {
      return authority as WriteAuthority;
    }
  }
  return 'project';
}

// ─── Parser Type Inference ────────────────────────────────────

/**
 * Infer parser_type from file extension (§3.22 extension→parser mapping table).
 * Code extensions are only used if they appear in file_index_code_extensions config.
 */
export function inferParserType(
  filePath: string,
  codeExtensions: string[],
): ParserType {
  const ext = extname(filePath).toLowerCase();
  const parserType = EXTENSION_PARSER_MAP[ext] as ParserType | undefined;
  if (!parserType) return 'plaintext';

  // Code parsers only active if extension is in opt-in list
  if (parserType !== 'markdown' && parserType !== 'plaintext') {
    if (!codeExtensions.includes(ext)) return 'plaintext';
  }
  return parserType;
}

// ─── Filesystem Scanning ──────────────────────────────────────

export interface ScanResult {
  newFiles: string[];          // Files not in manifest
  changedFiles: string[];      // Files with different hash
  deletedFiles: string[];      // Manifest entries with no filesystem match
  unchangedFiles: string[];    // Files matching stored hash
}

/**
 * Walk the project directory and compare against manifest.
 * Uses mtime+size as fast-path candidate detection; SHA-256 for confirmation.
 *
 * ⚠ Respects file_include_patterns and file_exclude_patterns
 * ⚠ Exclude *.sams-export.* entirely (never ingest)
 */
export function scanFilesystem(
  db: Database,
  projectPath: string,
  includePatterns: string[],
  excludePatterns: string[],
  codeExtensions: string[],
): ScanResult {
  const result: ScanResult = {
    newFiles: [],
    changedFiles: [],
    deletedFiles: [],
    unchangedFiles: [],
  };

  // 1. Collect all candidate files from filesystem
  const filesOnDisk = new Set<string>();
  const scope = new FileScope({ file_include_patterns: includePatterns, file_exclude_patterns: excludePatterns,
    file_index_code_extensions: codeExtensions });
  walkDirectory(projectPath, projectPath, includePatterns, excludePatterns,
    codeExtensions, filesOnDisk, scope);

  // 2. Compare against manifest
  const manifestRows = db.prepare(
    'SELECT id, file_path, file_hash, file_mtime, file_size FROM project_file_manifest'
  ).all() as Array<{ id: number; file_path: string; file_hash: string;
    file_mtime: number; file_size: number }>;

  const manifestMap = new Map<string, typeof manifestRows[0]>();
  for (const row of manifestRows) {
    manifestMap.set(row.file_path, row);
  }

  // 3. Check each file on disk
  for (const relPath of filesOnDisk) {
    const absPath = join(projectPath, relPath);
    const stat = statSync(absPath);
    const existing = manifestMap.get(relPath);

    if (!existing) {
      result.newFiles.push(relPath);
      continue;
    }

    // Fast-path: mtime+size unchanged → skip hash
    if (existing.file_mtime === stat.mtimeMs / 1000 &&
        existing.file_size === stat.size) {
      result.unchangedFiles.push(relPath);
      continue;
    }

    // Slow-path: compute hash to confirm change. Never read a database-named target
    // (CP-stm-092 P2); dropping it from the on-disk set lets step 4 purge its manifest row.
    if (!scope.inspect(projectPath, relPath).selected) {
      filesOnDisk.delete(relPath);
      continue;
    }
    const content = readFileSync(absPath);
    const hash = computeFileHash(content);
    if (hash === existing.file_hash) {
      // Touch without content change — update mtime in manifest
      db.prepare(
        'UPDATE project_file_manifest SET file_mtime = ?, file_size = ? WHERE id = ?'
      ).run(stat.mtimeMs / 1000, stat.size, existing.id);
      result.unchangedFiles.push(relPath);
    } else {
      result.changedFiles.push(relPath);
    }
  }

  // 4. Detect deleted files
  for (const [manifestPath] of manifestMap) {
    if (!filesOnDisk.has(manifestPath)) {
      result.deletedFiles.push(manifestPath);
    }
  }

  return result;
}

/** Recursive directory walk with include/exclude filtering */
function walkDirectory(
  baseDir: string,
  currentDir: string,
  includePatterns: string[],
  excludePatterns: string[],
  codeExtensions: string[],
  result: Set<string>,
  scope: FileScope,
): void {
  let dirEntries: any[];
  try {
    dirEntries = readdirSync(currentDir, { withFileTypes: true }) as any[];
  } catch {
    return; // Directory not readable
  }
  for (const entry of dirEntries) {
    const name = String(entry.name);
    const fullPath = join(currentDir, name);
    const relPath = relative(baseDir, fullPath).replace(/\\/g, '/');

    if (entry.isDirectory()) {
      // Skip excluded directories
      if (!scope.classify(relPath, true).selected) continue;
      walkDirectory(baseDir, fullPath, includePatterns, excludePatterns,
        codeExtensions, result, scope);
    } else if (entry.isFile()) {
      if (scope.classify(relPath).selected) {
        result.add(relPath);
      }
    }
  }
}

/** The scan's filter for a regular file: exclusions, .sams-export, database names, then inclusion. */
function isIndexCandidateFile(
  relPath: string,
  name: string,
  includePatterns: string[],
  excludePatterns: string[],
  codeExtensions: string[],
): boolean {
  // Skip excluded files
  if (matchesAny(relPath, excludePatterns)) return false;
  // Skip .sams-export files (never ingest)
  if (name.includes('.sams-export')) return false;
  // Skip database-named files before the include check (CP-stm-092 P2)
  if (isSqliteDatabaseName(name)) return false;

  // Check include patterns
  const ext = extname(name).toLowerCase();
  const isCodeExt = codeExtensions.includes(ext);
  return matchesAny(relPath, includePatterns) || isCodeExt;
}

/**
 * The index candidates directly inside one project directory (non-recursive), with the startup
 * scan's filters (CP-stm-092 P3). `relDir` is project-relative with '/' separators; '' is the
 * project root. Throws if the directory cannot be read; the caller skips it.
 */
export function listDirectoryCandidates(
  projectPath: string,
  relDir: string,
  includePatterns: string[],
  excludePatterns: string[],
  codeExtensions: string[],
  scope = new FileScope({ file_include_patterns: includePatterns, file_exclude_patterns: excludePatterns, file_index_code_extensions: codeExtensions }),
): string[] {
  if (relDir !== '' && !scope.inspect(projectPath, relDir, true).selected) return [];
  const entries = readdirSync(relDir === '' ? projectPath : join(projectPath, relDir), { withFileTypes: true });
  const candidates: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = String(entry.name);
    const relPath = relDir === '' ? name : `${relDir}/${name}`;
    if (scope.classify(relPath).selected) candidates.push(relPath);
  }
  return candidates;
}

/**
 * Upsert a file into the manifest. Called after scan or watcher event.
 * Returns the manifest row id.
 */
export function upsertManifest(
  db: Database,
  filePath: string,
  content: Buffer | string,
  stat: { mtimeMs: number; size: number },
  categorySuffixes: Record<string, string>,
  authorityPatterns: Record<string, string[]>,
  codeExtensions: string[],
): number {
  const hash = computeFileHash(content);
  const category = assignFileCategory(filePath, categorySuffixes);
  const authority = assignWriteAuthority(filePath, authorityPatterns);
  const parserType = inferParserType(filePath, codeExtensions);

  const existing = db.prepare(
    'SELECT id FROM project_file_manifest WHERE file_path = ?'
  ).get(filePath) as { id: number } | null;

  if (existing) {
    db.prepare(`
      UPDATE project_file_manifest
      SET file_hash = ?, file_mtime = ?, file_size = ?,
          parser_type = ?, file_category = ?, write_authority = ?,
          index_status = 'dirty'
      WHERE id = ?
    `).run(hash, stat.mtimeMs / 1000, stat.size, parserType, category, authority,
      existing.id);
    return existing.id;
  } else {
    const result = db.prepare(`
      INSERT INTO project_file_manifest
        (file_path, file_hash, file_mtime, file_size, parser_type,
         file_category, write_authority, index_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(filePath, hash, stat.mtimeMs / 1000, stat.size, parserType, category, authority);
    return Number(result.lastInsertRowid);
  }
}

/**
 * Delete a file from the manifest (cascade deletes all chunks).
 */
export function deleteFromManifest(db: Database, filePath: string): void {
  db.prepare('DELETE FROM project_file_manifest WHERE file_path = ?').run(filePath);
}
