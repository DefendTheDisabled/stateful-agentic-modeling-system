/** A model-free, directly owned child. No launch at import time, no request text, no custody claim. */
export interface OwnedProbeOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}
export interface OwnedProbeResult {
  readonly exitCode: number | null;
  readonly text: string;
  readonly overflow: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}
export async function runOwnedProbe(executable: string, args: readonly string[], options: OwnedProbeOptions): Promise<OwnedProbeResult> {
  let overflow = false, timedOut = false, aborted = options.signal?.aborted ?? false;
  if (aborted) return { exitCode: null, text: '', overflow, timedOut, aborted };
  const child = Bun.spawn([executable, ...args], { cwd: options.cwd, env: { ...options.env },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  const kill = () => { if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* exited */ } } };
  const onAbort = () => { aborted = true; kill(); };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  // Close the race between the initial check and listener installation.
  if (options.signal?.aborted) onAbort();
  const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
  const chunks: Buffer[] = [];
  let size = 0;
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const bytes of stream) {
      if (size + bytes.byteLength > options.maxOutputBytes) { overflow = true; kill(); continue; }
      if (!overflow) { size += bytes.byteLength; chunks.push(Buffer.from(bytes)); }
    }
  };
  const reads = [drain(child.stdout), drain(child.stderr)];
  // Attach rejection handlers immediately, including when a child closes a stream early.
  const drained = Promise.allSettled(reads);
  try {
    const exitCode = await child.exited;
    const results = await drained;
    if (results.some(result => result.status === 'rejected')) throw new Error('OWNED_PROBE_STREAM_FAILED');
    return { exitCode, text: Buffer.concat(chunks).toString('utf8'), overflow, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    kill();
    await child.exited;
    await drained;
  }
}
