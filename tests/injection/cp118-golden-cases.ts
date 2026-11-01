/**
 * CP-stm-118 §5: the untagged golden's cases. Each renders the unchanged-variants fixture and records the block and the
 * delivery facts that must not move. Uses only base-build APIs (see cp118-fixture.ts).
 * Author: Partner-Opus 2026-10-31T19:05-05:00 (ses_e6bb62b75ffebjL8IyYoQMySAr)
 */
import { setSystemTime } from 'bun:test';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { CP118_T, prepareProject, seedUnchangedVariants, selectStart, UNCHANGED_PROMPTS } from './cp118-fixture.js';

export interface GoldenCase {
  block: string; held: string[]; represented: string[]; logged: string[];
  tier1: number; cold: boolean; overShare: number; shortened: Record<string, number>;
}

export const GOLDEN_CASES: Record<string, { prompt: string; budget: number; index: number }> = {
  named_roomy: { prompt: UNCHANGED_PROMPTS.named, budget: 25000, index: 8000 },
  plain_tight: { prompt: UNCHANGED_PROMPTS.plain, budget: 700, index: 8000 },
  named_no_index: { prompt: UNCHANGED_PROMPTS.named, budget: 25000, index: 0 },
};

export async function renderGoldenCases(): Promise<Record<string, GoldenCase>> {
  const out: Record<string, GoldenCase> = {};
  for (const [name, spec] of Object.entries(GOLDEN_CASES)) {
    setSystemTime(new Date(CP118_T));
    const db = createTestDb().db;
    try {
      seedProjectMeta(db, 'p'); prepareProject(db); seedUnchangedVariants(db);
      const state = await selectStart(db, spec);
      const logged = db.query<{ entry_id: string }, []>(`SELECT s.entry_id FROM injection_log l JOIN state_entries s ON s.id = l.state_entry_id
        ORDER BY l.id`).all().map(row => row.entry_id);
      out[name] = {
        block: formatStateBlock(state),
        held: state.metadata.held_entry_ids ?? [],
        represented: [...(state.metadata.represented_entry_ids ?? [])].sort(),
        logged, tier1: state.metadata.tier_1_entries, cold: state.metadata.cold_start,
        overShare: state.metadata.standing_decisions_over_share ?? 0,
        shortened: Object.fromEntries((state.metadata.held_sections ?? []).map(account => [account.section, account.shortened])),
      };
    } finally { cleanupDb(db); setSystemTime(); }
  }
  return out;
}
