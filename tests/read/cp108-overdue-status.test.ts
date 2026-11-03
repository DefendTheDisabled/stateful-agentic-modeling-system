import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runVectorSpaceCli } from '../../scripts/vector-space.js';
import { consumerSpaceReport, vectorStatus } from '../../src/read/embedding-status.js';
import { spaceSwitchStatus } from '../../src/lifecycle/space-switch.js';
import { NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { localOffsetTime } from '../../src/embedding/visibility.js';
import { arrange, migratedDb, Q } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const NOW = 1_793_700_000_000;
const ctx = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu' as const, local: false };
const seed = (db: ReturnType<typeof migratedDb>, table: string, id: number, state: 'waiting' | 'claimed' | 'unembeddable', at: number) => {
  db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,state,retry_after,claimed_at,claim_id,reason,attempts)
    VALUES (?,?,?,?,?,?,'fixture',1)`).run(table, id, state, at, at, 'claim');
};

test('status counts attempts-1 due work per space, including exactly-due but not future or claimed rows', () => {
  const db = migratedDb(), date = spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const family = arrange(db, 'state', 'active');
    seed(db, family.lead, 1, 'waiting', NOW - 60_000);
    seed(db, family.pieces!, 2, 'waiting', NOW - 30_000);
    seed(db, family.lead, 3, 'waiting', NOW + 60_000);
    seed(db, family.lead, 4, 'waiting', NOW);
    seed(db, family.lead, 5, 'claimed', NOW - 120_000);
    seed(db, family.lead, 6, 'unembeddable', NOW - 120_000);
    const rows = spaceSwitchStatus(db)!;
    expect(rows.find(s => s.consumer === 'state')!.active.retryWork).toEqual({ waiting: 4, overdue: 3, oldestDueAt: NOW - 60_000 });
    expect(rows.find(s => s.consumer === 'files')!.active.retryWork).toBeUndefined();
    const report = consumerSpaceReport(db, ctx)!;
    const line = report.consumers.entries.find(text => text.includes('waiting family-work rows'));
    expect(line).toContain(Q.spaceId);
    expect(line).toContain('4 waiting family-work rows; 3 overdue');
    expect(line).toContain(localOffsetTime(NOW - 60_000));
    // sams_status uses the same per-consumer rendering, even without full active coverage counts.
    const status = vectorStatus(db, null, new Map(), 'fixture.db', [], ctx) as any;
    expect(status.consumers.entries).toContain(line);
    expect(db.query(`SELECT state, COUNT(*) AS n, SUM(state='waiting' AND retry_after <= ?) AS overdue
      FROM vector_family_work GROUP BY state ORDER BY state`).all(NOW)).toEqual([
      { state: 'claimed', n: 1, overdue: 0 }, { state: 'unembeddable', n: 1, overdue: 0 }, { state: 'waiting', n: 4, overdue: 3 },
    ]);
  } finally { date.mockRestore(); db.close(); }
});

for (const state of ['claimed', 'unembeddable'] as const) test(`${state}-only family renders no waiting-work field or line`, () => {
  const db = migratedDb();
  try {
    const role = state === 'claimed' ? 'target' : 'active';
    const family = arrange(db, 'state', role);
    seed(db, family.lead, 1, state, NOW);
    expect(spaceSwitchStatus(db)!.find(s => s.consumer === 'state')![role]!.retryWork).toBeUndefined();
    const cli = consumerSpaceReport(db, ctx)!;
    const status = vectorStatus(db, null, new Map(), 'fixture.db', [], ctx) as any;
    for (const rendered of [cli, status]) expect(rendered.consumers.entries.join('\n')).not.toContain('waiting family-work rows');
  } finally { db.close(); }
});

test('oldest due time uses the neighbouring status local-offset form', () => {
  const db = migratedDb(), date = spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const family = arrange(db, 'state', 'active'); seed(db, family.lead, 1, 'waiting', NOW - 1_000);
    expect(consumerSpaceReport(db, ctx)!.consumers.entries.join('\n')).toContain(`oldest due ${localOffsetTime(NOW - 1_000)}`);
  } finally { date.mockRestore(); db.close(); }
});

test('the read-only vector-space status CLI exposes overdue waiting work', async () => {
  const root = createIsolatedTestDir('cp108-overdue-cli'), path = join(root, 'sams.db');
  const db = migratedDb(path), date = spyOn(Date, 'now').mockReturnValue(NOW);
  const out: string[] = [], log = spyOn(console, 'log').mockImplementation(text => { out.push(String(text)); });
  try {
    const family = arrange(db, 'sessions', 'target'); seed(db, family.lead, 1, 'waiting', NOW - 1_000);
    const before = JSON.stringify(db.query('SELECT * FROM vector_family_work').all());
    const code = await runVectorSpaceCli(['--db', path, 'status'], { XDG_CONFIG_HOME: root });
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!).consumers.sessions.join('\n')).toContain('1 waiting family-work rows; 1 overdue');
    expect(JSON.stringify(db.query('SELECT * FROM vector_family_work').all())).toBe(before);
  } finally { log.mockRestore(); date.mockRestore(); db.close(); }
});

test('unswitched empty-work status is byte-identical to the 444b4a8b capture', () => {
  const db = migratedDb();
  try {
    const rendered = JSON.stringify({ consumers: consumerSpaceReport(db, ctx),
      vector: vectorStatus(db, null, new Map(), 'fixture.db', [], ctx) });
    const sha = createHash('sha256').update(rendered).digest('hex');
    // The exact byte capture (not a selected-field comparison), recorded before the source change.
    expect(sha).toBe('79ea5a37ff0ebb5da081cb743d42feab581191e19700a056d1d49480b0e83d77');
  } finally { db.close(); }
});
