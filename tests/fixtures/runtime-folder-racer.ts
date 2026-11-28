/** SAMS-01 race arm: one of several processes creating the same broker runtime folder at once.
 * argv: <runtime folder> <go file>. Waits for the go file, then prints `{ origin, ok, reason }`. */
import { existsSync } from 'node:fs';
import { createRuntimeDirectoryIfAbsent, createWindowsChannelAdapter } from '../../src/embedding/broker/adapter-win32.js';

const [path, go] = process.argv.slice(2) as [string, string];
const adapter = createWindowsChannelAdapter();
const sid = adapter.currentUserSid();
if (sid === null) throw new Error('current user SID unavailable');
const deadline = Date.now() + 20_000;
while (!existsSync(go)) {
  if (Date.now() > deadline) throw new Error('go file never appeared');
  await Bun.sleep(1);
}
const made = createRuntimeDirectoryIfAbsent(path, sid);
const ensured = await adapter.ensureRuntimeDirectory(path, []);
console.log(JSON.stringify({ origin: made.ok ? made.origin : null, ok: ensured.ok, reason: ensured.reason ?? null }));
