/**
 * CP-stm-118 §2.2: a scoped limit also renders in full when one of its triggers occurs in the opening message, by the
 * same case-insensitive matcher search uses (hasTriggerMatch, shared, not duplicated). No model is involved.
 * Author: Partner-Opus 2026-10-31T19:25-05:00 (ses_e6bb62b75ffebjL8IyYoQMySAr)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { InjectionState } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { formatStateBlock, limitFormsLine, LIMIT_POINTER_FRAMING } from '../../src/injection/formatting.js';
import { hasTriggerMatch } from '../../src/read/search.js';
import { LIMIT_REACH_ALL_TAG, LIMIT_REACH_SCOPED_TAG } from '../../src/constants.js';
import { CP118_T, prepareProject, seedLimit, selectStart } from './cp118-fixture.js';

let db: Database;
beforeEach(() => { setSystemTime(new Date(CP118_T)); db = createTestDb().db; seedProjectMeta(db, 'p'); prepareProject(db); });
afterEach(() => { cleanupDb(db); setSystemTime(); });
const form = (state: InjectionState, id: string) => {
  const limit = state.snapshot!.limits.find(item => item.entry_id === id)!;
  return limit.pointer ? 'pointer' : limit.promoted ? 'promoted' : 'full';
};

describe('CP-stm-118 promotion by trigger', () => {
  test('a trigger phrase in the opening message promotes its limit, case-insensitively; others stay pointers', async () => {
    seedLimit(db, 4, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['production cleanup run', 'Clean opencode.db.bat'] });
    seedLimit(db, 5, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['ACF fork releases'] });
    seedLimit(db, 6, { tags: [LIMIT_REACH_ALL_TAG], triggers: ['clean opencode.db.bat'] });
    const state = await selectStart(db, { prompt: 'Please run CLEAN OPENCODE.DB.BAT tonight.' });
    expect([form(state, 'p:4'), form(state, 'p:5'), form(state, 'p:6')]).toEqual(['promoted', 'pointer', 'full']);
    const block = formatStateBlock(state);
    expect(block).toContain('### p:4 · Limit 4 rule\n<entry id="p:4">');
    expect(block).toContain(`\n${limitFormsLine(1, 1)}\n`);
    expect(state.metadata.limit_promoted_count).toBe(1);
    expect(state.metadata.held_entry_ids).toContain('p:4');
  });

  test('the matcher is search\'s: substring of the raw message, blank phrases never match', async () => {
    expect(hasTriggerMatch(JSON.stringify(['cleanup run']), 'two production cleanup runs')).toBe(true);
    expect(hasTriggerMatch(JSON.stringify(['  ', '']), 'anything at all')).toBe(false);
    seedLimit(db, 4, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['cleanup run'] });
    expect(form(await selectStart(db, { prompt: 'two production cleanup runs' }), 'p:4')).toBe('promoted');
    expect(form(await selectStart(db, { prompt: 'hi' }), 'p:4')).toBe('pointer');
    expect(form(await selectStart(db, { prompt: '' }), 'p:4')).toBe('pointer');
  });

  test('with every pointer promoted, no pointer group or grouped framing is rendered', async () => {
    seedLimit(db, 4, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['production cleanup run'] });
    const block = formatStateBlock(await selectStart(db, { prompt: 'production cleanup run' }));
    expect(block).not.toContain(LIMIT_POINTER_FRAMING);
    expect(block).toContain(`\n${limitFormsLine(0, 1)}\n`);
  });
});
