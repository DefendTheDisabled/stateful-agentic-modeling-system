/** One atomic replace per record, with no shared multi-backend read/modify/write document. */
import { existsSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
export async function publishGpuRecord(path: string, text: string): Promise<void> {
  // SAMS-01 round 2: on Windows the records' folder, the broker runtime folder, is created only
  // by the private-creation path (`prepareGpuRecordRoot` before detection, the broker's own
  // qualification otherwise), never here as an ordinary folder.
  if (process.platform === 'win32') {
    if (!existsSync(dirname(path))) throw new Error('runtime folder missing: it is created only by the broker\'s qualification');
  } else await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { await writeFile(temporary, text, { flag: 'wx', mode: 0o600 }); await rename(temporary, path); }
  finally { await unlink(temporary).catch(() => {}); }
}
