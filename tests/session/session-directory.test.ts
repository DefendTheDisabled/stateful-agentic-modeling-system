/**
 * CP-stm-094 E1/E3.1 (G-E) - directory keys, store binding and recorded-tenure attribution.
 *
 * Pure normalization is tested for both platforms regardless of the host. Tenure attribution is
 * tested through `SessionOwnership` and `ProjectLabeler` against a small federation ledger
 * (`projects` claim times and `path_history` moves - the records the CP names), on both sides of
 * a reused path.
 *
 * Author: Partner-Opus 2026-10-20 (CP-stm-094 E, G-E).
 */

import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import {
  admitSession,
  attributeTenure,
  bindSessionSource,
  buildPathOccupancy,
  directoryCandidateSql,
  directoryCandidateValue,
  directoryKey,
  parseLedgerInstant,
  ProjectLabeler,
  readCatalogRow,
  recordCustody,
  sessionSourceKey,
  SessionOwnership,
  type DirectoryPlatform,
} from '../../src/session/session-directory.js';
// Namespace access for symbols added by the audit repairs, so this file still loads on older code.
import * as sessionDirectory from '../../src/session/session-directory.js';
import { SESSION_INDEX_DIRECTORIES_DDL } from '../../src/core/schema.js';

// ─── Keys ─────────────────────────────────────────────────────

describe('CP-stm-094 E1 - directory keys', () => {
  const win: Array<[unknown, string | null]> = [
    ['C:\\Proj\\Main', 'w1:c:/proj/main'],
    ['c:/proj/main/', 'w1:c:/proj/main'],
    ['C:\\Proj\\Main\\\\', 'w1:c:/proj/main'],
    ['C:\\', 'w1:c:/'],
    ['C:/', 'w1:c:/'],
    ['\\\\Server\\Share\\Dir\\', 'w1://server/share/dir'],
    ['\\\\Server\\Share', 'w1://server/share'],
    ['C:\\Ünïcode\\X', 'w1:c:/Ünïcode/x'], // ASCII-only case folding
    // Fail closed: relative, empty, drive-relative, aliases, device namespaces, non-strings.
    ['C:', null],
    ['C:proj', null],
    ['proj\\main', null],
    ['', null],
    ['C:\\a\\..\\b', null],
    ['C:\\a\\.\\b', null],
    ['C:\\a\\\\b', null],
    ['\\\\?\\C:\\Proj', null],
    ['\\\\.\\pipe\\x', null],
    [null, null],
    [42, null],
  ];
  test.each(win)('win32 %p -> %p', (input, expected) => {
    expect(directoryKey(input, 'win32')).toBe(expected);
  });

  const posix: Array<[unknown, string | null]> = [
    ['/Proj/Main/', 'p1:/Proj/Main'], // case kept
    ['/proj/main', 'p1:/proj/main'],
    ['/', 'p1:/'],
    ['//', 'p1:/'],
    ['proj', null],
    ['/a/../b', null],
    ['/a/./b', null],
    ['/a//b', null],
    ['C:\\x', null],
    ['', null],
  ];
  test.each(posix)('posix %p -> %p', (input, expected) => {
    expect(directoryKey(input, 'posix')).toBe(expected);
  });

  test('no prefix or descendant matching: a near-prefix sibling and a descendant are different keys', () => {
    for (const platform of ['win32', 'posix'] as const) {
      const root = platform === 'win32' ? 'C:\\p\\main' : '/p/main';
      const sep = platform === 'win32' ? '\\' : '/';
      const keys = [root, `${root}2`, `${root}${sep}sub`].map(p => directoryKey(p, platform));
      expect(new Set(keys).size).toBe(3);
      expect(keys.every(k => k !== null)).toBe(true);
    }
  });

  test('the SQL candidate expression yields exactly directoryCandidateValue(key) for every keyed directory (a superset filter)', () => {
    const db = new Database(':memory:');
    try {
      const cases: Record<DirectoryPlatform, string[]> = {
        win32: ['C:\\Proj\\Main', 'c:/proj/main/', 'C:\\', '\\\\Srv\\Sh\\X\\', 'C:\\Proj\\Main2', 'C:\\Proj\\Main\\sub', 'C:\\Ünïcode'],
        posix: ['/Proj/Main/', '/proj/main', '/', '/proj/main2', '/proj/main/sub'],
      };
      for (const platform of ['win32', 'posix'] as const) {
        const sql = `SELECT ${directoryCandidateSql('?1', platform)} AS v`;
        const values = new Map<string, string>();
        for (const dir of cases[platform]) {
          const key = directoryKey(dir, platform)!;
          expect(key).not.toBeNull();
          const v = db.query<{ v: string }, [string]>(sql).get(dir)!.v;
          expect(v).toBe(directoryCandidateValue(key));
          values.set(dir, v);
        }
        // Siblings/descendants do not share a candidate value with the root they resemble.
        const [main, sibling, descendant] = platform === 'win32'
          ? ['C:\\Proj\\Main', 'C:\\Proj\\Main2', 'C:\\Proj\\Main\\sub']
          : ['/proj/main', '/proj/main2', '/proj/main/sub'];
        expect(values.get(sibling)).not.toBe(values.get(main));
        expect(values.get(descendant)).not.toBe(values.get(main));
      }
    } finally {
      db.close();
    }
  });
});

// ─── Store binding ─────────────────────────────────────────────

describe('CP-stm-094 E2 - the session store address is captured at open', () => {
  test('a relative accepted path is resolved at the open; unbound handles have no source', () => {
    const db = new Database(':memory:');
    const other = new Database(':memory:');
    try {
      const rel = process.platform === 'win32' ? 'cp094-rel\\opencode.db' : 'cp094-rel/opencode.db';
      const key = bindSessionSource(db, rel);
      expect(key).toBe(directoryKey(resolve(rel)));
      expect(sessionSourceKey(db)).toBe(key);
      expect(sessionSourceKey(other)).toBeNull();
      expect(sessionSourceKey(null)).toBeNull();
    } finally {
      db.close();
      other.close();
    }
  });
});

// ─── Ledger instants ───────────────────────────────────────────

describe('CP-stm-094 E3.1 - ledger instants are compared as instants', () => {
  test.each([
    ['2026-10-20 12:00:00', Date.UTC(2026, 9, 20, 12, 0, 0)],
    ['2026-10-20T12:00:00Z', Date.UTC(2026, 9, 20, 12, 0, 0)],
    ['2026-10-20T12:00:00.250Z', Date.UTC(2026, 9, 20, 12, 0, 0, 250)],
    ['2026-10-20T07:00:00-05:00', Date.UTC(2026, 9, 20, 12, 0, 0)],
    ['2026-10-20T17:00:00+0500', Date.UTC(2026, 9, 20, 12, 0, 0)],
  ])('%p', (input, expected) => {
    expect(parseLedgerInstant(input)).toBe(expected);
  });
  test.each([['2026-10-20'], ['yesterday'], [''], [null], [undefined], [17]])('malformed %p is NaN', input => {
    expect(Number.isNaN(parseLedgerInstant(input))).toBe(true);
  });
});

// ─── Recorded tenure on both sides of a reused path ────────────

const D = (name: string): string => (process.platform === 'win32' ? `C:\\cp094-tenure\\${name}` : `/cp094-tenure/${name}`);
const P = D('P');
const Q = D('Q');
const R = D('R');
const S = D('S');
const SOURCE = directoryKey(process.platform === 'win32' ? 'C:\\cp094-tenure\\opencode.db' : '/cp094-tenure/opencode.db')!;
const at = (s: string): number => parseLedgerInstant(s);

function ledger(
  projects: Array<{ id: string; name: string; path: string; active?: number; created_at: string }>,
  moves: Array<{ id: string; from: string; to: string; at: string }> = [],
): Database {
  const fed = new Database(':memory:');
  fed.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT);
    CREATE TABLE path_history (project_id TEXT, old_path TEXT, new_path TEXT, detected_at TEXT);
  `);
  for (const p of projects) {
    fed.prepare('INSERT INTO projects (id, name, path, active, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(p.id, p.name, p.path, p.active ?? 1, p.created_at);
  }
  for (const m of moves) {
    fed.prepare('INSERT INTO path_history (project_id, old_path, new_path, detected_at) VALUES (?, ?, ?, ?)')
      .run(m.id, m.from, m.to, m.at);
  }
  return fed;
}

function ownership(fed: Database | null, uuid: string | null, path: string): SessionOwnership {
  return new SessionOwnership({ projectPath: path, sourceKey: SOURCE, projectUuid: () => uuid, federation: () => fed });
}

const kind = (o: SessionOwnership, dir: string, t: number): string => {
  const a = o.attribute(dir, t);
  return a.kind === 'withheld' ? `withheld:${a.reason}` : a.kind;
};

describe('CP-stm-094 E3.1 - X leaves P for Q, then Y first claims P', () => {
  // X created at P on Oct 1, moved P -> Q on Oct 10; Y first claimed P on Oct 12.
  const fed = ledger(
    [
      { id: 'X', name: 'x-proj', path: Q, created_at: '2026-10-01 00:00:00' },
      { id: 'Y', name: 'y-proj', path: P, created_at: '2026-10-12 00:00:00' },
    ],
    [{ id: 'X', from: P, to: Q, at: '2026-10-10 00:00:00' }],
  );
  const X = ownership(fed, 'X', Q);
  const Y = ownership(fed, 'Y', P);

  test("Y (P's current occupant) excludes X's proved pre-move sessions and owns its own and the vacancy", () => {
    expect(kind(Y, P, at('2026-09-25 00:00:00'))).toBe('withheld:foreign'); // before X's claim: X arrives next
    expect(kind(Y, P, at('2026-10-05 00:00:00'))).toBe('withheld:foreign'); // X's tenure
    expect(kind(Y, P, at('2026-10-11 00:00:00'))).toBe('own');              // after X left, before Y: Y arrives next
    expect(kind(Y, P, at('2026-10-15 00:00:00'))).toBe('own');              // Y's tenure
    expect(kind(Y, Q, at('2026-10-15 00:00:00'))).toBe('outside');          // not Y's path at all
    expect(Y.candidateDirectoryValues()).toEqual([directoryCandidateValue(directoryKey(P)!)]);
  });

  test('X (moved away) admits its proved pre-move P history from its new directory, never later Y sessions', () => {
    expect(kind(X, P, at('2026-09-25 00:00:00'))).toBe('own');
    expect(kind(X, P, at('2026-10-05 00:00:00'))).toBe('own');
    expect(kind(X, P, at('2026-10-11 00:00:00'))).toBe('withheld:foreign');
    expect(kind(X, P, at('2026-10-15 00:00:00'))).toBe('withheld:foreign');
    expect(kind(X, Q, at('2026-10-15 00:00:00'))).toBe('own');
    expect(new Set(X.candidateDirectoryValues())).toEqual(new Set([P, Q].map(p => directoryCandidateValue(directoryKey(p)!))));
  });

  test('a creation time within the ledger\'s one-second precision of the departure is unresolved on both sides', () => {
    const tie = at('2026-10-10 00:00:00') + 400;
    expect(kind(X, P, tie)).toBe('withheld:ambiguous');
    expect(kind(Y, P, tie)).toBe('withheld:ambiguous');
    const clear = at('2026-10-09 23:59:58');
    expect(kind(X, P, clear)).toBe('own');
    expect(kind(Y, P, clear)).toBe('withheld:foreign');
  });

  test('an unknown creation time is unresolved on a reused path, never a grant', () => {
    expect(kind(Y, P, Number.NaN)).toBe('withheld:ambiguous');
    expect(Y.attribute(P, null)).toEqual({ kind: 'withheld', reason: 'ambiguous', key: directoryKey(P) });
  });

  test("labels follow each session's own directory and tenure, never the path's current reuser", () => {
    const labeler = new ProjectLabeler(fed);
    expect(labeler.label(P, at('2026-10-05 00:00:00'))?.uuid).toBe('X');
    expect(labeler.label(P, at('2026-10-05 00:00:00'))?.name).toBe('x-proj');
    expect(labeler.label(P, at('2026-10-15 00:00:00'))?.uuid).toBe('Y');
    expect(labeler.label(P, at('2026-10-10 00:00:00') + 400)).toBeNull();
    expect(labeler.label(Q, at('2026-10-15 00:00:00'))?.uuid).toBe('X');
    expect(labeler.label(D('elsewhere'), at('2026-10-15 00:00:00'))).toBeNull();
    expect(labeler.label('relative\\dir', at('2026-10-15 00:00:00'))).toBeNull();
  });

  test('a ledger read failure labels nothing (unknown), never from partial evidence', () => {
    const broken = new Database(':memory:'); // no projects/path_history tables
    try {
      expect(new ProjectLabeler(broken).label(P, at('2026-10-05 00:00:00'))).toBeNull();
    } finally {
      broken.close();
    }
  });

  // Audit M-E1 (2026-10-21 implementation review): expected-but-unreadable tenure evidence is
  // not the intentional local rule. Healthy / intentional-local / failed-ledger, side by side.
  test('healthy, intentional-local and failed-ledger evidence are three different states', () => {
    const broken = new Database(':memory:'); // selected handle that cannot supply tenure evidence
    try {
      expect(kind(Y, P, at('2026-10-05 00:00:00'))).toBe('withheld:foreign'); // healthy: X's tenure
      const local = new SessionOwnership({ projectPath: P, sourceKey: SOURCE, projectUuid: () => null, federation: () => null });
      expect(local.evidence().federation).toBe('unavailable');
      expect(kind(local, P, at('2026-10-05 00:00:00'))).toBe('own'); // no federation selected: current-directory rule
      const failed = ownership(broken, 'Y', P);
      expect(failed.evidence().federation).toBe('error');
      expect(kind(failed, P, at('2026-10-05 00:00:00'))).toBe('withheld:evidence_unavailable');
      expect(kind(failed, P, at('2026-10-15 00:00:00'))).toBe('withheld:evidence_unavailable'); // not even its own later time
      // A selected federation that is unavailable right now (no handle) is expected evidence too.
      const missing = new SessionOwnership({
        projectPath: P, sourceKey: SOURCE, projectUuid: () => 'Y', federation: () => null, tenureExpected: () => true,
      });
      expect(missing.evidence().federation).toBe('error');
      expect(kind(missing, P, at('2026-10-15 00:00:00'))).toBe('withheld:evidence_unavailable');
      // A handle without this project's UUID (identity unresolved) cannot be attributed either.
      expect(kind(ownership(fed, null, P), P, at('2026-10-15 00:00:00'))).toBe('withheld:evidence_unavailable');
    } finally {
      broken.close();
    }
  });

  test('a failed read never mints a certificate that later bypasses the recovered attribution', () => {
    const index = new Database(':memory:');
    const host = new Database(':memory:');
    const broken = new Database(':memory:');
    let ledgerReadable = false;
    const RETRY_MS = (sessionDirectory as Record<string, unknown>).TENURE_EVIDENCE_RETRY_MS as number;
    try {
      index.exec(SESSION_INDEX_DIRECTORIES_DDL);
      host.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER)');
      host.prepare('INSERT INTO session VALUES (?, ?, ?)').run('oldX', P, at('2026-10-05 00:00:00'));
      const healthy = ownership(fed, 'Y', P);
      expect(admitSession(index, host, 'oldX', healthy)).toEqual({ ok: false, reason: 'withheld', detail: 'foreign' });
      // The same caller while the selected ledger cannot be read: no admission, so nothing to record.
      let clock = 0;
      const flaky = new SessionOwnership({
        projectPath: P, sourceKey: SOURCE, projectUuid: () => 'Y',
        federation: () => (ledgerReadable ? fed : broken), now: () => clock,
      });
      const during = admitSession(index, host, 'oldX', flaky);
      expect(during).toEqual({ ok: false, reason: 'withheld', detail: 'evidence_unavailable' });
      recordCustody(index, 'oldX', during, SOURCE);
      expect(readCatalogRow(index, 'oldX')).toBeNull();
      // Recovery: the error read is retried after the interval and the recorded tenure decides.
      ledgerReadable = true;
      clock = RETRY_MS - 1;
      expect(flaky.evidence().federation).toBe('error'); // not yet retried
      clock = RETRY_MS;
      expect(flaky.evidence().federation).toBe('available');
      expect(admitSession(index, host, 'oldX', flaky)).toEqual({ ok: false, reason: 'withheld', detail: 'foreign' });
    } finally {
      broken.close(); host.close(); index.close();
    }
  });
});

describe('CP-stm-094 E3.1 - other recorded histories', () => {
  test('no federation evidence keeps the current-directory rule; former paths are unknown', () => {
    const o = ownership(null, null, P);
    expect(o.evidence().federation).toBe('unavailable');
    expect(kind(o, P, 0)).toBe('own');
    expect(kind(o, Q, 0)).toBe('outside');
    expect(kind(o, 'relative', 0)).toBe('withheld:unsupported_directory');
  });

  test('a single claimant owns its path whatever the times (no reuse to divide)', () => {
    const fed = ledger([{ id: 'X', name: 'x', path: P, created_at: '2026-10-01 00:00:00' }]);
    const X = ownership(fed, 'X', P);
    expect(kind(X, P, at('2020-01-01 00:00:00'))).toBe('own');
    expect(kind(X, P, Number.NaN)).toBe('own');
  });

  test('a D5 reset without a move (inactive, never departed) does not divide the folder\'s history', () => {
    // X's claim at P was deactivated (its database vanished); Y then registered at P.
    const fed = ledger([
      { id: 'X', name: 'x', path: P, active: 0, created_at: '2026-10-01 00:00:00' },
      { id: 'Y', name: 'y', path: P, created_at: '2026-10-12 00:00:00' },
    ]);
    const Y = ownership(fed, 'Y', P);
    expect(kind(Y, P, at('2026-10-05 00:00:00'))).toBe('own');
    expect(kind(Y, P, at('2026-10-15 00:00:00'))).toBe('own');
  });

  test('a flip without a move, then a later re-registration elsewhere: the overlap is unresolved', () => {
    // X at P (Oct 1); Y claimed P on Oct 12 (X's claim flipped, no move recorded); X re-registered
    // at Q on Oct 14, which records the move P -> Q only then.
    const fed = ledger(
      [
        { id: 'X', name: 'x', path: Q, created_at: '2026-10-01 00:00:00' },
        { id: 'Y', name: 'y', path: P, created_at: '2026-10-12 00:00:00' },
      ],
      [{ id: 'X', from: P, to: Q, at: '2026-10-14 00:00:00' }],
    );
    const Y = ownership(fed, 'Y', P);
    const X = ownership(fed, 'X', Q);
    expect(kind(Y, P, at('2026-10-05 00:00:00'))).toBe('withheld:foreign');
    expect(kind(Y, P, at('2026-10-13 00:00:00'))).toBe('withheld:ambiguous');
    expect(kind(Y, P, at('2026-10-15 00:00:00'))).toBe('own');
    expect(kind(X, P, at('2026-10-05 00:00:00'))).toBe('own');
    expect(kind(X, P, at('2026-10-13 00:00:00'))).toBe('withheld:ambiguous');
  });

  test('multiple visits: each stay is placed; a vacancy belongs to the next arrival', () => {
    // X: P (Oct 1) -> Q (Oct 5) -> P (Oct 8). Y: P (created Oct 6) -> R (Oct 7).
    const fed = ledger(
      [
        { id: 'X', name: 'x', path: P, created_at: '2026-10-01 00:00:00' },
        { id: 'Y', name: 'y', path: R, created_at: '2026-10-06 00:00:00' },
      ],
      [
        { id: 'X', from: P, to: Q, at: '2026-10-05 00:00:00' },
        { id: 'Y', from: P, to: R, at: '2026-10-07 00:00:00' },
        { id: 'X', from: Q, to: P, at: '2026-10-08 00:00:00' },
      ],
    );
    const X = ownership(fed, 'X', P);
    const Y = ownership(fed, 'Y', R);
    expect(kind(X, P, at('2026-10-03 00:00:00'))).toBe('own');
    expect(kind(X, P, at('2026-10-06 12:00:00'))).toBe('withheld:foreign');
    expect(kind(Y, P, at('2026-10-06 12:00:00'))).toBe('own');
    expect(kind(X, P, at('2026-10-07 12:00:00'))).toBe('own'); // vacancy: X returns next
    expect(kind(X, P, at('2026-10-20 00:00:00'))).toBe('own');
    expect(kind(Y, P, at('2026-10-20 00:00:00'))).toBe('withheld:foreign');
  });

  test('a stay without a recorded departure while registered elsewhere is unresolved until the next claim', () => {
    // Z entered P from R on Oct 3 and is now registered at S with no recorded departure from P.
    // Y first claimed P on Oct 10: ledger claims of one path are exclusive, so Z's stay ended by then.
    const fed = ledger(
      [
        { id: 'Z', name: 'z', path: S, created_at: '2026-10-01 00:00:00' },
        { id: 'Y', name: 'y', path: P, created_at: '2026-10-10 00:00:00' },
      ],
      [{ id: 'Z', from: R, to: P, at: '2026-10-03 00:00:00' }],
    );
    const Y = ownership(fed, 'Y', P);
    expect(kind(Y, P, at('2026-10-02 00:00:00'))).toBe('withheld:foreign'); // before Z: Z arrives next
    expect(kind(Y, P, at('2026-10-05 00:00:00'))).toBe('withheld:ambiguous'); // Z's stay, end unknown
    expect(kind(Y, P, at('2026-10-20 00:00:00'))).toBe('own');                // after Y's claim
  });

  test('the uncertain stay is recorded and bounded by the next claim; without that record Y would look sole', () => {
    // Discrimination: the same path without Z's record attributes Oct 5 to Y alone.
    const occ = buildPathOccupancy(
      [{ id: 'Y', path: P, active: 1, created_at: '2026-10-10 00:00:00' }],
      [], new Set([directoryKey(P)!]),
    ).get(directoryKey(P)!)!;
    expect(attributeTenure(occ, at('2026-10-05 00:00:00'))).toBe('Y');
    const full = buildPathOccupancy(
      [
        { id: 'Z', path: S, active: 1, created_at: '2026-10-01 00:00:00' },
        { id: 'Y', path: P, active: 1, created_at: '2026-10-10 00:00:00' },
      ],
      [{ project_id: 'Z', old_path: R, new_path: P, detected_at: '2026-10-03 00:00:00', seq: 1 }],
      new Set([directoryKey(P)!]),
    ).get(directoryKey(P)!)!;
    expect(full.uncertain).toEqual([{ uuid: 'Z', start: at('2026-10-03 00:00:00'), end: at('2026-10-10 00:00:00') }]);
    expect(attributeTenure(full, at('2026-10-05 00:00:00'))).toBe('ambiguous');
  });

  test('malformed or departure-without-arrival evidence on a reused path is unresolved, not a grant', () => {
    const malformed = ledger(
      [
        { id: 'X', name: 'x', path: Q, created_at: 'garbage' },
        { id: 'Y', name: 'y', path: P, created_at: '2026-10-12 00:00:00' },
      ],
      [{ id: 'X', from: P, to: Q, at: '2026-10-10 00:00:00' }],
    );
    expect(kind(ownership(malformed, 'Y', P), P, at('2026-10-15 00:00:00'))).toBe('withheld:ambiguous');
    const orphanDeparture = ledger(
      [
        { id: 'X', name: 'x', path: Q, created_at: '2026-10-01 00:00:00' },
        { id: 'Y', name: 'y', path: P, created_at: '2026-10-12 00:00:00' },
      ],
      // X left P twice; the second departure has no recorded arrival.
      [
        { id: 'X', from: P, to: R, at: '2026-10-05 00:00:00' },
        { id: 'X', from: P, to: Q, at: '2026-10-10 00:00:00' },
      ],
    );
    expect(kind(ownership(orphanDeparture, 'Y', P), P, at('2026-10-15 00:00:00'))).toBe('withheld:ambiguous');
  });
});
