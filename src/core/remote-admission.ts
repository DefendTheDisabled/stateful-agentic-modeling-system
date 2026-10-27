export type RemoteDatabaseAdmission = (dbPath: string) => void;
let admission: RemoteDatabaseAdmission | undefined;
/** Default no-op. A native host installs its packet policy for this module graph. */
export function setRemoteDatabaseAdmission(next?: RemoteDatabaseAdmission) {
  const previous = admission; admission = next; return previous;
}
export function admitRemoteDatabase(dbPath: string): void { admission?.(dbPath); }
