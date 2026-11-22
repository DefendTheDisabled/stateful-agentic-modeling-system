/**
 * CP-stm-081 C7 — the `sams_search` description agents read (native tool) carries the added sentences, word for word:
 * the entry-ID address (C2), what it does not return and how to search for that (C2, DD9 as corrected by the c2-intent
 * check), and the status fields (C5). SPEC §5.1 repeats the text; the parent-repository apply script checks that
 * equality, since the SPEC is outside this repository. (The MCP scaffold's second description, and the check that the
 * two shared these sentences, were retired with src/plugin/mcp-bridge.ts in E1-B.)
 *
 *   bun run test -- tests/plugin/cp081-descriptions.test.ts
 */
import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createOpenCodeTools, SEARCH_RANKING_DESCRIPTION, SEARCH_LABEL_DESCRIPTION } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';

// CP-stm-087: the descriptions compose the release's ranking sentence and the A1 label tail from constants, so the
// composed string the tool publishes is read instead of parsing one source literal.
const db = new Database(':memory:');
const native = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
  projectPath: 'cp081-descriptions', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS }).sams_search.description as string;
db.close();

const ID = 'A query that is exactly one entry ID (name:number or UUID:number) returns that entry alone, including an invalidated entry without include_archived, when the ID resolves unambiguously in this project or in a project the cross-project parameters select and the entry matches the metadata filters; otherwise it is an ordinary search, so confirm the result is the entry you named (its entry_id may use the project\'s UUID).';
const CITE = 'A successful ID lookup returns no entries that cite the ID; to search for them, query the ID with subject or claim terms from the named entry, but those ranked results may be incomplete.';
const STATUS = 'Each result carries epistemic_status; an invalidated result also carries invalid_at and, when its current replacement can be determined, superseded_by: the ID of that replacement (absent means none was determined).';

test('CP-stm-081 C7: the native sams_search description carries the ID, citing-entry and status sentences', () => {
  expect(native.startsWith('Search and filter state entries.')).toBe(true);
  expect(native).toContain(SEARCH_RANKING_DESCRIPTION); // B2c's sentence, or the RRF sentence for an L1/R0 release (Appendix A)
  expect(native).toContain(`${ID} ${CITE}`); // the citing-entry sentence directly follows the address sentence
  expect(native.endsWith(STATUS + SEARCH_LABEL_DESCRIPTION)).toBe(true); // CP-stm-087 A1 tail follows the status sentence
});
