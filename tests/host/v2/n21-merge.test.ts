/** CP-stm-107 n21: new field behavior at the native ownership/admission/observation seams. */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { acquireTargetDb } from '../../../src/core/federation.js';
import { bindDatabaseAdmission, setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../../src/write/tools.js';
import { setup } from '../../fixtures/native-setup.js';
import type { Activation, Cleanup } from '../../../src/host/v2/activation.js';
import { fixture as runtimeFixture, deferred } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';
import { world, call } from './p2-fixtures.js';
import { fixture, federationFixture, seed, OTHER } from '../../fixtures/cp084.js';

test('n21: a cached target hold still admits each caller; a refusal neither borrows nor closes an allowed hold', () => {
  const fed = federationFixture(), remote = fed.project('n21-target', OTHER);
  const allowed = new Database(':memory:'), denied = new Database(':memory:');
  const previous = setRemoteDatabaseAdmission();
  let admissions = 0;
  bindDatabaseAdmission(allowed, () => { admissions++; });
  bindDatabaseAdmission(denied, () => { throw new Error('n21 caller refused'); });
  const first = acquireTargetDb(remote.dbPath, allowed);
  try {
    expect(admissions).toBe(1);
    expect(() => acquireTargetDb(remote.dbPath, denied)).toThrow('n21 caller refused');
    const second = acquireTargetDb(remote.dbPath, allowed);
    expect(admissions).toBe(2);
    expect(second.db).toBe(first.db);
    first.release();
    expect(second.db.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
    second.release();
    expect(() => first.db.query('SELECT 1').get()).toThrow();
    // Uncached acquisition takes the same caller gate, before opening a new target.
    expect(() => acquireTargetDb(remote.dbPath, denied)).toThrow('n21 caller refused');
  } finally {
    first.release(); setRemoteDatabaseAdmission(previous);
    allowed.close(); denied.close(); remote.db.close(); fed.close();
  }
});

test('n21: write, update and supersede forward their caller-bound federation admission to target holds', async () => {
  const { db } = fixture(), fed = federationFixture(), remote = fed.project('n21-write-target', OTHER);
  const id = seed(remote.db, 1, { entry_id: `${OTHER}:1` });
  const previous = setRemoteDatabaseAdmission();
  bindDatabaseAdmission(fed.fed, () => { throw new Error('n21 write caller refused'); });
  const before = remote.db.query('SELECT entry_id, content, version, invalid_at FROM state_entries').all();
  try {
    await expect(writeEntry(db, { type: 'observation', content: 'n21 refused create', target_project: 'n21-write-target' }, null, undefined, fed.fed))
      .rejects.toThrow('n21 write caller refused');
    await expect(updateEntry(db, { entry_id: id, version: 1, content: 'n21 refused update', target_project: 'n21-write-target' }, null, undefined, fed.fed))
      .rejects.toThrow('n21 write caller refused');
    await expect(supersedeEntry(db, { entry_id: id, new_content: 'n21 refused successor', reason: 'fixture', target_project: 'n21-write-target' }, null, undefined, fed.fed))
      .rejects.toThrow('n21 write caller refused');
    expect(remote.db.query('SELECT entry_id, content, version, invalid_at FROM state_entries').all()).toEqual(before);
  } finally { setRemoteDatabaseAdmission(previous); db.close(); remote.db.close(); fed.close(); }
});

test('n21: disposing one native Location cannot close a peer call target; its last holder still closes it', async () => {
  const a = runtimeFixture('n21-location-a'), b = runtimeFixture('n21-location-b');
  const fed = federationFixture(), remote = fed.project('n21-peer-target', OTHER);
  let peer!: Activation;
  let ownDb!: Database;
  let closeA: Cleanup | undefined, closeB: Cleanup | undefined;
  const entered = deferred(), gate = deferred();
  let target!: Database;
  let running: Promise<unknown> | undefined;
  try {
    closeA = await setup(fakeHost(a.directory), { environment: a.environment, embeddingProvider: null,
      observe: (_activation, state) => { ownDb = state.db!; } });
    closeB = await setup(fakeHost(b.directory), { environment: b.environment, embeddingProvider: null, observe: activation => { peer = activation; } });
    running = peer.run('n21-peer-target', async () => {
      const lease = acquireTargetDb(remote.dbPath); target = lease.db;
      try { entered.resolve(); await gate.promise; expect(target.query('SELECT 1 AS n').get()).toEqual({ n: 1 }); }
      finally { lease.release(); }
    });
    expect(ownDb.query('SELECT 1 AS n').get()).toEqual({ n: 1 }); // A really acquired its runtime, not a disabled no-op.
    await entered.promise;
    await closeA();
    expect(() => ownDb.query('SELECT 1').get()).toThrow();      // Its runtime actually closed while B's hold stayed live.
    expect(target.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
    gate.resolve(); await running;
    expect(() => target.query('SELECT 1').get()).toThrow();
    await closeB();
  } finally {
    gate.resolve(); await running?.catch(() => {});
    // A successful first setup must also be disposed when the second setup throws.
    try { await closeA?.(); } finally {
      try { await closeB?.(); } finally { remote.db.close(); fed.close(); }
    }
  }
});

test('n21: the native sams_search writer records JSON payload version 5 without a new migration', async () => {
  const w = await world();
  await w.host.invoke('sams_search', { query: 'n21 unmatched native fixture' }, call());
  const row = w.db.query<{ payload_version: number; payload_json: string }, []>('SELECT payload_version,payload_json FROM search_observations').get()!;
  expect(row.payload_version).toBe(6); // CP-stm-132 v6 is additive over v5
  expect(JSON.parse(row.payload_json).surface).toBe('native');
  expect(w.db.query<{ version: number; name: string }, []>('SELECT version,name FROM schema_migrations ORDER BY version DESC LIMIT 1').get())
    .toEqual({ version: 23, name: 'cp128_state_entry_links' }); // CP-stm-128: 23 follows CP-stm-126's 22
});

test('n21 D4: assessment sections keep CP-126 wording, not the v1 transitional notes-prefix protocol', () => {
  const root = resolve(import.meta.dir, '../../..');
  const source = (path: string) => readFileSync(join(root, path), 'utf8');
  // SHA-256 of each section as it stood at commit a6c9ce1b, so the test needs no particular history.
  const B7659FE7 = {
    assessment: '7fb491310baba0d8249bc373b415e811be5ffb5e9084a73415afaccfee7405f3',
    patterns: '40cc8f5a5a4fbf4dd5c887e07d5d4f3a78bd614a187c4c0268c346c3ef427ec2',
  };
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const between = (text: string, start: string, end: string) => {
    const from = text.indexOf(start), to = text.indexOf(end, from);
    expect(from).toBeGreaterThanOrEqual(0); expect(to).toBeGreaterThan(from);
    return text.slice(from, to);
  };
  const update = 'src/templates/skills/sams-state-update/SKILL.md';
  const assessment = (text: string) => between(text, 'For each agent assessed in the session', '## Request Template');
  expect(sha256(assessment(source(update)))).toBe(B7659FE7.assessment);
  expect(assessment(source(update)).length).toBeGreaterThan(500);
  expect(sha256(assessment(source(update).replace('from which SAMS reads', 'from which SAMS can later read')))).not.toBe(B7659FE7.assessment);
  const schema = 'src/templates/skills/sams-schema/SKILL.md';
  const patterns = (text: string) => between(text, '### 9. Record an assessment', '### 12. Recent produced file searches');
  expect(sha256(patterns(source(schema)))).toBe(B7659FE7.patterns);
  expect(patterns(source(schema))).toContain('sams_assessment');
  expect(patterns(source(schema))).not.toContain('begin `notes` with');
});
