/**
 * CP-stm-099 Parts C and D through the real native and bridge tools: `session_read` in byte parts (G-C1-G-C3) and
 * `session_search` pages with matched excerpts, paging and the object shape (G-D1 (i), G-D2).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:56-05:00
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS, type SamsConfig } from '../../src/plugin/config.js';
import { formatLinedArray } from '../../src/plugin/search-output.js';
import { READ_HOW_MESSAGES, READ_NOTE_SESSION_SEARCH, lineCount, utf8Length } from '../../src/plugin/read-output.js';
import { selectPassages } from '../../src/plugin/passages.js';
import { sessionRead } from '../../src/session/session-access.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { AttributedMockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { PROJECT_IDS, PROJECT_PATHS, certifyTestSessions, createOpenCodeTestDb, seedOpenCodeData } from './session-test-helpers.js';

const READ = 'ses_cp099_read';
const T0 = new Date('2026-02-01T10:00:00Z').getTime();
let db: Database;
let vecAvailable = false;
let openCodeDb: Database;

const ctx = {
  sessionID: 'ses_cp099_caller', messageID: 'msg_cp099_caller', agent: 'build', directory: PROJECT_PATHS.MAIN, worktree: PROJECT_PATHS.MAIN,
  abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
} as any;

function tools(config: Partial<SamsConfig> = {}, extra: Record<string, unknown> = {}) {
  return createOpenCodeTools({
    db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
    projectPath: PROJECT_PATHS.MAIN, sessionDb: openCodeDb, resolvedConfig: { ...CONFIG_DEFAULTS, ...config }, ...extra,
  } as any);
}

function bridge(config: Partial<SamsConfig> = {}) {
  return createMCPTools({
    db, readDb: db, embeddingProvider: null, federationDb: null, projectId: 'test-project', projectPath: PROJECT_PATHS.MAIN,
    sessionDb: openCodeDb, resolvedConfig: { ...CONFIG_DEFAULTS, ...config },
  } as any);
}

let messageSeq = 0;
function addMessage(sessionId: string, role: 'user' | 'assistant', text: string, at: number): string {
  const id = `msg_cp099_${String(++messageSeq).padStart(3, '0')}`;
  openCodeDb.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, at, at, JSON.stringify(role === 'user' ? { role } : { role, agent: 'build', modelID: 'm' }));
  openCodeDb.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`part_${id}`, id, sessionId, at, at, JSON.stringify({ type: 'text', text }));
  return id;
}

/** A long message whose JSON needs escapes everywhere: quotes, backslashes, newlines, tabs, CJK and an astral character. */
function hardText(bytes: number): string {
  const unit = 'He said "C:\\path\\to\\file"\n\tline — 決定 😀 and more words; ';
  let out = '';
  while (utf8Length(out) < bytes) out += unit;
  return out;
}

/** Follow continue_with from a first call; return every part's text. */
async function readAll(execute: (args: any) => Promise<string>, args: Record<string, unknown>): Promise<string[]> {
  const parts: string[] = [];
  let next: Record<string, unknown> | null = args;
  while (next) {
    const text = await execute(next);
    parts.push(text);
    const first = text.slice(0, text.indexOf('\n'));
    const head = first.startsWith('{"output_part"') ? JSON.parse(first).output_part : null;
    next = head ? head.continue_with : null;
    if (parts.length > 50) throw new Error('no end');
  }
  return parts;
}
const bodyOf = (text: string) => (text.startsWith('{"output_part"') ? text.slice(text.indexOf('\n') + 1) : text);
const headOf = (text: string) => JSON.parse(text.slice(0, text.indexOf('\n'))).output_part;

let indexRow = 1;
function indexChunk(sessionId: string, messageIndex: number, chunkIndex: number, content: string, preview = content.slice(0, 200)): number {
  const id = indexRow++;
  db.prepare(`INSERT INTO session_message_embeddings (id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
    VALUES (?, ?, ?, ?, 'user', ?, ?, 'skipped')`).run(id, sessionId, messageIndex, chunkIndex, `h${id}`, preview);
  db.prepare('INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, messageIndex, chunkIndex, content);
  return id;
}

function unitVector(cosine: number): Float32Array {
  const v = new Float32Array(768);
  v[0] = cosine;
  v[1] = Math.sqrt(1 - cosine * cosine);
  return v;
}

const FILLER = 'This sentence is filler about an unrelated topic and nothing else. ';

/** sqlite-vec availability, probed once at load so the vector test is visibly skipped rather than passing empty. */
const VEC_PROBE = createTestDb();
const vectorTest = VEC_PROBE.vecAvailable ? test : test.skip;
cleanupDb(VEC_PROBE.db);

beforeAll(() => {
  const created = createTestDb();
  db = created.db;
  vecAvailable = created.vecAvailable;
  seedProjectMeta(db, 'test-project');
  db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid-001')");
  openCodeDb = createOpenCodeTestDb();
  seedOpenCodeData(openCodeDb);
  openCodeDb.prepare('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, ?, ?)')
    .run(READ, PROJECT_IDS.MAIN, 'CP-099 parts', T0, T0);
  addMessage(READ, 'user', hardText(150_000), T0);            // about 147 KB of text: spans several parts
  for (let i = 1; i <= 5; i++) addMessage(READ, i % 2 ? 'assistant' : 'user', `short message ${i} ${'x'.repeat(200)}`, T0 + i * 1000);

  // Session index for session_search. ses_d_excerpt: the query word sits late in a 2 KB chunk.
  indexChunk('ses_d_excerpt', 0, 0, `${FILLER.repeat(25)}The aubergine specimen was catalogued. ${FILLER.repeat(5)}`);
  // ses_d_heading: a word only in a heading.
  indexChunk('ses_d_heading', 0, 0, `# Quokka habitat notes\n${FILLER.repeat(6)}`);
  // ses_d_chunks: two chunks of one message; the second has the words.
  indexChunk('ses_d_chunks', 0, 0, `${FILLER.repeat(4)}`);
  indexChunk('ses_d_chunks', 0, 1, `${FILLER.repeat(3)}Pangolin scales were measured. ${FILLER}`);
  // ses_d_page: 30 messages for paging, each with the paging word.
  for (let i = 0; i < 30; i++) indexChunk('ses_d_page', i, 0, `${FILLER.repeat(i % 3)}Marmoset record ${i}: ${'detail words '.repeat(20)}`);
  certifyTestSessions(db, ['ses_d_excerpt', 'ses_d_heading', 'ses_d_chunks', 'ses_d_page']);
});

afterAll(() => {
  cleanupDb(db);
  openCodeDb.close();
});

describe('CP-stm-099 Part C: session_read within the output budget', () => {
  test('G-C1/G-C2: a 147 KB message arrives in parts that concatenate byte for byte; every part fits; headers name the messages', async () => {
    const t = tools();
    const unpaged = formatLinedArray(sessionRead(openCodeDb, { session_id: READ }) as unknown[]);
    expect(utf8Length(unpaged)).toBeGreaterThan(150_000);
    const parts = await readAll(args => t.session_read.execute(args, ctx), { session_id: READ });
    expect(parts.length).toBeGreaterThanOrEqual(4);
    for (const p of parts) {
      expect(utf8Length(p)).toBeLessThanOrEqual(49_152);
      expect(lineCount(p)).toBeLessThanOrEqual(2_000);
      expect(bodyOf(p).length).toBeGreaterThan(0);
    }
    expect(parts.map(bodyOf).join('')).toBe(unpaged);
    expect(JSON.parse(parts.map(bodyOf).join(''))).toEqual(sessionRead(openCodeDb, { session_id: READ }));
    const heads = parts.map(headOf);
    expect(heads[0].messages[0]).toMatchObject({ position: 1, here: 'begins' });
    expect(typeof heads[0].messages[0].message_id).toBe('string');
    expect(heads[1].messages[0].here).toBe('continues');
    expect(heads.slice(0, -1).every(h => h.complete === false && h.how === READ_HOW_MESSAGES)).toBe(true);
    expect(heads.at(-1).complete).toBe(true);
    expect(heads.at(-1).how).toBeUndefined();
    expect(heads.at(-1).continue_with).toBeNull();
    expect(heads.at(-1).messages.map((m: any) => m.position)).toContain(6);
  });

  test('a read that fits is returned unchanged: one message per line, JSON-equal to the array', async () => {
    const text = await tools().session_read.execute({ session_id: 'ses_test_001' } as any, ctx);
    const expected = sessionRead(openCodeDb, { session_id: 'ses_test_001' });
    expect(text).toBe(formatLinedArray(expected as unknown[]));
    expect(JSON.parse(text)).toEqual(expected);
  });

  test('G-C3: an append inside a non-full window continues; a full window does not extend; a change in the prefix restarts', async () => {
    const sid = 'ses_cp099_c3';
    openCodeDb.prepare('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, ?, ?)')
      .run(sid, PROJECT_IDS.MAIN, 'C3', T0, T0);
    const firstId = addMessage(sid, 'user', hardText(70_000), T0);
    addMessage(sid, 'assistant', 'second', T0 + 1000);
    const t = tools();
    // Non-full window (limit 10, 2 messages): an appended message lies after the delivered prefix and appears.
    const p1 = await t.session_read.execute({ session_id: sid, limit: 10 } as any, ctx);
    addMessage(sid, 'user', 'appended inside the window', T0 + 2000);
    const rest = await readAll(args => t.session_read.execute(args, ctx), headOf(p1).continue_with);
    expect(rest.some(p => headOf(p).restarted)).toBe(false);
    const joined = JSON.parse(bodyOf(p1) + rest.map(bodyOf).join(''));
    expect(joined.map((m: any) => m.content)).toContain('appended inside the window');
    // Full window (limit 3 of now 3, then a 4th appended): the window does not extend.
    const q1 = await t.session_read.execute({ session_id: sid, limit: 3 } as any, ctx);
    addMessage(sid, 'assistant', 'beyond a full window', T0 + 3000);
    const qrest = await readAll(args => t.session_read.execute(args, ctx), headOf(q1).continue_with);
    const qjoined = JSON.parse(bodyOf(q1) + qrest.map(bodyOf).join(''));
    expect(qjoined).toHaveLength(3);
    expect(qjoined.map((m: any) => m.content)).not.toContain('beyond a full window');
    // A change inside the delivered prefix: the continuation restarts from the beginning.
    const r1 = await t.session_read.execute({ session_id: sid, limit: 3 } as any, ctx);
    openCodeDb.prepare('UPDATE part SET data = ? WHERE message_id = ?').run(JSON.stringify({ type: 'text', text: 'CHANGED ' + hardText(70_000) }), firstId);
    const r2 = await t.session_read.execute(headOf(r1).continue_with, ctx);
    expect(headOf(r2).restarted).toBe(true);
    expect(headOf(r2).bytes.startsWith('0-')).toBe(true);
    expect(bodyOf(r2).startsWith('[')).toBe(true);
  });

  test('inside the stale-pipeline envelope the parts lay out data one message per line and still concatenate', async () => {
    const t = tools({}, { sessionPipeline: { status: 'v2-suspected', tripped: true, firstSessionChecked: true } });
    const parts = await readAll(args => t.session_read.execute(args, ctx), { session_id: READ });
    const whole = JSON.parse(parts.map(bodyOf).join(''));
    expect(whole.stale_session_pipeline).toBe(true);
    expect(whole.data).toEqual(sessionRead(openCodeDb, { session_id: READ }));
    expect(headOf(parts[0]).messages[0].position).toBe(1);
  });

  test('the description has no parts sentence; the one output argument, output_cursor, comes from continue_with', () => {
    const t = tools();
    // Prompt-craft A2/A4: no parts sentence (each part's first line says it); one opaque cursor, whose name cannot be
    // confused with the message offset.
    expect(t.session_read.description).toBe('Read messages and history from an OpenCode session. Times are UTC.');
    expect((t.session_read.args as any).output_cursor.description).toBe('From continue_with.');
    expect('output_offset' in (t.session_read.args as any)).toBe(false);
    expect('output_fingerprint' in (t.session_read.args as any)).toBe(false);
  });
});

describe('CP-stm-099 Part D: session_search excerpts, pages and shape', () => {
  const search = async (args: Record<string, unknown>, config: Partial<SamsConfig> = {}) => {
    const text = await tools(config).session_search.execute(args as any, ctx);
    return { text, value: JSON.parse(text) };
  };

  test('G-D1 (i): the excerpt is the passage of the matched chunk that holds the query word, not the chunk opening', async () => {
    const { value } = await search({ query: 'aubergine', session_id: 'ses_d_excerpt' });
    expect(value.results).toHaveLength(1);
    expect(value.results[0].content_excerpt).toContain('aubergine');
    expect(utf8Length(value.results[0].content_excerpt)).toBeLessThanOrEqual(308);
    expect(value.results[0].content_excerpt.startsWith('… ')).toBe(true);
    expect(value.note).toBe(READ_NOTE_SESSION_SEARCH);
  });

  test('G-D1 (i): a word found only in a heading is shown through excerpt_heading', async () => {
    const { value } = await search({ query: 'quokka', session_id: 'ses_d_heading' });
    const row = value.results[0];
    expect(`${row.excerpt_heading ?? ''} ${row.content_excerpt}`.toLowerCase()).toContain('quokka');
    expect(Object.keys(row)).toEqual(['session_id', 'message_index', 'role', 'content_excerpt', 'excerpt_heading', 'score', 'match_type']);
    expect(utf8Length(row.excerpt_heading)).toBeLessThanOrEqual(60);
  });

  test('G-D1 (i): the retained chunk that shows the words supplies the excerpt; ranking and fields are otherwise unchanged', async () => {
    const { value } = await search({ query: 'pangolin', session_id: 'ses_d_chunks' });
    expect(value.results[0].content_excerpt).toContain('Pangolin');
    expect(value.results[0]).toMatchObject({ session_id: 'ses_d_chunks', message_index: 0, match_type: 'keyword' });
  });

  test('G-D1 (i) selector boundaries: an occurrence of at most 300 bytes is shown; a longer one falls back to the opening', () => {
    const D = { window: 300, maxPassages: 1, totalBytes: 368, labelBytes: 60 };
    for (const n of [224, 226, 250, 300]) {
      const token = 'q'.repeat(n);
      const sel = selectPassages(`${FILLER.repeat(8)}${token} closes it.`, token, D);
      expect(sel.basis).toBe('terms');
      expect(sel.parts[0].text).toContain(token);
      expect(utf8Length(sel.parts[0].text)).toBeLessThanOrEqual(308);
    }
    const long = 'q'.repeat(301);
    expect(selectPassages(`${FILLER.repeat(8)}${long} closes it.`, long, D).basis).toBe('opening');
    const multibyte = 'é'.repeat(150); // 300 bytes
    expect(selectPassages(`${FILLER.repeat(8)}${multibyte} closes it.`, multibyte, D).parts[0].text).toContain(multibyte);
    const heading = selectPassages(`# ${'Wombat '.repeat(3)}and a heading longer than sixty bytes in all\n${FILLER.repeat(3)}`, 'wombat', D);
    expect(`${heading.parts[0].heading ?? ''} ${heading.parts[0].text}`.toLowerCase()).toContain('wombat');
  });

  test('G-D2: pages concatenate to the unpaginated list; page strings and next_offset follow the rule', async () => {
    const whole = (await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 30 })).value;
    expect(whole.results).toHaveLength(30);
    const rows: any[] = [];
    const pages: any[] = [];
    for (const offset of [0, 10, 20, 30]) {
      const { value } = await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 10, offset });
      pages.push(value);
      rows.push(...value.results);
    }
    expect(rows.map(r => r.message_index)).toEqual(whole.results.map((r: any) => r.message_index));
    expect(pages[0].page).toBe('results 1-10, best first; more may exist: next page: offset=10');
    expect(pages[0].next_offset).toBe(10);
    expect(pages[1].page).toBe('results 11-20, best first; more may exist: next page: offset=20; each call recomputes, so rows can shift between pages');
    expect(pages[2].next_offset).toBe(30);
    expect(pages[3]).toMatchObject({ page: 'no results at offset 30', next_offset: null, results: [] });
    expect(pages[3].note).toBeUndefined();
    const last = (await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 20, offset: 20 })).value;
    expect(last.page).toBe('results 21-30, best first; no more results; each call recomputes, so rows can shift between pages');
    expect(last.next_offset).toBeNull();
  });

  test('G-D2: a page over the budget defers its last rows and the next page starts at the first deferred row', async () => {
    const whole = (await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 30 })).value.results;
    const config = { read_output_max_bytes: 8_192 };
    const first = await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 30 }, config);
    expect(utf8Length(first.text)).toBeLessThanOrEqual(8_192);
    expect(first.value.results.length).toBeLessThan(30);
    expect(first.value.next_offset).toBe(first.value.results.length);
    const rows: any[] = [...first.value.results];
    let offset = first.value.next_offset;
    while (offset !== null && rows.length < 30) {
      const page = await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 30, offset }, config);
      expect(utf8Length(page.text)).toBeLessThanOrEqual(8_192);
      rows.push(...page.value.results);
      offset = page.value.next_offset;
    }
    expect(rows.map(r => r.message_index)).toEqual(whole.map((r: any) => r.message_index));
  });

  test('shape: always an object; empty pages have no note; the empty-session notice and the lined layout are kept', async () => {
    const empty = await search({ query: '' });
    expect(empty.value).toEqual({ page: 'no matching results', next_offset: null, results: [] });
    const none = await search({ query: 'nonexistentword', session_id: 'ses_nothing_indexed' });
    expect(none.value.notice).toContain('ses_nothing_indexed');
    expect(none.value.results).toEqual([]);
    const some = await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 3 });
    const lines = some.text.split('\n');
    expect(lines[1]).toBe('"results": [');
    expect(lines).toHaveLength(2 + 3 + 2);
    expect(JSON.parse(lines[0].replace(/,$/, '') + '}').page).toBe('results 1-3, best first; more may exist: next page: offset=3');
  });

  test('bridge: offset is advertised and the answer is the same object, returned as an object', async () => {
    const def = bridge().find(d => d.name === 'session_search')!;
    expect((def.inputSchema as any).properties.offset).toEqual({ type: 'integer', default: 0 });
    const out = await def.handler({ query: 'marmoset', session_id: 'ses_d_page', limit: 10, offset: 10 } as any) as any;
    const native = (await search({ query: 'marmoset', session_id: 'ses_d_page', limit: 10, offset: 10 })).value;
    expect(out).toEqual(native);
  });

  vectorTest('vector arm: a meaning-only match keeps the stored preview; a vector chunk without the words loses to the FTS chunk with them', async () => {
    expect(vecAvailable).toBe(true);
    // CP-stm-106 G1 (§2.4.3-§2.4.4): an attributed query, and provenance for the planted vectors (below).
    const provider = new AttributedMockEmbeddingProvider();
    provider.registerQueryEmbedding('capybara', unitVector(1));
    const meaning = indexChunk('ses_d_vec', 0, 0, `${FILLER.repeat(3)}`, '決'.repeat(201));
    db.query('INSERT INTO vec_session_messages(rowid, content_embedding) VALUES (?, ?)').run(meaning, unitVector(0.99));
    const vecChunk = indexChunk('ses_d_vec2', 0, 0, `${FILLER.repeat(2)}`);
    db.query('INSERT INTO vec_session_messages(rowid, content_embedding) VALUES (?, ?)').run(vecChunk, unitVector(0.98));
    indexChunk('ses_d_vec2', 0, 1, `${FILLER}Capybara herds graze. ${FILLER}`);
    certifyTestSessions(db, ['ses_d_vec', 'ses_d_vec2']);
    attestTestVectors(db, 'vec_session_messages', [meaning, vecChunk]);
    const t = createOpenCodeTools({
      db, readDb: db, embeddingProvider: provider, vecAvailable: true, sessionManager: new SessionManager(), federationDb: null,
      projectPath: PROJECT_PATHS.MAIN, sessionDb: openCodeDb, resolvedConfig: CONFIG_DEFAULTS,
    } as any);
    const m = JSON.parse(await t.session_search.execute({ query: 'capybara', session_id: 'ses_d_vec' } as any, ctx));
    expect(m.results[0].content_excerpt).toBe('決'.repeat(201));
    expect(m.results[0].excerpt_heading).toBeUndefined();
    const b = JSON.parse(await t.session_search.execute({ query: 'capybara', session_id: 'ses_d_vec2' } as any, ctx));
    expect(b.results[0].content_excerpt).toContain('Capybara');
    expect(b.results[0].match_type).toBe('both');
  });
});

describe('CP-stm-099 code audit 2: the no-index notice belongs to the first page only', () => {
  test('following a full last page\'s speculative next_offset gives an empty page without the notice; offset 0 keeps it', async () => {
    const t = tools();
    const first = JSON.parse(await t.session_search.execute({ query: 'aubergine', session_id: 'ses_d_excerpt', limit: 1 } as any, ctx));
    expect(first.results.length).toBe(1);
    expect(first.next_offset).toBe(1); // a full page: more may exist
    const beyond = JSON.parse(await t.session_search.execute({ query: 'aubergine', session_id: 'ses_d_excerpt', limit: 1, offset: 1 } as any, ctx));
    expect(beyond.results).toEqual([]);
    expect(beyond.next_offset).toBeNull();
    expect(beyond.page).toBe('no results at offset 1');
    expect(beyond.notice).toBeUndefined();
    // Controls: a session with nothing indexed still gets the notice on its first page; without session_id, no notice.
    const missing = JSON.parse(await t.session_search.execute({ query: 'aubergine', session_id: 'ses_d_not_indexed' } as any, ctx));
    expect(missing.results).toEqual([]);
    expect(String(missing.notice)).toContain('No indexed content');
    const plain = JSON.parse(await t.session_search.execute({ query: 'aubergine', limit: 1, offset: 5 } as any, ctx));
    expect(plain.notice).toBeUndefined();
  });
});