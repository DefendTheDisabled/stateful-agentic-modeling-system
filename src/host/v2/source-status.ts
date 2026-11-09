/** CP107 P3a: source facts, not the v1 liveness latch. SQL is not installed until P4. */
export type S9Status = { status: 'available' } | { status: 'absent' } | { status: 'failed'; reason: string }
  | { status: 'not read yet' };
export interface NativeSourceStatus {
  s9: S9Status;
  indexing: { status: 'see project session index status' };
}

export class SourceStatus {
  private readonly sessions = new Map<string, S9Status>();
  constructor(private readonly present: () => boolean) {}
  record(sessionID: string, status: S9Status): void { this.sessions.set(sessionID, status); }
  read(sessionID: string): NativeSourceStatus {
    return { s9: this.present() ? this.sessions.get(sessionID) ?? { status: 'not read yet' } : { status: 'absent' },
      indexing: { status: 'see project session index status' } };
  }
}

export const sourceFailure = (error: unknown): string => {
  const tag = error && typeof error === 'object' && '_tag' in error ? String(error._tag) : '';
  const detail = error instanceof Error ? error.message : String(error);
  return [tag, detail].filter(Boolean).join(': ') || 'S9 read failed';
};
