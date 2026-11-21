/**
 * CP-stm-107 6.2.5 M3: the external reader limbs of scripts/v2/h4/check-specifics.ps1, run the way the stock House08 runner
 * runs it: `-Home <home> -Snapshot <receipts>/<stage>.json`, one printed tri-state, and a receipt beside the Snapshot (outside
 * the Home, which the runner deletes).
 *
 * Scratch homes with synthetic ledgers. The held handle is this process's own SQLite connection, not the product Worker, and
 * the pinned Core harness is never launched. So this shows what the script concludes from rows and from the file it is told
 * about; it does not show that a built Worker releases its connection (the harness walk does). It needs PowerShell 7 and skips,
 * saying so, without it.
 *
 * Edited by: Assistant-Sonnet 2026-11-21T03:32-06:00 - new file for the M3 reader limb.
 */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { powerShell7, rootOf, skipWithout } from '../../fixtures/external-material.js';

const SCRIPT = fileURLToPath(new URL('../../../scripts/v2/h4/check-specifics.ps1', import.meta.url));
const PWSH = powerShell7();
// The script reads Windows process and file-sharing state, so only Windows with PowerShell 7 runs these.
const skip = process.platform !== 'win32' || skipWithout(PWSH, import.meta.path, 'the H4 reader-limb script tests');
/** The script's own limit, measured from its entry, and what the stock runner waits for an external script
 *  (Invoke-PluginCoTenancy.ps1:101). */
const DEADLINE_MS = 12_000;
const RUNNER_MS = 15_000;
/** A held target that is opened stalls the script to its deadline, so an earlier answer shows nothing was opened. */
const NOT_OPENED_MS = DEADLINE_MS - 1_000;
const OWNER = 'sams-v2:00000000-0000-4000-8000-0000000000a1@fixture-a';
const OTHER = 'sams-v2:00000000-0000-4000-8000-0000000000b2@fixture-b';

type Tri = boolean | 'UNESTABLISHED';
type Row = Record<string, unknown>;
type Peer = 'database' | 'directory' | 'none';
interface NoShare { limb: string; value: Tri; reason: string; path: string; attempts: number; waitedMs: number; deadlineMs: number }
interface Receipt { schema: number; stage: string; noShare?: NoShare; observed: Array<Record<string, unknown>>; omitted: number }
interface World { parent: string; home: string; receipts: string; ledger: string; peer: string }
interface Outcome { printed: string; ms: number; raw: string | null; receipt: Receipt | null; home: string }

function database(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec('CREATE TABLE IF NOT EXISTS fixture (x INTEGER)');
  db.close(true);
}

/** `parent/home` is the scratch Home; `parent/receipts` stands for the runner's receipt directory, outside the Home. */
function world(label: string, peer: Peer = 'database'): World {
  const parent = createIsolatedTestDir(`cp107-h4-${label}-`);
  const home = join(parent, 'home'), receipts = join(parent, 'receipts');
  const target = join(home, 'cp107-h4', 'search-peer', '.state', 'sams.db');
  mkdirSync(receipts, { recursive: true });
  mkdirSync(join(home, 'cp107-h4'), { recursive: true });
  if (peer === 'database') database(target);
  else if (peer === 'directory') mkdirSync(dirname(target), { recursive: true });
  return { parent, home, receipts, ledger: join(home, 'cp107-h4', 'observations.jsonl'), peer: target };
}

/** A live connection on the file stands in for a Worker that kept its job connection open. */
function hold(path: string) {
  const db = new Database(path);
  db.exec('SELECT count(*) FROM fixture');
  return () => db.close(true);
}

function writeLedger(w: World, rows: Row[]) {
  writeFileSync(w.ledger, rows.map(row => JSON.stringify({ at: new Date().toISOString(), ...row })).join('\n') + '\n');
}
const peerRow = (path: string, searched: unknown): Row => ({ owner: OWNER, event: 'reader-peer', path, searched });
/** Owner, resources and broker rows that leave the six-key side with nothing unestablished, so the printed line follows the
 *  reader limb. Without them a ledger is model-free and prints UNESTABLISHED whatever the limb says. */
const established = (w: World, stage: string): Row[] => [
  { owner: OWNER, event: 'opened', directory: join(w.home, 'project'), handles: [join(w.home, 'project', '.state', 'sams.db')] },
  { owner: OWNER, event: 'owner-check', key: 'resources', stage, value: true, disposed: true, residuals: [] },
  { owner: OWNER, event: 'broker-observed', stage, value: true },
];

function start(w: World, stage: string) {
  const snapshot = join(w.receipts, `${stage}.json`);
  writeFileSync(snapshot, JSON.stringify({ pid: process.pid, stage }));
  const began = performance.now();
  const child = Bun.spawn([rootOf(PWSH), '-NoProfile', '-File', SCRIPT, '-Home', w.home, '-Snapshot', snapshot],
    { stdout: 'pipe', stderr: 'pipe' });
  const streams = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return {
    async finish(): Promise<Outcome> {
      const [exitCode, stdout, stderr] = await streams;
      const ms = performance.now() - began;
      expect(exitCode).toBe(0);
      expect(stderr).toBe('');
      const lines = stdout.split(/\r?\n/).filter(line => line.length > 0);
      expect(lines, 'exactly one printed line').toHaveLength(1);
      expect(['true', 'false', 'UNESTABLISHED']).toContain(lines[0]);
      const file = join(w.receipts, `sams-${stage}-reader.json`);
      const raw = existsSync(file) ? readFileSync(file, 'utf8') : null;
      return { printed: lines[0], ms, raw, receipt: raw === null ? null : JSON.parse(raw) as Receipt, home: w.home };
    },
  };
}
const run = (w: World, stage = 'disposed') => start(w, stage).finish();

async function scenario(label: string, build: (w: World, undo: Array<() => void>) => Row[],
  options: { stage?: string; peer?: Peer } = {}): Promise<Outcome> {
  const w = world(label, options.peer);
  const undo: Array<() => void> = [];
  try {
    writeLedger(w, build(w, undo));
    return await run(w, options.stage ?? 'disposed');
  } finally {
    for (const release of undo.reverse()) { try { release(); } catch { /* the isolation root is removed with the run */ } }
  }
}
/** Runs the scenarios a few at a time: each is a separate PowerShell process on its own Home. */
async function inBatches<T>(jobs: Array<() => Promise<T>>, size = 4): Promise<T[]> {
  const done: T[] = [];
  for (let i = 0; i < jobs.length; i += size) done.push(...await Promise.all(jobs.slice(i, i + size).map(job => job())));
  return done;
}

const norm = (path: string) => path.replaceAll('/', '\\').toLowerCase();
function limb(outcome: Outcome): NoShare {
  const found = outcome.receipt?.noShare;
  expect(found, 'the receipt carries the no-share verdict').toBeDefined();
  return found as NoShare;
}
/** Calibration line for the run log: timings and poll counts as measured, not asserted beyond the bounds above. */
const report = (name: string, o: Outcome) => console.log('CP107-H4-READER ' + JSON.stringify({ name, printed: o.printed,
  ms: Math.round(o.ms), noShare: o.receipt?.noShare && { value: o.receipt.noShare.value, reason: o.receipt.noShare.reason,
    attempts: o.receipt.noShare.attempts, waitedMs: o.receipt.noShare.waitedMs } }));

test.skipIf(skip)('H4 reader limb: a released peer is PASS in the receipt while a model-free ledger prints UNESTABLISHED; the receipt keeps only bounded reader facts', async () => {
  const stage = 'teardown';
  const o = await scenario('receipt', w => [
    peerRow(w.peer, false), peerRow(w.peer, true),
    { owner: OWNER, event: 'reader-singleton', stage, value: true, seeded: true, same: true, sessionID: 'ses_LEAK', error: 'free text LEAK' },
    { owner: OTHER, event: 'reader-singleton', stage, value: 'UNESTABLISHED', seeded: false, same: 'yes' },
    { owner: OWNER, event: 'reader-singleton', stage: 'reload-1', value: false, seeded: true, same: true },
    ...Array.from({ length: 20 }, (_, waiting) => ({ owner: OWNER, event: 'reader-resources', stage, waiting, running: false,
      custody: false, released: true, disposed: true })),
    { owner: OWNER, event: 'reader-resources', stage: 'reload-1', waiting: 99, running: true, custody: true, released: false, disposed: false },
    { owner: OWNER, event: 'reader-peer-continuity', stage, value: 'UNESTABLISHED' },
    { owner: OWNER, event: 'reader-peer-continuity', stage: 'reload-2', value: false },
    { owner: OWNER, event: 'readiness-publication', route: 'admission', sessionID: 'ses_LEAK_UNRELATED' },
  ], { stage });
  report('model-free-receipt', o);
  // No owner or broker rows: the six-key side stays unestablished, but the reader limb itself is PASS in the receipt.
  expect(o.printed).toBe('UNESTABLISHED');
  expect(limb(o)).toMatchObject({ limb: 'reader-no-share', value: true, reason: 'released', deadlineMs: DEADLINE_MS });
  expect(limb(o).attempts).toBeGreaterThanOrEqual(1);
  expect(norm(limb(o).path)).toBe(norm(join(o.home, 'cp107-h4', 'search-peer', '.state', 'sams.db')));
  const receipt = o.receipt as Receipt;
  expect(Object.keys(receipt).sort()).toEqual(['noShare', 'observed', 'omitted', 'schema', 'stage']);
  expect(receipt.stage).toBe(stage);
  // Only this stage, the latest 16 of each kind, an allowlist of fields, a malformed value as null; the rest is dropped.
  expect(receipt.omitted).toBe(4);
  expect(receipt.observed).toEqual([
    { event: 'reader-singleton', owner: OWNER, stage, value: true, seeded: true, same: true },
    { event: 'reader-singleton', owner: OTHER, stage, value: 'UNESTABLISHED', seeded: false, same: null },
    ...Array.from({ length: 16 }, (_, index) => ({ event: 'reader-resources', owner: OWNER, stage, waiting: index + 4,
      running: false, custody: false, released: true, disposed: true })),
    { event: 'reader-peer-continuity', owner: OWNER, stage, value: 'UNESTABLISHED' },
  ]);
  expect(o.raw).not.toContain('LEAK');
  expect(o.raw).not.toContain('free text');
}, 30_000);

test.skipIf(skip)('H4 no-share: a retained connection is UNESTABLISHED at the script deadline, inside the runner wait; released, the same ledger prints true', async () => {
  const w = world('retained');
  writeLedger(w, [...established(w, 'disposed'), peerRow(w.peer, true)]);
  const release = hold(w.peer);
  const retained = await run(w).finally(release);
  report('retained-to-deadline', retained);
  expect(retained.printed).toBe('UNESTABLISHED');
  expect(limb(retained)).toMatchObject({ value: 'UNESTABLISHED', reason: 'deadline', deadlineMs: DEADLINE_MS });
  expect(limb(retained).attempts).toBeGreaterThan(5);
  expect(retained.ms).toBeGreaterThanOrEqual(DEADLINE_MS - 500); // it waited out its own deadline ...
  expect(retained.ms).toBeLessThan(RUNNER_MS); // ... and answered before the runner stops waiting
  const clean = await run(w);
  report('released-after-retained', clean);
  expect(clean.printed).toBe('true');
  expect(limb(clean)).toMatchObject({ value: true, reason: 'released' });
}, 45_000);

test.skipIf(skip)('H4 no-share: a connection released while the script is polling prints true, not an early UNESTABLISHED', async () => {
  const w = world('late');
  writeLedger(w, [...established(w, 'disposed'), peerRow(w.peer, true)]);
  const release = hold(w.peer);
  // The script copies the ledger early, before its Add-Type and process census, so the copy's appearance anchors the release
  // to the script's own progress instead of to a guess about PowerShell start-up time.
  const copied = join(w.receipts, 'sams-disposed-observations.jsonl');
  const running = start(w, 'disposed');
  try {
    const limit = Date.now() + 10_000;
    while (!existsSync(copied)) {
      if (Date.now() > limit) throw new Error('the script never reached its ledger copy');
      await Bun.sleep(25);
    }
    await Bun.sleep(5_500);
  } finally { release(); }
  const o = await running.finish();
  report('released-while-polling', o);
  expect(o.printed).toBe('true');
  expect(limb(o)).toMatchObject({ value: true, reason: 'released' });
  expect(limb(o).attempts, 'it polled while the file was held').toBeGreaterThan(1);
  expect(o.ms).toBeLessThan(RUNNER_MS);
}, 40_000);

test.skipIf(skip)('H4 reader limb: a contradictory, differing-repeat, non-canonical or reparse path is false and the held target is never opened', async () => {
  const cases: Array<[string, string, () => Promise<Outcome>]> = [
    ['a row outside the home', 'path-contradiction', () => scenario('outside', (w, undo) => {
      const decoy = join(w.parent, 'outside', 'sams.db');
      database(decoy); undo.push(hold(decoy));
      return [...established(w, 'disposed'), peerRow(decoy, true)];
    })],
    ['two reader-peer rows that differ', 'path-contradiction', () => scenario('duplicate', (w, undo) => {
      const decoy = join(w.home, 'cp107-h4', 'other-peer', 'sams.db');
      database(decoy); undo.push(hold(decoy), hold(w.peer));
      return [...established(w, 'disposed'), peerRow(w.peer, true), peerRow(decoy, true)];
    })],
    ['the expected path spelled with forward slashes', 'path-contradiction', () => scenario('slash', (w, undo) => {
      undo.push(hold(w.peer));
      return [...established(w, 'disposed'), peerRow(w.peer.replaceAll('\\', '/'), true)];
    })],
    ['a reparse point inside the path', 'path-reparse', () => scenario('reparse', (w, undo) => {
      const elsewhere = join(w.parent, 'elsewhere'), real = join(elsewhere, '.state', 'sams.db');
      database(real); undo.push(hold(real));
      const link = join(w.home, 'cp107-h4', 'search-peer');
      symlinkSync(elsewhere, link, 'junction'); undo.push(() => rmdirSync(link));
      return [...established(w, 'disposed'), peerRow(w.peer, true)];
    }, { peer: 'none' })],
  ];
  const outcomes = await inBatches(cases.map(([, , job]) => job));
  for (const [index, [name, reason]] of cases.entries()) {
    const outcome = outcomes[index] as Outcome;
    report(name, outcome);
    expect(outcome.printed, name).toBe('false');
    expect(limb(outcome), name).toMatchObject({ value: false, reason, attempts: 0 });
    expect(outcome.ms, name).toBeLessThan(NOT_OPENED_MS);
  }
}, 40_000);

test.skipIf(skip)('H4 reader limb: a pending or unwitnessed search, a missing file, another false invariant or another stage opens nothing', async () => {
  type Expected = { printed: string; value?: Tri; reason?: string };
  const unwitnessed: Expected = { printed: 'UNESTABLISHED', value: 'UNESTABLISHED', reason: 'unwitnessed' };
  const cases: Array<[string, Expected, () => Promise<Outcome>]> = [
    ['never witnessed (searched:false)', unwitnessed, () => scenario('pending', (w, undo) => {
      undo.push(hold(w.peer));
      return [...established(w, 'disposed'), peerRow(w.peer, false)];
    })],
    ['pending after a witness (true, then false)', unwitnessed, () => scenario('residual', (w, undo) => {
      undo.push(hold(w.peer));
      return [...established(w, 'disposed'), peerRow(w.peer, true), peerRow(w.peer, false)];
    })],
    ['the database file is missing', { printed: 'UNESTABLISHED', value: 'UNESTABLISHED', reason: 'missing' },
      () => scenario('missing', w => [...established(w, 'disposed'), peerRow(w.peer, true)], { peer: 'directory' })],
    ['another invariant is false', { printed: 'false', value: 'UNESTABLISHED', reason: 'other-invariant-false' },
      () => scenario('blocked', (w, undo) => {
        undo.push(hold(w.peer));
        return [...established(w, 'disposed'), { owner: OWNER, event: 'write', path: join(w.parent, 'outside.txt') }, peerRow(w.peer, true)];
      })],
    ['a stage that is neither disposed nor teardown', { printed: 'true' }, () => scenario('activated', (w, undo) => {
      undo.push(hold(w.peer));
      return [...established(w, 'activated'), peerRow(w.peer, true),
        { owner: OWNER, event: 'reader-resources', stage: 'activated', waiting: 0, running: false, custody: false, released: true, disposed: false }];
    }, { stage: 'activated' })],
  ];
  const outcomes = await inBatches(cases.map(([, , job]) => job));
  for (const [index, [name, expected]] of cases.entries()) {
    const outcome = outcomes[index] as Outcome;
    report(name, outcome);
    expect(outcome.printed, name).toBe(expected.printed);
    expect(outcome.ms, name).toBeLessThan(NOT_OPENED_MS);
    if (expected.reason === undefined) {
      // The earlier meaning: no verdict at this stage, the printed line is the six-key side alone, the reader rows are kept.
      expect(outcome.receipt?.noShare, name).toBeUndefined();
      expect(outcome.receipt?.observed, name).toHaveLength(1);
    } else expect(limb(outcome), name).toMatchObject({ value: expected.value, reason: expected.reason, attempts: 0 });
  }
}, 45_000);
