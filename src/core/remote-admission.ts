import type { Database } from 'bun:sqlite';
export type RemoteDatabaseAdmission = (dbPath: string) => void;
let admission: RemoteDatabaseAdmission | undefined;
// Per-caller capabilities, not a last-Location-wins realm policy. V1 binds none.
const callers = new WeakMap<Database, RemoteDatabaseAdmission>();
export function bindDatabaseAdmission(db: Database, admit: RemoteDatabaseAdmission): void { callers.set(db, admit); }
export function admitDatabaseFrom(source: Database | null | undefined, path: string): void { if (source) callers.get(source)?.(path); }
/** Default no-op. A native host installs its packet policy for this module graph. */
export function setRemoteDatabaseAdmission(next?: RemoteDatabaseAdmission) {
  const previous = admission; admission = next; return previous;
}
export function admitRemoteDatabase(dbPath: string): void { admission?.(dbPath); }
