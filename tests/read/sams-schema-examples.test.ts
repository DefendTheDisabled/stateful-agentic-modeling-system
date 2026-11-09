import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openFederation, openFederationReadonly } from '../../src/core/federation.js';
import { applySchema } from '../../src/core/schema.js';
import { applyServedModelSchema } from '../../src/core/served-model-schema.js';
import { executeSamsSQL } from '../../src/read/tools.js';

const ROOT = resolve(import.meta.dir, '../..');
const SCHEMA_SKILL = resolve(ROOT, 'src/templates/skills/sams-schema/SKILL.md');
const INVOCATION = /^\*\*Invocation:\*\* `target: '(project|federation)'`, `mode: '(read|write|maintenance)'`(?:, `write_tables: \['([a-z_]+)'\]`)?$/u;

type Target = 'project' | 'federation';
type Mode = 'read' | 'write' | 'maintenance';

interface DocumentedExample {
  ordinal: number;
  target: Target;
  mode: Mode;
  writeTables: string[];
  sql: string;
  statementType: string;
  targetTable: string | null;
  hasPlaceholders: boolean;
}

function stripSingleQuotedStringsForSemicolonCheck(sql: string): string {
  // Deliberately mirrors validateSql's semicolon lexer.
  return sql.replace(/'[^']*'/gu, '');
}

function stripSingleQuotedStringsForPlaceholderCheck(sql: string): string {
  return sql.replace(/'([^']|'')*'/gu, "''");
}

function extractStatementType(sql: string): string {
  const trimmed = sql.trim().toUpperCase();
  if (trimmed.startsWith('WITH')) {
    const writeMatch = trimmed.match(/\b(INSERT|UPDATE|DELETE|SELECT)\b/u);
    return writeMatch ? writeMatch[1]! : 'WITH';
  }
  return trimmed.split(/\s+/u)[0]!;
}

function extractTargetTable(sql: string): string | null {
  const upper = sql.trim().toUpperCase();
  const insertMatch = upper.match(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(\w+)/u);
  if (insertMatch) return insertMatch[1]!.toLowerCase();
  const updateMatch = upper.match(/UPDATE\s+(?:OR\s+\w+\s+)?(\w+)\s+SET/u);
  if (updateMatch) return updateMatch[1]!.toLowerCase();
  const deleteMatch = upper.match(/DELETE\s+FROM\s+(\w+)/u);
  return deleteMatch ? deleteMatch[1]!.toLowerCase() : null;
}

function parseUsefulQueryExamples(): DocumentedExample[] {
  const document = readFileSync(SCHEMA_SKILL, 'utf8').replace(/\r\n/gu, '\n');
  const start = document.indexOf('## Useful Query Patterns');
  const end = document.indexOf('\n---\n', start);
  if (start < 0 || end < 0) throw new Error('Useful Query Patterns section is missing or unterminated');
  const section = document.slice(start, end);
  const examples: DocumentedExample[] = [];

  for (const match of section.matchAll(/```sql\n([\s\S]*?)\n```/gu)) {
    const prefix = section.slice(0, match.index).trimEnd();
    const invocationLine = prefix.split('\n').at(-1) ?? '';
    const invocation = invocationLine.match(INVOCATION);
    if (!invocation) throw new Error(`SQL fence ${examples.length + 1} lacks exact external invocation metadata`);
    const target = invocation[1] as Target;
    const mode = invocation[2] as Mode;
    const writeTables = invocation[3] ? [invocation[3]] : [];
    const sql = match[1]!; // Exact documented payload: never trim, strip, or rewrite.
    examples.push({
      ordinal: examples.length + 1,
      target,
      mode,
      writeTables,
      sql,
      statementType: extractStatementType(sql),
      targetTable: extractTargetTable(sql),
      hasPlaceholders: /\?(?:\d+)?/u.test(stripSingleQuotedStringsForPlaceholderCheck(sql)),
    });
  }
  return examples;
}

const expectedInventory: Array<[Target, Mode, string, string | null, boolean]> = [
  ['project', 'read', 'SELECT', null, true],
  ['project', 'read', 'SELECT', null, true],
  ['project', 'read', 'SELECT', null, true],
  ['project', 'read', 'SELECT', null, false],
  ['project', 'read', 'SELECT', null, false],
  ['federation', 'write', 'INSERT', 'registry_entries', true], // CP-stm-109 C11: type_seq allocated inside the INSERT,
  ['federation', 'read', 'SELECT', null, true], // then the new row read back by session and title
  ['federation', 'write', 'INSERT', 'registry_project_associations', true],
  ['project', 'read', 'SELECT', null, true],
  ['project', 'read', 'SELECT', null, true],
  // CP-stm-126: patterns 9-11 record, correct and delete through sams_assessment; their session_agents writes are gone.
  ['project', 'read', 'SELECT', null, true], // 9: find a row's id
  ['project', 'read', 'SELECT', null, true], // 10: one agent model's attributed rows
  ['project', 'read', 'SELECT', null, false],
];

let projectDb: Database;
let federationDb: Database;
let federationReadDb: Database;
let federationRoot: string;

beforeAll(() => {
  projectDb = new Database(':memory:');
  applySchema(projectDb);
  applyServedModelSchema(projectDb); // CP-stm-126: patterns 9 and 10 read migration 22's columns
  federationRoot = mkdtempSync(join(tmpdir(), 'sams-schema-examples-'));
  federationDb = openFederation(federationRoot);
  federationReadDb = openFederationReadonly(federationRoot);
});

afterAll(() => {
  federationDb.close();
  federationReadDb.close();
  projectDb.close();
  Bun.gc(true);
  try {
    rmSync(federationRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {
    // Bun can retain a transient Windows WAL handle until process teardown.
    // The test root is inside the runner's isolated temp root, which is removed
    // by the isolation harness after the test process exits.
  }
});

describe('sams-schema Useful Query Patterns executable corpus', () => {
  test('has the exact 13-example inventory and validateSql-aligned lexical contract', () => {
    const examples = parseUsefulQueryExamples();
    expect(examples).toHaveLength(13); // CP-stm-126: 18 less patterns 9-11's five session_agents statements
    expect(examples.map(example => [
      example.target,
      example.mode,
      example.statementType,
      example.targetTable,
      example.hasPlaceholders,
    ])).toEqual(expectedInventory);
    expect(examples.filter(example => example.mode === 'read')).toHaveLength(11);
    expect(examples.filter(example => example.mode === 'write')).toHaveLength(2);
    expect(examples.filter(example => example.mode === 'maintenance')).toHaveLength(0);
    expect(examples.filter(example => example.hasPlaceholders)).toHaveLength(10);
    expect(examples.filter(example => !example.hasPlaceholders && example.mode === 'read')).toHaveLength(3);

    for (const example of examples) {
      expect(stripSingleQuotedStringsForSemicolonCheck(example.sql)).not.toContain(';');
      expect(example.sql).not.toMatch(/(?:\.\.\.|…)/u);
      expect(example.sql).not.toMatch(/^\s*--/u);
      if (example.mode === 'read') {
        expect(example.writeTables).toEqual([]);
        expect(['SELECT', 'PRAGMA']).toContain(example.statementType);
        expect(example.targetTable).toBeNull();
      } else {
        expect(example.targetTable).not.toBeNull();
        expect(example.writeTables).toEqual([example.targetTable!]);
        expect(['INSERT', 'UPDATE', 'DELETE']).toContain(example.statementType);
      }
    }
  });

  test('prepares every placeholder example byte-exact against its disposable schema', () => {
    const examples = parseUsefulQueryExamples().filter(example => example.hasPlaceholders);
    expect(examples).toHaveLength(10);
    for (const example of examples) {
      const targetDb = example.target === 'federation' ? federationDb : projectDb;
      expect(() => {
        const statement = targetDb.prepare(example.sql);
        statement.finalize();
      }).not.toThrow();
    }
  });

  test('executes all self-contained reads through executeSamsSQL without transport normalization', () => {
    const examples = parseUsefulQueryExamples().filter(example => !example.hasPlaceholders);
    expect(examples).toHaveLength(3);
    for (const example of examples) {
      expect(example.mode).toBe('read');
      const result = executeSamsSQL(projectDb, projectDb, {
        query: example.sql,
        mode: 'read',
        target: example.target,
      }, null, federationDb, federationReadDb);
      expect(Array.isArray(result.rows)).toBe(true);
    }
  });
});
