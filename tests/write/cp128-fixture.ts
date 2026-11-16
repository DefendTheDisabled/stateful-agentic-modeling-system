/**
 * CP-stm-128 stage 2 test fixture: a fully migrated writer database (project `cp106`, entry numbers from 101), a
 * registry of projects, a fixed link clock and helpers that read the stored set and refuse-with-nothing-changed.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { WriterProvider, writerDb } from '../fixtures/cp106-writer-fixture.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { contentMarker, setLinkClockForTests, type StoredLink } from '../../src/core/entry-links.js';
import { ValidationError } from '../../src/errors.js';
import type { LinkInputItem, LinksChange } from '../../src/types.js';

export const OWN = 'c1060000-0000-4000-8000-000000000001';
export const OTHER = 'a0000000-0000-4000-8000-0000000000aa';
export const NEWCO = 'b0000000-0000-4000-8000-0000000000bb';

/** A registry: rows of [id, name, active]. */
export function registry(rows: Array<[string, string, number?]> = [[OTHER, 'other-project']]): Database {
  const fed = new Database(':memory:');
  fed.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL,
    db_relative TEXT NOT NULL DEFAULT '.state/sams.db', active INTEGER NOT NULL DEFAULT 1)`);
  for (const [id, name, active] of rows) fed.query('INSERT INTO projects (id, name, path, active) VALUES (?, ?, ?, ?)').run(id, name, `/p/${id}`, active ?? 1);
  return fed;
}

/** A clock that moves one minute per write: link dates of different writes differ. */
export function steppingClock(start = Date.UTC(2026, 10, 16, 12, 0, 0)): { now: () => string } {
  let t = start;
  setLinkClockForTests(() => { const d = new Date(t); t += 60_000; return d; });
  return { now: () => new Date(t - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
}
export function resetClock(): void { setLinkClockForTests(); }

export const provider = () => new WriterProvider();

export async function create(db: Database, content: string, links?: LinkInputItem[], fed: Database | null = null) {
  return writeEntry(db, { type: 'observation', content, skip_audn: true, ...(links ? { links } : {}) }, provider(), undefined, fed);
}
export async function update(db: Database, entryId: string, args: Record<string, unknown>, fed: Database | null = null) {
  const version = db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId)!.version;
  return updateEntry(db, { entry_id: entryId, version, reason: 'cp128', ...args } as never, provider(), undefined, fed);
}
export async function supersede(db: Database, entryId: string, args: Record<string, unknown>, fed: Database | null = null) {
  return supersedeEntry(db, { entry_id: entryId, reason: 'cp128', new_content: 'A successor text.', ...args } as never, provider(), undefined, fed);
}
export async function merge(db: Database, sources: string[], args: Record<string, unknown> = {}, fed: Database | null = null) {
  return mergeEntries(db, { source_entry_ids: sources, content: 'A merged text.', ...args } as never, provider(), undefined, fed);
}

export function linksOf(db: Database, entryId: string): StoredLink[] {
  const row = db.query<{ links: string | null }, [string]>('SELECT links FROM state_entries WHERE entry_id = ?').get(entryId);
  if (!row) throw new Error(`no entry ${entryId}`);
  return row.links === null ? [] : JSON.parse(row.links);
}
export function rawLinks(db: Database, entryId: string): string | null {
  return db.query<{ links: string | null }, [string]>('SELECT links FROM state_entries WHERE entry_id = ?').get(entryId)!.links;
}
export function contentOf(db: Database, entryId: string): string {
  return db.query<{ content: string }, [string]>('SELECT content FROM state_entries WHERE entry_id = ?').get(entryId)!.content;
}
/** Whether a stored link is carried: its marker is not that of the entry's current text. */
export function carried(db: Database, entryId: string, link: StoredLink): boolean {
  return link.given_for !== contentMarker(contentOf(db, entryId));
}
/** Short display ID → stored ID. */
export const id = (n: number) => `${OWN}:${n}`;

export { writerDb, ValidationError };
export type { LinksChange };

/** Expect the call to refuse with exactly this text, and the database to be byte-identical afterwards. */
export async function refuses(db: Database, run: () => Promise<unknown>, message: string): Promise<void> {
  const before = Buffer.from(db.serialize());
  let error: unknown;
  try { await run(); } catch (err) { error = err; }
  expect(error).toBeInstanceOf(ValidationError);
  const text = (error as Error).message.replace(/^Validation error on field '[^']+': /, '');
  expect(text).toBe(message);
  expect(Buffer.from(db.serialize()).equals(before)).toBe(true);
}
