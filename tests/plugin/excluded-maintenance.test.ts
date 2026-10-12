/** CP-stm-082 T12: exclusion withholds cognitive work, not a due housekeeping cycle. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { MessageHandler } from '../../src/plugin/message.js';
import type { ChatMessageOutput, OpenCodeMessage } from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { getDefaultBackupConfig } from '../../src/lifecycle/backup.js';
import { createTestDb, cleanupDb, seedEntries, seedProjectMeta } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';

let db: Database;
let manager: SessionManager;
let handler: MessageHandler;
let stampSpy: ReturnType<typeof spyOn>;
const sid = 'cp082-excluded-maintenance';

function message(agent = 'associate-fresh'): OpenCodeMessage {
  return { info: { id: 'cp082-user', sessionID: sid, role: 'user', agent }, parts: [{ type: 'text', text: 'Ordinary authored prompt' }] };
}
function admission(agent = 'associate-fresh'): ChatMessageOutput {
  const msg = message(agent);
  return { message: msg.info, parts: msg.parts, notices: [] };
}
function meta(key: string): string | null {
  return (db.prepare('SELECT value FROM project_meta WHERE key = ?').get(key) as { value: string } | null)?.value ?? null;
}
function stamps(): number {
  return stampSpy.mock.calls.filter(([sql]: unknown[]) => typeof sql === 'string' && sql.includes("VALUES ('last_maintenance_session_index'")).length;
}
function assertExcluded(): void {
  expect(db.prepare('SELECT COUNT(*) AS n FROM injection_log WHERE session_id = ?').get(sid)).toEqual({ n: 0 });
  expect(meta('primary_session_counter')).toBe('0');
  const ctx = manager.getSession(sid)!;
  expect(ctx.session_injected).toBe(false);
  expect(ctx.samsSessionStartupCompleted).toBe(false);
  expect(ctx.cachedInjectionMarkdown).toBeNull();
  expect(ctx.entries_loaded).toBe(0);
}

beforeEach(() => {
  const fixture = createTestDb();
  expect(fixture.vecAvailable).toBe(true);
  db = fixture.db;
  seedProjectMeta(db, 'cp082-excluded');
  seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
  db.exec("UPDATE project_meta SET value = '19' WHERE key = 'session_counter'");
  manager = new SessionManager();
  handler = new MessageHandler({ db, sessionManager: manager, projectPath: '/cp082/test', embeddingProvider: null,
    resolvedConfig: CONFIG_DEFAULTS, vecAvailable: true, backupConfig: { ...getDefaultBackupConfig(), enabled: false } });
  stampSpy = spyOn(db, 'run');
});
afterEach(() => { stampSpy.mockRestore(); cleanupDb(db); });

for (const hook of ['transform', 'admission'] as const) {
  test(`T12: due excluded ${hook} advances maintenance once with no state, activation, notices or backup`, async () => {
    const output = { messages: [message()] };
    const admitted = admission();
    const before = structuredClone(hook === 'transform' ? output : admitted);
    const reads = spyOn(db, 'query');
    const statusReads = () => reads.mock.calls.filter(([sql]: unknown[]) =>
      typeof sql === 'string' && sql.includes("key = 'migration_status'")).length;
    try {
      if (hook === 'transform') await handler.handleTransform({}, output);
      else await handler.handleChatMessage({ sessionID: sid }, admitted);
      const firstReads = statusReads();
      expect(firstReads).toBeGreaterThan(0); // Positive control: the first call earns authority.
      if (hook === 'transform') await handler.handleTransform({}, output);
      else await handler.handleChatMessage({ sessionID: sid }, admitted);
      expect(statusReads()).toBe(firstReads); // Existing promise skips later authority reads.
    } finally { reads.mockRestore(); }
    expect(manager.getSession(sid)!.session_index).toBe(20);
    expect(meta('last_maintenance_session_index')).toBe('20');
    expect(stamps()).toBe(1);
    expect(hook === 'transform' ? output : admitted).toEqual(before);
    assertExcluded();
  });
  test(`T12: not-due excluded ${hook} does not advance maintenance`, async () => {
    db.exec("UPDATE project_meta SET value = '18' WHERE key = 'session_counter'");
    if (hook === 'transform') await handler.handleTransform({}, { messages: [message()] });
    else await handler.handleChatMessage({ sessionID: sid }, admission());
    expect(manager.getSession(sid)!.session_index).toBe(19);
    expect(meta('last_maintenance_session_index')).toBeNull();
    expect(stamps()).toBe(0);
    assertExcluded();
  });
}

test('T12: overlapping excluded hooks share the maintenance promise; later included transform does not repeat it', async () => {
  let release!: () => void;
  const latch = new Promise<void>(resolve => { release = resolve; });
  const original = (handler as any).runStartupMaintenance.bind(handler);
  const run = spyOn(handler as any, 'runStartupMaintenance').mockImplementation(async (ctx: unknown) => { await latch; await original(ctx); });
  try {
    const transform = { messages: [message()] };
    const admitted = admission();
    const first = handler.handleTransform({}, transform);
    const second = handler.handleChatMessage({ sessionID: sid }, admitted);
    release();
    await Promise.all([first, second]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(stamps()).toBe(1);
    assertExcluded();
    await handler.handleTransform({}, { messages: [message('build')] });
    await handler.handleTransform({}, { messages: [message('build')] });
    expect(stamps()).toBe(1);
    expect(meta('primary_session_counter')).toBe('1');
    expect(manager.getSession(sid)!.samsSessionStartupCompleted).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS n FROM injection_log WHERE session_id = ?').get(sid) as { n: number }).n).toBeGreaterThan(0);
  } finally { run.mockRestore(); }
});

test('T12: excluded-to-included H10 still performs the normal session-once backup checks', async () => {
  await handler.handleTransform({}, { messages: [message()] });
  assertExcluded();
  // No readable host history here: the normal H10 finally path still owes backup checks,
  // even though an excluded hook owned the already-resolved maintenance promise.
  await handler.handleChatMessage({ sessionID: sid }, admission('build'));
  await handler.handleChatMessage({ sessionID: sid }, admission('build'));
  expect(stamps()).toBe(1);
  expect(meta('primary_session_counter')).toBe('1');
  expect(manager.getSession(sid)!.samsSessionStartupCompleted).toBe(true);
});

test('T12: a due non-excluded session still maintains once and receives normal state', async () => {
  await handler.handleTransform({}, { messages: [message('build')] });
  await handler.handleTransform({}, { messages: [message('build')] });
  expect(stamps()).toBe(1);
  expect(meta('last_maintenance_session_index')).toBe('20');
  expect(meta('primary_session_counter')).toBe('1');
  expect((db.prepare('SELECT COUNT(*) AS n FROM injection_log WHERE session_id = ?').get(sid) as { n: number }).n).toBeGreaterThan(0);
});

test('T12: overlapping normal H10 completion waits for the first selection and claims backup only once', async () => {
  await handler.handleTransform({}, { messages: [message()] });
  const ctx = manager.getSession(sid)!;
  let release!: () => void;
  ctx.startSelection = new Promise(resolve => { release = () => resolve(null); });
  const first = handler.handleChatMessage({ sessionID: sid }, admission('build'));
  const second = handler.handleChatMessage({ sessionID: sid }, admission('build'));
  // Both normal finally paths await this existing in-flight selection, not an added gate.
  await Promise.resolve();
  await Promise.resolve();
  expect(meta('primary_session_counter')).toBe('0');
  expect(ctx.samsSessionStartupCompleted).toBe(false);
  release();
  await Promise.all([first, second]);
  expect(meta('primary_session_counter')).toBe('1');
  expect(stamps()).toBe(1);
  expect(ctx.samsSessionStartupCompleted).toBe(true);
});

for (const boundary of ['pending', 'missing', 'failed-read', 'native-summary', 'notice-compaction'] as const) {
  test(`T12: ${boundary} remains a no-maintenance boundary for an excluded session`, async () => {
    if (boundary === 'pending') db.exec("UPDATE project_meta SET value = 'pending' WHERE key = 'migration_status'");
    if (boundary === 'missing') db.exec("DELETE FROM project_meta WHERE key = 'migration_status'");
    if (boundary === 'native-summary') manager.markCompactionRequest(sid);
    const original = db.query.bind(db);
    const failed = boundary === 'failed-read' ? spyOn(db, 'query').mockImplementation(((sql: string) => {
      if (sql.includes("key = 'migration_status'")) throw new Error('forced status read failure');
      return original(sql);
    }) as any) : null;
    try {
      const output = { messages: [message()] };
      await handler.handleTransform(boundary === 'notice-compaction' ? { purpose: 'compaction' } : {}, output);
      expect(meta('last_maintenance_session_index')).toBeNull();
      expect(stamps()).toBe(0);
      expect(output.messages).toEqual([message()]);
      assertExcluded();
    } finally { failed?.mockRestore(); }
  });
}

test('T12: disabled hook and ineligible admission create no housekeeping opportunity', async () => {
  const disabled = new MessageHandler({ db, sessionManager: manager, projectPath: '/cp082/test', embeddingProvider: null, resolvedConfig: CONFIG_DEFAULTS, hookEnabled: false });
  await disabled.handleTransform({}, { messages: [message()] });
  await disabled.handleChatMessage({ sessionID: sid }, admission());
  await handler.handleChatMessage({ sessionID: sid }, { ...admission(), parts: [{ type: 'text', text: 'synthetic', synthetic: true }] });
  expect(manager.hasSession(sid)).toBe(false);
  expect(stamps()).toBe(0);
});

test('T12: a rejected housekeeping step is nonfatal and still cannot trigger cognitive work', async () => {
  const run = spyOn(handler as any, 'runStartupMaintenance').mockRejectedValue(new Error('forced maintenance failure'));
  try {
    const output = { messages: [message()] };
    await expect(handler.handleTransform({}, output)).resolves.toEqual(output);
    await expect(handler.handleChatMessage({ sessionID: sid }, admission())).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(stamps()).toBe(0);
    assertExcluded();
  } finally { run.mockRestore(); }
});
