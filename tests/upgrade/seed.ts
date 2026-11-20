/**
 * Release item D: the made-up content an upgrade fixture holds. Every value here is invented for the test (a garden
 * irrigation planner); nothing comes from a real database. It is written through SAMS's own write, rating and
 * supersede paths, so history, lineage, ratings and links are recorded the way a real project records them, plus a
 * few direct rows for tables those paths do not reach in a plain process.
 *
 * Keep it runnable on older builds: make-fixture.ts runs this file at a release commit, against that build's code.
 * Use only APIs that exist there, and feature-test anything newer (links arrived with schema 23).
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import type { Database } from 'bun:sqlite';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import type { EmbeddingProvider } from '../../src/types.js';

export const FIXTURE_SESSION_ID = 'ses_upgradefixture0000000001';

function sessionContext(projectPath: string): any {
  const now = '2026-01-15T12:00:00.000Z';
  return {
    session_id: FIXTURE_SESSION_ID, project_path: projectPath, session_index: 1, session_injected: false,
    agent_name: 'Fixture-Agent', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
    entries_loaded: 0, context_peak_pct: null, last_activity_at: now,
  };
}

const ENTRIES = [
  { type: 'project_state', section: 'project-identity', title: 'Project identity: garden planner',
    content: 'The garden planner schedules watering for six raised beds from soil moisture readings.', tags: ['identity'] },
  { type: 'decision', title: 'Use drip lines for the north beds',
    content: 'Drip lines replace the sprinklers on the north beds: less evaporation and no wet leaves.', tags: ['irrigation', 'beds'],
    triggers: ['north beds watering'] },
  { type: 'observation', title: 'Moisture readings drift after rain',
    content: 'Sensor 2 reads high for about a day after rain, then settles.', tags: ['sensors'] },
  { type: 'working_model', title: 'Watering schedule model',
    content: 'Water when the three-reading average falls below 30%, never more than once a day.', tags: ['model'] },
  { type: 'constraint', section: 'standing-decisions', title: 'Stay under the monthly water allowance',
    content: 'Total use stays under 4,000 litres a month.', tags: ['limits'] },
  { type: 'todo', title: 'Replace the cracked valve on line 3',
    content: 'Line 3 leaks at the valve; replace it before the dry season.', tags: ['maintenance'] },
  { type: 'guide', title: 'Reading the sensor log',
    content: 'Each line holds a time, a sensor number and a percentage; ignore lines marked CAL.', tags: ['sensors', 'howto'] },
  { type: 'observation', title: 'Bed 4 drains fast',
    content: 'Bed 4 loses moisture twice as fast as the others; its soil is sandier.', tags: ['beds'] },
  { type: 'decision', title: 'Water before 8 in the morning',
    content: 'Morning watering wastes less to evaporation than evening watering.', tags: ['schedule'] },
  { type: 'observation', title: 'Valve timer battery lasted five months',
    content: 'The valve timer battery ran out after five months; the label says a year.', tags: ['maintenance'] },
] as const;

export interface SeedReport {
  entries: string[];
  updated: string[];
  superseded: { old: string; successor: string };
  rated: string[];
  links: boolean;
}

/**
 * Seed a project database. `db` is the plugin's write connection, `projectId` the database's own project id, and
 * `provider` the embedding provider the write path uses (a mock one in tests and fixtures).
 */
export async function seedUpgradeFixture(db: Database, projectId: string, projectPath: string,
  provider: EmbeddingProvider | null): Promise<SeedReport> {
  const context = sessionContext(projectPath);
  const ids: string[] = [];
  for (const entry of ENTRIES) {
    const written = await writeEntry(db, { ...entry, skip_audn: true, confidence: 0.8 } as any, provider, context);
    ids.push(written.entry_id);
  }
  const linksSupported = db.query("SELECT 1 FROM pragma_table_xinfo('state_entries') WHERE name = 'links'").get() !== null;

  // History: two in-place updates (content and tags), recorded in state_history.
  const version = (entryId: string) => (db.query('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId) as { version: number }).version;
  await updateEntry(db, { entry_id: ids[2]!, version: version(ids[2]!),
    content: 'Sensor 2 reads high for about a day after rain, then settles. Sensor 5 does the same, less.' } as any, provider, context);
  await updateEntry(db, { entry_id: ids[5]!, version: version(ids[5]!), tags: ['maintenance', 'urgent'] } as any, provider, context);

  // Lineage: one entry superseded by a successor.
  const successor = await supersedeEntry(db, { entry_id: ids[9]!, reason: 'The second battery confirmed it.',
    new_content: 'Valve timer batteries last about five months, not the year the label claims; two in a row did.' } as any,
    provider, context);
  const successorId = (successor as any).new_entry_id ?? (successor as any).entry_id;

  // Links (schema 23 and later): an entry link inside the project and a citation.
  if (linksSupported) {
    await updateEntry(db, { entry_id: ids[3]!, version: version(ids[3]!), links: [
      { rel: 'relies_on', entry: ids[2]!, note: 'The schedule allows for the drift.' },
      { rel: 'relies_on', citation: 'A made-up field guide to drip irrigation, 2025.' },
    ] } as any, provider, context);
  }

  // Ratings: sparse usefulness, one per mode the rating path accepts.
  const rated = [ids[1]!, ids[3]!, ids[4]!];
  const modes = ['search', 'context', 'direct_get'] as const;
  rated.forEach((entryId, index) => rateRetrieval(db, { entry_id: entryId, useful_score: [0.9, 0.7, 0.4][index]!,
    retrieval_mode: modes[index]!, reason: 'Used it in the made-up planning session.' }, context));

  // A collaborator profile, as an assessed session leaves one.
  db.query(`INSERT INTO sessions (id, started_at, primary_agent, session_index) VALUES (?, '2026-01-15 12:00:00', 'Fixture-Agent', 1)
    ON CONFLICT(id) DO NOTHING`).run(FIXTURE_SESSION_ID);
  db.query(`INSERT INTO session_agents (session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes)
    VALUES (?, 'Fixture-Helper', 'associate', 'review', 'Checked the made-up watering schedule.', 'good', 'Synthetic.')`)
    .run(FIXTURE_SESSION_ID);
  return { entries: ids, updated: [ids[2]!, ids[5]!, ...(linksSupported ? [ids[3]!] : [])],
    superseded: { old: ids[9]!, successor: successorId }, rated, links: linksSupported };
}
